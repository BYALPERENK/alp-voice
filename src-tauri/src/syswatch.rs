//! Ekran kilidi ve uyku olaylarını izler (docs/MIMARI.md §7.1 mikrofon güvenliği).
//!
//! Kendi iş parçacığında görünmez bir üst düzey pencere açılır:
//! - `WTSRegisterSessionNotification` ile oturum değişiklikleri (`WM_WTSSESSION_CHANGE`),
//! - Windows'un tüm üst düzey pencerelere yayınladığı güç olayları (`WM_POWERBROADCAST`)
//!   alınır. Mesaj penceresi (`HWND_MESSAGE`) kullanılmaz: o tür pencereler yayınları almaz.
//!
//! Kilit durumu olaylardan tahmin edilmez: her oturum değişikliğinde Windows'a sorulur
//! (`WTSQuerySessionInformationW` → `WTSSessionInfoEx`). Oturum kilitliyse ya da etkin değilse
//! (ör. hızlı kullanıcı değiştirme, RDP bağlantısı kesik) "kilitli" sayılır ve mikrofon kapanır.
//! Arayüz açılışta ve şüphe durumunda `system_state` komutuyla güncel durumu alır; olaylardaki
//! ve komuttaki sıra numarası (`seq`) eski bir sonucun yenisini ezmesini önler.

use serde::Serialize;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tauri::{AppHandle, Emitter};

static APP: OnceLock<AppHandle> = OnceLock::new();
static LOCKED: AtomicBool = AtomicBool::new(false);
static SEQ: AtomicU64 = AtomicU64::new(0);
static WATCHING: AtomicBool = AtomicBool::new(false);
static STATE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Clone, Serialize)]
struct SystemEvent {
    kind: &'static str,
    locked: bool,
    seq: u64,
}

#[derive(Serialize)]
pub struct SystemState {
    locked: bool,
    seq: u64,
    /// İzleyici çalışıyor mu (kilit/uyku olayları alınabiliyor mu)
    watching: bool,
}

fn emit(kind: &'static str) {
    let ev = SystemEvent { kind, locked: LOCKED.load(Ordering::SeqCst), seq: SEQ.load(Ordering::SeqCst) };
    #[cfg(debug_assertions)]
    eprintln!("syswatch: {kind} locked={} seq={}", ev.locked, ev.seq);
    if let Some(app) = APP.get() {
        let _ = app.emit_to("main", "system", ev);
    }
}

/// Kilit durumunu günceller; değiştiyse sıra numarasını artırır ve `true` döner.
fn set_locked(locked: bool) -> bool {
    let _g = STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if LOCKED.load(Ordering::SeqCst) == locked && SEQ.load(Ordering::SeqCst) > 0 {
        return false;
    }
    LOCKED.store(locked, Ordering::SeqCst);
    SEQ.fetch_add(1, Ordering::SeqCst);
    true
}

/// Windows'a sorar; sorulamazsa `hint` (olaydan çıkan tahmin) kullanılır.
fn refresh(hint: Option<bool>) -> bool {
    let locked = query_locked().or(hint);
    match locked {
        Some(l) => set_locked(l),
        None => false,
    }
}

/// Güncel durum (arayüz açılışta ve şüphe durumunda çağırır).
#[tauri::command]
pub fn system_state() -> SystemState {
    refresh(None);
    SystemState {
        locked: LOCKED.load(Ordering::SeqCst),
        seq: SEQ.load(Ordering::SeqCst),
        watching: WATCHING.load(Ordering::SeqCst),
    }
}

/// İzlemeyi başlatır (bir kez). Hata olursa izleme olmaz; arayüz `watching: false` görür.
pub fn start(app: AppHandle) {
    if APP.set(app).is_err() {
        return;
    }
    refresh(None);
    #[cfg(windows)]
    {
        let _ = std::thread::Builder::new().name("syswatch".into()).spawn(win::run);
    }
}

#[cfg(windows)]
fn query_locked() -> Option<bool> {
    use windows_sys::Win32::System::RemoteDesktop::{
        WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTS_SESSIONSTATE_LOCK, WTS_SESSIONSTATE_UNLOCK, WTSActive,
        WTSFreeMemory, WTSINFOEXW, WTSQuerySessionInformationW, WTSSessionInfoEx,
    };
    unsafe {
        let mut buf: windows_sys::core::PWSTR = std::ptr::null_mut();
        let mut len = 0u32;
        let ok = WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTSSessionInfoEx, &mut buf, &mut len);
        if ok == 0 || buf.is_null() {
            return None;
        }
        let mut result = None;
        if len as usize >= std::mem::size_of::<WTSINFOEXW>() {
            let info = &*(buf as *const WTSINFOEXW);
            if info.Level == 1 {
                let l1 = &info.Data.WTSInfoExLevel1;
                let flags = l1.SessionFlags as u32;
                // Etkin olmayan oturum (bağlantısı kesik vb.): kullanıcı başında değil.
                if l1.SessionState != WTSActive || flags == WTS_SESSIONSTATE_LOCK {
                    result = Some(true);
                } else if flags == WTS_SESSIONSTATE_UNLOCK {
                    result = Some(false);
                }
            }
        }
        WTSFreeMemory(buf as *mut core::ffi::c_void);
        result
    }
}

#[cfg(not(windows))]
fn query_locked() -> Option<bool> {
    None
}

#[cfg(windows)]
mod win {
    use super::{WATCHING, emit, refresh};
    use std::sync::atomic::Ordering;
    use std::time::Duration;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::System::RemoteDesktop::{NOTIFY_FOR_THIS_SESSION, WTSRegisterSessionNotification};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, MSG, PBT_APMRESUMEAUTOMATIC,
        PBT_APMRESUMESUSPEND, PBT_APMSUSPEND, RegisterClassW, TranslateMessage, WM_ENDSESSION, WM_POWERBROADCAST,
        WM_WTSSESSION_CHANGE, WNDCLASSW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP, WTS_SESSION_LOCK,
        WTS_SESSION_UNLOCK,
    };

    /// Uyku başlarken arayüze görüşmeden çıkması (bye) için tanınan süre. Windows yayın
    /// mesajının cevabını bekler; bu, uykuyu en fazla bu kadar geciktirir. En iyi gayrettir:
    /// ağ daha önce kesilebilir, karşı taraf bu durumda bağlantı zaman aşımıyla anlar.
    const SUSPEND_GRACE: Duration = Duration::from_millis(700);
    /// Oturum kaydı başarısız olursa (ör. hizmet henüz hazır değil) yeniden deneme.
    const REGISTER_TRIES: u32 = 10;

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        match msg {
            WM_WTSSESSION_CHANGE => {
                // Durum Windows'a sorulur; sorulamazsa olay yeterli ipucudur.
                let hint = match wparam as u32 {
                    WTS_SESSION_LOCK => Some(true),
                    WTS_SESSION_UNLOCK => Some(false),
                    _ => None,
                };
                if refresh(hint) {
                    emit(if super::LOCKED.load(Ordering::SeqCst) { "lock" } else { "unlock" });
                }
            }
            WM_POWERBROADCAST => {
                match wparam as u32 {
                    PBT_APMSUSPEND => {
                        emit("suspend");
                        std::thread::sleep(SUSPEND_GRACE);
                    }
                    PBT_APMRESUMEAUTOMATIC | PBT_APMRESUMESUSPEND => {
                        refresh(None);
                        emit("resume");
                    }
                    _ => {}
                }
                return 1; // TRUE
            }
            // Oturum kapanıyor / bilgisayar kapanıyor (wparam != 0: gerçekten kapanacak).
            // Bu mesaja cevap verildikten sonra süreç her an sonlandırılabilir.
            WM_ENDSESSION if wparam != 0 => {
                emit("shutdown");
                std::thread::sleep(SUSPEND_GRACE);
                return 0;
            }
            _ => {}
        }
        unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
    }

    pub fn run() {
        unsafe {
            let class = wide("alp-voice-syswatch");
            let hinst = GetModuleHandleW(std::ptr::null());
            let wc = WNDCLASSW {
                lpfnWndProc: Some(wndproc),
                hInstance: hinst,
                lpszClassName: class.as_ptr(),
                ..std::mem::zeroed()
            };
            if RegisterClassW(&wc) == 0 {
                return;
            }
            // Görünmez (WS_VISIBLE yok), görev çubuğunda yok (TOOLWINDOW), odak almaz.
            let hwnd = CreateWindowExW(
                WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                class.as_ptr(),
                class.as_ptr(),
                WS_POPUP,
                0,
                0,
                0,
                0,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                hinst,
                std::ptr::null(),
            );
            if hwnd.is_null() {
                return;
            }
            let mut registered = false;
            for _ in 0..REGISTER_TRIES {
                if WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION) != 0 {
                    registered = true;
                    break;
                }
                std::thread::sleep(Duration::from_secs(1));
            }
            WATCHING.store(registered, Ordering::SeqCst);
            // Kayıt sırasında kaçmış olabilecek bir değişiklik için durumu yeniden sor.
            if refresh(None) {
                emit(if super::LOCKED.load(Ordering::SeqCst) { "lock" } else { "unlock" });
            }
            let mut msg: MSG = std::mem::zeroed();
            while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            WATCHING.store(false, Ordering::SeqCst);
        }
    }
}
