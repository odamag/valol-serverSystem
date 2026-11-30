//! ゲームサーバー（EC2）の状態・起動・停止。設計書 10 D2・§6.6。
//!
//! Minecraft は「永続スポット＋EBS に置いたまま停止/起動」で動かす
//! （手順は `deploy/minecraft/README.md`）。
//! - 起動: 既存のインスタンスを `StartInstances` で起動する。新しくは作らない。
//! - 停止: `StopInstances`（終了はしない。EBS は残る）。
//! - スポットに空きが無いとき（`InsufficientInstanceCapacity` など）は起動せず、
//!   「しばらくしてからもう一度」と返す（オンデマンドには切り替えない。待機用の維持費をかけないため）。
//!
//! EC2 は aws-sdk をモックしにくいので `GameServerBackend` の後ろに隠し、
//! テストでは偽物を差し込む。本物は `Ec2Backend`（`AppState::for_production` で差し込む）。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use aws_sdk_ec2::error::{DisplayErrorContext, ProvideErrorMetadata};
use aws_sdk_ec2::types::Tag;
use aws_sdk_route53::types::{
    Change, ChangeAction, ChangeBatch, ResourceRecord, ResourceRecordSet, RrType,
};
use serde_json::{Value, json};

use crate::config::Config;
use crate::error::{AppError, AppResult};

/// 起動中ロックの長さ（秒）。今の PHP と同じ。
pub const START_LOCK_SECS: i64 = 120;
/// 状態の取得結果をキャッシュする長さ（秒）。複数の人が 5 秒ごとに見ても AWS への問い合わせを増やさないため。
pub const STATUS_CACHE_SECS: i64 = 3;

/// 状態取得に失敗したときに画面に出す文言（AWS のエラー文は出さない。§6.3）
const STATUS_ERROR_MESSAGE: &str = "状態取得エラー";

/// 起動の直前に付け直す `GameStatus` タグの値。止めたあとも前回の `Online` が残っているため。
pub const GAME_STATUS_BOOTING: &str = "Booting";

/// これらのエラーコードで起動に失敗したら「いまスポットで動かせない」とみなし、利用者に待ってもらう。
/// - `InsufficientInstanceCapacity` / `InsufficientCapacity`: その AZ にいま空きが無い
/// - `IncorrectSpotRequestState`: 中断で止められたあとなど、スポットのリクエストが自分では起動できない状態
/// - `SpotMaxPriceTooLow`: 上限価格を設定していて、相場がそれを超えた
pub const SPOT_UNAVAILABLE_CODES: &[&str] = &[
    "InsufficientInstanceCapacity",
    "InsufficientCapacity",
    "IncorrectSpotRequestState",
    "SpotMaxPriceTooLow",
];

/// 扱うゲームサーバーの定数（秘密ではない値。あとでゲームを足すときは 1 行足す）。
struct ServerDef {
    /// URL の `{target}` と、応答の `servers` のキー
    key: &'static str,
    name: &'static str,
    port: u16,
}

const SERVERS: &[ServerDef] = &[ServerDef {
    key: "minecraft",
    name: "⛏️ Minecraft",
    port: 25565,
}];

/// `StartInstances` の失敗の分け方
#[derive(Debug)]
pub enum StartError {
    /// スポットの空きが無いなど、スポットでは起動できない（[`SPOT_UNAVAILABLE_CODES`]）
    SpotUnavailable(anyhow::Error),
    /// それ以外（権限・ID の間違い・通信など）
    Other(anyhow::Error),
}

#[async_trait]
pub trait GameServerBackend: Send + Sync {
    /// インスタンス ID で状態を引く。終了済み（terminated）なら `None`。
    async fn describe(&self, instance_id: &str) -> anyhow::Result<Option<InstanceInfo>>;
    /// `GameStatus` タグを書く。
    async fn set_game_status(&self, instance_id: &str, value: &str) -> anyhow::Result<()>;
    /// 停止中のインスタンスを起動する。
    async fn start(&self, instance_id: &str) -> Result<(), StartError>;
    /// 停止する（終了はしない）。
    async fn stop(&self, instance_id: &str) -> anyhow::Result<()>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InstanceInfo {
    pub instance_id: String,
    /// `pending` / `running` / `stopping` / `stopped` / `shutting-down`
    pub state: String,
    pub public_ip: Option<String>,
    pub game_status: Option<String>,
}

impl InstanceInfo {
    fn is_stopped(&self) -> bool {
        self.state == "stopped"
    }
}

/// DNS の A レコードの書き換え口。テストでは偽物を差し込む。本物は `Route53Updater`。
#[async_trait]
pub trait DnsUpdater: Send + Sync {
    /// ゾーン `zone_id` の `name` の A レコードを `ip` 1 つに UPSERT する。
    async fn upsert_a(&self, zone_id: &str, name: &str, ip: &str) -> anyhow::Result<()>;
}

/// DNS の TTL（秒）。IP が変わってから仲間に届くまでを短くするため 60。
const DNS_TTL_SECS: i64 = 60;

/// 本物の Route 53。認証情報は `Ec2Backend` と同じ。
pub struct Route53Updater {
    client: aws_sdk_route53::Client,
}

impl Route53Updater {
    pub async fn new(config: &Config) -> anyhow::Result<Self> {
        // Route 53 はグローバルなサービスだが、署名に使うリージョンは他と同じ設定のままでよい
        let sdk = aws_config::defaults(aws_config::BehaviorVersion::latest())
            .region(aws_config::Region::new(config.aws_region.clone()))
            .load()
            .await;
        Ok(Self {
            client: aws_sdk_route53::Client::new(&sdk),
        })
    }
}

#[async_trait]
impl DnsUpdater for Route53Updater {
    async fn upsert_a(&self, zone_id: &str, name: &str, ip: &str) -> anyhow::Result<()> {
        let record = ResourceRecordSet::builder()
            .name(name)
            .r#type(RrType::A)
            .ttl(DNS_TTL_SECS)
            .resource_records(ResourceRecord::builder().value(ip).build()?)
            .build()?;
        let change = Change::builder()
            .action(ChangeAction::Upsert)
            .resource_record_set(record)
            .build()?;
        self.client
            .change_resource_record_sets()
            .hosted_zone_id(zone_id)
            .change_batch(ChangeBatch::builder().changes(change).build()?)
            .send()
            .await
            .map_err(describe_error)?;
        Ok(())
    }
}

/// 本物の EC2。認証情報は環境変数（`AWS_ACCESS_KEY_ID` など）から aws-config が読む。
pub struct Ec2Backend {
    client: aws_sdk_ec2::Client,
}

impl Ec2Backend {
    pub async fn new(config: &Config) -> anyhow::Result<Self> {
        let sdk = aws_config::defaults(aws_config::BehaviorVersion::latest())
            .region(aws_config::Region::new(config.aws_region.clone()))
            .load()
            .await;
        Ok(Self {
            client: aws_sdk_ec2::Client::new(&sdk),
        })
    }
}

fn describe_error(e: impl std::error::Error) -> anyhow::Error {
    anyhow::anyhow!("{}", DisplayErrorContext(e))
}

#[async_trait]
impl GameServerBackend for Ec2Backend {
    async fn describe(&self, instance_id: &str) -> anyhow::Result<Option<InstanceInfo>> {
        let res = self
            .client
            .describe_instances()
            .instance_ids(instance_id)
            .send()
            .await
            .map_err(describe_error)?;

        for inst in res.reservations().iter().flat_map(|r| r.instances()) {
            let state = inst
                .state()
                .and_then(|s| s.name())
                .map(|n| n.as_str().to_owned())
                .unwrap_or_default();
            if state == "terminated" {
                continue;
            }
            let game_status = inst
                .tags()
                .iter()
                .find(|t| t.key() == Some("GameStatus"))
                .and_then(|t| t.value())
                .map(str::to_owned);
            return Ok(Some(InstanceInfo {
                instance_id: inst.instance_id().unwrap_or_default().to_owned(),
                state,
                public_ip: inst.public_ip_address().map(str::to_owned),
                game_status,
            }));
        }
        Ok(None)
    }

    async fn set_game_status(&self, instance_id: &str, value: &str) -> anyhow::Result<()> {
        self.client
            .create_tags()
            .resources(instance_id)
            .tags(Tag::builder().key("GameStatus").value(value).build())
            .send()
            .await
            .map_err(describe_error)?;
        Ok(())
    }

    async fn start(&self, instance_id: &str) -> Result<(), StartError> {
        match self
            .client
            .start_instances()
            .instance_ids(instance_id)
            .send()
            .await
        {
            Ok(_) => Ok(()),
            Err(e) => {
                let code = e.code().map(str::to_owned);
                let err = describe_error(e);
                match code {
                    Some(c) if SPOT_UNAVAILABLE_CODES.contains(&c.as_str()) => {
                        Err(StartError::SpotUnavailable(err))
                    }
                    _ => Err(StartError::Other(err)),
                }
            }
        }
    }

    async fn stop(&self, instance_id: &str) -> anyhow::Result<()> {
        self.client
            .stop_instances()
            .instance_ids(instance_id)
            .send()
            .await
            .map_err(describe_error)?;
        Ok(())
    }
}

/// 【仮】バックエンドを用意していない状態（テストの既定）。どの呼び出しもエラーにする。
pub struct UnconfiguredBackend;

const UNCONFIGURED: &str = "ゲームサーバーのバックエンドが未設定です";

#[async_trait]
impl GameServerBackend for UnconfiguredBackend {
    async fn describe(&self, _id: &str) -> anyhow::Result<Option<InstanceInfo>> {
        anyhow::bail!(UNCONFIGURED)
    }
    async fn set_game_status(&self, _id: &str, _value: &str) -> anyhow::Result<()> {
        anyhow::bail!(UNCONFIGURED)
    }
    async fn start(&self, _id: &str) -> Result<(), StartError> {
        Err(StartError::Other(anyhow::anyhow!(UNCONFIGURED)))
    }
    async fn stop(&self, _id: &str) -> anyhow::Result<()> {
        anyhow::bail!(UNCONFIGURED)
    }
}

pub struct GameServerService {
    backend: Arc<dyn GameServerBackend>,
    /// Minecraft の永続スポットのインスタンス ID
    minecraft_instance: String,
    /// 起動中ロック：ターゲット → 起動を始めた時刻。再起動で消えてよい（起動時に必ず EC2 で状態を確かめる）。
    start_locks: Mutex<HashMap<&'static str, i64>>,
    /// ターゲットごとの「起動・停止を 1 つずつしか通さない」Mutex（同時に 2 回押しても二重に動かないため）
    op_guards: HashMap<&'static str, tokio::sync::Mutex<()>>,
    /// 状態のキャッシュ：(取得した時刻, 応答)
    cache: Mutex<Option<(i64, Value)>>,
    /// DNS の書き換え口。機能オフなら持たない。
    dns: Option<Arc<dyn DnsUpdater>>,
    dns_name: String,
    dns_zone_id: String,
    /// 最後に DNS へ書いた IP。再起動で消えてよい（次の status で 1 回書き直すだけ）。
    last_dns_ip: Mutex<Option<String>>,
}

fn find_def(target: &str) -> Option<&'static ServerDef> {
    SERVERS.iter().find(|d| d.key == target)
}

impl GameServerService {
    pub fn new(backend: Arc<dyn GameServerBackend>, config: &Config) -> Self {
        Self {
            backend,
            minecraft_instance: config.ec2_instance_minecraft.clone(),
            start_locks: Mutex::new(HashMap::new()),
            op_guards: SERVERS
                .iter()
                .map(|d| (d.key, tokio::sync::Mutex::new(())))
                .collect(),
            cache: Mutex::new(None),
            dns: None,
            dns_name: config.minecraft_dns_name.clone(),
            dns_zone_id: config.route53_hosted_zone_id.clone(),
            last_dns_ip: Mutex::new(None),
        }
    }

    /// DNS の書き換え口を付ける。設定の 2 項目が空なら付けても使わない（機能オフ）。
    pub fn with_dns(mut self, dns: Arc<dyn DnsUpdater>) -> Self {
        self.dns = Some(dns);
        self
    }

    /// 機能オンなら書き換え口を返す。
    fn dns_enabled(&self) -> Option<&Arc<dyn DnsUpdater>> {
        if self.dns_name.is_empty() || self.dns_zone_id.is_empty() {
            return None;
        }
        self.dns.as_ref()
    }

    /// running で IP があり、最後に書いた IP と違えば DNS を書き換える。
    /// 失敗しても status は失敗させない（ログに残し、次の status でやり直す）。
    async fn sync_dns(&self, found: &Option<InstanceInfo>) {
        let Some(dns) = self.dns_enabled() else {
            return;
        };
        let Some(i) = found else { return };
        let Some(ip) = i.public_ip.as_deref().filter(|ip| !ip.is_empty()) else {
            return;
        };
        if i.state != "running" || self.last_dns_ip.lock().expect("dns").as_deref() == Some(ip) {
            return;
        }
        match dns.upsert_a(&self.dns_zone_id, &self.dns_name, ip).await {
            Ok(()) => *self.last_dns_ip.lock().expect("dns") = Some(ip.to_owned()),
            Err(e) => tracing::error!(error = format!("{e:#}"), "DNS の書き換えに失敗"),
        }
    }

    /// 応答に入れる接続先の名前。名前がもう今の IP を指しているときだけ DNS 名、それ以外は空。
    fn host_for(&self, found: &Option<InstanceInfo>) -> String {
        if self.dns_enabled().is_none() {
            return String::new();
        }
        let ip = found.as_ref().and_then(|i| i.public_ip.as_deref());
        match (ip, self.last_dns_ip.lock().expect("dns").as_deref()) {
            (Some(a), Some(b)) if a == b => self.dns_name.clone(),
            _ => String::new(),
        }
    }

    /// インスタンス ID の設定名への対応（ゲームを足すときはここも 1 行足す）
    fn instance_id(&self, def: &ServerDef) -> &str {
        match def.key {
            "minecraft" => &self.minecraft_instance,
            _ => unreachable!("SERVERS にあるキーだけが来る"),
        }
    }

    /// ターゲットが一覧にあるか（ルートで 404 にするため）
    pub fn is_known_target(target: &str) -> bool {
        find_def(target).is_some()
    }

    fn drop_cache(&self) {
        *self.cache.lock().expect("cache") = None;
    }

    fn lock_active(&self, key: &str, now: i64) -> bool {
        let locks = self.start_locks.lock().expect("locks");
        locks
            .get(key)
            .is_some_and(|&t| (0..START_LOCK_SECS).contains(&(now - t)))
    }

    /// status.php と同じ形の JSON（`{"servers": {...}, "message": ""}`）。
    pub async fn status(&self, now: i64) -> AppResult<Value> {
        if let Some((at, v)) = &*self.cache.lock().expect("cache")
            && (0..STATUS_CACHE_SECS).contains(&(now - at))
        {
            return Ok(v.clone());
        }

        let mut servers = serde_json::Map::new();
        let mut failed = false;
        for def in SERVERS {
            let found = match self.backend.describe(self.instance_id(def)).await {
                Ok(f) => f,
                Err(e) => {
                    // AWS のエラー文は画面に出さずログにだけ残す（§6.3）
                    tracing::error!(error = format!("{e:#}"), target = def.key, "状態取得に失敗");
                    failed = true;
                    None
                }
            };
            let lock_active = self.lock_active(def.key, now);
            // 今は minecraft だけなので DNS 名も 1 つ。ゲームを足すときはここも分ける
            self.sync_dns(&found).await;
            let host = self.host_for(&found);
            servers.insert(
                def.key.to_owned(),
                entry_json(def, found, lock_active, host),
            );
        }
        let message = if failed { STATUS_ERROR_MESSAGE } else { "" };
        let value = json!({ "servers": servers, "message": message });
        // 失敗した結果は覚えない（直ったらすぐ反映するため）
        if !failed {
            *self.cache.lock().expect("cache") = Some((now, value.clone()));
        }
        Ok(value)
    }

    /// 起動する。成功時の message を返す。
    pub async fn start(&self, target: &str, now: i64) -> AppResult<String> {
        let def = find_def(target).ok_or(AppError::NotFound)?;
        // 「ロックを確かめる → EC2 を確かめる → 起動する」を 1 つずつ通す
        let _guard = self.op_guards[def.key].lock().await;

        if self.lock_active(def.key, now) {
            return Err(AppError::Conflict(format!(
                "⚠️ {} は起動処理中です。",
                def.name
            )));
        }
        self.start_locks.lock().expect("locks").insert(def.key, now);
        self.drop_cache();

        let result = self.start_inner(self.instance_id(def)).await;
        if result.is_err() {
            // 失敗したら、すぐやり直せるようロックを外す
            self.start_locks.lock().expect("locks").remove(def.key);
        }
        self.drop_cache();
        result
    }

    async fn start_inner(&self, id: &str) -> AppResult<String> {
        let found = self
            .backend
            .describe(id)
            .await
            .map_err(AppError::Upstream)?;
        let Some(inst) = found else {
            // ID の書き間違いか、誰かが終了した。新しく作ることはしない
            return Err(AppError::Upstream(anyhow::anyhow!(
                "インスタンス {id} が見つかりません（終了済みか ID の間違い）"
            )));
        };
        if !inst.is_stopped() {
            return Err(AppError::Conflict(
                "⚠️ すでに起動しているか、停止処理中です。".to_owned(),
            ));
        }
        self.backend
            .set_game_status(id, GAME_STATUS_BOOTING)
            .await
            .map_err(AppError::Upstream)?;
        match self.backend.start(id).await {
            Ok(()) => Ok("🚀 起動リクエストを送信しました".to_owned()),
            Err(StartError::Other(e)) => Err(AppError::Upstream(e)),
            Err(StartError::SpotUnavailable(e)) => {
                tracing::warn!(error = format!("{e:#}"), "スポットで起動できなかった");
                Err(AppError::Conflict(
                    "⚠️ いまスポットの空きがありません。しばらくしてからもう一度押してください。"
                        .to_owned(),
                ))
            }
        }
    }

    /// 停止する（終了はしない）。成功時の message を返す。
    ///
    /// 停止する相手はクライアントの指定ではなく、サーバー側の設定で決める（D2）。
    /// ワールドの保存は、OS のシャットダウンで systemd が Minecraft を `stop` するときに行われる。
    pub async fn stop(&self, target: &str) -> AppResult<String> {
        let def = find_def(target).ok_or(AppError::NotFound)?;
        let _guard = self.op_guards[def.key].lock().await;

        let found = self
            .backend
            .describe(self.instance_id(def))
            .await
            .map_err(AppError::Upstream)?;
        let Some(inst) = found.filter(|i| i.state == "pending" || i.state == "running") else {
            return Err(AppError::Conflict(
                "⚠️ 停止するサーバーが見つかりません".to_owned(),
            ));
        };
        self.backend
            .stop(&inst.instance_id)
            .await
            .map_err(AppError::Upstream)?;
        self.start_locks.lock().expect("locks").remove(def.key);
        self.drop_cache();
        Ok("停止リクエストを送信しました".to_owned())
    }
}

/// 1 台分の応答。`displayState` の決め方は設計書 10 §6.6 の表のとおり。
/// 止まっているインスタンスは「見つからない」と同じに扱う（停止/起動の方式に変えたため）。
fn entry_json(
    def: &ServerDef,
    found: Option<InstanceInfo>,
    lock_active: bool,
    host: String,
) -> Value {
    let stopped_display = if lock_active { "pending" } else { "stopped" };
    let (state, display, ip, id, gs) = match found {
        Some(i) if !i.is_stopped() => {
            let gs = i.game_status.unwrap_or_default();
            let display = match i.state.as_str() {
                "shutting-down" | "stopping" => "closing",
                "running" if gs == "Online" => "ready",
                "running" => "loading",
                "pending" => "pending",
                _ => stopped_display,
            };
            (
                i.state,
                display,
                i.public_ip.unwrap_or_default(),
                i.instance_id,
                gs,
            )
        }
        Some(i) => (
            "stopped".to_owned(),
            stopped_display,
            String::new(),
            i.instance_id,
            String::new(),
        ),
        None => (
            "stopped".to_owned(),
            stopped_display,
            String::new(),
            String::new(),
            String::new(),
        ),
    };
    json!({
        "name": def.name,
        "port": def.port,
        "state": state,
        "displayState": display,
        "ip": ip,
        "host": host,
        "instanceId": id,
        "gameStatus": gs,
    })
}
