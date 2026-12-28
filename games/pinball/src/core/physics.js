/**
 * ピンボール物理エンジン（純粋ロジック・Nodeテスト対応）。
 * - 固定ステップを 8 サブステップ（高速時は移動量 <= 0.35R に動的細分化）で解く
 * - 回転テーパーカプセル・フリッパーの接触点接線速度を正確に適用する
 * - layer=0（メイン盤面）と layer=1（高架ハイパースペースランプ）の 2 層衝突
 */

import { closestPointOnSegment, clamp, dot } from './vec2.js';

/**
 * テーパーカプセル（フリッパー）との衝突を解決し、接線速度を反映する。
 * @param {object} ball
 * @param {object} flipperDef
 * @param {object} flipperState
 * @param {object} cfg
 * @param {boolean} tilted
 */
function collideFlipper(ball, flipperDef, flipperState, cfg, tilted) {
  const angle = flipperState.angle;
  const omega = tilted ? 0 : flipperState.omega;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const ax = flipperDef.pivotX;
  const ay = flipperDef.pivotY;
  const bx = ax + cos * flipperDef.length;
  const by = ay + sin * flipperDef.length;

  const cp = closestPointOnSegment(ball, { x: ax, y: ay }, { x: bx, y: by });
  const localR = flipperDef.baseRadius + (flipperDef.tipRadius - flipperDef.baseRadius) * cp.t;
  const minDist = ball.r + localR;
  const distSq = cp.distSq;

  if (distSq >= minDist * minDist) return false;

  const dist = Math.sqrt(distSq);
  let nx;
  let ny;
  if (dist > 1e-6) {
    nx = (ball.x - cp.x) / dist;
    ny = (ball.y - cp.y) / dist;
  } else {
    // 完全に重なった場合はフリッパー上向き法線へ逃がす
    nx = sin;
    ny = -cos;
    if (ny > 0) {
      nx = -nx;
      ny = -ny;
    }
  }

  // 押し出し
  const overlap = minDist - dist;
  ball.x += nx * overlap;
  ball.y += ny * overlap;

  // 接触点でのフリッパー接線速度 v_surf = (-omega * r.y, omega * r.x)
  const rx = cp.x - ax;
  const ry = cp.y - ay;
  const svx = -omega * ry;
  const svy = omega * rx;

  const rvx = ball.vx - svx;
  const rvy = ball.vy - svy;
  const vn = rvx * nx + rvy * ny;

  if (vn >= 0) return false;

  const isSwingingUp =
    (flipperDef.side === 'left' && omega < -0.5) ||
    (flipperDef.side === 'right' && omega > 0.5);
  const restitution = isSwingingUp
    ? cfg.flipper.activeRestitution
    : cfg.flipper.restRestitution;

  const j = -(1 + restitution) * vn;
  ball.vx += j * nx;
  ball.vy += j * ny;

  // 押し上げスイング時は先端ほど強い打ち出し感を足す
  if (isSwingingUp && ny < -0.15) {
    const leverBoost = (0.35 + 0.65 * cp.t) * cfg.flipper.swingBoost;
    ball.vx += svx * leverBoost;
    ball.vy += svy * leverBoost;
  } else if (Math.abs(omega) < 0.1 && Math.abs(vn) < 120) {
    // トラップ時に軽く転がり摩擦を与えてボール止めしやすくする
    const tx = -ny;
    const ty = nx;
    const vt = ball.vx * tx + ball.vy * ty;
    ball.vx -= tx * vt * 0.06;
    ball.vy -= ty * vt * 0.06;
  }

  return true;
}

/**
 * 静的壁セグメントとの衝突解決。
 */
function collideSegment(ball, seg) {
  const cp = closestPointOnSegment(ball, { x: seg.ax, y: seg.ay }, { x: seg.bx, y: seg.by });
  const rSq = ball.r * ball.r;
  if (cp.distSq >= rSq) return null;

  const dist = Math.sqrt(cp.distSq);
  let nx;
  let ny;
  if (dist > 1e-6) {
    nx = (ball.x - cp.x) / dist;
    ny = (ball.y - cp.y) / dist;
  } else {
    const dx = seg.bx - seg.ax;
    const dy = seg.by - seg.ay;
    const l = Math.hypot(dx, dy) || 1;
    nx = -dy / l;
    ny = dx / l;
  }

  const overlap = ball.r - dist;
  ball.x += nx * overlap;
  ball.y += ny * overlap;

  const vn = ball.vx * nx + ball.vy * ny;
  if (vn < 0) {
    const j = -(1 + seg.restitution) * vn;
    ball.vx += j * nx;
    ball.vy += j * ny;
  }

  return { nx, ny, cx: cp.x, cy: cp.y, vn };
}

/**
 * ワンウェイゲートとの衝突解決（passNormal 方向の移動のみ透過）。
 */
function collideOneWayGate(ball, gate) {
  const cp = closestPointOnSegment(ball, { x: gate.ax, y: gate.ay }, { x: gate.bx, y: gate.by });
  if (cp.distSq >= ball.r * ball.r) return false;

  const pn = gate.passNormal;
  const velDot = ball.vx * pn.x + ball.vy * pn.y;
  // 許可方向へ進んでいるときは素通りさせる
  if (velDot >= 0) return false;

  const sideDot = (ball.x - cp.x) * pn.x + (ball.y - cp.y) * pn.y;
  // すでに進入側(裏側)深くにいるボールを閉じ込めないよう、表側から来たときだけ止める
  if (sideDot < -ball.r * 0.25) return false;

  const dist = Math.sqrt(cp.distSq);
  const overlap = ball.r - sideDot;
  if (overlap > 0 && dist < ball.r) {
    ball.x += pn.x * overlap;
    ball.y += pn.y * overlap;
  }
  const j = -(1 + gate.restitution) * velDot;
  ball.vx += j * pn.x;
  ball.vy += j * pn.y;
  return true;
}

/**
 * 同一レイヤーのボール同士の弾性衝突。
 */
function collideBalls(a, b) {
  if (a.layer !== b.layer || a.held || b.held) return;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const minDist = a.r + b.r;
  const distSq = dx * dx + dy * dy;
  if (distSq >= minDist * minDist || distSq < 1e-8) return;

  const dist = Math.sqrt(distSq);
  const nx = dx / dist;
  const ny = dy / dist;
  const overlap = (minDist - dist) * 0.5;
  a.x -= nx * overlap;
  a.y -= ny * overlap;
  b.x += nx * overlap;
  b.y += ny * overlap;

  const rvx = b.vx - a.vx;
  const rvy = b.vy - a.vy;
  const vn = rvx * nx + rvy * ny;
  if (vn >= 0) return;

  const restitution = 0.85;
  const impulse = (-(1 + restitution) * vn) * 0.5;
  a.vx -= impulse * nx;
  a.vy -= impulse * ny;
  b.vx += impulse * nx;
  b.vy += impulse * ny;
}

/**
 * 1 フレーム分の物理シミュレーションを進める。
 * @param {object} state エンジン内部状態（直接更新する）
 * @param {object} table buildTableData() の戻り値
 * @param {object} input { leftFlipper, rightFlipper }
 * @param {number} dt 秒
 * @param {object} cfg 設定
 * @param {ReturnType<import('../../../_shared/core/rng.js').createRng>} rng
 * @param {(ev: object) => void} emitEvent
 */
export function stepPhysics(state, table, input, dt, cfg, rng, emitEvent) {
  if (dt <= 0) return;

  // 最大速度からサブステップ数を決定（高速時のすり抜けゼロ保証）
  let maxSpeed = 0;
  for (const ball of state.balls) {
    if (ball.held) continue;
    const sp = Math.hypot(ball.vx, ball.vy);
    if (sp > maxSpeed) maxSpeed = sp;
  }
  const maxStepMove = cfg.table.ballRadius * cfg.table.maxSubstepMoveRatio;
  const neededSubsteps = Math.ceil((maxSpeed * dt) / maxStepMove);
  const substeps = clamp(Math.max(cfg.table.substeps, neededSubsteps), cfg.table.substeps, 28);
  const sdt = dt / substeps;

  // 各種クールダウンを減少
  for (const k of Object.keys(state.bumperCooldowns)) {
    state.bumperCooldowns[k] = Math.max(0, state.bumperCooldowns[k] - dt);
  }
  for (const k of Object.keys(state.slingCooldowns)) {
    state.slingCooldowns[k] = Math.max(0, state.slingCooldowns[k] - dt);
  }
  for (const k of Object.keys(state.targetCooldowns)) {
    state.targetCooldowns[k] = Math.max(0, state.targetCooldowns[k] - dt);
  }
  state.kickbackCooldown = Math.max(0, state.kickbackCooldown - dt);

  for (let step = 0; step < substeps; step++) {
    // 1. フリッパー角度・角速度更新
    for (const def of table.flippers) {
      const fState = state.flippers[def.side];
      const pressed = !state.tilted && (def.side === 'left' ? !!input.leftFlipper : !!input.rightFlipper);
      const target = pressed ? def.activeAngle : def.restAngle;
      const speed = pressed ? cfg.flipper.upSpeed : cfg.flipper.downSpeed;
      const diff = target - fState.angle;
      const maxDelta = speed * sdt;
      const prevAngle = fState.angle;
      if (Math.abs(diff) <= maxDelta) {
        fState.angle = target;
      } else {
        fState.angle += Math.sign(diff) * maxDelta;
      }
      fState.omega = (fState.angle - prevAngle) / sdt;
    }

    // 2. 各ボール積分 & 衝突解決
    for (const ball of state.balls) {
      if (ball.reenterCooldown > 0) {
        ball.reenterCooldown = Math.max(0, ball.reenterCooldown - sdt);
      }
      if (ball.kickbackPassTimer > 0) {
        ball.kickbackPassTimer = Math.max(0, ball.kickbackPassTimer - sdt);
      }

      if (ball.held) {
        ball.holdTimer -= sdt;
        if (ball.holdTimer <= 0) {
          releaseHeldBall(ball, table, cfg, rng, emitEvent);
        }
        continue;
      }

      // プランジャー待機中のボールはバネ先端に載せる
      if (ball.inPlunger && !ball.launched) {
        ball.x = cfg.plunger.x;
        ball.y = cfg.plunger.restY;
        ball.vx = 0;
        ball.vy = 0;
        continue;
      }

      // 重力・空気抵抗
      ball.vy += cfg.table.gravity * sdt;
      const drag = Math.max(0, 1 - cfg.table.ballAirDrag * sdt);
      ball.vx *= drag;
      ball.vy *= drag;

      // 最高速度クランプ
      const sp = Math.hypot(ball.vx, ball.vy);
      if (sp > cfg.table.maxSpeed) {
        const s = cfg.table.maxSpeed / sp;
        ball.vx *= s;
        ball.vy *= s;
      }

      ball.x += ball.vx * sdt;
      ball.y += ball.vy * sdt;

      // 極端に弱い発射でプランジャーレーンを抜けきれず底へ戻った場合は再装填する
      if (
        ball.inPlunger &&
        ball.launched &&
        ball.y >= cfg.plunger.restY - 4 &&
        ball.vy >= 0 &&
        ball.x > cfg.table.plungerDividerX
      ) {
        ball.launched = false;
        ball.x = cfg.plunger.x;
        ball.y = cfg.plunger.restY;
        ball.vx = 0;
        ball.vy = 0;
        continue;
      }

      // プランジャーレーンを抜けたらフラグを落とす
      if (ball.inPlunger && ball.x < cfg.table.plungerDividerX - ball.r) {
        ball.inPlunger = false;
        emitEvent({ type: 'ball_entered_play', ballId: ball.id });
      }

      // レイヤー別処理
      if (ball.layer === 1) {
        handleRampLayer(ball, table, cfg, emitEvent);
        continue;
      }

      // --- layer = 0 (メイン盤面) ---
      for (const wall of table.walls) {
        if (
          wall.kind === 'deflector_wall' &&
          (ball.kickbackPassTimer ?? 0) > 0 &&
          ball.vy < 0 &&
          ball.x < 80
        ) {
          continue;
        }
        collideSegment(ball, wall);
      }

      // ワンウェイゲート
      for (const gate of table.oneWayGates) {
        collideOneWayGate(ball, gate);
      }

      // 丸ゴムガードポスト（仕切り上端でボールを弾き返す真円コライダー）
      if (table.posts) {
        for (const post of table.posts) {
          const dx = ball.x - post.x;
          const dy = ball.y - post.y;
          const minDist = ball.r + post.r;
          const distSq = dx * dx + dy * dy;
          if (distSq < minDist * minDist) {
            const dist = Math.sqrt(distSq) || 0.001;
            const nx = dx / dist;
            const ny = dy / dist;
            ball.x = post.x + nx * (minDist + 0.2);
            ball.y = post.y + ny * (minDist + 0.2);
            const vn = ball.vx * nx + ball.vy * ny;
            if (vn < 0) {
              const j = -(1 + post.restitution) * vn;
              ball.vx += j * nx;
              ball.vy += j * ny;
            }
          }
        }
      }

      // フリッパー
      for (const def of table.flippers) {
        collideFlipper(ball, def, state.flippers[def.side], cfg, state.tilted);
      }

      // スリングショット斜辺キッカー
      for (const s of table.slingshots) {
        const cp = closestPointOnSegment(
          ball,
          { x: s.kicker.ax, y: s.kicker.ay },
          { x: s.kicker.bx, y: s.kicker.by },
        );
        if (cp.distSq < ball.r * ball.r) {
          const dist = Math.sqrt(cp.distSq);
          const nx = s.normal.x;
          const ny = s.normal.y;
          ball.x += nx * (ball.r - dist + 0.5);
          ball.y += ny * (ball.r - dist + 0.5);
          const vn = ball.vx * nx + ball.vy * ny;
          if (!state.tilted && (state.slingCooldowns[s.id] ?? 0) <= 0 && vn < 40) {
            const kick = Math.max(cfg.slingshot.minBounceSpeed, Math.abs(vn) * 1.15);
            ball.vx += (kick - vn) * nx;
            ball.vy += (kick - vn) * ny;
            state.slingCooldowns[s.id] = cfg.slingshot.cooldownSec;
            emitEvent({ type: 'slingshot', id: s.id, x: cp.x, y: cp.y });
          } else if (vn < 0) {
            ball.vx -= 1.45 * vn * nx;
            ball.vy -= 1.45 * vn * ny;
          }
        }
      }

      // アタックバンパー
      for (const b of table.bumpers) {
        const dx = ball.x - b.x;
        const dy = ball.y - b.y;
        const minDist = ball.r + b.r;
        const distSq = dx * dx + dy * dy;
        if (distSq < minDist * minDist) {
          const dist = Math.sqrt(distSq) || 0.001;
          const nx = dx / dist;
          const ny = dy / dist;
          ball.x = b.x + nx * (minDist + 0.3);
          ball.y = b.y + ny * (minDist + 0.3);
          const vn = ball.vx * nx + ball.vy * ny;
          if (!state.tilted && (state.bumperCooldowns[b.id] ?? 0) <= 0) {
            const kick = Math.max(cfg.bumper.minBounceSpeed, Math.abs(vn) * 1.12);
            ball.vx += (kick - vn) * nx;
            ball.vy += (kick - vn) * ny;
            state.bumperCooldowns[b.id] = cfg.bumper.cooldownSec;
            emitEvent({ type: 'bumper', id: b.id, x: b.x, y: b.y });
          } else if (vn < 0) {
            ball.vx -= 1.45 * vn * nx;
            ball.vy -= 1.45 * vn * ny;
          }
        }
      }

      // ドロップターゲット（立っているものだけ衝突）
      for (const t of table.dropTargets) {
        if (!state.dropTargetsActive[t.index]) continue;
        const hit = collideSegment(ball, t);
        if (hit && !state.tilted) {
          state.dropTargetsActive[t.index] = false;
          emitEvent({ type: 'drop_target', id: t.id, index: t.index, x: hit.cx, y: hit.cy });
        }
      }

      // ミッションターゲット（スタンドアップ）
      for (const t of table.missionTargets) {
        const hit = collideSegment(ball, t);
        if (hit && !state.tilted && (state.targetCooldowns[t.id] ?? 0) <= 0) {
          state.targetCooldowns[t.id] = cfg.missionTarget.cooldownSec;
          emitEvent({ type: 'mission_target', id: t.id, index: t.index, x: hit.cx, y: hit.cy });
        }
      }

      // ハイパースペースランプ入口チェック
      const ent = table.rampSensors.enter;
      const edx = ball.x - ent.x;
      const edy = ball.y - ent.y;
      if (edx * edx + edy * edy <= ent.r * ent.r && ball.vy < -cfg.ramp.enterMinUpSpeed) {
        ball.layer = 1;
        // 勢いがあるショットは爽快に一周できるようブーストする
        const spNow = Math.hypot(ball.vx, ball.vy);
        if (spNow >= 430) {
          ball.vy = Math.min(ball.vy, -cfg.ramp.boostSpeed);
          ball.vx = (ent.x - ball.x) * 4;
        }
        emitEvent({ type: 'ramp_enter', x: ball.x, y: ball.y });
        continue;
      }

      // ロールオーバーセンサー（状態保持で1回の通過につき1イベント）
      for (const ro of table.rollovers) {
        const dx = ball.x - ro.x;
        const dy = ball.y - ro.y;
        const inside = dx * dx + dy * dy <= (ro.r + ball.r * 0.45) ** 2;
        const wasInside = !!ball.sensorState[ro.id];
        if (inside && !wasInside && !state.tilted) {
          emitEvent({
            type: 'rollover',
            id: ro.id,
            kind: ro.kind,
            index: ro.index,
            x: ro.x,
            y: ro.y,
          });
        }
        ball.sensorState[ro.id] = inside;
      }

      // キックアウトホール（ミッション / ワームホール）
      if (ball.reenterCooldown <= 0 && !state.tilted) {
        for (const h of table.holes) {
          const dx = ball.x - h.x;
          const dy = ball.y - h.y;
          if (dx * dx + dy * dy <= h.r * h.r) {
            ball.held = true;
            ball.holdType = h.kind;
            ball.holdHoleId = h.id;
            ball.holdTimer = h.holdSec;
            ball.x = h.x;
            ball.y = h.y;
            ball.vx = 0;
            ball.vy = 0;
            emitEvent({ type: 'hole_enter', kind: h.kind, id: h.id, index: h.index ?? 0, x: h.x, y: h.y });
            break;
          }
        }
        if (ball.held) continue;
      }

      // キックバック（左アウトレーン救済）
      if (state.kickbackActive && !state.tilted && state.kickbackCooldown <= 0) {
        const kb = table.kickbackSensor;
        const dx = ball.x - kb.x;
        const dy = ball.y - kb.y;
        if (dx * dx + dy * dy <= kb.r * kb.r && ball.vy > -100) {
          ball.x = kb.launchX ?? 33.5;
          ball.vy = cfg.kickback.launchSpeedY;
          ball.vx = cfg.kickback.launchSpeedX;
          ball.kickbackPassTimer = cfg.kickback.passSec ?? 0.32;
          state.kickbackActive = false;
          state.kickbackCooldown = cfg.kickback.cooldownSec;
          emitEvent({ type: 'kickback', x: kb.x, y: kb.y });
        }
      }

      // グラビティウェル / ボールセーブ（中央下セーブホール）
      const gwActive = state.gravityWellTimer > 0 || state.ballSaveTimer > 0;
      if (gwActive && ball.reenterCooldown <= 0) {
        const gw = table.gravityWell;
        const dx = ball.x - gw.x;
        const dy = ball.y - gw.y;
        if (dx * dx + dy * dy <= gw.r * gw.r && ball.vy > 0) {
          ball.held = true;
          ball.holdType = 'gravity_well';
          ball.holdHoleId = 'gravity_well';
          ball.holdTimer = cfg.gravityWell.holdSec;
          ball.x = gw.x;
          ball.y = gw.y;
          ball.vx = 0;
          ball.vy = 0;
          emitEvent({ type: 'gravity_well_save', x: gw.x, y: gw.y });
        }
      }
    }

    // 3. ボール同士の衝突
    for (let i = 0; i < state.balls.length; i++) {
      for (let j = i + 1; j < state.balls.length; j++) {
        collideBalls(state.balls[i], state.balls[j]);
      }
    }
  }

  // 4. アンチスタック保険 & ドレイン判定
  for (const ball of state.balls) {
    if (ball.held || (ball.inPlunger && !ball.launched)) {
      ball.stuckTimer = 0;
      continue;
    }
    const sp = Math.hypot(ball.vx, ball.vy);
    if (sp < cfg.table.stuckSpeedThreshold && ball.y < cfg.table.drainY - 80) {
      ball.stuckTimer += dt;
      if (ball.stuckTimer >= cfg.table.stuckTimeSec) {
        const dir = rng.next() < 0.5 ? -1 : 1;
        ball.vx += dir * cfg.table.stuckKickSpeed * 0.7;
        ball.vy -= cfg.table.stuckKickSpeed * 0.7;
        ball.stuckTimer = 0;
        emitEvent({ type: 'anti_stuck', ballId: ball.id, x: ball.x, y: ball.y });
      }
    } else {
      ball.stuckTimer = 0;
    }
  }
}

/**
 * layer=1（高架ハイパースペースランプ）上の物理処理。
 */
function handleRampLayer(ball, table, cfg, emitEvent) {
  for (const wall of table.rampWalls) {
    collideSegment(ball, wall);
  }

  // ランプ上部アーチを右向きに走っているとき、失速して頂上で止まらないようガイド速度を保つ
  const apex = table.rampSensors.apex;
  if (ball.y <= apex.yMax && ball.x >= apex.xMin && ball.x <= apex.xMax && ball.vx > 0) {
    const sp = Math.hypot(ball.vx, ball.vy);
    if (sp < cfg.ramp.apexMinSpeed) {
      const boost = cfg.ramp.apexMinSpeed / (sp || 1);
      ball.vx *= boost;
      ball.vy *= boost;
    }
  }

  // 出口通過 → layer = 0 合流 + ランプ達成通知
  const exit = table.rampSensors.exit;
  if (ball.y >= exit.yThreshold && ball.x >= exit.xMin) {
    ball.layer = 0;
    ball.reenterCooldown = 0.25;
    emitEvent({ type: 'ramp_complete', x: ball.x, y: ball.y });
    return;
  }

  // 勢い不足で入口側へ逆戻り → layer = 0 へ安全復帰
  const rb = table.rampSensors.rollback;
  if (ball.x <= rb.xMax && ball.y >= rb.yThreshold && ball.vy > 0) {
    ball.layer = 0;
    emitEvent({ type: 'ramp_rollback', x: ball.x, y: ball.y });
  }
}

/**
 * ホールド中のボールを規定出口から射出する。
 */
function releaseHeldBall(ball, table, cfg, rng, emitEvent) {
  ball.held = false;
  ball.holdTimer = 0;

  if (ball.holdType === 'gravity_well') {
    ball.x = table.gravityWell.x;
    ball.y = table.gravityWell.y - 16;
    ball.vx = rng.range(-70, 70);
    ball.vy = cfg.gravityWell.launchSpeedY;
    ball.reenterCooldown = cfg.gravityWell.reenterCooldownSec;
    emitEvent({ type: 'gravity_well_eject', x: ball.x, y: ball.y });
    return;
  }

  const entryHole = table.holes.find((h) => h.id === ball.holdHoleId) ?? table.holes[0];
  const exitHole = table.holes.find((h) => h.id === entryHole.ejectTo) ?? entryHole;
  const jitter =
    entryHole.kind === 'wormhole' ? cfg.wormhole.jitterSpeed : cfg.missionHole.jitterSpeed;

  ball.x = exitHole.x;
  ball.y = exitHole.y;
  ball.vx = exitHole.ejectVel.x + rng.range(-jitter, jitter);
  ball.vy = exitHole.ejectVel.y + rng.range(-jitter, jitter);
  ball.reenterCooldown =
    entryHole.kind === 'wormhole'
      ? cfg.wormhole.reenterCooldownSec
      : cfg.missionHole.reenterCooldownSec;

  emitEvent({
    type: 'hole_eject',
    kind: entryHole.kind,
    fromId: entryHole.id,
    toId: exitHole.id,
    x: ball.x,
    y: ball.y,
  });
}
