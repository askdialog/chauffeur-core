//! UserNotifications delivers clicks even when the main web view is still starting.
//! The request identifier carries only the destination, never the message text.
use std::{
    ptr::NonNull,
    sync::{Mutex, OnceLock},
};

use block2::{DynBlock, RcBlock};
use objc2::{
    AnyThread, define_class, msg_send,
    rc::Retained,
    runtime::{Bool, ProtocolObject},
};
use objc2_foundation::{NSBundle, NSError, NSObject, NSObjectProtocol, NSString};
use objc2_user_notifications::{
    UNAlertStyle, UNAuthorizationOptions, UNAuthorizationStatus, UNMutableNotificationContent,
    UNNotification, UNNotificationPresentationOptions, UNNotificationRequest,
    UNNotificationResponse, UNNotificationSettings, UNUserNotificationCenter,
    UNUserNotificationCenterDelegate,
};
use tauri::Emitter;
use tokio::sync::oneshot;

static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
static TARGET: Mutex<Option<String>> = Mutex::new(None);

define_class!(
    #[unsafe(super(NSObject))]
    #[name = "ChauffeurNotificationDelegate"]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}
    unsafe impl UNUserNotificationCenterDelegate for Delegate {
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn present(
            &self,
            _: &UNUserNotificationCenter,
            _: &UNNotification,
            done: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
        ) {
            // The UI already suppressed alerts for the conversation in view.
            done.call((
                UNNotificationPresentationOptions::Banner | UNNotificationPresentationOptions::List,
            ));
        }

        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn clicked(
            &self,
            _: &UNUserNotificationCenter,
            response: &UNNotificationResponse,
            done: &DynBlock<dyn Fn()>,
        ) {
            let id = response.notification().request().identifier().to_string();
            if let Some(app) = APP.get() {
                *TARGET.lock().unwrap() = Some(id);
                let _ = app.run_on_main_thread(move || {
                    crate::slack::focus(app);
                    let _ = app.emit_to("main", "banner-click", ());
                });
            }
            done.call(());
        }
    }
);

pub fn setup(app: &tauri::AppHandle) {
    // Apple's center raises an exception outside an application bundle (cargo run).
    if !NSBundle::mainBundle()
        .bundlePath()
        .to_string()
        .ends_with(".app")
    {
        return;
    }
    let _ = APP.set(app.clone());
    // SAFETY: Delegate has no ivars and inherits NSObject's initializer.
    let delegate: Retained<Delegate> = unsafe { msg_send![Delegate::alloc(), init] };
    UNUserNotificationCenter::currentNotificationCenter()
        .setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
    // The delegate property is weak. Keep this singleton for the app's lifetime.
    let _ = Retained::into_raw(delegate);
}

#[tauri::command]
pub fn take_banner_target(window: tauri::WebviewWindow) -> Option<String> {
    (window.label() == "main")
        .then(|| TARGET.lock().unwrap().take())
        .flatten()
}

/// Whether macOS lets Chauffeur's banners show.
#[derive(serde::Serialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum BannerPermission {
    /// macOS has not asked the user yet, or its question went unanswered.
    Unasked,
    Denied,
    /// Allowed, but off the desktop: only Notification Center lists them.
    Hidden,
    Allowed,
}

/// `ask` has macOS put its question to the user first; it does so once, then remembers the answer.
/// `None` outside an installed app, which has no notifications of its own.
#[tauri::command]
pub async fn banner_permission(ask: bool) -> Result<Option<BannerPermission>, String> {
    if APP.get().is_none() {
        return Ok(None);
    }
    if ask {
        authorized().await?;
    }
    let (tx, rx) = oneshot::channel();
    {
        let tx = Mutex::new(Some(tx));
        let read = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
            // SAFETY: macOS keeps the settings alive for the length of the call.
            let settings = unsafe { settings.as_ref() };
            let permission = match settings.authorizationStatus() {
                UNAuthorizationStatus::NotDetermined => BannerPermission::Unasked,
                UNAuthorizationStatus::Denied => BannerPermission::Denied,
                _ if settings.alertStyle() == UNAlertStyle::None => BannerPermission::Hidden,
                _ => BannerPermission::Allowed,
            };
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(permission);
            }
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .getNotificationSettingsWithCompletionHandler(&read);
    }
    rx.await
        .map(Some)
        .map_err(|_| "Could not check notification permissions.".into())
}

/// Opens System Settings on Chauffeur's own notifications (macOS 13 and later).
#[tauri::command]
pub fn open_banner_settings(app: tauri::AppHandle) -> Result<(), String> {
    let pane = format!(
        "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id={}",
        app.config().identifier
    );
    std::process::Command::new("/usr/bin/open")
        .arg(pane)
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

async fn authorized() -> Result<bool, String> {
    let (tx, rx) = oneshot::channel();
    {
        let tx = Mutex::new(Some(tx));
        let authorize = RcBlock::new(move |allowed: Bool, _: *mut NSError| {
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(allowed.as_bool());
            }
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .requestAuthorizationWithOptions_completionHandler(
                UNAuthorizationOptions::Alert | UNAuthorizationOptions::Badge,
                &authorize,
            );
    }
    rx.await
        .map_err(|_| "Could not check notification permissions.".into())
}

#[tauri::command]
pub async fn send_banner(
    window: tauri::WebviewWindow,
    title: String,
    subtitle: Option<String>,
    body: String,
    target: String,
) -> Result<(), String> {
    if window.label() != "main" || APP.get().is_none() {
        return Err("Open the installed Chauffeur app to use notifications.".into());
    }
    authorized()
        .await?
        .then_some(())
        .ok_or("Allow Chauffeur in System Settings → Notifications.")?;

    let (tx, rx) = oneshot::channel();
    {
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&title));
        if let Some(subtitle) = subtitle {
            content.setSubtitle(&NSString::from_str(&subtitle));
        }
        content.setBody(&NSString::from_str(&body));
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &NSString::from_str(&target),
            &content,
            None,
        );
        let tx = Mutex::new(Some(tx));
        let done = RcBlock::new(move |error: *mut NSError| {
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(error.is_null());
            }
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .addNotificationRequest_withCompletionHandler(&request, Some(&done));
    }
    rx.await.unwrap_or(false).then_some(()).ok_or_else(|| {
        "Could not send the notification. Check System Settings → Notifications.".into()
    })
}
