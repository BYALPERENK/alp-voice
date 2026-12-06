//! Arayüz açılmadan önce (ör. WebView2 yokken) kullanıcıya yerel Windows mesaj kutusu gösterir.

#[cfg(windows)]
pub fn error(text: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW};
    let wide = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let text = wide(text);
    let title = wide("alp-voice");
    unsafe {
        MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), MB_OK | MB_ICONERROR);
    }
}

#[cfg(not(windows))]
pub fn error(text: &str) {
    eprintln!("{text}");
}
