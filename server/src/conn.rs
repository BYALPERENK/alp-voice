//! One WebSocket connection (UYELIK §5, §8.1):
//! `hello` → optional `cert-get` / `delete` → `auth` → member session until close.
//!
//! The hello nonce is fresh per connection and used once (by `auth` or `delete`). A failed
//! auth closes the connection; the app reconnects for a new nonce.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use alp_protocol::cert::Cert;
use alp_protocol::profile::Profile;
use alp_protocol::wire::{
    self, AuthOp, Client, ErrorCode, InviteInfo, InviteStatus, MsgFailReason, PROTOCOL_VERSION, Parsed, Proof, Ready,
    ReplacedReason, RoomInfo, Server,
};
use alp_protocol::{backup, keys, sign};
use axum::extract::ws::{Message, WebSocket};
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use tokio::sync::{mpsc, watch};

use crate::db::{CreateError, Id, Invite, RedeemError};
use crate::limits::{Bucket, UnauthPermit};
use crate::state::{Closer, Outbox, Queued, Session, Shared};

/// Pre-auth `cert-get` requests allowed per connection.
const MAX_CERT_GETS: u32 = 3;
/// How long a closing connection may spend flushing what is already queued.
const CLOSE_FLUSH: Duration = Duration::from_secs(2);
/// A single frame that cannot be written in this time means the peer stopped reading.
const SEND_TIMEOUT: Duration = Duration::from_secs(10);

pub fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn err(rid: Option<u32>, code: ErrorCode) -> Server {
    Server::Error { rid, code, cert: None }
}

/// Plain success is sent only when the request asked for an answer (wire.rs).
fn ok(out: &Outbox, rid: Option<u32>) {
    if rid.is_some() {
        out.send(&Server::Ok { rid });
    }
}

struct Member {
    account: Id,
    conn: u64,
}

/// When the connection task ends for any reason (including a panic, even one in the middle of
/// `authenticate`): closes the outbox and removes this connection's session if it is still in
/// the table (found by connection number), telling friends.
struct ConnGuard {
    st: Shared,
    out: Outbox,
    conn: u64,
}

impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.out.close();
        let _auth = self.st.auth_lock();
        self.st.end_connection(self.conn);
    }
}

pub async fn run(socket: WebSocket, st: Shared, permit: UnauthPermit) {
    let conn = st.next_conn_id();
    let (sink, mut stream) = socket.split();
    let (out, rx, close_rx) = st.new_outbox();
    // The writer holds no Outbox: once every Outbox clone is gone or closed it ends.
    let writer = tokio::spawn(writer(sink, rx, close_rx.clone(), out.closer(), st.cfg.limits.ping_interval));
    let guard = ConnGuard { st: st.clone(), out: out.clone(), conn };

    let Ok(nonce) = keys::random::<32>() else {
        drop(guard);
        let _ = writer.await;
        return;
    };
    out.send(&Server::Hello { versions: vec![PROTOCOL_VERSION], nonce });

    let mut rate = Bucket::new(st.cfg.limits.rate);
    let mut rate_large = Bucket::new(st.cfg.limits.rate_large);
    let member = tokio::time::timeout(
        st.cfg.limits.unauth_timeout,
        pre_auth(&st, &mut stream, &out, &nonce, conn, &mut rate, &mut rate_large),
    )
    .await
    .ok()
    .flatten();
    drop(permit);

    if let Some(m) = member {
        session(&st, &mut stream, &out, close_rx, &m, &mut rate, &mut rate_large).await;
    }
    drop(guard);
    if let Ok(true) = writer.await {
        drain_until_peer_closes(&mut stream).await;
    }
}

/// What the peer may still send after our close frame before we stop waiting for its answer.
const DRAIN_FRAMES: usize = 64;
const DRAIN_BYTES: usize = 64 * 1024;

/// After our close frame: reads (and drops) what the peer still sends until it answers with its
/// own close or goes away, for at most [`CLOSE_FLUSH`] and a small frame/byte budget. Closing the
/// socket with unread input turns the TCP close into a reset, and a reset can make the peer
/// discard data it has received but not yet read, e.g. the final `replaced` message.
async fn drain_until_peer_closes(stream: &mut SplitStream<WebSocket>) {
    let _ = tokio::time::timeout(CLOSE_FLUSH, async {
        let mut bytes = 0usize;
        for _ in 0..DRAIN_FRAMES {
            let Some(Ok(m)) = stream.next().await else { return };
            let len = match &m {
                Message::Close(_) => return,
                Message::Text(t) => t.len(),
                Message::Binary(b) | Message::Ping(b) | Message::Pong(b) => b.len(),
            };
            bytes += len;
            if bytes > DRAIN_BYTES {
                return;
            }
        }
    })
    .await;
}

// ------------------------------------------------------------------ reading

enum Frame {
    Text(String),
    /// Ping/pong: activity only.
    Skip,
    Closed,
}

/// Reads one frame and applies the rate limits. Binary frames and rate overruns end the connection.
async fn read_frame(stream: &mut SplitStream<WebSocket>, out: &Outbox, rate: &mut Bucket, rate_large: &mut Bucket) -> Frame {
    match stream.next().await {
        Some(Ok(Message::Text(t))) => {
            let large = t.len() > wire::limits::FRAME;
            if !rate.take() || (large && !rate_large.take()) {
                out.send(&err(None, ErrorCode::RateLimited));
                return Frame::Closed;
            }
            Frame::Text(t.as_str().to_owned())
        }
        Some(Ok(Message::Ping(_) | Message::Pong(_))) => Frame::Skip,
        Some(Ok(Message::Binary(_))) => {
            out.send(&err(None, ErrorCode::BadRequest));
            Frame::Closed
        }
        Some(Ok(Message::Close(_))) | Some(Err(_)) | None => Frame::Closed,
    }
}

/// Parses a frame; a malformed one is answered with `bad-request` and ends the connection.
/// `Some(None)`: unknown type, dropped.
fn parse(text: &str, authenticated: bool, out: &Outbox) -> Option<Option<(Option<u32>, Client)>> {
    match wire::parse_client(text, authenticated) {
        Ok(Parsed::Msg { rid, msg }) => Some(Some((rid, msg))),
        Ok(Parsed::Unknown) => Some(None),
        Err(_) => {
            out.send(&err(None, ErrorCode::BadRequest));
            None
        }
    }
}

async fn pre_auth(
    st: &Shared,
    stream: &mut SplitStream<WebSocket>,
    out: &Outbox,
    nonce: &[u8; 32],
    conn: u64,
    rate: &mut Bucket,
    rate_large: &mut Bucket,
) -> Option<Member> {
    let mut cert_gets = 0;
    loop {
        let text = match read_frame(stream, out, rate, rate_large).await {
            Frame::Text(t) => t,
            Frame::Skip => continue,
            Frame::Closed => return None,
        };
        let Some((rid, msg)) = parse(&text, false, out)? else { continue };
        match msg {
            Client::CertGet { account } => {
                cert_gets += 1;
                if cert_gets > MAX_CERT_GETS {
                    out.send(&err(rid, ErrorCode::RateLimited));
                    return None;
                }
                let cert = match st.db().account(&account) {
                    Ok(a) => a.map(|a| a.cert),
                    Err(e) => {
                        eprintln!("cert-get: database error: {e}");
                        out.send(&err(rid, ErrorCode::Internal));
                        return None;
                    }
                };
                out.send(&Server::Cert { rid, account, cert });
            }
            Client::Delete { account, sig } => {
                delete_self(st, out, rid, nonce, &account, &sig);
                return None;
            }
            Client::Auth { cert, body, sig } => return authenticate(st, out, nonce, conn, &cert, &body, &sig),
            _ => {
                out.send(&err(rid, ErrorCode::BadRequest));
                return None;
            }
        }
    }
}

fn delete_self(st: &Shared, out: &Outbox, rid: Option<u32>, nonce: &[u8; 32], account: &Id, sig: &[u8; 64]) {
    if sign::verify_delete(account, &st.cfg.address, nonce, sig).is_err() {
        out.send(&err(rid, ErrorCode::Unauthorized));
        return;
    }
    let _auth = st.auth_lock();
    match st.delete_accounts(account, false) {
        Ok(ids) if ids.is_empty() => {
            out.send(&err(rid, ErrorCode::UnknownAccount));
        }
        Ok(_) => {
            out.send(&Server::Deleted { rid });
        }
        Err(e) => {
            eprintln!("delete: database error: {e}");
            out.send(&err(rid, ErrorCode::Internal));
        }
    }
}

fn redeem_code(e: RedeemError) -> ErrorCode {
    match e {
        RedeemError::Invalid | RedeemError::SelfInvite => ErrorCode::InviteInvalid,
        RedeemError::Expired => ErrorCode::InviteExpired,
        RedeemError::Used => ErrorCode::InviteUsed,
        RedeemError::Kind => ErrorCode::InviteKind,
        RedeemError::AccountExists => ErrorCode::AccountExists,
        RedeemError::MembersFull | RedeemError::ProofsFull => ErrorCode::Limit,
    }
}

fn invite_info(inv: &Invite, status: InviteStatus) -> InviteInfo {
    InviteInfo { id: inv.id, kind: inv.kind, expires: inv.expires, status }
}

/// Checks the request, updates the account and installs the session, all under the auth
/// lock so that parallel logins of one account are applied one after the other.
fn authenticate(st: &Shared, out: &Outbox, nonce: &[u8; 32], conn: u64, cert_raw: &[u8], body: &[u8], sig: &[u8; 64]) -> Option<Member> {
    let fail = |code: ErrorCode, cert: Option<Vec<u8>>| {
        out.send(&Server::Error { rid: None, code, cert });
        None
    };
    // Signature checks need no lock.
    let Ok(cert) = Cert::parse(cert_raw) else { return fail(ErrorCode::Unauthorized, None) };
    if sign::verify_auth(&cert, &st.cfg.address, nonce, body, sig).is_err() {
        return fail(ErrorCode::Unauthorized, None);
    }
    let Ok(b) = wire::parse_auth_body(body) else { return fail(ErrorCode::BadRequest, None) };
    if b.v != PROTOCOL_VERSION {
        return fail(ErrorCode::Version, None);
    }
    let account = *cert.account();

    let _auth = st.auth_lock();
    let now = now_secs(); // after waiting for the lock, so an expiry check is not stale
    match b.op {
        AuthOp::Register => {
            let Some(r) = b.register else { return fail(ErrorCode::BadRequest, None) };
            let Ok(profile) = Profile::parse(&r.profile, &cert, &st.cfg.address) else {
                return fail(ErrorCode::Profile, None);
            };
            let token_id = keys::invite_id(&r.token);
            let res = st.db().register(
                &token_id,
                &account,
                cert.raw(),
                cert.generation(),
                profile.raw(),
                r.bind.as_ref(),
                now,
                st.invite_limits(),
            );
            match res {
                Err(e) => {
                    eprintln!("register: database error: {e}");
                    return fail(ErrorCode::Internal, None);
                }
                Ok(Err(e)) => return fail(redeem_code(e), None),
                Ok(Ok(inv)) => {
                    // Committed: tell the inviter now, whatever happens to this login later.
                    if let (Some(inviter), Some(bind)) = (inv.inviter, r.bind) {
                        let proof = Proof { invite: token_id, cert: cert.raw().to_vec(), profile: profile.raw().to_vec(), bind };
                        st.send_to(&inviter, &Server::Invite(invite_info(&inv, InviteStatus::Used)));
                        st.send_to(&inviter, &Server::Proof(proof));
                    }
                }
            }
        }
        AuthOp::Login | AuthOp::Recover => {
            let acc = match st.db().account(&account) {
                Ok(Some(a)) => a,
                Ok(None) => return fail(ErrorCode::UnknownAccount, None),
                Err(e) => {
                    eprintln!("login: database error: {e}");
                    return fail(ErrorCode::Internal, None);
                }
            };
            if cert.generation() < acc.generation {
                return fail(ErrorCode::StaleCert, Some(acc.cert));
            }
            if cert.generation() == acc.generation {
                if cert.raw() != acc.cert.as_slice() {
                    return fail(ErrorCode::CertConflict, Some(acc.cert));
                }
                if b.op == AuthOp::Recover {
                    return fail(ErrorCode::StaleCert, Some(acc.cert));
                }
            } else {
                // Higher generation: key renewal, or a server restored from an older backup (§3.3).
                let res = st.db().renew(&account, cert.raw(), cert.generation());
                match res {
                    Ok(Some(_closed)) => {
                        // Committed: the old key loses its session at once and friends learn the
                        // new certificate (and that the account is offline), even if this login
                        // fails below.
                        st.kick(&account, Some(ReplacedReason::KeyRenewed));
                        st.broadcast_to_friends(&account);
                    }
                    Ok(None) => return fail(ErrorCode::StaleCert, None), // cannot happen under the auth lock
                    Err(e) => {
                        eprintln!("renewal: database error: {e}");
                        return fail(ErrorCode::Internal, None);
                    }
                }
            }
        }
    }

    // Database part of `ready`; presence is filled in below under the sessions lock.
    let mut ready = match ready_from_db(st, &account, now) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("ready: database error: {e}");
            return fail(ErrorCode::Internal, None);
        }
    };

    {
        let mut sessions = st.sessions();
        let replace = match sessions.get(&account) {
            None => None,
            // Same app instance reconnecting after a network drop: replace silently.
            Some(old) if old.session == b.session => Some(None),
            Some(_) if b.takeover => Some(Some(ReplacedReason::Takeover)),
            Some(_) => {
                drop(sessions);
                out.send(&Server::Busy);
                return None;
            }
        };
        for f in ready.friends.iter_mut().filter(|f| f.mutual) {
            if let Some(s) = sessions.get(&f.account) {
                f.online = true;
                f.room = s.room.clone();
            }
        }
        // `ready` is queued before the session becomes visible, so it is always the first
        // message after `auth`. If it cannot be queued, the login fails and the old session
        // (if any) is left alone.
        if !out.send(&Server::Ready(Box::new(ready))) {
            return None;
        }
        if let Some(reason) = replace {
            if let Some(old) = sessions.remove(&account) {
                if let Some(reason) = reason {
                    old.out.send(&Server::Replaced { reason });
                }
                old.out.close();
            }
        }
        sessions.insert(account, Session { conn, session: b.session, out: out.clone(), room: None });
    }

    // Still under the auth lock, so this keeps its order with later changes.
    st.broadcast_to_friends(&account);
    drop(_auth);
    Some(Member { account, conn })
}

/// Everything in `ready` except presence. Certificate/profile only for mutual friends.
fn ready_from_db(st: &Shared, account: &Id, now: u64) -> rusqlite::Result<Ready> {
    let db = st.db();
    let acc = db.account(account)?.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
    let mut friends = Vec::new();
    for f in db.listed_by(account)? {
        let other = db.account(&f)?;
        let mutual = other.is_some() && db.is_mutual(account, &f)?;
        friends.push(match other {
            Some(o) if mutual => wire::FriendInfo {
                account: f,
                mutual: true,
                online: false,
                cert: Some(o.cert),
                profile: Some(o.profile),
                room: None,
                gone: false,
            },
            other => wire::FriendInfo {
                account: f,
                mutual: false,
                online: false,
                cert: None,
                profile: None,
                room: None,
                gone: other.is_none(),
            },
        });
    }
    let invites = db.open_invites_of(account, now)?.iter().map(|i| invite_info(i, InviteStatus::Open)).collect();
    let proofs = db
        .proofs_of(account)?
        .into_iter()
        .map(|p| Proof { invite: p.invite, cert: p.cert, profile: p.profile, bind: p.bind })
        .collect();
    Ok(Ready {
        account_generation: acc.generation,
        admin: acc.admin,
        rights: if acc.admin { None } else { Some(acc.rights) },
        friends,
        invites,
        proofs,
    })
}

// ------------------------------------------------------------------ member session

async fn session(
    st: &Shared,
    stream: &mut SplitStream<WebSocket>,
    out: &Outbox,
    mut close: watch::Receiver<bool>,
    me: &Member,
    rate: &mut Bucket,
    rate_large: &mut Bucket,
) {
    let idle = st.cfg.limits.idle_timeout;
    loop {
        let frame = tokio::select! {
            f = tokio::time::timeout(idle, read_frame(stream, out, rate, rate_large)) => match f {
                Ok(f) => f,
                Err(_) => return, // no frame (not even a pong) for the idle timeout
            },
            _ = closed(&mut close) => return,
        };
        let text = match frame {
            Frame::Text(t) => t,
            Frame::Skip => continue,
            Frame::Closed => return,
        };
        let Some(parsed) = parse(&text, true, out) else { return };
        let Some((rid, msg)) = parsed else { continue };
        if handle(st, out, me, rid, msg).is_err() {
            return;
        }
    }
}

struct Fatal;

fn db_fail<T>(out: &Outbox, rid: Option<u32>, what: &str, e: rusqlite::Error) -> Result<T, Fatal> {
    eprintln!("{what}: database error: {e}");
    out.send(&err(rid, ErrorCode::Internal));
    Err(Fatal)
}

fn handle(st: &Shared, out: &Outbox, me: &Member, rid: Option<u32>, msg: Client) -> Result<(), Fatal> {
    // Every member request runs under the auth lock (state.rs). A replacement (takeover, key
    // renewal, deletion) takes the same lock, so it happens either before this check, and the
    // request is refused, or after the request has finished.
    let _auth = st.auth_lock();
    if !st.is_current(&me.account, me.conn) {
        return Err(Fatal);
    }
    let addr = &st.cfg.address;
    let acc = match st.db().account(&me.account) {
        Ok(Some(a)) => a,
        Ok(None) => return Err(Fatal),
        Err(e) => return db_fail(out, rid, "session", e),
    };
    match msg {
        Client::Auth { .. } | Client::CertGet { .. } | Client::Delete { .. } => {
            out.send(&err(rid, ErrorCode::BadRequest));
            return Err(Fatal);
        }

        Client::InviteNew { id, kind } => {
            let now = now_secs();
            let expires = now + st.cfg.limits.invite_ttl.as_secs();
            let res = st.db().create_invite(&id, &acc, kind, now, expires, st.invite_limits());
            match res {
                Ok(Ok(())) => {
                    out.send(&Server::InviteOk { rid, id, expires });
                }
                Ok(Err(CreateError::NoRights)) => {
                    out.send(&err(rid, ErrorCode::NoRights));
                }
                Ok(Err(CreateError::TooMany)) => {
                    out.send(&err(rid, ErrorCode::Limit));
                }
                Ok(Err(CreateError::Taken)) => {
                    out.send(&err(rid, ErrorCode::InviteInvalid));
                }
                Err(e) => return db_fail(out, rid, "invite-new", e),
            }
        }

        Client::InviteCancel { id } => match st.db().cancel_invite(&id, &me.account) {
            Ok(true) => ok(out, rid),
            Ok(false) => {
                out.send(&err(rid, ErrorCode::InviteInvalid));
            }
            Err(e) => return db_fail(out, rid, "invite-cancel", e),
        },

        Client::InviteRedeem { token, profile, bind } => {
            let Ok(cert) = Cert::parse(&acc.cert) else { return db_fail(out, rid, "redeem", rusqlite::Error::InvalidQuery) };
            let Ok(profile) = Profile::parse(&profile, &cert, addr) else {
                out.send(&err(rid, ErrorCode::Profile));
                return Ok(());
            };
            let token_id = keys::invite_id(&token);
            let res = st.db().redeem_friend(&token_id, &me.account, cert.raw(), profile.raw(), &bind, now_secs(), st.invite_limits());
            match res {
                // Completed and acknowledged earlier: the inviter already has it.
                Ok(Ok(None)) => ok(out, rid),
                Ok(Ok(Some(inv))) => {
                    ok(out, rid);
                    if let Some(inviter) = inv.inviter {
                        st.send_to(&inviter, &Server::Invite(invite_info(&inv, InviteStatus::Used)));
                        let proof = Proof { invite: token_id, cert: cert.raw().to_vec(), profile: profile.raw().to_vec(), bind };
                        st.send_to(&inviter, &Server::Proof(proof));
                    }
                }
                Ok(Err(e)) => {
                    out.send(&err(rid, redeem_code(e)));
                }
                Err(e) => return db_fail(out, rid, "redeem", e),
            }
        }

        Client::ProofAck { invite } => match st.db().ack_proof(&invite, &me.account) {
            Ok(_) => ok(out, rid),
            Err(e) => return db_fail(out, rid, "proof-ack", e),
        },

        Client::FriendAdd { account: f } => {
            if f == me.account {
                out.send(&err(rid, ErrorCode::BadRequest));
                return Ok(());
            }
            let res = {
                let mut db = st.db();
                match db.account(&f) {
                    Ok(Some(_)) => db.add_friend(&me.account, &f, st.cfg.limits.max_friends).map(Some),
                    Ok(None) => Ok(None),
                    Err(e) => Err(e),
                }
            };
            match res {
                Ok(None) => {
                    out.send(&err(rid, ErrorCode::UnknownAccount));
                }
                Ok(Some(None)) => {
                    out.send(&err(rid, ErrorCode::Limit));
                }
                Ok(Some(Some(_))) => {
                    ok(out, rid);
                    friend_changed(st, out, me, &f);
                }
                Err(e) => return db_fail(out, rid, "friend-add", e),
            }
        }

        Client::FriendRemove { account: f } => {
            let res = {
                let db = st.db();
                db.is_mutual(&me.account, &f).and_then(|m| db.remove_friend(&me.account, &f).map(|r| (m, r)))
            };
            match res {
                Ok((was_mutual, removed)) => {
                    ok(out, rid);
                    if removed {
                        friend_changed_after_remove(st, out, me, &f, was_mutual);
                    }
                }
                Err(e) => return db_fail(out, rid, "friend-remove", e),
            }
        }

        Client::ProfileSet { profile } => {
            let Ok(cert) = Cert::parse(&acc.cert) else { return db_fail(out, rid, "profile", rusqlite::Error::InvalidQuery) };
            let Ok(new) = Profile::parse(&profile, &cert, addr) else {
                out.send(&err(rid, ErrorCode::Profile));
                return Ok(());
            };
            // A stored profile of an older generation no longer parses against the current
            // certificate; then any sequence number of the new generation is accepted.
            if let Ok(old) = Profile::parse(&acc.profile, &cert, addr) {
                if new.version() <= old.version() {
                    out.send(&err(rid, ErrorCode::Profile));
                    return Ok(());
                }
            }
            if let Err(e) = st.db().update_profile(&me.account, new.raw()) {
                return db_fail(out, rid, "profile", e);
            }
            ok(out, rid);
            st.broadcast_to_friends(&me.account);
        }

        Client::RoomSet { room, count, mode } => {
            if !(1..=8).contains(&count) {
                out.send(&err(rid, ErrorCode::BadRequest));
                return Ok(());
            }
            set_room(st, me, Some(RoomInfo { room, count, mode }));
            ok(out, rid);
            st.broadcast_to_friends(&me.account);
        }

        Client::RoomClear => {
            set_room(st, me, None);
            ok(out, rid);
            st.broadcast_to_friends(&me.account);
        }

        Client::Msg { to, body, sig } => {
            let mutual = match st.db().is_mutual(&me.account, &to) {
                Ok(m) => m,
                Err(e) => return db_fail(out, rid, "msg", e),
            };
            if !mutual {
                out.send(&Server::MsgFail { rid, to, reason: MsgFailReason::NotFriend });
            } else if st.send_to(&to, &Server::Msg { from: me.account, cert: acc.cert, body, sig }) {
                ok(out, rid);
            } else {
                out.send(&Server::MsgFail { rid, to, reason: MsgFailReason::Offline });
            }
        }

        Client::BackupPut { blob } => {
            if blob.len() < backup::NONCE_LEN + backup::TAG_LEN {
                out.send(&err(rid, ErrorCode::BadRequest));
                return Ok(());
            }
            if let Err(e) = st.db().set_backup(&me.account, &blob) {
                return db_fail(out, rid, "backup-put", e);
            }
            ok(out, rid);
        }

        Client::BackupGet => match st.db().backup(&me.account) {
            Ok(blob) => {
                out.send(&Server::Backup { rid, blob });
            }
            Err(e) => return db_fail(out, rid, "backup-get", e),
        },
    }
    Ok(())
}

/// After adding `other`: tell me the entry's state; if the friendship just became mutual, tell
/// the other side too. A one-sided entry is never reported to the other side (UYELIK §4.3).
fn friend_changed(st: &Shared, out: &Outbox, me: &Member, other: &Id) {
    match st.friend_info(&me.account, other) {
        Ok(info) => {
            let mutual = info.mutual;
            out.send(&Server::Friend(Box::new(info)));
            if mutual {
                match st.friend_info(other, &me.account) {
                    Ok(theirs) => {
                        st.send_to(other, &Server::Friend(Box::new(theirs)));
                    }
                    Err(e) => eprintln!("friend state: database error: {e}"),
                }
            }
        }
        Err(e) => eprintln!("friend state: database error: {e}"),
    }
}

/// After removing `other`: tell me; if it was mutual, tell the other side it no longer is.
fn friend_changed_after_remove(st: &Shared, out: &Outbox, me: &Member, other: &Id, was_mutual: bool) {
    match st.friend_info(&me.account, other) {
        Ok(info) => {
            out.send(&Server::Friend(Box::new(info)));
        }
        Err(e) => eprintln!("friend state: database error: {e}"),
    }
    if was_mutual {
        match st.friend_info(other, &me.account) {
            Ok(theirs) => {
                st.send_to(other, &Server::Friend(Box::new(theirs)));
            }
            Err(e) => eprintln!("friend state: database error: {e}"),
        }
    }
}

fn set_room(st: &Shared, me: &Member, room: Option<RoomInfo>) {
    if let Some(s) = st.sessions().get_mut(&me.account) {
        if s.conn == me.conn {
            s.room = room;
        }
    }
}

// ------------------------------------------------------------------ writing

/// Resolves once the connection is marked closed (or the sender is gone). The watch guard is
/// dropped inside, so it never lives across an await of the caller.
async fn closed(rx: &mut watch::Receiver<bool>) {
    let _ = rx.wait_for(|c| *c).await;
}

async fn send_bounded(sink: &mut SplitSink<WebSocket, Message>, m: Message) -> bool {
    matches!(tokio::time::timeout(SEND_TIMEOUT, sink.send(m)).await, Ok(Ok(())))
}

/// Writes queued messages and pings. A message taken from the queue is always written to the
/// end (bounded by [`SEND_TIMEOUT`]); closing never cancels it halfway. On close it flushes
/// what is still queued (e.g. a final `replaced`, `busy` or error) for at most
/// [`CLOSE_FLUSH`], then sends a close frame. Queue byte counters are released by dropping
/// each [`Queued`], whatever path it takes. Returns whether our close frame went out (only then
/// is it worth waiting for the peer's answer).
async fn writer(
    mut sink: SplitSink<WebSocket, Message>,
    mut rx: mpsc::UnboundedReceiver<Queued>,
    mut close: watch::Receiver<bool>,
    closer: Closer,
    ping: Duration,
) -> bool {
    let mut tick = tokio::time::interval(ping);
    tick.tick().await;
    loop {
        // Order: close, then a due ping (so a busy queue cannot postpone pings), then messages.
        let sent = tokio::select! {
            biased;
            _ = closed(&mut close) => break,
            _ = tick.tick() => send_bounded(&mut sink, Message::Ping(Default::default())).await,
            m = rx.recv() => {
                let Some(q) = m else { break };
                send_bounded(&mut sink, Message::Text(q.text.clone().into())).await
                // `q` (and its byte count) is dropped here.
            }
        };
        if !sent {
            // Socket error or the peer stopped reading: end the whole connection, so the
            // reader stops acting for a client that can no longer hear the answers.
            closer.close();
            rx.close();
            return false;
        }
    }
    // Closing: stop new messages, flush what is queued, then the close frame.
    rx.close();
    let closed = tokio::time::timeout(CLOSE_FLUSH, async {
        while let Some(q) = rx.recv().await {
            if sink.send(Message::Text(q.text.clone().into())).await.is_err() {
                return false;
            }
        }
        sink.send(Message::Close(None)).await.is_ok()
    })
    .await;
    // Anything still queued is dropped with `rx`, releasing its bytes.
    matches!(closed, Ok(true))
}
