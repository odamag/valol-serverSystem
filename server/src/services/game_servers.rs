//! ゲームサーバー（EC2）の状態・起動・停止。設計書 10 D2・§6.6。
//!
//! Minecraft は「永続スポット＋EBS に置いたまま停止/起動」で動かす
//! （手順は `deploy/minecraft/README.md`）。
//! - 起動: 既存のインスタンスを `StartInstances` で起動する。新しくは作らない。
//! - 停止: `StopInstances`（終了はしない。EBS は残る）。
//! - 更新・ワールドの切り替え/作成/削除は、インスタンスの**タグ**で指示する
//!   （`McTargetVersion` `McTargetWorld` `McNewWorld` `McDeleteWorld`。止まっていても書けるため）。
//!   タグの名前と書式は `deploy/minecraft/` のスクリプトと揃える。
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
/// Mojang の最新版をキャッシュする長さ（秒）。リリースは滅多に変わらないので 1 時間。
pub const LATEST_VERSION_CACHE_SECS: i64 = 3_600;
/// 最新版の取得に失敗したあと、次に取り直すまでの長さ（秒）。status のたびに Mojang を叩かないため。
pub const LATEST_VERSION_RETRY_SECS: i64 = 60;

/// Mojang の version manifest（`latest.release` に最新のリリース版が入っている）
pub const MOJANG_MANIFEST_URL: &str =
    "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";

/// 状態取得に失敗したときに画面に出す文言（AWS のエラー文は出さない。§6.3）
const STATUS_ERROR_MESSAGE: &str = "状態取得エラー";

/// 起動の直前に付け直す `GameStatus` タグの値。止めたあとも前回の `Online` が残っているため。
pub const GAME_STATUS_BOOTING: &str = "Booting";

/// サイトが書くタグのキー（インスタンス側のスクリプトと同じ名前。IAM の `aws:TagKeys` にも載せる）
pub const TAG_GAME_STATUS: &str = "GameStatus";
pub const TAG_TARGET_VERSION: &str = "McTargetVersion";
pub const TAG_TARGET_WORLD: &str = "McTargetWorld";
pub const TAG_NEW_WORLD: &str = "McNewWorld";
pub const TAG_DELETE_WORLD: &str = "McDeleteWorld";

const MSG_STOP_FIRST: &str = "停止してから操作してください";
const MSG_NO_SUCH_WORLD: &str = "そのワールドはありません";
const MSG_SPOT_FULL: &str =
    "⚠️ いまスポットの空きがありません。しばらくしてからもう一度押してください。";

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
    /// タグを 1 つ書く（`GameStatus`・`McTargetVersion` など。値が空文字なら「無い」と同じ）。
    async fn set_tag(&self, instance_id: &str, key: &str, value: &str) -> anyhow::Result<()>;
    /// 停止中のインスタンスを起動する。
    async fn start(&self, instance_id: &str) -> Result<(), StartError>;
    /// 停止する（終了はしない）。
    async fn stop(&self, instance_id: &str) -> anyhow::Result<()>;
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct InstanceInfo {
    pub instance_id: String,
    /// `pending` / `running` / `stopping` / `stopped` / `shutting-down`
    pub state: String,
    pub public_ip: Option<String>,
    pub game_status: Option<String>,
    /// `McVersion`（インスタンスが書く。今入っているバージョン）
    pub mc_version: Option<String>,
    /// `McUpdateError`（インスタンスが書く。更新できなかった理由）
    pub mc_update_error: Option<String>,
    /// `McWorlds`（置いてあるワールド名を `/` でつないだもの）
    pub mc_worlds: Option<String>,
    /// `McWorldInfo`（`<name>:<difficulty>:<0|1>:<gamemode>` を `/` でつないだもの）
    pub mc_world_info: Option<String>,
    /// `McWorld`（今使っているワールド）
    pub mc_world: Option<String>,
    /// `McDiskFree`（データの EBS の空き GB）
    pub mc_disk_free: Option<String>,
    /// `McTargetWorld`（サイトが書く。次の起動で使うワールド）
    pub mc_target_world: Option<String>,
    /// `McDeleteWorld`（サイトが書く。消してほしいワールド。消し終わると空）
    pub mc_delete_world: Option<String>,
}

impl InstanceInfo {
    fn is_stopped(&self) -> bool {
        self.state == "stopped"
    }
}

/// Minecraft の最新リリース版の取得口。テストでは偽物を差し込む。本物は [`MojangVersions`]。
#[async_trait]
pub trait VersionSource: Send + Sync {
    /// 最新リリース版（例 `1.21.4`）
    async fn latest_release(&self) -> anyhow::Result<String>;
}

/// 本物の Mojang。`AppState.http`（タイムアウト 10 秒）を渡して使う。
pub struct MojangVersions {
    http: reqwest::Client,
    url: String,
}

impl MojangVersions {
    pub fn new(http: reqwest::Client) -> Self {
        Self::with_url(http, MOJANG_MANIFEST_URL)
    }

    /// 取得先を差し替える（テストで wiremock に向けるため）
    pub fn with_url(http: reqwest::Client, url: impl Into<String>) -> Self {
        Self {
            http,
            url: url.into(),
        }
    }
}

#[async_trait]
impl VersionSource for MojangVersions {
    async fn latest_release(&self) -> anyhow::Result<String> {
        let v: Value = self
            .http
            .get(&self.url)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        v.pointer("/latest/release")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| anyhow::anyhow!("manifest に latest.release がありません"))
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
            let tag = |key: &str| {
                inst.tags()
                    .iter()
                    .find(|t| t.key() == Some(key))
                    .and_then(|t| t.value())
                    .map(str::to_owned)
            };
            return Ok(Some(InstanceInfo {
                instance_id: inst.instance_id().unwrap_or_default().to_owned(),
                state,
                public_ip: inst.public_ip_address().map(str::to_owned),
                game_status: tag(TAG_GAME_STATUS),
                mc_version: tag("McVersion"),
                mc_update_error: tag("McUpdateError"),
                mc_worlds: tag("McWorlds"),
                mc_world_info: tag("McWorldInfo"),
                mc_world: tag("McWorld"),
                mc_disk_free: tag("McDiskFree"),
                mc_target_world: tag(TAG_TARGET_WORLD),
                mc_delete_world: tag(TAG_DELETE_WORLD),
            }));
        }
        Ok(None)
    }

    async fn set_tag(&self, instance_id: &str, key: &str, value: &str) -> anyhow::Result<()> {
        self.client
            .create_tags()
            .resources(instance_id)
            .tags(Tag::builder().key(key).value(value).build())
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
    async fn set_tag(&self, _id: &str, _key: &str, _value: &str) -> anyhow::Result<()> {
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
    /// 最新版の取得口。付けなければ `latestVersion` は空、更新は 502。
    versions: Option<Arc<dyn VersionSource>>,
    /// 最新版のキャッシュ：(取得を試した時刻, 版。取れなかったら空)
    latest_cache: Mutex<Option<(i64, String)>>,
    /// 管理者パスワードが設定されているか（`adminEnabled`）
    admin_enabled: bool,
}

/// 新しく作るワールドの設定（検証済みの値を [`NewWorld::parse`] で作る）
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewWorld {
    pub name: String,
    pub seed: String,
    pub difficulty: String,
    pub hardcore: bool,
    pub gamemode: String,
}

impl NewWorld {
    /// 入力を検証する。不正なら 400。ハードコアは Minecraft の決まりで survival・hard に固定。
    pub fn parse(
        name: &str,
        seed: &str,
        difficulty: &str,
        hardcore: bool,
        gamemode: &str,
    ) -> AppResult<NewWorld> {
        check_world_name(name)?;
        if seed.len() > 32
            || !seed
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(AppError::BadRequest(
                "シードは 32 文字までの英数字・ハイフン・アンダースコアで入力してください"
                    .to_owned(),
            ));
        }
        if !["peaceful", "easy", "normal", "hard"].contains(&difficulty) {
            return Err(AppError::BadRequest("難易度が正しくありません".to_owned()));
        }
        if !["survival", "creative"].contains(&gamemode) {
            return Err(AppError::BadRequest(
                "ゲームモードが正しくありません".to_owned(),
            ));
        }
        if hardcore && (gamemode != "survival" || difficulty != "hard") {
            return Err(AppError::BadRequest(
                "ハードコアはサバイバル・難易度 hard だけで作れます".to_owned(),
            ));
        }
        Ok(NewWorld {
            name: name.to_owned(),
            seed: seed.to_owned(),
            difficulty: difficulty.to_owned(),
            hardcore,
            gamemode: gamemode.to_owned(),
        })
    }

    /// `McNewWorld` タグの値
    fn tag_value(&self) -> String {
        format!(
            "seed={}/difficulty={}/hardcore={}/gamemode={}",
            self.seed,
            self.difficulty,
            u8::from(self.hardcore),
            self.gamemode
        )
    }
}

/// ワールド名は `^[a-z0-9_-]{1,32}$`（タグの値に安全に書け、フォルダ名にもできる文字だけ）
fn is_valid_world_name(name: &str) -> bool {
    (1..=32).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

fn check_world_name(name: &str) -> AppResult<()> {
    if is_valid_world_name(name) {
        Ok(())
    } else {
        Err(AppError::BadRequest(
            "ワールド名は 32 文字までの小文字英数字・ハイフン・アンダースコアで入力してください"
                .to_owned(),
        ))
    }
}

/// Mojang から取った版をタグに書く前の確認（外部の値をそのまま権限のあるタグに書かないため）
fn is_valid_version(v: &str) -> bool {
    (1..=32).contains(&v.len())
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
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
            versions: None,
            latest_cache: Mutex::new(None),
            admin_enabled: !config.minecraft_admin_password_hash.is_empty(),
        }
    }

    /// DNS の書き換え口を付ける。設定の 2 項目が空なら付けても使わない（機能オフ）。
    pub fn with_dns(mut self, dns: Arc<dyn DnsUpdater>) -> Self {
        self.dns = Some(dns);
        self
    }

    /// 最新版の取得口を付ける。
    pub fn with_versions(mut self, versions: Arc<dyn VersionSource>) -> Self {
        self.versions = Some(versions);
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

    /// 最新版（status 用）。1 時間キャッシュし、取れなくても空を返す（status を失敗させない）。
    async fn latest_version(&self, now: i64) -> String {
        let Some(src) = &self.versions else {
            return String::new();
        };
        if let Some((at, v)) = &*self.latest_cache.lock().expect("latest")
            && let ttl = if v.is_empty() {
                LATEST_VERSION_RETRY_SECS
            } else {
                LATEST_VERSION_CACHE_SECS
            }
            && (0..ttl).contains(&(now - at))
        {
            return v.clone();
        }
        let latest = match src.latest_release().await {
            Ok(v) if is_valid_version(&v) => v,
            Ok(_) => {
                tracing::warn!("最新版の形が正しくありません");
                String::new()
            }
            Err(e) => {
                tracing::warn!(error = format!("{e:#}"), "最新版の取得に失敗");
                String::new()
            }
        };
        *self.latest_cache.lock().expect("latest") = Some((now, latest.clone()));
        latest
    }

    /// status.php と同じ形の JSON（`{"servers": {...}, "message": ""}`）。
    pub async fn status(&self, now: i64) -> AppResult<Value> {
        if let Some((at, v)) = &*self.cache.lock().expect("cache")
            && (0..STATUS_CACHE_SECS).contains(&(now - at))
        {
            return Ok(v.clone());
        }

        let latest = self.latest_version(now).await;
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
            let mut entry = entry_json(def, &found, lock_active, host);
            if let Some(obj) = entry.as_object_mut() {
                obj.extend(minecraft_extras(&found, &latest, self.admin_enabled));
            }
            servers.insert(def.key.to_owned(), entry);
        }
        let message = if failed { STATUS_ERROR_MESSAGE } else { "" };
        let value = json!({ "servers": servers, "message": message });
        // 失敗した結果は覚えない（直ったらすぐ反映するため）
        if !failed {
            *self.cache.lock().expect("cache") = Some((now, value.clone()));
        }
        Ok(value)
    }

    /// 起動中ロックを取る（取れなければ 409）。成功したら、終わったあとに [`Self::release_start_lock_on_error`] を呼ぶ。
    fn claim_start_lock(&self, def: &ServerDef, now: i64) -> AppResult<()> {
        if self.lock_active(def.key, now) {
            return Err(AppError::Conflict(format!(
                "⚠️ {} は起動処理中です。",
                def.name
            )));
        }
        self.start_locks.lock().expect("locks").insert(def.key, now);
        self.drop_cache();
        Ok(())
    }

    /// 失敗したら、すぐやり直せるようロックを外す
    fn release_start_lock_on_error<T>(&self, def: &ServerDef, result: &AppResult<T>) {
        if result.is_err() {
            self.start_locks.lock().expect("locks").remove(def.key);
        }
        self.drop_cache();
    }

    /// 起動する。成功時の message を返す。
    pub async fn start(&self, target: &str, now: i64) -> AppResult<String> {
        let def = find_def(target).ok_or(AppError::NotFound)?;
        // 「ロックを確かめる → EC2 を確かめる → 起動する」を 1 つずつ通す
        let _guard = self.op_guards[def.key].lock().await;
        self.claim_start_lock(def, now)?;

        let id = self.instance_id(def);
        let result = async {
            self.require_stopped(id, "⚠️ すでに起動しているか、停止処理中です。")
                .await?;
            self.launch(id, &[], "", "🚀 起動リクエストを送信しました")
                .await
        }
        .await;
        self.release_start_lock_on_error(def, &result);
        result
    }

    /// 停止中のインスタンスを引く。見つからなければ 502、停止中でなければ 409（`conflict`）。
    async fn require_stopped(&self, id: &str, conflict: &str) -> AppResult<InstanceInfo> {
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
            return Err(AppError::Conflict(conflict.to_owned()));
        }
        Ok(inst)
    }

    /// 目的のタグ → `GameStatus=Booting` → 起動、の順に行う。
    /// タグを先に書くのは、起動したインスタンスが最初から目的のタグを読めるようにするため。
    /// `spot_note` はスポットに空きが無かったときに 409 の文に足す一言
    /// （タグは残るので「次に起動したときに」反映される）。
    async fn launch(
        &self,
        id: &str,
        tags: &[(&str, &str)],
        spot_note: &str,
        ok_message: &str,
    ) -> AppResult<String> {
        for (key, value) in tags {
            self.backend
                .set_tag(id, key, value)
                .await
                .map_err(AppError::Upstream)?;
        }
        self.backend
            .set_tag(id, TAG_GAME_STATUS, GAME_STATUS_BOOTING)
            .await
            .map_err(AppError::Upstream)?;
        match self.backend.start(id).await {
            Ok(()) => Ok(ok_message.to_owned()),
            Err(StartError::Other(e)) => Err(AppError::Upstream(e)),
            Err(StartError::SpotUnavailable(e)) => {
                tracing::warn!(error = format!("{e:#}"), "スポットで起動できなかった");
                Err(AppError::Conflict(format!("{MSG_SPOT_FULL}{spot_note}")))
            }
        }
    }

    /// 最新版に更新して起動する（管理者の確認はルートで済ませてある）。
    pub async fn update(&self, target: &str, now: i64) -> AppResult<String> {
        let def = find_def(target).ok_or(AppError::NotFound)?;
        let _guard = self.op_guards[def.key].lock().await;
        self.claim_start_lock(def, now)?;

        let id = self.instance_id(def);
        let result = async {
            let inst = self.require_stopped(id, MSG_STOP_FIRST).await?;
            // 画面のキャッシュではなく、その場で取り直す（古い版に更新しないため）
            let src = self.versions.as_ref().ok_or_else(|| {
                AppError::Upstream(anyhow::anyhow!("最新版の取得口が設定されていません"))
            })?;
            let latest = src.latest_release().await.map_err(AppError::Upstream)?;
            if !is_valid_version(&latest) {
                return Err(AppError::Upstream(anyhow::anyhow!(
                    "最新版の形が正しくありません: {latest}"
                )));
            }
            *self.latest_cache.lock().expect("latest") = Some((now, latest.clone()));
            if inst.mc_version.as_deref() == Some(latest.as_str()) {
                return Err(AppError::Conflict("すでに最新です".to_owned()));
            }
            self.launch(
                id,
                &[(TAG_TARGET_VERSION, &latest)],
                "次に起動したときに更新されます。",
                &format!("🚀 {latest} に更新して起動します（数分長くかかります）"),
            )
            .await
        }
        .await;
        self.release_start_lock_on_error(def, &result);
        result
    }

    /// 作ってあるワールドに切り替えて起動する（合言葉だけで使える）。
    pub async fn switch_world(&self, target: &str, world: &str, now: i64) -> AppResult<String> {
        let def = find_def(target).ok_or(AppError::NotFound)?;
        check_world_name(world)?;
        let _guard = self.op_guards[def.key].lock().await;
        self.claim_start_lock(def, now)?;

        let id = self.instance_id(def);
        let result = async {
            let inst = self.require_stopped(id, MSG_STOP_FIRST).await?;
            if !split_slash(inst.mc_worlds.as_deref()).contains(&world) {
                return Err(AppError::Conflict(MSG_NO_SUCH_WORLD.to_owned()));
            }
            self.launch(
                id,
                &[(TAG_TARGET_WORLD, world)],
                "次に起動したときにこのワールドで始まります。",
                &format!("🚀 ワールド「{world}」で起動します"),
            )
            .await
        }
        .await;
        self.release_start_lock_on_error(def, &result);
        result
    }

    /// ワールドを新しく作って起動する（管理者の確認はルートで済ませてある）。
    pub async fn create_world(&self, target: &str, new: &NewWorld, now: i64) -> AppResult<String> {
        let def = find_def(target).ok_or(AppError::NotFound)?;
        let _guard = self.op_guards[def.key].lock().await;
        self.claim_start_lock(def, now)?;

        let id = self.instance_id(def);
        let result = async {
            let inst = self.require_stopped(id, MSG_STOP_FIRST).await?;
            // 消す予約をしている名前も「ある」とみなす（作った直後に消えてしまわないため）
            if split_slash(inst.mc_worlds.as_deref()).contains(&new.name.as_str())
                || inst.mc_delete_world.as_deref() == Some(new.name.as_str())
            {
                return Err(AppError::Conflict(
                    "同じ名前のワールドがすでにあります".to_owned(),
                ));
            }
            self.launch(
                id,
                &[
                    (TAG_NEW_WORLD, &new.tag_value()),
                    (TAG_TARGET_WORLD, &new.name),
                ],
                "次に起動したときに作られます。",
                &format!(
                    "🚀 ワールド「{}」を新しく作って起動します（少し長くかかります）",
                    new.name
                ),
            )
            .await
        }
        .await;
        self.release_start_lock_on_error(def, &result);
        result
    }

    /// ワールドの削除を予約する（管理者の確認はルートで済ませてある）。起動はしない。
    /// 実際に消すのはインスタンス側（動いていれば 1 分以内、止まっていれば次の起動時）。
    pub async fn delete_world(&self, target: &str, world: &str) -> AppResult<String> {
        let def = find_def(target).ok_or(AppError::NotFound)?;
        check_world_name(world)?;
        // 起動・切り替えと同時に走って `McTargetWorld` とすれ違わないよう、同じ Mutex を通す
        let _guard = self.op_guards[def.key].lock().await;

        let id = self.instance_id(def);
        let inst = self
            .backend
            .describe(id)
            .await
            .map_err(AppError::Upstream)?
            .ok_or_else(|| {
                AppError::Upstream(anyhow::anyhow!("インスタンス {id} が見つかりません"))
            })?;
        if !split_slash(inst.mc_worlds.as_deref()).contains(&world) {
            return Err(AppError::Conflict(MSG_NO_SUCH_WORLD.to_owned()));
        }
        if inst.mc_world.as_deref() == Some(world) || inst.mc_target_world.as_deref() == Some(world)
        {
            return Err(AppError::Conflict(
                "使っているワールドは削除できません".to_owned(),
            ));
        }
        // 消してほしい名前は 1 つだけ書ける。前の削除が済んでいないうちは受け付けない
        if inst
            .mc_delete_world
            .as_deref()
            .is_some_and(|v| !v.is_empty())
        {
            return Err(AppError::Conflict(
                "ほかのワールドの削除を予約済みです。消えてからもう一度お試しください".to_owned(),
            ));
        }
        self.backend
            .set_tag(id, TAG_DELETE_WORLD, world)
            .await
            .map_err(AppError::Upstream)?;
        self.drop_cache();
        Ok(format!(
            "🗑️ ワールド「{world}」の削除を予約しました。サーバーが次に動いたときに消えます"
        ))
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

/// `/` でつないだタグの値を分ける（空の部分は捨てる）
fn split_slash(v: Option<&str>) -> Vec<&str> {
    v.unwrap_or_default()
        .split('/')
        .filter(|p| !p.is_empty())
        .collect()
}

/// `McWorlds` と `McWorldInfo` から、応答の `worlds` を作る。
/// 設定が分からないワールド（`McWorldInfo` が無い・256 文字を超えて名前だけになった）は
/// difficulty/gamemode を空、hardcore を false にする。
fn worlds_json(worlds: Option<&str>, info: Option<&str>) -> Vec<Value> {
    // name → (difficulty, hardcore, gamemode)
    let details: HashMap<&str, (&str, bool, &str)> = split_slash(info)
        .into_iter()
        .filter_map(|part| {
            let f: Vec<&str> = part.split(':').collect();
            (f.len() == 4).then(|| (f[0], (f[1], f[2] == "1", f[3])))
        })
        .collect();
    let mut names = split_slash(worlds);
    if names.is_empty() {
        // McWorlds が無くても、設定の一覧から出せるものは出す
        names = split_slash(info)
            .into_iter()
            .filter_map(|p| p.split(':').next())
            .collect();
    }
    names
        .into_iter()
        .filter(|n| is_valid_world_name(n))
        .map(|name| {
            let (difficulty, hardcore, gamemode) =
                details.get(name).copied().unwrap_or(("", false, ""));
            json!({
                "name": name,
                "difficulty": difficulty,
                "hardcore": hardcore,
                "gamemode": gamemode,
            })
        })
        .collect()
}

/// Minecraft のバージョン・ワールドなど、タグから出す項目（止まっているインスタンスでも出す）
fn minecraft_extras(
    found: &Option<InstanceInfo>,
    latest: &str,
    admin_enabled: bool,
) -> serde_json::Map<String, Value> {
    let get = |f: fn(&InstanceInfo) -> &Option<String>| -> &str {
        found.as_ref().and_then(|i| f(i).as_deref()).unwrap_or("")
    };
    let version = get(|i| &i.mc_version);
    let disk_free = get(|i| &i.mc_disk_free).trim().parse::<u64>().ok();
    let mut m = serde_json::Map::new();
    m.insert("version".into(), json!(version));
    m.insert("latestVersion".into(), json!(latest));
    m.insert(
        "updateAvailable".into(),
        json!(!version.is_empty() && !latest.is_empty() && version != latest),
    );
    m.insert("updateError".into(), json!(get(|i| &i.mc_update_error)));
    m.insert("world".into(), json!(get(|i| &i.mc_world)));
    m.insert(
        "worlds".into(),
        json!(worlds_json(
            Some(get(|i| &i.mc_worlds)),
            Some(get(|i| &i.mc_world_info))
        )),
    );
    m.insert("diskFreeGb".into(), json!(disk_free));
    m.insert("adminEnabled".into(), json!(admin_enabled));
    m
}

/// 1 台分の応答。`displayState` の決め方は設計書 10 §6.6 の表のとおり。
/// 止まっているインスタンスは「見つからない」と同じに扱う（停止/起動の方式に変えたため）。
fn entry_json(
    def: &ServerDef,
    found: &Option<InstanceInfo>,
    lock_active: bool,
    host: String,
) -> Value {
    let stopped_display = if lock_active { "pending" } else { "stopped" };
    let (state, display, ip, id, gs) = match found {
        Some(i) if !i.is_stopped() => {
            let gs = i.game_status.clone().unwrap_or_default();
            let display = match i.state.as_str() {
                "shutting-down" | "stopping" => "closing",
                "running" if gs == "Online" => "ready",
                "running" => "loading",
                "pending" => "pending",
                _ => stopped_display,
            };
            (
                i.state.clone(),
                display,
                i.public_ip.clone().unwrap_or_default(),
                i.instance_id.clone(),
                gs,
            )
        }
        Some(i) => (
            "stopped".to_owned(),
            stopped_display,
            String::new(),
            i.instance_id.clone(),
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

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[test]
    fn world_names_and_versions_are_checked() {
        assert!(is_valid_world_name("world_2-a"));
        for bad in ["", "World", "a b", "あ", "a/b", &"a".repeat(33)] {
            assert!(!is_valid_world_name(bad), "{bad}");
        }
        assert!(is_valid_version("1.21.4"));
        assert!(!is_valid_version("1.21;rm"));
        assert!(!is_valid_version(""));
    }

    #[test]
    fn worlds_json_falls_back_to_names_only() {
        let v = worlds_json(Some("a/b"), Some("a:hard:1:survival"));
        assert_eq!(
            v,
            vec![
                json!({"name":"a","difficulty":"hard","hardcore":true,"gamemode":"survival"}),
                json!({"name":"b","difficulty":"","hardcore":false,"gamemode":""}),
            ]
        );
        assert!(worlds_json(None, None).is_empty());
    }

    #[tokio::test]
    async fn mojang_versions_reads_latest_release() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/manifest.json"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                json!({"latest": {"release": "1.21.4", "snapshot": "25w01a"}, "versions": []}),
            ))
            .mount(&server)
            .await;
        let src = MojangVersions::with_url(
            reqwest::Client::new(),
            format!("{}/manifest.json", server.uri()),
        );
        assert_eq!(src.latest_release().await.unwrap(), "1.21.4");

        let broken = MojangVersions::with_url(
            reqwest::Client::new(),
            format!("{}/missing.json", server.uri()),
        );
        assert!(broken.latest_release().await.is_err());
    }
}
