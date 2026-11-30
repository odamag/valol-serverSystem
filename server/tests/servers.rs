//! ゲームサーバー API の結合テスト（設計書 12 §3.4）。EC2 は偽物に差し替える。
//!
//! Minecraft は「永続スポットの停止/起動」。スポットに空きが無いときは、データの EBS を
//! 待機用のオンデマンドへ付け替えて起動する（設定したときだけ）。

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
use serversystem::config::Config;
use serversystem::services::game_servers::{
    DnsUpdater, GameServerBackend, GameServerService, InstanceInfo, StartError,
};

const SPOT: &str = "i-spot";
const OD: &str = "i-od";
const VOL: &str = "vol-data";

struct Fake {
    /// describe が返すインスタンス（聞かれた ID のものだけ返す）
    instances: Mutex<Vec<InstanceInfo>>,
    describe_calls: AtomicUsize,
    described_ids: Mutex<Vec<Vec<String>>>,
    tags: Mutex<Vec<(String, String)>>,
    /// 起動に成功したインスタンス
    started: Mutex<Vec<String>>,
    stopped: Mutex<Vec<String>>,
    /// スポットの起動を「空きが無い」で失敗させる
    spot_unavailable: Mutex<bool>,
    /// 起動を、それ以外のエラーで失敗させる
    start_fails: Mutex<bool>,
    fail_describe: Mutex<bool>,
    /// データの EBS が付いている先
    volume_at: Mutex<Option<String>>,
    moves: Mutex<Vec<(Option<String>, String)>>,
}

impl Default for Fake {
    fn default() -> Self {
        Fake {
            instances: Mutex::new(vec![inst(SPOT, "stopped", None)]),
            describe_calls: AtomicUsize::new(0),
            described_ids: Mutex::new(Vec::new()),
            tags: Mutex::new(Vec::new()),
            started: Mutex::new(Vec::new()),
            stopped: Mutex::new(Vec::new()),
            spot_unavailable: Mutex::new(false),
            start_fails: Mutex::new(false),
            fail_describe: Mutex::new(false),
            volume_at: Mutex::new(Some(SPOT.to_owned())),
            moves: Mutex::new(Vec::new()),
        }
    }
}

impl Fake {
    /// 同じ ID のものを差し替える（無ければ足す）
    fn put(&self, i: InstanceInfo) {
        let mut list = self.instances.lock().unwrap();
        list.retain(|x| x.instance_id != i.instance_id);
        list.push(i);
    }
}

#[async_trait]
impl GameServerBackend for Fake {
    async fn describe(&self, ids: &[String]) -> anyhow::Result<Vec<InstanceInfo>> {
        self.describe_calls.fetch_add(1, Ordering::SeqCst);
        self.described_ids.lock().unwrap().push(ids.to_vec());
        if *self.fail_describe.lock().unwrap() {
            anyhow::bail!("AccessDenied: 秘密の AWS エラー文");
        }
        Ok(self
            .instances
            .lock()
            .unwrap()
            .iter()
            .filter(|i| ids.contains(&i.instance_id))
            .cloned()
            .collect())
    }
    async fn set_game_status(&self, id: &str, value: &str) -> anyhow::Result<()> {
        self.tags
            .lock()
            .unwrap()
            .push((id.to_owned(), value.to_owned()));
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
        if id == SPOT && *self.spot_unavailable.lock().unwrap() {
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
    async fn volume_attached_to(&self, volume_id: &str) -> anyhow::Result<Option<String>> {
        assert_eq!(volume_id, VOL);
        Ok(self.volume_at.lock().unwrap().clone())
    }
    async fn move_volume(
        &self,
        volume_id: &str,
        from: Option<&str>,
        to: &str,
    ) -> anyhow::Result<()> {
        assert_eq!(volume_id, VOL);
        assert_eq!(self.volume_at.lock().unwrap().as_deref(), from);
        self.moves
            .lock()
            .unwrap()
            .push((from.map(str::to_owned), to.to_owned()));
        *self.volume_at.lock().unwrap() = Some(to.to_owned());
        Ok(())
    }
}

fn inst(id: &str, state: &str, game_status: Option<&str>) -> InstanceInfo {
    InstanceInfo {
        instance_id: id.to_owned(),
        state: state.to_owned(),
        public_ip: (state != "stopped").then(|| "203.0.113.5".to_owned()),
        game_status: game_status.map(str::to_owned),
    }
}

/// スポットのインスタンスを `state` にする
fn spot(state: &str, game_status: Option<&str>) -> InstanceInfo {
    inst(SPOT, state, game_status)
}

async fn setup_with(f: impl FnOnce(&mut Config)) -> (AppState, Arc<FixedClock>, Arc<Fake>, String) {
    let (mut state, clock) = test_state_with(f).await;
    let fake = Arc::new(Fake::default());
    state.game_servers = Arc::new(GameServerService::new(fake.clone(), &state.config));
    let pass = site_pass_cookie(&state).await;
    (state, clock, fake, pass)
}

async fn setup() -> (AppState, Arc<FixedClock>, Arc<Fake>, String) {
    let (mut state, clock) = test_state().await;
    let fake = Arc::new(Fake::default());
    state.game_servers = Arc::new(GameServerService::new(fake.clone(), &state.config));
    let pass = site_pass_cookie(&state).await;
    (state, clock, fake, pass)
}

/// オンデマンドへの切り替えを設定した状態（待機用のオンデマンドは止まっている）
async fn setup_fallback() -> (AppState, Arc<FixedClock>, Arc<Fake>, String) {
    let r = setup_with(|c| {
        c.ec2_instance_minecraft_ondemand = OD.to_owned();
        c.ebs_volume_minecraft_data = VOL.to_owned();
    })
    .await;
    r.2.put(inst(OD, "stopped", None));
    r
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

fn strings(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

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
            "instanceId": SPOT, "gameStatus": ""
        })
    );
}

#[tokio::test]
async fn display_stopped_when_instance_is_missing() {
    let (state, _, fake, pass) = setup().await;
    fake.instances.lock().unwrap().clear();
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
                "instanceId": SPOT, "gameStatus": "Online"
            }},
            "message": ""
        })
    );
    assert_eq!(
        fake.described_ids.lock().unwrap().as_slice(),
        [strings(&[SPOT])]
    );
}

#[tokio::test]
async fn status_shows_on_demand_when_it_is_the_one_running() {
    let (state, _, fake, pass) = setup_fallback().await;
    fake.put(inst(OD, "running", Some("Online")));
    let (_, v) = call(&state, "GET", "/api/v1/servers", &pass).await;
    assert_eq!(v["servers"]["minecraft"]["instanceId"], json!(OD));
    assert_eq!(v["servers"]["minecraft"]["displayState"], json!("ready"));
    assert_eq!(
        fake.described_ids.lock().unwrap().as_slice(),
        [strings(&[SPOT, OD])]
    );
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
        [(SPOT.to_owned(), "Booting".to_owned())]
    );
    assert_eq!(fake.started.lock().unwrap().as_slice(), [SPOT]);
    // 切り替えを設定していなければ EBS には触らない
    assert!(fake.moves.lock().unwrap().is_empty());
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
async fn start_when_on_demand_is_running_is_conflict() {
    let (state, _, fake, pass) = setup_fallback().await;
    fake.put(inst(OD, "running", None));
    let (st, _) = call(&state, "POST", START, &pass).await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert!(fake.started.lock().unwrap().is_empty());
    assert!(fake.moves.lock().unwrap().is_empty());
}

#[tokio::test]
async fn start_never_creates_an_instance_when_spot_is_missing() {
    let (state, _, fake, pass) = setup().await;
    fake.instances.lock().unwrap().clear();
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
async fn spot_unavailable_without_fallback_is_409_and_unlocks() {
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
async fn spot_unavailable_falls_back_to_on_demand_with_the_data_volume() {
    let (state, _, fake, pass) = setup_fallback().await;
    *fake.spot_unavailable.lock().unwrap() = true;
    let (st, v) = call(&state, "POST", START, &pass).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        v["message"],
        json!("🚀 スポットに空きが無いため、オンデマンドで起動しました（料金は割高です）")
    );
    assert_eq!(
        fake.moves.lock().unwrap().as_slice(),
        [(Some(SPOT.to_owned()), OD.to_owned())]
    );
    assert_eq!(fake.started.lock().unwrap().as_slice(), [OD]);
    assert_eq!(
        fake.tags.lock().unwrap().as_slice(),
        [
            (SPOT.to_owned(), "Booting".to_owned()),
            (OD.to_owned(), "Booting".to_owned())
        ]
    );
}

#[tokio::test]
async fn next_start_moves_the_data_volume_back_to_spot() {
    let (state, _, fake, pass) = setup_fallback().await;
    *fake.volume_at.lock().unwrap() = Some(OD.to_owned());
    let (st, _) = call(&state, "POST", START, &pass).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        fake.moves.lock().unwrap().as_slice(),
        [(Some(OD.to_owned()), SPOT.to_owned())]
    );
    assert_eq!(fake.started.lock().unwrap().as_slice(), [SPOT]);
}

#[tokio::test]
async fn detached_data_volume_is_attached_to_spot() {
    let (state, _, fake, pass) = setup_fallback().await;
    *fake.volume_at.lock().unwrap() = None;
    assert_eq!(call(&state, "POST", START, &pass).await.0, StatusCode::OK);
    assert_eq!(
        fake.moves.lock().unwrap().as_slice(),
        [(None, SPOT.to_owned())]
    );
}

#[tokio::test]
async fn data_volume_on_spot_is_not_moved() {
    let (state, _, fake, pass) = setup_fallback().await;
    assert_eq!(call(&state, "POST", START, &pass).await.0, StatusCode::OK);
    assert!(fake.moves.lock().unwrap().is_empty());
    assert_eq!(fake.started.lock().unwrap().as_slice(), [SPOT]);
}

#[tokio::test]
async fn other_start_errors_do_not_fall_back() {
    let (state, _, fake, pass) = setup_fallback().await;
    *fake.start_fails.lock().unwrap() = true;
    let (st, v) = call(&state, "POST", START, &pass).await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);
    assert!(!v.to_string().contains("UnauthorizedOperation"));
    assert!(fake.moves.lock().unwrap().is_empty());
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
async fn stop_stops_on_demand_when_it_is_running() {
    let (state, _, fake, pass) = setup_fallback().await;
    fake.put(inst(OD, "running", Some("Online")));
    assert_eq!(call(&state, "POST", STOP, &pass).await.0, StatusCode::OK);
    assert_eq!(fake.stopped.lock().unwrap().as_slice(), [OD]);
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
