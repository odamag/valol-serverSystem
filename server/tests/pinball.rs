//! ピンボール共有ランキング（GET/POST /api/v1/pinball/scores）の結合テスト。

mod common;

use axum::http::StatusCode;
use serde_json::json;
use tower::ServiceExt;

use common::{body_json, create_user, json_request, login_cookie, site_pass_cookie, test_state};
use serversystem::build_app;

fn score_body(
    initials: &str,
    score: i64,
    rank_level: i64,
    missions_completed: i64,
    play_duration_sec: i64,
) -> serde_json::Value {
    json!({
        "initials": initials,
        "score": score,
        "rankLevel": rank_level,
        "missionsCompleted": missions_completed,
        "playDurationSec": play_duration_sec,
    })
}

#[tokio::test]
async fn empty_leaderboard_and_site_gate() {
    let (state, _) = test_state().await;
    let pass = site_pass_cookie(&state).await;
    let app = build_app(state);

    // 合言葉なしは 401
    let res = app
        .clone()
        .oneshot(json_request("GET", "/api/v1/pinball/scores", &[], None))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

    let res = app
        .clone()
        .oneshot(json_request(
            "POST",
            "/api/v1/pinball/scores",
            &[],
            Some(score_body("AAA", 10_000, 1, 0, 60)),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

    // 合言葉ありで空一覧
    let res = app
        .oneshot(json_request(
            "GET",
            "/api/v1/pinball/scores",
            &[&pass],
            None,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(
        body_json(res).await,
        json!({ "scores": [], "totalCount": 0 })
    );
}

#[tokio::test]
async fn arcade_ordering_normalization_and_top20_flag() {
    let (state, clock) = test_state().await;
    let pass = site_pass_cookie(&state).await;
    let app = build_app(state);

    // 20 件を 1000〜20000 で登録（同イニシャル複数件も含む）
    for i in 1..=20_i64 {
        clock.advance(1);
        let res = app
            .clone()
            .oneshot(json_request(
                "POST",
                "/api/v1/pinball/scores",
                &[&pass],
                Some(score_body("ace", i * 1_000, 2, 1, 90)),
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::CREATED);
        let body = body_json(res).await;
        assert_eq!(body["entry"]["initials"], json!("ACE"));
        assert_eq!(body["isTop20"], json!(true));
    }

    // 同点 20000 は先着順で 2 位になる
    clock.advance(1);
    let res = app
        .clone()
        .oneshot(json_request(
            "POST",
            "/api/v1/pinball/scores",
            &[&pass],
            Some(score_body(" bob ", 20_000, 3, 2, 120)),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::CREATED);
    let body = body_json(res).await;
    assert_eq!(body["entry"]["initials"], json!("BOB"));
    assert_eq!(body["entry"]["rank"], json!(2));
    assert_eq!(body["isTop20"], json!(true));

    // 500 点は 22 位で isTop20 = false
    clock.advance(1);
    let res = app
        .clone()
        .oneshot(json_request(
            "POST",
            "/api/v1/pinball/scores",
            &[&pass],
            Some(score_body("ZZZ", 500, 1, 0, 30)),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::CREATED);
    let body = body_json(res).await;
    assert_eq!(body["entry"]["rank"], json!(22));
    assert_eq!(body["isTop20"], json!(false));

    // limit 指定・並び順検証
    let res = app
        .oneshot(json_request(
            "GET",
            "/api/v1/pinball/scores?limit=3",
            &[&pass],
            None,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let list = body_json(res).await;
    assert_eq!(list["totalCount"], json!(22));
    let arr = list["scores"].as_array().unwrap();
    assert_eq!(arr.len(), 3);
    assert_eq!(arr[0]["rank"], json!(1));
    assert_eq!(arr[0]["initials"], json!("ACE"));
    assert_eq!(arr[0]["score"], json!(20_000));
    assert_eq!(arr[1]["rank"], json!(2));
    assert_eq!(arr[1]["initials"], json!("BOB"));
    assert_eq!(arr[1]["score"], json!(20_000));
    assert_eq!(arr[2]["rank"], json!(3));
    assert_eq!(arr[2]["score"], json!(19_000));
}

#[tokio::test]
async fn validation_rejects_invalid_inputs() {
    let (state, _) = test_state().await;
    let pass = site_pass_cookie(&state).await;
    let app = build_app(state);

    let invalid_bodies = vec![
        score_body("", 1000, 1, 0, 10),
        score_body("AB", 1000, 1, 0, 10),
        score_body("ABCD", 1000, 1, 0, 10),
        score_body("A1C", 1000, 1, 0, 10),
        score_body("あいう", 1000, 1, 0, 10),
        score_body("AAA", 0, 1, 0, 10),
        score_body("AAA", -100, 1, 0, 10),
        score_body("AAA", 1_000_000_000, 1, 0, 10),
        score_body("AAA", 1000, 0, 0, 10),
        score_body("AAA", 1000, 10, 0, 10),
        score_body("AAA", 1000, 1, -1, 10),
        score_body("AAA", 1000, 1, 501, 10),
        score_body("AAA", 1000, 1, 0, 0),
        score_body("AAA", 1000, 1, 0, 86_401),
    ];

    for body in invalid_bodies {
        let res = app
            .clone()
            .oneshot(json_request(
                "POST",
                "/api/v1/pinball/scores",
                &[&pass],
                Some(body.clone()),
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST, "body={body}");
        assert_eq!(body_json(res).await["success"], json!(false));
    }

    // 壊れた JSON 本文も 400 日本語
    let req = axum::http::Request::builder()
        .method("POST")
        .uri("/api/v1/pinball/scores")
        .header("origin", common::TEST_ORIGIN)
        .header("cookie", &pass)
        .header("content-type", "application/json")
        .body(axum::body::Body::from("{broken"))
        .unwrap();
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(res).await["message"],
        json!("リクエストの形式が正しくありません")
    );
}

#[tokio::test]
async fn rate_limits_31st_submission() {
    let (state, _) = test_state().await;
    let pass = site_pass_cookie(&state).await;
    let app = build_app(state);

    for _ in 0..30 {
        let res = app
            .clone()
            .oneshot(json_request(
                "POST",
                "/api/v1/pinball/scores",
                &[&pass],
                Some(score_body("SPD", 5000, 1, 0, 20)),
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::CREATED);
    }

    let res = app
        .oneshot(json_request(
            "POST",
            "/api/v1/pinball/scores",
            &[&pass],
            Some(score_body("SPD", 5000, 1, 0, 20)),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn account_deletion_keeps_anonymous_score() {
    let (state, _) = test_state().await;
    let pass = site_pass_cookie(&state).await;
    let uid = create_user(&state, "123456", "Alice").await;
    let sid = login_cookie(&state, uid).await;
    let db = state.db.clone();
    let app = build_app(state);

    let res = app
        .clone()
        .oneshot(json_request(
            "POST",
            "/api/v1/pinball/scores",
            &[&pass, &sid],
            Some(score_body("ALI", 123_456, 4, 5, 300)),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::CREATED);

    let linked: Option<i64> = sqlx::query_scalar("SELECT user_id FROM pinball_scores LIMIT 1")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(linked, Some(uid));

    let res = app
        .clone()
        .oneshot(json_request("DELETE", "/api/v1/me", &[&pass, &sid], None))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    let row: (Option<i64>, String, i64) =
        sqlx::query_as("SELECT user_id, initials, score FROM pinball_scores LIMIT 1")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(row, (None, "ALI".to_owned(), 123_456));
}
