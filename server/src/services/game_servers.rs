//! ゲームサーバー（EC2）の状態・起動・停止。設計書 10 D2・§6.6。
//!
//! Minecraft は「永続スポット＋EBS に置いたまま停止/起動」で動かす
//! （手順は `deploy/minecraft/README.md`）。
//! - 起動: 既存のインスタンスを `StartInstances` で起動する。新しくは作らない。
//! - 停止: `StopInstances`（終了はしない。EBS は残る）。
//! - スポットに空きが無いとき（`InsufficientInstanceCapacity` など）は、データの EBS を
//!   待機用のオンデマンドのインスタンスへ付け替えて、そちらを起動する（設定したときだけ）。
//!
//! EC2 は aws-sdk をモックしにくいので `GameServerBackend` の後ろに隠し、
//! テストでは偽物を差し込む。本物は `Ec2Backend`（`AppState::for_production` で差し込む）。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use aws_sdk_ec2::error::{DisplayErrorContext, ProvideErrorMetadata};
use aws_sdk_ec2::types::{Tag, VolumeAttachmentState, VolumeState};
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

/// データの EBS を付けるときのデバイス名。中では Nitro なので nvme に見えるが、
/// サーバー側はファイルシステムのラベルでマウントするので、名前は何でもよい。
pub const DATA_VOLUME_DEVICE: &str = "/dev/sdf";

/// これらのエラーコードで起動に失敗したら「スポットで動かせない」とみなし、オンデマンドに切り替える。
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
    /// インスタンス ID で状態を引く。終了済み（terminated）は返さない。
    async fn describe(&self, instance_ids: &[String]) -> anyhow::Result<Vec<InstanceInfo>>;
    /// `GameStatus` タグを書く。
    async fn set_game_status(&self, instance_id: &str, value: &str) -> anyhow::Result<()>;
    /// 停止中のインスタンスを起動する。
    async fn start(&self, instance_id: &str) -> Result<(), StartError>;
    /// 停止する（終了はしない）。
    async fn stop(&self, instance_id: &str) -> anyhow::Result<()>;
    /// EBS がどのインスタンスに付いているか（どこにも付いていなければ `None`）。
    async fn volume_attached_to(&self, volume_id: &str) -> anyhow::Result<Option<String>>;
    /// EBS を `from` から外し（`None` なら外さない）、`to` に付ける。付け終わるまで待つ。
    /// どちらのインスタンスも止まっていること（呼ぶ側で確かめる）。
    async fn move_volume(
        &self,
        volume_id: &str,
        from: Option<&str>,
        to: &str,
    ) -> anyhow::Result<()>;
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

/// EBS の付け外しを待つ間隔と上限
const VOLUME_POLL_INTERVAL: Duration = Duration::from_secs(2);
const VOLUME_WAIT_LIMIT: Duration = Duration::from_secs(90);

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

    /// EBS の状態と、付いている先（あれば）と、その付き方
    async fn volume_state(
        &self,
        volume_id: &str,
    ) -> anyhow::Result<(Option<VolumeState>, Option<(String, VolumeAttachmentState)>)> {
        let res = self
            .client
            .describe_volumes()
            .volume_ids(volume_id)
            .send()
            .await
            .map_err(describe_error)?;
        let vol = res
            .volumes()
            .first()
            .ok_or_else(|| anyhow::anyhow!("EBS {volume_id} が見つかりません"))?;
        let attachment = vol.attachments().first().and_then(|a| {
            Some((
                a.instance_id()?.to_owned(),
                a.state()
                    .cloned()
                    .unwrap_or(VolumeAttachmentState::Attaching),
            ))
        });
        Ok((vol.state().cloned(), attachment))
    }

    /// `done` が true を返すまで待つ。上限を超えたらエラー。
    async fn wait_volume(
        &self,
        volume_id: &str,
        what: &str,
        done: impl Fn(&Option<VolumeState>, &Option<(String, VolumeAttachmentState)>) -> bool,
    ) -> anyhow::Result<()> {
        let deadline = tokio::time::Instant::now() + VOLUME_WAIT_LIMIT;
        loop {
            let (state, attachment) = self.volume_state(volume_id).await?;
            if done(&state, &attachment) {
                return Ok(());
            }
            if tokio::time::Instant::now() >= deadline {
                anyhow::bail!("EBS {volume_id} が{what}まで待ちきれませんでした（{state:?}）");
            }
            tokio::time::sleep(VOLUME_POLL_INTERVAL).await;
        }
    }
}

fn describe_error(e: impl std::error::Error) -> anyhow::Error {
    anyhow::anyhow!("{}", DisplayErrorContext(e))
}

#[async_trait]
impl GameServerBackend for Ec2Backend {
    async fn describe(&self, instance_ids: &[String]) -> anyhow::Result<Vec<InstanceInfo>> {
        let res = self
            .client
            .describe_instances()
            .set_instance_ids(Some(instance_ids.to_vec()))
            .send()
            .await
            .map_err(describe_error)?;

        let mut out = Vec::new();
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
            out.push(InstanceInfo {
                instance_id: inst.instance_id().unwrap_or_default().to_owned(),
                state,
                public_ip: inst.public_ip_address().map(str::to_owned),
                game_status,
            });
        }
        Ok(out)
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

    async fn volume_attached_to(&self, volume_id: &str) -> anyhow::Result<Option<String>> {
        let (_, attachment) = self.volume_state(volume_id).await?;
        Ok(attachment.map(|(id, _)| id))
    }

    async fn move_volume(
        &self,
        volume_id: &str,
        from: Option<&str>,
        to: &str,
    ) -> anyhow::Result<()> {
        if let Some(from) = from {
            self.client
                .detach_volume()
                .volume_id(volume_id)
                .instance_id(from)
                .send()
                .await
                .map_err(describe_error)?;
            self.wait_volume(volume_id, "外れる", |s, a| {
                a.is_none() && *s == Some(VolumeState::Available)
            })
            .await?;
        }
        self.client
            .attach_volume()
            .volume_id(volume_id)
            .instance_id(to)
            .device(DATA_VOLUME_DEVICE)
            .send()
            .await
            .map_err(describe_error)?;
        self.wait_volume(
            volume_id,
            "付く",
            |_, a| matches!(a, Some((id, VolumeAttachmentState::Attached)) if id == to),
        )
        .await
    }
}

/// 【仮】バックエンドを用意していない状態（テストの既定）。どの呼び出しもエラーにする。
pub struct UnconfiguredBackend;

const UNCONFIGURED: &str = "ゲームサーバーのバックエンドが未設定です";

#[async_trait]
impl GameServerBackend for UnconfiguredBackend {
    async fn describe(&self, _ids: &[String]) -> anyhow::Result<Vec<InstanceInfo>> {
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
    async fn volume_attached_to(&self, _volume_id: &str) -> anyhow::Result<Option<String>> {
        anyhow::bail!(UNCONFIGURED)
    }
    async fn move_volume(
        &self,
        _volume_id: &str,
        _from: Option<&str>,
        _to: &str,
    ) -> anyhow::Result<()> {
        anyhow::bail!(UNCONFIGURED)
    }
}

/// 1 つのゲームの EC2 の組（設定から作る）
#[derive(Clone, Debug)]
struct Instances {
    /// いつも使う永続スポットのインスタンス
    spot: String,
    /// スポットに空きが無いときに使う、待機用のオンデマンドのインスタンスとデータの EBS（設定したときだけ）
    fallback: Option<Fallback>,
}

#[derive(Clone, Debug)]
struct Fallback {
    on_demand: String,
    data_volume: String,
}

impl Instances {
    fn ids(&self) -> Vec<String> {
        let mut ids = vec![self.spot.clone()];
        if let Some(f) = &self.fallback {
            ids.push(f.on_demand.clone());
        }
        ids
    }
}

pub struct GameServerService {
    backend: Arc<dyn GameServerBackend>,
    minecraft: Instances,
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

/// 画面に出す 1 台を選ぶ。止まっていないものがあればそれ、無ければスポットのほう。
fn pick_active(found: Vec<InstanceInfo>, spot_id: &str) -> Option<InstanceInfo> {
    if let Some(i) = found.iter().find(|i| !i.is_stopped()) {
        return Some(i.clone());
    }
    found
        .iter()
        .find(|i| i.instance_id == spot_id)
        .or(found.first())
        .cloned()
}

impl GameServerService {
    pub fn new(backend: Arc<dyn GameServerBackend>, config: &Config) -> Self {
        let fallback = (!config.ec2_instance_minecraft_ondemand.is_empty()).then(|| Fallback {
            on_demand: config.ec2_instance_minecraft_ondemand.clone(),
            data_volume: config.ebs_volume_minecraft_data.clone(),
        });
        Self {
            backend,
            minecraft: Instances {
                spot: config.ec2_instance_minecraft.clone(),
                fallback,
            },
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

    /// インスタンスの組の設定名への対応（ゲームを足すときはここも 1 行足す）
    fn instances(&self, def: &ServerDef) -> &Instances {
        match def.key {
            "minecraft" => &self.minecraft,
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
            let inst = self.instances(def);
            let found = match self.backend.describe(&inst.ids()).await {
                Ok(f) => pick_active(f, &inst.spot),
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

        let result = self.start_inner(self.instances(def)).await;
        if result.is_err() {
            // 失敗したら、すぐやり直せるようロックを外す
            self.start_locks.lock().expect("locks").remove(def.key);
        }
        self.drop_cache();
        result
    }

    async fn start_inner(&self, inst: &Instances) -> AppResult<String> {
        let found = self
            .backend
            .describe(&inst.ids())
            .await
            .map_err(AppError::Upstream)?;
        if !found.iter().any(|i| i.instance_id == inst.spot) {
            // ID の書き間違いか、誰かが終了した。新しく作ることはしない
            return Err(AppError::Upstream(anyhow::anyhow!(
                "スポットのインスタンス {} が見つかりません（終了済みか ID の間違い）",
                inst.spot
            )));
        }
        if found.iter().any(|i| !i.is_stopped()) {
            return Err(AppError::Conflict(
                "⚠️ すでに起動しているか、停止処理中です。".to_owned(),
            ));
        }

        // データの EBS をスポットのほうへ戻す（前回オンデマンドで動かしたとき）
        if let Some(fb) = &inst.fallback {
            let at = self
                .backend
                .volume_attached_to(&fb.data_volume)
                .await
                .map_err(AppError::Upstream)?;
            if at.as_deref() != Some(inst.spot.as_str()) {
                self.backend
                    .move_volume(&fb.data_volume, at.as_deref(), &inst.spot)
                    .await
                    .map_err(AppError::Upstream)?;
            }
        }

        self.backend
            .set_game_status(&inst.spot, GAME_STATUS_BOOTING)
            .await
            .map_err(AppError::Upstream)?;
        let spot_err = match self.backend.start(&inst.spot).await {
            Ok(()) => return Ok("🚀 起動リクエストを送信しました".to_owned()),
            Err(StartError::Other(e)) => return Err(AppError::Upstream(e)),
            Err(StartError::SpotUnavailable(e)) => e,
        };
        tracing::warn!(
            error = format!("{spot_err:#}"),
            "スポットで起動できなかった"
        );

        let Some(fb) = &inst.fallback else {
            return Err(AppError::Conflict(
                "⚠️ いまスポットの空きがありません。しばらくしてからもう一度押してください。"
                    .to_owned(),
            ));
        };
        self.backend
            .move_volume(&fb.data_volume, Some(&inst.spot), &fb.on_demand)
            .await
            .map_err(AppError::Upstream)?;
        self.backend
            .set_game_status(&fb.on_demand, GAME_STATUS_BOOTING)
            .await
            .map_err(AppError::Upstream)?;
        match self.backend.start(&fb.on_demand).await {
            Ok(()) => Ok(
                "🚀 スポットに空きが無いため、オンデマンドで起動しました（料金は割高です）"
                    .to_owned(),
            ),
            Err(StartError::SpotUnavailable(e) | StartError::Other(e)) => {
                Err(AppError::Upstream(e))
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
            .describe(&self.instances(def).ids())
            .await
            .map_err(AppError::Upstream)?;
        let targets: Vec<_> = found
            .into_iter()
            .filter(|i| i.state == "pending" || i.state == "running")
            .collect();
        if targets.is_empty() {
            return Err(AppError::Conflict(
                "⚠️ 停止するサーバーが見つかりません".to_owned(),
            ));
        }
        for i in &targets {
            self.backend
                .stop(&i.instance_id)
                .await
                .map_err(AppError::Upstream)?;
        }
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
