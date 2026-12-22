//! AppKit routes documents and Finder's folder service through the same local
//! grant. Neither path accepts a shell command or calls the webview.
use crate::{finder_document, open_local_window, Desktop};
use objc2::{define_class, msg_send, rc::Retained, DefinedClass, MainThreadOnly};
use objc2_app_kit::{NSApplication, NSPasteboard, NSPasteboardTypeFileURL};
use objc2_foundation::{MainThreadMarker, NSObject, NSObjectProtocol, NSString};
use tauri::{App, AppHandle, Manager, Url};

const MAX_OPEN: usize = 8;
const LIMIT: &str = "Open up to eight items at once, or open their parent folder.";

fn open(app: &AppHandle, urls: Vec<Url>) -> Result<(), String> {
    // Each document may need a separate process and file grant.
    if urls.len() > MAX_OPEN {
        return Err(LIMIT.into());
    }
    let desktop = app.state::<Desktop>();
    for url in urls {
        finder_document(&desktop, url, open_local_window)?;
    }
    Ok(())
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
    #[ivars = AppHandle]
    struct FairEditFolderService;

    unsafe impl NSObjectProtocol for FairEditFolderService {}

    impl FairEditFolderService {
        // SAFETY: This is AppKit's NSServices provider signature. The final
        // argument, when present, receives an autoreleased error description.
        #[unsafe(method(openWithFairEdit:userData:error:))]
        unsafe fn open_folder(
            &self, pasteboard: &NSPasteboard, _user_data: Option<&NSString>, error: *mut *mut NSString,
        ) {
            if let Err(message) = folder_urls(pasteboard).and_then(|urls| open(self.ivars(), urls)) {
                if !error.is_null() {
                    unsafe { *error = Retained::autorelease_ptr(NSString::from_str(&message)) };
                }
            }
        }
    }
);

pub fn run(app: App) {
    let main = MainThreadMarker::new().expect("AppKit must run on the main thread");
    let service = FairEditFolderService::alloc(main).set_ivars(app.handle().clone());
    // SAFETY: NSObject.init initializes this subclass. Keep the provider alive
    // for the whole event loop, including a cold launch through Services.
    let service: Retained<FairEditFolderService> = unsafe { msg_send![super(service), init] };
    unsafe { NSApplication::sharedApplication(main).setServicesProvider(Some(&service)) };
    app.run(move |handle, event| {
        let _keep_alive = &service;
        if let tauri::RunEvent::Opened { urls } = event {
            if let Err(error) = open(handle, urls) {
                rfd::MessageDialog::new()
                    .set_title("FairEdit")
                    .set_description(error)
                    .set_level(rfd::MessageLevel::Error)
                    .show();
            }
        }
    });
}
