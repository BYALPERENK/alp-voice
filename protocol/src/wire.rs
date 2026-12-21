//! WebSocket messages between the app and the rendezvous server (UYELIK §8.1).
//!
//! Text frames carrying one JSON object each, tagged by `"t"`. Binary values are unpadded
//! base64url. An optional `"rid"` (request id) on a client message is echoed in its reply.
//! Errors are always sent; a plain `ok` only when the request carried a `rid`. The replies to
//! `auth` (`ready` / `busy` / `error`) carry no rid: before authentication the exchange is
//! strictly one request at a time.
//! Unknown fields are ignored; a message whose `"t"` is unknown is dropped (forward
//! compatibility), but a known type with bad content is a protocol error. Duplicate keys
//! are rejected by serde for structs.
//!
//! Signed parts (`AUTH` body, `MSG` body) travel as base64url of the exact bytes that were
//! signed and are verified before they are parsed.

use serde::{Deserialize, Serialize};

use crate::b64;

pub const PROTOCOL_VERSION: u32 = 1;
pub const WS_PATH: &str = "/ws";

/// Frame size limits in bytes of JSON text (UYELIK §8.1, base64 adds 4/3).
pub mod limits {
    /// Before authentication (hello exchange, auth, cert lookup, delete).
    pub const PRE_AUTH_FRAME: usize = 4 * 1024;
    /// Default for authenticated messages.
    pub const FRAME: usize = 4 * 1024;
    /// Signed `MSG` body (decoded bytes) and its frame.
    pub const MSG_BODY: usize = 32 * 1024;
    pub const MSG_FRAME: usize = 48 * 1024;
    /// Backup blob (decoded bytes) and its frame.
    pub const BACKUP_BLOB: usize = crate::backup::MAX_BLOB;
    pub const BACKUP_FRAME: usize = 96 * 1024;
    /// Largest frame the server's WebSocket layer accepts at all.
    pub const MAX_FRAME: usize = BACKUP_FRAME;
    /// Largest frame the app accepts from the server (`ready` lists up to 100 friends with
    /// certificate and profile, plus proofs).
    pub const SERVER_FRAME: usize = 512 * 1024;
}

/// Result of parsing one frame.
#[derive(Debug, PartialEq, Eq)]
pub enum Parsed<T> {
    Msg { rid: Option<u32>, msg: T },
    /// Valid JSON object with a type this version does not know: dropped.
    Unknown,
}

/// Server side: strict JSON, size limit by type (pre-auth frames are always small), unknown
/// types dropped, known types parsed fully.
pub fn parse_client(text: &str, authenticated: bool) -> crate::Result<Parsed<Client>> {
    use crate::Error;
    let outer = if authenticated { limits::MAX_FRAME } else { limits::PRE_AUTH_FRAME };
    if text.len() > outer {
        return Err(Error::TooLarge);
    }
    crate::strict_json::check_no_arrays(text.as_bytes())?;
    let env: Envelope = serde_json::from_str(text).map_err(|_| Error::Format("envelope"))?;
    let known = Client::is_known(&env.t);
    // Unknown types get the default limit too, so padding cannot hide behind a new tag.
    let limit = if !authenticated {
        limits::PRE_AUTH_FRAME
    } else if known {
        Client::frame_limit(&env.t)
    } else {
        limits::FRAME
    };
    if text.len() > limit {
        return Err(Error::TooLarge);
    }
    if !known {
        return Ok(Parsed::Unknown);
    }
    let msg: Client = serde_json::from_str(text).map_err(|_| Error::Format("message"))?;
    msg.check_sizes()?;
    Ok(Parsed::Msg { rid: env.rid, msg })
}

/// App side counterpart of [`parse_client`].
pub fn parse_server(text: &str) -> crate::Result<Parsed<Server>> {
    use crate::Error;
    if text.len() > limits::SERVER_FRAME {
        return Err(Error::TooLarge);
    }
    crate::strict_json::check(text.as_bytes())?;
    let env: Envelope = serde_json::from_str(text).map_err(|_| Error::Format("envelope"))?;
    if !Server::is_known(&env.t) {
        return Ok(Parsed::Unknown);
    }
    let msg: Server = serde_json::from_str(text).map_err(|_| Error::Format("message"))?;
    Ok(Parsed::Msg { rid: env.rid, msg })
}

/// Parses the signed AUTH body (after its signature was verified). `register` must be present
/// exactly when `op` is `register`.
pub fn parse_auth_body(bytes: &[u8]) -> crate::Result<AuthBody> {
    use crate::Error;
    if bytes.len() > limits::PRE_AUTH_FRAME {
        return Err(Error::TooLarge);
    }
    crate::strict_json::check_no_arrays(bytes)?;
    let b: AuthBody = serde_json::from_slice(bytes).map_err(|_| Error::Format("auth body"))?;
    if (b.op == AuthOp::Register) != b.register.is_some() {
        return Err(Error::Format("auth body register field"));
    }
    if b.register.as_ref().is_some_and(|r| r.profile.len() > crate::profile::MAX_RECORD_LEN) {
        return Err(Error::TooLarge);
    }
    Ok(b)
}

/// Reads only the tag and request id; used to drop unknown types and to pick the size limit.
#[derive(Deserialize)]
pub struct Envelope {
    pub t: String,
    #[serde(default)]
    pub rid: Option<u32>,
}

// ---------------------------------------------------------------- client → server

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(tag = "t", rename_all = "kebab-case")]
pub enum Client {
    /// First authenticated step. `cert` is the device certificate record; `body` is an
    /// [`AuthBody`] as JSON bytes; `sig` is AUTH over (server address, hello nonce, account,
    /// generation, body) with the certificate's device key.
    Auth {
        #[serde(with = "b64::bytes")]
        cert: Vec<u8>,
        #[serde(with = "b64::bytes")]
        body: Vec<u8>,
        #[serde(with = "b64::array")]
        sig: [u8; 64],
    },
    /// Before authentication: latest certificate the server holds for an account
    /// (recovery, UYELIK §3.3 step 1). Certificates are public.
    CertGet {
        #[serde(with = "b64::array")]
        account: [u8; 32],
    },
    /// Before authentication: delete the account. `sig` is DELETE with the master key over
    /// (server address, hello nonce, account). Uses up the connection's nonce.
    Delete {
        #[serde(with = "b64::array")]
        account: [u8; 32],
        #[serde(with = "b64::array")]
        sig: [u8; 64],
    },
    /// Announce a new invite. `id` = SHA-256(T). The server answers with the expiry to put in the code.
    InviteNew {
        #[serde(with = "b64::array")]
        id: [u8; 32],
        kind: InviteKind,
    },
    InviteCancel {
        #[serde(with = "b64::array")]
        id: [u8; 32],
    },
    /// Existing member uses a friend code (`ALPA1`). New members use the code inside `auth`.
    InviteRedeem {
        #[serde(with = "b64::array")]
        token: [u8; 32],
        #[serde(with = "b64::bytes")]
        profile: Vec<u8>,
        #[serde(with = "b64::array")]
        bind: [u8; 32],
    },
    /// Inviter processed a proof (accepted or rejected); the server may forget it.
    ProofAck {
        #[serde(with = "b64::array")]
        invite: [u8; 32],
    },
    FriendAdd {
        #[serde(with = "b64::array")]
        account: [u8; 32],
    },
    FriendRemove {
        #[serde(with = "b64::array")]
        account: [u8; 32],
    },
    ProfileSet {
        #[serde(with = "b64::bytes")]
        profile: Vec<u8>,
    },
    /// Room visibility for friends. Unsigned and display-only (UYELIK §6.1).
    RoomSet {
        #[serde(with = "b64::array")]
        room: [u8; 16],
        count: u8,
        mode: JoinMode,
    },
    RoomClear,
    /// Signed message to a mutual friend; relayed as is, never stored.
    Msg {
        #[serde(with = "b64::array")]
        to: [u8; 32],
        #[serde(with = "b64::bytes")]
        body: Vec<u8>,
        #[serde(with = "b64::array")]
        sig: [u8; 64],
    },
    BackupPut {
        #[serde(with = "b64::bytes")]
        blob: Vec<u8>,
    },
    BackupGet,
}

impl Client {
    /// Limits on decoded binary fields (the frame limit alone allows more after base64).
    pub fn check_sizes(&self) -> crate::Result<()> {
        use crate::Error;
        let ok = match self {
            Client::Msg { body, .. } => body.len() <= limits::MSG_BODY,
            Client::BackupPut { blob } => blob.len() <= limits::BACKUP_BLOB,
            Client::Auth { cert, body, .. } => {
                if cert.len() != crate::cert::RECORD_LEN {
                    return Err(Error::Format("certificate length"));
                }
                body.len() <= limits::PRE_AUTH_FRAME
            }
            Client::InviteRedeem { profile, .. } | Client::ProfileSet { profile } => profile.len() <= crate::profile::MAX_RECORD_LEN,
            _ => true,
        };
        if ok { Ok(()) } else { Err(Error::TooLarge) }
    }

    /// Largest JSON frame accepted for a message type (by tag).
    pub fn frame_limit(tag: &str) -> usize {
        match tag {
            "msg" => limits::MSG_FRAME,
            "backup-put" => limits::BACKUP_FRAME,
            _ => limits::FRAME,
        }
    }

    pub fn is_known(tag: &str) -> bool {
        matches!(
            tag,
            "auth" | "cert-get" | "delete" | "invite-new" | "invite-cancel" | "invite-redeem" | "proof-ack"
                | "friend-add" | "friend-remove" | "profile-set" | "room-set" | "room-clear" | "msg"
                | "backup-put" | "backup-get"
        )
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum InviteKind {
    /// `ALPU1`: creates an account; costs an invite right.
    Member,
    /// `ALPA1`: between existing members; free.
    Friend,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum AuthOp {
    /// Normal login. A certificate with a higher generation than stored is accepted
    /// (server restored from backup, UYELIK §3.3).
    Login,
    /// New account with a membership invite token.
    Register,
    /// Key renewal: the certificate's generation must be higher than the stored one.
    Recover,
}

/// Signed content of [`Client::Auth`].
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct AuthBody {
    pub v: u32,
    pub op: AuthOp,
    /// Random per app start; reconnecting with the same id replaces the old connection.
    #[serde(with = "b64::array")]
    pub session: [u8; 16],
    /// Take over an account that is open elsewhere (after the user agreed).
    #[serde(default)]
    pub takeover: bool,
    /// Only for `register`. An explicit `null` is rejected (absent and null are not two spellings).
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub register: Option<Register>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct Register {
    #[serde(with = "b64::array")]
    pub token: [u8; 32],
    #[serde(with = "b64::bytes")]
    pub profile: Vec<u8>,
    /// Absent only for the administrator's first invite (no inviter to bind to).
    #[serde(default, skip_serializing_if = "Option::is_none", with = "opt_array32")]
    pub bind: Option<[u8; 32]>,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum JoinMode {
    /// Friends can join directly.
    Open,
    /// The host is asked each time.
    Ask,
}

// ---------------------------------------------------------------- server → client

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(tag = "t", rename_all = "kebab-case")]
pub enum Server {
    Hello {
        versions: Vec<u32>,
        #[serde(with = "b64::array")]
        nonce: [u8; 32],
    },
    Ready(Box<Ready>),
    /// The account is open in another session; the connection closes.
    Busy,
    /// This session was replaced (takeover or key renewal); the connection closes and the
    /// app must not reconnect on its own.
    Replaced { reason: ReplacedReason },
    Error {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rid: Option<u32>,
        code: ErrorCode,
        /// Certificate the server holds, for `cert-conflict` / `stale-cert`.
        #[serde(default, skip_serializing_if = "Option::is_none", with = "opt_bytes")]
        cert: Option<Vec<u8>>,
    },
    /// Generic success for requests without a specific answer.
    Ok {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rid: Option<u32>,
    },
    Cert {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rid: Option<u32>,
        #[serde(with = "b64::array")]
        account: [u8; 32],
        #[serde(default, skip_serializing_if = "Option::is_none", with = "opt_bytes")]
        cert: Option<Vec<u8>>,
    },
    Deleted {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rid: Option<u32>,
    },
    InviteOk {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rid: Option<u32>,
        #[serde(with = "b64::array")]
        id: [u8; 32],
        /// Unix seconds; goes into the code.
        expires: u64,
    },
    /// Status change of one of the account's invites (also listed in `ready`).
    Invite(InviteInfo),
    /// Someone used one of this account's invites. Verify, pin, then `proof-ack`.
    Proof(Proof),
    /// State of one entry of the account's friend list.
    Friend(Box<FriendInfo>),
    Msg {
        #[serde(with = "b64::array")]
        from: [u8; 32],
        /// Sender's current certificate as the server holds it (UYELIK §3.4).
        #[serde(with = "b64::bytes")]
        cert: Vec<u8>,
        #[serde(with = "b64::bytes")]
        body: Vec<u8>,
        #[serde(with = "b64::array")]
        sig: [u8; 64],
    },
    /// A `msg` could not be delivered (never queued for later).
    MsgFail {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rid: Option<u32>,
        #[serde(with = "b64::array")]
        to: [u8; 32],
        reason: MsgFailReason,
    },
    Backup {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rid: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none", with = "opt_bytes")]
        blob: Option<Vec<u8>>,
    },
}

impl Server {
    pub fn is_known(tag: &str) -> bool {
        matches!(
            tag,
            "hello" | "ready" | "busy" | "replaced" | "error" | "ok" | "cert" | "deleted" | "invite-ok" | "invite"
                | "proof" | "friend" | "msg" | "msg-fail" | "backup"
        )
    }

    pub fn to_json(&self) -> String {
        serde_json::to_string(self).expect("server messages always serialize")
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct Ready {
    pub account_generation: u32,
    pub admin: bool,
    /// Membership invites this account may still create; `None` = unlimited (administrator).
    pub rights: Option<u32>,
    pub friends: Vec<FriendInfo>,
    /// Open invites only. The app keeps an invite secret S while its invite is listed here or
    /// has a pending proof below, and deletes it otherwise.
    pub invites: Vec<InviteInfo>,
    pub proofs: Vec<Proof>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct FriendInfo {
    #[serde(with = "b64::array")]
    pub account: [u8; 32],
    /// Both sides list each other. Only then are the fields below filled in.
    pub mutual: bool,
    #[serde(default)]
    pub online: bool,
    #[serde(default, skip_serializing_if = "Option::is_none", with = "opt_bytes")]
    pub cert: Option<Vec<u8>>,
    /// After a key renewal this can still be the profile of the previous generation, which no
    /// longer verifies against `cert`; the app keeps the last accepted name until a profile
    /// of the current generation arrives (UYELIK §3.4).
    #[serde(default, skip_serializing_if = "Option::is_none", with = "opt_bytes")]
    pub profile: Option<Vec<u8>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room: Option<RoomInfo>,
    /// True when the account no longer exists on the server.
    #[serde(default)]
    pub gone: bool,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct RoomInfo {
    #[serde(with = "b64::array")]
    pub room: [u8; 16],
    pub count: u8,
    pub mode: JoinMode,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct InviteInfo {
    #[serde(with = "b64::array")]
    pub id: [u8; 32],
    pub kind: InviteKind,
    pub expires: u64,
    pub status: InviteStatus,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum InviteStatus {
    Open,
    /// Used; the proof is delivered separately and kept until `proof-ack`.
    Used,
    /// Closed without being used (expired); the server has forgotten it and the app deletes S.
    /// Only sent as a live `invite` event.
    Closed,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct Proof {
    #[serde(with = "b64::array")]
    pub invite: [u8; 32],
    #[serde(with = "b64::bytes")]
    pub cert: Vec<u8>,
    #[serde(with = "b64::bytes")]
    pub profile: Vec<u8>,
    #[serde(with = "b64::array")]
    pub bind: [u8; 32],
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ReplacedReason {
    Takeover,
    KeyRenewed,
    Deleted,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum MsgFailReason {
    Offline,
    NotFriend,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ErrorCode {
    /// Malformed or unexpected message; the connection usually closes.
    BadRequest,
    /// No common protocol version.
    Version,
    /// Signature or certificate did not verify.
    Unauthorized,
    UnknownAccount,
    AccountExists,
    /// Same generation, different device key; `cert` carries the stored one.
    CertConflict,
    /// Older generation than stored; `cert` carries the stored one.
    StaleCert,
    InviteInvalid,
    InviteExpired,
    InviteUsed,
    /// Code kind does not fit (membership invite while logged in, friend code at register).
    InviteKind,
    NoRights,
    /// A server limit (members, friends, open invites, size).
    Limit,
    RateLimited,
    /// Profile is invalid or not newer than the stored one.
    Profile,
    NotFriend,
    Internal,
}

/// Optional field that, when present, must hold a value: `null` is an error. Use with `default`.
fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

// Optional binary fields: absent → None; present → must be a base64url string (no `null`).
mod opt_bytes {
    use serde::{Deserialize, Deserializer, Serializer, de::Error as _};

    pub fn serialize<S: Serializer>(v: &Option<Vec<u8>>, s: S) -> Result<S::Ok, S::Error> {
        match v {
            Some(b) => s.serialize_str(&crate::b64::encode(b)),
            None => s.serialize_none(),
        }
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Vec<u8>>, D::Error> {
        let s = String::deserialize(d)?;
        crate::b64::decode(&s).map(Some).map_err(D::Error::custom)
    }
}

mod opt_array32 {
    use serde::{Deserialize, Deserializer, Serializer, de::Error as _};

    pub fn serialize<S: Serializer>(v: &Option<[u8; 32]>, s: S) -> Result<S::Ok, S::Error> {
        match v {
            Some(b) => s.serialize_str(&crate::b64::encode(b)),
            None => s.serialize_none(),
        }
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<[u8; 32]>, D::Error> {
        let s = String::deserialize(d)?;
        crate::b64::decode_fixed(&s).map(Some).map_err(D::Error::custom)
    }
}
