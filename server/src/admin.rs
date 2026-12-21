//! Administration (UYELIK §8.2). Not part of the public WebSocket: commands of the same binary
//! talk to the running server over a local socket in the data directory (Unix socket readable
//! only by the service user; a local named pipe on Windows development machines), so a deleted
//! member's session closes at once.
//!
//! Commands: `first-invite`, `members`, `grant <member> <n>`, `delete <member> [--with-invitees]`,
//! `status`, `backup`. `<member>` is a unique prefix (at least 4 characters) of the account id
//! as `members` prints it.

use std::path::Path;
#[cfg(unix)]
use std::path::PathBuf;

use alp_protocol::cert::Cert;
use alp_protocol::code::{self, CodeKind, InviteCode};
use alp_protocol::keys::InviteSecret;
use alp_protocol::profile::Profile;
use alp_protocol::b64;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::task::JoinSet;

use crate::conn::now_secs;
use crate::db::{Account, Id, MAX_RIGHTS};
use crate::state::Shared;
use crate::tasks;

const MAX_REQUEST: u64 = 4096;
const MIN_PREFIX: usize = 4;

#[derive(Serialize, Deserialize)]
struct Request {
    cmd: String,
    #[serde(default)]
    args: Vec<String>,
}

pub const USAGE: &str = "\
Commands:
  first-invite                      membership invite that creates the administrator account
  members                           list members
  grant <member> <n>                set how many membership invites a member may create
  delete <member> [--with-invitees] delete a member (and everyone they invited, recursively)
  status                            counts and memory use of queues
  backup                            write a database backup to <data>/backups now
<member> is a unique prefix (4+ characters) of the id shown by `members`.";

/// Runs one command against the live state. Returns (success, text for the operator).
/// Blocking. Holds the auth lock (see state.rs) for every command except `backup`, which
/// uses its own database connection and may take a while on a slow disk.
pub fn run_command(st: &Shared, cmd: &str, args: &[String]) -> (bool, String) {
    if let ("backup", []) = (cmd, args) {
        // Counter for backups in the same second; skip names left by an earlier run.
        static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let stamp = tasks::time_stamp(now_secs());
        let name = loop {
            let n = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let name = format!("manual-{stamp}-{n}.db");
            if !tasks::backup_dir(st).join(&name).exists() {
                break name;
            }
        };
        return match tasks::backup_to(st, &name) {
            Ok(p) => (true, format!("Backup written: {}", p.display())),
            Err(e) => (false, e),
        };
    }
    let _auth = st.auth_lock();
    match (cmd, args) {
        ("first-invite", []) => first_invite(st),
        ("members", []) => members(st),
        ("grant", [m, n]) => grant(st, m, n),
        ("delete", [m]) => delete(st, m, false),
        ("delete", [m, flag]) if flag == "--with-invitees" => delete(st, m, true),
        ("status", []) => status(st),
        _ => (false, format!("Unknown command or wrong arguments.\n{USAGE}")),
    }
}

fn short(id: &Id) -> String {
    b64::encode(id)[..10].to_owned()
}

fn nick(acc: &Account, st: &Shared) -> String {
    Cert::parse(&acc.cert)
        .ok()
        .and_then(|c| Profile::parse(&acc.profile, &c, &st.cfg.address).ok())
        .map(|p| p.nick().to_owned())
        .unwrap_or_else(|| "?".into())
}

fn first_invite(st: &Shared) -> (bool, String) {
    let Ok(secret) = InviteSecret::generate() else { return (false, "random source failed".into()) };
    let expires = now_secs() + st.cfg.limits.invite_ttl.as_secs();
    match st.db().create_first_invite(&secret.invite_id(), expires) {
        Ok(true) => {}
        Ok(false) => {
            return (false, "An administrator account already exists. To start over, delete it first (`delete <id>`).".into());
        }
        Err(e) => return (false, format!("database error: {e}")),
    }
    let code = code::encode(&InviteCode { kind: CodeKind::Membership, addr: st.cfg.address.clone(), inviter: None, expires, secret });
    match code {
        Ok(c) => (
            true,
            format!(
                "{c}\n\nPaste this membership invite into alp voice to create the administrator account.\n\
                 It works once and expires in {} days. Creating a new one cancels this one.",
                st.cfg.limits.invite_ttl.as_secs() / 86_400
            ),
        ),
        Err(e) => (false, format!("cannot build the code: {e}")),
    }
}

fn members(st: &Shared) -> (bool, String) {
    let accounts = match st.db().accounts() {
        Ok(a) => a,
        Err(e) => return (false, format!("database error: {e}")),
    };
    if accounts.is_empty() {
        return (true, "No members yet. Use `first-invite`.".into());
    }
    let mut out = format!("{:<10}  {:<32}  {:<9}  {:<10}  {:>7}  {}\n", "id", "nickname", "invites", "invited by", "friends", "online");
    for a in &accounts {
        let friends = st.db().friend_count(&a.id).unwrap_or(0);
        let rights = if a.admin { "admin".to_owned() } else { a.rights.to_string() };
        let by = a.invited_by.as_ref().map(short).unwrap_or_else(|| "-".into());
        let online = if st.is_online(&a.id) { "yes" } else { "-" };
        out.push_str(&format!("{:<10}  {:<32}  {:<9}  {:<10}  {:>7}  {}\n", short(&a.id), nick(a, st), rights, by, friends, online));
    }
    (true, out.trim_end().to_owned())
}

fn resolve(st: &Shared, prefix: &str) -> Result<Account, String> {
    if prefix.len() < MIN_PREFIX {
        return Err(format!("Give at least {MIN_PREFIX} characters of the member id."));
    }
    let accounts = st.db().accounts().map_err(|e| format!("database error: {e}"))?;
    let mut found = accounts.into_iter().filter(|a| b64::encode(&a.id).starts_with(prefix));
    match (found.next(), found.next()) {
        (Some(a), None) => Ok(a),
        (None, _) => Err(format!("No member id starts with {prefix}.")),
        (Some(_), Some(_)) => Err(format!("More than one member id starts with {prefix}; give more characters.")),
    }
}

fn grant(st: &Shared, member: &str, n: &str) -> (bool, String) {
    let Ok(n) = n.parse::<u32>() else { return (false, "The count must be a whole number (0 or more).".into()) };
    if n > MAX_RIGHTS {
        return (false, format!("At most {MAX_RIGHTS}."));
    }
    let acc = match resolve(st, member) {
        Ok(a) => a,
        Err(e) => return (false, e),
    };
    if acc.admin {
        return (false, "The administrator has unlimited invites.".into());
    }
    match st.db().set_rights(&acc.id, n) {
        Ok(true) => (true, format!("{} ({}) may now create {n} membership invite(s).", short(&acc.id), nick(&acc, st))),
        Ok(false) => (false, "Member not found.".into()),
        Err(e) => (false, format!("database error: {e}")),
    }
}

fn delete(st: &Shared, member: &str, with_invitees: bool) -> (bool, String) {
    let acc = match resolve(st, member) {
        Ok(a) => a,
        Err(e) => return (false, e),
    };
    match st.delete_accounts(&acc.id, with_invitees) {
        Ok(ids) => (true, format!("Deleted {} account(s): {}", ids.len(), ids.iter().map(short).collect::<Vec<_>>().join(", "))),
        Err(e) => (false, format!("database error: {e}")),
    }
}

fn status(st: &Shared) -> (bool, String) {
    let db = st.db();
    let members = db.member_count().unwrap_or(0);
    let invites = db.open_invites_total().unwrap_or(0);
    drop(db);
    (
        true,
        format!(
            "address: {}\nmembers: {members} / {}\nonline: {}\nunauthenticated connections: {} / {}\nopen invites: {invites}\nqueued bytes: {}",
            st.cfg.address,
            st.cfg.limits.max_members,
            st.online_count(),
            st.unauth.in_use(),
            st.cfg.limits.unauth_total,
            st.queued_total(),
        ),
    )
}

// ------------------------------------------------------------------ transport

async fn serve_stream<S: AsyncRead + AsyncWrite + Unpin>(st: Shared, s: S) -> std::io::Result<()> {
    let mut reader = BufReader::new(s);
    let mut line = String::new();
    (&mut reader).take(MAX_REQUEST).read_line(&mut line).await?;
    let (ok, text) = match serde_json::from_str::<Request>(line.trim_end()) {
        // Commands touch the database and files: run them off the async workers.
        Ok(r) => tokio::task::spawn_blocking(move || run_command(&st, &r.cmd, &r.args))
            .await
            .unwrap_or_else(|e| (false, format!("command failed: {e}"))),
        Err(_) => (false, "bad request".into()),
    };
    let mut s = reader.into_inner();
    s.write_all(format!("{}\n{text}\n", if ok { "OK" } else { "ERR" }).as_bytes()).await?;
    s.shutdown().await
}

async fn read_reply<S: AsyncRead + AsyncWrite + Unpin>(mut s: S, cmd: &str, args: &[String]) -> std::io::Result<(bool, String)> {
    let req = serde_json::to_string(&Request { cmd: cmd.into(), args: args.to_vec() })?;
    s.write_all(format!("{req}\n").as_bytes()).await?;
    let mut reply = String::new();
    s.read_to_string(&mut reply).await?;
    let (head, text) = reply.split_once('\n').unwrap_or((reply.as_str(), ""));
    Ok((head == "OK", text.trim_end().to_owned()))
}

#[cfg(unix)]
pub fn socket_path(data_dir: &Path) -> PathBuf {
    data_dir.join("admin.sock")
}

#[cfg(unix)]
pub async fn serve(st: Shared) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let path = socket_path(&st.cfg.data_dir);
    let _ = std::fs::remove_file(&path);
    let listener = tokio::net::UnixListener::bind(&path)?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    // Accepted streams live in the set: aborting this task (server shutdown) aborts them too.
    let mut running = JoinSet::new();
    loop {
        let (s, _) = listener.accept().await?;
        while running.try_join_next().is_some() {}
        let st = st.clone();
        running.spawn(async move {
            let _ = serve_stream(st, s).await;
        });
    }
}

#[cfg(unix)]
pub async fn client(data_dir: &Path, cmd: &str, args: &[String]) -> std::io::Result<(bool, String)> {
    let s = tokio::net::UnixStream::connect(socket_path(data_dir)).await?;
    read_reply(s, cmd, args).await
}

/// Windows (development only): a local named pipe whose name comes from the data directory.
#[cfg(windows)]
pub fn pipe_name(data_dir: &Path) -> String {
    let abs = std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
    let h = alp_protocol::keys::sha256(abs.to_string_lossy().as_bytes());
    let hex: String = h[..8].iter().map(|b| format!("{b:02x}")).collect();
    format!(r"\\.\pipe\alp-voice-admin-{hex}")
}

#[cfg(windows)]
pub async fn serve(st: Shared) -> std::io::Result<()> {
    use tokio::net::windows::named_pipe::ServerOptions;
    let name = pipe_name(&st.cfg.data_dir);
    let mut server = ServerOptions::new().first_pipe_instance(true).reject_remote_clients(true).create(&name)?;
    let mut running = JoinSet::new();
    loop {
        server.connect().await?;
        let connected = server;
        server = ServerOptions::new().reject_remote_clients(true).create(&name)?;
        while running.try_join_next().is_some() {}
        let st = st.clone();
        running.spawn(async move {
            let _ = serve_stream(st, connected).await;
        });
    }
}

#[cfg(windows)]
pub async fn client(data_dir: &Path, cmd: &str, args: &[String]) -> std::io::Result<(bool, String)> {
    let s = tokio::net::windows::named_pipe::ClientOptions::new().open(pipe_name(data_dir))?;
    read_reply(s, cmd, args).await
}
