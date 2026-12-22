//! One inventory for installation, changing options and removal. Only named
//! values in this inventory are touched, including in shared Explorer keys.
use crate::{
    shell::{Options, Paths},
    TYPES, VERSION,
};
use std::{collections::BTreeSet, io};
use winreg::{enums::*, types::ToRegValue, RegKey, RegValue};

const UNINSTALL: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\FairEdit";
const APP_PATHS: &str = r"Software\Microsoft\Windows\CurrentVersion\App Paths\fairedit.exe";
const APP: &str = r"Software\Classes\Applications\fairedit.exe";
const CAPS: &str = r"Software\FairEdit\Capabilities";
const FOLDER: &str = r"Software\Classes\Directory\shell\FairEdit";
const BACKGROUND: &str = r"Software\Classes\Directory\Background\shell\FairEdit";
const FILE: &str = r"Software\Classes\*\shell\FairEdit";

fn read(path: &str, name: &str) -> Option<String> {
    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(path)
        .ok()?
        .get_value(name)
        .ok()
}

pub fn previous() -> Option<String> {
    read(UNINSTALL, "DisplayVersion")
}

pub fn choices(desktop: bool) -> Options {
    let associations = format!(r"{CAPS}\FileAssociations");
    Options {
        desktop,
        folders: read(FOLDER, "").is_some(),
        files: read(FILE, "").is_some(),
        selected: TYPES
            .iter()
            .map(|(ext, _)| read(&associations, &format!(".{ext}")).is_some())
            .collect(),
    }
}

fn optional<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

#[derive(Default)]
pub struct Changes {
    undo: Vec<(RegKey, String, Option<RegValue<'static>>)>,
    prune: BTreeSet<String>,
}

impl Changes {
    fn value(
        &mut self,
        enabled: bool,
        path: &str,
        name: &str,
        data: impl ToRegValue,
    ) -> io::Result<()> {
        let root = RegKey::predef(HKEY_CURRENT_USER);
        let key = if enabled {
            root.create_subkey(path)?.0
        } else {
            let Some(key) = optional(root.open_subkey_with_flags(path, KEY_READ | KEY_SET_VALUE))?
            else {
                return Ok(());
            };
            key
        };
        let before = optional(key.get_raw_value(name))?;
        if enabled {
            if before.as_ref() == Some(&data.to_reg_value()) {
                return Ok(());
            }
            key.set_value(name, &data)?;
        } else if before.is_some() {
            key.delete_value(name)?;
        } else {
            return Ok(());
        }
        self.undo.push((key, name.to_owned(), before));
        self.prune.insert(path.to_owned());
        Ok(())
    }

    pub fn apply(&mut self, paths: &Paths, options: Option<&Options>) -> io::Result<()> {
        let installing = options.is_some();
        let exe = paths.exe.display().to_string();
        let icon = format!(r#""{exe}",0"#);
        let open = format!(r#""{exe}" "%1""#);
        let remove = format!(r#""{}""#, paths.dir.join("Uninstall.exe").display());
        for (name, value) in [
            ("DisplayName", "FairEdit"),
            ("DisplayVersion", VERSION),
            ("Publisher", "FairEdit"),
            ("DisplayIcon", &icon),
            ("UninstallString", &remove),
            ("QuietUninstallString", &format!("{remove} /S")),
        ] {
            self.value(installing, UNINSTALL, name, value)?;
        }
        self.value(
            installing,
            UNINSTALL,
            "InstallLocation",
            paths.dir.as_os_str(),
        )?;
        self.value(installing, UNINSTALL, "NoModify", 1u32)?;
        self.value(installing, UNINSTALL, "NoRepair", 1u32)?;
        self.value(installing, APP_PATHS, "", exe.as_str())?;

        // Explorer expands %1 to the selected item and %V to the current
        // folder for a background click. Neither command uses a shell.
        let folders = options.is_some_and(|o| o.folders);
        for (key, enabled, arg) in [
            (FOLDER, folders, "%1"),
            (BACKGROUND, folders, "%V"),
            (FILE, options.is_some_and(|o| o.files), "%1"),
        ] {
            self.value(enabled, key, "", "Open with FairEdit")?;
            self.value(enabled, key, "Icon", icon.as_str())?;
            self.value(
                enabled,
                &format!(r"{key}\command"),
                "",
                format!(r#""{exe}" "{arg}""#),
            )?;
        }

        let any = options.is_some_and(|o| o.selected.contains(&true));
        self.value(any, r"Software\RegisteredApplications", "FairEdit", CAPS)?;
        self.value(any, CAPS, "ApplicationName", "FairEdit")?;
        self.value(any, CAPS, "ApplicationIcon", icon.as_str())?;
        self.value(
            any,
            CAPS,
            "ApplicationDescription",
            "Edit text and source files with FairEdit.",
        )?;
        self.value(any, APP, "FriendlyAppName", "FairEdit")?;
        self.value(
            any,
            &format!(r"{APP}\shell\open\command"),
            "",
            open.as_str(),
        )?;

        for (i, (ext, kind)) in TYPES.iter().enumerate() {
            let enabled = options.is_some_and(|o| o.selected[i]);
            let suffix = format!(".{ext}");
            let id = format!("FairEdit.{ext}");
            let class = format!(r"Software\Classes\{id}");
            self.value(enabled, &class, "", format!("FairEdit {kind}"))?;
            self.value(enabled, &format!(r"{class}\DefaultIcon"), "", icon.as_str())?;
            self.value(
                enabled,
                &format!(r"{class}\shell\open\command"),
                "",
                open.as_str(),
            )?;
            self.value(
                enabled,
                &format!(r"Software\Classes\{suffix}\OpenWithProgids"),
                &id,
                "",
            )?;
            self.value(enabled, &format!(r"{APP}\SupportedTypes"), &suffix, "")?;
            self.value(
                enabled,
                &format!(r"{CAPS}\FileAssociations"),
                &suffix,
                id.as_str(),
            )?;
        }
        Ok(())
    }

    pub fn commit(mut self) {
        self.undo.clear();
    }
}

impl Drop for Changes {
    fn drop(&mut self) {
        for (key, name, before) in self.undo.drain(..).rev() {
            let _ = match before {
                Some(data) => key.set_raw_value(name, &data),
                None => key.delete_value(name),
            };
        }
        // Try empty parents in child-first order. Do not remove extension roots
        // or shared keys that might have values owned by Windows or another app.
        let root = RegKey::predef(HKEY_CURRENT_USER);
        for path in self.prune.iter().rev() {
            let mut cursor = path.as_str();
            while cursor.contains(r"\FairEdit")
                || cursor.contains(r"\fairedit.exe")
                || cursor.ends_with(r"\OpenWithProgids")
            {
                let Ok(key) = root.open_subkey(cursor) else {
                    break;
                };
                if key.enum_keys().next().is_some() || key.enum_values().next().is_some() {
                    break;
                }
                drop(key);
                if root.delete_subkey(cursor).is_err() {
                    break;
                }
                let Some((parent, _)) = cursor.rsplit_once('\\') else {
                    break;
                };
                cursor = parent;
            }
        }
    }
}
