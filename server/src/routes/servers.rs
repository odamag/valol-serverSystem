//! /api/v1/servers, /api/v1/servers/{target}/start|stop|world|update|world/create|world/delete（ゲームサーバー）。
//!
//! どれも `SitePass` 抽出子を引数に置いたままにすること
//! （APP_SITE_GATE_ENABLED にかかわらず合言葉を確かめるため。D2）。
//! ログインは要らないので `CurrentUser` は使わない。

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::auth::site_pass::SitePass;
use crate::error::{AppError, AppResult};
use crate::middleware::rate_limit::client_ip;
use crate::services::game_servers::{GameServerService, NewWorld};
use crate::state::AppState;

/// 管理者パスワードを確かめる（更新・ワールドの作成と削除で共通）。
///
/// - 設定が空なら 403（機能オフ）。
/// - 失敗は IP ごとに数え、続けば 429（`admin_login_limiter`。合言葉とは別に数える）。
/// - bcrypt は重いので `spawn_blocking` で流す（`routes/site.rs` と同じ）。
pub async fn require_admin(state: &AppState, headers: &HeaderMap, password: &str) -> AppResult<()> {
    let hash = state.config.minecraft_admin_password_hash.clone();
    if hash.is_empty() {
        return Err(AppError::Forbidden(
            "管理者パスワードが設定されていません".to_owned(),
        ));
    }
    let now = state.clock.now();
    let ip = client_ip(headers);
    if state.admin_login_limiter.is_blocked(&ip, now) {
        return Err(AppError::TooManyRequests);
    }
    let ok = if password.is_empty() {
        false
    } else {
        let password = password.to_owned();
        tokio::task::spawn_blocking(move || bcrypt::verify(password, &hash))
            .await
            .map_err(|e| AppError::Internal(e.into()))?
            .map_err(|e| {
                AppError::Internal(
                    anyhow::Error::new(e).context("管理者パスワードのハッシュを読めません"),
                )
            })?
    };
    if !ok {
        state.admin_login_limiter.record_failure(&ip, now);
        return Err(AppError::Forbidden("管理者パスワードが違います".to_owned()));
    }
    Ok(())
}

/// ボディを JSON として読む。形が違えば axum 独自の文面にせず、いつもの 400 にする。
fn parse_body<T: DeserializeOwned>(body: &Bytes) -> AppResult<T> {
    serde_json::from_slice(body)
        .map_err(|_| AppError::BadRequest("リクエストの形が正しくありません".to_owned()))
}

fn known_target(target: &str) -> AppResult<()> {
    if GameServerService::is_known_target(target) {
        Ok(())
    } else {
        Err(AppError::NotFound)
    }
}

fn ok(message: String) -> Json<Value> {
    Json(json!({ "success": true, "message": message }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SwitchWorldBody {
    #[serde(default)]
    world: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateBody {
    #[serde(default)]
    admin_password: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateWorldBody {
    #[serde(default)]
    world: String,
    #[serde(default)]
    seed: String,
    #[serde(default)]
    difficulty: String,
    #[serde(default)]
    hardcore: bool,
    #[serde(default)]
    gamemode: String,
    #[serde(default)]
    admin_password: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteWorldBody {
    #[serde(default)]
    world: String,
    #[serde(default)]
    admin_password: String,
}

/// GET /api/v1/servers
pub async fn list(_: SitePass, State(state): State<AppState>) -> AppResult<Json<Value>> {
    Ok(Json(state.game_servers.status(state.clock.now()).await?))
}

/// POST /api/v1/servers/{target}/start
pub async fn start(
    _: SitePass,
    State(state): State<AppState>,
    Path(target): Path<String>,
) -> AppResult<Json<Value>> {
    if !GameServerService::is_known_target(&target) {
        return Err(AppError::NotFound);
    }
    let message = state.game_servers.start(&target, state.clock.now()).await?;
    Ok(Json(json!({ "success": true, "message": message })))
}

/// POST /api/v1/servers/{target}/stop（停止する相手はサーバー側でタグから探す。ボディは読まない）
pub async fn stop(
    _: SitePass,
    State(state): State<AppState>,
    Path(target): Path<String>,
) -> AppResult<Json<Value>> {
    if !GameServerService::is_known_target(&target) {
        return Err(AppError::NotFound);
    }
    let message = state.game_servers.stop(&target).await?;
    Ok(Json(json!({ "success": true, "message": message })))
}

/// POST /api/v1/servers/{target}/world {"world"}（合言葉だけ。停止中だけ）
pub async fn switch_world(
    _: SitePass,
    State(state): State<AppState>,
    Path(target): Path<String>,
    body: Bytes,
) -> AppResult<Json<Value>> {
    known_target(&target)?;
    let b: SwitchWorldBody = parse_body(&body)?;
    let message = state
        .game_servers
        .switch_world(&target, &b.world, state.clock.now())
        .await?;
    Ok(ok(message))
}

/// POST /api/v1/servers/{target}/update {"adminPassword"}（管理者。停止中だけ）
pub async fn update(
    _: SitePass,
    State(state): State<AppState>,
    Path(target): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> AppResult<Json<Value>> {
    known_target(&target)?;
    let b: UpdateBody = parse_body(&body)?;
    require_admin(&state, &headers, &b.admin_password).await?;
    let message = state
        .game_servers
        .update(&target, state.clock.now())
        .await?;
    Ok(ok(message))
}

/// POST /api/v1/servers/{target}/world/create（管理者。停止中だけ）
pub async fn create_world(
    _: SitePass,
    State(state): State<AppState>,
    Path(target): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> AppResult<Json<Value>> {
    known_target(&target)?;
    let b: CreateWorldBody = parse_body(&body)?;
    // 管理者でない人に検証の細かい文面を返さないよう、パスワードを先に確かめる
    require_admin(&state, &headers, &b.admin_password).await?;
    let new = NewWorld::parse(&b.world, &b.seed, &b.difficulty, b.hardcore, &b.gamemode)?;
    let message = state
        .game_servers
        .create_world(&target, &new, state.clock.now())
        .await?;
    Ok(ok(message))
}

/// POST /api/v1/servers/{target}/world/delete {"world","adminPassword"}（管理者。起動はしない）
pub async fn delete_world(
    _: SitePass,
    State(state): State<AppState>,
    Path(target): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> AppResult<Json<Value>> {
    known_target(&target)?;
    let b: DeleteWorldBody = parse_body(&body)?;
    require_admin(&state, &headers, &b.admin_password).await?;
    let message = state.game_servers.delete_world(&target, &b.world).await?;
    Ok(ok(message))
}
