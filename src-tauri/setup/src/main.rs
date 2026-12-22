#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
mod dialog;

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    use fairedit_setup::{action, replace, shell, VERSION};
    use windows::{
        core::w,
        Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
    };
    const PAYLOAD: &[(&str, Option<&[u8]>)] = include!(concat!(env!("OUT_DIR"), "/payload.rs"));

    shell::start(|paths, silent| {
        if PAYLOAD.is_empty() {
            return Err(
                "This installer has no desktop payload. Build it with scripts/windows.sh.".into(),
            );
        }
        let (previous, mut options) = paths.choices();
        let mut after = dialog::After::default();
        if !silent {
            let verb = action(previous.as_deref(), VERSION);
            let Some(choice) = dialog::prompt(&paths.dir, verb, &mut options)? else {
                return Ok(());
            };
            after = choice;
        }
        replace(&paths.dir, PAYLOAD, || paths.configure(Some(&options)))?;
        if after.defaults {
            let result = unsafe {
                ShellExecuteW(
                    None,
                    w!("open"),
                    w!("ms-settings:defaultapps?registeredAppUser=FairEdit"),
                    None,
                    None,
                    SW_SHOWNORMAL,
                )
            };
            if result.0 as isize <= 32 {
                shell::error("FairEdit is installed. Open Settings > Apps > Default apps to choose file types.");
            }
        }
        if after.launch {
            std::process::Command::new(&paths.exe)
                .current_dir(&paths.dir)
                .spawn()
                .map_err(|e| format!("FairEdit is installed but could not start. {e}"))?;
        }
        Ok(())
    })
}

#[cfg(not(windows))]
fn main() {
    eprintln!("Run scripts/windows.sh to build FairEdit Setup for Windows.");
}
