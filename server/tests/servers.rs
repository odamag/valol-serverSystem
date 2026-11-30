//! ゲームサーバー API の結合テスト（設計書 12 §3.4）。EC2 は偽物に差し替える。
//!
//! Minecraft は「永続スポットの停止/起動」。スポットに空きが無いときは起動せず、待ってもらう。

mod common;

use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use axum::http::StatusCode;
use serde_json::{Value, json};
use tower::ServiceExt;

use common::{body_json, json_request, site_pass_cookie, test_state, test_state_with};
use serversystem::AppState;
use serversystem::build_app;
use serversystem::clock::FixedClock;
use serversystem::config::TEST_ADMIN_PASSWORD;
use serversystem::services::game_servers::{
    DnsUpdater, GameServerBackend, GameServerService, InstanceInfo, StartError, VersionSource,
};

const SPOT: &str = "i-spot";

struct Fake {
    /// describe が返すインスタンス（聞かれた ID と同じときだけ返す）
    instance: Mutex<Option<InstanceInfo>>,
    describe_calls: AtomicUsize,
    described_ids: Mutex<Vec<String>>,
    /// `set_tag` の呼び出しを (id, key, value) で順に記録する
    tags: Mutex<Vec<(String, String, String)>>,
    /// 起動に成功したインスタンス
    started: Mutex<Vec<String>>,
    stopped: Mutex<Vec<String>>,
    /// スポットの起動を「空きが無い」で失敗させる
    spot_unavailable: Mutex<bool>,
    /// 起動を、それ以外のエラーで失敗させる
    start_fails: Mutex<bool>,
    fail_describe: Mutex<bool>,
}

impl Default for Fake {
    fn default() -> Self {
        Fake {
            instance: Mutex::new(Some(spot("stopped", None))),
            describe_calls: AtomicUsize::new(0),
            described_ids: Mutex::new(Vec::new()),
            tags: Mutex::new(Vec::new()),
            started: Mutex::new(Vec::new()),
            stopped: Mutex::new(Vec::new()),
            spot_unavailable: Mutex::new(false),
            start_fails: Mutex::new(false),
            fail_describe: Mutex::new(false),
        }
    }
}

impl Fake {
    fn put(&self, i: InstanceInfo) {
        *self.instance.lock().unwrap() = Some(i);
    }

    /// 書かれたタグを (key, value) の順で返す（ID は SPOT だけのはずなので確かめて落とす）
    fn tag_calls(&self) -> Vec<(String, String)> {
        self.tags
            .lock()
            .unwrap()
            .iter()
            .map(|(id, k, v)| {
                assert_eq!(id, SPOT);
                (k.clone(), v.clone())
            })
            .collect()
    }
}

/// 最新版の偽物。`latest` が `None` なら取得に失敗する。
struct FakeVersions {
    latest: Mutex<Option<String>>,
    calls: AtomicUsize,
}

impl FakeVersions {
    fn new(latest: Option<&str>) -> Self {
        Self {
            latest: Mutex::new(latest.map(str::to_owned)),
            calls: AtomicUsize::new(0),
        }
    }
    fn set(&self, latest: Option<&str>) {
        *self.latest.lock().unwrap() = latest.map(str::to_owned);
    }
    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl VersionSource for FakeVersions {
    async fn latest_release(&self) -> anyhow::Result<String> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        match self.latest.lock().unwrap().clone() {
            Some(v) => Ok(v),
            None => anyhow::bail!("ConnectError: 秘密の Mojang エラー文"),
        }
    }
}

#[async_trait]
impl GameServerBackend for Fake {
    async fn describe(&self, id: &str) -> anyhow::Result<Option<InstanceInfo>> {
        self.describe_calls.fetch_add(1, Ordering::SeqCst);
        self.described_ids.lock().unwrap().push(id.to_owned());
        if *self.fail_describe.lock().unwrap() {
            anyhow::bail!("AccessDenied: 秘密の AWS エラー文");
        }
        Ok(self
            .instance
            .lock()
            .unwrap()
            .clone()
            .filter(|i| i.instance_id == id))
    }
    async fn set_tag(&self, id: &str, key: &str, value: &str) -> anyhow::Result<()> {
        self.tags
            .lock()
            .unwrap()
            .push((id.to_owned(), key.to_owned(), value.to_owned()));
        Ok(())
    }
    async fn start(&self, id: &str) -> Result<(), StartError> {
        // 同時に来たもう 1 つの起動が割り込める余地を作る
        tokio::time::sleep(Duration::from_millis(50)).await;
        if *self.start_fails.lock().unwrap() {
            return Err(StartError::Other(anyhow::anyhow!(
                "UnauthorizedOperation: 秘密の AWS エラー文"
            )));
        }
        if *self.spot_unavailable.lock().unwrap() {
            return Err(StartError::SpotUnavailable(anyhow::anyhow!(
                "InsufficientInstanceCapacity"
            )));
        }
        self.started.lock().unwrap().push(id.to_owned());
        Ok(())
    }
    async fn stop(&self, id: &str) -> anyhow::Result<()> {
        self.stopped.lock().unwrap().push(id.to_owned());
        Ok(())
    }
}

/// スポットのインスタンス（`state` の状態）
fn spot(state: &str, game_status: Option<&str>) -> InstanceInfo {
    InstanceInfo {
        instance_id: SPOT.to_owned(),
        state: state.to_owned(),
        public_ip: (state != "stopped").then(|| "203.0.113.5".to_owned()),
        game_status: game_status.map(str::to_owned),
        ..Default::default()
    }
}

/// 止まっているスポットに、タグの値を足したもの
fn stopped_with(edit: impl FnOnce(&mut InstanceInfo)) -> InstanceInfo {
    let mut i = spot("stopped", None);
    edit(&mut i);
    i
}

async fn setup() -> (AppState, Arc<FixedClock>, Arc<Fake>, String) {
    let (state, clock, fake, _, pass) = setup_v(Some("1.21.4")).await;
    (state, clock, fake, pass)
}

/// 最新版の偽物つき。`latest` が `None` なら取得に失敗する。
async fn setup_v(
    latest: Option<&str>,
) -> (
    AppState,
    Arc<FixedClock>,
    Arc<Fake>,
    Arc<FakeVersions>,
    String,
) {
    setup_with(latest, |_| {}).await
}

async fn setup_with(
    latest: Option<&str>,
    edit: impl FnOnce(&mut serversystem::config::Config),
) -> (
    AppState,
    Arc<FixedClock>,
    Arc<Fake>,
    Arc<FakeVersions>,
    String,
) {
    let (mut state, clock) = test_state_with(edit).await;
    let fake = Arc::new(Fake::default());
    let versions = Arc::new(FakeVersions::new(latest));
    state.game_servers = Arc::new(
        GameServerService::new(fake.clone(), &state.config).with_versions(versions.clone()),
    );
    let pass = site_pass_cookie(&state).await;
    (state, clock, fake, versions, pass)
}

/// ボディつきの POST（`json_request` が Origin を付ける）
async fn post(state: &AppState, uri: &str, pass: &str, body: Value) -> (StatusCode, Value) {
    let res = build_app(state.clone())
        .oneshot(json_request("POST", uri, &[pass], Some(body)))
        .await
        .unwrap();
    (res.status(), body_json(res).await)
}

async fn call(state: &AppState, method: &str, uri: &str, pass: &str) -> (StatusCode, Value) {
    let res = build_app(state.clone())
        .oneshot(json_request(method, uri, &[pass], None))
        .await
        .unwrap();
    (res.status(), body_json(res).await)
}

async fn display_state(state: &AppState, pass: &str) -> Value {
    let (st, v) = call(state, "GET", "/api/v1/servers", pass).await;
    assert_eq!(st, StatusCode::OK);
    v["servers"]["minecraft"]["displayState"].clone()
}

const START: &str = "/api/v1/servers/minecraft/start";
const STOP: &str = "/api/v1/servers/minecraft/stop";

// ── displayState の表（行ごとに 1 つ） ──

#[tokio::test]
async fn display_closing_for_shutting_down_and_stopping() {
    for s in ["shutting-down", "stopping"] {
        let (state, _, fake, pass) = setup().await;
        fake.put(spot(s, Some("Online")));
        assert_eq!(display_state(&state, &pass).await, json!("closing"));
    }
}

#[tokio::test]
async fn display_ready_when_running_and_online() {
    let (state, _, fake, pass) = setup().await;
    fake.put(spot("running", Some("Online")));
    assert_eq!(display_state(&state, &pass).await, json!("ready"));
}

#[tokio::test]
async fn display_loading_when_running_but_not_online() {
    for gs in [Some("Booting"), None] {
        let (state, _, fake, pass) = setup().await;
        fake.put(spot("running", gs));
        assert_eq!(display_state(&state, &pass).await, json!("loading"));
    }
}

#[tokio::test]
async fn display_pending_when_instance_is_pending() {
    let (state, _, fake, pass) = setup().await;
    fake.put(spot("pending", None));
    assert_eq!(display_state(&state, &pass).await, json!("pending"));
}

#[tokio::test]
async fn display_pending_when_stopped_within_lock() {
    let (state, clock, fake, pass) = setup().await;
    let (st, _) = call(&state, "POST", START, &pass).await;
    assert_eq!(st, StatusCode::OK);
    clock.advance(119);
    assert_eq!(fake.started.lock().unwrap().as_slice(), [SPOT]);
    // EC2 の状態がまだ stopped のままでも、ロックの間は pending と出す
    assert_eq!(display_state(&state, &pass).await, json!("pending"));
}

#[tokio::test]
async fn display_stopped_when_stopped_and_no_lock() {
    let (state, clock, _, pass) = setup().await;
    assert_eq!(display_state(&state, &pass).await, json!("stopped"));
    // ロックが 120 秒たって切れたあとも stopped
    let (st, _) = call(&state, "POST", START, &pass).await;
    assert_eq!(st, StatusCode::OK);
    clock.advance(120);
    assert_eq!(display_state(&state, &pass).await, json!("stopped"));
}

#[tokio::test]
async fn stopped_instance_hides_stale_online_tag() {
    // 前回の Online のタグが残っていても、止まっていれば stopped で、gameStatus は空
    let (state, _, fake, pass) = setup().await;
    fake.put(spot("stopped", Some("Online")));
    let (_, v) = call(&state, "GET", "/api/v1/servers", &pass).await;
    assert_eq!(
        v["servers"]["minecraft"],
        json!({
            "name": "⛏️ Minecraft", "port": 25565, "state": "stopped",
            "displayState": "stopped", "ip": "", "host": "",
            "instanceId": SPOT, "gameStatus": "",
            "version": "", "latestVersion": "1.21.4", "updateAvailable": false,
            "updateError": "", "world": "", "worlds": [], "diskFreeGb": null,
            "adminEnabled": true
        })
    );
}

#[tokio::test]
async fn display_stopped_when_instance_is_missing() {
    let (state, _, fake, pass) = setup().await;
    *fake.instance.lock().unwrap() = None;
    assert_eq!(display_state(&state, &pass).await, json!("stopped"));
}

#[tokio::test]
async fn status_json_has_same_shape_as_php() {
    let (state, _, fake, pass) = setup().await;
    fake.put(spot("running", Some("Online")));
    let (st, v) = call(&state, "GET", "/api/v1/servers", &pass).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        v,
        json!({
            "servers": {"minecraft": {
                "name": "⛏️ Minecraft", "port": 25565, "state": "running",
                "displayState": "ready", "ip": "203.0.113.5", "host": "",
                "instanceId": SPOT, "gameStatus": "Online",
                "version": "", "latestVersion": "1.21.4", "updateAvailable": false,
                "updateError": "", "world": "", "worlds": [], "diskFreeGb": null,
                "adminEnabled": true
            }},
            "message": ""
        })
    );
    assert_eq!(fake.described_ids.lock().unwrap().as_slice(), [SPOT]);
}

// ── 起動 ──

#[tokio::test]
async fn start_resets_game_status_then_starts_spot() {
    let (state, _, fake, pass) = setup().await;
    fake.put(spot("stopped", Some("Online")));
    let (st, v) = call(&state, "POST", START, &pass).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        v,
        json!({"success": true, "message": "🚀 起動リクエストを送信しました"})
    );
    assert_eq!(
        fake.tags.lock().unwrap().as_slice(),
        [(
            SPOT.to_owned(),
            "GameStatus".to_owned(),
            "Booting".to_owned()
        )]
    );
    assert_eq!(fake.started.lock().unwrap().as_slice(), [SPOT]);
}

#[tokio::test]
async fn start_when_not_stopped_is_conflict_without_start() {
    for s in ["pending", "running", "stopping"] {
        let (state, _, fake, pass) = setup().await;
        fake.put(spot(s, None));
        let (st, v) = call(&state, "POST", START, &pass).await;
        assert_eq!(st, StatusCode::CONFLICT, "{s}");
        assert_eq!(
            v["message"],
            json!("⚠️ すでに起動しているか、停止処理中です。")
        );
        assert!(fake.started.lock().unwrap().is_empty());
        assert!(fake.tags.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn start_never_creates_an_instance_when_spot_is_missing() {
    let (state, _, fake, pass) = setup().await;
    *fake.instance.lock().unwrap() = None;
    let (st, v) = call(&state, "POST", START, &pass).await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);
    assert!(!v.to_string().contains(SPOT));
    assert!(fake.started.lock().unwrap().is_empty());
}

#[tokio::test]
async fn second_start_within_120s_is_409_then_ok_after() {
    let (state, clock, fake, pass) = setup().await;
    assert_eq!(call(&state, "POST", START, &pass).await.0, StatusCode::OK);
    clock.advance(119);
    let (st, v) = call(&state, "POST", START, &pass).await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(v["message"], json!("⚠️ ⛏️ Minecraft は起動処理中です。"));
    assert_eq!(fake.started.lock().unwrap().len(), 1);
    clock.advance(1);
    assert_eq!(call(&state, "POST", START, &pass).await.0, StatusCode::OK);
    assert_eq!(fake.started.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn concurrent_starts_start_only_once() {
    let (state, _, fake, pass) = setup().await;
    let (a, b) = tokio::join!(
        call(&state, "POST", START, &pass),
        call(&state, "POST", START, &pass)
    );
    let mut codes = [a.0, b.0];
    codes.sort();
    assert_eq!(codes, [StatusCode::OK, StatusCode::CONFLICT]);
    assert_eq!(fake.started.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn spot_unavailable_is_409_and_unlocks() {
    let (state, _, fake, pass) = setup().await;
    *fake.spot_unavailable.lock().unwrap() = true;
    let (st, v) = call(&state, "POST", START, &pass).await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(
        v["message"],
        json!("⚠️ いまスポットの空きがありません。しばらくしてからもう一度押してください。")
    );
    assert!(fake.started.lock().unwrap().is_empty());
    // ロックは外れているので、空きが戻ればすぐ押し直せる
    *fake.spot_unavailable.lock().unwrap() = false;
    assert_eq!(call(&state, "POST", START, &pass).await.0, StatusCode::OK);
    assert_eq!(fake.started.lock().unwrap().as_slice(), [SPOT]);
}

#[tokio::test]
async fn other_start_errors_are_502_without_aws_text() {
    let (state, _, fake, pass) = setup().await;
    *fake.start_fails.lock().unwrap() = true;
    let (st, v) = call(&state, "POST", START, &pass).await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);
    assert!(!v.to_string().contains("UnauthorizedOperation"));
}

// ── 停止 ──

#[tokio::test]
async fn stop_stops_configured_instance_not_client_id() {
    let (state, _, fake, pass) = setup().await;
    fake.put(spot("running", Some("Online")));
    // クライアントが instanceId を送っても無視される
    let res = build_app(state.clone())
        .oneshot(json_request(
            "POST",
            STOP,
            &[&pass],
            Some(json!({"instanceId": "i-someone-else"})),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(
        body_json(res).await,
        json!({"success": true, "message": "停止リクエストを送信しました"})
    );
    assert_eq!(fake.stopped.lock().unwrap().as_slice(), [SPOT]);
}

#[tokio::test]
async fn stop_when_nothing_is_running_does_nothing() {
    for s in ["stopped", "stopping"] {
        let (state, _, fake, pass) = setup().await;
        fake.put(spot(s, None));
        let (st, v) = call(&state, "POST", STOP, &pass).await;
        assert_eq!(st, StatusCode::CONFLICT, "{s}");
        assert_eq!(v["message"], json!("⚠️ 停止するサーバーが見つかりません"));
        assert!(fake.stopped.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn stop_clears_start_lock_and_cache() {
    let (state, _, fake, pass) = setup().await;
    assert_eq!(call(&state, "POST", START, &pass).await.0, StatusCode::OK);
    fake.put(spot("running", None));
    assert_eq!(display_state(&state, &pass).await, json!("loading"));
    assert_eq!(call(&state, "POST", STOP, &pass).await.0, StatusCode::OK);
    fake.put(spot("stopped", None));
    // 停止でロックもキャッシュも消えるので、すぐ stopped になる
    assert_eq!(display_state(&state, &pass).await, json!("stopped"));
}

// ── キャッシュ ──

#[tokio::test]
async fn status_is_cached_for_3_seconds_and_dropped_by_start() {
    let (state, clock, fake, pass) = setup().await;
    display_state(&state, &pass).await;
    clock.advance(2);
    display_state(&state, &pass).await;
    assert_eq!(fake.describe_calls.load(Ordering::SeqCst), 1);
    clock.advance(1);
    display_state(&state, &pass).await;
    assert_eq!(fake.describe_calls.load(Ordering::SeqCst), 2);

    // 起動でキャッシュが捨てられる（describe は起動の確認で 1 回 + 状態で 1 回）
    call(&state, "POST", START, &pass).await;
    assert_eq!(fake.describe_calls.load(Ordering::SeqCst), 3);
    assert_eq!(display_state(&state, &pass).await, json!("pending"));
    assert_eq!(fake.describe_calls.load(Ordering::SeqCst), 4);
}

// ── エラー文を出さない ──

#[tokio::test]
async fn aws_error_text_is_not_exposed() {
    let (state, _, fake, pass) = setup().await;
    *fake.fail_describe.lock().unwrap() = true;
    let (st, v) = call(&state, "GET", "/api/v1/servers", &pass).await;
    assert_eq!(st, StatusCode::OK);
    assert!(!v.to_string().contains("AccessDenied"));
    assert_eq!(v["servers"]["minecraft"]["displayState"], json!("stopped"));
    assert_ne!(v["message"], json!(""));

    let (st, v) = call(&state, "POST", START, &pass).await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);
    assert!(!v.to_string().contains("AccessDenied"));
    // 失敗したらロックは外れ、すぐやり直せる
    *fake.fail_describe.lock().unwrap() = false;
    assert_eq!(call(&state, "POST", START, &pass).await.0, StatusCode::OK);
}

// ── 合言葉・ターゲット ──

#[tokio::test]
async fn without_site_pass_is_401_even_when_gate_disabled() {
    for gate in [true, false] {
        let (mut state, _) = test_state_with(|c| c.site_gate_enabled = gate).await;
        state.game_servers = Arc::new(GameServerService::new(
            Arc::new(Fake::default()),
            &state.config,
        ));
        for (m, uri) in [
            ("GET", "/api/v1/servers"),
            ("POST", "/api/v1/servers/minecraft/start"),
            ("POST", "/api/v1/servers/minecraft/stop"),
        ] {
            let res = build_app(state.clone())
                .oneshot(json_request(m, uri, &[], None))
                .await
                .unwrap();
            assert_eq!(
                res.status(),
                StatusCode::UNAUTHORIZED,
                "{m} {uri} gate={gate}"
            );
        }
    }
}

#[tokio::test]
async fn site_pass_alone_without_login_is_200() {
    let (state, _, _, pass) = setup().await;
    let (st, _) = call(&state, "GET", "/api/v1/servers", &pass).await;
    assert_eq!(st, StatusCode::OK);
}

#[tokio::test]
async fn unknown_target_is_404() {
    let (state, _, fake, pass) = setup().await;
    for action in ["start", "stop"] {
        let uri = format!("/api/v1/servers/palworld/{action}");
        assert_eq!(
            call(&state, "POST", &uri, &pass).await.0,
            StatusCode::NOT_FOUND
        );
    }
    assert!(fake.started.lock().unwrap().is_empty());
    assert!(fake.stopped.lock().unwrap().is_empty());
}

// ── DNS の書き換え ──

#[derive(Default)]
struct FakeDns {
    calls: Mutex<Vec<(String, String, String)>>,
    fail: Mutex<bool>,
}

#[async_trait]
impl DnsUpdater for FakeDns {
    async fn upsert_a(&self, zone_id: &str, name: &str, ip: &str) -> anyhow::Result<()> {
        self.calls
            .lock()
            .unwrap()
            .push((zone_id.to_owned(), name.to_owned(), ip.to_owned()));
        if *self.fail.lock().unwrap() {
            anyhow::bail!("AccessDenied: 秘密の Route53 エラー文");
        }
        Ok(())
    }
}

/// DNS 機能オンの状態。`on` が false なら設定を空のまま（機能オフ）。
async fn setup_dns(on: bool) -> (AppState, Arc<FixedClock>, Arc<Fake>, Arc<FakeDns>, String) {
    let (mut state, clock) = test_state_with(|c| {
        if on {
            c.minecraft_dns_name = "mc.example.com".to_owned();
            c.route53_hosted_zone_id = "Z123".to_owned();
        }
    })
    .await;
    let fake = Arc::new(Fake::default());
    let dns = Arc::new(FakeDns::default());
    state.game_servers =
        Arc::new(GameServerService::new(fake.clone(), &state.config).with_dns(dns.clone()));
    let pass = site_pass_cookie(&state).await;
    (state, clock, fake, dns, pass)
}

async fn host_of(state: &AppState, pass: &str) -> Value {
    let (st, v) = call(state, "GET", "/api/v1/servers", pass).await;
    assert_eq!(st, StatusCode::OK);
    v["servers"]["minecraft"]["host"].clone()
}

fn inst_ip(state: &str, ip: &str) -> InstanceInfo {
    InstanceInfo {
        public_ip: Some(ip.to_owned()),
        ..spot(state, Some("Online"))
    }
}

#[tokio::test]
async fn dns_is_upserted_once_and_host_is_name() {
    let (state, clock, fake, dns, pass) = setup_dns(true).await;
    fake.put(spot("running", Some("Online")));
    assert_eq!(host_of(&state, &pass).await, json!("mc.example.com"));
    assert_eq!(
        dns.calls.lock().unwrap().as_slice(),
        [(
            "Z123".to_owned(),
            "mc.example.com".to_owned(),
            "203.0.113.5".to_owned()
        )]
    );
    // キャッシュが切れたあとでも、同じ IP なら増えない
    clock.advance(10);
    assert_eq!(host_of(&state, &pass).await, json!("mc.example.com"));
    assert_eq!(dns.calls.lock().unwrap().len(), 1);
    assert_eq!(fake.describe_calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn dns_is_upserted_again_when_ip_changes() {
    let (state, clock, fake, dns, pass) = setup_dns(true).await;
    fake.put(inst_ip("running", "203.0.113.5"));
    host_of(&state, &pass).await;
    clock.advance(10);
    fake.put(inst_ip("running", "198.51.100.7"));
    assert_eq!(host_of(&state, &pass).await, json!("mc.example.com"));
    let calls = dns.calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[1].2, "198.51.100.7");
}

#[tokio::test]
async fn dns_failure_keeps_status_ok_with_empty_host_and_retries() {
    let (state, clock, fake, dns, pass) = setup_dns(true).await;
    fake.put(spot("running", Some("Online")));
    *dns.fail.lock().unwrap() = true;
    let (st, v) = call(&state, "GET", "/api/v1/servers", &pass).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["servers"]["minecraft"]["host"], json!(""));
    assert_eq!(v["servers"]["minecraft"]["ip"], json!("203.0.113.5"));
    assert_eq!(v["message"], json!(""));
    assert!(!v.to_string().contains("AccessDenied"));
    // 次の status でやり直す
    clock.advance(10);
    *dns.fail.lock().unwrap() = false;
    assert_eq!(host_of(&state, &pass).await, json!("mc.example.com"));
    assert_eq!(dns.calls.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn dns_off_has_empty_host_and_no_calls() {
    let (state, _, fake, dns, pass) = setup_dns(false).await;
    fake.put(spot("running", Some("Online")));
    assert_eq!(host_of(&state, &pass).await, json!(""));
    assert!(dns.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn dns_is_not_called_unless_running() {
    for s in ["pending", "stopping", "shutting-down"] {
        let (state, _, fake, dns, pass) = setup_dns(true).await;
        fake.put(spot(s, None));
        assert_eq!(host_of(&state, &pass).await, json!(""), "{s}");
        assert!(dns.calls.lock().unwrap().is_empty(), "{s}");
    }
}

// ── バージョン（status） ──

const UPDATE: &str = "/api/v1/servers/minecraft/update";
const SWITCH: &str = "/api/v1/servers/minecraft/world";
const CREATE: &str = "/api/v1/servers/minecraft/world/create";
const DELETE: &str = "/api/v1/servers/minecraft/world/delete";

async fn minecraft(state: &AppState, pass: &str) -> Value {
    let (st, v) = call(state, "GET", "/api/v1/servers", pass).await;
    assert_eq!(st, StatusCode::OK);
    v["servers"]["minecraft"].clone()
}

#[tokio::test]
async fn status_shows_versions_and_tag_values_even_when_stopped() {
    let (state, _, fake, _, pass) = setup_v(Some("1.21.5")).await;
    fake.put(stopped_with(|i| {
        i.mc_version = Some("1.21.4".into());
        i.mc_update_error = Some("java-too-old".into());
        i.mc_world = Some("world".into());
        i.mc_worlds = Some("world/hard-1".into());
        i.mc_world_info = Some("world:normal:0:survival/hard-1:hard:1:survival".into());
        i.mc_disk_free = Some("7".into());
    }));
    let m = minecraft(&state, &pass).await;
    assert_eq!(m["gameStatus"], json!(""));
    assert_eq!(m["version"], json!("1.21.4"));
    assert_eq!(m["latestVersion"], json!("1.21.5"));
    assert_eq!(m["updateAvailable"], json!(true));
    assert_eq!(m["updateError"], json!("java-too-old"));
    assert_eq!(m["world"], json!("world"));
    assert_eq!(
        m["worlds"],
        json!([
            {"name": "world", "difficulty": "normal", "hardcore": false, "gamemode": "survival"},
            {"name": "hard-1", "difficulty": "hard", "hardcore": true, "gamemode": "survival"},
        ])
    );
    assert_eq!(m["diskFreeGb"], json!(7));
    assert_eq!(m["adminEnabled"], json!(true));
}

#[tokio::test]
async fn status_world_info_missing_or_names_only_gives_blank_settings() {
    let (state, _, fake, _, pass) = setup_v(Some("1.21.4")).await;
    fake.put(stopped_with(|i| {
        i.mc_version = Some("1.21.4".into());
        i.mc_worlds = Some("a/b".into());
        i.mc_world_info = Some("a".into()); // 256 文字を超えて名前だけになった形
        i.mc_disk_free = Some("たくさん".into());
    }));
    let m = minecraft(&state, &pass).await;
    assert_eq!(m["updateAvailable"], json!(false));
    assert_eq!(
        m["worlds"],
        json!([
            {"name": "a", "difficulty": "", "hardcore": false, "gamemode": ""},
            {"name": "b", "difficulty": "", "hardcore": false, "gamemode": ""},
        ])
    );
    assert_eq!(m["diskFreeGb"], Value::Null);
}

#[tokio::test]
async fn update_available_needs_both_versions() {
    // 入っている版が無い
    let (state, _, _, _, pass) = setup_v(Some("1.21.4")).await;
    assert_eq!(
        minecraft(&state, &pass).await["updateAvailable"],
        json!(false)
    );
    // 最新版が取れない
    let (state, _, fake, _, pass) = setup_v(None).await;
    fake.put(stopped_with(|i| i.mc_version = Some("1.21.4".into())));
    let m = minecraft(&state, &pass).await;
    assert_eq!(m["updateAvailable"], json!(false));
    assert_eq!(m["version"], json!("1.21.4"));
}

#[tokio::test]
async fn latest_version_failure_keeps_status_200_with_empty_and_hides_error() {
    let (state, clock, _, versions, pass) = setup_v(None).await;
    let (st, v) = call(&state, "GET", "/api/v1/servers", &pass).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["message"], json!(""));
    assert_eq!(v["servers"]["minecraft"]["latestVersion"], json!(""));
    assert!(!v.to_string().contains("Mojang"));
    // 直ったら、取り直しの間隔（60 秒）のあとで反映される
    versions.set(Some("1.21.4"));
    clock.advance(10);
    assert_eq!(minecraft(&state, &pass).await["latestVersion"], json!(""));
    clock.advance(60);
    assert_eq!(
        minecraft(&state, &pass).await["latestVersion"],
        json!("1.21.4")
    );
}

#[tokio::test]
async fn latest_version_is_cached_for_one_hour() {
    let (state, clock, _, versions, pass) = setup_v(Some("1.21.4")).await;
    minecraft(&state, &pass).await;
    assert_eq!(versions.calls(), 1);
    // status 自体のキャッシュ（3 秒）が切れても、最新版は取り直さない
    clock.advance(10);
    minecraft(&state, &pass).await;
    clock.advance(3_589);
    versions.set(Some("1.21.5"));
    assert_eq!(
        minecraft(&state, &pass).await["latestVersion"],
        json!("1.21.4")
    );
    assert_eq!(versions.calls(), 1);
    // 1 時間たった。status 自体のキャッシュ（3 秒）も切れるよう少し余分に進める
    clock.advance(4);
    assert_eq!(
        minecraft(&state, &pass).await["latestVersion"],
        json!("1.21.5")
    );
    assert_eq!(versions.calls(), 2);
}

#[tokio::test]
async fn without_version_source_latest_is_empty() {
    let (mut state, _) = test_state().await;
    state.game_servers = Arc::new(GameServerService::new(
        Arc::new(Fake::default()),
        &state.config,
    ));
    let pass = site_pass_cookie(&state).await;
    assert_eq!(minecraft(&state, &pass).await["latestVersion"], json!(""));
}

#[tokio::test]
async fn admin_enabled_follows_config() {
    let (state, _, _, _, pass) =
        setup_with(None, |c| c.minecraft_admin_password_hash = String::new()).await;
    assert_eq!(minecraft(&state, &pass).await["adminEnabled"], json!(false));
}

// ── 更新 ──

fn admin(extra: Value) -> Value {
    let mut v = extra;
    v["adminPassword"] = json!(TEST_ADMIN_PASSWORD);
    v
}

#[tokio::test]
async fn update_writes_target_then_booting_then_starts() {
    let (state, _, fake, _, pass) = setup_v(Some("1.21.5")).await;
    fake.put(stopped_with(|i| i.mc_version = Some("1.21.4".into())));
    let (st, v) = post(&state, UPDATE, &pass, admin(json!({}))).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(
        v,
        json!({"success": true, "message": "🚀 1.21.5 に更新して起動します（数分長くかかります）"})
    );
    assert_eq!(
        fake.tag_calls(),
        [
            ("McTargetVersion".to_owned(), "1.21.5".to_owned()),
            ("GameStatus".to_owned(), "Booting".to_owned())
        ]
    );
    assert_eq!(fake.started.lock().unwrap().as_slice(), [SPOT]);
}

#[tokio::test]
async fn update_when_not_stopped_is_409() {
    for s in ["pending", "running", "stopping"] {
        let (state, _, fake, _, pass) = setup_v(Some("1.21.5")).await;
        fake.put(spot(s, Some("Online")));
        let (st, v) = post(&state, UPDATE, &pass, admin(json!({}))).await;
        assert_eq!(st, StatusCode::CONFLICT, "{s}");
        assert_eq!(v["message"], json!("停止してから操作してください"));
        assert!(fake.tags.lock().unwrap().is_empty());
        assert!(fake.started.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn update_when_already_latest_is_409() {
    let (state, _, fake, _, pass) = setup_v(Some("1.21.4")).await;
    fake.put(stopped_with(|i| i.mc_version = Some("1.21.4".into())));
    let (st, v) = post(&state, UPDATE, &pass, admin(json!({}))).await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(v["message"], json!("すでに最新です"));
    assert!(fake.tags.lock().unwrap().is_empty());
    // ロックは外れている
    assert_eq!(call(&state, "POST", START, &pass).await.0, StatusCode::OK);
}

#[tokio::test]
async fn update_refetches_latest_instead_of_using_cache() {
    let (state, _, fake, versions, pass) = setup_v(Some("1.21.4")).await;
    fake.put(stopped_with(|i| i.mc_version = Some("1.21.4".into())));
    // status で 1.21.4 がキャッシュされたあとに、新しい版が出た
    minecraft(&state, &pass).await;
    versions.set(Some("1.21.5"));
    let (st, v) = post(&state, UPDATE, &pass, admin(json!({}))).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(
        fake.tag_calls()[0],
        ("McTargetVersion".into(), "1.21.5".into())
    );
}

#[tokio::test]
async fn update_with_latest_fetch_failure_is_502_without_text_and_unlocks() {
    let (state, _, fake, versions, pass) = setup_v(None).await;
    let (st, v) = post(&state, UPDATE, &pass, admin(json!({}))).await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);
    assert!(!v.to_string().contains("Mojang"));
    assert!(fake.tags.lock().unwrap().is_empty());
    versions.set(Some("1.21.4"));
    assert_eq!(
        post(&state, UPDATE, &pass, admin(json!({}))).await.0,
        StatusCode::OK
    );
}

#[tokio::test]
async fn update_without_version_source_is_502() {
    let (mut state, _) = test_state().await;
    state.game_servers = Arc::new(GameServerService::new(
        Arc::new(Fake::default()),
        &state.config,
    ));
    let pass = site_pass_cookie(&state).await;
    assert_eq!(
        post(&state, UPDATE, &pass, admin(json!({}))).await.0,
        StatusCode::BAD_GATEWAY
    );
}

#[tokio::test]
async fn update_shares_start_lock_with_start() {
    let (state, clock, fake, _, pass) = setup_v(Some("1.21.5")).await;
    assert_eq!(call(&state, "POST", START, &pass).await.0, StatusCode::OK);
    clock.advance(10);
    let (st, v) = post(&state, UPDATE, &pass, admin(json!({}))).await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(v["message"], json!("⚠️ ⛏️ Minecraft は起動処理中です。"));
    assert_eq!(fake.started.lock().unwrap().len(), 1);

    // 同時に来ても、起動は 1 回だけ
    let (state, _, fake, _, pass) = setup_v(Some("1.21.5")).await;
    let (a, b) = tokio::join!(
        call(&state, "POST", START, &pass),
        post(&state, UPDATE, &pass, admin(json!({})))
    );
    let mut codes = [a.0, b.0];
    codes.sort();
    assert_eq!(codes, [StatusCode::OK, StatusCode::CONFLICT]);
    assert_eq!(fake.started.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn update_with_no_spot_capacity_is_409_with_note_and_unlocks() {
    let (state, _, fake, _, pass) = setup_v(Some("1.21.5")).await;
    *fake.spot_unavailable.lock().unwrap() = true;
    let (st, v) = post(&state, UPDATE, &pass, admin(json!({}))).await;
    assert_eq!(st, StatusCode::CONFLICT);
    let msg = v["message"].as_str().unwrap();
    assert!(msg.contains("スポットの空き"), "{msg}");
    assert!(msg.contains("次に起動したときに更新されます"), "{msg}");
    // タグは書かれたまま（次の起動で更新される）
    assert_eq!(
        fake.tag_calls()[0],
        ("McTargetVersion".into(), "1.21.5".into())
    );
    // ロックが外れて、すぐ押し直せる
    *fake.spot_unavailable.lock().unwrap() = false;
    assert_eq!(call(&state, "POST", START, &pass).await.0, StatusCode::OK);
}

// ── 管理者パスワード ──

#[tokio::test]
async fn admin_routes_reject_missing_wrong_and_unset_password() {
    let bodies = [
        (UPDATE, json!({})),
        (
            CREATE,
            json!({"world": "w1", "seed": "", "difficulty": "normal",
                   "hardcore": false, "gamemode": "survival"}),
        ),
        (DELETE, json!({"world": "w1"})),
    ];
    for (uri, base) in bodies {
        let (state, _, fake, _, pass) = setup_v(Some("1.21.5")).await;
        fake.put(stopped_with(|i| i.mc_worlds = Some("w1".into())));
        // 無い
        let (st, v) = post(&state, uri, &pass, base.clone()).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{uri}");
        assert_eq!(v["message"], json!("管理者パスワードが違います"));
        // 違う
        let mut wrong = base.clone();
        wrong["adminPassword"] = json!("wrong");
        let (st, v) = post(&state, uri, &pass, wrong).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{uri}");
        assert_eq!(v["message"], json!("管理者パスワードが違います"));
        assert!(fake.tags.lock().unwrap().is_empty(), "{uri}");
        assert!(fake.started.lock().unwrap().is_empty(), "{uri}");

        // 設定が空
        let (state, _, fake, _, pass) = setup_with(Some("1.21.5"), |c| {
            c.minecraft_admin_password_hash = String::new()
        })
        .await;
        fake.put(stopped_with(|i| i.mc_worlds = Some("w1".into())));
        let (st, v) = post(&state, uri, &pass, admin(base)).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{uri}");
        assert_eq!(v["message"], json!("管理者パスワードが設定されていません"));
        assert!(fake.tags.lock().unwrap().is_empty(), "{uri}");
    }
}

#[tokio::test]
async fn admin_failures_are_rate_limited_then_429() {
    let (state, clock, _, _, pass) = setup_v(Some("1.21.5")).await;
    for _ in 0..5 {
        let (st, _) = post(&state, UPDATE, &pass, json!({"adminPassword": "wrong"})).await;
        assert_eq!(st, StatusCode::FORBIDDEN);
    }
    // 止められたあとは、正しいパスワードでも 429（3 つのルートで共通）
    for uri in [UPDATE, CREATE, DELETE] {
        let (st, _) = post(&state, uri, &pass, admin(json!({}))).await;
        assert_eq!(st, StatusCode::TOO_MANY_REQUESTS, "{uri}");
    }
    // 合言葉のリミッターとは別に数える
    assert!(
        !state
            .site_login_limiter
            .is_blocked("unknown", state.clock.now())
    );
    // 10 分たてば戻る
    clock.advance(600);
    let (st, _) = post(&state, UPDATE, &pass, admin(json!({}))).await;
    assert_ne!(st, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn malformed_body_is_400_and_unknown_target_is_404() {
    let (state, _, _, _, pass) = setup_v(Some("1.21.5")).await;
    let res = build_app(state.clone())
        .oneshot(json_request("POST", UPDATE, &[&pass], None))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert_eq!(body_json(res).await["success"], json!(false));
    for suffix in ["update", "world", "world/create", "world/delete"] {
        let uri = format!("/api/v1/servers/palworld/{suffix}");
        assert_eq!(
            post(&state, &uri, &pass, admin(json!({"world": "w1"})))
                .await
                .0,
            StatusCode::NOT_FOUND,
            "{suffix}"
        );
    }
}

#[tokio::test]
async fn new_routes_need_site_pass() {
    let (state, _, _, _, _) = setup_v(Some("1.21.5")).await;
    for uri in [UPDATE, SWITCH, CREATE, DELETE] {
        let res = build_app(state.clone())
            .oneshot(json_request("POST", uri, &[], Some(admin(json!({})))))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED, "{uri}");
    }
}

// ── 切り替え ──

fn with_worlds() -> InstanceInfo {
    stopped_with(|i| {
        i.mc_worlds = Some("world/hard-1".into());
        i.mc_world = Some("world".into());
    })
}

#[tokio::test]
async fn switch_works_with_site_pass_only_and_orders_tags() {
    let (state, _, fake, _, pass) = setup_v(Some("1.21.4")).await;
    fake.put(with_worlds());
    let (st, v) = post(&state, SWITCH, &pass, json!({"world": "hard-1"})).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["success"], json!(true));
    assert_eq!(
        fake.tag_calls(),
        [
            ("McTargetWorld".to_owned(), "hard-1".to_owned()),
            ("GameStatus".to_owned(), "Booting".to_owned())
        ]
    );
    assert_eq!(fake.started.lock().unwrap().as_slice(), [SPOT]);
}

#[tokio::test]
async fn switch_to_unknown_world_is_409_and_bad_name_is_400() {
    let (state, _, fake, _, pass) = setup_v(Some("1.21.4")).await;
    fake.put(with_worlds());
    let (st, _) = post(&state, SWITCH, &pass, json!({"world": "nothing"})).await;
    assert_eq!(st, StatusCode::CONFLICT);
    for bad in ["", "Bad", "a/b", "../x", &"a".repeat(33)] {
        let (st, _) = post(&state, SWITCH, &pass, json!({"world": bad})).await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{bad}");
    }
    assert!(fake.tags.lock().unwrap().is_empty());
    assert!(fake.started.lock().unwrap().is_empty());
}

#[tokio::test]
async fn switch_only_when_stopped_and_shares_lock() {
    let (state, _, fake, _, pass) = setup_v(Some("1.21.4")).await;
    fake.put(InstanceInfo {
        mc_worlds: Some("world".into()),
        ..spot("running", Some("Online"))
    });
    let (st, v) = post(&state, SWITCH, &pass, json!({"world": "world"})).await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(v["message"], json!("停止してから操作してください"));
    assert!(fake.tags.lock().unwrap().is_empty());

    let (state, _, fake, _, pass) = setup_v(Some("1.21.4")).await;
    fake.put(with_worlds());
    assert_eq!(call(&state, "POST", START, &pass).await.0, StatusCode::OK);
    let (st, _) = post(&state, SWITCH, &pass, json!({"world": "world"})).await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(fake.started.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn switch_with_no_spot_capacity_is_409_and_unlocks() {
    let (state, _, fake, _, pass) = setup_v(Some("1.21.4")).await;
    fake.put(with_worlds());
    *fake.spot_unavailable.lock().unwrap() = true;
    let (st, v) = post(&state, SWITCH, &pass, json!({"world": "world"})).await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert!(v["message"].as_str().unwrap().contains("スポットの空き"));
    *fake.spot_unavailable.lock().unwrap() = false;
    assert_eq!(
        post(&state, SWITCH, &pass, json!({"world": "world"}))
            .await
            .0,
        StatusCode::OK
    );
}

// ── 作成 ──

fn create_body(over: Value) -> Value {
    let mut v = admin(json!({
        "world": "new-1", "seed": "abc-123", "difficulty": "hard",
        "hardcore": false, "gamemode": "survival"
    }));
    for (k, val) in over.as_object().unwrap() {
        v[k] = val.clone();
    }
    v
}

#[tokio::test]
async fn create_writes_new_world_tags_in_order() {
    let (state, _, fake, _, pass) = setup_v(Some("1.21.4")).await;
    fake.put(with_worlds());
    let (st, v) = post(&state, CREATE, &pass, create_body(json!({}))).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(
        fake.tag_calls(),
        [
            (
                "McNewWorld".to_owned(),
                "seed=abc-123/difficulty=hard/hardcore=0/gamemode=survival".to_owned()
            ),
            ("McTargetWorld".to_owned(), "new-1".to_owned()),
            ("GameStatus".to_owned(), "Booting".to_owned()),
        ]
    );
    assert_eq!(fake.started.lock().unwrap().as_slice(), [SPOT]);
}

#[tokio::test]
async fn create_hardcore_survival_hard_and_empty_seed_are_accepted() {
    let (state, _, fake, _, pass) = setup_v(Some("1.21.4")).await;
    let body = create_body(json!({"seed": "", "hardcore": true}));
    let (st, v) = post(&state, CREATE, &pass, body).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(
        fake.tag_calls()[0].1,
        "seed=/difficulty=hard/hardcore=1/gamemode=survival"
    );
}

#[tokio::test]
async fn create_validates_inputs_with_400() {
    let long = "a".repeat(33);
    let cases = [
        json!({"world": ""}),
        json!({"world": "Upper"}),
        json!({"world": "has space"}),
        json!({"world": long}),
        json!({"seed": "a b"}),
        json!({"seed": "x/y"}),
        json!({"seed": "あ"}),
        json!({"seed": long}),
        json!({"difficulty": "extreme"}),
        json!({"difficulty": ""}),
        json!({"gamemode": "adventure"}),
        json!({"gamemode": ""}),
        // ハードコアは survival・hard だけ
        json!({"hardcore": true, "gamemode": "creative"}),
        json!({"hardcore": true, "difficulty": "easy"}),
    ];
    for over in cases {
        let (state, _, fake, _, pass) = setup_v(Some("1.21.4")).await;
        let (st, v) = post(&state, CREATE, &pass, create_body(over.clone())).await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{over} {v}");
        assert!(fake.tags.lock().unwrap().is_empty(), "{over}");
        assert!(fake.started.lock().unwrap().is_empty(), "{over}");
    }
}

#[tokio::test]
async fn create_with_existing_name_or_running_is_409() {
    let (state, _, fake, _, pass) = setup_v(Some("1.21.4")).await;
    fake.put(with_worlds());
    let (st, _) = post(
        &state,
        CREATE,
        &pass,
        create_body(json!({"world": "hard-1"})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert!(fake.tags.lock().unwrap().is_empty());

    fake.put(InstanceInfo {
        mc_worlds: Some("world".into()),
        ..spot("running", Some("Online"))
    });
    let (st, v) = post(&state, CREATE, &pass, create_body(json!({}))).await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(v["message"], json!("停止してから操作してください"));
    assert!(fake.tags.lock().unwrap().is_empty());
}

// ── 削除 ──

#[tokio::test]
async fn delete_writes_tag_without_starting() {
    let (state, _, fake, _, pass) = setup_v(Some("1.21.4")).await;
    fake.put(with_worlds());
    let (st, v) = post(&state, DELETE, &pass, admin(json!({"world": "hard-1"}))).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(
        fake.tag_calls(),
        [("McDeleteWorld".to_owned(), "hard-1".to_owned())]
    );
    assert!(fake.started.lock().unwrap().is_empty());
}

#[tokio::test]
async fn delete_also_works_while_running() {
    let (state, _, fake, _, pass) = setup_v(Some("1.21.4")).await;
    fake.put(InstanceInfo {
        mc_worlds: Some("world/hard-1".into()),
        mc_world: Some("world".into()),
        ..spot("running", Some("Online"))
    });
    let (st, _) = post(&state, DELETE, &pass, admin(json!({"world": "hard-1"}))).await;
    assert_eq!(st, StatusCode::OK);
    assert!(fake.started.lock().unwrap().is_empty());
}

#[tokio::test]
async fn delete_refuses_in_use_unknown_and_pending_worlds() {
    let (state, _, fake, _, pass) = setup_v(Some("1.21.4")).await;
    // 今のワールド
    fake.put(with_worlds());
    let (st, _) = post(&state, DELETE, &pass, admin(json!({"world": "world"}))).await;
    assert_eq!(st, StatusCode::CONFLICT);
    // 次に使うワールド
    fake.put(stopped_with(|i| {
        i.mc_worlds = Some("world/hard-1".into());
        i.mc_world = Some("world".into());
        i.mc_target_world = Some("hard-1".into());
    }));
    let (st, _) = post(&state, DELETE, &pass, admin(json!({"world": "hard-1"}))).await;
    assert_eq!(st, StatusCode::CONFLICT);
    // 無い名前
    let (st, _) = post(&state, DELETE, &pass, admin(json!({"world": "nothing"}))).await;
    assert_eq!(st, StatusCode::CONFLICT);
    // 前の削除の予約が残っている
    fake.put(stopped_with(|i| {
        i.mc_worlds = Some("world/a/b".into());
        i.mc_world = Some("world".into());
        i.mc_delete_world = Some("a".into());
    }));
    let (st, _) = post(&state, DELETE, &pass, admin(json!({"world": "b"}))).await;
    assert_eq!(st, StatusCode::CONFLICT);
    // 不正な名前は 400
    let (st, _) = post(&state, DELETE, &pass, admin(json!({"world": "A/../b"}))).await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert!(fake.tags.lock().unwrap().is_empty());
}
