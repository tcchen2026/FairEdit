//! AppKit routes documents and Finder's folder service through the same local
//! grant. Neither path accepts a shell command or calls the webview.
use crate::{finder_document, windows, Desktop, History, Recent, Windows};
use objc2::{
    define_class, ffi, msg_send,
    rc::Retained,
    runtime::{AnyObject, Sel},
    sel, DefinedClass, MainThreadOnly,
};
use objc2_app_kit::{
    NSApplication, NSApplicationTerminateReply, NSMenu, NSMenuItem, NSPasteboard,
    NSPasteboardTypeFileURL,
};
use objc2_foundation::{MainThreadMarker, NSObject, NSObjectProtocol, NSString};
use std::{
    cell::RefCell,
    sync::atomic::{AtomicBool, Ordering},
};
use tauri::{App, AppHandle, Manager, RunEvent, Url};

const MAX_OPEN: usize = 8;
const LIMIT: &str = "Open up to eight items at once, or open their parent folder.";

struct Service {
    app: AppHandle,
    pending: RefCell<Vec<Url>>,
}

impl Service {
    fn open(&self, urls: Vec<Url>) -> Result<(), String> {
        if self.pending.borrow().len() + urls.len() > MAX_OPEN {
            return Err(LIMIT.into());
        }
        // Finder can send URLs before Tauri has run the setup hook.
        if self.app.try_state::<History>().is_none() {
            self.pending.borrow_mut().extend(urls);
            return Ok(());
        }
        let desktop = self.app.state::<Windows>().get("workspace-0");
        for url in urls {
            finder_document(desktop.as_deref(), url, |path| {
                windows::open(&self.app, Desktop::local(path))
            })?;
        }
        Ok(())
    }

    fn recent(&self, sender: &NSMenuItem) -> Result<(), String> {
        let gone = "This folder is no longer in recent history.";
        let data = sender.representedObject().ok_or(gone)?;
        let text = data.downcast_ref::<NSString>().ok_or(gone)?;
        let entry: Recent = serde_json::from_str(&text.to_string()).map_err(|_| gone)?;
        if !self.app.state::<History>().dock_folders().contains(&entry) {
            return Err(gone.into());
        }
        let next = match entry.host {
            Some(host) => Desktop::ssh(host, entry.root, false, Some(false), None)?,
            None => Desktop {
                expected_local: Some(entry.clone()),
                ..Desktop::local(entry.local_path())
            },
        };
        windows::open(&self.app, next)
    }
}

fn report(result: Result<(), String>) {
    if let Err(error) = result {
        rfd::MessageDialog::new()
            .set_title("FairEdit")
            .set_description(error)
            .set_level(rfd::MessageLevel::Error)
            .show();
    }
}

fn folder_urls(pasteboard: &NSPasteboard) -> Result<Vec<Url>, String> {
    let missing = "No local folders were provided by Finder.";
    let items = pasteboard.pasteboardItems().ok_or(missing)?;
    if items.is_empty() {
        return Err(missing.into());
    }
    if items.len() > MAX_OPEN {
        return Err(LIMIT.into());
    }
    items
        .iter()
        .map(|item| {
            // Read only the file URL representation on this service's pasteboard.
            let text = item
                .stringForType(unsafe { NSPasteboardTypeFileURL })
                .ok_or(missing)?;
            Url::parse(&text.to_string()).map_err(|_| missing.to_owned())
        })
        .collect()
}

define_class!(
    // SAFETY: NSObject has no additional subclassing requirements. AppKit
    // delivers the service on the application's main thread.
    #[unsafe(super = NSObject)]
    #[thread_kind = MainThreadOnly]
    #[ivars = Service]
    struct FairEditFolderService;

    unsafe impl NSObjectProtocol for FairEditFolderService {}

    impl FairEditFolderService {
        #[unsafe(method(fairEditNewWindow:))]
        fn new_window(&self, _: &NSMenuItem) {
            report(windows::open(&self.ivars().app, Desktop::default()));
        }

        #[unsafe(method(fairEditRecentFolder:))]
        fn recent_folder(&self, sender: &NSMenuItem) {
            report(self.ivars().recent(sender));
        }

        // SAFETY: This is AppKit's NSServices provider signature. The final
        // argument, when present, receives an autoreleased error description.
        #[unsafe(method(openWithFairEdit:userData:error:))]
        unsafe fn open_folder(
            &self, pasteboard: &NSPasteboard, _user_data: Option<&NSString>, error: *mut *mut NSString,
        ) {
            if let Err(message) = folder_urls(pasteboard).and_then(|urls| self.ivars().open(urls)) {
                if !error.is_null() {
                    unsafe { *error = Retained::autorelease_ptr(NSString::from_str(&message)) };
                }
            }
        }
    }
);

// AppKit normally terminates without asking each window to close. Route Quit
// through the same unsaved-edit and running-terminal checks as a window close.
#[derive(Default)]
pub struct Quitting(AtomicBool);

impl Quitting {
    pub fn cancel(&self) {
        self.0.store(false, Ordering::Release);
    }
}

extern "C-unwind" fn should_terminate(
    _: &AnyObject,
    _: Sel,
    app: &NSApplication,
) -> NSApplicationTerminateReply {
    let provider = app.servicesProvider();
    let Some(service) = provider
        .as_ref()
        .and_then(|p| p.downcast_ref::<FairEditFolderService>())
    else {
        return NSApplicationTerminateReply::TerminateNow;
    };
    let handle = &service.ivars().app;
    let windows = handle.webview_windows();
    if windows.is_empty() {
        return NSApplicationTerminateReply::TerminateNow;
    }
    let quitting = handle.state::<Quitting>();
    if !quitting.0.swap(true, Ordering::AcqRel) {
        for window in windows.values() {
            if window.close().is_err() {
                quitting.cancel();
            }
        }
    }
    NSApplicationTerminateReply::TerminateCancel
}

// Tauri owns the application delegate. Supply its optional Dock method without
// replacing the delegate or changing its document and lifecycle callbacks.
extern "C-unwind" fn dock_menu(_: &AnyObject, _: Sel, app: &NSApplication) -> *mut NSMenu {
    let Some(provider) = app.servicesProvider() else {
        return std::ptr::null_mut();
    };
    let Some(service) = provider.downcast_ref::<FairEditFolderService>() else {
        return std::ptr::null_mut();
    };
    let menu = NSMenu::new(app.mtm());
    menu.setAutoenablesItems(false);
    let folders = service
        .ivars()
        .app
        .try_state::<History>()
        .map(|h| h.dock_folders())
        .unwrap_or_default();
    let empty = NSString::from_str("");
    // SAFETY: AppKit holds weak targets. The provider lives for the entire
    // event loop. Each item retains an immutable copy of the selected entry.
    unsafe {
        let new = menu.addItemWithTitle_action_keyEquivalent(
            &NSString::from_str("New Window"),
            Some(sel!(fairEditNewWindow:)),
            &empty,
        );
        new.setTarget(Some(service));
        let title = NSString::from_str("Recent Folders");
        let recent = menu.addItemWithTitle_action_keyEquivalent(&title, None, &empty);
        recent.setEnabled(!folders.is_empty());
        if !folders.is_empty() {
            let submenu = NSMenu::initWithTitle(NSMenu::alloc(app.mtm()), &title);
            submenu.setAutoenablesItems(false);
            for entry in folders {
                let Ok(encoded) = serde_json::to_string(&entry) else {
                    continue;
                };
                let heading = match &entry.host {
                    Some(host) => format!("[SSH: {host}] {}", entry.root),
                    None => entry.root.clone(),
                };
                let heading = heading.replace(
                    [
                        '\u{202a}', '\u{202b}', '\u{202c}', '\u{202d}', '\u{202e}', '\u{2066}',
                        '\u{2067}', '\u{2068}', '\u{2069}',
                    ],
                    "�",
                );
                let item = submenu.addItemWithTitle_action_keyEquivalent(
                    &NSString::from_str(&heading),
                    Some(sel!(fairEditRecentFolder:)),
                    &empty,
                );
                item.setTarget(Some(service));
                item.setRepresentedObject(Some(&NSString::from_str(&encoded)));
            }
            recent.setSubmenu(Some(&submenu));
        }
    }
    Retained::autorelease_ptr(menu)
}

pub fn run(app: App) {
    let main = MainThreadMarker::new().expect("AppKit must run on the main thread");
    app.manage(Quitting::default());
    let service = FairEditFolderService::alloc(main).set_ivars(Service {
        app: app.handle().clone(),
        pending: RefCell::default(),
    });
    // SAFETY: NSObject.init initializes this subclass. Keep the provider alive
    // for the whole event loop, including a cold launch through Services.
    let service: Retained<FairEditFolderService> = unsafe { msg_send![super(service), init] };
    let ns = NSApplication::sharedApplication(main);
    unsafe { ns.setServicesProvider(Some(&service)) };
    if let Some(delegate) = ns.delegate() {
        let object: &AnyObject = (*delegate).as_ref();
        // SAFETY: applicationDockMenu: takes one object and returns an
        // autoreleased object. class_addMethod leaves existing methods intact.
        unsafe {
            let imp = std::mem::transmute::<
                extern "C-unwind" fn(&AnyObject, Sel, &NSApplication) -> *mut NSMenu,
                objc2::runtime::Imp,
            >(dock_menu);
            if !ffi::class_addMethod(
                std::ptr::from_ref(object.class()).cast_mut(),
                sel!(applicationDockMenu:),
                imp,
                c"@@:@".as_ptr(),
            )
            .as_bool()
            {
                eprintln!("Could not register the FairEdit Dock menu.");
            }
            // applicationShouldTerminate: returns an NSUInteger on both Mac targets.
            let quit = std::mem::transmute::<
                extern "C-unwind" fn(
                    &AnyObject,
                    Sel,
                    &NSApplication,
                ) -> NSApplicationTerminateReply,
                objc2::runtime::Imp,
            >(should_terminate);
            if !ffi::class_addMethod(
                std::ptr::from_ref(object.class()).cast_mut(),
                sel!(applicationShouldTerminate:),
                quit,
                c"Q@:@".as_ptr(),
            )
            .as_bool()
            {
                eprintln!("Could not register FairEdit's Quit handler.");
            }
        }
    }
    app.run(move |handle, event| match event {
        RunEvent::Ready => report(service.ivars().open(service.ivars().pending.take())),
        RunEvent::Opened { urls } => report(service.ivars().open(urls)),
        RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } if handle.webview_windows().is_empty() => {
            report(windows::open(handle, Desktop::default()));
        }
        // Keep the Dock menu available when the user closes the last window.
        RunEvent::ExitRequested {
            code: None, api, ..
        } if !handle.state::<Quitting>().0.load(Ordering::Acquire) => api.prevent_exit(),
        _ => (),
    });
}
