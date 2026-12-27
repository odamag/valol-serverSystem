import assert from 'node:assert/strict';
import test from 'node:test';
import { createRng } from '../../_shared/core/rng.js';
import { makeConfig } from '../src/config.js';
import { createPinballEngine } from '../src/core/engine.js';
import { stepPhysics } from '../src/core/physics.js';
import { buildTableData } from '../src/core/tableData.js';

function makeTestHarness(seed = 101) {
  const events = [];
  const engine = createPinballEngine({ seed, onEvent: (e) => events.push(e) });
  engine.startNewGame(seed);
  const state = engine._getState();
  state.ballSaveTimer = 0;
  state.gravityWellTimer = 0;
  return { engine, state, table: engine.table, cfg: engine.config, events };
}

test('高速ボールが外壁を貫通しない', () => {
  const { state, table, cfg } = makeTestHarness();
  const rng = createRng(1);
  state.balls = [
    {
      id: 1,
      x: 100,
      y: 500,
      vx: -2500,
      vy: 0,
      r: cfg.table.ballRadius,
      layer: 0,
      inPlunger: false,
      launched: true,
      held: false,
      reenterCooldown: 0,
      stuckTimer: 0,
      sensorState: {},
      trail: [],
    },
  ];

  for (let i = 0; i < 30; i++) {
    stepPhysics(state, table, {}, 1 / 60, cfg, rng, () => {});
  }
  const b = state.balls[0];
  assert.ok(b.x >= cfg.table.leftWall + b.r - 1, `ball escaped left wall: x=${b.x}`);
});

test('左フリッパー押下でボールを上向きに打ち出し、付け根と先端で角度が変わる', () => {
  function strikeAt(offsetX) {
    const { state, table, cfg } = makeTestHarness();
    const rng = createRng(2);
    state.balls = [
      {
        id: 1,
        x: table.flippers[0].pivotX + offsetX,
        y: table.flippers[0].pivotY - 12,
        vx: 0,
        vy: 150,
        r: cfg.table.ballRadius,
        layer: 0,
        inPlunger: false,
        launched: true,
        held: false,
        reenterCooldown: 0,
        stuckTimer: 0,
        sensorState: {},
        trail: [],
      },
    ];
    for (let i = 0; i < 6; i++) {
      stepPhysics(state, table, { leftFlipper: true }, 1 / 60, cfg, rng, () => {});
    }
    return state.balls[0];
  }

  const baseShot = strikeAt(24);
  const tipShot = strikeAt(76);
  assert.ok(baseShot.vy < -300, `baseShot vy=${baseShot.vy}`);
  assert.ok(tipShot.vy < -300, `tipShot vy=${tipShot.vy}`);
  // 先端ほどスイング速度・横方向成分が大きく異なる
  assert.notEqual(
    Math.round(baseShot.vx / 20),
    Math.round(tipShot.vx / 20),
    `vx too similar: base=${baseShot.vx}, tip=${tipShot.vx}`,
  );
});

test('右フリッパー押下でボールを上向きに打ち出す', () => {
  const { state, table, cfg } = makeTestHarness();
  const rng = createRng(3);
  state.balls = [
    {
      id: 1,
      x: table.flippers[1].pivotX - 58,
      y: table.flippers[1].pivotY - 10,
      vx: 0,
      vy: 160,
      r: cfg.table.ballRadius,
      layer: 0,
      inPlunger: false,
      launched: true,
      held: false,
      reenterCooldown: 0,
      stuckTimer: 0,
      sensorState: {},
      trail: [],
    },
  ];
  for (let i = 0; i < 6; i++) {
    stepPhysics(state, table, { rightFlipper: true }, 1 / 60, cfg, rng, () => {});
  }
  assert.ok(state.balls[0].vy < -300, `right flipper vy=${state.balls[0].vy}`);
});

test('上げっぱなしのフリッパーとインレーンの間でトラップできる', () => {
  const { state, table, cfg } = makeTestHarness();
  const rng = createRng(4);
  state.flippers.left.angle = table.flippers[0].activeAngle;
  state.flippers.left.omega = 0;
  state.balls = [
    {
      id: 1,
      x: table.flippers[0].pivotX + 26,
      y: table.flippers[0].pivotY - 34,
      vx: -30,
      vy: 10,
      r: cfg.table.ballRadius,
      layer: 0,
      inPlunger: false,
      launched: true,
      held: false,
      reenterCooldown: 0,
      stuckTimer: 0,
      sensorState: {},
      trail: [],
    },
  ];
  // 上げっぱなしで 1 秒間進めてもドレインせず低速で留まる
  for (let i = 0; i < 60; i++) {
    stepPhysics(state, table, { leftFlipper: true }, 1 / 60, cfg, rng, () => {});
  }
  const b = state.balls[0];
  assert.ok(b.y < 900 && b.y > 760, `trapped ball y=${b.y}`);
  assert.ok(Math.hypot(b.vx, b.vy) < 180, `trapped ball speed=${Math.hypot(b.vx, b.vy)}`);
});

test('ワンウェイゲートは許可方向のみ透過し逆方向を反射する', () => {
  const cfg = makeConfig();
  const table = buildTableData();
  const rng = createRng(5);

  const mkBall = (x, vx) => ({
    balls: [
      {
        id: 1,
        x,
        y: 150,
        vx,
        vy: 0,
        r: cfg.table.ballRadius,
        layer: 0,
        inPlunger: false,
        launched: true,
        held: false,
        reenterCooldown: 0,
        stuckTimer: 0,
        sensorState: {},
        trail: [],
      },
    ],
    flippers: { left: { angle: 0.4, omega: 0 }, right: { angle: 2.7, omega: 0 } },
    bumperCooldowns: {},
    slingCooldowns: {},
    targetCooldowns: {},
    kickbackCooldown: 0,
    dropTargetsActive: [true, true, true],
    tilted: false,
    gravityWellTimer: 0,
    ballSaveTimer: 0,
    kickbackActive: false,
  });

  // 右→左（許可）
  const passState = mkBall(558, -500);
  for (let i = 0; i < 10; i++) stepPhysics(passState, table, {}, 1 / 60, cfg, rng, () => {});
  assert.ok(passState.balls[0].x < 520, `expected pass left, got x=${passState.balls[0].x}`);

  // 左→右（逆流ブロック）
  const blockState = mkBall(518, 500);
  for (let i = 0; i < 10; i++) stepPhysics(blockState, table, {}, 1 / 60, cfg, rng, () => {});
  assert.ok(blockState.balls[0].x < 540, `expected block at 540, got x=${blockState.balls[0].x}`);
  assert.ok(blockState.balls[0].vx < 0, `expected bounce left, got vx=${blockState.balls[0].vx}`);
});

test('アタックバンパーは最小反発速度以上で弾き返しイベントを発火する', () => {
  const { state, table, cfg, events } = makeTestHarness();
  const rng = createRng(6);
  const bump = table.bumpers[0];
  state.balls = [
    {
      id: 1,
      x: bump.x,
      y: bump.y - bump.r - cfg.table.ballRadius - 2,
      vx: 0,
      vy: 200,
      r: cfg.table.ballRadius,
      layer: 0,
      inPlunger: false,
      launched: true,
      held: false,
      reenterCooldown: 0,
      stuckTimer: 0,
      sensorState: {},
      trail: [],
    },
  ];
  stepPhysics(state, table, {}, 1 / 60, cfg, rng, (e) => events.push(e));
  assert.ok(events.some((e) => e.type === 'bumper'));
  assert.ok(state.balls[0].vy <= -cfg.bumper.minBounceSpeed * 0.9);
});

test('ハイパースペースランプへ高速突入すると layer 0 -> 1 -> 0 で完走し、低速なら安全にロールバックする', () => {
  // 高速完走
  const h1 = makeTestHarness(7);
  const rng1 = createRng(7);
  h1.state.balls = [
    {
      id: 1,
      x: 106,
      y: 238,
      vx: 0,
      vy: -900,
      r: h1.cfg.table.ballRadius,
      layer: 0,
      inPlunger: false,
      launched: true,
      held: false,
      reenterCooldown: 0,
      stuckTimer: 0,
      sensorState: {},
      trail: [],
    },
  ];
  let entered = false;
  let completed = false;
  for (let i = 0; i < 240; i++) {
    stepPhysics(h1.state, h1.table, {}, 1 / 60, h1.cfg, rng1, (e) => {
      if (e.type === 'ramp_enter') entered = true;
      if (e.type === 'ramp_complete') completed = true;
    });
    if (completed) break;
  }
  assert.ok(entered, 'should enter ramp layer 1');
  assert.ok(completed, 'should complete ramp and return to layer 0');
  assert.equal(h1.state.balls[0].layer, 0);

  // 低速ロールバック
  const h2 = makeTestHarness(8);
  const rng2 = createRng(8);
  h2.state.balls = [
    {
      id: 1,
      x: 106,
      y: 245,
      vx: 0,
      vy: 180,
      r: h2.cfg.table.ballRadius,
      layer: 1,
      inPlunger: false,
      launched: true,
      held: false,
      reenterCooldown: 0,
      stuckTimer: 0,
      sensorState: {},
      trail: [],
    },
  ];
  let rolledBack = false;
  for (let i = 0; i < 30; i++) {
    stepPhysics(h2.state, h2.table, {}, 1 / 60, h2.cfg, rng2, (e) => {
      if (e.type === 'ramp_rollback') rolledBack = true;
    });
  }
  assert.ok(rolledBack, 'low speed ramp ball should rollback to layer 0');
  assert.equal(h2.state.balls[0].layer, 0);
});
