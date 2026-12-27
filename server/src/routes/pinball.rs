//! /api/v1/pinball/scores（アーケード 3 文字イニシャル共有ランキング）。
//!
//! サイト合言葉ミドルウェア配下に置き、Discord ログイン有無を問わず 3 文字イニシャルで
//! 登録・閲覧できる。ログイン中なら `user_id` を紐付けるが、応答には `initials` だけを出す。
//! アカウント削除時は `ON DELETE SET NULL` で匿名スコアとして残る。

use axum::Json;
use axum::body::Bytes;
use axum::extract::rejection::QueryRejection;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::auth::session::MaybeUser;
use crate::error::{AppError, AppResult};
use crate::middleware::rate_limit::client_ip;
use crate::state::AppState;

pub const DEFAULT_LIMIT: i64 = 20;
pub const MIN_LIMIT: i64 = 1;
pub const MAX_LIMIT: i64 = 50;

pub const MIN_SCORE: i64 = 1;
pub const MAX_SCORE: i64 = 999_999_999;
pub const MIN_RANK_LEVEL: i64 = 1;
pub const MAX_RANK_LEVEL: i64 = 9;
pub const MIN_MISSIONS_COMPLETED: i64 = 0;
pub const MAX_MISSIONS_COMPLETED: i64 = 500;
pub const MIN_PLAY_DURATION_SEC: i64 = 1;
pub const MAX_PLAY_DURATION_SEC: i64 = 86_400;

#[derive(Deserialize)]
pub struct ListParams {
    limit: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateScoreBody {
    initials: Option<String>,
    score: Option<i64>,
    rank_level: Option<i64>,
    missions_completed: Option<i64>,
    play_duration_sec: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScoreEntry {
    pub id: i64,
    pub rank: i64,
    pub initials: String,
    pub score: i64,
    pub rank_level: i64,
    pub missions_completed: i64,
    pub play_duration_sec: i64,
    pub created_at: i64,
}

type ScoreRow = (i64, String, i64, i64, i64, i64, i64);

/// GET /api/v1/pinball/scores?limit=20
pub async fn list(
    State(state): State<AppState>,
    params: Result<Query<ListParams>, QueryRejection>,
) -> AppResult<Response> {
    let limit = match params {
        Ok(Query(p)) => p.limit.unwrap_or(DEFAULT_LIMIT).clamp(MIN_LIMIT, MAX_LIMIT),
        Err(_) => DEFAULT_LIMIT,
    };

    let rows: Vec<ScoreRow> = sqlx::query_as(
        "SELECT id, initials, score, rank_level, missions_completed, play_duration_sec, created_at
           FROM pinball_scores
          ORDER BY score DESC, created_at ASC, id ASC
          LIMIT ?",
    )
    .bind(limit)
    .fetch_all(&state.db)
    .await?;

    let total_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM pinball_scores")
        .fetch_one(&state.db)
        .await?;

    let scores: Vec<ScoreEntry> = rows
        .into_iter()
        .enumerate()
        .map(
            |(
                idx,
                (
                    id,
                    initials,
                    score,
                    rank_level,
                    missions_completed,
                    play_duration_sec,
                    created_at,
                ),
            )| {
                ScoreEntry {
                    id,
                    rank: (idx as i64) + 1,
                    initials,
                    score,
                    rank_level,
                    missions_completed,
                    play_duration_sec,
                    created_at,
                }
            },
        )
        .collect();

    Ok(Json(json!({
        "scores": scores,
        "totalCount": total_count,
    }))
    .into_response())
}

/// POST /api/v1/pinball/scores
pub async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
    MaybeUser(user): MaybeUser,
    body: Bytes,
) -> AppResult<Response> {
    let now = state.clock.now();
    let ip = client_ip(&headers);
    if state.pinball_score_limiter.is_blocked(&ip, now) {
        return Err(AppError::TooManyRequests);
    }

    // 形の違う本文でも axum 独自の英語文面を出さないよう、Bytes から自前で解釈する
    let parsed: CreateScoreBody = serde_json::from_slice(&body)
        .map_err(|_| AppError::BadRequest("リクエストの形式が正しくありません".to_owned()))?;

    let initials = normalize_initials(parsed.initials.as_deref().unwrap_or(""))?;
    let score = validate_range(parsed.score, MIN_SCORE, MAX_SCORE, "スコア")?;
    let rank_level = validate_range(parsed.rank_level, MIN_RANK_LEVEL, MAX_RANK_LEVEL, "階級")?;
    let missions_completed = validate_range(
        parsed.missions_completed,
        MIN_MISSIONS_COMPLETED,
        MAX_MISSIONS_COMPLETED,
        "達成ミッション数",
    )?;
    let play_duration_sec = validate_range(
        parsed.play_duration_sec,
        MIN_PLAY_DURATION_SEC,
        MAX_PLAY_DURATION_SEC,
        "プレイ時間",
    )?;

    let user_id = user.map(|u| u.user_id);
    let result = sqlx::query(
        "INSERT INTO pinball_scores
           (initials, user_id, score, rank_level, missions_completed, play_duration_sec, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&initials)
    .bind(user_id)
    .bind(score)
    .bind(rank_level)
    .bind(missions_completed)
    .bind(play_duration_sec)
    .bind(now)
    .execute(&state.db)
    .await?;

    let id = result.last_insert_rowid();
    state.pinball_score_limiter.record(&ip, now);

    let rank: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) + 1
           FROM pinball_scores
          WHERE score > ?
             OR (score = ? AND (created_at < ? OR (created_at = ? AND id < ?)))",
    )
    .bind(score)
    .bind(score)
    .bind(now)
    .bind(now)
    .bind(id)
    .fetch_one(&state.db)
    .await?;

    let entry = ScoreEntry {
        id,
        rank,
        initials,
        score,
        rank_level,
        missions_completed,
        play_duration_sec,
        created_at: now,
    };

    Ok((
        StatusCode::CREATED,
        Json(json!({
            "success": true,
            "entry": entry,
            "isTop20": rank <= 20,
        })),
    )
        .into_response())
}

fn normalize_initials(raw: &str) -> AppResult<String> {
    let trimmed = raw.trim().to_ascii_uppercase();
    if trimmed.len() != 3 || !trimmed.bytes().all(|b| b.is_ascii_uppercase()) {
        return Err(AppError::BadRequest(
            "イニシャルはアルファベット3文字で入力してください".to_owned(),
        ));
    }
    Ok(trimmed)
}

fn validate_range(value: Option<i64>, min: i64, max: i64, label: &str) -> AppResult<i64> {
    match value {
        Some(v) if (min..=max).contains(&v) => Ok(v),
        _ => Err(AppError::BadRequest(format!(
            "{label}は {min}〜{max} の整数で指定してください"
        ))),
    }
}
