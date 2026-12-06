//! Bas-konuş (PTT): seçilen tuşun durumu `GetAsyncKeyState` ile yoklanır.
//!
//! - Tuşu yutmaz; oyun da tuşu görür. Klavye hook'u kullanılmaz (bkz. docs/MIMARI.md §7.1).
//! - Yalnızca seçilen tek tuş ve yalnızca etkinleştirildiğinde (görüşme sırasında) yoklanır.
//! - Durum değişince ve ayrıca düzenli aralıklarla (nabız) yalnızca ana pencereye `ptt` olayı
//!   gönderilir. Arayüz nabız gelmezse mikrofonu kapatır; böylece kaçan tek bir "bırakıldı"
//!   olayı mikrofonu açık bırakamaz.
//! - Olayda Rust tarafındaki zaman damgası vardır; arayüz olayın kaç ms gecikmeyle
//!   ulaştığını ölçebilir (R6/R9).

use serde::Serialize;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

const POLL_INTERVAL: Duration = Duration::from_millis(15);
/// Durum değişmese de bu aralıkla güncel durum gönderilir.
pub const HEARTBEAT: Duration = Duration::from_millis(500);

static RUNNING: AtomicBool = AtomicBool::new(false);
static VK: AtomicU16 = AtomicU16::new(0);
static THREAD: Mutex<Option<JoinHandle<()>>> = Mutex::new(None);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PttEvent {
    pressed: bool,
    vk: u16,
    /// Durum değişikliği mi, yoksa nabız mı.
    changed: bool,
    /// Rust tarafında algılandığı an (Unix ms).
    at_ms: u64,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

#[cfg(windows)]
fn is_down(vk: u16) -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    // En yüksek bit: tuş şu anda basılı.
    (unsafe { GetAsyncKeyState(vk as i32) } as u16) & 0x8000 != 0
}

#[cfg(not(windows))]
fn is_down(_vk: u16) -> bool {
    false
}

fn send(app: &AppHandle, pressed: bool, vk: u16, changed: bool) {
    let _ = app.emit_to("main", "ptt", PttEvent { pressed, vk, changed, at_ms: now_ms() });
}

/// Yoklamayı başlatır ya da yoklanan tuşu değiştirir. `vk`: Windows sanal tuş kodu.
/// Tuşun şu anki durumunu döndürür.
#[tauri::command]
pub fn ptt_start(app: AppHandle, vk: u16) -> Result<bool, String> {
    // 0x01/0x02 (sol/sağ fare) yasak: her tıklamada mikrofon açılırdı.
    if !(0x03..=0xFE).contains(&vk) {
        return Err(format!("geçersiz tuş kodu: {vk:#04x}"));
    }
    VK.store(vk, Ordering::SeqCst);

    // Başlatma ve durdurma aynı kilit altında: aynı anda iki yoklama iş parçacığı oluşamaz.
    let mut slot = THREAD.lock().unwrap_or_else(|e| e.into_inner());
    if slot.is_none() {
        RUNNING.store(true, Ordering::SeqCst);
        let handle = std::thread::Builder::new()
            .name("ptt-poll".into())
            .spawn(move || poll_loop(app))
            .map_err(|e| {
                RUNNING.store(false, Ordering::SeqCst);
                e.to_string()
            })?;
        *slot = Some(handle);
    }
    Ok(is_down(vk))
}

/// Yoklamayı durdurur. Tuş basılıyken durdurulursa "bırakıldı" olayı gönderilir.
#[tauri::command]
pub fn ptt_stop() {
    let mut slot = THREAD.lock().unwrap_or_else(|e| e.into_inner());
    RUNNING.store(false, Ordering::SeqCst);
    if let Some(h) = slot.take() {
        let _ = h.join();
    }
}

fn poll_loop(app: AppHandle) {
    let mut last_vk = 0u16;
    let mut last_down = false;
    let mut last_sent = Instant::now();
    while RUNNING.load(Ordering::SeqCst) {
        let vk = VK.load(Ordering::SeqCst);
        let down = is_down(vk);
        if vk != last_vk || down != last_down {
            send(&app, down, vk, true);
            last_vk = vk;
            last_down = down;
            last_sent = Instant::now();
        } else if last_sent.elapsed() >= HEARTBEAT {
            send(&app, down, vk, false);
            last_sent = Instant::now();
        }
        std::thread::sleep(POLL_INTERVAL);
    }
    send(&app, false, last_vk, last_down);
}
