use super::{send, Launch};
use std::{
    ffi::CStr,
    io,
    mem::size_of,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr::null_mut,
    time::Duration,
};
use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeServer, ServerOptions};
use windows_sys::Win32::{
    Foundation::{LocalFree, ERROR_PIPE_BUSY, HANDLE},
    Security::{
        Authorization::{
            ConvertSidToStringSidA, ConvertStringSecurityDescriptorToSecurityDescriptorW,
            SDDL_REVISION_1,
        },
        GetTokenInformation, TokenUser, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
    },
    System::{
        Pipes::GetNamedPipeServerProcessId,
        Threading::{
            GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
        },
    },
    UI::WindowsAndMessaging::AllowSetForegroundWindow,
};

// Use the account SID, independent of the display name, domain and terminal session.
fn user(process: HANDLE) -> io::Result<String> {
    // SAFETY: The token is owned for the duration of the query. The aligned
    // buffer fits TOKEN_USER and a maximum-size SID. The OS owns the SID
    // inside that buffer and allocates the returned ASCII string separately.
    unsafe {
        let mut token = null_mut();
        if OpenProcessToken(process, TOKEN_QUERY, &mut token) == 0 {
            return Err(io::Error::last_os_error());
        }
        let token = OwnedHandle::from_raw_handle(token);
        let mut buf = [0usize; 32];
        let mut len = 0;
        if GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            buf.as_mut_ptr().cast(),
            size_of_val(&buf) as u32,
            &mut len,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let sid = (*buf.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        let mut text = null_mut();
        if ConvertSidToStringSidA(sid, &mut text) == 0 {
            return Err(io::Error::last_os_error());
        }
        let value = CStr::from_ptr(text.cast()).to_string_lossy().into_owned();
        LocalFree(text.cast());
        Ok(value)
    }
}

struct Pipe {
    name: String,
    sid: String,
}

impl Pipe {
    fn create(&self, first: bool) -> io::Result<NamedPipeServer> {
        let sddl = format!("D:P(A;;GA;;;{})\0", self.sid)
            .encode_utf16()
            .collect::<Vec<_>>();
        let mut attrs = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            ..Default::default()
        };
        // SAFETY: The descriptor is valid throughout CreateNamedPipeW and
        // copied by Windows. The handle cannot be inherited by a sidecar.
        unsafe {
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut attrs.lpSecurityDescriptor,
                null_mut(),
            ) == 0
            {
                return Err(io::Error::last_os_error());
            }
            let result = ServerOptions::new()
                .first_pipe_instance(first)
                .reject_remote_clients(true)
                .create_with_security_attributes_raw(
                    &self.name,
                    (&mut attrs as *mut SECURITY_ATTRIBUTES).cast(),
                );
            LocalFree(attrs.lpSecurityDescriptor);
            result
        }
    }

    fn check_owner(&self, handle: HANDLE) -> io::Result<()> {
        // SAFETY: The pipe stays open for this query. Only query rights are
        // requested and OwnedHandle releases the process on all return paths.
        unsafe {
            let mut pid = 0;
            if GetNamedPipeServerProcessId(handle, &mut pid) == 0 {
                return Err(io::Error::last_os_error());
            }
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if process.is_null() {
                return Err(io::Error::last_os_error());
            }
            let process = OwnedHandle::from_raw_handle(process);
            if user(process.as_raw_handle())? != self.sid {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            AllowSetForegroundWindow(pid);
        }
        Ok(())
    }
}

pub struct Server {
    pipe: Pipe,
    next: NamedPipeServer,
}

impl Server {
    pub async fn accept(&mut self) -> io::Result<NamedPipeServer> {
        self.next.connect().await?;
        let next = self.pipe.create(false)?;
        Ok(std::mem::replace(&mut self.next, next))
    }
}

pub async fn claim(launch: &Launch) -> io::Result<Option<Server>> {
    // SAFETY: GetCurrentProcess returns the current process pseudo-handle.
    let sid = user(unsafe { GetCurrentProcess() })?;
    let pipe = Pipe {
        name: format!(r"\\.\pipe\FairEdit-{sid}"),
        sid,
    };
    loop {
        match pipe.create(true) {
            Ok(next) => return Ok(Some(Server { pipe, next })),
            Err(e) if e.kind() == io::ErrorKind::PermissionDenied => (),
            Err(e) => return Err(e),
        }
        match ClientOptions::new().open(&pipe.name) {
            Ok(client) => {
                pipe.check_owner(client.as_raw_handle())?;
                send(client, launch).await?;
                return Ok(None);
            }
            Err(e)
                if e.kind() == io::ErrorKind::NotFound
                    || e.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) =>
            {
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
            Err(e) => return Err(e),
        }
    }
}
