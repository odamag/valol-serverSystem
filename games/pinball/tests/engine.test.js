import assert from 'node:assert/strict';
import test from 'node:test';
import { createPinballEngine } from '../src/core/engine.js';

test('プランジャー長押し→リリースでボールが上部アーチを抜けて盤面へ入る', () => {
  const events = [];
  const engine = createPinballEngine({ seed: 2026, onEvent: (e) => events.push(e) });
  engine.startNewGame(2026);

  assert.equal(engine.getSnapshot().ballWaitingLaunch, true);

  // 0.8秒チャージ
  for (let i = 0; i < 48; i++) {
    engine.step(1 / 60, { plungerHeld: true });
  }
  assert.ok(engine.getSnapshot().plungerCharge > 0.55);

  // リリースして 3 秒進める
  for (let i = 0; i < 180; i++) {
    engine.step(1 / 60, { plungerHeld: false });
  }

  assert.ok(events.some((e) => e.type === 'plunger_launch'));
  assert.ok(events.some((e) => e.type === 'ball_entered_play'), 'ball should clear top arch into playfield');
  assert.equal(engine.getSnapshot().ballWaitingLaunch, false);
});

test('左右フリッパー立ち上がりで上部リエントリ点灯位置がローテーションする', () => {
  const engine = createPinballEngine({ seed: 7 });
  engine.startNewGame(7);
  const state = engine._getState();
  state.reentryLit = [true, false, false];

  // 右フリッパー押下で右シフト
  engine.step(1 / 60, { rightFlipper: true });
  assert.deepEqual(engine.getSnapshot().reentryLit, [false, true, false]);
  // 押しっぱなしでは変化しない
  engine.step(1 / 60, { rightFlipper: true });
  assert.deepEqual(engine.getSnapshot().reentryLit, [false, true, false]);
  // 離して左フリッパー押下で左シフト
  engine.step(1 / 60, { rightFlipper: false, leftFlipper: true });
  assert.deepEqual(engine.getSnapshot().reentryLit, [true, false, false]);
});

test('ナッジ連打で TILT が発動し、次のボールで自動解除される', () => {
  const events = [];
  const engine = createPinballEngine({ seed: 9, onEvent: (e) => events.push(e) });
  engine.startNewGame(9);
  const state = engine._getState();
  state.balls[0].inPlunger = false;
  state.balls[0].launched = true;
  state.balls[0].x = 279;
  state.balls[0].y = 500;

  // 3 回連続ナッジで tiltThreshold=100 到達
  for (let i = 0; i < 3; i++) {
    engine.step(1 / 60, { nudgeLeft: true });
    for (let k = 0; k < 12; k++) engine.step(1 / 60, { nudgeLeft: false });
  }

  assert.equal(engine.getSnapshot().tilted, true);
  assert.ok(events.some((e) => e.type === 'tilt'));

  // ボールを落とすと次球になり TILT 解除
  state.balls[0].y = 1060;
  engine.step(1 / 60, {});
  assert.equal(engine.getSnapshot().ballNumber, 2);
  assert.equal(engine.getSnapshot().tilted, false);
});

test('3球落下でゲームオーバーに到達し game_over イベントを発火する', () => {
  const events = [];
  const engine = createPinballEngine({ seed: 99, onEvent: (e) => events.push(e) });
  engine.startNewGame(99);

  for (let ball = 1; ball <= 3; ball++) {
    const state = engine._getState();
    state.balls[0].inPlunger = false;
    state.balls[0].launched = true;
    state.balls[0].x = 279;
    state.balls[0].y = 1060;
    engine.step(1 / 60, {});
  }

  assert.equal(engine.getSnapshot().phase, 'gameover');
  const go = events.find((e) => e.type === 'game_over');
  assert.ok(go, 'should emit game_over');
  assert.equal(go.rankLevel, 1);
  assert.ok(go.playDurationSec >= 1);
});

test('ポーズ中は物理と時間が進まない', () => {
  const engine = createPinballEngine({ seed: 1 });
  engine.startNewGame(1);
  engine.step(1 / 60, {});
  const t0 = engine.getSnapshot().playTimeSec;
  engine.togglePause();
  assert.equal(engine.getSnapshot().phase, 'paused');
  engine.step(1 / 60, { plungerHeld: true });
  assert.equal(engine.getSnapshot().playTimeSec, t0);
  engine.togglePause();
  assert.equal(engine.getSnapshot().phase, 'playing');
});

test('弱〜中パワー発射は上部リエントリまたはバンパーへ入り左端へ抜けない', () => {
  for (const charge of [0.25, 0.45]) {
    const events = [];
    const engine = createPinballEngine({ seed: 100, onEvent: (e) => events.push(e) });
    engine.startNewGame(100);
    engine.step(1 / 60, { plungerManualCharge: charge });
    engine.step(1 / 60, { plungerManualCharge: null });

    let hitTopTarget = false;
    let enteredFuelEarly = false;
    for (let i = 0; i < 200; i++) {
      engine.step(1 / 60, {});
      if (
        !hitTopTarget &&
        events.some(
          (e) =>
            (e.type === 'rollover' && e.kind === 'reentry') ||
            e.type === 'bumper' ||
            e.type === 'hole_enter',
        )
      ) {
        hitTopTarget = true;
      }
      if (!hitTopTarget && events.some((e) => e.type === 'rollover' && e.kind === 'fuel')) {
        enteredFuelEarly = true;
      }
      if (hitTopTarget) break;
    }
    assert.ok(hitTopTarget, `charge=${charge} should hit reentry, bumper, or hole`);
    assert.equal(enteredFuelEarly, false, `charge=${charge} should not fly straight into left fuel lane`);
  }
});

test('フルパワー発射は左端ディフレクターで中央側へ弾き出され直落ちしない', () => {
  const engine = createPinballEngine({ seed: 100 });
  engine.startNewGame(100);
  engine.step(1 / 60, { plungerManualCharge: 1.0 });
  engine.step(1 / 60, { plungerManualCharge: null });

  let passedDeflectorY = false;
  let deflectedCenter = false;
  let drainedWithoutDeflect = false;
  for (let i = 0; i < 240; i++) {
    engine.step(1 / 60, {});
    const snap = engine.getSnapshot();
    const b = snap.balls[0];
    if (!b || snap.ballNumber > 1) {
      if (!deflectedCenter) drainedWithoutDeflect = true;
      break;
    }
    if (b.x < 100 && b.y >= 520) passedDeflectorY = true;
    if (passedDeflectorY && b.x >= 95 && b.y < 850) {
      deflectedCenter = true;
      break;
    }
  }
  assert.equal(drainedWithoutDeflect, false, 'full power shot must not drain straight down left outlane');
  assert.ok(deflectedCenter, 'full power shot should bounce inward past x >= 95 via left deflector');
});

test('プランジャー長押しを続けるとゲージが1.0で折り返して往復する', () => {
  const engine = createPinballEngine({ seed: 5 });
  engine.startNewGame(5);

  let maxCharge = 0;
  for (let i = 0; i < 90; i++) {
    engine.step(1 / 60, { plungerHeld: true });
    maxCharge = Math.max(maxCharge, engine.getSnapshot().plungerCharge);
  }
  assert.equal(maxCharge, 1);

  const afterPeak = engine.getSnapshot().plungerCharge;
  assert.ok(afterPeak < 1, `expected charge to oscillate back down after peak, got ${afterPeak}`);

  // さらに押し続けると下限で再び上向きへ折り返す
  let minAfterPeak = afterPeak;
  for (let i = 0; i < 120; i++) {
    engine.step(1 / 60, { plungerHeld: true });
    minAfterPeak = Math.min(minAfterPeak, engine.getSnapshot().plungerCharge);
  }
  assert.ok(minAfterPeak <= engine.config.plunger.minOscillateCharge + 0.02);
  assert.ok(engine.getSnapshot().plungerCharge > minAfterPeak);
});

test('プランジャー内で失速して底へ戻ったボールは詰まらず再装填される', () => {
  const engine = createPinballEngine({ seed: 11 });
  engine.startNewGame(11);
  const state = engine._getState();
  state.balls[0].launched = true;
  state.balls[0].x = 562;
  state.balls[0].y = 890;
  state.balls[0].vy = 200;

  for (let i = 0; i < 10; i++) engine.step(1 / 60, {});
  const snap = engine.getSnapshot();
  assert.equal(snap.ballWaitingLaunch, true);
  assert.equal(snap.balls[0].y, engine.config.plunger.restY);
  assert.equal(snap.balls[0].vy, 0);
});

test('アウトレーン落下率が45%以下かつ詰まりが極小である（60シード回帰テスト）', () => {
  let leftOut = 0;
  let rightOut = 0;
  let total = 0;
  let stuckCount = 0;
  for (let seed = 1; seed <= 60; seed++) {
    let stuck = false;
    const e = createPinballEngine({
      seed,
      onEvent: (ev) => {
        if (ev.type === 'anti_stuck') stuck = true;
      },
    });
    e.startNewGame(seed);
    const st = e._getState();
    st.ballSaveTimer = 0;
    st.kickbackActive = false;
    const charge = 0.15 + ((seed * 37) % 85) / 100;
    e.step(1 / 60, { plungerManualCharge: charge });
    e.step(1 / 60, { plungerManualCharge: null });
    let lastXAt800 = null;
    for (let i = 0; i < 900; i++) {
      const b = e.getSnapshot().balls[0];
      if (!b) break;
      if (b.y > 740 && b.y < 820) lastXAt800 = b.x;
      const lf = b.x > 160 && b.x < 265 && b.y > 815 && b.y < 900;
      const rf = b.x > 293 && b.x < 398 && b.y > 815 && b.y < 900;
      e.step(1 / 60, { leftFlipper: lf, rightFlipper: rf });
      if (e.getSnapshot().ballNumber > 1) {
        total += 1;
        if (lastXAt800 !== null && lastXAt800 < 55) leftOut += 1;
        else if (lastXAt800 !== null && lastXAt800 > 503) rightOut += 1;
        break;
      }
    }
    if (stuck) stuckCount += 1;
  }
  const outlaneRatio = total > 0 ? (leftOut + rightOut) / total : 0;
  assert.ok(outlaneRatio <= 0.45, `outlaneRatio=${(outlaneRatio * 100).toFixed(1)}% (${leftOut}+${rightOut}/${total})`);
  assert.ok(stuckCount <= 1, `stuckCount=${stuckCount}`);
});

test('アウトレーンは封鎖されておらず斜め入射で通過できる', () => {
  // 左アウトレーン進入（ガードシールド先端 y=628 とポスト y=672 の間を狙う）
  const eL = createPinballEngine({ seed: 21 });
  eL.startNewGame(21);
  const bL = eL._getState().balls[0];
  bL.inPlunger = false;
  bL.launched = true;
  bL.x = 72;
  bL.y = 650;
  bL.vx = -450;
  bL.vy = 20;
  eL._getState().kickbackActive = false;
  let enteredLeft = false;
  for (let i = 0; i < 60; i++) {
    eL.step(1 / 60, {});
    const b = eL.getSnapshot().balls[0];
    if (b && b.x < 55 && b.y > 700 && b.y < 820) {
      enteredLeft = true;
      break;
    }
  }
  assert.ok(enteredLeft, 'ball should be able to pass through left outlane mouth');

  // 右アウトレーン進入
  const eR = createPinballEngine({ seed: 22 });
  eR.startNewGame(22);
  const bR = eR._getState().balls[0];
  bR.inPlunger = false;
  bR.launched = true;
  bR.x = 486;
  bR.y = 650;
  bR.vx = 450;
  bR.vy = 20;
  let enteredRight = false;
  for (let i = 0; i < 60; i++) {
    eR.step(1 / 60, {});
    const b = eR.getSnapshot().balls[0];
    if (b && b.x > 503 && b.y > 700 && b.y < 820) {
      enteredRight = true;
      break;
    }
  }
  assert.ok(enteredRight, 'ball should be able to pass through right outlane mouth');
});

test('左キックバックはどの横位置からでも打ち返し燃料レーン経由で中央側へ生還させる', () => {
  for (const startX of [32, 36, 41]) {
    const events = [];
    const e = createPinballEngine({ seed: 30, onEvent: (ev) => events.push(ev) });
    e.startNewGame(30);
    const st = e._getState();
    st.ballSaveTimer = 0;
    st.kickbackActive = true;
    const b = st.balls[0];
    b.inPlunger = false;
    b.launched = true;
    b.x = startX;
    b.y = 740;
    b.vx = 0;
    b.vy = 180;

    let rescuedCenter = false;
    for (let i = 0; i < 120; i++) {
      e.step(1 / 60, {});
      const cur = e.getSnapshot().balls[0];
      if (cur && cur.x >= 95 && cur.y < 750) {
        rescuedCenter = true;
        break;
      }
    }
    assert.ok(events.some((ev) => ev.type === 'kickback'), `kickback should trigger at x=${startX}`);
    assert.ok(rescuedCenter, `kickback shot should return to center play at x=${startX}`);
    assert.equal(e.getSnapshot().ballNumber, 1, `ball should not drain at x=${startX}`);
  }
});
