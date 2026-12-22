//! Shared server state: database, live sessions and byte-limited send queues.
//!
//! Lock order: `auth` → `db` → `sessions`, and `db` is released before `sessions` is taken
//! (never take `db` while holding `sessions`). `auth` is not reentrant and is taken only at the
//! top of: login (`authenticate`), each member request (`handle`), connection end
//! (`ConnGuard`), account deletion, the invite sweeper and admin commands. So every change of
//! persistent state and of the session table, and every notification about it, happens one at
//! a time and in order: a replaced connection cannot act after the replacement, and friends
//! receive presence updates in the order they happened. With at most 100 members and short
//! SQLite statements this global order costs nothing noticeable.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use alp_protocol::wire::{FriendInfo, ReplacedReason, RoomInfo, Server};
use tokio::sync::{mpsc, watch};

use crate::config::Config;
use crate::db::{Db, InviteLimits, Id};
use crate::limits::UnauthPool;

pub struct AppState {
    pub cfg: Config,
    auth: Mutex<()>,
    db: Mutex<Db>,
    /// Held as long as the database is open (see [`crate::lock_data_dir`]); after `db`, so it is
    /// released last.
    _data_lock: Option<std::fs::File>,
    sessions: Mutex<HashMap<Id, Session>>,
    next_conn: AtomicU64,
    /// Bytes waiting in all send queues together.
    queued_total: Arc<AtomicUsize>,
    pub unauth: UnauthPool,
}

/// One logged-in account's live connection.
pub struct Session {
    pub conn: u64,
    pub session: [u8; 16],
    pub out: Outbox,
    pub room: Option<RoomInfo>,
}

pub type Shared = Arc<AppState>;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    // A panic while holding a lock must not take the whole server down: the data behind the
    // locks stays consistent because every change is a single statement or a transaction.
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl AppState {
    pub fn new(cfg: Config, db: Db, data_lock: Option<std::fs::File>) -> Shared {
        let unauth = UnauthPool::new(cfg.limits.unauth_total, cfg.limits.unauth_per_ip);
        Arc::new(AppState {
            cfg,
            auth: Mutex::new(()),
            db: Mutex::new(db),
            _data_lock: data_lock,
            sessions: Mutex::new(HashMap::new()),
            next_conn: AtomicU64::new(1),
            queued_total: Arc::new(AtomicUsize::new(0)),
            unauth,
        })
    }

    pub fn auth_lock(&self) -> MutexGuard<'_, ()> {
        lock(&self.auth)
    }

    pub fn db(&self) -> MutexGuard<'_, Db> {
        lock(&self.db)
    }

    pub fn sessions(&self) -> MutexGuard<'_, HashMap<Id, Session>> {
        lock(&self.sessions)
    }

    pub fn invite_limits(&self) -> InviteLimits {
        let l = &self.cfg.limits;
        InviteLimits { max_members: l.max_members, max_open_invites: l.max_open_invites, max_pending_proofs: l.max_pending_proofs }
    }

    pub fn next_conn_id(&self) -> u64 {
        self.next_conn.fetch_add(1, Ordering::Relaxed)
    }

    pub fn queued_total(&self) -> usize {
        self.queued_total.load(Ordering::Relaxed)
    }

    pub fn new_outbox(&self) -> (Outbox, mpsc::UnboundedReceiver<Queued>, watch::Receiver<bool>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let (close_tx, close_rx) = watch::channel(false);
        let out = Outbox {
            tx,
            queued: Arc::new(AtomicUsize::new(0)),
            total: self.queued_total.clone(),
            per_conn_limit: self.cfg.limits.queue_per_conn,
            total_limit: self.cfg.limits.queue_total,
            close: Arc::new(close_tx),
        };
        (out, rx, close_rx)
    }

    /// Sends to an account if it is online. Returns whether the message was queued.
    pub fn send_to(&self, account: &Id, msg: &Server) -> bool {
        let out = self.sessions().get(account).map(|s| s.out.clone());
        out.is_some_and(|o| o.send(msg))
    }

    /// Removes the session belonging to connection `conn`, if it is still in the table, and
    /// tells friends the account went offline. The caller must hold the auth lock.
    pub fn end_connection(&self, conn: u64) {
        let removed = {
            let mut sessions = self.sessions();
            let account = sessions.iter().find(|(_, s)| s.conn == conn).map(|(a, _)| *a);
            account.inspect(|a| {
                sessions.remove(a);
            })
        };
        if let Some(a) = removed {
            self.broadcast_to_friends(&a);
        }
    }

    /// Replaces the live session of `account` (if any): optional notice, then close.
    pub fn kick(&self, account: &Id, reason: Option<ReplacedReason>) {
        let old = self.sessions().remove(account).map(|s| s.out);
        if let Some(o) = old {
            if let Some(reason) = reason {
                o.send(&Server::Replaced { reason });
            }
            o.close();
        }
    }

    /// Whether `conn` is still the live connection of `account` (not replaced or deleted).
    pub fn is_current(&self, account: &Id, conn: u64) -> bool {
        self.sessions().get(account).is_some_and(|s| s.conn == conn && !s.out.is_closed())
    }

    pub fn is_online(&self, account: &Id) -> bool {
        self.sessions().contains_key(account)
    }

    pub fn online_count(&self) -> usize {
        self.sessions().len()
    }

    /// Builds what `viewer` may see about `other`. Certificate, profile and presence only for
    /// mutual friends (UYELIK §4.3).
    pub fn friend_info(&self, viewer: &Id, other: &Id) -> rusqlite::Result<FriendInfo> {
        let (mutual, acc) = {
            let db = self.db();
            let acc = db.account(other)?;
            let mutual = acc.is_some() && db.is_mutual(viewer, other)?;
            (mutual, acc)
        };
        let Some(acc) = acc else { return Ok(gone(other)) };
        if !mutual {
            return Ok(FriendInfo { account: *other, mutual: false, online: false, cert: None, profile: None, room: None, gone: false });
        }
        let (online, room) = match self.sessions().get(other) {
            Some(s) => (true, s.room.clone()),
            None => (false, None),
        };
        Ok(FriendInfo { account: *other, mutual: true, online, cert: Some(acc.cert), profile: Some(acc.profile), room, gone: false })
    }

    /// Tells every online mutual friend of `account` its current state (presence, room, profile,
    /// certificate). Called after login, logout, room change, profile change, key renewal.
    pub fn broadcast_to_friends(&self, account: &Id) {
        let friends = match self.db().mutual_friends(account) {
            Ok(f) => f,
            Err(e) => {
                eprintln!("broadcast: database error: {e}");
                return;
            }
        };
        for f in friends {
            if !self.is_online(&f) {
                continue;
            }
            match self.friend_info(&f, account) {
                Ok(info) => {
                    self.send_to(&f, &Server::Friend(Box::new(info)));
                }
                Err(e) => eprintln!("broadcast: database error: {e}"),
            }
        }
    }

    /// Deletes an account (and optionally its invitees), closes their sessions and tells the
    /// remaining members who listed them that the entry is gone. Returns the deleted ids.
    /// The caller must hold the auth lock.
    pub fn delete_accounts(&self, id: &Id, with_invitees: bool) -> rusqlite::Result<Vec<Id>> {
        let (ids, listers) = self.db().delete_account(id, with_invitees)?;
        for d in &ids {
            let out = self.sessions().remove(d).map(|s| s.out);
            if let Some(o) = out {
                o.send(&Server::Replaced { reason: ReplacedReason::Deleted });
                o.close();
            }
        }
        for (owner, d) in listers {
            self.send_to(&owner, &Server::Friend(Box::new(gone(&d))));
        }
        Ok(ids)
    }
}

fn gone(id: &Id) -> FriendInfo {
    FriendInfo { account: *id, mutual: false, online: false, cert: None, profile: None, room: None, gone: true }
}

/// A queued message. Its bytes count against the queue limits for exactly as long as it
/// exists: dropping it (written, timed out, cancelled, channel dropped) releases them.
pub struct Queued {
    pub text: String,
    _guard: QueueGuard,
}

struct QueueGuard {
    len: usize,
    queued: Arc<AtomicUsize>,
    total: Arc<AtomicUsize>,
}

impl Drop for QueueGuard {
    fn drop(&mut self) {
        self.queued.fetch_sub(self.len, Ordering::AcqRel);
        self.total.fetch_sub(self.len, Ordering::AcqRel);
    }
}

/// Sending side of one connection. Cheap to clone. Queues are limited by bytes: a connection
/// whose queue would pass its limit, or the server-wide limit, is closed instead (slow reader).
#[derive(Clone)]
pub struct Outbox {
    tx: mpsc::UnboundedSender<Queued>,
    queued: Arc<AtomicUsize>,
    total: Arc<AtomicUsize>,
    per_conn_limit: usize,
    total_limit: usize,
    close: Arc<watch::Sender<bool>>,
}

impl Outbox {
    /// Queues a message. Returns false if it was not queued (connection closing or over limit).
    pub fn send(&self, msg: &Server) -> bool {
        self.send_text(msg.to_json())
    }

    pub fn send_text(&self, text: String) -> bool {
        if self.is_closed() {
            return false;
        }
        let len = text.len();
        let mine = self.queued.fetch_add(len, Ordering::AcqRel) + len;
        let all = self.total.fetch_add(len, Ordering::AcqRel) + len;
        let guard = QueueGuard { len, queued: self.queued.clone(), total: self.total.clone() };
        if mine > self.per_conn_limit || all > self.total_limit {
            drop(guard);
            self.close();
            return false;
        }
        self.tx.send(Queued { text, _guard: guard }).is_ok()
    }

    pub fn close(&self) {
        self.close.send_replace(true);
    }

    /// Closed explicitly, or the writer is gone (socket error).
    pub fn is_closed(&self) -> bool {
        *self.close.borrow() || self.tx.is_closed()
    }

    /// Lets the writer close the connection when the socket fails.
    pub fn closer(&self) -> Closer {
        Closer(self.close.clone())
    }
}

/// Close signal without the ability to queue messages (held by the writer).
pub struct Closer(Arc<watch::Sender<bool>>);

impl Closer {
    pub fn close(&self) {
        self.0.send_replace(true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{Config, Limits};

    fn state(per_conn: usize, total: usize) -> Shared {
        let cfg = Config {
            address: alp_protocol::addr::ServerAddr::parse("ornek.com").unwrap(),
            listen: "127.0.0.1:0".parse().unwrap(),
            data_dir: ".".into(),
            trusted_proxies: vec![],
            proxy_header: "x-forwarded-for".into(),
            limits: Limits { queue_per_conn: per_conn, queue_total: total, ..Limits::default() },
        };
        AppState::new(cfg, Db::open_in_memory().unwrap(), None)
    }

    #[test]
    fn slow_reader_is_closed_and_counters_balance() {
        let st = state(100, 1000);
        let (out, mut rx, _close) = st.new_outbox();
        assert!(out.send_text("a".repeat(60)));
        assert!(!out.is_closed());
        assert!(!out.send_text("b".repeat(60))); // 120 > 100: closed, not queued
        assert!(out.is_closed());
        assert_eq!(st.queued_total(), 60);
        drop(rx.try_recv().unwrap()); // written (or dropped): bytes released
        assert!(rx.try_recv().is_err());
        assert_eq!(st.queued_total(), 0);
        assert!(!out.send_text("c".into())); // after close: dropped
    }

    #[test]
    fn dropping_the_channel_releases_bytes() {
        let st = state(1000, 1000);
        let (out, rx, _close) = st.new_outbox();
        assert!(out.send_text("a".repeat(100)));
        assert_eq!(st.queued_total(), 100);
        drop(rx);
        assert_eq!(st.queued_total(), 0);
        assert!(!out.send_text("b".into())); // receiver gone
        assert_eq!(st.queued_total(), 0);
    }

    #[test]
    fn server_wide_queue_limit() {
        let st = state(1000, 150);
        let (a, _ra, _ca) = st.new_outbox();
        let (b, _rb, _cb) = st.new_outbox();
        assert!(a.send_text("a".repeat(100)));
        assert!(!b.send_text("b".repeat(100))); // total 200 > 150: b closed
        assert!(!a.is_closed());
        assert!(b.is_closed());
        assert_eq!(st.queued_total(), 100);
    }
}
