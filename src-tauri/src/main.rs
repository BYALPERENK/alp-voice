// Sürüm derlemesinde ek konsol penceresi açılmasın.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // DLL yerleştirme saldırısına karşı: çalışma sırasında yüklenen DLL'ler yalnızca
    // System32'den aransın (exe'nin bulunduğu klasör, ör. İndirilenler, aranmasın).
    // Başlangıçta statik bağlanan DLL'ler için build.rs'deki /DEPENDENTLOADFLAG geçerlidir.
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::LibraryLoader::{
            LOAD_LIBRARY_SEARCH_SYSTEM32, SetDefaultDllDirectories,
        };
        if unsafe { SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32) } == 0 {
            let err = std::io::Error::last_os_error();
            alp_voice_lib::fatal(&format!("Güvenlik ayarı uygulanamadı (DLL arama yolu):\n{err}"));
            return;
        }
    }

    alp_voice_lib::run()
}
