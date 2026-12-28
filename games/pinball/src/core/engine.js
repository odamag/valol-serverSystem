/**
 * スペースピンボール ゲーム全体制御エンジン（純粋ロジック・Node テスト対応）。
 * 3球制・プランジャー・スキルショット・レーンチェンジ・ナッジ/TILT・マルチボール・
 * ミッション・9階級・リプレイボーナスを統合する。
 */

import { createRng } from '../../../_shared/core/rng.js';
import { makeConfig } from '../config.js';
import {
  advanceMissionProgress,
  createMissionState,
  getRankDef,
  grantExtraBall,
  onHyperspaceRampComplete,
  onMissionHoleEnter,
  onMissionTargetHit,
  refillFuel,
  updateFuel,
} from './missions.js';
import { stepPhysics } from './physics.js';
import { buildTableData } from './tableData.js';

/**
 * 新しいピンボールエンジンを生成する。
 * @param {object} [opts]
 * @param {number} [opts.seed=20261227]
 * @param {object} [opts.config]
 * @param {(ev: object) => void} [opts.onEvent]
 */
export function createPinballEngine(opts = {}) {
  const cfg = makeConfig(opts.config);
  const table = buildTableData();
  const listeners = [];
  if (typeof opts.onEvent === 'function') listeners.push(opts.onEvent);

  let rng = createRng(opts.seed ?? 20261227);
  let nextBallId = 1;
  let state = createEmptyState(cfg);

  function emit(ev) {
    for (const fn of listeners) fn(ev);
  }

  function onEvent(fn) {
    listeners.push(fn);
    return () => {
      const idx = listeners.indexOf(fn);
      if (idx >= 0) listeners.splice(idx, 1);
    };
  }

  function pushDmd(text, subText = '', durationSec = 2.0, priority = 1) {
    if (priority >= 2) {
      state.dmdQueue.unshift({ text, subText, timer: durationSec, priority });
    } else {
      state.dmdQueue.push({ text, subText, timer: durationSec, priority });
    }
    if (state.dmdQueue.length > 6) state.dmdQueue.length = 6;
  }

  function createBall(x, y, extra = {}) {
    return {
      id: nextBallId++,
      x,
      y,
      vx: extra.vx ?? 0,
      vy: extra.vy ?? 0,
      r: cfg.table.ballRadius,
      layer: extra.layer ?? 0,
      inPlunger: extra.inPlunger ?? false,
      launched: extra.launched ?? false,
      held: extra.held ?? false,
      holdType: null,
      holdHoleId: null,
      holdTimer: 0,
      reenterCooldown: extra.reenterCooldown ?? 0,
      kickbackPassTimer: 0,
      stuckTimer: 0,
      sensorState: {},
      trail: [],
    };
  }

  function spawnPlungerBall() {
    const ball = createBall(cfg.plunger.x, cfg.plunger.restY, {
      inPlunger: true,
      launched: false,
    });
    state.balls = [ball];
    state.plungerCharge = 0;
    state.plungerPulling = false;
    state.plungerDir = 1;
    state.skillShotLane = rng.int(3);
    state.skillShotTimer = 0;
    state.fieldMultiplier = 1;
    state.ballBonus = 0;
    state.tilted = false;
    state.tiltWarning = 0;
    state.tiltHeat = 0;
    state.fuel = cfg.fuel.max;
    state.kickbackActive = true;
    state.ballSaveTimer = 0;
    state.reentryLit = [false, false, false];
    state.dropTargetsActive = [true, true, true];
    state.dropRespawnTimer = 0;
    state.lastBallLost = false;
  }

  function startNewGame(seed) {
    if (seed !== undefined) {
      rng = createRng(seed);
    }
    nextBallId = 1;
    state = createEmptyState(cfg);
    state.phase = 'playing';
    spawnPlungerBall();
    pushDmd('READY FOR LAUNCH', 'HOLD SPACE / DRAG PLUNGER', 3.0, 2);
    emit({ type: 'game_start' });
  }

  function togglePause() {
    if (state.phase === 'playing') {
      state.phase = 'paused';
      emit({ type: 'pause', paused: true });
    } else if (state.phase === 'paused') {
      state.phase = 'playing';
      emit({ type: 'pause', paused: false });
    }
  }

  function setPaused(paused) {
    if (paused && state.phase === 'playing') {
      state.phase = 'paused';
      emit({ type: 'pause', paused: true });
    } else if (!paused && state.phase === 'paused') {
      state.phase = 'playing';
      emit({ type: 'pause', paused: false });
    }
  }

  function addScore(basePoints, applyMultiplier = true, label = '', fxPos = null) {
    if (state.tilted) return 0;
    const mul = applyMultiplier ? state.fieldMultiplier : 1;
    const delta = Math.round(basePoints * mul);
    state.score += delta;

    // リプレイスコア報酬（エクストラボール）
    while (
      state.replayIndex < cfg.replayThresholds.length &&
      state.score >= cfg.replayThresholds[state.replayIndex]
    ) {
      state.replayIndex += 1;
      const granted = grantExtraBall(state, cfg, emit);
      pushDmd(granted ? 'REPLAY! EXTRA BALL' : 'REPLAY BONUS!', `${cfg.replayThresholds[state.replayIndex - 1].toLocaleString()} PTS`, 2.8, 2);
      if (!granted) state.score += 50_000;
    }

    if (fxPos) {
      emit({ type: 'score_popup', x: fxPos.x, y: fxPos.y, points: delta, label });
    }
    return delta;
  }

  function spawnMultiball(targetCount = 2) {
    const desired = Math.min(cfg.maxActiveBalls, targetCount);
    const spawned = [];
    while (state.balls.length < desired) {
      const origin = table.holes[0]; // ミッションホール付近から射出
      const b = createBall(origin.x, origin.y, {
        vx: rng.range(-220, 260),
        vy: rng.range(360, 520),
        inPlunger: false,
        launched: true,
        reenterCooldown: 1.0,
      });
      state.balls.push(b);
      spawned.push(b.id);
    }
    if (spawned.length > 0) {
      state.ballSaveTimer = Math.max(state.ballSaveTimer, 6.0);
      pushDmd('MULTIBALL!', `${state.balls.length} BALLS ACTIVE`, 2.8, 2);
      emit({ type: 'multiball', count: state.balls.length, spawned });
    }
  }

  function handlePhysicsEvent(ev) {
    emit(ev);

    switch (ev.type) {
      case 'ball_entered_play':
        state.ballSaveTimer = Math.max(state.ballSaveTimer, cfg.ballSaveSec);
        state.skillShotTimer = cfg.rollover.skillShotWindowSec;
        pushDmd('LAUNCHED!', `SKILL SHOT: LANE ${state.skillShotLane + 1}`, 2.2, 1);
        break;

      case 'bumper': {
        const levelInfo = cfg.bumper.levels[state.bumpersLevel - 1];
        state.bumperHits += 1;
        state.ballBonus += cfg.bonusBasePerHit;
        addScore(levelInfo.score, true, '', { x: ev.x, y: ev.y });
        if (state.bumperHits % cfg.bumper.hitsPerLevel === 0) {
          if (state.bumpersLevel < cfg.bumper.levels.length) {
            state.bumpersLevel += 1;
            const nextInfo = cfg.bumper.levels[state.bumpersLevel - 1];
            pushDmd('BUMPERS UPGRADED!', `LV ${state.bumpersLevel} ${nextInfo.name}`, 2.2, 2);
            emit({ type: 'bumper_upgrade', level: state.bumpersLevel, info: nextInfo });
          }
        }
        advanceMissionProgress(state, 'bumper', cfg, emitGameEvent, spawnMultiball, addScore);
        break;
      }

      case 'slingshot':
        state.ballBonus += Math.round(cfg.bonusBasePerHit * 0.5);
        addScore(cfg.slingshot.score, true, '', { x: ev.x, y: ev.y });
        advanceMissionProgress(state, 'slingshot', cfg, emitGameEvent, spawnMultiball, addScore);
        break;

      case 'drop_target': {
        state.ballBonus += cfg.bonusBasePerHit * 2;
        addScore(cfg.dropTarget.score, true, '', { x: ev.x, y: ev.y });
        advanceMissionProgress(state, 'drop_target', cfg, emitGameEvent, spawnMultiball, addScore);
        if (state.dropTargetsActive.every((a) => !a)) {
          addScore(cfg.dropTarget.bankClearBonus, true, 'BANK CLEAR', { x: 515, y: 485 });
          refillFuel(state, cfg.fuel.max, cfg, emitGameEvent);
          const litKickback = !state.kickbackActive;
          state.kickbackActive = true;
          if (litKickback) emit({ type: 'kickback_lit' });
          state.dropRespawnTimer = cfg.dropTarget.respawnDelaySec;
          pushDmd('TARGETS CLEARED!', 'FUEL FULL + KICKBACK', 2.4, 2);
          emit({ type: 'drop_bank_clear' });
        }
        break;
      }

      case 'mission_target':
        addScore(cfg.missionTarget.score, true, '', { x: ev.x, y: ev.y });
        onMissionTargetHit(state, cfg, emitGameEvent);
        advanceMissionProgress(state, 'mission_target', cfg, emitGameEvent, spawnMultiball, addScore);
        break;

      case 'rollover':
        handleRollover(ev);
        break;

      case 'ramp_complete':
        state.ballBonus += cfg.bonusBasePerHit * 4;
        onHyperspaceRampComplete(state, cfg, emitGameEvent, spawnMultiball, addScore);
        advanceMissionProgress(state, 'ramp', cfg, emitGameEvent, spawnMultiball, addScore);
        break;

      case 'hole_enter':
        if (ev.kind === 'mission') {
          addScore(cfg.missionHole.score, true, 'MISSION', { x: ev.x, y: ev.y });
          onMissionHoleEnter(state, cfg, emitGameEvent);
        } else if (ev.kind === 'wormhole') {
          state.ballBonus += cfg.bonusBasePerHit * 3;
          addScore(cfg.wormhole.score, true, 'WARP!', { x: ev.x, y: ev.y });
          pushDmd('WORMHOLE WARP!', `+${(cfg.wormhole.score * state.fieldMultiplier).toLocaleString()}`, 1.8, 1);
          advanceMissionProgress(state, 'wormhole', cfg, emitGameEvent, spawnMultiball, addScore);
        }
        break;

      case 'kickback':
        addScore(cfg.kickback.score, true, 'SAVED!', { x: ev.x, y: ev.y });
        pushDmd('KICKBACK SAVE!', 'LEFT OUTLANE', 1.8, 1);
        break;

      case 'gravity_well_save':
        addScore(cfg.gravityWell.score, true, 'SAVED!', { x: ev.x, y: ev.y });
        pushDmd('GRAVITY WELL', 'BALL SAVED!', 1.8, 1);
        break;

      default:
        break;
    }
  }

  function emitGameEvent(ev) {
    emit(ev);
    if (ev.type === 'mission_armed') {
      pushDmd('MISSION ARMED', ev.mission.name, 2.2, 1);
    } else if (ev.type === 'mission_selected') {
      pushDmd('SELECT MISSION', ev.mission.name, 1.8, 1);
    } else if (ev.type === 'mission_start') {
      pushDmd('MISSION ACCEPTED', ev.mission.name, 2.6, 2);
    } else if (ev.type === 'mission_complete') {
      pushDmd('MISSION COMPLETE!', `+${ev.rewardScore.toLocaleString()} ${ev.mission.rewardLabel}`, 3.0, 2);
    } else if (ev.type === 'mission_aborted') {
      pushDmd('FUEL EMPTY!', 'MISSION ABORTED', 2.4, 2);
    } else if (ev.type === 'rank_up') {
      pushDmd('PROMOTED!', ev.rank.name, 3.0, 2);
    } else if (ev.type === 'fuel_low') {
      pushDmd('FUEL LOW!', 'HIT FUEL LANE', 2.0, 2);
    } else if (ev.type === 'hyperspace_reward') {
      pushDmd('HYPERSPACE!', ev.label, 2.6, 2);
    }
  }

  function handleRollover(ev) {
    if (ev.kind === 'reentry') {
      addScore(cfg.rollover.reentryScore, true, '', { x: ev.x, y: ev.y });
      state.reentryLit[ev.index] = true;

      // スキルショット判定
      if (state.skillShotTimer > 0 && ev.index === state.skillShotLane) {
        addScore(cfg.rollover.skillShotBonus, true, 'SKILL SHOT!', { x: ev.x, y: ev.y - 18 });
        state.skillShotTimer = 0;
        pushDmd('SKILL SHOT!', `+${(cfg.rollover.skillShotBonus * state.fieldMultiplier).toLocaleString()}`, 2.6, 2);
        emit({ type: 'skill_shot', lane: ev.index });
      }

      if (state.reentryLit.every(Boolean)) {
        state.reentryLit = [false, false, false];
        const idx = cfg.fieldMultipliers.indexOf(state.fieldMultiplier);
        if (idx >= 0 && idx < cfg.fieldMultipliers.length - 1) {
          state.fieldMultiplier = cfg.fieldMultipliers[idx + 1];
        }
        addScore(cfg.rollover.reentryCompleteBonus, true, `X${state.fieldMultiplier}`, { x: 349, y: 148 });
        pushDmd(`BONUS ${state.fieldMultiplier}X`, 'RE-ENTRY COMPLETE', 2.4, 2);
        emit({ type: 'multiplier_up', multiplier: state.fieldMultiplier });
      }
      advanceMissionProgress(state, 'reentry', cfg, emitGameEvent, spawnMultiball, addScore);
    } else if (ev.kind === 'fuel') {
      addScore(cfg.rollover.fuelScore, true, 'FUEL', { x: ev.x, y: ev.y });
      refillFuel(state, cfg.fuel.laneRefill, cfg, emitGameEvent);
    } else if (ev.kind === 'inlane') {
      addScore(cfg.rollover.inlaneScore, true, '', { x: ev.x, y: ev.y });
    } else if (ev.kind === 'outlane') {
      addScore(cfg.rollover.outlaneScore, true, '', { x: ev.x, y: ev.y });
    }
  }

  function rotateReentryLit(dir) {
    const [a, b, c] = state.reentryLit;
    state.reentryLit = dir < 0 ? [b, c, a] : [c, a, b];
  }

  function applyNudge(dx, dy) {
    if (state.tilted || state.nudgeCooldown > 0) return;
    const hasBallInPlay = state.balls.some((b) => !(b.inPlunger && !b.launched) && !b.held);
    if (!hasBallInPlay) return;

    state.nudgeCooldown = cfg.tilt.nudgeCooldownSec;
    for (const ball of state.balls) {
      if (ball.inPlunger || ball.held) continue;
      ball.vx += dx;
      ball.vy += dy;
    }

    state.tiltHeat += cfg.tilt.heatPerNudge;
    emit({ type: 'nudge', dx, dy, heat: state.tiltHeat });

    if (state.tiltHeat >= cfg.tilt.tiltThreshold) {
      state.tilted = true;
      state.tiltWarning = 3;
      pushDmd('TILT!', 'FLIPPERS LOCKED', 4.0, 2);
      emit({ type: 'tilt' });
    } else if (state.tiltHeat >= cfg.tilt.dangerThreshold) {
      state.tiltWarning = 2;
      pushDmd('DANGER!', 'STOP NUDGING', 1.8, 2);
      emit({ type: 'tilt_warning', level: 2 });
    } else if (state.tiltHeat >= cfg.tilt.warnThreshold) {
      state.tiltWarning = 1;
      pushDmd('WARNING', 'EASY ON THE TABLE', 1.5, 2);
      emit({ type: 'tilt_warning', level: 1 });
    }
  }

  function launchPlungerBall(charge) {
    const ball = state.balls.find((b) => b.inPlunger && !b.launched);
    if (!ball) return false;
    const power = Math.max(0.05, Math.min(1, charge));
    const speed =
      cfg.plunger.minLaunchSpeed +
      (cfg.plunger.maxLaunchSpeed - cfg.plunger.minLaunchSpeed) * power +
      rng.range(-cfg.plunger.jitterSpeed, cfg.plunger.jitterSpeed);
    ball.launched = true;
    ball.vy = -speed;
    ball.vx = rng.range(-8, 8);
    state.plungerCharge = 0;
    state.plungerPulling = false;
    state.plungerDir = 1;
    emit({ type: 'plunger_launch', power, speed });
    return true;
  }

  function handleDrainedBalls() {
    const alive = [];
    let drainedAny = false;
    for (const ball of state.balls) {
      if (ball.y > cfg.table.drainY) {
        drainedAny = true;
      } else {
        alive.push(ball);
      }
    }
    if (!drainedAny) return;
    state.balls = alive;

    if (state.balls.length > 0) {
      emit({ type: 'multiball_drain', remaining: state.balls.length });
      return;
    }

    // 最後の1球が落ちた
    const endBonus = state.tilted ? 0 : state.ballBonus * state.fieldMultiplier;
    if (endBonus > 0) {
      state.score += endBonus;
      pushDmd('BALL BONUS', `+${endBonus.toLocaleString()}`, 2.2, 2);
    }
    emit({ type: 'ball_lost', ballNumber: state.ballNumber, endBonus, tilted: state.tilted });

    state.ballsRemaining -= 1;
    if (state.ballsRemaining > 0) {
      state.ballNumber += 1;
      spawnPlungerBall();
      pushDmd(`BALL ${state.ballNumber}`, 'READY FOR LAUNCH', 2.4, 2);
    } else {
      state.phase = 'gameover';
      pushDmd('GAME OVER', `SCORE ${state.score.toLocaleString()}`, 10, 2);
      emit({
        type: 'game_over',
        score: state.score,
        rankLevel: state.rankLevel,
        rankName: getRankDef(cfg, state.rankLevel).name,
        missionsCompleted: state.missionsCompleted,
        playDurationSec: Math.max(1, Math.round(state.playTimeSec)),
      });
    }
  }

  /**
   * 1 ステップ進める。
   * @param {number} dt 秒（通常 1/60）
   * @param {object} [input]
   */
  function step(dt, input = {}) {
    if (state.phase !== 'playing' || dt <= 0) return;

    state.playTimeSec += dt;
    state.nudgeCooldown = Math.max(0, state.nudgeCooldown - dt);
    state.ballSaveTimer = Math.max(0, state.ballSaveTimer - dt);
    state.gravityWellTimer = Math.max(0, state.gravityWellTimer - dt);
    state.skillShotTimer = Math.max(0, state.skillShotTimer - dt);

    // ドロップターゲット全消し後の復帰
    if (state.dropRespawnTimer > 0) {
      state.dropRespawnTimer -= dt;
      if (state.dropRespawnTimer <= 0) {
        state.dropTargetsActive = [true, true, true];
      }
    }

    // DMD キュー進行
    if (state.dmdQueue.length > 0) {
      state.dmdQueue[0].timer -= dt;
      if (state.dmdQueue[0].timer <= 0) {
        state.dmdQueue.shift();
      }
    }

    // TILT 熱減衰
    if (!state.tilted && state.tiltHeat > 0) {
      state.tiltHeat = Math.max(0, state.tiltHeat - cfg.tilt.heatDecayPerSec * dt);
      if (state.tiltHeat < cfg.tilt.warnThreshold) state.tiltWarning = 0;
      else if (state.tiltHeat < cfg.tilt.dangerThreshold) state.tiltWarning = 1;
    }

    // レーンチェンジ（フリッパー立ち上がりエッジ）
    const leftNow = !!input.leftFlipper;
    const rightNow = !!input.rightFlipper;
    if (!state.tilted) {
      if (leftNow && !state.prevLeftFlipper) {
        rotateReentryLit(-1);
        emit({ type: 'flipper', side: 'left', up: true });
      } else if (!leftNow && state.prevLeftFlipper) {
        emit({ type: 'flipper', side: 'left', up: false });
      }
      if (rightNow && !state.prevRightFlipper) {
        rotateReentryLit(1);
        emit({ type: 'flipper', side: 'right', up: true });
      } else if (!rightNow && state.prevRightFlipper) {
        emit({ type: 'flipper', side: 'right', up: false });
      }
    }
    state.prevLeftFlipper = leftNow;
    state.prevRightFlipper = rightNow;

    // ナッジ入力（エッジ検出）
    if (input.nudgeLeft && !state.prevNudgeLeft) applyNudge(-cfg.tilt.nudgeImpulse, -30);
    if (input.nudgeRight && !state.prevNudgeRight) applyNudge(cfg.tilt.nudgeImpulse, -30);
    if (input.nudgeUp && !state.prevNudgeUp) applyNudge(0, -cfg.tilt.nudgeUpImpulse);
    state.prevNudgeLeft = !!input.nudgeLeft;
    state.prevNudgeRight = !!input.nudgeRight;
    state.prevNudgeUp = !!input.nudgeUp;

    // プランジャー操作（キーボード/ボタン長押し往復 or タッチ上下ドラッグ）
    const waitingBall = state.balls.find((b) => b.inPlunger && !b.launched);
    if (waitingBall) {
      const manual = typeof input.plungerManualCharge === 'number' ? input.plungerManualCharge : null;
      if (manual !== null) {
        if (manual > 0.02) {
          state.plungerPulling = true;
          state.plungerCharge = Math.max(0.05, Math.min(1, manual));
        } else if (state.plungerPulling) {
          launchPlungerBall(state.plungerCharge);
        }
      } else if (input.plungerHeld) {
        if (!state.plungerPulling) {
          state.plungerPulling = true;
          state.plungerDir = 1;
          emit({ type: 'plunger_pull' });
        }
        state.plungerCharge += state.plungerDir * (dt / cfg.plunger.maxChargeSec);
        if (state.plungerCharge >= 1) {
          state.plungerCharge = 1;
          state.plungerDir = -1;
        } else if (state.plungerDir < 0 && state.plungerCharge <= cfg.plunger.minOscillateCharge) {
          state.plungerCharge = cfg.plunger.minOscillateCharge;
          state.plungerDir = 1;
        }
      } else if (state.plungerPulling) {
        launchPlungerBall(state.plungerCharge);
      }
    }

    // 物理演算
    stepPhysics(state, table, input, dt, cfg, rng, handlePhysicsEvent);

    // 軌跡更新（描画用残像）
    for (const ball of state.balls) {
      if (ball.held || (ball.inPlunger && !ball.launched)) {
        ball.trail.length = 0;
        continue;
      }
      ball.trail.push({ x: ball.x, y: ball.y, layer: ball.layer });
      if (ball.trail.length > 9) ball.trail.shift();
    }

    // 燃料更新
    updateFuel(state, dt, cfg, emitGameEvent);

    // ドレイン処理
    handleDrainedBalls();
  }

  function getSnapshot() {
    const rankDef = getRankDef(cfg, state.rankLevel);
    const nextRankDef = cfg.ranks[state.rankLevel] ?? null;
    const activeMission = state.mission.active ? cfg.missions[state.mission.activeIndex] : null;
    const selectedMission = cfg.missions[state.mission.selectedIndex];
    const dmd = state.dmdQueue[0] ?? null;

    return {
      phase: state.phase,
      score: state.score,
      ballNumber: state.ballNumber,
      ballsRemaining: state.ballsRemaining,
      fieldMultiplier: state.fieldMultiplier,
      ballBonus: state.ballBonus,
      reentryLit: state.reentryLit.slice(),
      kickbackActive: state.kickbackActive,
      gravityWellActive: state.gravityWellTimer > 0 || state.ballSaveTimer > 0,
      ballSaveTimer: state.ballSaveTimer,
      hyperspaceCount: state.hyperspaceCount,
      hyperspaceStage: (state.hyperspaceCount % cfg.ramp.rewardStepCount),
      bumpersLevel: state.bumpersLevel,
      bumperInfo: cfg.bumper.levels[state.bumpersLevel - 1],
      dropTargetsActive: state.dropTargetsActive.slice(),
      mission: {
        active: state.mission.active,
        armed: state.mission.armed,
        progress: state.mission.progress,
        goal: state.mission.goal,
        selectedName: selectedMission.name,
        selectedDesc: selectedMission.description,
        activeName: activeMission ? activeMission.name : null,
        activeLabel: activeMission ? activeMission.label : null,
        activeDesc: activeMission ? activeMission.description : null,
      },
      rankLevel: state.rankLevel,
      rankName: rankDef.name,
      rankColor: rankDef.color,
      rankProgress: state.rankProgress,
      nextRankRequired: nextRankDef ? nextRankDef.requiredProgress : rankDef.requiredProgress,
      missionsCompleted: state.missionsCompleted,
      fuel: state.fuel,
      fuelMax: cfg.fuel.max,
      tiltHeat: state.tiltHeat,
      tiltWarning: state.tiltWarning,
      tilted: state.tilted,
      plungerCharge: state.plungerCharge,
      plungerPulling: state.plungerPulling,
      ballWaitingLaunch: state.balls.some((b) => b.inPlunger && !b.launched),
      skillShotLane: state.skillShotLane,
      skillShotActive: state.skillShotTimer > 0,
      playTimeSec: state.playTimeSec,
      dmd: dmd ? { text: dmd.text, subText: dmd.subText } : null,
      flippers: {
        left: { ...state.flippers.left },
        right: { ...state.flippers.right },
      },
      balls: state.balls.map((b) => ({
        id: b.id,
        x: b.x,
        y: b.y,
        vx: b.vx,
        vy: b.vy,
        r: b.r,
        layer: b.layer,
        held: b.held,
        inPlunger: b.inPlunger && !b.launched,
        trail: b.trail.slice(),
      })),
    };
  }

  return {
    config: cfg,
    table,
    startNewGame,
    step,
    togglePause,
    setPaused,
    onEvent,
    getSnapshot,
    /** テスト専用：内部状態への参照 */
    _getState: () => state,
    _emitPhysicsEvent: handlePhysicsEvent,
  };
}

function createEmptyState(cfg) {
  const deg = Math.PI / 180;
  return {
    phase: 'ready',
    score: 0,
    ballNumber: 1,
    ballsRemaining: cfg.ballsPerGame,
    extraBallsAwarded: 0,
    replayIndex: 0,
    fieldMultiplier: 1,
    ballBonus: 0,
    reentryLit: [false, false, false],
    kickbackActive: true,
    gravityWellTimer: 0,
    ballSaveTimer: 0,
    hyperspaceCount: 0,
    bumpersLevel: 1,
    bumperHits: 0,
    dropTargetsActive: [true, true, true],
    dropRespawnTimer: 0,
    mission: createMissionState(),
    rankLevel: 1,
    rankProgress: 0,
    missionsCompleted: 0,
    fuel: cfg.fuel.max,
    tiltHeat: 0,
    tiltWarning: 0,
    tilted: false,
    nudgeCooldown: 0,
    plungerCharge: 0,
    plungerPulling: false,
    plungerDir: 1,
    skillShotLane: 0,
    skillShotTimer: 0,
    playTimeSec: 0,
    bumperCooldowns: {},
    slingCooldowns: {},
    targetCooldowns: {},
    kickbackCooldown: 0,
    prevLeftFlipper: false,
    prevRightFlipper: false,
    prevNudgeLeft: false,
    prevNudgeRight: false,
    prevNudgeUp: false,
    flippers: {
      left: { angle: cfg.flipper.restAngleDeg * deg, omega: 0 },
      right: { angle: (180 - cfg.flipper.restAngleDeg) * deg, omega: 0 },
    },
    balls: [],
    dmdQueue: [],
  };
}
