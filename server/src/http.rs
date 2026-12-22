//! HTTP surface: `/ws` (WebSocket) and `/health` (container health check). Nothing else.

use std::net::{IpAddr, SocketAddr};

use axum::Router;
use axum::extract::{ConnectInfo, State, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;

use alp_protocol::wire::{WS_PATH, limits};

use crate::config::Config;
use crate::conn;
use crate::state::Shared;

pub fn router(st: Shared) -> Router {
    Router::new()
        .route(WS_PATH, get(ws_handler))
        .route("/health", get(|| async { "ok" }))
        .with_state(st)
}

/// Client IP: the TCP peer, or the proxy's header when the peer is a trusted proxy.
/// For `x-forwarded-for` the rightmost entry (of the last such header) is used: it is the one
/// the trusted proxy added.
pub fn client_ip(cfg: &Config, peer: SocketAddr, headers: &HeaderMap) -> IpAddr {
    let peer_ip = peer.ip();
    if !cfg.trusted_proxies.contains(&peer_ip) {
        return peer_ip;
    }
    let Some(v) = headers.get_all(cfg.proxy_header.as_str()).iter().next_back().and_then(|v| v.to_str().ok()) else { return peer_ip };
    let last = v.rsplit(',').next().unwrap_or("").trim();
    last.parse().unwrap_or(peer_ip)
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    State(st): State<Shared>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let ip = client_ip(&st.cfg, peer, &headers);
    let Some(permit) = st.unauth.try_acquire(ip) else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    ws.max_message_size(limits::MAX_FRAME)
        .max_frame_size(limits::MAX_FRAME)
        .on_upgrade(move |socket| conn::run(socket, st, permit))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Limits;
    use alp_protocol::addr::ServerAddr;

    fn cfg(proxies: &[&str]) -> Config {
        Config {
            address: ServerAddr::parse("ornek.com").unwrap(),
            listen: "127.0.0.1:0".parse().unwrap(),
            data_dir: ".".into(),
            trusted_proxies: proxies.iter().map(|p| p.parse().unwrap()).collect(),
            proxy_header: "x-forwarded-for".into(),
            limits: Limits::default(),
        }
    }

    #[test]
    fn proxy_header_only_from_trusted_peer() {
        let mut h = HeaderMap::new();
        h.insert("x-forwarded-for", "6.6.6.6, 1.2.3.4".parse().unwrap());
        let proxy: SocketAddr = "127.0.0.1:5000".parse().unwrap();
        let other: SocketAddr = "9.9.9.9:5000".parse().unwrap();
        assert_eq!(client_ip(&cfg(&["127.0.0.1"]), proxy, &h), "1.2.3.4".parse::<IpAddr>().unwrap());
        assert_eq!(client_ip(&cfg(&["127.0.0.1"]), other, &h), "9.9.9.9".parse::<IpAddr>().unwrap());
        assert_eq!(client_ip(&cfg(&[]), proxy, &h), "127.0.0.1".parse::<IpAddr>().unwrap());
        h.append("x-forwarded-for", "5.6.7.8".parse().unwrap());
        assert_eq!(client_ip(&cfg(&["127.0.0.1"]), proxy, &h), "5.6.7.8".parse::<IpAddr>().unwrap());
        h.insert("x-forwarded-for", "garbage".parse().unwrap());
        assert_eq!(client_ip(&cfg(&["127.0.0.1"]), proxy, &h), "127.0.0.1".parse::<IpAddr>().unwrap());
    }
}
