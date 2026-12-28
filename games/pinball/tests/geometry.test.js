import assert from 'node:assert/strict';
import test from 'node:test';
import { TABLE } from '../src/config.js';
import { buildTableData } from '../src/core/tableData.js';
import { distToSegment } from '../src/core/vec2.js';

const table = buildTableData();
const BALL_DIAM = TABLE.ballRadius * 2; // 26

test('全レーン幅がボール直径に対して十分な余裕を持つ', () => {
  const s = table.laneSpecs;
  assert.ok(s.plungerWidth >= BALL_DIAM + 14, `plungerWidth=${s.plungerWidth}`);
  assert.ok(s.reentryWidth >= BALL_DIAM + 20, `reentryWidth=${s.reentryWidth}`);
  assert.ok(s.fuelWidth >= BALL_DIAM + 20, `fuelWidth=${s.fuelWidth}`);
  assert.ok(s.leftOutlaneWidth >= BALL_DIAM + 8, `leftOutlaneWidth=${s.leftOutlaneWidth}`);
  assert.ok(s.leftInlaneWidth >= BALL_DIAM + 14, `leftInlaneWidth=${s.leftInlaneWidth}`);
  assert.ok(s.rightInlaneWidth >= BALL_DIAM + 14, `rightInlaneWidth=${s.rightInlaneWidth}`);
  assert.ok(s.rightOutlaneWidth >= BALL_DIAM + 8, `rightOutlaneWidth=${s.rightOutlaneWidth}`);
  assert.ok(s.leftOutlaneWidth < s.leftInlaneWidth, 'left outlane should be narrower than inlane');
  assert.ok(s.rightOutlaneWidth < s.rightInlaneWidth, 'right outlane should be narrower than inlane');
  assert.ok(s.outlaneMouthClear >= BALL_DIAM + 4, `outlaneMouthClear=${s.outlaneMouthClear}`);
  assert.ok(s.rampWidth >= BALL_DIAM + 16, `rampWidth=${s.rampWidth}`);
});

test('アタックバンパー同士の隙間がボール直径より広い', () => {
  for (let i = 0; i < table.bumpers.length; i++) {
    for (let j = i + 1; j < table.bumpers.length; j++) {
      const a = table.bumpers[i];
      const b = table.bumpers[j];
      const gap = Math.hypot(b.x - a.x, b.y - a.y) - a.r - b.r;
      assert.ok(gap >= BALL_DIAM + 16, `bumper ${i}-${j} gap=${gap.toFixed(1)}`);
    }
  }
});

test('左右フリッパー先端のギャップが適切でボールがすり抜けて落ちられる', () => {
  const left = table.flippers[0];
  const right = table.flippers[1];
  const lx = left.pivotX + Math.cos(left.restAngle) * left.length;
  const ly = left.pivotY + Math.sin(left.restAngle) * left.length;
  const rx = right.pivotX + Math.cos(right.restAngle) * right.length;
  const ry = right.pivotY + Math.sin(right.restAngle) * right.length;
  const gap = Math.hypot(rx - lx, ry - ly) - left.tipRadius - right.tipRadius;
  assert.ok(gap >= 42 && gap <= 58, `flipper gap=${gap.toFixed(1)}`);
});

test('インレーンガイドとスリングショット下端の間にボールが通れる隙間がある', () => {
  const leftGuide = table.walls.find((w) => w.kind === 'inlane_guide' && w.ax < 279);
  const rightGuide = table.walls.find((w) => w.kind === 'inlane_guide' && w.ax > 279);
  assert.ok(leftGuide && rightGuide);

  const lPt = table.slingshots[0].pts[2];
  const rPt = table.slingshots[1].pts[2];
  const lGap = distToSegment(lPt, { x: leftGuide.ax, y: leftGuide.ay }, { x: leftGuide.bx, y: leftGuide.by });
  const rGap = distToSegment(rPt, { x: rightGuide.ax, y: rightGuide.ay }, { x: rightGuide.bx, y: rightGuide.by });
  assert.ok(lGap >= BALL_DIAM + 10, `left sling-guide gap=${lGap.toFixed(1)}`);
  assert.ok(rGap >= BALL_DIAM + 10, `right sling-guide gap=${rGap.toFixed(1)}`);
});

test('プランジャー仕切り上部とアーチの隙間からボールが通過できる', () => {
  const gate = table.oneWayGates.find((g) => g.id === 'plunger_exit');
  assert.ok(gate);
  const gateHeight = Math.abs(gate.by - gate.ay);
  assert.ok(gateHeight >= BALL_DIAM * 3, `gateHeight=${gateHeight}`);
  assert.equal(gate.passNormal.x, -1);
});

test('ランプ高さ補間が入口0・中間ピーク・出口0に近い', () => {
  const start = table.rampCenterline[0];
  const mid = table.rampCenterline[Math.floor(table.rampCenterline.length / 2)];
  const end = table.rampCenterline[table.rampCenterline.length - 1];
  assert.ok(table.rampHeightAt(start.x, start.y) < 5);
  assert.ok(table.rampHeightAt(mid.x, mid.y) > 35);
  assert.ok(table.rampHeightAt(end.x, end.y) < 5);
});

test('左端ディフレクター・左右アウトレーンシールド先端の周囲に十分な隙間がある', () => {
  const tip = table.leftDeflector[1];
  assert.deepEqual(tip, { x: 54, y: 514 });

  const fuelDivider = table.walls.find((w) => w.kind === 'lane_divider' && w.ax === 70);
  assert.ok(fuelDivider);
  const fuelGap = distToSegment(
    tip,
    { x: fuelDivider.ax, y: fuelDivider.ay },
    { x: fuelDivider.bx, y: fuelDivider.by },
  );
  assert.ok(fuelGap >= BALL_DIAM + 16, `fuelGap=${fuelGap.toFixed(1)}`);

  const wh0 = table.holes.find((h) => h.id === 'wormhole_0');
  assert.ok(wh0);
  const whGap = Math.hypot(wh0.x - tip.x, wh0.y - tip.y) - wh0.r;
  assert.ok(whGap >= BALL_DIAM + 16, `whGap=${whGap.toFixed(1)}`);

  // 左右アウトレーン・ガードシールド先端 vs 丸ゴムポスト / スリングショット / ワームホール2
  const leftShieldTip = table.outlaneShields[0][1];
  const rightShieldTip = table.outlaneShields[1][1];
  assert.deepEqual(leftShieldTip, { x: 58, y: 628 });
  assert.deepEqual(rightShieldTip, { x: 500, y: 628 });

  const postL = table.posts[0];
  const postR = table.posts[1];
  assert.ok(Math.hypot(postL.x - leftShieldTip.x, postL.y - leftShieldTip.y) - postL.r >= BALL_DIAM + 10);
  assert.ok(Math.hypot(postR.x - rightShieldTip.x, postR.y - rightShieldTip.y) - postR.r >= BALL_DIAM + 10);

  const slingLTop = table.slingshots[0].pts[0];
  const slingRTop = table.slingshots[1].pts[0];
  assert.ok(Math.hypot(slingLTop.x - leftShieldTip.x, slingLTop.y - leftShieldTip.y) >= BALL_DIAM + 10);
  assert.ok(Math.hypot(slingRTop.x - rightShieldTip.x, slingRTop.y - rightShieldTip.y) >= BALL_DIAM + 10);

  const wh2 = table.holes.find((h) => h.id === 'wormhole_2');
  assert.ok(wh2);
  const wh2Gap = Math.hypot(wh2.x - rightShieldTip.x, wh2.y - rightShieldTip.y) - wh2.r;
  assert.ok(wh2Gap >= BALL_DIAM + 10, `wh2Gap=${wh2Gap.toFixed(1)}`);
});
