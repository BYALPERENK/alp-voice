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
            "account_view",
            "account_connect",
            "account_takeover",
            "account_retry",
            "account_draft",
            "account_discard_draft",
            "account_create",
            "account_reregister",
            "account_answer_machine",
            "account_invite_create",
            "account_invite_code",
            "account_invite_cancel",
            "account_friend_redeem",
            "account_friend_remove",
            "account_friend_confirm",
            "account_set_nick",
            "account_recover",
            "account_finish_restore",
            "account_delete_server",
            "account_delete_local",
            "account_room_report",
            "account_join_request",
            "account_join_answer",
            "account_join_decide",
            "account_join_offer",
            "account_join_finish",
            "account_join_cancel",
        ]),
    ))
    .expect("tauri build betiği başarısız");
}
