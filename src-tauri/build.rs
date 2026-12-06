fn main() {
    // Exe'nin başlangıçta yüklediği DLL'ler yalnızca System32'den aransın
    // (0x800 = LOAD_LIBRARY_SEARCH_SYSTEM32). Bkz. docs/MIMARI.md §10.2.
    let target = std::env::var("TARGET").unwrap_or_default();
    if target.ends_with("windows-msvc") {
        println!("cargo:rustc-link-arg-bins=/DEPENDENTLOADFLAG:0x800");
    }

    // Uygulama komutları yalnızca capability'de izin verilen pencerelere açılır.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "app_info",
            "settings_load",
            "settings_save",
            "ptt_start",
            "ptt_stop",
            "system_state",
        ]),
    ))
    .expect("tauri build betiği başarısız");
}
