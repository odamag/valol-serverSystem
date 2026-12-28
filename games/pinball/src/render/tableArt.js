/**
 * 静的テーブルアートのオフスクリーン Canvas キャッシュ。
 * 宇宙基地の星雲背景・メタリック筐体ベベル・デカール・中央計器サークルを
 * リサイズ時のみ焼いておき、毎フレーム描画を高速に保つ。
 */

import { TABLE } from '../config.js';

/** 決定的な疑似星配置（Math.random 不使用） */
function buildStars(count = 110) {
  const stars = [];
  let s = 1337;
  const next = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  for (let i = 0; i < count; i++) {
    stars.push({
      x: 24 + next() * (TABLE.plungerDividerX - 48),
      y: 24 + next() * 920,
      r: 0.6 + next() * 1.9,
      a: 0.25 + next() * 0.65,
      hue: next() < 0.7 ? '#e0f2fe' : next() < 0.5 ? '#c4b5fd' : '#67e8f9',
    });
  }
  return stars;
}

const STARS = buildStars(115);

/**
 * 投影後の静的ポリゴンを描画補助する。
 */
function traceProjectedPath(ctx, proj, pts, z = 0, close = false) {
  if (pts.length === 0) return;
  const p0 = proj.project(pts[0].x, pts[0].y, z);
  ctx.moveTo(p0.x, p0.y);
  for (let i = 1; i < pts.length; i++) {
    const p = proj.project(pts[i].x, pts[i].y, z);
    ctx.lineTo(p.x, p.y);
  }
  if (close) ctx.closePath();
}

/**
 * オフスクリーン Canvas に静的テーブルアートを描画して返す。
 * @param {object} table buildTableData() の戻り値
 * @param {object} proj createProjection() の戻り値
 * @param {number} dpr devicePixelRatio
 */
export function buildTableArtCache(table, proj, dpr) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(proj.viewW * dpr));
  canvas.height = Math.max(1, Math.floor(proj.viewH * dpr));
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);

  // テーブルの外形ポリゴン（アーチ + 左壁 + 右プランジャー壁 + 下端）
  const outerPoly = [
    ...table.arch.pts,
    { x: 18, y: 822 },
    { x: 18, y: 990 },
    { x: 584, y: 990 },
    { x: 584, y: 215 },
  ];

  // 1. 筐体サイドウォール（厚み・立体感）
  const wallDrop = 16;
  ctx.save();
  ctx.beginPath();
  traceProjectedPath(ctx, proj, outerPoly, 0, true);
  ctx.lineWidth = 10 * proj.scale;
  ctx.strokeStyle = '#0f172a';
  ctx.stroke();

  // 下部エプロン＆奥行き影
  const sideGrad = ctx.createLinearGradient(0, proj.originY, 0, proj.originY + proj.drawH);
  sideGrad.addColorStop(0, '#1e293b');
  sideGrad.addColorStop(0.5, '#0b1120');
  sideGrad.addColorStop(1, '#020617');
  ctx.fillStyle = sideGrad;
  ctx.save();
  ctx.translate(0, wallDrop * proj.scale);
  ctx.beginPath();
  traceProjectedPath(ctx, proj, outerPoly, 0, true);
  ctx.fill();
  ctx.restore();
  ctx.restore();

  // 2. プレイフィールド床面（ディープスペース＆星雲）
  ctx.save();
  ctx.beginPath();
  traceProjectedPath(ctx, proj, outerPoly, 0, true);
  ctx.clip();

  const bgGrad = ctx.createRadialGradient(
    proj.project(279, 430).x,
    proj.project(279, 430).y,
    30 * proj.scale,
    proj.project(279, 490).x,
    proj.project(279, 490).y,
    560 * proj.scale,
  );
  bgGrad.addColorStop(0, '#172554');
  bgGrad.addColorStop(0.32, '#0f172a');
  bgGrad.addColorStop(0.68, '#1e1b4b');
  bgGrad.addColorStop(1, '#050816');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, proj.viewW, proj.viewH);

  // 宇宙基地ネブラ（シアン・バイオレットの柔らかい光雲）
  const nebulaA = proj.project(210, 260);
  const ng1 = ctx.createRadialGradient(nebulaA.x, nebulaA.y, 10, nebulaA.x, nebulaA.y, 240 * proj.scale);
  ng1.addColorStop(0, 'rgba(56, 189, 248, 0.24)');
  ng1.addColorStop(0.55, 'rgba(99, 102, 241, 0.12)');
  ng1.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = ng1;
  ctx.fillRect(0, 0, proj.viewW, proj.viewH);

  const nebulaB = proj.project(360, 620);
  const ng2 = ctx.createRadialGradient(nebulaB.x, nebulaB.y, 10, nebulaB.x, nebulaB.y, 260 * proj.scale);
  ng2.addColorStop(0, 'rgba(168, 85, 247, 0.22)');
  ng2.addColorStop(0.55, 'rgba(14, 165, 233, 0.1)');
  ng2.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = ng2;
  ctx.fillRect(0, 0, proj.viewW, proj.viewH);

  // 宇宙艦のシルエット＆装飾グリッド
  ctx.save();
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.08)';
  ctx.lineWidth = 1;
  for (let y = 120; y <= 920; y += 80) {
    const a = proj.project(18, y);
    const b = proj.project(540, y);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
  ctx.restore();

  // 星屑
  for (const st of STARS) {
    const p = proj.project(st.x, st.y);
    ctx.globalAlpha = st.a;
    ctx.fillStyle = st.hue;
    ctx.beginPath();
    ctx.arc(p.x, p.y, st.r * p.s, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  // プランジャーレーンのメタリック床
  ctx.save();
  const plA = proj.project(540, 215);
  const plB = proj.project(584, 215);
  const plC = proj.project(584, 960);
  const plD = proj.project(540, 960);
  ctx.beginPath();
  ctx.moveTo(plA.x, plA.y);
  ctx.lineTo(plB.x, plB.y);
  ctx.lineTo(plC.x, plC.y);
  ctx.lineTo(plD.x, plD.y);
  ctx.closePath();
  const plGrad = ctx.createLinearGradient(plA.x, plA.y, plB.x, plA.y);
  plGrad.addColorStop(0, '#0f172a');
  plGrad.addColorStop(0.5, '#1e293b');
  plGrad.addColorStop(1, '#0f172a');
  ctx.fillStyle = plGrad;
  ctx.fill();
  // スプリング目盛り
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
  ctx.lineWidth = 1.5;
  for (let y = 780; y <= 940; y += 20) {
    const m1 = proj.project(545, y);
    const m2 = proj.project(554, y);
    ctx.beginPath();
    ctx.moveTo(m1.x, m1.y);
    ctx.lineTo(m2.x, m2.y);
    ctx.stroke();
  }
  ctx.restore();

  // ドレイン下エプロン（Space Cadet 風のダークブルー／シルバーカバー）
  const drawApronPoly = (pts, color) => {
    ctx.beginPath();
    traceProjectedPath(ctx, proj, pts, 0, true);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.45)';
    ctx.lineWidth = 1.5 * proj.scale;
    ctx.stroke();
  };
  drawApronPoly(
    [
      { x: 18, y: 822 },
      { x: 210, y: 965 },
      { x: 210, y: 995 },
      { x: 18, y: 995 },
    ],
    '#0f172a',
  );
  drawApronPoly(
    [
      { x: 540, y: 822 },
      { x: 348, y: 965 },
      { x: 348, y: 995 },
      { x: 540, y: 995 },
    ],
    '#0f172a',
  );

  // 中央ランク＆ミッション計器サークル（装飾リング）
  const ce = proj.project(table.centerEmblem.x, table.centerEmblem.y);
  const er = table.centerEmblem.radius * ce.s;
  ctx.save();
  ctx.beginPath();
  ctx.ellipse(ce.x, ce.y, er * 1.16, er * 0.96, 0, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(15, 23, 42, 0.72)';
  ctx.fill();
  ctx.lineWidth = 2.5 * proj.scale;
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.5)';
  ctx.stroke();

  ctx.beginPath();
  ctx.ellipse(ce.x, ce.y, er * 0.78, er * 0.65, 0, 0, Math.PI * 2);
  ctx.lineWidth = 1.5 * proj.scale;
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
  ctx.stroke();
  ctx.restore();

  // デカールテキスト
  drawDecal(ctx, proj, 349, 98, 'RE-ENTRY', 11, '#7dd3fc');
  drawDecal(ctx, proj, 106, 286, 'HYPERSPACE', 10, '#c084fc');
  drawDecal(ctx, proj, 198, 260, 'MISSION', 10, '#facc15');
  drawDecal(ctx, proj, 44, 318, 'FUEL', 8.5, '#fb923c');
  drawDecal(ctx, proj, 279, 646, 'SPACE CADET', 13, 'rgba(186,230,253,0.72)');
  drawDecal(ctx, proj, 279, 666, 'COMMAND CONSOLE', 8, 'rgba(148,163,184,0.62)');
  drawVerticalDecal(ctx, proj, 36, 706, 'KICK', 8, '#38bdf8');
  drawDecal(ctx, proj, 279, 954, 'GRAVITY', 8, '#a855f7');
  drawVerticalDecal(ctx, proj, 562, 660, 'LAUNCH', 9, '#94a3b8');

  // ハイパースペースランプ入口の誘導シェブロン
  for (let i = 0; i < 3; i++) {
    const p = proj.project(106, 270 - i * 16);
    ctx.strokeStyle = `rgba(192, 132, 252, ${0.4 + i * 0.22})`;
    ctx.lineWidth = 2.5 * p.s;
    ctx.beginPath();
    ctx.moveTo(p.x - 10 * p.s, p.y + 4 * p.s);
    ctx.lineTo(p.x, p.y - 5 * p.s);
    ctx.lineTo(p.x + 10 * p.s, p.y + 4 * p.s);
    ctx.stroke();
  }

  // 左端内向き三角ディフレクター & 左右アウトレーン・ガードシールド本体
  const wedges = [];
  if (table.leftDeflector && table.leftDeflector.length === 3) wedges.push(table.leftDeflector);
  if (table.outlaneShields) {
    for (const sh of table.outlaneShields) {
      if (sh.length === 3) wedges.push(sh);
    }
  }
  for (const poly of wedges) {
    ctx.save();
    ctx.beginPath();
    traceProjectedPath(ctx, proj, poly, 0, true);
    ctx.fillStyle = '#0f172a';
    ctx.fill();
    ctx.beginPath();
    traceProjectedPath(ctx, proj, poly, 10, true);
    const baseP = proj.project(poly[0].x, poly[1].y);
    const tipP = proj.project(poly[1].x, poly[1].y);
    const defGrad = ctx.createLinearGradient(baseP.x, baseP.y, tipP.x, tipP.y);
    defGrad.addColorStop(0, '#334155');
    defGrad.addColorStop(1, '#1e293b');
    ctx.fillStyle = defGrad;
    ctx.fill();
    ctx.lineWidth = 2 * proj.scale;
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.78)';
    ctx.stroke();
    ctx.restore();
  }

  // 金属ガイド壁（layer = 0）を厚み付きで描く
  for (const w of table.walls) {
    if (w.kind === 'sling_body') continue;
    drawMetalWall(ctx, proj, w);
  }

  // 丸ゴムガードポスト（仕切り上端の立体キャップ）
  if (table.posts) {
    for (const post of table.posts) {
      const p0 = proj.project(post.x, post.y, 0);
      const p1 = proj.project(post.x, post.y, 11);
      const r0 = post.r * p0.s;
      const r1 = post.r * p1.s;
      ctx.save();
      // 落とし影
      ctx.beginPath();
      ctx.arc(p0.x, p0.y + 2 * p0.s, r0 * 1.15, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
      ctx.fill();
      // ゴムリング側面
      ctx.beginPath();
      ctx.arc(p0.x, p0.y, r0, 0, Math.PI * 2);
      ctx.fillStyle = '#0284c7';
      ctx.fill();
      // 上面ゴム＆金属キャップ
      ctx.beginPath();
      ctx.arc(p1.x, p1.y, r1, 0, Math.PI * 2);
      ctx.fillStyle = '#38bdf8';
      ctx.fill();
      ctx.lineWidth = 1.6 * p1.s;
      ctx.strokeStyle = '#f8fafc';
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(p1.x, p1.y, r1 * 0.45, 0, Math.PI * 2);
      ctx.fillStyle = '#e2e8f0';
      ctx.fill();
      ctx.restore();
    }
  }

  // ワンウェイゲート（破線の金属フラップ）
  for (const g of table.oneWayGates) {
    const a = proj.project(g.ax, g.ay, 8);
    const b = proj.project(g.bx, g.by, 8);
    ctx.save();
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.55)';
    ctx.setLineDash([4 * proj.scale, 4 * proj.scale]);
    ctx.lineWidth = 2.5 * proj.scale;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    ctx.restore();
  }

  // クリップ解除
  ctx.restore();

  // 最前面メタリックフレームリム
  ctx.save();
  ctx.beginPath();
  traceProjectedPath(ctx, proj, outerPoly, 12, true);
  ctx.lineWidth = 4.5 * proj.scale;
  const rimGrad = ctx.createLinearGradient(0, proj.originY, proj.viewW, proj.originY + proj.drawH);
  rimGrad.addColorStop(0, '#cbd5e1');
  rimGrad.addColorStop(0.25, '#475569');
  rimGrad.addColorStop(0.5, '#94a3b8');
  rimGrad.addColorStop(0.75, '#334155');
  rimGrad.addColorStop(1, '#e2e8f0');
  ctx.strokeStyle = rimGrad;
  ctx.stroke();
  ctx.restore();

  return canvas;
}

function drawMetalWall(ctx, proj, w) {
  const isDivider = w.kind === 'lane_divider' || w.kind === 'inlane_divider' || w.kind === 'plunger_divider';
  const isGuide = w.kind === 'inlane_guide';
  const isDeflector = w.kind === 'deflector_wall';
  const zTop = isGuide ? 8 : isDeflector ? 10 : isDivider ? 11 : 12;
  const baseW = isGuide ? 4.5 : isDeflector ? 5.5 : isDivider ? 5.5 : 5;

  const a0 = proj.project(w.ax, w.ay, 0);
  const b0 = proj.project(w.bx, w.by, 0);
  const a1 = proj.project(w.ax, w.ay, zTop);
  const b1 = proj.project(w.bx, w.by, zTop);

  // 落とし影
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.5)';
  ctx.lineCap = 'round';
  ctx.lineWidth = (baseW + 3) * proj.scale;
  ctx.beginPath();
  ctx.moveTo(a0.x, a0.y + 2 * proj.scale);
  ctx.lineTo(b0.x, b0.y + 2 * proj.scale);
  ctx.stroke();

  // 側面（ダークブルー鋼）
  ctx.strokeStyle = isDivider ? '#334155' : '#1e293b';
  ctx.lineWidth = (baseW + 1.5) * proj.scale;
  ctx.beginPath();
  ctx.moveTo(a0.x, a0.y);
  ctx.lineTo(b0.x, b0.y);
  ctx.stroke();

  // 上面（クロームハイライト）
  ctx.strokeStyle =
    w.kind === 'target_bank' ? '#64748b' : isGuide || isDeflector ? '#38bdf8' : '#cbd5e1';
  ctx.lineWidth = Math.max(1.5, (baseW - 2) * proj.scale);
  ctx.beginPath();
  ctx.moveTo(a1.x, a1.y);
  ctx.lineTo(b1.x, b1.y);
  ctx.stroke();
}

function drawDecal(ctx, proj, x, y, text, fontSize, color) {
  const p = proj.project(x, y, 0);
  ctx.save();
  ctx.fillStyle = color;
  ctx.font = `700 ${Math.max(8, Math.round(fontSize * p.s))}px "Segoe UI", system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, p.x, p.y);
  ctx.restore();
}

function drawVerticalDecal(ctx, proj, x, y, text, fontSize, color) {
  const p = proj.project(x, y, 0);
  const pUp = proj.project(x, y - 60, 0);
  const angle = Math.atan2(pUp.y - p.y, pUp.x - p.x);
  ctx.save();
  ctx.translate(p.x, p.y);
  ctx.rotate(angle);
  ctx.fillStyle = color;
  ctx.font = `700 ${Math.max(8, Math.round(fontSize * p.s))}px "Segoe UI", system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 0, 0);
  ctx.restore();
}
