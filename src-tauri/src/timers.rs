//! Pencere görünmezken de ince zamanlayıcı (docs/EKRAN.md §5.3).
//!
//! Windows 11, penceresi küçültülmüş ya da tamamen örtülmüş programların 1 ms'lik zamanlayıcı
//! isteğini yok sayar ve 15,6 ms'ye döner. Ekranı WebView2'nin tarayıcı süreci zamanlayıcıyla
//! yakalar; oyun öndeyken uygulama arkada kaldığı için 30 kare/sn 21'e, 15 kare/sn 12'ye düşüyordu.

use tauri::WebviewWindow;
use windows_sys::Win32::Foundation::CloseHandle;
use windows_sys::Win32::System::Threading::{
    OpenProcess, PROCESS_POWER_THROTTLING_CURRENT_VERSION, PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION,
    PROCESS_POWER_THROTTLING_STATE, PROCESS_SET_INFORMATION, ProcessPowerThrottling, SetProcessInformation,
};

/// Başarısız olursa (ör. bu ayarı tanımayan Windows 10) yalnızca eski davranış sürer.
pub fn keep_precise(window: &WebviewWindow) {
    let _ = window.with_webview(|w| {
        let mut pid = 0u32;
        // SAFETY: WebView2'nin kendi iş parçacığındayız; `pid` çağrı boyunca geçerli.
        let known = unsafe { w.controller().CoreWebView2().and_then(|c| c.BrowserProcessId(&mut pid)) };
        let done = known.is_ok() && honor_timers(pid);
        #[cfg(debug_assertions)]
        eprintln!("timers: pid={pid} ince zamanlayıcı={done}");
        let _ = done;
    });
}

/// Sürecin zamanlayıcı isteği her durumda geçerli olsun. İstekte bulunmayan süreci etkilemez.
fn honor_timers(pid: u32) -> bool {
    let state = PROCESS_POWER_THROTTLING_STATE {
        Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        ControlMask: PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION,
        StateMask: 0,
    };
    // SAFETY: tanıtıcı burada açılıp kapatılır; `state` doğru boyutla ve çağrı boyunca geçerli verilir.
    unsafe {
        let h = OpenProcess(PROCESS_SET_INFORMATION, 0, pid);
        if h.is_null() {
            return false;
        }
        let ok = SetProcessInformation(h, ProcessPowerThrottling, (&raw const state).cast(), size_of_val(&state) as u32);
        CloseHandle(h);
        ok != 0
    }
}

#[cfg(test)]
mod tests {
    use super::honor_timers;

    #[test]
    fn accepts_own_process_and_rejects_missing_one() {
        assert!(honor_timers(std::process::id()));
        assert!(!honor_timers(0));
    }
}
