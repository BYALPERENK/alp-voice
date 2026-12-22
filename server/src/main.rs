//! `alp-voice-server [serve]` · `admin <command>` · `restore <backup>` · `healthcheck`

use std::net::SocketAddr;
use std::process::ExitCode;
use std::time::Duration;

use alp_voice_server::{admin, config, conn, tasks};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn usage() -> String {
    format!(
        "alp voice rendezvous server\n\n\
         Usage:\n  alp-voice-server [serve]          run the server (settings from ALP_* environment variables)\n  \
         alp-voice-server admin <command>  talk to the running server\n  \
         alp-voice-server restore <backup> replace the database with a file from <data>/backups, or with\n                                    \
         standard input if <backup> is `-` (only while the server is stopped)\n  \
         alp-voice-server healthcheck      exit 0 if the server answers on ALP_LISTEN\n\n{}",
        admin::USAGE
    )
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let rt = match tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("cannot start the runtime: {e}");
            return ExitCode::FAILURE;
        }
    };
    match args.first().map(String::as_str) {
        None | Some("serve") => rt.block_on(serve()),
        Some("admin") if args.len() >= 2 => rt.block_on(admin_cli(&args[1], &args[2..])),
        Some("restore") if args.len() == 2 => restore(&args[1]),
        Some("healthcheck") => rt.block_on(healthcheck()),
        Some("-h" | "--help" | "help") => {
            println!("{}", usage());
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!("{}", usage());
            ExitCode::FAILURE
        }
    }
}

async fn serve() -> ExitCode {
    let cfg = match config::Config::from_env() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::FAILURE;
        }
    };
    let address = cfg.address.clone();
    match alp_voice_server::start(cfg, shutdown_signal()).await {
        Ok((addr, _st, handle)) => {
            eprintln!("alp voice server for {address} listening on {addr}");
            let _ = handle.await;
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut term) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = term.recv() => {}
                _ = tokio::signal::ctrl_c() => {}
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

async fn admin_cli(cmd: &str, args: &[String]) -> ExitCode {
    let dir = config::data_dir_from_env();
    match admin::client(&dir, cmd, args).await {
        Ok((ok, text)) => {
            if ok {
                println!("{text}");
                ExitCode::SUCCESS
            } else {
                eprintln!("{text}");
                ExitCode::FAILURE
            }
        }
        Err(e) => {
            eprintln!("cannot reach the running server (is it running, and is ALP_DATA the same?): {e}");
            ExitCode::FAILURE
        }
    }
}

fn restore(name: &str) -> ExitCode {
    let dir = config::data_dir_from_env();
    let res = if name == "-" {
        tasks::restore(&dir, &mut std::io::stdin().lock(), conn::now_secs())
    } else if name.contains(['/', '\\']) || name.starts_with('.') {
        Err("give only the name of a file in the backups directory".into())
    } else {
        let path = dir.join("backups").join(name);
        std::fs::File::open(&path)
            .map_err(|e| format!("cannot open {}: {e}", path.display()))
            .and_then(|mut f| tasks::restore(&dir, &mut f, conn::now_secs()))
    };
    match res {
        Ok(text) => {
            println!("{text}");
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}

/// Used by the container health check (the image has no curl).
async fn healthcheck() -> ExitCode {
    let listen = std::env::var("ALP_LISTEN").unwrap_or_else(|_| "127.0.0.1:8080".into());
    let Ok(mut addr) = listen.parse::<SocketAddr>() else { return ExitCode::FAILURE };
    if addr.ip().is_unspecified() {
        addr.set_ip(if addr.is_ipv4() { [127, 0, 0, 1].into() } else { std::net::Ipv6Addr::LOCALHOST.into() });
    }
    let check = async {
        let mut s = tokio::net::TcpStream::connect(addr).await.ok()?;
        s.write_all(b"GET /health HTTP/1.0\r\nHost: localhost\r\n\r\n").await.ok()?;
        let mut buf = Vec::new();
        (&mut s).take(1024).read_to_end(&mut buf).await.ok()?;
        Some(buf.starts_with(b"HTTP/1.0 200") || buf.starts_with(b"HTTP/1.1 200"))
    };
    match tokio::time::timeout(Duration::from_secs(3), check).await {
        Ok(Some(true)) => ExitCode::SUCCESS,
        _ => ExitCode::FAILURE,
    }
}
