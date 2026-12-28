/**
 * スペースピンボール (Space Cadet風) 設定定数。
 * 物理・テーブル寸法・得点表・ミッション・9階級定義を1箇所に集約する。
 * DOM / Canvas / Audio / Date.now / Math.random には依存しない。
 */

export const TABLE = {
  width: 600,
  height: 1000,
  centerX: 279,
  leftWall: 18,
  plungerDividerX: 540,
  plungerOuterX: 584,
  ballRadius: 13,
  gravity: 1150,
  maxSpeed: 2600,
  substeps: 8,
  fixedDt: 1 / 60,
  maxSubstepMoveRatio: 0.35,
  stuckSpeedThreshold: 20,
  stuckTimeSec: 3.5,
  stuckKickSpeed: 320,
  drainY: 1030,
  ballAirDrag: 0.015,
};

export const PLUNGER = {
  x: 562,
  restY: 905,
  laneTopY: 108,
  minLaunchSpeed: 1310,
  maxLaunchSpeed: 1660,
  maxChargeSec: 1.35,
  minOscillateCharge: 0.12,
  jitterSpeed: 12,
};

export const FLIPPER = {
  length: 92,
  baseRadius: 11,
  tipRadius: 7,
  upSpeed: 24,
  downSpeed: 14,
  restAngleDeg: 27,
  activeAngleDeg: -29,
  activeRestitution: 0.55,
  restRestitution: 0.3,
  swingBoost: 0.22,
};

export const BUMPER = {
  radius: 25,
  minBounceSpeed: 780,
  cooldownSec: 0.06,
  hitsPerLevel: 25,
  levels: [
    { level: 1, score: 500, color: '#22d3ee', glow: 'rgba(34,211,238,0.55)', name: 'CYAN' },
    { level: 2, score: 1000, color: '#4ade80', glow: 'rgba(74,222,128,0.55)', name: 'GREEN' },
    { level: 3, score: 2000, color: '#fb923c', glow: 'rgba(251,146,60,0.55)', name: 'ORANGE' },
    { level: 4, score: 4000, color: '#e879f9', glow: 'rgba(232,121,249,0.65)', name: 'PLASMA' },
  ],
};

export const SLINGSHOT = {
  minBounceSpeed: 620,
  score: 300,
  cooldownSec: 0.07,
};

export const DROP_TARGET = {
  score: 1500,
  bankClearBonus: 15000,
  respawnDelaySec: 0.7,
};

export const MISSION_TARGET = {
  score: 1000,
  cooldownSec: 0.12,
};

export const ROLLOVER = {
  reentryScore: 1000,
  reentryCompleteBonus: 10000,
  fuelScore: 800,
  inlaneScore: 500,
  outlaneScore: 1500,
  skillShotBonus: 25000,
  skillShotWindowSec: 6.0,
};

export const RAMP = {
  enterMinUpSpeed: 180,
  boostSpeed: 760,
  apexMinSpeed: 480,
  score: 5000,
  rewardStepCount: 2, // 2回通過ごとにハイパースペース報酬を進める
};

export const WORMHOLE = {
  score: 4000,
  holdSec: 0.5,
  reenterCooldownSec: 0.85,
  jitterSpeed: 40,
};

export const MISSION_HOLE = {
  score: 2500,
  holdSec: 0.65,
  reenterCooldownSec: 0.9,
  jitterSpeed: 35,
};

export const KICKBACK = {
  launchSpeedY: -1350,
  launchSpeedX: -10,
  passSec: 0.32,
  score: 2500,
  cooldownSec: 0.5,
};

export const GRAVITY_WELL = {
  radius: 22,
  holdSec: 0.4,
  launchSpeedY: -1250,
  reenterCooldownSec: 0.8,
  score: 2000,
};

export const FUEL = {
  max: 100,
  drainPerSec: 2.2,
  laneRefill: 40,
  lowThreshold: 25,
};

export const TILT = {
  nudgeImpulse: 210,
  nudgeUpImpulse: 185,
  heatPerNudge: 38,
  heatDecayPerSec: 18,
  warnThreshold: 45,
  dangerThreshold: 78,
  tiltThreshold: 100,
  nudgeCooldownSec: 0.14,
};

export const FIELD_MULTIPLIERS = [1, 2, 3, 5, 10];
export const REPLAY_THRESHOLDS = [750_000, 2_000_000];
export const BALL_SAVE_SEC = 8.0;
export const GRAVITY_WELL_REWARD_SEC = 20.0;
export const MAX_ACTIVE_BALLS = 3;
export const MAX_EXTRA_BALLS = 3;
export const BALLS_PER_GAME = 3;
export const BONUS_BASE_PER_HIT = 500;

/** 全9階級 */
export const RANKS = [
  { level: 1, name: 'CADET', requiredProgress: 0, rewardMul: 1.0, color: '#94a3b8' },
  { level: 2, name: 'ENSIGN', requiredProgress: 2, rewardMul: 1.15, color: '#38bdf8' },
  { level: 3, name: 'LIEUTENANT', requiredProgress: 4, rewardMul: 1.3, color: '#22d3ee' },
  { level: 4, name: 'CAPTAIN', requiredProgress: 6, rewardMul: 1.5, color: '#4ade80' },
  { level: 5, name: 'LT. COMMANDER', requiredProgress: 9, rewardMul: 1.75, color: '#a3e635' },
  { level: 6, name: 'COMMANDER', requiredProgress: 12, rewardMul: 2.0, color: '#facc15' },
  { level: 7, name: 'COMMODORE', requiredProgress: 15, rewardMul: 2.3, color: '#fb923c' },
  { level: 8, name: 'ADMIRAL', requiredProgress: 19, rewardMul: 2.65, color: '#f43f5e' },
  { level: 9, name: 'FLEET ADMIRAL', requiredProgress: 24, rewardMul: 3.0, color: '#e879f9' },
];

/** 全8ミッション */
export const MISSIONS = [
  {
    id: 'target_practice',
    name: 'TARGET PRACTICE',
    label: 'DROP TARGETS',
    description: '右側のドロップターゲットを3枚倒す',
    goalType: 'drop_target',
    goalCount: 3,
    rewardScore: 50_000,
    rankPoints: 1,
    reward: 'bumper_up',
    rewardLabel: 'BUMPER LV UP',
  },
  {
    id: 'launch_training',
    name: 'LAUNCH TRAINING',
    label: 'HYPERSPACE RAMP',
    description: 'ハイパースペースランプを2回通過する',
    goalType: 'ramp',
    goalCount: 2,
    rewardScore: 75_000,
    rankPoints: 1,
    reward: 'kickback',
    rewardLabel: 'KICKBACK ON',
  },
  {
    id: 'reentry_training',
    name: 'RE-ENTRY TRAINING',
    label: 'RE-ENTRY LANES',
    description: '上部リエントリレーンを3回通過する',
    goalType: 'reentry',
    goalCount: 3,
    rewardScore: 80_000,
    rankPoints: 1,
    reward: 'refuel',
    rewardLabel: 'FUEL FULL',
  },
  {
    id: 'satellite_repair',
    name: 'SATELLITE REPAIR',
    label: 'ATTACK BUMPERS',
    description: 'アタックバンパーに12回ヒットする',
    goalType: 'bumper',
    goalCount: 12,
    rewardScore: 100_000,
    rankPoints: 2,
    reward: 'bumper_up',
    rewardLabel: 'BUMPER LV UP',
  },
  {
    id: 'space_radiation',
    name: 'SPACE RADIATION',
    label: 'WORMHOLES',
    description: 'ワームホールに3回突入する',
    goalType: 'wormhole',
    goalCount: 3,
    rewardScore: 120_000,
    rankPoints: 2,
    reward: 'gravity_well',
    rewardLabel: 'GRAVITY WELL',
  },
  {
    id: 'black_hole',
    name: 'BLACK HOLE',
    label: 'WARP & RAMP',
    description: 'ワームホールかランプを合計4回決める',
    goalType: 'warp_or_ramp',
    goalCount: 4,
    rewardScore: 180_000,
    rankPoints: 2,
    reward: 'multiball',
    rewardLabel: 'MULTIBALL',
  },
  {
    id: 'alien_menace',
    name: 'ALIEN MENACE',
    label: 'BUMPER & DROP',
    description: 'バンパーかドロップターゲットに15回命中',
    goalType: 'bumper_or_drop',
    goalCount: 15,
    rewardScore: 220_000,
    rankPoints: 3,
    reward: 'extra_ball',
    rewardLabel: 'EXTRA BALL',
  },
  {
    id: 'maelstrom',
    name: 'MAELSTROM',
    label: 'ALL SYSTEMS',
    description: '全ギミック合計20ヒットを達成する',
    goalType: 'any_gimmick',
    goalCount: 20,
    rewardScore: 350_000,
    rankPoints: 3,
    reward: 'multiball_refuel',
    rewardLabel: 'MULTIBALL + FUEL',
  },
];

export const DefaultConfig = {
  table: TABLE,
  plunger: PLUNGER,
  flipper: FLIPPER,
  bumper: BUMPER,
  slingshot: SLINGSHOT,
  dropTarget: DROP_TARGET,
  missionTarget: MISSION_TARGET,
  rollover: ROLLOVER,
  ramp: RAMP,
  wormhole: WORMHOLE,
  missionHole: MISSION_HOLE,
  kickback: KICKBACK,
  gravityWell: GRAVITY_WELL,
  fuel: FUEL,
  tilt: TILT,
  fieldMultipliers: FIELD_MULTIPLIERS,
  replayThresholds: REPLAY_THRESHOLDS,
  ballSaveSec: BALL_SAVE_SEC,
  gravityWellRewardSec: GRAVITY_WELL_REWARD_SEC,
  maxActiveBalls: MAX_ACTIVE_BALLS,
  maxExtraBalls: MAX_EXTRA_BALLS,
  ballsPerGame: BALLS_PER_GAME,
  bonusBasePerHit: BONUS_BASE_PER_HIT,
  ranks: RANKS,
  missions: MISSIONS,
};

/**
 * 設定を浅い/深いコピーで上書きして返す。元の DefaultConfig は変えない。
 * @param {object} [overrides]
 */
export function makeConfig(overrides = {}) {
  return deepMerge(DefaultConfig, overrides);
}

function deepMerge(base, over) {
  if (Array.isArray(base)) return over !== undefined ? over.slice() : base.slice();
  if (typeof base !== 'object' || base === null) return over !== undefined ? over : base;
  const out = {};
  for (const key of Object.keys(base)) {
    if (over && Object.prototype.hasOwnProperty.call(over, key)) {
      out[key] =
        typeof base[key] === 'object' && base[key] !== null && !Array.isArray(base[key]) &&
        typeof over[key] === 'object' && over[key] !== null && !Array.isArray(over[key])
          ? deepMerge(base[key], over[key])
          : Array.isArray(over[key])
            ? over[key].slice()
            : over[key];
    } else {
      out[key] = deepMerge(base[key], undefined);
    }
  }
  return out;
}
