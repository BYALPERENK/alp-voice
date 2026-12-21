//! Settings from environment variables (Docker Compose `.env` file). Only `ALP_ADDRESS` is
//! required; everything else has the defaults of UYELIK §8.1.

use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::time::Duration;

use alp_protocol::addr::ServerAddr;

#[derive(Clone, Debug)]
pub struct Limits {
    pub max_members: u64,
    pub max_friends: u64,
    pub max_open_invites: u64,
    /// Unacknowledged invite proofs per inviter.
    pub max_pending_proofs: u64,
    pub unauth_total: usize,
    pub unauth_per_ip: usize,
    pub unauth_timeout: Duration,
    pub queue_per_conn: usize,
    pub queue_total: usize,
    pub ping_interval: Duration,
    pub idle_timeout: Duration,
    /// Messages per second and burst, all messages.
    pub rate: (f64, f64),
    /// Messages per second and burst, frames over 4 KiB.
    pub rate_large: (f64, f64),
    pub invite_ttl: Duration,
    /// How often expired invites are closed and refunded.
    pub sweep_interval: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            max_members: 100,
            max_friends: 100,
            max_open_invites: 20,
            max_pending_proofs: 100,
            unauth_total: 30,
            unauth_per_ip: 5,
            unauth_timeout: Duration::from_secs(5),
            // One `ready` (up to 100 friends and 100 proofs, ~220 KB) must fit; equals the
            // app's largest accepted frame.
            queue_per_conn: alp_protocol::wire::limits::SERVER_FRAME,
            queue_total: 24 * 1024 * 1024,
            ping_interval: Duration::from_secs(25),
            idle_timeout: Duration::from_secs(60),
            rate: (10.0, 30.0),
            rate_large: (1.0, 10.0),
            invite_ttl: Duration::from_secs(7 * 24 * 3600),
            sweep_interval: Duration::from_secs(60),
        }
    }
}

#[derive(Clone, Debug)]
pub struct Config {
    /// Canonical public address; signed into every request, so it must match what the apps use.
    pub address: ServerAddr,
    pub listen: SocketAddr,
    pub data_dir: PathBuf,
    /// Reverse proxies whose client-IP header is believed. Empty: the TCP peer is the client.
    pub trusted_proxies: Vec<IpAddr>,
    /// Lowercase header name, e.g. `x-forwarded-for` (rightmost entry is used) or `x-real-ip`.
    pub proxy_header: String,
    pub limits: Limits,
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|v| v.trim().to_owned()).filter(|v| !v.is_empty())
}

fn env_num<T: std::str::FromStr>(name: &str, default: T) -> Result<T, String> {
    match env(name) {
        None => Ok(default),
        Some(v) => v.parse().map_err(|_| format!("{name}: not a valid number: {v}")),
    }
}

pub fn data_dir_from_env() -> PathBuf {
    PathBuf::from(env("ALP_DATA").unwrap_or_else(|| "./data".into()))
}

impl Config {
    pub fn from_env() -> Result<Config, String> {
        let address = env("ALP_ADDRESS").ok_or("ALP_ADDRESS is not set (the public host name, e.g. voice.example.com)")?;
        let address = ServerAddr::parse(&address)
            .map_err(|_| format!("ALP_ADDRESS must be a lowercase host name without scheme or path, port only if not 443: {address}"))?;
        let listen = env("ALP_LISTEN").unwrap_or_else(|| "127.0.0.1:8080".into());
        let listen: SocketAddr = listen.parse().map_err(|_| format!("ALP_LISTEN: not an address: {listen}"))?;
        let trusted_proxies = match env("ALP_TRUSTED_PROXIES") {
            None => vec![],
            Some(v) => v
                .split(',')
                .map(|s| s.trim().parse::<IpAddr>().map_err(|_| format!("ALP_TRUSTED_PROXIES: not an IP: {s}")))
                .collect::<Result<_, _>>()?,
        };
        let proxy_header = env("ALP_PROXY_HEADER").unwrap_or_else(|| "x-forwarded-for".into()).to_ascii_lowercase();
        let d = Limits::default();
        let limits = Limits {
            max_members: env_num("ALP_MAX_MEMBERS", d.max_members)?,
            max_friends: env_num("ALP_MAX_FRIENDS", d.max_friends)?,
            max_open_invites: env_num("ALP_MAX_OPEN_INVITES", d.max_open_invites)?,
            unauth_total: env_num("ALP_UNAUTH_TOTAL", d.unauth_total)?,
            unauth_per_ip: env_num("ALP_UNAUTH_PER_IP", d.unauth_per_ip)?,
            ..d
        };
        Ok(Config { address, listen, data_dir: data_dir_from_env(), trusted_proxies, proxy_header, limits })
    }
}
