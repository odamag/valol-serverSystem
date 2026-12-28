/**
 * スペースピンボール (Space Cadet風) テーブルジオメトリ定義。
 * 論理座標 600 x 1000、ボール半径 R = 13。
 * すべてのレーン幅・バンパー間隔・フリッパー先端ギャップを R 基準で設計し、挟まりを防ぐ。
 */

import { BUMPER, FLIPPER, GRAVITY_WELL, TABLE } from '../config.js';
import { clamp, dot, norm, perp } from './vec2.js';

/**
 * 2点間から壁セグメントを作る。
 * @param {number} x1
 * @param {number} y1
 * @param {number} x2
 * @param {number} y2
 * @param {object} [opts]
 */
function seg(x1, y1, x2, y2, opts = {}) {
  return {
    ax: x1,
    ay: y1,
    bx: x2,
    by: y2,
    restitution: opts.restitution ?? 0.45,
    layer: opts.layer ?? 0,
    kind: opts.kind ?? 'wall',
    id: opts.id ?? null,
    active: opts.active ?? true,
  };
}

/**
 * 折れ線から壁セグメント配列を作る。
 */
function polyline(pts, opts = {}) {
  const out = [];
  for (let i = 0; i < pts.length - 1; i++) {
    out.push(seg(pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y, opts));
  }
  return out;
}

/**
 * 中心線ポリラインの左右オフセットから高架ランプ壁を生成する。
 */
function buildRampCorridor(points, halfWidth) {
  const leftPts = [];
  const rightPts = [];
  for (let i = 0; i < points.length; i++) {
    const prev = points[Math.max(0, i - 1)];
    const next = points[Math.min(points.length - 1, i + 1)];
    const dir = norm({ x: next.x - prev.x, y: next.y - prev.y });
    const n = perp(dir); // 左法線
    leftPts.push({ x: points[i].x + n.x * halfWidth, y: points[i].y + n.y * halfWidth });
    rightPts.push({ x: points[i].x - n.x * halfWidth, y: points[i].y - n.y * halfWidth });
  }
  return {
    leftPts,
    rightPts,
    walls: [
      ...polyline(leftPts, { layer: 1, restitution: 0.28, kind: 'ramp_wall' }),
      ...polyline(rightPts, { layer: 1, restitution: 0.28, kind: 'ramp_wall' }),
    ],
  };
}

/**
 * 上部アーチ楕円の点列を作る（右 plungerOuterX から左 leftWall まで反時計回り）。
 */
function buildTopArch(segments = 28) {
  const cx = (TABLE.leftWall + TABLE.plungerOuterX) / 2; // 301
  const cy = 215;
  const rx = (TABLE.plungerOuterX - TABLE.leftWall) / 2; // 283
  const ry = 199; // 頂点 y = 16
  const pts = [];
  for (let i = 0; i <= segments; i++) {
    const theta = -(Math.PI * i) / segments;
    pts.push({
      x: cx + Math.cos(theta) * rx,
      y: cy + Math.sin(theta) * ry,
    });
  }
  return { pts, cx, cy, rx, ry };
}

/**
 * ハイパースペースランプ上の高さ (0..42) を返す。描画の立体表現にも使う。
 * @param {Array<{x:number,y:number}>} centerline
 * @param {number[]} cumLen
 * @param {number} totalLen
 * @param {number} x
 * @param {number} y
 */
function makeRampHeightFn(centerline, cumLen, totalLen) {
  return (x, y) => {
    let bestDistSq = Infinity;
    let bestS = 0;
    for (let i = 0; i < centerline.length - 1; i++) {
      const a = centerline[i];
      const b = centerline[i + 1];
      const abx = b.x - a.x;
      const aby = b.y - a.y;
      const lSq = abx * abx + aby * aby;
      const t = lSq > 1e-9 ? clamp(((x - a.x) * abx + (y - a.y) * aby) / lSq, 0, 1) : 0;
      const px = a.x + abx * t;
      const py = a.y + aby * t;
      const dx = x - px;
      const dy = y - py;
      const dSq = dx * dx + dy * dy;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        const segLen = Math.sqrt(lSq);
        bestS = cumLen[i] + segLen * t;
      }
    }
    const u = totalLen > 0 ? clamp(bestS / totalLen, 0, 1) : 0;
    return 44 * Math.sin(Math.PI * u);
  };
}

/**
 * テーブル全体の静的ジオメトリを構築して返す。
 */
export function buildTableData() {
  const arch = buildTopArch(28);
  const walls = [];

  // 外壁（上部アーチ）
  walls.push(...polyline(arch.pts, { restitution: 0.35, kind: 'outer_wall' }));

  // 左右外壁・プランジャー仕切り・ドレイン漏斗
  walls.push(
    // 左外壁 -> 燃料直下ディフレクター -> 左アウトレーン・ガードシールド -> ドレイン漏斗
    seg(18, 215, 18, 476, { restitution: 0.4, kind: 'outer_wall' }),
    seg(18, 476, 54, 514, { restitution: 0.58, kind: 'deflector_wall' }),
    seg(54, 514, 18, 548, { restitution: 0.55, kind: 'deflector_wall' }),
    seg(18, 548, 18, 592, { restitution: 0.4, kind: 'outer_wall' }),
    seg(18, 592, 58, 628, { restitution: 0.6, kind: 'deflector_wall' }),
    seg(58, 628, 18, 656, { restitution: 0.55, kind: 'deflector_wall' }),
    seg(18, 656, 18, 822, { restitution: 0.4, kind: 'outer_wall' }),
    seg(18, 822, 210, 965, { restitution: 0.3, kind: 'drain_wall' }),
    seg(210, 965, 210, 1045, { restitution: 0.25, kind: 'drain_wall' }),
    // 右アウトレーン・ガードシールド（プランジャー仕切り x=540 は分断せず左向きに追加）
    seg(540, 592, 500, 628, { restitution: 0.6, kind: 'deflector_wall' }),
    seg(500, 628, 540, 656, { restitution: 0.55, kind: 'deflector_wall' }),
    // 右ドレイン漏斗 -> 排出シュート
    seg(540, 822, 348, 965, { restitution: 0.3, kind: 'drain_wall' }),
    seg(348, 965, 348, 1045, { restitution: 0.25, kind: 'drain_wall' }),
    // プランジャーレーン外壁・仕切り・底
    seg(584, 215, 584, 950, { restitution: 0.35, kind: 'outer_wall' }),
    seg(540, 215, 540, 950, { restitution: 0.35, kind: 'plunger_divider' }),
    seg(540, 950, 584, 950, { restitution: 0.15, kind: 'plunger_floor' }),
    // 上部リエントリ3レーン仕切り（中心: 295, 349, 403 / 幅 54）
    seg(268, 118, 268, 178, { restitution: 0.4, kind: 'lane_divider' }),
    seg(322, 118, 322, 178, { restitution: 0.4, kind: 'lane_divider' }),
    seg(376, 118, 376, 178, { restitution: 0.4, kind: 'lane_divider' }),
    seg(430, 118, 430, 178, { restitution: 0.4, kind: 'lane_divider' }),
    // 左中段・燃料レーン仕切り（外壁18〜仕切り70、幅52、中心44）
    seg(70, 330, 70, 464, { restitution: 0.35, kind: 'lane_divider' }),
    // 左インレーン/アウトレーン仕切り（幅縮小: 42→37、インレーン: 44→49）& フリッパーガイド
    seg(55, 672, 55, 789, { restitution: 0.3, kind: 'inlane_divider' }),
    seg(55, 789, 166, 843, { restitution: 0.18, kind: 'inlane_guide' }),
    // 右インレーン/アウトレーン仕切り（幅縮小: 42→37、インレーン: 44→49）& フリッパーガイド
    seg(503, 672, 503, 789, { restitution: 0.3, kind: 'inlane_divider' }),
    seg(503, 789, 392, 843, { restitution: 0.18, kind: 'inlane_guide' }),
    // ミッションターゲット背壁（裏側へすり抜けないよう一体の壁で受ける）
    seg(118, 372, 152, 480, { restitution: 0.42, kind: 'target_bank' }),
  );

  // スリングショット三角形（斜辺だけ高反発キッカー、やや上向きにして反対側アウトレーン直撃を防ぐ）
  const slingshots = [
    {
      id: 'sling_left',
      pts: [
        { x: 104, y: 688 },
        { x: 104, y: 756 },
        { x: 174, y: 792 },
      ],
      kickerIndex: 0, // pts[0] -> pts[2] が斜辺キッカー
      kicker: { ax: 104, ay: 688, bx: 174, by: 792 },
      sideWalls: [
        seg(104, 688, 104, 756, { restitution: 0.35, kind: 'sling_body' }),
        seg(104, 756, 174, 792, { restitution: 0.35, kind: 'sling_body' }),
      ],
      normal: norm(perp({ x: 174 - 104, y: 792 - 688 })), // 外向き（右上方向）確認後で反転
    },
    {
      id: 'sling_right',
      pts: [
        { x: 454, y: 688 },
        { x: 454, y: 756 },
        { x: 384, y: 792 },
      ],
      kickerIndex: 0,
      kicker: { ax: 454, ay: 688, bx: 384, by: 792 },
      sideWalls: [
        seg(454, 688, 454, 756, { restitution: 0.35, kind: 'sling_body' }),
        seg(454, 756, 384, 792, { restitution: 0.35, kind: 'sling_body' }),
      ],
      normal: norm(perp({ x: 384 - 454, y: 792 - 688 })),
    },
  ];

  // スリングショットのキッカー法線を必ず盤面中央方向 (x=279) へ向ける
  for (const s of slingshots) {
    const mx = (s.kicker.ax + s.kicker.bx) / 2;
    const toCenter = TABLE.centerX - mx;
    if (s.normal.x * toCenter < 0) {
      s.normal = { x: -s.normal.x, y: -s.normal.y };
    }
    walls.push(...s.sideWalls);
  }

  // ワンウェイゲート
  // 1. プランジャー出口: 右(プランジャー)→左(盤面)のみ通過可
  // 2. 上部左オービット: 上(アーチ)→下(燃料レーン方面)のみ通過可
  const oneWayGates = [
    {
      id: 'plunger_exit',
      ax: 540,
      ay: 108,
      bx: 540,
      by: 215,
      passNormal: { x: -1, y: 0 },
      restitution: 0.45,
    },
    {
      id: 'orbit_left',
      ax: 18,
      ay: 165,
      bx: 74,
      by: 165,
      passNormal: { x: 0, y: 1 },
      restitution: 0.4,
    },
  ];

  // アタックバンパー（ダイヤモンド配置 4 基）
  const bumpers = [
    { id: 'bumper_0', x: 348, y: 250, r: BUMPER.radius },
    { id: 'bumper_1', x: 272, y: 318, r: BUMPER.radius },
    { id: 'bumper_2', x: 424, y: 318, r: BUMPER.radius },
    { id: 'bumper_3', x: 348, y: 386, r: BUMPER.radius },
  ];

  // フリッパー（左右対称、中心 x=279、先端ギャップ 48px）
  const deg = Math.PI / 180;
  const flippers = [
    {
      id: 'left',
      side: 'left',
      pivotX: 166,
      pivotY: 854,
      length: FLIPPER.length,
      baseRadius: FLIPPER.baseRadius,
      tipRadius: FLIPPER.tipRadius,
      restAngle: FLIPPER.restAngleDeg * deg,
      activeAngle: FLIPPER.activeAngleDeg * deg,
    },
    {
      id: 'right',
      side: 'right',
      pivotX: 392,
      pivotY: 854,
      length: FLIPPER.length,
      baseRadius: FLIPPER.baseRadius,
      tipRadius: FLIPPER.tipRadius,
      restAngle: (180 - FLIPPER.restAngleDeg) * deg,
      activeAngle: (180 - FLIPPER.activeAngleDeg) * deg,
    },
  ];

  // ドロップターゲット 3 連（右中段、プランジャー仕切り x=540 に密着させて裏侵入を防止）
  const dropTargets = [
    { id: 'drop_0', index: 0, ax: 529, ay: 432, bx: 529, by: 462, restitution: 0.65 },
    { id: 'drop_1', index: 1, ax: 529, ay: 472, bx: 529, by: 502, restitution: 0.65 },
    { id: 'drop_2', index: 2, ax: 529, ay: 512, bx: 529, by: 542, restitution: 0.65 },
  ];

  // ミッションターゲット 3 連（左中段、target_bank の前面に密着配置）
  const missionTargets = [
    { id: 'mission_target_0', index: 0, ax: 124, ay: 378, bx: 133, by: 406, restitution: 0.7 },
    { id: 'mission_target_1', index: 1, ax: 136, ay: 414, bx: 145, by: 442, restitution: 0.7 },
    { id: 'mission_target_2', index: 2, ax: 148, ay: 450, bx: 157, by: 478, restitution: 0.7 },
  ];

  // ロールオーバーセンサー
  const rollovers = [
    { id: 'reentry_0', kind: 'reentry', index: 0, x: 295, y: 148, r: 14 },
    { id: 'reentry_1', kind: 'reentry', index: 1, x: 349, y: 148, r: 14 },
    { id: 'reentry_2', kind: 'reentry', index: 2, x: 403, y: 148, r: 14 },
    { id: 'fuel_0', kind: 'fuel', index: 0, x: 44, y: 360, r: 15 },
    { id: 'fuel_1', kind: 'fuel', index: 1, x: 44, y: 405, r: 15 },
    { id: 'fuel_2', kind: 'fuel', index: 2, x: 44, y: 450, r: 15 },
    { id: 'inlane_left', kind: 'inlane', index: 0, x: 79, y: 742, r: 15 },
    { id: 'inlane_right', kind: 'inlane', index: 1, x: 479, y: 742, r: 15 },
    { id: 'outlane_right', kind: 'outlane', index: 0, x: 521, y: 742, r: 15 },
  ];

  // キックアウトホール（ミッションホール + ワームホール3箇所）
  const holes = [
    {
      id: 'mission_hole',
      kind: 'mission',
      x: 198,
      y: 222,
      r: 18,
      holdSec: 0.65,
      ejectTo: 'mission_hole',
      ejectVel: { x: 230, y: 480 },
    },
    {
      id: 'wormhole_0',
      kind: 'wormhole',
      index: 0,
      x: 124,
      y: 545,
      r: 17,
      holdSec: 0.5,
      ejectTo: 'wormhole_1',
      ejectVel: { x: 280, y: 360 },
    },
    {
      id: 'wormhole_1',
      kind: 'wormhole',
      index: 1,
      x: 468,
      y: 225,
      r: 17,
      holdSec: 0.5,
      ejectTo: 'wormhole_2',
      ejectVel: { x: -260, y: 340 },
    },
    {
      id: 'wormhole_2',
      kind: 'wormhole',
      index: 2,
      x: 456,
      y: 576,
      r: 17,
      holdSec: 0.5,
      ejectTo: 'wormhole_0',
      ejectVel: { x: -290, y: 320 },
    },
  ];

  // 左端内向き三角ディフレクター & 左右アウトレーン・ガードシールド描画用ポリゴン
  const leftDeflector = [
    { x: 18, y: 476 },
    { x: 54, y: 514 },
    { x: 18, y: 548 },
  ];

  const outlaneShields = [
    [
      { x: 18, y: 592 },
      { x: 58, y: 628 },
      { x: 18, y: 656 },
    ],
    [
      { x: 540, y: 592 },
      { x: 500, y: 628 },
      { x: 540, y: 656 },
    ],
  ];

  // 丸ゴムガードポスト（インレーン/アウトレーン仕切り上端の真円コライダー）
  const posts = [
    { id: 'post_left', x: 55, y: 672, r: 6, restitution: 0.72 },
    { id: 'post_right', x: 503, y: 672, r: 6, restitution: 0.72 },
  ];

  // ハイパースペース高架ランプ (layer = 1)
  const rampCenterline = [
    { x: 106, y: 256 },
    { x: 104, y: 190 },
    { x: 112, y: 132 },
    { x: 148, y: 86 },
    { x: 215, y: 66 },
    { x: 315, y: 66 },
    { x: 405, y: 88 },
    { x: 468, y: 142 },
    { x: 492, y: 230 },
    { x: 494, y: 365 },
    { x: 488, y: 510 },
    { x: 478, y: 632 },
    { x: 476, y: 716 },
  ];
  const rampCorridor = buildRampCorridor(rampCenterline, 23); // 全幅 46px (直径 26 + 20 余裕)
  const rampCumLen = [0];
  let rampTotalLen = 0;
  for (let i = 0; i < rampCenterline.length - 1; i++) {
    rampTotalLen += Math.hypot(
      rampCenterline[i + 1].x - rampCenterline[i].x,
      rampCenterline[i + 1].y - rampCenterline[i].y,
    );
    rampCumLen.push(rampTotalLen);
  }
  const rampHeightAt = makeRampHeightFn(rampCenterline, rampCumLen, rampTotalLen);

  const rampSensors = {
    enter: { x: 106, y: 232, r: 24 },
    exit: { x: 476, y: 696, yThreshold: 675, xMin: 438 },
    rollback: { xMax: 195, yThreshold: 268 },
    apex: { xMin: 118, xMax: 455, yMax: 120 },
  };

  // キックバック（左アウトレーン）
  const kickbackSensor = { x: 36, y: 755, r: 17, launchX: 33.5 };

  // グラビティウェル（中央下セーブホール）
  const gravityWell = { x: 279, y: 918, r: GRAVITY_WELL.radius };

  // 描画用中央エンブレム（階級9灯・燃料5灯・ミッション円）
  const centerEmblem = { x: 279, y: 545, radius: 74 };

  // 検算用レーン幅情報
  const laneSpecs = {
    plungerWidth: TABLE.plungerOuterX - TABLE.plungerDividerX,
    reentryWidth: 322 - 268,
    fuelWidth: 70 - TABLE.leftWall,
    leftOutlaneWidth: 55 - TABLE.leftWall,
    leftInlaneWidth: 104 - 55,
    rightInlaneWidth: 503 - 454,
    rightOutlaneWidth: TABLE.plungerDividerX - 503,
    outlaneMouthClear: 55 - posts[0].r - TABLE.leftWall,
    rampWidth: 46,
  };

  // 右端プランジャー出口ゲートの法線向き検証補助
  const gateCheck = dot(oneWayGates[0].passNormal, { x: -1, y: 0 });
  if (gateCheck <= 0) {
    throw new Error('plunger_exit gate normal must point left');
  }

  return {
    width: TABLE.width,
    height: TABLE.height,
    centerX: TABLE.centerX,
    arch,
    walls,
    leftDeflector,
    outlaneShields,
    posts,
    rampWalls: rampCorridor.walls,
    rampCenterline,
    rampLeftPts: rampCorridor.leftPts,
    rampRightPts: rampCorridor.rightPts,
    rampHeightAt,
    rampSensors,
    oneWayGates,
    bumpers,
    slingshots,
    flippers,
    dropTargets,
    missionTargets,
    rollovers,
    holes,
    kickbackSensor,
    gravityWell,
    centerEmblem,
    laneSpecs,
  };
}
