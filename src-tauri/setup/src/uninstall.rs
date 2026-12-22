#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    use fairedit_setup::{replace, shell, FILES};
    use std::{fs, os::windows::process::CommandExt, process::Command};
    use windows::{
        core::w,
        Win32::{
            System::Threading::CREATE_NO_WINDOW,
            UI::{Shell::FOLDERID_System, WindowsAndMessaging::*},
        },
    };

    shell::start(|paths, silent| {
        let this = paths.dir.join("Uninstall.exe");
        if std::env::current_exe()?.canonicalize()? != this.canonicalize()? {
            return Err("Run Uninstall.exe from the installed FairEdit folder.".into());
        }
        if !silent {
            let answer = unsafe {
                MessageBoxW(None,
                    w!("Uninstall FairEdit for this account?\n\nYour settings, recent files and workspaces will be kept."),
                    w!("Uninstall FairEdit"), MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2)
            };
            if answer != IDYES {
                return Ok(());
            }
        }
        let system = shell::folder(&FOLDERID_System)?;
        let files: Vec<_> = FILES
            .iter()
            .filter(|&&name| name != "Uninstall.exe")
            .map(|&name| (name, None))
            .collect();
        replace(&paths.dir, &files, || paths.configure(None))?;

        // Windows holds the running executable open. Use a private name so
        // cleanup cannot remove a fresh installation. Pass no user paths to
        // the command interpreter, and remove the app directory only if empty.
        let name = format!("Uninstall-{}.exe", std::process::id());
        let target = paths.dir.join(&name);
        if target.try_exists()? {
            return Err("Could not move the running uninstaller.".into());
        }
        fs::rename(&this, &target)?;
        let command = format!(
            r#"/D /Q /V:OFF /C "%SystemRoot%\System32\ping.exe -n 2 127.0.0.1 >nul & del /q FairEdit\{name} & rd FairEdit 2>nul""#
        );
        Command::new(system.join("cmd.exe"))
            .raw_arg(command)
            .current_dir(paths.dir.parent().unwrap())
            .creation_flags(CREATE_NO_WINDOW.0)
            .spawn()?;
        Ok(())
    })
}

#[cfg(not(windows))]
fn main() {
    eprintln!("The FairEdit uninstaller runs on Windows.");
}
