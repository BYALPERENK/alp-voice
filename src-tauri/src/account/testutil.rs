//! Testlerde ortak: süreç içinde çalışan gerçek buluşma sunucusu ve geçici klasörler.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};

use alp_protocol::addr::ServerAddr;
use alp_protocol::code::{self, InviteCode};
use alp_voice_server::config::{Config as ServerConfig, Limits};

pub const ADDR: &str = "localhost";
static N: AtomicU32 = AtomicU32::new(0);

pub fn temp_dir(name: &str) -> PathBuf {
    let n = N.fetch_add(1, Ordering::Relaxed);
    let d = std::env::temp_dir().join(format!("alp-voice-test-{name}-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

pub struct TestServer {
    pub port: u16,
    pub st: alp_voice_server::state::Shared,
    _stop: tokio::sync::oneshot::Sender<()>,
}

pub async fn server() -> TestServer {
    let cfg = ServerConfig {
        address: ServerAddr::parse(ADDR).unwrap(),
        listen: "127.0.0.1:0".parse().unwrap(),
        data_dir: temp_dir("server"),
        trusted_proxies: vec![],
        proxy_header: "x-forwarded-for".into(),
        limits: Limits::default(),
    };
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let (bound, st, _h) = alp_voice_server::start(cfg, async move {
        let _ = rx.await;
    })
    .await
    .unwrap();
    TestServer { port: bound.port(), st, _stop: tx }
}

/// `first-invite` yönetim komutunun çıktısındaki kod metni.
pub fn first_invite_text(st: &alp_voice_server::state::Shared) -> String {
    let (ok, text) = alp_voice_server::admin::run_command(st, "first-invite", &[]);
    assert!(ok, "{text}");
    text.split_whitespace().find(|w| w.starts_with("ALPU1.")).expect("code in output").to_owned()
}

pub fn first_invite(st: &alp_voice_server::state::Shared) -> InviteCode {
    code::decode(&first_invite_text(st)).unwrap()
}

/// Yönetici komutuyla üyeye davet hakkı verir.
pub fn grant(st: &alp_voice_server::state::Shared, account: &[u8; 32], n: u32) {
    let id = alp_protocol::b64::encode(account);
    let (ok, text) = alp_voice_server::admin::run_command(st, "grant", &[id[..12].to_owned(), n.to_string()]);
    assert!(ok, "{text}");
}
