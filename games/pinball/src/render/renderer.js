/**
 * 2.5D Canvas レンダラー（動的要素描画）。
 * - 静的アートキャッシュを背景に描き、LEDランプ・バンパー・スリング・フリッパー・
 *   金属球・残像・半透明ハイパースペース高架ランプ・パーティクル・シェイクを毎フレーム描画する。
 */

import { PLUNGER } from '../config.js';
import { createProjection } from './projection.js';
import { buildTableArtCache } from './tableArt.js';

/**
 * レンダラーを生成する。
 * @param {HTMLCanvasElement} canvas
 * @param {object} table buildTableData() の戻り値
 */
export function createRenderer(canvas, table) {
  const ctx = canvas.getContext('2d');
  let dpr = Math.min(2, window.devicePixelRatio || 1);
  let proj = createProjection(480, 760);
  let artCache = null;

  // 演出用ローカル状態
  const bumperFlash = {};
  const slingFlash = {};
  const particles = [];
  const popups = [];
  let shakeMag = 0;
  let shakeX = 0;
  let shakeY = 0;

  function resize(cssW, cssH) {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(240, Math.floor(cssW));
    const h = Math.max(320, Math.floor(cssH));
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    proj = createProjection(w, h);
    artCache = buildTableArtCache(table, proj, dpr);
  }

  function addParticles(x, y, color, count = 10, speed = 150) {
    for (let i = 0; i < count; i++) {
      const ang = (Math.PI * 2 * i) / count + (i % 3) * 0.21;
      const sp = speed * (0.45 + ((i * 37) % 10) / 14);
      particles.push({
        x,
        y,
        vx: Math.cos(ang) * sp,
        vy: Math.sin(ang) * sp,
        life: 0.35 + ((i * 19) % 10) * 0.03,
        maxLife: 0.6,
        color,
        r: 2 + (i % 3),
      });
    }
    if (particles.length > 160) particles.splice(0, particles.length - 160);
  }

  function onGameEvent(ev) {
    if (ev.type === 'bumper') {
      bumperFlash[ev.id] = 1.0;
      addParticles(ev.x, ev.y, '#67e8f9', 10, 170);
    } else if (ev.type === 'slingshot') {
      slingFlash[ev.id] = 1.0;
      addParticles(ev.x, ev.y, '#facc15', 8, 130);
    } else if (ev.type === 'drop_target') {
      addParticles(ev.x, ev.y, '#f472b6', 12, 160);
    } else if (ev.type === 'drop_bank_clear') {
      addParticles(515, 485, '#4ade80', 22, 220);
    } else if (ev.type === 'mission_target') {
      addParticles(ev.x, ev.y, '#facc15', 10, 140);
    } else if (ev.type === 'hole_enter' || ev.type === 'hole_eject') {
      addParticles(ev.x, ev.y, ev.kind === 'wormhole' ? '#c084fc' : '#facc15', 16, 190);
    } else if (ev.type === 'ramp_complete' || ev.type === 'hyperspace_reward') {
      addParticles(476, 680, '#a855f7', 24, 240);
    } else if (ev.type === 'kickback' || ev.type === 'gravity_well_save') {
      addParticles(ev.x, ev.y, '#38bdf8', 18, 210);
    } else if (ev.type === 'nudge') {
      shakeMag = Math.min(10, shakeMag + 6);
    } else if (ev.type === 'tilt') {
      shakeMag = 14;
    } else if (ev.type === 'score_popup') {
      popups.push({
        x: ev.x,
        y: ev.y,
        text: ev.label ? `${ev.label} +${ev.points.toLocaleString()}` : `+${ev.points.toLocaleString()}`,
        life: 0.95,
        maxLife: 0.95,
        color: ev.label ? '#facc15' : '#e0f2fe',
      });
      if (popups.length > 24) popups.shift();
    }
  }

  function updateFx(dt, timeSec) {
    for (const k of Object.keys(bumperFlash)) {
      bumperFlash[k] = Math.max(0, bumperFlash[k] - dt * 5.5);
    }
    for (const k of Object.keys(slingFlash)) {
      slingFlash[k] = Math.max(0, slingFlash[k] - dt * 5.5);
    }
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.life -= dt;
      if (p.life <= 0) {
        particles.splice(i, 1);
        continue;
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy += 120 * dt;
    }
    for (let i = popups.length - 1; i >= 0; i--) {
      const pop = popups[i];
      pop.life -= dt;
      pop.y -= 36 * dt;
      if (pop.life <= 0) popups.splice(i, 1);
    }
    if (shakeMag > 0.1) {
      shakeX = Math.sin(timeSec * 85) * shakeMag;
      shakeY = Math.cos(timeSec * 97) * shakeMag * 0.6;
      shakeMag *= Math.pow(0.002, dt);
    } else {
      shakeMag = 0;
      shakeX = 0;
      shakeY = 0;
    }
  }

  function render(snap, timeSec, dt) {
    updateFx(dt, timeSec);
    if (!artCache) return;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, proj.viewW, proj.viewH);
    ctx.translate(shakeX, shakeY);

    // 1. 静的テーブル背景
    ctx.drawImage(artCache, 0, 0, proj.viewW, proj.viewH);

    // 2. 盤面 LED 群
    drawCenterConsoleLights(snap, timeSec);
    drawRolloverLights(snap, timeSec);
    drawKickbackAndGravity(snap, timeSec);

    // 3. ワームホール＆ミッションホール
    drawHoles(snap, timeSec);

    // 4. スリングショット
    drawSlingshots();

    // 5. ドロップターゲット＆ミッションターゲット
    drawTargets(snap, timeSec);

    // 6. バンパー
    drawBumpers(snap);

    // 7. プランジャーバネ＆チャージゲージ
    drawPlunger(snap);

    // 8. layer = 0 のボール（影・残像・金属球）
    for (const b of snap.balls) {
      if (b.layer === 0 && !b.held) drawBall(b, 0);
    }

    // 9. 左右立体フリッパー
    for (const def of table.flippers) {
      drawFlipper(def, snap.flippers[def.side], snap.tilted);
    }

    // 10. ハイパースペース高架ランプ（半透明チューブ＆上層ボール）
    drawHyperspaceRamp(snap, timeSec);
    for (const b of snap.balls) {
      if (b.layer === 1 && !b.held) {
        drawBall(b, table.rampHeightAt(b.x, b.y));
      }
    }

    // 11. パーティクル火花＆スコアポップアップ
    drawParticles();
    drawPopups();

    // 12. TILT オーバーレイ
    if (snap.tilted) {
      ctx.save();
      ctx.fillStyle = 'rgba(239, 68, 68, 0.14)';
      ctx.fillRect(0, 0, proj.viewW, proj.viewH);
      const center = proj.project(279, 460, 20);
      ctx.font = `900 ${Math.round(52 * proj.scale)}px "Segoe UI", system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillStyle = '#fca5a5';
      ctx.strokeStyle = '#7f1d1d';
      ctx.lineWidth = 6;
      ctx.strokeText('TILT!', center.x, center.y);
      ctx.fillText('TILT!', center.x, center.y);
      ctx.restore();
    }

    ctx.restore();
  }

  function drawCenterConsoleLights(snap, timeSec) {
    const { x: cx, y: cy, radius: cr } = table.centerEmblem;

    // 階級9灯（円周上）
    for (let i = 0; i < 9; i++) {
      const ang = -Math.PI * 0.8 + (i / 8) * Math.PI * 1.6 - Math.PI * 0.5;
      const lx = cx + Math.cos(ang) * (cr * 0.94);
      const ly = cy + Math.sin(ang) * (cr * 0.78);
      const lit = i < snap.rankLevel;
      const isCurrent = i === snap.rankLevel - 1;
      const pulse = isCurrent ? 0.75 + 0.25 * Math.sin(timeSec * 6) : 1;
      drawLed(lx, ly, 6.2, lit ? snap.rankColor : '#1e293b', lit ? pulse : 0.4, lit);
    }

    // 燃料 5 灯（円内部下寄りアーチ）
    const fuelRatio = snap.fuel / snap.fuelMax;
    const fuelLitCount = Math.ceil(fuelRatio * 5);
    for (let i = 0; i < 5; i++) {
      const fx = cx - 44 + i * 22;
      const fy = cy + 28;
      const lit = i < fuelLitCount && snap.fuel > 0;
      const isLow = snap.fuel <= 25;
      const color = isLow ? '#ef4444' : i < 2 ? '#fb923c' : '#4ade80';
      const pulse = isLow && lit ? (Math.sin(timeSec * 12) > 0 ? 1 : 0.35) : 1;
      drawLed(fx, fy, 6, lit ? color : '#1e293b', lit ? pulse : 0.35, lit);
    }

    // 中央ミッション・フィールド倍率表示
    const cp = proj.project(cx, cy - 8);
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = snap.fieldMultiplier > 1 ? '#facc15' : '#38bdf8';
    ctx.font = `900 ${Math.round(24 * cp.s)}px "Courier New", monospace`;
    ctx.fillText(`${snap.fieldMultiplier}X`, cp.x, cp.y);

    const mp = proj.project(cx, cy + 54);
    ctx.fillStyle = snap.mission.active ? '#4ade80' : snap.mission.armed ? '#facc15' : '#64748b';
    ctx.font = `700 ${Math.round(9.5 * mp.s)}px "Segoe UI", system-ui, sans-serif`;
    const mText = snap.mission.active
      ? `${snap.mission.progress}/${snap.mission.goal}`
      : snap.mission.armed
        ? 'SHOOT HOLE'
        : 'MISSION';
    ctx.fillText(mText, mp.x, mp.y);
    ctx.restore();
  }

  function drawRolloverLights(snap, timeSec) {
    const blink = Math.sin(timeSec * 10) > 0;
    for (const ro of table.rollovers) {
      let color = '#334155';
      let lit = false;
      if (ro.kind === 'reentry') {
        const isLit = snap.reentryLit[ro.index];
        const isSkill = snap.skillShotActive && ro.index === snap.skillShotLane;
        lit = isLit || (isSkill && blink);
        color = isSkill && blink ? '#facc15' : isLit ? '#38bdf8' : '#1e293b';
      } else if (ro.kind === 'fuel') {
        lit = snap.fuel < 95 && (Math.floor(timeSec * 4) % 3 === ro.index);
        color = lit ? '#fb923c' : '#451a03';
      } else if (ro.kind === 'inlane' || ro.kind === 'outlane') {
        lit = snap.fieldMultiplier > 1;
        color = lit ? '#38bdf8' : '#1e293b';
      }
      drawLed(ro.x, ro.y, 9, color, lit ? 0.95 : 0.45, lit);
    }
  }

  function drawKickbackAndGravity(snap, timeSec) {
    const blink = 0.65 + 0.35 * Math.sin(timeSec * 8);
    const kb = table.kickbackSensor;
    drawLed(
      kb.x,
      kb.y,
      11,
      snap.kickbackActive ? '#38bdf8' : '#1e293b',
      snap.kickbackActive ? blink : 0.3,
      snap.kickbackActive,
    );

    const gw = table.gravityWell;
    const p = proj.project(gw.x, gw.y);
    ctx.save();
    ctx.beginPath();
    ctx.arc(p.x, p.y, gw.r * p.s, 0, Math.PI * 2);
    if (snap.gravityWellActive) {
      const g = ctx.createRadialGradient(p.x, p.y, 2, p.x, p.y, gw.r * p.s * 1.4);
      g.addColorStop(0, 'rgba(232, 121, 249, 0.9)');
      g.addColorStop(0.55, 'rgba(56, 189, 248, 0.45)');
      g.addColorStop(1, 'rgba(56, 189, 248, 0)');
      ctx.fillStyle = g;
      ctx.fill();
    } else {
      ctx.fillStyle = 'rgba(15, 23, 42, 0.65)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(100, 116, 139, 0.35)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawHoles(snap, timeSec) {
    for (const h of table.holes) {
      const p = proj.project(h.x, h.y);
      const r = h.r * p.s;
      const isWorm = h.kind === 'wormhole';
      ctx.save();

      // 外側ネオンオーラ
      const auraColor = isWorm
        ? 'rgba(192, 132, 252, 0.6)'
        : snap.mission.armed
          ? 'rgba(250, 204, 21, 0.85)'
          : 'rgba(250, 204, 21, 0.4)';
      const grad = ctx.createRadialGradient(p.x, p.y, r * 0.2, p.x, p.y, r * 1.55);
      grad.addColorStop(0, '#020617');
      grad.addColorStop(0.62, isWorm ? '#3b0764' : '#422006');
      grad.addColorStop(1, auraColor.replace(/[\d.]+\)$/, '0)'));
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(p.x, p.y, r * 1.55, 0, Math.PI * 2);
      ctx.fill();

      // 渦巻きリング
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fillStyle = '#020617';
      ctx.fill();
      ctx.strokeStyle = isWorm ? '#c084fc' : '#facc15';
      ctx.lineWidth = (snap.mission.armed && !isWorm ? 3 : 2) * p.s;
      ctx.stroke();

      ctx.beginPath();
      const rot = timeSec * (isWorm ? 3.5 : 1.8);
      ctx.arc(p.x, p.y, r * 0.65, rot, rot + Math.PI * 1.35);
      ctx.strokeStyle = isWorm ? '#e879f9' : '#fde047';
      ctx.lineWidth = 2 * p.s;
      ctx.stroke();

      ctx.restore();
    }
  }

  function drawSlingshots() {
    for (const s of table.slingshots) {
      const flash = slingFlash[s.id] ?? 0;
      const p0 = proj.project(s.pts[0].x, s.pts[0].y, 6);
      const p1 = proj.project(s.pts[1].x, s.pts[1].y, 6);
      const p2 = proj.project(s.pts[2].x, s.pts[2].y, 6);

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.closePath();
      ctx.fillStyle = flash > 0.1 ? `rgba(250, 204, 21, ${0.45 + flash * 0.5})` : '#1e293b';
      ctx.fill();
      ctx.lineWidth = 3.5 * proj.scale;
      ctx.strokeStyle = flash > 0.1 ? '#fef08a' : '#38bdf8';
      ctx.stroke();

      // キッカー面のゴム
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.strokeStyle = flash > 0.1 ? '#ffffff' : '#fb923c';
      ctx.lineWidth = 4.5 * proj.scale;
      ctx.stroke();
      ctx.restore();
    }
  }

  function drawTargets(snap, timeSec) {
    // ドロップターゲット（右中段）
    for (const t of table.dropTargets) {
      const active = snap.dropTargetsActive[t.index];
      const a = proj.project(t.ax, t.ay, active ? 10 : 1);
      const b = proj.project(t.bx, t.by, active ? 10 : 1);
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineWidth = (active ? 7 : 3) * proj.scale;
      ctx.strokeStyle = active ? '#f43f5e' : '#334155';
      if (active) {
        ctx.shadowColor = '#fb7185';
        ctx.shadowBlur = 10;
      }
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.restore();
    }

    // ミッションターゲット（左中段）
    const glow = 0.65 + 0.35 * Math.sin(timeSec * 6);
    for (const t of table.missionTargets) {
      const a = proj.project(t.ax, t.ay, 10);
      const b = proj.project(t.bx, t.by, 10);
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineWidth = 7 * proj.scale;
      ctx.strokeStyle = snap.mission.armed ? '#fde047' : '#f59e0b';
      ctx.globalAlpha = snap.mission.active ? 0.55 : glow;
      ctx.shadowColor = '#facc15';
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.restore();
    }
  }

  function drawBumpers(snap) {
    const info = snap.bumperInfo;
    for (const b of table.bumpers) {
      const flash = bumperFlash[b.id] ?? 0;
      const lift = flash * 6;
      const base = proj.project(b.x, b.y, 0);
      const cap = proj.project(b.x, b.y, 13 + lift);
      const r = b.r * base.s * (1 + flash * 0.14);

      ctx.save();
      // 影
      ctx.beginPath();
      ctx.arc(base.x, base.y + 4 * base.s, r * 1.05, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(0,0,0,0.55)';
      ctx.fill();

      // 光輪
      const aura = ctx.createRadialGradient(cap.x, cap.y, r * 0.4, cap.x, cap.y, r * 1.55);
      aura.addColorStop(0, info.glow);
      aura.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = aura;
      ctx.beginPath();
      ctx.arc(cap.x, cap.y, r * 1.55, 0, Math.PI * 2);
      ctx.fill();

      // メタリック側面ベース
      ctx.beginPath();
      ctx.arc(base.x, base.y, r * 0.96, 0, Math.PI * 2);
      ctx.fillStyle = '#334155';
      ctx.fill();
      ctx.lineWidth = 2 * base.s;
      ctx.strokeStyle = info.color;
      ctx.stroke();

      // 立体キャップ
      const capGrad = ctx.createRadialGradient(
        cap.x - r * 0.25,
        cap.y - r * 0.28,
        r * 0.1,
        cap.x,
        cap.y,
        r * 0.92,
      );
      capGrad.addColorStop(0, '#ffffff');
      capGrad.addColorStop(0.32, flash > 0.15 ? '#ffffff' : info.color);
      capGrad.addColorStop(1, '#0f172a');
      ctx.beginPath();
      ctx.arc(cap.x, cap.y, r * 0.92, 0, Math.PI * 2);
      ctx.fillStyle = capGrad;
      ctx.fill();
      ctx.lineWidth = 2 * cap.s;
      ctx.strokeStyle = '#e2e8f0';
      ctx.stroke();

      // 中央レベル番号
      ctx.fillStyle = '#0f172a';
      ctx.font = `900 ${Math.round(12 * cap.s)}px "Segoe UI", system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(`L${snap.bumpersLevel}`, cap.x, cap.y);
      ctx.restore();
    }
  }

  function drawPlunger(snap) {
    const x = PLUNGER.x;
    const pullOffset = snap.plungerCharge * 34;
    const headY = PLUNGER.restY + 14 + pullOffset;
    const botY = 985;

    const head = proj.project(x, headY, 8);
    const bot = proj.project(x, botY, 4);

    ctx.save();
    // コイルスプリング
    ctx.strokeStyle = snap.plungerCharge > 0.75 ? '#f97316' : '#94a3b8';
    ctx.lineWidth = 2.5 * head.s;
    ctx.beginPath();
    const coils = 8;
    for (let i = 0; i <= coils; i++) {
      const t = i / coils;
      const cy = head.y + (bot.y - head.y) * t;
      const cx = head.x + (i % 2 === 0 ? -9 : 9) * head.s;
      if (i === 0) ctx.moveTo(head.x, head.y);
      else ctx.lineTo(cx, cy);
    }
    ctx.stroke();

    // プランジャーヘッド
    ctx.fillStyle = '#e2e8f0';
    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 1.5;
    ctx.fillRect(head.x - 13 * head.s, head.y - 4 * head.s, 26 * head.s, 8 * head.s);
    ctx.strokeRect(head.x - 13 * head.s, head.y - 4 * head.s, 26 * head.s, 8 * head.s);

    // チャージバー（ボール待機中は常時フレーム＋スキルショット帯を表示）
    if (snap.ballWaitingLaunch) {
      const barTop = proj.project(x - 22, 790);
      const barBot = proj.project(x - 22, 940);
      const barW = Math.max(8, 9 * head.s);
      const barH = barBot.y - barTop.y;
      ctx.fillStyle = 'rgba(2, 6, 23, 0.88)';
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.55)';
      ctx.lineWidth = 1.2;
      ctx.fillRect(barTop.x - barW / 2, barTop.y, barW, barH);
      ctx.strokeRect(barTop.x - barW / 2, barTop.y, barW, barH);

      // スキルショット目安帯（30%〜65%）
      const skillBot = barBot.y - barH * 0.3;
      const skillTop = barBot.y - barH * 0.65;
      ctx.fillStyle = 'rgba(250, 204, 21, 0.28)';
      ctx.fillRect(barTop.x - barW / 2 + 1, skillTop, barW - 2, skillBot - skillTop);
      ctx.strokeStyle = 'rgba(250, 204, 21, 0.85)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(barTop.x - barW / 2 - 2, skillTop);
      ctx.lineTo(barTop.x + barW / 2 + 2, skillTop);
      ctx.moveTo(barTop.x - barW / 2 - 2, skillBot);
      ctx.lineTo(barTop.x + barW / 2 + 2, skillBot);
      ctx.stroke();

      if (snap.plungerCharge > 0.01) {
        const fillH = barH * snap.plungerCharge;
        ctx.fillStyle =
          snap.plungerCharge > 0.72 ? '#ef4444' : snap.plungerCharge >= 0.3 ? '#facc15' : '#38bdf8';
        ctx.fillRect(barTop.x - barW / 2 + 1, barBot.y - fillH, barW - 2, fillH);

        ctx.font = `900 ${Math.max(10, Math.round(11 * head.s))}px "Courier New", monospace`;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#fef08a';
        ctx.strokeStyle = 'rgba(2, 6, 23, 0.9)';
        ctx.lineWidth = 3;
        const pctLabel = `${Math.round(snap.plungerCharge * 100)}%`;
        ctx.strokeText(pctLabel, barTop.x - barW / 2 - 5, barBot.y - fillH);
        ctx.fillText(pctLabel, barTop.x - barW / 2 - 5, barBot.y - fillH);
      }
    }
    ctx.restore();
  }

  function drawFlipper(def, fState, tilted) {
    const angle = fState.angle;
    const ax = def.pivotX;
    const ay = def.pivotY;
    const bx = ax + Math.cos(angle) * def.length;
    const by = ay + Math.sin(angle) * def.length;

    const a0 = proj.project(ax, ay, 0);
    const b0 = proj.project(bx, by, 0);
    const a1 = proj.project(ax, ay, 11);
    const b1 = proj.project(bx, by, 11);

    const drawCapsule = (pa, pb, ra, rb, fill, stroke) => {
      const ang = Math.atan2(pb.y - pa.y, pb.x - pa.x);
      ctx.beginPath();
      ctx.arc(pa.x, pa.y, ra, ang + Math.PI / 2, ang + (Math.PI * 3) / 2);
      ctx.arc(pb.x, pb.y, rb, ang - Math.PI / 2, ang + Math.PI / 2);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
      if (stroke) {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = 2 * pa.s;
        ctx.stroke();
      }
    };

    ctx.save();
    // 落とし影
    drawCapsule(
      { x: a0.x, y: a0.y + 4 * a0.s, s: a0.s },
      { x: b0.x, y: b0.y + 4 * b0.s, s: b0.s },
      def.baseRadius * a0.s,
      def.tipRadius * b0.s,
      'rgba(0,0,0,0.48)',
      null,
    );
    // 側面ボディ
    drawCapsule(
      a0,
      b0,
      def.baseRadius * a0.s,
      def.tipRadius * b0.s,
      tilted ? '#475569' : '#0284c7',
      null,
    );
    // 上面
    const grad = ctx.createLinearGradient(a1.x, a1.y, b1.x, b1.y);
    if (tilted) {
      grad.addColorStop(0, '#94a3b8');
      grad.addColorStop(1, '#475569');
    } else {
      grad.addColorStop(0, '#f8fafc');
      grad.addColorStop(0.55, '#cbd5e1');
      grad.addColorStop(1, '#38bdf8');
    }
    drawCapsule(
      a1,
      b1,
      def.baseRadius * a1.s,
      def.tipRadius * b1.s,
      grad,
      tilted ? '#334155' : '#0ea5e9',
    );
    // 軸ピン
    ctx.beginPath();
    ctx.arc(a1.x, a1.y, def.baseRadius * 0.45 * a1.s, 0, Math.PI * 2);
    ctx.fillStyle = '#0f172a';
    ctx.fill();
    ctx.restore();
  }

  function drawHyperspaceRamp(snap, timeSec) {
    const left = table.rampLeftPts;
    const right = table.rampRightPts;
    if (left.length < 2) return;

    const pulse = 0.55 + 0.45 * Math.sin(timeSec * 4.5);
    ctx.save();

    // 高架半透明デッキ
    ctx.beginPath();
    for (let i = 0; i < left.length; i++) {
      const z = table.rampHeightAt(table.rampCenterline[i].x, table.rampCenterline[i].y);
      const p = proj.project(left[i].x, left[i].y, z);
      if (i === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    }
    for (let i = right.length - 1; i >= 0; i--) {
      const z = table.rampHeightAt(table.rampCenterline[i].x, table.rampCenterline[i].y);
      const p = proj.project(right[i].x, right[i].y, z);
      ctx.lineTo(p.x, p.y);
    }
    ctx.closePath();
    ctx.fillStyle = snap.balls.some((b) => b.layer === 1)
      ? 'rgba(168, 85, 247, 0.28)'
      : 'rgba(56, 189, 248, 0.08)';
    ctx.fill();

    // 左右ワイヤーレール（ネオン発光）
    const drawRail = (pts, strokeStyle) => {
      ctx.beginPath();
      for (let i = 0; i < pts.length; i++) {
        const z = table.rampHeightAt(table.rampCenterline[i].x, table.rampCenterline[i].y) + 4;
        const p = proj.project(pts[i].x, pts[i].y, z);
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.strokeStyle = strokeStyle;
      ctx.lineWidth = 2.6 * proj.scale;
      ctx.stroke();
    };
    const railColor = `rgba(192, 132, 252, ${0.42 + pulse * 0.35})`;
    drawRail(left, railColor);
    drawRail(right, railColor);

    ctx.restore();
  }

  function drawBall(b, z) {
    // 残像
    for (let i = 0; i < b.trail.length; i++) {
      const tr = b.trail[i];
      const alpha = ((i + 1) / b.trail.length) * 0.28;
      const tz = tr.layer === 1 ? table.rampHeightAt(tr.x, tr.y) : 0;
      const tp = proj.project(tr.x, tr.y, tz + b.r * 0.6);
      ctx.beginPath();
      ctx.arc(tp.x, tp.y, b.r * tp.s * (0.45 + 0.5 * ((i + 1) / b.trail.length)), 0, Math.PI * 2);
      ctx.fillStyle = tr.layer === 1 ? `rgba(216,180,254,${alpha})` : `rgba(125,211,252,${alpha})`;
      ctx.fill();
    }

    // 影
    const shadowPos = proj.project(b.x, b.y, 0);
    const r = b.r * proj.project(b.x, b.y, z + b.r * 0.7).s;
    ctx.beginPath();
    ctx.ellipse(
      shadowPos.x + 2 * shadowPos.s,
      shadowPos.y + 4 * shadowPos.s,
      r * 0.95,
      r * 0.7,
      0,
      0,
      Math.PI * 2,
    );
    ctx.fillStyle = `rgba(0,0,0,${Math.max(0.22, 0.52 - z * 0.006)})`;
    ctx.fill();

    // 金属球本体
    const p = proj.project(b.x, b.y, z + b.r * 0.7);
    const grad = ctx.createRadialGradient(p.x - r * 0.32, p.y - r * 0.35, r * 0.08, p.x, p.y, r);
    grad.addColorStop(0, '#ffffff');
    grad.addColorStop(0.28, '#e2e8f0');
    grad.addColorStop(0.68, '#64748b');
    grad.addColorStop(1, '#0f172a');
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.4)';
    ctx.lineWidth = 0.8;
    ctx.stroke();
  }

  function drawLed(x, y, radius, color, alpha, glow) {
    const p = proj.project(x, y, 0);
    ctx.save();
    ctx.globalAlpha = alpha;
    if (glow) {
      ctx.shadowColor = color;
      ctx.shadowBlur = 12;
    }
    ctx.beginPath();
    ctx.arc(p.x, p.y, radius * p.s, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.35)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }

  function drawParticles() {
    for (const pt of particles) {
      const p = proj.project(pt.x, pt.y, 12);
      ctx.save();
      ctx.globalAlpha = Math.max(0, pt.life / pt.maxLife);
      ctx.fillStyle = pt.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, pt.r * p.s, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  function drawPopups() {
    for (const pop of popups) {
      const p = proj.project(pop.x, pop.y, 26);
      ctx.save();
      ctx.globalAlpha = Math.min(1, (pop.life / pop.maxLife) * 1.4);
      ctx.font = `900 ${Math.round(14 * p.s)}px "Courier New", monospace`;
      ctx.textAlign = 'center';
      ctx.fillStyle = pop.color;
      ctx.strokeStyle = 'rgba(2, 6, 23, 0.9)';
      ctx.lineWidth = 3.5;
      ctx.strokeText(pop.text, p.x, p.y);
      ctx.fillText(pop.text, p.x, p.y);
      ctx.restore();
    }
  }

  return {
    resize,
    render,
    onGameEvent,
    getProjection: () => proj,
  };
}
