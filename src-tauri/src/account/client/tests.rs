//! Bağlantı katmanı testleri: süreç içinde çalışan gerçek sunucuya karşı (ws://127.0.0.1) ve
//! zamanlama/kopma durumları için betikli sahte bir sunucuya karşı.

use std::net::SocketAddr;

use alp_protocol::code::InviteCode;
use alp_protocol::keys::{Seed, new_device_key};
use alp_protocol::profile::Profile;
use alp_protocol::wire::InviteKind;
use tokio::task::JoinHandle;

use super::*;
use crate::account::store::{AccountFile, Machines, PendingRegister, SCHEMA, Secret};
use crate::account::testutil::{ADDR, first_invite, server, temp_dir};

/// Uygulamanın hesap açarken yazacağı dosya (3d'deki akışın test kopyası).
fn account_for(seed: &Seed, c: Option<&InviteCode>, nick: &str) -> AccountFile {
    let device = new_device_key().unwrap();
    let cert = Cert::issue(&seed.master_key(), &device.verifying_key(), 1).unwrap();
    let addr = ServerAddr::parse(ADDR).unwrap();
    let profile = Profile::sign(&device, &cert, &addr, 1, nick).unwrap();
    AccountFile {
        v: SCHEMA,
        server: ADDR.into(),
        account: seed.account_id(),
        device_secret: Secret::new(device.to_bytes()),
        cert: cert.raw().to_vec(),
        backup_key: Secret::new(*seed.backup_key()),
        profile: profile.raw().to_vec(),
        pending_register: c.map(|c| PendingRegister {
            secret: Secret::new(*c.secret.as_bytes()),
            inviter: c.inviter.as_ref().map(|i| i.account),
        }),
        pending_redeem: None,
        processed_proofs: vec![],
        restore_pending: false,
        machines: Machines { salt: Secret::new([1; 32]), known: vec![] },
        invites: vec![],
        friends: vec![],
        friends_updated: 0,
    }
}

fn store_with(file: AccountFile) -> Shared {
    let d = temp_dir("app");
    let mut s = Store::open(&d, false);
    s.create(file).unwrap();
    Arc::new(Mutex::new(s))
}

struct App {
    handle: ClientHandle,
    events: mpsc::Receiver<Inbound>,
    task: JoinHandle<()>,
}

fn start_with(store: Shared, port: u16, session: u8, timing: Timing) -> App {
    start_cap(store, port, session, timing, EVENT_QUEUE)
}

fn start_cap(store: Shared, port: u16, session: u8, timing: Timing, cap: usize) -> App {
    let (tx, events) = mpsc::channel(cap);
    let cfg = Config { session: [session; 16], enabled: true, target: Some(Target::insecure_local(port)), timing };
    let (handle, fut) = new(store, cfg, tx);
    App { handle, events, task: tokio::spawn(fut) }
}

fn start(store: Shared, port: u16, session: u8) -> App {
    start_with(store, port, session, Timing::default())
}

impl App {
    /// `pred` tutan olaya kadar bekler (en çok 10 sn); arada gelenleri atlar.
    async fn wait(&mut self, what: &str, mut pred: impl FnMut(&Inbound) -> bool) -> Inbound {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            match tokio::time::timeout_at(deadline, self.events.recv()).await {
                Ok(Some(e)) if pred(&e) => return e,
                Ok(Some(_)) => continue,
                Ok(None) => panic!("events closed while waiting for {what}"),
                Err(_) => panic!("timed out waiting for {what}"),
            }
        }
    }

    async fn ready(&mut self) -> (Box<Ready>, bool) {
        match self.wait("ready", |e| matches!(e, Inbound::Ready { .. })).await {
            Inbound::Ready { ready, registered, .. } => (ready, registered),
            _ => unreachable!(),
        }
    }

    async fn stopped(&mut self) -> Stop {
        match self.wait("stopped", |e| matches!(e, Inbound::Status(Status::Stopped(_)))).await {
            Inbound::Status(Status::Stopped(s)) => s,
            _ => unreachable!(),
        }
    }

    async fn waiting(&mut self) -> (Duration, String) {
        match self.wait("waiting", |e| matches!(e, Inbound::Status(Status::Waiting { .. }))).await {
            Inbound::Status(Status::Waiting { retry_in, reason }) => (retry_in, reason),
            _ => unreachable!(),
        }
    }

    /// Bu süre boyunca belirtilen türde olay gelmediğini doğrular. Görev çökerse (kanal
    /// kapanırsa) başarısız olur.
    async fn none_for(&mut self, d: Duration, what: &str, mut pred: impl FnMut(&Inbound) -> bool) {
        let deadline = tokio::time::Instant::now() + d;
        loop {
            match tokio::time::timeout_at(deadline, self.events.recv()).await {
                Err(_) => return,
                Ok(None) => panic!("connection task ended while checking for {what}"),
                Ok(Some(e)) => assert!(!pred(&e), "unexpected {what}: {e:?}"),
            }
        }
    }

    async fn stop(self) {
        self.handle.shutdown();
        tokio::time::timeout(Duration::from_secs(5), self.task).await.expect("task did not end").unwrap();
    }
}

/// Bağlantıları istendiğinde kesebilen TCP aktarıcısı. Kesince yalnızca uygulama tarafını
/// kapatır; sunucu tarafındaki bağlantı açık kalır (sunucu eski oturumu hâlâ canlı sanar).
struct Cutter {
    port: u16,
    cut: tokio::sync::broadcast::Sender<()>,
}

async fn cutter(upstream: u16) -> Cutter {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (cut, _) = tokio::sync::broadcast::channel::<()>(4);
    let cut2 = cut.clone();
    let kept = Arc::new(Mutex::new(Vec::new()));
    tokio::spawn(async move {
        loop {
            let Ok((mut down, _)) = listener.accept().await else { return };
            let mut rx = cut2.subscribe();
            let kept = kept.clone();
            tokio::spawn(async move {
                let Ok(mut up) = tokio::net::TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], upstream))).await else { return };
                let was_cut = tokio::select! {
                    _ = tokio::io::copy_bidirectional(&mut down, &mut up) => false,
                    _ = rx.recv() => true,
                };
                if was_cut {
                    drop(down);
                    kept.lock().unwrap().push(up);
                }
            });
        }
    });
    Cutter { port, cut }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn register_then_login_and_requests() {
    let s = server().await;
    let seed = Seed::generate().unwrap();
    let store = store_with(account_for(&seed, Some(&first_invite(&s.st)), "Ali"));
    let mut app = start(store.clone(), s.port, 1);
    let (ready, registered) = app.ready().await;
    assert!(registered && ready.admin && ready.account_generation == 1);
    assert!(store.lock().unwrap().account().unwrap().pending_register.is_none());
    let secret = InviteSecret::generate().unwrap();
    match app.handle.request(Client::InviteNew { id: secret.invite_id(), kind: InviteKind::Friend }).await {
        Ok(Server::InviteOk { id, .. }) => assert_eq!(id, secret.invite_id()),
        r => panic!("{r:?}"),
    }
    assert_eq!(
        app.handle.request(Client::InviteCancel { id: [9; 32] }).await,
        Err(ReqError::Rejected(ErrorCode::InviteInvalid))
    );
    // Kapatınca istekler gönderilmez; açınca aynı hesapla (artık kayıt değil giriş) döner.
    app.handle.set_enabled(false);
    app.wait("off", |e| matches!(e, Inbound::Status(Status::Off))).await;
    assert_eq!(app.handle.request(Client::RoomClear).await, Err(ReqError::NotConnected));
    app.handle.set_enabled(true);
    let (_, registered) = app.ready().await;
    assert!(!registered);
    app.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn repeated_register_falls_back_to_login() {
    let s = server().await;
    let seed = Seed::generate().unwrap();
    let file = account_for(&seed, Some(&first_invite(&s.st)), "Ali");
    // İlk kopya kaydolur; ikinci kopya hâlâ "kayıt bekliyor" sanıyor (cevap kaybolmuş gibi).
    let mut first = start(store_with(file.clone()), s.port, 1);
    first.ready().await;
    first.stop().await;
    let store = store_with(file);
    let mut app = start(store.clone(), s.port, 1);
    let (_, registered) = app.ready().await;
    assert!(!registered);
    assert!(store.lock().unwrap().account().unwrap().pending_register.is_none());
    app.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reconnects_after_network_drop_with_the_same_session() {
    let s = server().await;
    let cut = cutter(s.port).await;
    let seed = Seed::generate().unwrap();
    let mut app = start(store_with(account_for(&seed, Some(&first_invite(&s.st)), "Ali")), cut.port, 1);
    app.ready().await;
    // Sunucu tarafındaki eski bağlantı açık kalıyor: dönüşte aynı oturum kimliği sayesinde
    // `busy` yerine sessiz değişim.
    let _ = cut.cut.send(());
    app.waiting().await;
    let (_, registered) = app.ready().await;
    assert!(!registered);
    assert!(matches!(app.handle.request(Client::RoomClear).await, Ok(Server::Ok { .. })));
    app.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn busy_takeover_is_one_shot_and_replaced_stays_down() {
    let s = server().await;
    let cut = cutter(s.port).await;
    let seed = Seed::generate().unwrap();
    let file = account_for(&seed, Some(&first_invite(&s.st)), "Ali");
    let mut a = start(store_with(file.clone()), s.port, 1);
    a.ready().await;
    // Kopyalanmış klasör, başka oturum (B, kesilebilen hat üzerinden): durur ve sorar.
    let mut file_b = file.clone();
    file_b.pending_register = None;
    let mut b = start(store_with(file_b), cut.port, 2);
    assert_eq!(b.stopped().await, Stop::Busy);
    assert_eq!(b.handle.request(Client::RoomClear).await, Err(ReqError::NotConnected));
    b.handle.takeover();
    b.ready().await;
    assert_eq!(a.stopped().await, Stop::Replaced(ReplacedReason::Takeover));
    // A kendiliğinden yeniden bağlanmaz.
    a.none_for(Duration::from_secs(2), "reconnect", |e| matches!(e, Inbound::Ready { .. } | Inbound::Status(Status::Connecting))).await;
    // B'nin hattı kopar; B beklerken A devralır. B dönünce devralma isteğini yeniden
    // kullanmamalı: `busy` alıp durmalı, A'yı düşürmemeli.
    let _ = cut.cut.send(());
    b.waiting().await;
    a.handle.takeover();
    a.ready().await;
    assert_eq!(b.stopped().await, Stop::Busy);
    a.none_for(Duration::from_secs(1), "replaced", |e| matches!(e, Inbound::Status(Status::Stopped(_)))).await;
    a.stop().await;
    b.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stale_copy_stops_and_deleted_account_is_unknown() {
    let s = server().await;
    let seed = Seed::generate().unwrap();
    let file = account_for(&seed, Some(&first_invite(&s.st)), "Ali");
    let mut a = start(store_with(file.clone()), s.port, 1);
    a.ready().await;
    // Başka kopyada anahtar yenilendi (nesil 2): bu kopya düşer, sonra eski sayılır.
    let mut renewed = file.clone();
    renewed.pending_register = None;
    let device = new_device_key().unwrap();
    let cert = Cert::issue(&seed.master_key(), &device.verifying_key(), 2).unwrap();
    renewed.device_secret = Secret::new(device.to_bytes());
    renewed.cert = cert.raw().to_vec();
    renewed.profile = Profile::sign(&device, &cert, &ServerAddr::parse(ADDR).unwrap(), 1, "Ali").unwrap().raw().to_vec();
    let mut b = start(store_with(renewed), s.port, 2);
    b.ready().await;
    assert_eq!(a.stopped().await, Stop::Replaced(ReplacedReason::KeyRenewed));
    a.handle.retry_now();
    match a.stopped().await {
        Stop::StaleCert { server_cert: Some(c) } => assert_eq!(c, cert.raw()),
        other => panic!("{other:?}"),
    }
    // Girişten önceki tek işler: sertifika sorgusu ve ana anahtarla silme.
    let t = Target::insecure_local(s.port);
    assert_eq!(fetch_cert(&t, &seed.account_id()).await.unwrap(), Some(cert.raw().to_vec()));
    let addr = ServerAddr::parse(ADDR).unwrap();
    assert_eq!(delete_account(&t, &addr, &seed.master_key()).await.unwrap(), DeleteResult::Deleted);
    assert_eq!(b.stopped().await, Stop::Replaced(ReplacedReason::Deleted));
    assert_eq!(delete_account(&t, &addr, &seed.master_key()).await.unwrap(), DeleteResult::UnknownAccount);
    assert_eq!(fetch_cert(&t, &seed.account_id()).await.unwrap(), None);
    b.handle.retry_now();
    assert_eq!(b.stopped().await, Stop::UnknownAccount);
    a.stop().await;
    b.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_register_stops() {
    let s = server().await;
    let seed = Seed::generate().unwrap();
    let mut c = first_invite(&s.st);
    // Sunucunun hiç görmediği bir davet.
    c.secret = InviteSecret::generate().unwrap();
    let mut app = start(store_with(account_for(&seed, Some(&c), "Ali")), s.port, 1);
    assert_eq!(app.stopped().await, Stop::RegisterFailed(ErrorCode::InviteInvalid));
    app.stop().await;
}

// ------------------------------------------------------------------ sahte sunucu

type FakeWs = WebSocketStream<TcpStream>;

/// Her yeni bağlantıyı teste veren, kendisi hiçbir şey yapmayan sunucu.
struct Fake {
    port: u16,
    conns: mpsc::Receiver<FakeWs>,
}

async fn fake() -> Fake {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (tx, conns) = mpsc::channel(8);
    tokio::spawn(async move {
        loop {
            let Ok((tcp, _)) = listener.accept().await else { return };
            let Ok(ws) = tokio_tungstenite::accept_async(tcp).await else { continue };
            if tx.send(ws).await.is_err() {
                return;
            }
        }
    });
    Fake { port, conns }
}

impl Fake {
    async fn next(&mut self) -> FakeWs {
        tokio::time::timeout(Duration::from_secs(10), self.conns.recv()).await.expect("no connection").unwrap()
    }

    /// Bağlantıyı alır, `hello` gönderir, `auth`'u okur ve gövdesini döner (cevap vermez).
    async fn auth(&mut self) -> (FakeWs, AuthBody) {
        let mut ws = self.next().await;
        srv_send(&mut ws, &Server::Hello { versions: vec![PROTOCOL_VERSION], nonce: [3; 32] }).await;
        let (_, msg) = srv_recv(&mut ws).await;
        let Client::Auth { body, .. } = msg else { panic!("expected auth, got {msg:?}") };
        (ws, serde_json::from_slice(&body).unwrap())
    }

    /// Girişi kabul eder (imzaya bakmadan) ve oturumu teste verir.
    async fn session(&mut self) -> (FakeWs, AuthBody) {
        let (mut ws, body) = self.auth().await;
        srv_send(&mut ws, &Server::Ready(Box::new(empty_ready()))).await;
        (ws, body)
    }
}

fn empty_ready() -> Ready {
    Ready { account_generation: 1, admin: false, rights: Some(0), friends: vec![], invites: vec![], proofs: vec![] }
}

async fn srv_send(ws: &mut FakeWs, m: &Server) {
    ws.send(Message::Text(m.to_json().into())).await.unwrap();
}

async fn srv_recv(ws: &mut FakeWs) -> (Option<u32>, Client) {
    loop {
        let m = tokio::time::timeout(Duration::from_secs(10), ws.next()).await.expect("client silent").expect("closed").expect("ws error");
        if let Message::Text(t) = m {
            let v: serde_json::Value = serde_json::from_str(t.as_str()).unwrap();
            let rid = v.get("rid").and_then(|r| r.as_u64()).map(|r| r as u32);
            return (rid, serde_json::from_value(v).unwrap());
        }
    }
}

fn fast() -> Timing {
    Timing {
        connect: Duration::from_secs(2),
        hello: Duration::from_millis(300),
        auth: Duration::from_millis(300),
        request: Duration::from_millis(500),
        idle: Duration::from_secs(60),
        backoff_min: Duration::from_millis(100),
        backoff_max: Duration::from_millis(1600),
        stable: Duration::from_millis(500),
    }
}

fn login_store() -> Shared {
    store_with(account_for(&Seed::generate().unwrap(), None, "Ali"))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn replies_match_by_id_and_unanswered_requests_end_unknown() {
    let mut f = fake().await;
    let mut app = start_with(login_store(), f.port, 1, Timing::default());
    let (mut ws, _) = f.session().await;
    app.ready().await;
    let h1 = app.handle.clone();
    let h2 = app.handle.clone();
    let r1 = tokio::spawn(async move { h1.request(Client::RoomClear).await });
    let (rid1, _) = srv_recv(&mut ws).await;
    let r2 = tokio::spawn(async move { h2.request(Client::InviteCancel { id: [1; 32] }).await });
    let (rid2, _) = srv_recv(&mut ws).await;
    // Bilinmeyen kimlik yok sayılır; cevaplar ters sırada da doğru isteğe gider.
    srv_send(&mut ws, &Server::Ok { rid: Some(9999) }).await;
    srv_send(&mut ws, &Server::Error { rid: rid2, code: ErrorCode::InviteInvalid, cert: None }).await;
    srv_send(&mut ws, &Server::Ok { rid: rid1 }).await;
    assert_eq!(r1.await.unwrap(), Ok(Server::Ok { rid: rid1 }));
    assert_eq!(r2.await.unwrap(), Err(ReqError::Rejected(ErrorCode::InviteInvalid)));
    // Sunucu isteği alır ve cevap vermeden kopar: sonuç bilinmiyor.
    let h3 = app.handle.clone();
    let r3 = tokio::spawn(async move { h3.request(Client::RoomClear).await });
    let _ = srv_recv(&mut ws).await;
    drop(ws);
    assert_eq!(r3.await.unwrap(), Err(ReqError::Unknown));
    app.waiting().await;
    app.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn hello_auth_request_and_idle_timeouts() {
    let mut f = fake().await;
    let mut app = start_with(login_store(), f.port, 1, Timing { idle: Duration::from_millis(700), ..fast() });
    // hello hiç gelmiyor.
    let _silent = f.next().await;
    assert!(app.waiting().await.1.contains("did not answer"));
    // hello geliyor, auth cevabı gelmiyor.
    let (_ws, _) = f.auth().await;
    assert!(app.waiting().await.1.contains("did not answer"));
    // Oturumda istek cevapsız kalıyor.
    let (mut ws, _) = f.session().await;
    app.ready().await;
    assert_eq!(app.handle.request(Client::RoomClear).await, Err(ReqError::Unknown));
    assert!(app.waiting().await.1.contains("request timed out"));
    drop(ws);
    // Oturumda hiçbir çerçeve (ping dahil) gelmiyor.
    let (_ws2, _) = f.session().await;
    app.ready().await;
    assert!(app.waiting().await.1.contains("no frames"));
    ws = f.session().await.0;
    drop(ws);
    app.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn takeover_is_dropped_by_disable_and_used_only_once() {
    let mut f = fake().await;
    let mut app = start_with(login_store(), f.port, 1, fast());
    // Bağlanırken devral + kapat: istek düşer.
    let silent = f.next().await;
    app.handle.takeover();
    app.handle.set_enabled(false);
    app.wait("off", |e| matches!(e, Inbound::Status(Status::Off))).await;
    drop(silent);
    // Kapalıyken devralma saklanmaz.
    app.handle.takeover();
    app.handle.set_enabled(true);
    let (mut ws, body) = f.auth().await;
    assert!(!body.takeover);
    drop(ws);
    app.waiting().await;
    // Bağlanırken devral: bu girişte kullanılır. Giriş cevabı beklenirken ikinci tıklama gelir.
    let silent = f.next().await;
    app.handle.takeover();
    drop(silent);
    let (w, body) = f.auth().await;
    ws = w;
    assert!(body.takeover);
    // İkinci tıklama ile giriş cevabı aynı anda hazır (hangisinin önce seçildiği önemsiz).
    app.handle.takeover();
    srv_send(&mut ws, &Server::Ready(Box::new(empty_ready()))).await;
    app.ready().await;
    drop(ws);
    // Kopup dönünce devralma istenmez.
    let (_ws, body) = f.auth().await;
    assert!(!body.takeover);
    app.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn slow_consumer_drops_the_connection_instead_of_blocking() {
    let mut f = fake().await;
    let mut app = start_cap(login_store(), f.port, 1, fast(), 8);
    let (mut ws, _) = f.session().await;
    app.ready().await;
    // Üst katman olayları okumuyor; sunucu olay yağdırıyor.
    let info = alp_protocol::wire::InviteInfo { id: [1; 32], kind: InviteKind::Friend, expires: 1, status: alp_protocol::wire::InviteStatus::Open };
    for _ in 0..50 {
        if ws.send(Message::Text(Server::Invite(info.clone()).to_json().into())).await.is_err() {
            break;
        }
    }
    // Görev beklemeden bağlantıyı bırakır: sunucu tarafı kapanışı görür.
    let closed = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => return,
                _ => {}
            }
        }
    })
    .await;
    assert!(closed.is_ok(), "connection was not dropped");
    // Olay kuyruğu dolu olsa da son durum `watch` kanalında doğru.
    let mut st = app.handle.status();
    tokio::time::timeout(Duration::from_secs(5), st.wait_for(|s| matches!(s, Status::Waiting { .. } | Status::Connecting | Status::Online)))
        .await
        .unwrap()
        .unwrap();
    // Kapanış hâlâ hemen işleniyor.
    app.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn short_sessions_keep_backoff_long_ones_reset_it() {
    let mut f = fake().await;
    let mut app = start_with(login_store(), f.port, 1, fast());
    let mut waits = vec![];
    for _ in 0..3 {
        let (ws, _) = f.session().await;
        app.ready().await;
        drop(ws);
        waits.push(app.waiting().await.0);
    }
    let ms = |d: Duration| d.as_millis();
    assert!((80..=120).contains(&ms(waits[0])), "{waits:?}");
    assert!((160..=240).contains(&ms(waits[1])), "{waits:?}");
    assert!((320..=480).contains(&ms(waits[2])), "{waits:?}");
    // Kararlı (≥ 500 ms) oturumdan sonra baştan.
    let (ws, _) = f.session().await;
    app.ready().await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    drop(ws);
    let w = app.waiting().await.0;
    assert!((80..=120).contains(&ms(w)), "{w:?}");
    app.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unreachable_server_waits_with_growing_backoff() {
    let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let mut app = start_with(login_store(), free, 1, fast());
    let a = app.waiting().await.0;
    let b = app.waiting().await.0;
    assert!(a < b && b <= Duration::from_millis(240), "{a:?} {b:?}");
    app.stop().await;
}

#[test]
fn backoff_doubles_with_jitter_and_caps() {
    let (min, max) = (Duration::from_secs(1), Duration::from_secs(60));
    let mut b = Backoff::new(min, max);
    for i in 0..10 {
        let d = b.next();
        let base = (min * 2u32.pow(i)).min(max);
        assert!(d >= base.mul_f64(0.79) && d <= base.mul_f64(1.21), "{i}: {d:?}");
    }
    b.reset();
    assert!(b.next() <= Duration::from_millis(1210));
}

#[test]
fn outgoing_pace_stays_under_the_server_limits() {
    let t0 = Instant::now();
    let ms = |d: Duration| d.as_millis();
    // Küçük çerçeveler: 24 tanesi beklemeden, 25. yaklaşık 125 ms.
    let mut p = Pace::new();
    p.all.at = t0;
    p.large.at = t0;
    for i in 0..24 {
        assert_eq!(p.delay_at(100, t0), Duration::ZERO, "{i}");
    }
    assert_eq!(ms(p.delay_at(100, t0)), 125);
    // Tam 4 KiB yalnızca genel kovadan; bir bayt fazlası büyük kovadan da düşer.
    let mut p = Pace::new();
    p.all.at = t0;
    p.large.at = t0;
    p.delay_at(wire::limits::FRAME, t0);
    assert_eq!(p.large.have, PACE_LARGE.1);
    p.delay_at(wire::limits::FRAME + 1, t0);
    assert_eq!(p.large.have, PACE_LARGE.1 - 1.0);
    // Büyük çerçeveler: 8 tanesi beklemeden, 9. yaklaşık 1,25 sn.
    let mut p = Pace::new();
    p.all.at = t0;
    p.large.at = t0;
    for i in 0..8 {
        assert_eq!(p.delay_at(5000, t0), Duration::ZERO, "{i}");
    }
    assert_eq!(ms(p.delay_at(5000, t0)), 1250);
    // Uzun boşluktan sonra iki kova da tam dolmuş, ama üst sınırı aşmamış olur.
    let later = t0 + Duration::from_secs(3600);
    assert_eq!(p.delay_at(5000, later), Duration::ZERO);
    assert_eq!(p.all.have, PACE.1 - 1.0);
    assert_eq!(p.large.have, PACE_LARGE.1 - 1.0);
    // Saniyede düzenli 8 küçük çerçeve hiç beklemez; sunucunun sınırı saniyede 10.
    let mut p = Pace::new();
    p.all.at = t0;
    p.large.at = t0;
    for i in 0..200u64 {
        assert_eq!(p.delay_at(100, t0 + Duration::from_millis(i * 125)), Duration::ZERO, "{i}");
    }
    const { assert!(PACE.0 < 10.0 && PACE.1 < 30.0 && PACE_LARGE.0 < 1.0 && PACE_LARGE.1 < 10.0) };
}

/// Yeniden oluşturulan bağlantı denetleyicisi öncekinin oturum numarasını alamaz (eski oturuma
/// bağlı istek yeni bağlantıya gidemesin).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_numbers_are_unique_across_controllers() {
    let s = server().await;
    let seed = Seed::generate().unwrap();
    let store = store_with(account_for(&seed, Some(&first_invite(&s.st)), "Ali"));
    let mut first = start(store.clone(), s.port, 1);
    first.ready().await;
    let old = first.handle.session();
    let old_handle = first.handle.clone();
    first.stop().await;
    let mut second = start(store.clone(), s.port, 1);
    second.ready().await;
    let new = second.handle.session();
    assert!(old != 0 && new != 0 && new != old, "{old} {new}");
    // Eski oturuma bağlı istek yeni denetleyiciye verilmez.
    assert_eq!(second.handle.request_in(old, Client::RoomClear).await, Err(ReqError::NotConnected));
    assert_eq!(old_handle.request_in(old, Client::RoomClear).await, Err(ReqError::NotConnected));
    second.stop().await;
}

/// Hız beklemesindeki isteğin kapısı bekleme bittikten sonra sorulur; kapı hayır derse çerçeve
/// hiç yazılmaz (sunucu sıradaki isteği alır). Bekleme test kancasıyla zorlanır; kapı çağrıldığı
/// anda isteğin bekleme dalından çıkmış olduğu sayaçla görülür.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gate_is_asked_after_the_pace_wait_and_can_stop_the_frame() {
    let mut f = fake().await;
    let mut app = start_with(login_store(), f.port, 1, Timing::default());
    let (mut ws, _) = f.session().await;
    app.ready().await;
    let h = app.handle.clone();
    let seen = Arc::new(Mutex::new(None::<u64>));
    let (s2, h2) = (seen.clone(), h.clone());
    let gate: Gate = Box::new(move || {
        *s2.lock().unwrap() = Some(h2.paced_for_test());
        false
    });
    assert_eq!(h.paced_for_test(), 0);
    h.force_pace_wait_for_test(200);
    let session = h.session();
    assert_eq!(h.request_gated(session, Client::RoomClear, Some(gate)).await, Err(ReqError::NotConnected));
    assert_eq!(*seen.lock().unwrap(), Some(1), "the gate was asked after leaving the pace wait");
    // Bekleme sırasında gelen çerçeveler işlenir; sunucuya giden ilk çerçeve sonraki isteğinkidir.
    let h3 = app.handle.clone();
    let next = tokio::spawn(async move { h3.request(Client::InviteCancel { id: [7; 32] }).await });
    let (rid, msg) = srv_recv(&mut ws).await;
    assert!(matches!(msg, Client::InviteCancel { .. }), "{msg:?}");
    srv_send(&mut ws, &Server::Ok { rid }).await;
    assert!(next.await.unwrap().is_ok());
    app.stop().await;
}

/// Hız beklemesindeki istek beklerken gelen cevaplar işlenir (oturum döngüsü durmaz). Bekleme
/// test kancasıyla süresiz tutulur ve elle bırakılır; zaman yalnızca takılma koruması.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn replies_are_handled_during_the_pace_wait() {
    let mut f = fake().await;
    let mut app = start_with(login_store(), f.port, 1, Timing::default());
    let (mut ws, _) = f.session().await;
    app.ready().await;
    let h1 = app.handle.clone();
    let first = tokio::spawn(async move { h1.request(Client::RoomClear).await });
    let (rid1, _) = srv_recv(&mut ws).await;
    app.handle.force_pace_wait_for_test(3_600_000);
    let h2 = app.handle.clone();
    let second = tokio::spawn(async move { h2.request(Client::InviteCancel { id: [8; 32] }).await });
    let h = app.handle.clone();
    tokio::time::timeout(Duration::from_secs(10), async {
        while h.holding_for_test() == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("stuck: second request never held");
    srv_send(&mut ws, &Server::Ok { rid: rid1 }).await;
    let r = tokio::time::timeout(Duration::from_secs(10), first).await.expect("stuck: first reply");
    assert!(r.unwrap().is_ok());
    assert_eq!(app.handle.paced_for_test(), 0, "the reply was handled while the second request was held");
    app.handle.release_held_for_test();
    let (rid2, msg) = srv_recv(&mut ws).await;
    assert!(matches!(msg, Client::InviteCancel { .. }));
    srv_send(&mut ws, &Server::Ok { rid: rid2 }).await;
    assert!(second.await.unwrap().is_ok());
    assert_eq!(app.handle.paced_for_test(), 1);
    app.stop().await;
}
