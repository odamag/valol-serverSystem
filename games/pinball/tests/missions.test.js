import assert from 'node:assert/strict';
import test from 'node:test';
import { createPinballEngine } from '../src/core/engine.js';

function createActiveEngine() {
  const events = [];
  const engine = createPinballEngine({ seed: 42, onEvent: (e) => events.push(e) });
  engine.startNewGame(42);
  const state = engine._getState();
  // ボールをプレイ中に設定（燃料消費が走る状態）
  state.balls[0].inPlunger = false;
  state.balls[0].launched = true;
  state.balls[0].x = 279;
  state.balls[0].y = 400;
  return { engine, state, events };
}

test('燃料消費・燃料レーン補給・燃料切れミッション中断が正しく動く', () => {
  const { engine, state, events } = createActiveEngine();
  // ミッション1を開始
  engine._emitPhysicsEvent({ type: 'hole_enter', kind: 'mission', id: 'mission_hole', x: 198, y: 222 });
  assert.equal(state.mission.active, true);

  // 20秒経過で燃料が減少する（ボールが落ちずに盤面に留まっている状態）
  for (let i = 0; i < 60 * 20; i++) {
    state.balls[0].x = 279;
    state.balls[0].y = 400;
    state.balls[0].vy = 0;
    engine.step(1 / 60, {});
  }
  assert.ok(state.fuel < 60, `fuel=${state.fuel}`);

  // 燃料レーンで回復
  const before = state.fuel;
  engine._emitPhysicsEvent({ type: 'rollover', kind: 'fuel', id: 'fuel_0', index: 0, x: 44, y: 360 });
  assert.ok(state.fuel > before);

  // 燃料枯渇でミッション中断
  state.fuel = 0.02;
  engine.step(1 / 60, {});
  assert.equal(state.fuel, 0);
  assert.equal(state.mission.active, false);
  assert.ok(events.some((e) => e.type === 'mission_aborted'));
});

test('ドロップターゲット全消しで燃料全回復＆ボーナス加点＆キックバック再点灯される', () => {
  const { engine, state, events } = createActiveEngine();
  state.fuel = 20;
  state.kickbackActive = false;
  for (let i = 0; i < 3; i++) {
    state.dropTargetsActive[i] = false;
    engine._emitPhysicsEvent({ type: 'drop_target', id: `drop_${i}`, index: i, x: 529, y: 450 });
  }
  assert.equal(state.fuel, engine.config.fuel.max);
  assert.equal(state.kickbackActive, true);
  assert.ok(events.some((e) => e.type === 'kickback_lit'));
  assert.ok(state.score >= 19_500);
});

test('ミッション選択→開始→達成→階級昇格とマルチボール報酬が動作する', () => {
  const { engine, state, events } = createActiveEngine();
  // ターゲット命中 → 武装 → もう一度命中で次ミッションへ切替
  engine._emitPhysicsEvent({ type: 'mission_target', id: 'mt0', index: 0, x: 130, y: 400 });
  assert.equal(state.mission.armed, true);
  assert.equal(state.mission.selectedIndex, 0);

  engine._emitPhysicsEvent({ type: 'mission_target', id: 'mt1', index: 1, x: 140, y: 430 });
  assert.equal(state.mission.selectedIndex, 1);

  // ミッション1 (target_practice) を開始して達成
  state.mission.selectedIndex = 0;
  engine._emitPhysicsEvent({ type: 'hole_enter', kind: 'mission', id: 'mission_hole', x: 198, y: 222 });
  assert.equal(state.mission.active, true);
  for (let i = 0; i < 3; i++) {
    engine._emitPhysicsEvent({ type: 'drop_target', id: `drop_${i}`, index: i, x: 529, y: 450 });
  }
  assert.equal(state.missionsCompleted, 1);
  assert.equal(state.bumpersLevel, 2); // 報酬 bumper_up

  // ミッション2 (launch_training) を開始して達成 → ENSIGN (rank 2) へ昇格
  state.mission.selectedIndex = 1;
  engine._emitPhysicsEvent({ type: 'hole_enter', kind: 'mission', id: 'mission_hole', x: 198, y: 222 });
  engine._emitPhysicsEvent({ type: 'ramp_complete', x: 476, y: 696 });
  engine._emitPhysicsEvent({ type: 'ramp_complete', x: 476, y: 696 });
  assert.equal(state.missionsCompleted, 2);
  assert.equal(state.rankLevel, 2);
  assert.ok(events.some((e) => e.type === 'rank_up' && e.rank.name === 'ENSIGN'));

  // ミッション6 (black_hole) 達成でマルチボール発動
  state.mission.selectedIndex = 5;
  engine._emitPhysicsEvent({ type: 'hole_enter', kind: 'mission', id: 'mission_hole', x: 198, y: 222 });
  for (let i = 0; i < 4; i++) {
    engine._emitPhysicsEvent({ type: 'hole_enter', kind: 'wormhole', id: 'wormhole_0', index: 0, x: 108, y: 545 });
  }
  assert.ok(state.balls.length >= 2, `expected multiball, got ${state.balls.length}`);
  assert.ok(events.some((e) => e.type === 'multiball'));
});

test('ハイパースペースランプの段階報酬が燃料→グラビティ→マルチボール→エクストラボールの順で発動する', () => {
  const { engine, state, events } = createActiveEngine();
  const initialRemaining = state.ballsRemaining;

  // 2回ごと × 4ステージ = 8回
  for (let i = 0; i < 8; i++) {
    engine._emitPhysicsEvent({ type: 'ramp_complete', x: 476, y: 696 });
  }
  const stages = events.filter((e) => e.type === 'hyperspace_reward').map((e) => e.stage);
  assert.deepEqual(stages, [1, 2, 3, 4]);
  assert.equal(state.ballsRemaining, initialRemaining + 1);
  assert.ok(state.balls.length >= 2);
  assert.ok(state.gravityWellTimer > 0);
});
