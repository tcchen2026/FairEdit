//! The two modal dialogs borrow their state until DialogBoxParamW returns.
//! The file type dialog writes its selection only when the user clicks OK.
use fairedit_setup::{shell::Options, Result, TYPES, VERSION};
use std::path::Path;
use windows::{
    core::{HSTRING, PCWSTR},
    Win32::{
        Foundation::{HWND, LPARAM, WPARAM},
        Graphics::Gdi::*,
        System::LibraryLoader::GetModuleHandleW,
        UI::{Controls::*, Input::KeyboardAndMouse::EnableWindow, WindowsAndMessaging::*},
    },
};

// MAKEINTRESOURCEW encodes a numeric resource ID in the low word.
fn resource(id: u16) -> PCWSTR {
    PCWSTR(std::ptr::without_provenance(id.into()))
}

#[derive(Default)]
pub struct After {
    pub defaults: bool,
    pub launch: bool,
}

struct Setup<'a> {
    directory: &'a Path,
    verb: &'a str,
    options: &'a mut Options,
    after: After,
    font: HFONT,
}

pub fn prompt(directory: &Path, verb: &str, options: &mut Options) -> Result<Option<After>> {
    let mut state = Setup {
        directory,
        verb,
        options,
        after: After::default(),
        font: HFONT::default(),
    };
    let result = unsafe {
        DialogBoxParamW(
            Some(GetModuleHandleW(None)?.into()),
            resource(100),
            None,
            Some(setup_dialog),
            LPARAM(std::ptr::from_mut(&mut state) as isize),
        )
    };
    if !state.font.is_invalid() {
        unsafe {
            let _ = DeleteObject(state.font.into());
        }
    }
    match result {
        1 => Ok(Some(state.after)),
        -1 => Err(std::io::Error::last_os_error().into()),
        _ => Ok(None),
    }
}

unsafe fn check(hwnd: HWND, id: i32, enabled: bool) {
    let _ = CheckDlgButton(hwnd, id, if enabled { BST_CHECKED } else { BST_UNCHECKED });
}

unsafe fn checked(hwnd: HWND, id: i32) -> bool {
    IsDlgButtonChecked(hwnd, id) == BST_CHECKED.0
}

unsafe fn describe_types(hwnd: HWND, selected: &[bool]) {
    let count = selected.iter().filter(|s| **s).count();
    let text = match count {
        0 => "&Register FairEdit for text and code files".to_owned(),
        1 => "&Register FairEdit for 1 file type".to_owned(),
        _ => format!("&Register FairEdit for {count} file types"),
    };
    let _ = SetDlgItemTextW(hwnd, 14, &HSTRING::from(text));
    let enabled = count > 0 && checked(hwnd, 14);
    if !enabled {
        check(hwnd, 16, false);
    }
    if let Ok(settings) = GetDlgItem(Some(hwnd), 16) {
        let _ = EnableWindow(settings, enabled);
    }
}

unsafe fn heading_font(hwnd: HWND) -> HFONT {
    let current = SendMessageW(hwnd, WM_GETFONT, None, None);
    let mut font = LOGFONTW::default();
    let size = std::mem::size_of::<LOGFONTW>() as i32;
    if GetObjectW(
        HGDIOBJ(current.0 as _),
        size,
        Some(std::ptr::from_mut(&mut font).cast()),
    ) != size
    {
        return HFONT::default();
    }
    font.lfHeight = font.lfHeight * 4 / 3;
    font.lfWeight = 600;
    let new = CreateFontIndirectW(&font);
    SendDlgItemMessageW(hwnd, 10, WM_SETFONT, WPARAM(new.0 as usize), LPARAM(1));
    new
}

unsafe extern "system" fn setup_dialog(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> isize {
    if msg == WM_INITDIALOG {
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, lp.0);
        let state = &mut *(lp.0 as *mut Setup);
        if let Ok(icon) = LoadIconW(GetModuleHandleW(None).ok().map(Into::into), resource(1)) {
            SendMessageW(
                hwnd,
                WM_SETICON,
                Some(WPARAM(ICON_BIG as usize)),
                Some(LPARAM(icon.0 as isize)),
            );
        }
        state.font = heading_font(hwnd);
        let heading = format!("{} FairEdit  {VERSION}", state.verb);
        let _ = SetDlgItemTextW(hwnd, 10, &HSTRING::from(heading));
        let _ = SetDlgItemTextW(hwnd, 11, &HSTRING::from(state.directory.as_os_str()));
        let action = match state.verb {
            "Reinstall" => "Re&install",
            "Update" => "&Update",
            _ => "&Install",
        };
        let _ = SetDlgItemTextW(hwnd, IDOK.0, &HSTRING::from(action));
        check(hwnd, 12, state.options.desktop);
        check(hwnd, 13, state.options.folders);
        check(hwnd, 18, state.options.files);
        check(hwnd, 14, state.options.selected.contains(&true));
        check(hwnd, 17, true);
        describe_types(hwnd, &state.options.selected);
        return 1;
    }
    if msg != WM_COMMAND {
        return 0;
    }
    let state = &mut *(GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut Setup);
    let id = (wp.0 & 0xffff) as i32;
    let selected = &mut state.options.selected;
    match id {
        14 => {
            if checked(hwnd, 14) && !selected.contains(&true) {
                selected.fill(true);
            }
            describe_types(hwnd, selected);
        }
        15 => {
            let result = DialogBoxParamW(
                GetModuleHandleW(None).ok().map(Into::into),
                resource(101),
                Some(hwnd),
                Some(types_dialog),
                LPARAM(std::ptr::from_mut(selected) as isize),
            );
            if result == 1 {
                check(hwnd, 14, selected.contains(&true));
                describe_types(hwnd, selected);
            }
        }
        1 | 2 => {
            if id == IDOK.0 {
                state.options.desktop = checked(hwnd, 12);
                state.options.folders = checked(hwnd, 13);
                state.options.files = checked(hwnd, 18);
                if !checked(hwnd, 14) {
                    selected.fill(false);
                }
                state.after.defaults = checked(hwnd, 16) && selected.contains(&true);
                state.after.launch = checked(hwnd, 17);
            }
            let _ = EndDialog(hwnd, id as isize);
        }
        _ => return 0,
    }
    1
}

unsafe extern "system" fn types_dialog(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> isize {
    if msg == WM_INITDIALOG {
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, lp.0);
        for (i, &value) in (*(lp.0 as *const Vec<bool>)).iter().enumerate() {
            check(hwnd, 1000 + i as i32, value);
        }
        return 1;
    }
    if msg != WM_COMMAND {
        return 0;
    }
    let id = (wp.0 & 0xffff) as i32;
    match id {
        20 | 21 => {
            for i in 0..TYPES.len() {
                check(hwnd, 1000 + i as i32, id == 20);
            }
        }
        1 | 2 => {
            if id == IDOK.0 {
                let current = &mut *(GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut Vec<bool>);
                for (i, value) in current.iter_mut().enumerate() {
                    *value = checked(hwnd, 1000 + i as i32);
                }
            }
            let _ = EndDialog(hwnd, id as isize);
        }
        _ => return 0,
    }
    1
}
