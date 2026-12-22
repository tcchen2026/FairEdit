use crate::{registry, Result, TYPES};
use std::{
    ffi::OsString,
    fs, io,
    os::windows::ffi::OsStringExt,
    path::{Path, PathBuf},
    process::ExitCode,
};
use windows::{
    core::{w, Interface, GUID, HSTRING},
    Win32::{
        Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS},
        System::{
            Com::*,
            LibraryLoader::{SetDefaultDllDirectories, LOAD_LIBRARY_SEARCH_SYSTEM32},
            Threading::CreateMutexW,
        },
        UI::{Shell::*, WindowsAndMessaging::*},
    },
};

pub struct Options {
    pub desktop: bool,
    pub folders: bool,
    pub files: bool,
    pub selected: Vec<bool>,
}

pub struct Paths {
    pub dir: PathBuf,
    pub exe: PathBuf,
    desktop: PathBuf,
    start: PathBuf,
}

pub fn folder(id: &GUID) -> Result<PathBuf> {
    unsafe {
        let value = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None)?;
        let path = OsString::from_wide(value.as_wide());
        CoTaskMemFree(Some(value.0.cast()));
        Ok(path.into())
    }
}

impl Paths {
    fn new() -> Result<Self> {
        let dir = folder(&FOLDERID_LocalAppData)?.join("FairEdit");
        Ok(Self {
            exe: dir.join("fairedit.exe"),
            dir,
            desktop: folder(&FOLDERID_Desktop)?.join("FairEdit.lnk"),
            start: folder(&FOLDERID_Programs)?.join("FairEdit.lnk"),
        })
    }

    pub fn choices(&self) -> (Option<String>, Options) {
        if let Some(version) = registry::previous() {
            return (Some(version), registry::choices(self.owns(&self.desktop)));
        }
        (
            None,
            Options {
                desktop: true,
                folders: true,
                files: false,
                selected: vec![true; TYPES.len()],
            },
        )
    }

    // A user can repurpose a shortcut after setup. Never overwrite or delete it.
    fn owns(&self, path: &Path) -> bool {
        self.target(path).is_ok_and(|p| p == self.exe)
    }

    fn target(&self, path: &Path) -> Result<PathBuf> {
        if !crate::regular(path, false)? {
            return Err("Missing shortcut".into());
        }
        unsafe {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
            link.cast::<IPersistFile>()?
                .Load(&HSTRING::from(path.as_os_str()), STGM_READ)?;
            let mut buffer = [0; 1024];
            link.GetPath(&mut buffer, std::ptr::null_mut(), SLGP_RAWPATH.0 as u32)?;
            let len = buffer.iter().position(|x| *x == 0).unwrap_or(buffer.len());
            Ok(OsString::from_wide(&buffer[..len]).into())
        }
    }

    fn shortcut(&self, path: &Path, wanted: bool) -> Result<()> {
        match path.symlink_metadata() {
            Ok(_) if !wanted && self.owns(path) => return Ok(fs::remove_file(path)?),
            Ok(_) => return Ok(()),
            Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e.into()),
            Err(_) if !wanted => return Ok(()),
            Err(_) => {}
        }
        let exe = HSTRING::from(self.exe.as_os_str());
        unsafe {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
            link.SetPath(&exe)?;
            link.SetWorkingDirectory(&HSTRING::from(self.dir.as_os_str()))?;
            link.SetIconLocation(&exe, 0)?;
            link.SetDescription(w!("Edit text and source files with FairEdit"))?;
            link.cast::<IPersistFile>()?
                .Save(&HSTRING::from(path.as_os_str()), true)?;
        }
        Ok(())
    }

    pub fn configure(&self, options: Option<&Options>) -> Result<()> {
        let mut changes = registry::Changes::default();
        changes.apply(self, options)?;
        let had_start = self.owns(&self.start);
        self.shortcut(&self.start, options.is_some())?;
        if let Err(e) = self.shortcut(&self.desktop, options.is_some_and(|o| o.desktop)) {
            let _ = self.shortcut(&self.start, had_start);
            return Err(e);
        }
        changes.commit();
        unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None) };
        Ok(())
    }
}

pub fn error(message: &str) {
    unsafe {
        MessageBoxW(
            None,
            &HSTRING::from(message),
            w!("FairEdit Setup"),
            MB_ICONERROR,
        )
    };
}

fn run(silent: bool, operation: fn(&Paths, bool) -> Result<()>) -> Result<()> {
    unsafe {
        SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32)?;
        let lock = CreateMutexW(None, false, w!("Local\\FairEditSetup"))?;
        let concurrent = GetLastError() == ERROR_ALREADY_EXISTS;
        if concurrent {
            let _ = CloseHandle(lock);
            return Err("Another copy of FairEdit Setup is running.".into());
        }
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        let result = Paths::new().and_then(|paths| operation(&paths, silent));
        CoUninitialize();
        let _ = CloseHandle(lock);
        result
    }
}

pub fn start(operation: fn(&Paths, bool) -> Result<()>) -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    let silent = match args.next() {
        None => false,
        Some(arg) if arg.eq_ignore_ascii_case("/S") && args.next().is_none() => true,
        _ => return ExitCode::from(2),
    };
    match run(silent, operation) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            if !silent {
                error(&e.to_string());
            }
            ExitCode::FAILURE
        }
    }
}
