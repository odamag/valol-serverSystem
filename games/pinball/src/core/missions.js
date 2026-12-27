/**
 * Space Cadet ミッション進行・燃料管理・階級昇格・ハイパースペース報酬ロジック。
 * 純粋な状態遷移関数として実装し、Node 単体テストで全ルートを検証可能にする。
 */

/**
 * ミッション状態の初期値を返す。
 */
export function createMissionState() {
  return {
    selectedIndex: 0, // ミッションターゲットで選ぶ候補
    active: false, // ミッション進行中か
    activeIndex: -1,
    progress: 0,
    goal: 0,
    armed: false, // ターゲット命中済みでミッションホールに入れば開始
    completedFlags: [],
  };
}

/**
 * 現在の階級オブジェクトを返す。
 */
export function getRankDef(cfg, rankLevel) {
  return cfg.ranks[Math.max(0, Math.min(cfg.ranks.length - 1, rankLevel - 1))];
}

/**
 * ミッションターゲット命中: 受託候補を武装/切替する。
 */
export function onMissionTargetHit(state, cfg, emit) {
  if (state.mission.active) return;
  if (!state.mission.armed) {
    state.mission.armed = true;
    emit({
      type: 'mission_armed',
      mission: cfg.missions[state.mission.selectedIndex],
    });
  } else {
    state.mission.selectedIndex = (state.mission.selectedIndex + 1) % cfg.missions.length;
    emit({
      type: 'mission_selected',
      mission: cfg.missions[state.mission.selectedIndex],
    });
  }
}

/**
 * ミッションホール突入: 進行中でなければ選択中ミッションを開始する。
 */
export function onMissionHoleEnter(state, cfg, emit) {
  if (state.mission.active) return false;
  const idx = state.mission.selectedIndex;
  const def = cfg.missions[idx];
  state.mission.active = true;
  state.mission.activeIndex = idx;
  state.mission.progress = 0;
  state.mission.goal = def.goalCount;
  state.mission.armed = false;
  // 燃料が乏しければ開始時に少しだけ猶予を与える
  if (state.fuel < cfg.fuel.lowThreshold + 10) {
    state.fuel = Math.min(cfg.fuel.max, Math.max(state.fuel, 45));
  }
  emit({ type: 'mission_start', mission: def });
  return true;
}

/**
 * 燃料を更新する。燃料切れ時は進行中ミッションを中断する。
 */
export function updateFuel(state, dt, cfg, emit) {
  const prevLow = state.fuel <= cfg.fuel.lowThreshold;
  const hasBallInPlay = state.balls.some((b) => !(b.inPlunger && !b.launched));
  if (!hasBallInPlay || state.tilted) return;

  state.fuel = Math.max(0, state.fuel - cfg.fuel.drainPerSec * dt);
  if (!prevLow && state.fuel > 0 && state.fuel <= cfg.fuel.lowThreshold) {
    emit({ type: 'fuel_low', fuel: state.fuel });
  }
  if (state.fuel <= 0 && state.mission.active) {
    const def = cfg.missions[state.mission.activeIndex];
    state.mission.active = false;
    state.mission.activeIndex = -1;
    state.mission.progress = 0;
    state.mission.goal = 0;
    emit({ type: 'mission_aborted', mission: def, reason: 'fuel_empty' });
  }
}

/**
 * 燃料を補給する。
 */
export function refillFuel(state, amount, cfg, emit) {
  const prev = state.fuel;
  state.fuel = Math.min(cfg.fuel.max, state.fuel + amount);
  if (state.fuel > prev) {
    emit({ type: 'fuel_refill', fuel: state.fuel, amount: state.fuel - prev });
  }
}

/**
 * ギミックイベント発生時のミッション進捗チェック。
 * @param {string} eventKind 'drop_target' | 'ramp' | 'reentry' | 'bumper' | 'wormhole' | 'slingshot' | 'mission_target'
 */
export function advanceMissionProgress(state, eventKind, cfg, emit, spawnMultiball, addScore) {
  if (!state.mission.active) return false;
  const def = cfg.missions[state.mission.activeIndex];
  if (!def) return false;

  let match = false;
  switch (def.goalType) {
    case 'drop_target':
      match = eventKind === 'drop_target';
      break;
    case 'ramp':
      match = eventKind === 'ramp';
      break;
    case 'reentry':
      match = eventKind === 'reentry';
      break;
    case 'bumper':
      match = eventKind === 'bumper';
      break;
    case 'wormhole':
      match = eventKind === 'wormhole';
      break;
    case 'warp_or_ramp':
      match = eventKind === 'wormhole' || eventKind === 'ramp';
      break;
    case 'bumper_or_drop':
      match = eventKind === 'bumper' || eventKind === 'drop_target';
      break;
    case 'any_gimmick':
      match = true;
      break;
    default:
      match = false;
  }

  if (!match) return false;

  state.mission.progress += 1;
  emit({
    type: 'mission_progress',
    mission: def,
    progress: state.mission.progress,
    goal: state.mission.goal,
  });

  if (state.mission.progress >= state.mission.goal) {
    completeActiveMission(state, def, cfg, emit, spawnMultiball, addScore);
    return true;
  }
  return false;
}

/**
 * ミッション達成時の報酬・階級昇格チェック。
 */
function completeActiveMission(state, def, cfg, emit, spawnMultiball, addScore) {
  state.mission.active = false;
  state.mission.activeIndex = -1;
  state.mission.progress = 0;
  state.mission.goal = 0;
  state.mission.selectedIndex = (state.mission.selectedIndex + 1) % cfg.missions.length;
  state.missionsCompleted += 1;

  const rankDef = getRankDef(cfg, state.rankLevel);
  const bonus = Math.round(def.rewardScore * rankDef.rewardMul);
  addScore(bonus, true, 'MISSION');

  // 報酬発動
  applyMissionReward(state, def.reward, cfg, emit, spawnMultiball);

  // 階級進捗と昇格チェック
  state.rankProgress += def.rankPoints;
  let promoted = false;
  while (state.rankLevel < cfg.ranks.length) {
    const nextRank = cfg.ranks[state.rankLevel];
    if (state.rankProgress >= nextRank.requiredProgress) {
      state.rankLevel = nextRank.level;
      promoted = true;
      emit({ type: 'rank_up', rank: nextRank });
    } else {
      break;
    }
  }

  emit({
    type: 'mission_complete',
    mission: def,
    rewardScore: bonus,
    promoted,
    rankLevel: state.rankLevel,
  });
}

function applyMissionReward(state, reward, cfg, emit, spawnMultiball) {
  switch (reward) {
    case 'bumper_up':
      upgradeBumpers(state, cfg, emit);
      break;
    case 'kickback':
      state.kickbackActive = true;
      emit({ type: 'kickback_lit' });
      break;
    case 'refuel':
      refillFuel(state, cfg.fuel.max, cfg, emit);
      break;
    case 'gravity_well':
      state.gravityWellTimer = Math.max(state.gravityWellTimer, cfg.gravityWellRewardSec);
      emit({ type: 'gravity_well_on', durationSec: cfg.gravityWellRewardSec });
      break;
    case 'multiball':
      spawnMultiball(2);
      break;
    case 'extra_ball':
      grantExtraBall(state, cfg, emit);
      break;
    case 'multiball_refuel':
      refillFuel(state, cfg.fuel.max, cfg, emit);
      spawnMultiball(3);
      break;
    default:
      break;
  }
}

/**
 * バンパーを 1 段階強化する（最大 Lv4）。
 */
export function upgradeBumpers(state, cfg, emit) {
  if (state.bumpersLevel < cfg.bumper.levels.length) {
    state.bumpersLevel += 1;
    emit({
      type: 'bumper_upgrade',
      level: state.bumpersLevel,
      info: cfg.bumper.levels[state.bumpersLevel - 1],
    });
    return true;
  }
  return false;
}

/**
 * エクストラボール付与（上限あり）。
 */
export function grantExtraBall(state, cfg, emit) {
  if (state.extraBallsAwarded >= cfg.maxExtraBalls) return false;
  state.extraBallsAwarded += 1;
  state.ballsRemaining += 1;
  emit({ type: 'extra_ball', ballsRemaining: state.ballsRemaining });
  return true;
}

/**
 * ハイパースペースランプ達成時の 4 段階報酬。
 */
export function onHyperspaceRampComplete(state, cfg, emit, spawnMultiball, addScore) {
  state.hyperspaceCount += 1;
  addScore(cfg.ramp.score, true, 'HYPERSPACE');

  if (state.hyperspaceCount % cfg.ramp.rewardStepCount === 0) {
    const stage = ((state.hyperspaceCount / cfg.ramp.rewardStepCount - 1) % 4) + 1;
    if (stage === 1) {
      refillFuel(state, cfg.fuel.max, cfg, emit);
      addScore(25_000, true, 'HYPER FUEL');
      emit({ type: 'hyperspace_reward', stage: 1, label: 'FUEL FULL +25K' });
    } else if (stage === 2) {
      state.gravityWellTimer = Math.max(state.gravityWellTimer, cfg.gravityWellRewardSec);
      emit({ type: 'hyperspace_reward', stage: 2, label: 'GRAVITY WELL' });
    } else if (stage === 3) {
      spawnMultiball(2);
      emit({ type: 'hyperspace_reward', stage: 3, label: 'MULTIBALL!' });
    } else if (stage === 4) {
      const ok = grantExtraBall(state, cfg, emit);
      emit({
        type: 'hyperspace_reward',
        stage: 4,
        label: ok ? 'EXTRA BALL!' : 'HYPER +50K',
      });
      if (!ok) addScore(50_000, true, 'HYPER BONUS');
    }
  }
}
