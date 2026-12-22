//! SQLite storage (UYELIK §8.1 "Saklanan").
//!
//! Stored: account id, certificate, profile, who invited whom, invite rights, open invites
//! (id, kind, expiry), used invites whose proof the inviter has not acknowledged yet, who lists
//! whom as a friend, encrypted list backup. Not stored: IP addresses, last seen, call history,
//! SDP. Presence and rooms live in memory.
//!
//! Invite rows exist only while they matter: open, or used with a proof pending. Cancelled and
//! expired invites are deleted (rights refunded); a used invite is deleted with its proof. The
//! app therefore keeps an invite secret S exactly while the server lists the invite as open or
//! has a pending proof for it.
//!
//! One connection behind a mutex; every call is short. Multi-step changes use transactions.

use std::path::Path;

use alp_protocol::wire::{InviteKind, InviteStatus};
use rusqlite::{Connection, OptionalExtension, params};

pub type Id = [u8; 32];
pub type DbResult<T> = rusqlite::Result<T>;

/// Upper bound for `grant`, so refunds can never overflow the stored count.
pub const MAX_RIGHTS: u32 = 1000;

const SCHEMA_VERSION: i64 = 1;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS accounts(
  id BLOB PRIMARY KEY CHECK(length(id) = 32),
  cert BLOB NOT NULL,
  generation INTEGER NOT NULL CHECK(generation >= 1),
  profile BLOB NOT NULL,
  invited_by BLOB REFERENCES accounts(id) ON DELETE SET NULL,
  admin INTEGER NOT NULL DEFAULT 0,
  rights INTEGER NOT NULL DEFAULT 0 CHECK(rights >= 0),
  backup BLOB
);
CREATE TABLE IF NOT EXISTS invites(
  id BLOB PRIMARY KEY CHECK(length(id) = 32),
  inviter BLOB REFERENCES accounts(id) ON DELETE CASCADE,
  kind INTEGER NOT NULL,
  admin INTEGER NOT NULL DEFAULT 0,
  expires INTEGER NOT NULL,
  status INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS invites_by_inviter ON invites(inviter);
CREATE TABLE IF NOT EXISTS proofs(
  invite BLOB PRIMARY KEY REFERENCES invites(id) ON DELETE CASCADE,
  inviter BLOB NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  redeemer BLOB NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  cert BLOB NOT NULL,
  profile BLOB NOT NULL,
  bind BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS proofs_by_inviter ON proofs(inviter);
CREATE INDEX IF NOT EXISTS proofs_by_redeemer ON proofs(redeemer);
CREATE TABLE IF NOT EXISTS friends(
  owner BLOB NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  friend BLOB NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  PRIMARY KEY(owner, friend)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS friends_by_friend ON friends(friend);
CREATE TABLE IF NOT EXISTS redeemed(
  invite BLOB PRIMARY KEY CHECK(length(invite) = 32),
  redeemer BLOB NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  cert BLOB NOT NULL,
  profile BLOB NOT NULL,
  bind BLOB NOT NULL,
  until INTEGER NOT NULL
);
";

/// How long a completed friend-code use is remembered after the code's expiry, so that the
/// redeemer's identical retry (its answer was lost) still succeeds after the inviter acknowledged.
pub const REDEEMED_KEEP: u64 = 30 * 24 * 3600;

const OPEN: i64 = 0;
const USED: i64 = 1;

#[derive(Clone, Debug)]
pub struct Account {
    pub id: Id,
    pub cert: Vec<u8>,
    pub generation: u32,
    pub profile: Vec<u8>,
    pub invited_by: Option<Id>,
    pub admin: bool,
    pub rights: u32,
}

#[derive(Clone, Debug)]
pub struct Invite {
    pub id: Id,
    pub inviter: Option<Id>,
    pub kind: InviteKind,
    /// The administrator's first invite: the account it creates is an administrator.
    pub admin: bool,
    pub expires: u64,
    pub status: InviteStatus,
}

#[derive(Clone, Debug)]
pub struct StoredProof {
    pub invite: Id,
    pub cert: Vec<u8>,
    pub profile: Vec<u8>,
    pub bind: Id,
}

/// Limits passed in from the configuration.
#[derive(Clone, Copy, Debug)]
pub struct InviteLimits {
    pub max_members: u64,
    pub max_open_invites: u64,
    pub max_pending_proofs: u64,
}

fn kind_to_int(k: InviteKind) -> i64 {
    match k {
        InviteKind::Member => 1,
        InviteKind::Friend => 2,
    }
}

fn kind_from_int(v: i64) -> DbResult<InviteKind> {
    match v {
        1 => Ok(InviteKind::Member),
        2 => Ok(InviteKind::Friend),
        _ => Err(rusqlite::Error::IntegralValueOutOfRange(2, v)),
    }
}

fn status_from_int(v: i64) -> DbResult<InviteStatus> {
    match v {
        OPEN => Ok(InviteStatus::Open),
        USED => Ok(InviteStatus::Used),
        _ => Err(rusqlite::Error::IntegralValueOutOfRange(5, v)),
    }
}

fn id_col(row: &rusqlite::Row, i: usize) -> DbResult<Id> {
    let v: Vec<u8> = row.get(i)?;
    v.try_into().map_err(|_| rusqlite::Error::IntegralValueOutOfRange(i, 0))
}

fn opt_id_col(row: &rusqlite::Row, i: usize) -> DbResult<Option<Id>> {
    let v: Option<Vec<u8>> = row.get(i)?;
    v.map(|v| v.try_into().map_err(|_| rusqlite::Error::IntegralValueOutOfRange(i, 0))).transpose()
}

fn sql_time(v: u64) -> i64 {
    i64::try_from(v).unwrap_or(i64::MAX)
}

fn count(v: i64) -> u64 {
    v.max(0) as u64
}

fn account_row(row: &rusqlite::Row) -> DbResult<Account> {
    Ok(Account {
        id: id_col(row, 0)?,
        cert: row.get(1)?,
        generation: row.get(2)?,
        profile: row.get(3)?,
        invited_by: opt_id_col(row, 4)?,
        admin: row.get::<_, i64>(5)? != 0,
        rights: row.get(6)?,
    })
}

fn invite_row(row: &rusqlite::Row) -> DbResult<Invite> {
    Ok(Invite {
        id: id_col(row, 0)?,
        inviter: opt_id_col(row, 1)?,
        kind: kind_from_int(row.get(2)?)?,
        admin: row.get::<_, i64>(3)? != 0,
        expires: count(row.get(4)?),
        status: status_from_int(row.get(5)?)?,
    })
}

const ACCOUNT_COLS: &str = "id, cert, generation, profile, invited_by, admin, rights";
const INVITE_COLS: &str = "id, inviter, kind, admin, expires, status";

/// Outcome of trying to use an invite token.
#[derive(Debug, PartialEq, Eq)]
pub enum RedeemError {
    Invalid,
    Expired,
    Used,
    Kind,
    AccountExists,
    MembersFull,
    SelfInvite,
    /// The inviter already has too many unacknowledged proofs.
    ProofsFull,
}

#[derive(Debug, PartialEq, Eq)]
pub enum CreateError {
    NoRights,
    Taken,
    TooMany,
}

pub struct Db {
    c: Connection,
}

impl Db {
    pub fn open(path: &Path) -> DbResult<Db> {
        Self::init(Connection::open(path)?)
    }

    #[cfg(test)]
    pub fn open_in_memory() -> DbResult<Db> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(c: Connection) -> DbResult<Db> {
        c.pragma_update(None, "journal_mode", "WAL")?;
        c.pragma_update(None, "synchronous", "NORMAL")?;
        c.pragma_update(None, "foreign_keys", "ON")?;
        c.pragma_update(None, "busy_timeout", 5000)?;
        c.execute_batch(SCHEMA)?;
        let v: Option<i64> = c.query_row("SELECT value FROM meta WHERE key = 'schema'", [], |r| r.get(0)).optional()?;
        match v {
            None => {
                c.execute("INSERT INTO meta(key, value) VALUES('schema', ?1)", [SCHEMA_VERSION])?;
            }
            Some(SCHEMA_VERSION) => {}
            Some(other) => {
                return Err(rusqlite::Error::InvalidParameterName(format!(
                    "database schema {other} is newer than this server ({SCHEMA_VERSION})"
                )));
            }
        }
        Ok(Db { c })
    }

    // ------------------------------------------------------------ accounts

    pub fn account(&self, id: &Id) -> DbResult<Option<Account>> {
        self.c
            .query_row(&format!("SELECT {ACCOUNT_COLS} FROM accounts WHERE id = ?1"), [&id[..]], account_row)
            .optional()
    }

    pub fn accounts(&self) -> DbResult<Vec<Account>> {
        let mut st = self.c.prepare(&format!("SELECT {ACCOUNT_COLS} FROM accounts ORDER BY rowid"))?;
        st.query_map([], account_row)?.collect()
    }

    pub fn member_count(&self) -> DbResult<u64> {
        self.c.query_row("SELECT count(*) FROM accounts", [], |r| r.get::<_, i64>(0)).map(count)
    }

    pub fn admin_exists(&self) -> DbResult<bool> {
        self.c.query_row("SELECT EXISTS(SELECT 1 FROM accounts WHERE admin = 1)", [], |r| r.get(0))
    }

    /// Key renewal (UYELIK §3.3 step 4), one transaction: stores the higher-generation
    /// certificate and deletes the account's open invites, refunding membership rights.
    /// Returns the closed invites, or `None` if the stored generation is not lower (a parallel
    /// login got there first); then nothing changes.
    pub fn renew(&mut self, id: &Id, cert: &[u8], generation: u32) -> DbResult<Option<Vec<Invite>>> {
        let tx = self.c.transaction()?;
        let changed = tx.execute(
            "UPDATE accounts SET cert = ?2, generation = ?3 WHERE id = ?1 AND generation < ?3",
            params![&id[..], cert, generation],
        )?;
        if changed != 1 {
            return Ok(None);
        }
        let open: Vec<Invite> = {
            let mut st = tx.prepare(&format!("SELECT {INVITE_COLS} FROM invites WHERE inviter = ?1 AND status = {OPEN}"))?;
            st.query_map([&id[..]], invite_row)?.collect::<DbResult<_>>()?
        };
        for inv in &open {
            delete_and_refund(&tx, inv)?;
        }
        tx.commit()?;
        Ok(Some(open))
    }

    pub fn update_profile(&self, id: &Id, profile: &[u8]) -> DbResult<()> {
        self.c.execute("UPDATE accounts SET profile = ?2 WHERE id = ?1", params![&id[..], profile])?;
        Ok(())
    }

    /// `rights` must be at most [`MAX_RIGHTS`] (checked by the caller).
    pub fn set_rights(&self, id: &Id, rights: u32) -> DbResult<bool> {
        Ok(self.c.execute("UPDATE accounts SET rights = ?2 WHERE id = ?1 AND admin = 0", params![&id[..], rights])? == 1)
    }

    /// Deletes an account; with `with_invitees` also everyone it invited, recursively.
    /// Returns the deleted ids and, for notifications, the remaining accounts that listed any
    /// of them as a friend. Friend edges, invites and proofs go with them (foreign keys).
    pub fn delete_account(&mut self, id: &Id, with_invitees: bool) -> DbResult<(Vec<Id>, Vec<(Id, Id)>)> {
        let tx = self.c.transaction()?;
        let ids: Vec<Id> = if with_invitees {
            let mut st = tx.prepare(
                "WITH RECURSIVE tree(id) AS (SELECT ?1 UNION SELECT a.id FROM accounts a JOIN tree t ON a.invited_by = t.id)
                 SELECT id FROM tree WHERE id IN (SELECT id FROM accounts)",
            )?;
            st.query_map([&id[..]], |r| id_col(r, 0))?.collect::<DbResult<_>>()?
        } else {
            let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM accounts WHERE id = ?1)", [&id[..]], |r| r.get(0))?;
            if exists { vec![*id] } else { vec![] }
        };
        // (lister, deleted) pairs, collected before the edges disappear.
        let mut listers = Vec::new();
        {
            let mut st = tx.prepare("SELECT owner FROM friends WHERE friend = ?1")?;
            for d in &ids {
                for owner in st.query_map([&d[..]], |r| id_col(r, 0))? {
                    let owner = owner?;
                    if !ids.contains(&owner) {
                        listers.push((owner, *d));
                    }
                }
            }
        }
        for d in &ids {
            tx.execute("DELETE FROM accounts WHERE id = ?1", [&d[..]])?;
        }
        // Used invites whose proof went with a deleted redeemer have no purpose left.
        tx.execute(&format!("DELETE FROM invites WHERE status = {USED} AND id NOT IN (SELECT invite FROM proofs)"), [])?;
        tx.commit()?;
        Ok((ids, listers))
    }

    // ------------------------------------------------------------ registration and invites

    /// Atomically uses a membership invite and creates the account (UYELIK §4.2 step 3).
    /// Single use holds even for two simultaneous attempts: the status update must change one row.
    #[allow(clippy::too_many_arguments)]
    pub fn register(
        &mut self,
        token_id: &Id,
        account: &Id,
        cert: &[u8],
        generation: u32,
        profile: &[u8],
        bind: Option<&Id>,
        now: u64,
        lim: InviteLimits,
    ) -> DbResult<Result<Invite, RedeemError>> {
        let tx = self.c.transaction()?;
        // Checked first: an app that registered but lost the answer repeats the same register
        // and must learn that the account exists (then it logs in), whatever became of the invite.
        // Only the owner of the master key can have produced a certificate for this id.
        let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM accounts WHERE id = ?1)", [&account[..]], |r| r.get(0))?;
        if exists {
            return Ok(Err(RedeemError::AccountExists));
        }
        let inv = tx
            .query_row(&format!("SELECT {INVITE_COLS} FROM invites WHERE id = ?1"), [&token_id[..]], invite_row)
            .optional()?;
        let Some(inv) = inv else { return Ok(Err(RedeemError::Invalid)) };
        if let Some(e) = check_usable(&inv, InviteKind::Member, now) {
            return Ok(Err(e));
        }
        if inv.inviter.is_some() != bind.is_some() {
            return Ok(Err(RedeemError::Invalid));
        }
        let members: i64 = tx.query_row("SELECT count(*) FROM accounts", [], |r| r.get(0))?;
        if count(members) >= lim.max_members {
            return Ok(Err(RedeemError::MembersFull));
        }
        if let Some(inviter) = inv.inviter {
            if pending_proofs(&tx, &inviter)? >= lim.max_pending_proofs {
                return Ok(Err(RedeemError::ProofsFull));
            }
        }
        tx.execute(
            "INSERT INTO accounts(id, cert, generation, profile, invited_by, admin, rights) VALUES(?1, ?2, ?3, ?4, ?5, ?6, 0)",
            params![&account[..], cert, generation, profile, inv.inviter.as_ref().map(|i| &i[..]), inv.admin as i64],
        )?;
        let changed = tx.execute(&format!("UPDATE invites SET status = {USED} WHERE id = ?1 AND status = {OPEN}"), [&token_id[..]])?;
        if changed != 1 {
            return Ok(Err(RedeemError::Used));
        }
        match (inv.inviter, bind) {
            (Some(inviter), Some(bind)) => {
                tx.execute(
                    "INSERT INTO proofs(invite, inviter, redeemer, cert, profile, bind) VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
                    params![&token_id[..], &inviter[..], &account[..], cert, profile, &bind[..]],
                )?;
            }
            // First invite: nothing to report to anyone.
            _ => {
                tx.execute("DELETE FROM invites WHERE id = ?1", [&token_id[..]])?;
            }
        }
        tx.commit()?;
        Ok(Ok(inv))
    }

    /// Existing member uses a friend code. `Ok(Some(invite))`: used now (or the same use repeated
    /// while its proof is pending) — tell the inviter. `Ok(None)`: the same use was completed and
    /// acknowledged earlier — nothing to tell anyone.
    #[allow(clippy::too_many_arguments)]
    pub fn redeem_friend(
        &mut self,
        token_id: &Id,
        redeemer: &Id,
        cert: &[u8],
        profile: &[u8],
        bind: &Id,
        now: u64,
        lim: InviteLimits,
    ) -> DbResult<Result<Option<Invite>, RedeemError>> {
        let tx = self.c.transaction()?;
        let inv = tx
            .query_row(&format!("SELECT {INVITE_COLS} FROM invites WHERE id = ?1"), [&token_id[..]], invite_row)
            .optional()?;
        let Some(inv) = inv else {
            // The row is gone after the inviter's acknowledgement; an identical repeat by the
            // same member is still a success (only the redeemer can produce this bind value).
            let done: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM redeemed WHERE invite = ?1 AND redeemer = ?2 AND cert = ?3 AND profile = ?4 AND bind = ?5 AND until > ?6)",
                params![&token_id[..], &redeemer[..], cert, profile, &bind[..], sql_time(now)],
                |r| r.get(0),
            )?;
            return Ok(if done { Ok(None) } else { Err(RedeemError::Invalid) });
        };
        // The same member repeating exactly the same use whose answer was lost: the proof is
        // already stored, report success again (the live notice to the inviter then carries the
        // same content as the stored proof). Anything else is a second use. Once the inviter
        // acknowledged the proof the row is gone: `Invalid`.
        if inv.status == InviteStatus::Used && inv.kind == InviteKind::Friend {
            let same: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM proofs WHERE invite = ?1 AND redeemer = ?2 AND cert = ?3 AND profile = ?4 AND bind = ?5)",
                params![&token_id[..], &redeemer[..], cert, profile, &bind[..]],
                |r| r.get(0),
            )?;
            if same {
                return Ok(Ok(Some(inv)));
            }
        }
        if let Some(e) = check_usable(&inv, InviteKind::Friend, now) {
            return Ok(Err(e));
        }
        let Some(inviter) = inv.inviter else { return Ok(Err(RedeemError::Invalid)) };
        if inviter == *redeemer {
            return Ok(Err(RedeemError::SelfInvite));
        }
        if pending_proofs(&tx, &inviter)? >= lim.max_pending_proofs {
            return Ok(Err(RedeemError::ProofsFull));
        }
        let changed = tx.execute(&format!("UPDATE invites SET status = {USED} WHERE id = ?1 AND status = {OPEN}"), [&token_id[..]])?;
        if changed != 1 {
            return Ok(Err(RedeemError::Used));
        }
        tx.execute(
            "INSERT INTO proofs(invite, inviter, redeemer, cert, profile, bind) VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
            params![&token_id[..], &inviter[..], &redeemer[..], cert, profile, &bind[..]],
        )?;
        tx.commit()?;
        Ok(Ok(Some(inv)))
    }

    /// Open, not yet expired invites of an account.
    pub fn open_invites_of(&self, inviter: &Id, now: u64) -> DbResult<Vec<Invite>> {
        let mut st = self
            .c
            .prepare(&format!("SELECT {INVITE_COLS} FROM invites WHERE inviter = ?1 AND status = {OPEN} AND expires > ?2 ORDER BY rowid"))?;
        st.query_map(params![&inviter[..], sql_time(now)], invite_row)?.collect()
    }

    /// Creates a member's invite, spending a right for a membership invite unless the account
    /// is an administrator. Open (unexpired) invites per account are limited.
    pub fn create_invite(
        &mut self,
        id: &Id,
        inviter: &Account,
        kind: InviteKind,
        now: u64,
        expires: u64,
        lim: InviteLimits,
    ) -> DbResult<Result<(), CreateError>> {
        let tx = self.c.transaction()?;
        let open: i64 = tx.query_row(
            &format!("SELECT count(*) FROM invites WHERE inviter = ?1 AND status = {OPEN} AND expires > ?2"),
            params![&inviter.id[..], sql_time(now)],
            |r| r.get(0),
        )?;
        if count(open) >= lim.max_open_invites {
            return Ok(Err(CreateError::TooMany));
        }
        if kind == InviteKind::Member && !inviter.admin {
            let changed = tx.execute("UPDATE accounts SET rights = rights - 1 WHERE id = ?1 AND rights > 0", [&inviter.id[..]])?;
            if changed != 1 {
                return Ok(Err(CreateError::NoRights));
            }
        }
        let inserted = tx.execute(
            &format!("INSERT OR IGNORE INTO invites(id, inviter, kind, admin, expires, status) VALUES(?1, ?2, ?3, 0, ?4, {OPEN})"),
            params![&id[..], &inviter.id[..], kind_to_int(kind), sql_time(expires)],
        )?;
        if inserted != 1 {
            return Ok(Err(CreateError::Taken));
        }
        tx.commit()?;
        Ok(Ok(()))
    }

    /// The administrator's first invite (no inviter). Earlier unused first invites are deleted.
    /// Returns false (and changes nothing) if an administrator account already exists.
    pub fn create_first_invite(&mut self, id: &Id, expires: u64) -> DbResult<bool> {
        let tx = self.c.transaction()?;
        let admin: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM accounts WHERE admin = 1)", [], |r| r.get(0))?;
        if admin {
            return Ok(false);
        }
        tx.execute(&format!("DELETE FROM invites WHERE inviter IS NULL AND status = {OPEN}"), [])?;
        tx.execute(
            &format!("INSERT INTO invites(id, inviter, kind, admin, expires, status) VALUES(?1, NULL, ?2, 1, ?3, {OPEN})"),
            params![&id[..], kind_to_int(InviteKind::Member), sql_time(expires)],
        )?;
        tx.commit()?;
        Ok(true)
    }

    /// Deletes one open invite of `inviter` and returns a spent right. `false`: not open / not theirs.
    pub fn cancel_invite(&mut self, id: &Id, inviter: &Id) -> DbResult<bool> {
        let tx = self.c.transaction()?;
        let inv = tx
            .query_row(
                &format!("SELECT {INVITE_COLS} FROM invites WHERE id = ?1 AND inviter = ?2 AND status = {OPEN}"),
                params![&id[..], &inviter[..]],
                invite_row,
            )
            .optional()?;
        let Some(inv) = inv else { return Ok(false) };
        delete_and_refund(&tx, &inv)?;
        tx.commit()?;
        Ok(true)
    }

    /// Deletes expired open invites (refunding rights) and returns them for notifications.
    pub fn sweep(&mut self, now: u64) -> DbResult<Vec<Invite>> {
        let tx = self.c.transaction()?;
        let expired: Vec<Invite> = {
            let mut st = tx.prepare(&format!("SELECT {INVITE_COLS} FROM invites WHERE status = {OPEN} AND expires <= ?1"))?;
            st.query_map([sql_time(now)], invite_row)?.collect::<DbResult<_>>()?
        };
        for inv in &expired {
            delete_and_refund(&tx, inv)?;
        }
        tx.execute("DELETE FROM redeemed WHERE until <= ?1", [sql_time(now)])?;
        tx.commit()?;
        Ok(expired)
    }

    // ------------------------------------------------------------ proofs

    pub fn proofs_of(&self, inviter: &Id) -> DbResult<Vec<StoredProof>> {
        let mut st = self.c.prepare("SELECT invite, cert, profile, bind FROM proofs WHERE inviter = ?1 ORDER BY rowid")?;
        st.query_map([&inviter[..]], |r| Ok(StoredProof { invite: id_col(r, 0)?, cert: r.get(1)?, profile: r.get(2)?, bind: id_col(r, 3)? }))?
            .collect()
    }

    /// The inviter processed a proof: the proof and its used invite are deleted. A friend-code
    /// use is remembered (see [`REDEEMED_KEEP`]) so the redeemer's lost answer can be repeated.
    pub fn ack_proof(&mut self, invite: &Id, inviter: &Id) -> DbResult<bool> {
        let tx = self.c.transaction()?;
        tx.execute(
            &format!(
                "INSERT OR REPLACE INTO redeemed(invite, redeemer, cert, profile, bind, until)
                 SELECT p.invite, p.redeemer, p.cert, p.profile, p.bind, i.expires + ?3
                 FROM proofs p JOIN invites i ON i.id = p.invite
                 WHERE p.invite = ?1 AND p.inviter = ?2 AND i.kind = {}",
                kind_to_int(InviteKind::Friend)
            ),
            params![&invite[..], &inviter[..], sql_time(REDEEMED_KEEP)],
        )?;
        let n = tx.execute("DELETE FROM proofs WHERE invite = ?1 AND inviter = ?2", params![&invite[..], &inviter[..]])?;
        if n == 1 {
            tx.execute(&format!("DELETE FROM invites WHERE id = ?1 AND status = {USED}"), [&invite[..]])?;
        }
        tx.commit()?;
        Ok(n == 1)
    }

    // ------------------------------------------------------------ friends

    /// Accounts that `owner` lists as friends.
    pub fn listed_by(&self, owner: &Id) -> DbResult<Vec<Id>> {
        let mut st = self.c.prepare("SELECT friend FROM friends WHERE owner = ?1")?;
        st.query_map([&owner[..]], |r| id_col(r, 0))?.collect()
    }

    /// Accounts listed by `owner` that also list `owner`.
    pub fn mutual_friends(&self, owner: &Id) -> DbResult<Vec<Id>> {
        let mut st = self.c.prepare(
            "SELECT a.friend FROM friends a JOIN friends b ON b.owner = a.friend AND b.friend = a.owner WHERE a.owner = ?1",
        )?;
        st.query_map([&owner[..]], |r| id_col(r, 0))?.collect()
    }

    pub fn is_mutual(&self, a: &Id, b: &Id) -> DbResult<bool> {
        self.c.query_row(
            "SELECT EXISTS(SELECT 1 FROM friends WHERE owner = ?1 AND friend = ?2)
                AND EXISTS(SELECT 1 FROM friends WHERE owner = ?2 AND friend = ?1)",
            params![&a[..], &b[..]],
            |r| r.get(0),
        )
    }

    pub fn friend_count(&self, owner: &Id) -> DbResult<u64> {
        self.c.query_row("SELECT count(*) FROM friends WHERE owner = ?1", [&owner[..]], |r| r.get::<_, i64>(0)).map(count)
    }

    /// Adds an edge unless the list is full. `Ok(None)`: full; `Ok(Some(false))`: already there.
    pub fn add_friend(&mut self, owner: &Id, friend: &Id, max: u64) -> DbResult<Option<bool>> {
        let tx = self.c.transaction()?;
        let exists: bool =
            tx.query_row("SELECT EXISTS(SELECT 1 FROM friends WHERE owner = ?1 AND friend = ?2)", params![&owner[..], &friend[..]], |r| r.get(0))?;
        if exists {
            return Ok(Some(false));
        }
        let n: i64 = tx.query_row("SELECT count(*) FROM friends WHERE owner = ?1", [&owner[..]], |r| r.get(0))?;
        if count(n) >= max {
            return Ok(None);
        }
        tx.execute("INSERT INTO friends(owner, friend) VALUES(?1, ?2)", params![&owner[..], &friend[..]])?;
        tx.commit()?;
        Ok(Some(true))
    }

    pub fn remove_friend(&self, owner: &Id, friend: &Id) -> DbResult<bool> {
        Ok(self.c.execute("DELETE FROM friends WHERE owner = ?1 AND friend = ?2", params![&owner[..], &friend[..]])? == 1)
    }

    // ------------------------------------------------------------ backup blob

    pub fn set_backup(&self, id: &Id, blob: &[u8]) -> DbResult<()> {
        self.c.execute("UPDATE accounts SET backup = ?2 WHERE id = ?1", params![&id[..], blob])?;
        Ok(())
    }

    pub fn backup(&self, id: &Id) -> DbResult<Option<Vec<u8>>> {
        self.c
            .query_row("SELECT backup FROM accounts WHERE id = ?1", [&id[..]], |r| r.get::<_, Option<Vec<u8>>>(0))
            .optional()
            .map(Option::flatten)
    }

    // ------------------------------------------------------------ maintenance

    pub fn open_invites_total(&self) -> DbResult<u64> {
        self.c.query_row(&format!("SELECT count(*) FROM invites WHERE status = {OPEN}"), [], |r| r.get::<_, i64>(0)).map(count)
    }
}

/// Consistent copy of the database file into `dest` (UYELIK §8.3). Uses its own read-only
/// connection, so the server's connection (and its mutex) is not held while copying.
pub fn backup_file(db_path: &Path, dest: &Path) -> DbResult<()> {
    let c = Connection::open_with_flags(db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    c.pragma_update(None, "busy_timeout", 5000)?;
    let p = dest.to_str().ok_or_else(|| rusqlite::Error::InvalidPath(dest.to_path_buf()))?;
    c.execute("VACUUM INTO ?1", [p])?;
    Ok(())
}

/// `table.column` of every table.
fn columns(c: &Connection) -> DbResult<Vec<String>> {
    c.prepare("SELECT m.name || '.' || p.name FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type = 'table'")?
        .query_map([], |r| r.get(0))?
        .collect()
}

/// Writes everything still in the WAL into the database file, so that the file alone is
/// complete. Only while nobody else uses the database.
pub fn checkpoint(path: &Path) -> DbResult<()> {
    let c = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    let busy: i64 = c.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))?;
    if busy != 0 {
        return Err(rusqlite::Error::InvalidParameterName("the database is in use".into()));
    }
    Ok(())
}

/// The file's content is damaged (not a disk, lock or permission problem).
pub fn is_damaged(e: &rusqlite::Error) -> bool {
    matches!(e.sqlite_error_code(), Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase))
}

/// Checks that a file is an intact database of this server; returns its member count.
pub fn check_backup(path: &Path) -> Result<u64, String> {
    let c = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| e.to_string())?;
    let ok: String = c.query_row("PRAGMA integrity_check(1)", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    if ok != "ok" {
        return Err(ok);
    }
    let v: i64 = c.query_row("SELECT value FROM meta WHERE key = 'schema'", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    if v != SCHEMA_VERSION {
        return Err(format!("incompatible database schema (version {v}, this server uses {SCHEMA_VERSION})"));
    }
    let broken: bool = c.prepare("PRAGMA foreign_key_check").and_then(|mut s| s.exists([])).map_err(|e| e.to_string())?;
    if broken {
        return Err("records refer to accounts or invites that do not exist".into());
    }
    let has = columns(&c).map_err(|e| e.to_string())?;
    let fresh = Connection::open_in_memory().and_then(|m| m.execute_batch(SCHEMA).and_then(|_| columns(&m))).map_err(|e| e.to_string())?;
    if let Some(missing) = fresh.iter().find(|x| !has.contains(x)) {
        return Err(format!("{missing} is missing"));
    }
    c.query_row("SELECT count(*) FROM accounts", [], |r| r.get::<_, i64>(0)).map(count).map_err(|e| e.to_string())
}

fn pending_proofs(tx: &rusqlite::Transaction, inviter: &Id) -> DbResult<u64> {
    tx.query_row("SELECT count(*) FROM proofs WHERE inviter = ?1", [&inviter[..]], |r| r.get::<_, i64>(0)).map(count)
}

fn check_usable(inv: &Invite, kind: InviteKind, now: u64) -> Option<RedeemError> {
    if inv.status == InviteStatus::Used {
        return Some(RedeemError::Used);
    }
    if inv.expires <= now {
        return Some(RedeemError::Expired);
    }
    if inv.kind != kind {
        return Some(RedeemError::Kind);
    }
    None
}

fn delete_and_refund(tx: &rusqlite::Transaction, inv: &Invite) -> DbResult<()> {
    let changed = tx.execute(&format!("DELETE FROM invites WHERE id = ?1 AND status = {OPEN}"), [&inv.id[..]])?;
    if changed == 1 && inv.kind == InviteKind::Member {
        if let Some(inviter) = inv.inviter {
            tx.execute("UPDATE accounts SET rights = rights + 1 WHERE id = ?1 AND admin = 0", [&inviter[..]])?;
        }
    }
    Ok(())
}
