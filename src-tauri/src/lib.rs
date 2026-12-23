mod account;
mod datadir;
mod ptt;
mod settings;
mod syswatch;
mod timers;
mod winmsg;

// Not: `on_window_event` kapanışta pencere boyutunu kaydeder; arayüz kendi
// `onCloseRequested` işleyicisinde görüşmeden ayrılıp (bye) pencereyi kapatır.

use serde::Serialize;
use std::sync::Mutex;
use tauri::webview::{Color, NewWindowResponse, PermissionKind, PermissionResponse, Url};
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

/// Koyu tema zemin rengi: pencere açılırken beyaz parlama olmasın.
const BG: Color = Color(11, 19, 32, 255);

/// wry'nin kendi varsayılanları; argüman verilince wry onları eklemez. `FAST_CAPTURE` yakalanan
/// ekranı ekran kartında tutar: işlemciye kopyalanınca oyun açıkken 60 kare/sn 40'ta kalıyordu
/// (docs/EKRAN.md §5.3). Bu WebView2'de yoksa Chromium yok sayar. Ekran kartı kullanılamıyorsa hiç
/// kare gelmez; arayüz bunu görünce `screen.slow` yazar ve sonraki açılışta eklenmez.
const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection \
    --autoplay-policy=no-user-gesture-required";
const FAST_CAPTURE: &str = " --enable-features=WebRtcAllowWgcUsingTexture";

/// Arayüz açılmadan önceki ölümcül hatalar için yerel mesaj kutusu.
pub fn fatal(text: &str) {
    winmsg::error(text);
}

/// Yalnızca uygulamanın kendi gömülü arayüzü (ve geliştirmede Vite sunucusu) güvenilir kaynaktır.
/// Şema + host + port birlikte eşleşmelidir.
fn is_app_origin(url: &Url) -> bool {
    let origin = (url.scheme(), url.host_str().unwrap_or_default(), url.port());
    // Tauri 2'nin Windows'taki varsayılan kaynağı.
    if origin == ("http", "tauri.localhost", None) {
        return true;
    }
    // Geliştirmede Vite sunucusu (tauri.conf.json → build.devUrl).
    cfg!(debug_assertions) && origin == ("http", "localhost", Some(1420))
}

/// WebView2 ortam değişkenleri profil klasörünü ya da tarayıcı argümanlarını sessizce
/// değiştirebilir (ör. WEBVIEW2_USER_DATA_FOLDER, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS).
/// Portable profilin ve güvenlik ayarlarının tutarlı olması için süreçten kaldırılır.
fn strip_webview2_env() {
    let keys: Vec<_> = std::env::vars_os()
        .map(|(k, _)| k)
        .filter(|k| k.to_string_lossy().to_ascii_uppercase().starts_with("WEBVIEW2_"))
        .collect();
    for k in keys {
        // SAFETY: henüz başka iş parçacığı yokken, başlangıçta çağrılır.
        unsafe { std::env::remove_var(k) };
    }
}

struct AppState {
    data: Mutex<Option<datadir::DataDir>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    version: &'static str,
    data_dir: String,
    webview_dir: String,
    temporary: bool,
    debug_build: bool,
    webview_version: String,
}

fn settings_dir(state: &AppState) -> Option<std::path::PathBuf> {
    let guard = state.data.lock().ok()?;
    let d = guard.as_ref()?;
    settings::target(&d.root, d.temporary)
}

/// Kayıtlı ayarları döndürür; yoksa `null`. Şema doğrulaması arayüzde yapılır.
#[tauri::command]
fn settings_load(state: tauri::State<'_, AppState>) -> Option<serde_json::Value> {
    settings_dir(&state).and_then(|d| settings::load(&d))
}

/// Ayarları kaydeder. Veri klasörü geçiciyse sessizce kaydetmez (`false` döner).
#[tauri::command]
fn settings_save(state: tauri::State<'_, AppState>, value: serde_json::Value) -> Result<bool, String> {
    match settings_dir(&state) {
        Some(d) => settings::save(&d, &value).map(|_| true),
        None => Ok(false),
    }
}

#[tauri::command]
fn app_info(state: tauri::State<'_, AppState>) -> Result<AppInfo, String> {
    let guard = state.data.lock().map_err(|_| "durum kilidi bozuk")?;
    let d = guard.as_ref().ok_or("veri klasörü yok")?;
    Ok(AppInfo {
        version: env!("CARGO_PKG_VERSION"),
        data_dir: d.root.display().to_string(),
        webview_dir: d.webview_dir().display().to_string(),
        temporary: d.temporary,
        debug_build: cfg!(debug_assertions),
        webview_version: tauri::webview_version().unwrap_or_default(),
    })
}

/// Arayüzün kullandığı özellikler (ör. `AudioContext.setSinkId`) için gereken en eski WebView2 ana sürümü.
/// Arayüz ayrıca açılışta özellikleri tek tek denetler (src/lib/compat.ts).
const MIN_WEBVIEW2_MAJOR: u32 = 110;

const WEBVIEW2_HELP: &str = "WebView2 Runtime, Microsoft'un Windows bileşenidir; Windows 11'de ve güncel Windows 10'da yüklü gelir.\n\
     Kurmak ya da güncellemek için Microsoft'un sitesinde \"WebView2 Runtime\" (Evergreen) aratın:\n\
     https://developer.microsoft.com/microsoft-edge/webview2/";

/// WebView2 yoksa ya da çok eskiyse anlaşılır bir mesaj gösterir ve `false` döner.
fn check_webview2() -> bool {
    match tauri::webview_version() {
        Err(_) => {
            fatal(&format!("alp voice açılamadı: Microsoft Edge WebView2 Runtime bulunamadı ya da sürümü okunamadı.\n\n{WEBVIEW2_HELP}"));
            false
        }
        Ok(v) => {
            // Sürüm okunamazsa engelleme; arayüzdeki özellik denetimi yine çalışır.
            let major = v.split('.').next().and_then(|m| m.trim().parse::<u32>().ok());
            if major.is_some_and(|m| m < MIN_WEBVIEW2_MAJOR) {
                fatal(&format!(
                    "alp voice açılamadı: WebView2 Runtime sürümü çok eski ({v}; en az {MIN_WEBVIEW2_MAJOR} gerekli).\n\n{WEBVIEW2_HELP}"
                ));
                return false;
            }
            true
        }
    }
}

pub fn run() {
    strip_webview2_env();
    if !check_webview2() {
        return;
    }

    let data = match datadir::resolve() {
        Ok(d) => d,
        Err(datadir::DataDirError::AlreadyRunning(dir)) => {
            fatal(&format!("alp-voice bu veri klasörüyle zaten çalışıyor:\n{}", dir.display()));
            return;
        }
        Err(datadir::DataDirError::Io(e)) => {
            fatal(&format!("Veri klasörü hazırlanamadı:\n{e}"));
            return;
        }
    };
    let webview_dir = data.webview_dir();
    let account_dir = data.root.clone();
    let account_temporary = data.temporary;
    let save_dir = settings::target(&data.root, data.temporary);
    let slow_capture = save_dir.as_deref().and_then(settings::load).is_some_and(|s| s["screen"]["slow"] == true);
    let win_state = save_dir.as_deref().map(settings::load_window).unwrap_or_default();

    let app = tauri::Builder::default()
        .manage(AppState { data: Mutex::new(Some(data)) })
        .invoke_handler(tauri::generate_handler![
            app_info,
            settings_load,
            settings_save,
            ptt::ptt_start,
            ptt::ptt_stop,
            syswatch::system_state,
            account::ipc::account_view,
            account::ipc::account_connect,
            account::ipc::account_takeover,
            account::ipc::account_retry,
            account::ipc::account_draft,
            account::ipc::account_discard_draft,
            account::ipc::account_create,
            account::ipc::account_reregister,
            account::ipc::account_answer_machine,
            account::ipc::account_invite_create,
            account::ipc::account_invite_code,
            account::ipc::account_invite_cancel,
            account::ipc::account_friend_redeem,
            account::ipc::account_friend_remove,
            account::ipc::account_friend_confirm,
            account::ipc::account_set_nick,
            account::ipc::account_recover,
            account::ipc::account_finish_restore,
            account::ipc::account_delete_server,
            account::ipc::account_delete_local,
            account::ipc::account_room_report,
            account::ipc::account_join_request,
            account::ipc::account_join_answer,
            account::ipc::account_join_decide,
            account::ipc::account_join_offer,
            account::ipc::account_join_finish,
            account::ipc::account_join_cancel
        ])
        .on_window_event(move |window, event| {
            // Pencere boyutu kapanırken kaydedilir.
            if let WindowEvent::CloseRequested { .. } = event {
                if let (Some(dir), Ok(size), Ok(scale)) =
                    (save_dir.as_deref(), window.inner_size(), window.scale_factor())
                {
                    let maximized = window.is_maximized().unwrap_or(false);
                    let logical = size.to_logical::<f64>(scale);
                    let prev = settings::load_window(dir);
                    // Büyütülmüşken normal boyutu ezme.
                    let (w, h) = if maximized { (prev.width, prev.height) } else { (logical.width, logical.height) };
                    settings::save_window(dir, settings::WindowState { width: w, height: h, maximized });
                }
            }
        })
        .setup(move |app| {
            // Pencereden önce: arayüzün ilk komutu geldiğinde hesap durumu hazır olsun. Hesap
            // dosyası veri klasörünün kökündedir; klasör geçiciyse hesap kilitli açılır.
            account::ipc::init(app.handle(), &account_dir, account_temporary);
            // Pencere elle oluşturulur: WebView2 profilinin AppData yerine
            // veri klasörüne yazılması için `data_directory` gerekiyor (R8).
            // Başlık çubuğu uygulamanın kendisi tarafından çizilir (decorations: false).
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("alp voice")
                .inner_size(win_state.width, win_state.height)
                .min_inner_size(settings::MIN_W, settings::MIN_H)
                .decorations(false)
                .shadow(true)
                .background_color(BG)
                .center()
                .data_directory(webview_dir.clone())
                // Uygulama hiçbir dış sayfaya gitmez, yeni pencere açmaz.
                .on_navigation(is_app_origin)
                .on_new_window(|_, _| NewWindowResponse::Deny)
                // R1: mikrofon izni yalnızca uygulamanın kendi kaynağına, sorulmadan verilir;
                // diğer tüm izinler (kamera, konum, pano okuma vb.) reddedilir. İzni isteyen
                // belgenin adresi bu kancada gelmiyor; iframe CSP ile yasak, gezinme de
                // kısıtlı olduğundan sayfanın adresi yeterli kabul edilir.
                .on_permission_request(|webview, kind| {
                    let trusted = webview.url().map(|u| is_app_origin(&u)).unwrap_or(false);
                    match kind {
                        PermissionKind::Microphone if trusted => PermissionResponse::Allow,
                        _ => PermissionResponse::Deny,
                    }
                });
            let args = format!("{BROWSER_ARGS}{}", if slow_capture { "" } else { FAST_CAPTURE });
            // YALNIZCA TEST DERLEMESİ (`--features cdp`): sürüm exe'sinde bu kod yoktur. Gerçek
            // WebView2'yi uzaktan hata ayıklama portuyla açar (otomatik exe testleri için).
            #[cfg(feature = "cdp")]
            let args = format!("{args} {}", std::env::var("ALP_CDP_ARGS").unwrap_or_default());
            let window = window.additional_browser_args(&args);
            let window = window.build()?;
            timers::keep_precise(&window);
            if win_state.maximized {
                let _ = window.maximize();
            }
            syswatch::start(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!());

    let app = match app {
        Ok(a) => a,
        Err(e) => {
            fatal(&format!(
                "Uygulama başlatılamadı. Microsoft Edge WebView2 Runtime eksik ya da bozuk olabilir.\n\n{e}"
            ));
            return;
        }
    };

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            ptt::ptt_stop();
            // Veri klasörü kilidi bırakılmadan önce: hesap dosyasına yazan görevler biter.
            account::ipc::shutdown(handle);
            let state = handle.state::<AppState>();
            let taken = state.data.lock().ok().and_then(|mut g| g.take());
            if let Some(d) = taken {
                d.release();
            }
        }
    });
}
