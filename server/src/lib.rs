//! alp voice rendezvous server (docs/UYELIK.md §8): invite-only membership, friend lists and
//! message relay for one-click joining. Voice never passes through it.

pub mod admin;
pub mod config;
pub mod conn;
pub mod db;
pub mod http;
pub mod limits;
pub mod state;
pub mod tasks;

use std::net::SocketAddr;

use config::Config;
use state::{AppState, Shared};

pub const DB_FILE: &str = "alp-voice.db";

/// The data directory belongs to one process at a time: the server for its whole life, or a
/// restore. The operating system releases the lock when the process ends, however it ends; the
/// file itself stays.
pub fn lock_data_dir(dir: &std::path::Path) -> Result<std::fs::File, String> {
    let path = dir.join("lock");
    let f = std::fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)
        .map_err(|e| format!("cannot open {}: {e}", path.display()))?;
    match f.try_lock() {
        Ok(()) => Ok(f),
        Err(std::fs::TryLockError::WouldBlock) => Err("The data directory is in use by a running server or restore.".into()),
        Err(std::fs::TryLockError::Error(e)) => Err(format!("cannot lock {}: {e}", path.display())),
    }
}

/// Opens the database, starts background tasks and the admin socket, and binds the listener.
/// Returns the bound address and the shared state; the server runs until `shutdown` resolves.
pub async fn start(
    cfg: Config,
    shutdown: impl std::future::Future<Output = ()> + Send + 'static,
) -> Result<(SocketAddr, Shared, tokio::task::JoinHandle<()>), String> {
    std::fs::create_dir_all(&cfg.data_dir).map_err(|e| format!("cannot create {}: {e}", cfg.data_dir.display()))?;
    let lock = lock_data_dir(&cfg.data_dir)?;
    let db = db::Db::open(&cfg.data_dir.join(DB_FILE)).map_err(|e| format!("cannot open the database: {e}"))?;
    let listener = tokio::net::TcpListener::bind(cfg.listen).await.map_err(|e| format!("cannot listen on {}: {e}", cfg.listen))?;
    let addr = listener.local_addr().map_err(|e| e.to_string())?;
    let st = AppState::new(cfg, db, Some(lock));

    let admin_st = st.clone();
    let background = [
        tokio::spawn(async move {
            if let Err(e) = admin::serve(admin_st).await {
                eprintln!("admin socket stopped: {e}");
            }
        }),
        tokio::spawn(tasks::sweeper(st.clone())),
        tokio::spawn(tasks::daily_backup(st.clone())),
    ];

    let app = http::router(st.clone()).into_make_service_with_connect_info::<SocketAddr>();
    let handle = tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).with_graceful_shutdown(shutdown).await {
            eprintln!("server stopped: {e}");
        }
        for t in background {
            t.abort();
        }
    });
    Ok((addr, st, handle))
}
