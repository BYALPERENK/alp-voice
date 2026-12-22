//! End-to-end tests against a real server on 127.0.0.1 with a temporary data directory.

use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use alp_protocol::addr::ServerAddr;
use alp_protocol::bind::{self, BindInput};
use alp_protocol::cert::Cert;
use alp_protocol::code;
use alp_protocol::keys::{InviteSecret, Seed};
use alp_protocol::profile::Profile;
use alp_protocol::sign;
use alp_protocol::wire::{
    AuthBody, AuthOp, Client, ErrorCode, InviteKind, InviteStatus, JoinMode, MsgFailReason, Parsed, Register, ReplacedReason,
    Server, parse_server,
};
use alp_voice_server::config::{Config, Limits};
use alp_voice_server::state::Shared;
use alp_voice_server::{admin, start, tasks};
use ed25519_dalek::SigningKey;
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

static COUNTER: AtomicU32 = AtomicU32::new(0);

fn addr() -> ServerAddr {
    ServerAddr::parse("ornek.com").unwrap()
}

struct TestServer {
    url: String,
    st: Shared,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    dir: std::path::PathBuf,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        if let Some(s) = self.stop.take() {
            let _ = s.send(());
        }
        // Best effort: on Windows the database may still be open while the server stops.
        // Leftovers of earlier runs are removed when the next run starts (see `server_with`).
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

const DIR_PREFIX: &str = "alp-voice-server-test-";

/// Removes data directories left by earlier test processes: other process ids and older than
/// an hour, so a test run going on in parallel is not touched.
fn clean_old_dirs() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let mine = format!("{DIR_PREFIX}{}-", std::process::id());
        let hour_ago = std::time::SystemTime::now() - Duration::from_secs(3600);
        if let Ok(rd) = std::fs::read_dir(std::env::temp_dir()) {
            for e in rd.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                let old = e.metadata().and_then(|m| m.modified()).is_ok_and(|t| t < hour_ago);
                if name.starts_with(DIR_PREFIX) && !name.starts_with(&mine) && old {
                    let _ = std::fs::remove_dir_all(e.path());
                }
            }
        }
    });
}

async fn server_with(limits: Limits) -> TestServer {
    clean_old_dirs();
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("{DIR_PREFIX}{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let cfg = Config {
        address: addr(),
        listen: "127.0.0.1:0".parse().unwrap(),
        data_dir: dir.clone(),
        trusted_proxies: vec![],
        proxy_header: "x-forwarded-for".into(),
        limits,
    };
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let (bound, st, _h) = start(cfg, async move {
        let _ = rx.await;
    })
    .await
    .unwrap();
    TestServer { url: format!("ws://{bound}/ws"), st, stop: Some(tx), dir }
}

async fn server() -> TestServer {
    server_with(Limits::default()).await
}

struct User {
    seed: Seed,
    device: SigningKey,
    cert: Cert,
    session: [u8; 16],
}

impl User {
    fn new(b: u8) -> User {
        let seed = Seed::from_bytes([b; 16]);
        let device = SigningKey::from_bytes(&[b.wrapping_add(50); 32]);
        let cert = Cert::issue(&seed.master_key(), &device.verifying_key(), 1).unwrap();
        User { seed, device, cert, session: [b; 16] }
    }

    fn id(&self) -> [u8; 32] {
        *self.cert.account()
    }

    fn profile(&self, seq: u32, nick: &str) -> Profile {
        Profile::sign(&self.device, &self.cert, &addr(), seq, nick).unwrap()
    }

    fn renew(&mut self, b: u8, generation: u32) {
        self.device = SigningKey::from_bytes(&[b; 32]);
        self.cert = Cert::issue(&self.seed.master_key(), &self.device.verifying_key(), generation).unwrap();
    }
}

async fn recv(ws: &mut Ws) -> Server {
    loop {
        let m = tokio::time::timeout(Duration::from_secs(5), ws.next()).await.expect("timed out").expect("closed").expect("ws error");
        match m {
            Message::Text(t) => match parse_server(t.as_str()).unwrap() {
                Parsed::Msg { msg, .. } => return msg,
                Parsed::Unknown => continue,
            },
            Message::Ping(_) | Message::Pong(_) => continue,
            other => panic!("unexpected frame {other:?}"),
        }
    }
}

/// Next message that is not a `friend` update.
async fn recv_skip_friend(ws: &mut Ws) -> Server {
    loop {
        match recv(ws).await {
            Server::Friend(_) => continue,
            m => return m,
        }
    }
}

async fn send(ws: &mut Ws, msg: &Client) {
    ws.send(Message::Text(serde_json::to_string(msg).unwrap().into())).await.unwrap();
}

async fn send_rid(ws: &mut Ws, msg: &Client, rid: u32) {
    let mut v = serde_json::to_value(msg).unwrap();
    v["rid"] = rid.into();
    ws.send(Message::Text(v.to_string().into())).await.unwrap();
}

/// Asserts that nothing (other than pings) arrives for a short while.
async fn expect_silent(ws: &mut Ws) {
    let r = tokio::time::timeout(Duration::from_millis(300), async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                other => return other,
            }
        }
    })
    .await;
    assert!(r.is_err(), "unexpected message: {r:?}");
}

/// Waits until every session has ended and all queued bytes are released.
async fn expect_queues_empty(st: &Shared) {
    // Longer than the writer's worst case (10 s send timeout + 2 s flush).
    for _ in 0..300 {
        if st.online_count() == 0 && st.queued_total() == 0 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("sessions {} / queued bytes {} not released", st.online_count(), st.queued_total());
}

/// Waits until the server closes the connection.
async fn expect_closed(ws: &mut Ws) {
    loop {
        match tokio::time::timeout(Duration::from_secs(10), ws.next()).await.expect("not closed in time") {
            None | Some(Err(_)) | Some(Ok(Message::Close(_))) => return,
            Some(Ok(_)) => continue,
        }
    }
}

async fn connect(url: &str) -> (Ws, [u8; 32]) {
    let (mut ws, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    match recv(&mut ws).await {
        Server::Hello { versions, nonce } => {
            assert_eq!(versions, vec![1]);
            (ws, nonce)
        }
        m => panic!("expected hello, got {m:?}"),
    }
}

async fn auth(url: &str, u: &User, op: AuthOp, takeover: bool, register: Option<Register>) -> (Ws, Server) {
    let (mut ws, nonce) = connect(url).await;
    let body = serde_json::to_vec(&AuthBody { v: 1, op, session: u.session, takeover, register }).unwrap();
    let sig = sign::sign_auth(&u.device, &u.cert, &addr(), &nonce, &body).unwrap();
    send(&mut ws, &Client::Auth { cert: u.cert.raw().to_vec(), body, sig }).await;
    let first = recv(&mut ws).await;
    (ws, first)
}

fn first_invite(st: &Shared) -> code::InviteCode {
    let (ok, text) = admin::run_command(st, "first-invite", &[]);
    assert!(ok, "{text}");
    code::decode(text.lines().next().unwrap()).unwrap()
}

/// Registers `u` with a membership code. For a code with an inviter, computes BIND.
async fn register(url: &str, u: &User, c: &code::InviteCode, nick: &str) -> (Ws, Server) {
    let profile = u.profile(1, nick);
    let bind = c.inviter.as_ref().map(|inv| {
        bind::tag(
            &c.secret.bind_key(),
            &BindInput {
                addr: &addr(),
                invite_id: &c.secret.invite_id(),
                inviter: &inv.account,
                redeemer: &u.id(),
                redeemer_cert_digest: &u.cert.digest(),
                redeemer_profile_digest: &profile.digest(),
            },
        )
    });
    let reg = Register { token: c.secret.token(), profile: profile.raw().to_vec(), bind };
    auth(url, u, AuthOp::Register, false, Some(reg)).await
}

/// Admin account `a` creates a membership invite and returns the code content.
async fn member_invite(ws: &mut Ws, a: &User, nick: &str) -> code::InviteCode {
    let secret = InviteSecret::generate().unwrap();
    send_rid(ws, &Client::InviteNew { id: secret.invite_id(), kind: InviteKind::Member }, 1).await;
    let expires = match recv_skip_friend(ws).await {
        Server::InviteOk { rid: Some(1), id, expires } => {
            assert_eq!(id, secret.invite_id());
            expires
        }
        m => panic!("expected invite-ok, got {m:?}"),
    };
    code::InviteCode {
        kind: code::CodeKind::Membership,
        addr: addr(),
        inviter: Some(code::Inviter { account: a.id(), generation: a.cert.generation(), nick: nick.into() }),
        expires,
        secret,
    }
}

fn ready(m: Server) -> Box<alp_protocol::wire::Ready> {
    match m {
        Server::Ready(r) => r,
        m => panic!("expected ready, got {m:?}"),
    }
}

fn error_code(m: &Server) -> ErrorCode {
    match m {
        Server::Error { code, .. } => *code,
        m => panic!("expected error, got {m:?}"),
    }
}

/// Admin A, member B (invited by A, proof verified), mutual friends.
async fn two_friends(s: &TestServer) -> (User, Ws, User, Ws) {
    let a = User::new(1);
    let b = User::new(2);
    let (mut wa, r) = register(&s.url, &a, &first_invite(&s.st), "Ali").await;
    assert!(ready(r).admin);
    let c = member_invite(&mut wa, &a, "Ali").await;
    let (mut wb, r) = register(&s.url, &b, &c, "Veli").await;
    let rb = ready(r);
    assert!(!rb.admin && rb.rights == Some(0));
    // A sees the invite used and gets the proof, then checks BIND with its own secret.
    let proof = loop {
        match recv_skip_friend(&mut wa).await {
            Server::Invite(i) => assert_eq!(i.status, InviteStatus::Used),
            Server::Proof(p) => break p,
            m => panic!("unexpected {m:?}"),
        }
    };
    let pc = Cert::parse(&proof.cert).unwrap();
    let pp = Profile::parse(&proof.profile, &pc, &addr()).unwrap();
    assert_eq!(pp.nick(), "Veli");
    bind::verify(
        &c.secret.bind_key(),
        &BindInput {
            addr: &addr(),
            invite_id: &proof.invite,
            inviter: &a.id(),
            redeemer: pc.account(),
            redeemer_cert_digest: &pc.digest(),
            redeemer_profile_digest: &pp.digest(),
        },
        &proof.bind,
    )
    .unwrap();
    send(&mut wa, &Client::ProofAck { invite: proof.invite }).await;
    send(&mut wb, &Client::FriendAdd { account: a.id() }).await;
    match recv(&mut wb).await {
        Server::Friend(f) => assert!(!f.mutual),
        m => panic!("{m:?}"),
    }
    // A one-sided entry is not reported to the other side.
    expect_silent(&mut wa).await;
    send(&mut wa, &Client::FriendAdd { account: b.id() }).await;
    match recv(&mut wa).await {
        Server::Friend(f) => assert!(f.mutual && f.online && f.cert.is_some() && f.profile.is_some()),
        m => panic!("{m:?}"),
    }
    match recv(&mut wb).await {
        Server::Friend(f) => assert!(f.mutual && f.online && f.account == a.id()),
        m => panic!("{m:?}"),
    }
    (a, wa, b, wb)
}

#[tokio::test]
async fn invite_friendship_room_and_message() {
    let s = server().await;
    let (a, mut wa, b, mut wb) = two_friends(&s).await;

    // Room visibility reaches the friend.
    let room = [9u8; 16];
    send(&mut wa, &Client::RoomSet { room, count: 2, mode: JoinMode::Ask }).await;
    match recv(&mut wb).await {
        Server::Friend(f) => assert_eq!(f.room.map(|r| (r.room, r.count, r.mode)), Some((room, 2, JoinMode::Ask))),
        m => panic!("{m:?}"),
    }

    // Signed message relayed with the sender's certificate; the recipient verifies it.
    let body = b"{\"t\":\"join-req\"}".to_vec();
    let sig = sign::sign_msg(&b.device, &b.cert, &addr(), &a.id(), &body).unwrap();
    send_rid(&mut wb, &Client::Msg { to: a.id(), body: body.clone(), sig }, 7).await;
    match recv(&mut wa).await {
        Server::Msg { from, cert, body: got, sig: s2 } => {
            assert_eq!(from, b.id());
            let c = Cert::parse(&cert).unwrap();
            sign::verify_msg(&c, &addr(), &a.id(), &got, &s2).unwrap();
        }
        m => panic!("{m:?}"),
    }
    assert_eq!(recv(&mut wb).await, Server::Ok { rid: Some(7) });

    // Recipient goes offline: never queued, the sender is told.
    drop(wa);
    loop {
        match recv(&mut wb).await {
            Server::Friend(f) if !f.online => break,
            Server::Friend(_) => continue,
            m => panic!("{m:?}"),
        }
    }
    send(&mut wb, &Client::Msg { to: a.id(), body, sig }).await;
    match recv(&mut wb).await {
        Server::MsgFail { reason, .. } => assert_eq!(reason, MsgFailReason::Offline),
        m => panic!("{m:?}"),
    }
    drop(wb);
    expect_queues_empty(&s.st).await;
}

#[tokio::test]
async fn message_needs_mutual_friendship() {
    let s = server().await;
    let a = User::new(1);
    let (mut wa, _) = register(&s.url, &a, &first_invite(&s.st), "Ali").await;
    let c = member_invite(&mut wa, &a, "Ali").await;
    let b = User::new(2);
    let (mut wb, _) = register(&s.url, &b, &c, "Veli").await;
    assert!(matches!(recv(&mut wa).await, Server::Invite(_)));
    assert!(matches!(recv(&mut wa).await, Server::Proof(_)));
    send(&mut wb, &Client::FriendAdd { account: a.id() }).await;
    let _ = recv(&mut wb).await;
    expect_silent(&mut wa).await;
    let sig = sign::sign_msg(&b.device, &b.cert, &addr(), &a.id(), b"x").unwrap();
    send(&mut wb, &Client::Msg { to: a.id(), body: b"x".to_vec(), sig }).await;
    match recv(&mut wb).await {
        Server::MsgFail { reason, .. } => assert_eq!(reason, MsgFailReason::NotFriend),
        m => panic!("{m:?}"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn invite_is_single_use_even_when_raced() {
    let s = server().await;
    let a = User::new(1);
    let (mut wa, _) = register(&s.url, &a, &first_invite(&s.st), "Ali").await;
    let c = member_invite(&mut wa, &a, "Ali").await;
    let c2 = code::decode(&code::encode(&c).unwrap()).unwrap();
    let (b, d) = (User::new(2), User::new(3));
    let (r1, r2) = tokio::join!(register(&s.url, &b, &c, "B"), register(&s.url, &d, &c2, "D"));
    let results = [r1.1, r2.1];
    let ok = results.iter().filter(|m| matches!(m, Server::Ready(_))).count();
    assert_eq!(ok, 1, "{results:?}");
    assert!(results.iter().any(|m| matches!(m, Server::Error { code: ErrorCode::InviteUsed, .. })));
}

#[tokio::test]
async fn invite_rights_and_admin_grant() {
    let s = server().await;
    let a = User::new(1);
    let (mut wa, _) = register(&s.url, &a, &first_invite(&s.st), "Ali").await;
    let c = member_invite(&mut wa, &a, "Ali").await;
    let b = User::new(2);
    let (mut wb, _) = register(&s.url, &b, &c, "Veli").await;
    // New members have no membership invites; friend codes are free.
    send(&mut wb, &Client::InviteNew { id: [5; 32], kind: InviteKind::Member }).await;
    assert_eq!(error_code(&recv_skip_friend(&mut wb).await), ErrorCode::NoRights);
    send(&mut wb, &Client::InviteNew { id: [6; 32], kind: InviteKind::Friend }).await;
    assert!(matches!(recv_skip_friend(&mut wb).await, Server::InviteOk { .. }));
    // Admin grants one; cancelling an invite gives it back.
    let prefix = &alp_protocol::b64::encode(&b.id())[..8];
    let (ok, text) = admin::run_command(&s.st, "grant", &[prefix.into(), "1".into()]);
    assert!(ok, "{text}");
    send(&mut wb, &Client::InviteNew { id: [7; 32], kind: InviteKind::Member }).await;
    assert!(matches!(recv_skip_friend(&mut wb).await, Server::InviteOk { .. }));
    send(&mut wb, &Client::InviteNew { id: [8; 32], kind: InviteKind::Member }).await;
    assert_eq!(error_code(&recv_skip_friend(&mut wb).await), ErrorCode::NoRights);
    send_rid(&mut wb, &Client::InviteCancel { id: [7; 32] }, 3).await;
    assert_eq!(recv_skip_friend(&mut wb).await, Server::Ok { rid: Some(3) });
    send(&mut wb, &Client::InviteNew { id: [8; 32], kind: InviteKind::Member }).await;
    assert!(matches!(recv_skip_friend(&mut wb).await, Server::InviteOk { .. }));
}

#[tokio::test]
async fn friend_code_between_members() {
    let s = server().await;
    let (a, mut wa, b, mut wb) = two_friends(&s).await;
    let invite = member_invite(&mut wa, &a, "Ali").await;
    let d = User::new(4);
    let (mut wd, _) = register(&s.url, &d, &invite, "Deniz").await;
    let _ = recv_skip_friend(&mut wa).await; // invite used
    let _ = recv_skip_friend(&mut wa).await; // proof
    // Repeating a register whose answer was lost: the account exists (the app then logs in).
    let (_w, r) = register(&s.url, &d, &invite, "Deniz").await;
    assert_eq!(error_code(&r), ErrorCode::AccountExists);
    // D makes a friend code; A (existing member) redeems it.
    let secret = InviteSecret::generate().unwrap();
    send(&mut wd, &Client::InviteNew { id: secret.invite_id(), kind: InviteKind::Friend }).await;
    assert!(matches!(recv_skip_friend(&mut wd).await, Server::InviteOk { .. }));
    let profile = a.profile(1, "Ali");
    let tag = bind::tag(
        &secret.bind_key(),
        &BindInput {
            addr: &addr(),
            invite_id: &secret.invite_id(),
            inviter: &d.id(),
            redeemer: &a.id(),
            redeemer_cert_digest: &a.cert.digest(),
            redeemer_profile_digest: &profile.digest(),
        },
    );
    send_rid(&mut wa, &Client::InviteRedeem { token: secret.token(), profile: profile.raw().to_vec(), bind: tag }, 4).await;
    assert_eq!(recv_skip_friend(&mut wa).await, Server::Ok { rid: Some(4) });
    let proof = loop {
        match recv_skip_friend(&mut wd).await {
            Server::Proof(p) => break p,
            Server::Invite(_) => continue,
            m => panic!("{m:?}"),
        }
    };
    assert_eq!(proof.bind, tag);
    // The same member repeating the same use (answer lost) succeeds again, and the inviter
    // gets the same proof; a changed repeat or anyone else is refused.
    send_rid(&mut wa, &Client::InviteRedeem { token: secret.token(), profile: profile.raw().to_vec(), bind: tag }, 5).await;
    assert_eq!(recv_skip_friend(&mut wa).await, Server::Ok { rid: Some(5) });
    let again = loop {
        match recv_skip_friend(&mut wd).await {
            Server::Proof(p) => break p,
            Server::Invite(i) => assert_eq!(i.status, InviteStatus::Used),
            m => panic!("{m:?}"),
        }
    };
    assert_eq!(again, proof);
    let renamed = a.profile(2, "Ali Can");
    send(&mut wa, &Client::InviteRedeem { token: secret.token(), profile: renamed.raw().to_vec(), bind: tag }).await;
    assert_eq!(error_code(&recv_skip_friend(&mut wa).await), ErrorCode::InviteUsed);
    let bp = b.profile(1, "Veli");
    send(&mut wb, &Client::InviteRedeem { token: secret.token(), profile: bp.raw().to_vec(), bind: tag }).await;
    assert_eq!(error_code(&recv_skip_friend(&mut wb).await), ErrorCode::InviteUsed);
    // Once the inviter acknowledged the proof the invite is gone.
    send_rid(&mut wd, &Client::ProofAck { invite: secret.invite_id() }, 6).await;
    loop {
        match recv_skip_friend(&mut wd).await {
            Server::Ok { rid: Some(6) } => break,
            Server::Invite(_) | Server::Proof(_) => continue,
            m => panic!("{m:?}"),
        }
    }
    // The same member's identical repeat is still a success, without a new proof for D; a changed
    // repeat or anyone else is refused.
    send_rid(&mut wa, &Client::InviteRedeem { token: secret.token(), profile: profile.raw().to_vec(), bind: tag }, 7).await;
    assert_eq!(recv_skip_friend(&mut wa).await, Server::Ok { rid: Some(7) });
    expect_silent(&mut wd).await;
    send(&mut wa, &Client::InviteRedeem { token: secret.token(), profile: renamed.raw().to_vec(), bind: tag }).await;
    assert_eq!(error_code(&recv_skip_friend(&mut wa).await), ErrorCode::InviteInvalid);
    send(&mut wb, &Client::InviteRedeem { token: secret.token(), profile: bp.raw().to_vec(), bind: tag }).await;
    assert_eq!(error_code(&recv_skip_friend(&mut wb).await), ErrorCode::InviteInvalid);
    // Only the bind value changed: refused.
    let mut other_bind = tag;
    other_bind[0] ^= 1;
    send(&mut wa, &Client::InviteRedeem { token: secret.token(), profile: profile.raw().to_vec(), bind: other_bind }).await;
    assert_eq!(error_code(&recv_skip_friend(&mut wa).await), ErrorCode::InviteInvalid);
    // After expiry + REDEEMED_KEEP the record no longer counts, even before the sweep removes it.
    let later = alp_voice_server::conn::now_secs() + Limits::default().invite_ttl.as_secs() + alp_voice_server::db::REDEEMED_KEEP + 1;
    let lim = s.st.invite_limits();
    let r = s.st.db().redeem_friend(&secret.invite_id(), &a.id(), a.cert.raw(), profile.raw(), &tag, later, lim).unwrap();
    assert_eq!(r.map(|_| ()), Err(alp_voice_server::db::RedeemError::Invalid));
    s.st.db().sweep(later).unwrap();
    send(&mut wa, &Client::InviteRedeem { token: secret.token(), profile: profile.raw().to_vec(), bind: tag }).await;
    assert_eq!(error_code(&recv_skip_friend(&mut wa).await), ErrorCode::InviteInvalid);
    let mc = member_invite(&mut wa, &a, "Ali").await;
    send(&mut wd, &Client::InviteRedeem { token: mc.secret.token(), profile: d.profile(1, "Deniz").raw().to_vec(), bind: [0; 32] }).await;
    assert_eq!(error_code(&recv_skip_friend(&mut wd).await), ErrorCode::InviteKind);
}

#[tokio::test]
async fn expired_invite_is_rejected() {
    // ttl 0: the first invite is already expired; the sweeper has not run yet.
    let s = server_with(Limits { invite_ttl: Duration::from_secs(0), sweep_interval: Duration::from_secs(3600), ..Limits::default() }).await;
    let a = User::new(1);
    let (_, r) = register(&s.url, &a, &first_invite(&s.st), "Ali").await;
    assert_eq!(error_code(&r), ErrorCode::InviteExpired);
}

#[tokio::test]
async fn expired_invite_refunds_the_right() {
    let s = server_with(Limits { invite_ttl: Duration::from_secs(2), sweep_interval: Duration::from_millis(200), ..Limits::default() }).await;
    let a = User::new(1);
    let (mut wa, _) = register(&s.url, &a, &first_invite(&s.st), "Ali").await;
    let c = member_invite(&mut wa, &a, "Ali").await;
    let b = User::new(2);
    let (mut wb, _) = register(&s.url, &b, &c, "Veli").await;
    let prefix = &alp_protocol::b64::encode(&b.id())[..8];
    assert!(admin::run_command(&s.st, "grant", &[prefix.into(), "1".into()]).0);
    assert!(!admin::run_command(&s.st, "grant", &[prefix.into(), "1001".into()]).0);
    send(&mut wb, &Client::InviteNew { id: [7; 32], kind: InviteKind::Member }).await;
    assert!(matches!(recv_skip_friend(&mut wb).await, Server::InviteOk { .. }));
    send(&mut wb, &Client::InviteNew { id: [8; 32], kind: InviteKind::Member }).await;
    assert_eq!(error_code(&recv_skip_friend(&mut wb).await), ErrorCode::NoRights);
    // After expiry the sweeper closes it, tells B, and gives the right back.
    match tokio::time::timeout(Duration::from_secs(5), recv_skip_friend(&mut wb)).await.unwrap() {
        Server::Invite(i) => assert_eq!((i.id, i.status), ([7; 32], InviteStatus::Closed)),
        m => panic!("{m:?}"),
    }
    send(&mut wb, &Client::InviteNew { id: [8; 32], kind: InviteKind::Member }).await;
    assert!(matches!(recv_skip_friend(&mut wb).await, Server::InviteOk { .. }));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn parallel_renewals_keep_the_highest_generation() {
    let s = server().await;
    let a = User::new(1);
    let (_w, _) = register(&s.url, &a, &first_invite(&s.st), "Ali").await;
    for round in 0..5u32 {
        let base = 2 + round * 2;
        let mut hi = User::new(1);
        hi.renew(100 + round as u8, base + 1);
        hi.session = [60 + round as u8; 16];
        let mut lo = User::new(1);
        lo.renew(150 + round as u8, base);
        lo.session = [70 + round as u8; 16];
        let (r1, r2) = tokio::join!(auth(&s.url, &hi, AuthOp::Recover, true, None), auth(&s.url, &lo, AuthOp::Recover, true, None));
        let (_ws1, m1) = r1;
        let (_ws2, m2) = r2;
        assert!(matches!(m1, Server::Ready(_)), "{m1:?}");
        assert!(matches!(m2, Server::Ready(_) | Server::Error { .. }), "{m2:?}");
        let (mut ws, _) = connect(&s.url).await;
        send(&mut ws, &Client::CertGet { account: a.id() }).await;
        match recv(&mut ws).await {
            Server::Cert { cert: Some(c), .. } => assert_eq!(Cert::parse(&c).unwrap().generation(), base + 1),
            m => panic!("{m:?}"),
        }
    }
}

#[tokio::test]
async fn sessions_reconnect_busy_takeover() {
    let s = server().await;
    let mut a = User::new(1);
    let (mut w1, r) = register(&s.url, &a, &first_invite(&s.st), "Ali").await;
    ready(r);
    // Same session id (network drop): the new connection replaces the old one silently.
    let (mut w2, r) = auth(&s.url, &a, AuthOp::Login, false, None).await;
    ready(r);
    expect_closed(&mut w1).await;
    // Another app instance: busy, unless it asks to take over.
    a.session = [42; 16];
    let (mut w3, r) = auth(&s.url, &a, AuthOp::Login, false, None).await;
    assert_eq!(r, Server::Busy);
    expect_closed(&mut w3).await;
    let (_w4, r) = auth(&s.url, &a, AuthOp::Login, true, None).await;
    ready(r);
    assert_eq!(recv(&mut w2).await, Server::Replaced { reason: ReplacedReason::Takeover });
    expect_closed(&mut w2).await;
}

#[tokio::test]
async fn key_renewal_rules() {
    let s = server().await;
    let mut a = User::new(1);
    let (mut w1, _) = register(&s.url, &a, &first_invite(&s.st), "Ali").await;
    let c = member_invite(&mut w1, &a, "Ali").await;
    let b = User::new(2);
    let (mut wb, _) = register(&s.url, &b, &c, "Veli").await;
    let _ = recv_skip_friend(&mut w1).await; // invite used
    let _ = recv_skip_friend(&mut w1).await; // proof
    // A friend code that the renewal must invalidate.
    let friend_secret = InviteSecret::generate().unwrap();
    send(&mut w1, &Client::InviteNew { id: friend_secret.invite_id(), kind: InviteKind::Friend }).await;
    assert!(matches!(recv_skip_friend(&mut w1).await, Server::InviteOk { .. }));
    let old = User { seed: Seed::from_bytes([1; 16]), device: a.device.clone(), cert: a.cert.clone(), session: a.session };
    a.renew(77, 2);
    a.session = [43; 16];
    // Recover with a higher generation: old session replaced, open invites closed.
    let (_w2, r) = auth(&s.url, &a, AuthOp::Recover, false, None).await;
    let r = ready(r);
    assert_eq!(r.account_generation, 2);
    assert!(r.invites.is_empty());
    assert_eq!(recv_skip_friend(&mut w1).await, Server::Replaced { reason: ReplacedReason::KeyRenewed });
    // The invite is really gone, not just hidden from `ready`.
    let (ok, text) = admin::run_command(&s.st, "status", &[]);
    assert!(ok && text.contains("open invites: 0"), "{text}");
    let profile = b.profile(1, "Veli");
    send(&mut wb, &Client::InviteRedeem { token: friend_secret.token(), profile: profile.raw().to_vec(), bind: [0; 32] }).await;
    assert_eq!(error_code(&recv_skip_friend(&mut wb).await), ErrorCode::InviteInvalid);
    // The old key is refused and told the current certificate.
    let (_w, r) = auth(&s.url, &old, AuthOp::Login, true, None).await;
    match r {
        Server::Error { code: ErrorCode::StaleCert, cert: Some(c), .. } => assert_eq!(Cert::parse(&c).unwrap().generation(), 2),
        m => panic!("{m:?}"),
    }
    // Same generation with a different device key: conflict.
    let mut fork = User::new(1);
    fork.renew(88, 2);
    let (_w, r) = auth(&s.url, &fork, AuthOp::Login, true, None).await;
    assert_eq!(error_code(&r), ErrorCode::CertConflict);
    // Recover without a higher generation is refused.
    let (_w, r) = auth(&s.url, &a, AuthOp::Recover, true, None).await;
    assert_eq!(error_code(&r), ErrorCode::StaleCert);
}

#[tokio::test]
async fn bad_auth_is_refused() {
    let s = server().await;
    let a = User::new(1);
    let (_w, r) = auth(&s.url, &a, AuthOp::Login, false, None).await;
    assert_eq!(error_code(&r), ErrorCode::UnknownAccount);
    // Signature over another nonce.
    let (mut ws, _nonce) = connect(&s.url).await;
    let body = serde_json::to_vec(&AuthBody { v: 1, op: AuthOp::Login, session: [1; 16], takeover: false, register: None }).unwrap();
    let sig = sign::sign_auth(&a.device, &a.cert, &addr(), &[0; 32], &body).unwrap();
    send(&mut ws, &Client::Auth { cert: a.cert.raw().to_vec(), body, sig }).await;
    assert_eq!(error_code(&recv(&mut ws).await), ErrorCode::Unauthorized);
    expect_closed(&mut ws).await;
    // Signature for another server address.
    let (mut ws, nonce) = connect(&s.url).await;
    let body = serde_json::to_vec(&AuthBody { v: 1, op: AuthOp::Login, session: [1; 16], takeover: false, register: None }).unwrap();
    let other = ServerAddr::parse("baska.com").unwrap();
    let sig = sign::sign_auth(&a.device, &a.cert, &other, &nonce, &body).unwrap();
    send(&mut ws, &Client::Auth { cert: a.cert.raw().to_vec(), body, sig }).await;
    assert_eq!(error_code(&recv(&mut ws).await), ErrorCode::Unauthorized);
}

#[tokio::test]
async fn delete_with_master_key_and_by_admin() {
    let s = server().await;
    let (a, mut wa, b, _wb) = two_friends(&s).await;
    // B deletes itself with the master key (recovery code).
    let (mut ws, nonce) = connect(&s.url).await;
    let sig = sign::sign_delete(&b.seed.master_key(), &addr(), &nonce);
    send_rid(&mut ws, &Client::Delete { account: b.id(), sig }, 9).await;
    assert_eq!(recv(&mut ws).await, Server::Deleted { rid: Some(9) });
    loop {
        match recv(&mut wa).await {
            Server::Friend(f) if f.gone => {
                assert_eq!(f.account, b.id());
                break;
            }
            Server::Friend(_) => continue,
            m => panic!("{m:?}"),
        }
    }
    // A device-key signature cannot delete.
    let (mut ws, nonce) = connect(&s.url).await;
    let fake = ed25519_dalek::Signer::sign(&a.device, &sign::delete_message(&addr(), &nonce, &a.id())).to_bytes();
    send(&mut ws, &Client::Delete { account: a.id(), sig: fake }).await;
    assert_eq!(error_code(&recv(&mut ws).await), ErrorCode::Unauthorized);
    // Admin deletes A with invitees.
    let c = member_invite(&mut wa, &a, "Ali").await;
    let e = User::new(5);
    let (mut we, _) = register(&s.url, &e, &c, "Ece").await;
    let prefix = &alp_protocol::b64::encode(&a.id())[..8];
    let (ok, text) = admin::run_command(&s.st, "delete", &[prefix.into(), "--with-invitees".into()]);
    assert!(ok && text.contains("2 account"), "{text}");
    assert_eq!(recv_skip_friend(&mut we).await, Server::Replaced { reason: ReplacedReason::Deleted });
    let (ok, text) = admin::run_command(&s.st, "members", &[]);
    assert!(ok && text.contains("No members"), "{text}");
}

#[tokio::test]
async fn cert_lookup_before_auth() {
    let s = server().await;
    let a = User::new(1);
    let (_wa, _) = register(&s.url, &a, &first_invite(&s.st), "Ali").await;
    let (mut ws, _) = connect(&s.url).await;
    send_rid(&mut ws, &Client::CertGet { account: a.id() }, 2).await;
    match recv(&mut ws).await {
        Server::Cert { rid: Some(2), account, cert: Some(c) } => {
            assert_eq!(account, a.id());
            assert_eq!(c, a.cert.raw());
        }
        m => panic!("{m:?}"),
    }
    send(&mut ws, &Client::CertGet { account: [9; 32] }).await;
    assert!(matches!(recv(&mut ws).await, Server::Cert { cert: None, .. }));
}

#[tokio::test]
async fn profile_must_be_newer() {
    let s = server().await;
    let (a, mut wa, _b, mut wb) = two_friends(&s).await;
    send(&mut wa, &Client::ProfileSet { profile: a.profile(1, "Ali").raw().to_vec() }).await;
    assert_eq!(error_code(&recv_skip_friend(&mut wa).await), ErrorCode::Profile);
    send_rid(&mut wa, &Client::ProfileSet { profile: a.profile(2, "Ali Can").raw().to_vec() }, 5).await;
    assert_eq!(recv_skip_friend(&mut wa).await, Server::Ok { rid: Some(5) });
    match recv(&mut wb).await {
        Server::Friend(f) => {
            let p = Profile::parse(&f.profile.unwrap(), &Cert::parse(&f.cert.unwrap()).unwrap(), &addr()).unwrap();
            assert_eq!(p.nick(), "Ali Can");
        }
        m => panic!("{m:?}"),
    }
}

#[tokio::test]
async fn backup_blob_roundtrip() {
    let s = server().await;
    let a = User::new(1);
    let (mut wa, _) = register(&s.url, &a, &first_invite(&s.st), "Ali").await;
    send_rid(&mut wa, &Client::BackupGet, 1).await;
    assert_eq!(recv_skip_friend(&mut wa).await, Server::Backup { rid: Some(1), blob: None });
    let blob = alp_protocol::backup::seal(&a.seed.backup_key(), &addr(), &a.id(), b"list").unwrap();
    send_rid(&mut wa, &Client::BackupPut { blob: blob.clone() }, 2).await;
    assert_eq!(recv_skip_friend(&mut wa).await, Server::Ok { rid: Some(2) });
    send_rid(&mut wa, &Client::BackupGet, 3).await;
    assert_eq!(recv_skip_friend(&mut wa).await, Server::Backup { rid: Some(3), blob: Some(blob) });
}

#[tokio::test]
async fn unauthenticated_limits() {
    let s = server_with(Limits { unauth_timeout: Duration::from_millis(500), ..Limits::default() }).await;
    // Silent connection is closed after the auth timeout.
    let (mut ws, _) = connect(&s.url).await;
    expect_closed(&mut ws).await;
    // At most 5 unauthenticated connections per IP; the 6th is refused at the upgrade.
    let mut held = Vec::new();
    for _ in 0..5 {
        held.push(connect(&s.url).await);
    }
    assert!(tokio_tungstenite::connect_async(&s.url).await.is_err());
    drop(held);
    // Oversized pre-auth frame and binary frames end the connection.
    tokio::time::sleep(Duration::from_millis(100)).await;
    let (mut ws, _) = connect(&s.url).await;
    ws.send(Message::Text(format!(r#"{{"t":"cert-get","pad":"{}"}}"#, "a".repeat(5000)).into())).await.unwrap();
    assert_eq!(error_code(&recv(&mut ws).await), ErrorCode::BadRequest);
    expect_closed(&mut ws).await;
    let (mut ws, _) = connect(&s.url).await;
    ws.send(Message::Binary(vec![1, 2, 3].into())).await.unwrap();
    assert_eq!(error_code(&recv(&mut ws).await), ErrorCode::BadRequest);
    expect_closed(&mut ws).await;
}

#[tokio::test]
async fn rate_limit_closes_flooding_connection() {
    let s = server().await;
    let a = User::new(1);
    let (mut wa, _) = register(&s.url, &a, &first_invite(&s.st), "Ali").await;
    for _ in 0..40 {
        if wa.send(Message::Text(r#"{"t":"room-clear"}"#.into())).await.is_err() {
            break;
        }
    }
    loop {
        match tokio::time::timeout(Duration::from_secs(5), wa.next()).await.expect("no answer") {
            Some(Ok(Message::Text(t))) => {
                if let Ok(Parsed::Msg { msg: Server::Error { code: ErrorCode::RateLimited, .. }, .. }) = parse_server(t.as_str()) {
                    break;
                }
            }
            Some(Ok(_)) => continue,
            other => panic!("closed without rate-limit error: {other:?}"),
        }
    }
    expect_closed(&mut wa).await;
}

#[tokio::test]
async fn admin_socket_transport() {
    let s = server().await;
    // Give the admin listener a moment to start.
    tokio::time::sleep(Duration::from_millis(100)).await;
    let (ok, text) = admin::client(&s.dir, "status", &[]).await.unwrap();
    assert!(ok && text.contains("members: 0"), "{text}");
    let (ok, text) = admin::client(&s.dir, "nonsense", &[]).await.unwrap();
    assert!(!ok && text.contains("Unknown command"), "{text}");
    let (ok, text) = admin::client(&s.dir, "backup", &[]).await.unwrap();
    assert!(ok, "{text}");
    assert!(std::fs::read_dir(s.dir.join("backups")).unwrap().count() >= 1);
}

/// Content of a backup made now (the server also makes an early, still empty, daily one).
fn manual_backup(s: &TestServer) -> Vec<u8> {
    let (ok, text) = admin::run_command(&s.st, "backup", &[]);
    assert!(ok, "{text}");
    std::fs::read(text.strip_prefix("Backup written: ").unwrap()).unwrap()
}

#[tokio::test]
async fn restore_replaces_only_with_a_good_backup() {
    let s = server().await;
    let (a, wa, b, wb) = two_friends(&s).await;
    let good = manual_backup(&s);
    drop((wa, wb));

    // A stopped server's data directory: one member fewer than the backup, WAL left behind.
    let dir = s.dir.with_extension("restore");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join(alp_voice_server::DB_FILE);
    std::fs::write(&db, &good).unwrap();
    let members = |p: &std::path::Path| alp_voice_server::db::Db::open(p).unwrap().member_count().unwrap();
    {
        let mut d = alp_voice_server::db::Db::open(&db).unwrap();
        d.delete_account(&b.id(), false).unwrap();
    }
    assert_eq!(members(&db), 1);

    // A real SQLite file of the right version whose tables are incomplete.
    let partial = {
        let p = dir.join("partial.db");
        let c = rusqlite::Connection::open(&p).unwrap();
        c.execute_batch(
            "CREATE TABLE meta(key TEXT PRIMARY KEY, value INTEGER); INSERT INTO meta VALUES('schema', 1);
             CREATE TABLE accounts(id BLOB PRIMARY KEY);",
        )
        .unwrap();
        drop(c);
        let b = std::fs::read(&p).unwrap();
        std::fs::remove_file(&p).unwrap();
        b
    };

    // Bad sources change nothing and leave no temporary file.
    let mut torn = good.clone();
    torn.truncate(good.len() / 2);
    let mut flipped = good.clone();
    let n = flipped.len();
    flipped[4096..n].fill(0xA5);
    let foreign = b"not a database, just some text that is long enough to look like a file".to_vec();
    for (what, bytes) in [("empty", vec![]), ("torn", torn), ("damaged", flipped), ("foreign", foreign), ("partial", partial)] {
        let r = tasks::restore(&dir, &mut &bytes[..], 1_798_675_200);
        assert!(r.as_ref().is_err_and(|e| e.contains("nothing was changed")), "{what}: {r:?}");
        assert_eq!(members(&db), 1, "{what}");
        assert!(!dir.join("restore.tmp").exists() && !dir.join("backups").exists(), "{what}");
    }

    let text = tasks::restore(&dir, &mut &good[..], 1_798_675_200).unwrap();
    assert!(text.contains("2 member(s)") && text.contains("before-restore-20261231-000000.db"), "{text}");
    assert_eq!(members(&db), 2);
    let d = alp_voice_server::db::Db::open(&db).unwrap();
    assert!(d.accounts().unwrap().iter().any(|x| x.id == a.id() && x.admin));
    drop(d);
    let saved = dir.join("backups/before-restore-20261231-000000.db");
    assert_eq!(members(&saved), 1);

    // The main file is gone but its WAL is not: the WAL is kept, not applied and not lost.
    std::fs::remove_file(&db).unwrap();
    std::fs::write(dir.join("alp-voice.db-wal"), b"last commits").unwrap();
    let text = tasks::restore(&dir, &mut &good[..], 1_798_675_202).unwrap();
    assert!(text.contains("main file is missing"), "{text}");
    let raw = dir.join("backups/damaged-20261231-000002");
    assert_eq!(std::fs::read(raw.join("alp-voice.db-wal")).unwrap(), b"last commits");
    assert!(!raw.join("alp-voice.db").exists());
    assert_eq!(members(&db), 2);

    // A damaged current database does not block the restore; its files are kept.
    std::fs::write(&db, b"broken").unwrap();
    let text = tasks::restore(&dir, &mut &good[..], 1_798_675_201).unwrap();
    assert!(text.contains("is damaged"), "{text}");
    assert_eq!(std::fs::read(dir.join("backups/damaged-20261231-000001/alp-voice.db")).unwrap(), b"broken");
    assert_eq!(members(&db), 2);
    let _ = std::fs::remove_dir_all(&dir);
}

/// The state a killed server leaves: a commit that is only in the WAL.
#[tokio::test]
async fn restore_keeps_commits_that_are_only_in_the_wal() {
    let s = server().await;
    let (_a, wa, b, wb) = two_friends(&s).await;
    let good = manual_backup(&s);
    drop((wa, wb));
    let dir = s.dir.with_extension("wal");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("live")).unwrap();
    let live = dir.join("live").join(alp_voice_server::DB_FILE);
    std::fs::write(&live, &good).unwrap();
    let mut d = alp_voice_server::db::Db::open(&live).unwrap();
    d.delete_account(&b.id(), false).unwrap();
    let db = dir.join(alp_voice_server::DB_FILE);
    let wal = dir.join("alp-voice.db-wal");
    std::fs::copy(&live, &db).unwrap();
    std::fs::copy(dir.join("live/alp-voice.db-wal"), &wal).unwrap();
    drop(d);
    assert!(std::fs::metadata(&wal).unwrap().len() > 0);
    let without_wal = dir.join("without.db");
    std::fs::copy(&db, &without_wal).unwrap();
    let members = |p: &std::path::Path| alp_voice_server::db::check_backup(p).unwrap();
    assert_eq!(members(&without_wal), 2, "the deletion is only in the WAL");

    let text = tasks::restore(&dir, &mut &good[..], 1_798_675_200).unwrap();
    assert!(text.contains("before-restore-"), "{text}");
    assert_eq!(members(&dir.join("backups/before-restore-20261231-000000.db")), 1, "saved copy includes the WAL");
    assert_eq!(members(&db), 2);
    assert!(!wal.exists());

    // The checkpoint alone makes the file complete, so losing the WAL afterwards loses nothing.
    std::fs::copy(&live, &db).unwrap();
    let mut d = alp_voice_server::db::Db::open(&db).unwrap();
    let _ = d.delete_account(&b.id(), false).unwrap();
    drop(d);
    alp_voice_server::db::checkpoint(&db).unwrap();
    std::fs::copy(&db, &without_wal).unwrap();
    assert_eq!(members(&without_wal), 1);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn data_directory_belongs_to_one_process() {
    let s = server().await;
    let good = manual_backup(&s);
    let r = tasks::restore(&s.dir, &mut &good[..], 1_798_675_200);
    assert!(r.is_err_and(|e| e.contains("in use")));
    assert!(!s.dir.join("restore.tmp").exists());
    // A second server on the same data is refused too.
    let cfg = Config { listen: "127.0.0.1:0".parse().unwrap(), ..s.st.cfg.clone() };
    assert!(start(cfg, async {}).await.is_err_and(|e| e.contains("in use")));
}
