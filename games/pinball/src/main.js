/**
 * スペースピンボール エントリポイント（固定タイムステップ駆動 + rAF描画 + 各モジュール結線）。
 */

import { createSoundEngine } from './audio/soundEngine.js';
import { TABLE } from './config.js';
import { createPinballEngine } from './core/engine.js';
import { createRenderer } from './render/renderer.js';
import { createHud } from './ui/hud.js';
import { createInputController } from './ui/input.js';
import { createLeaderboard } from './ui/leaderboard.js';

const stage = document.getElementById('table-stage');
const canvas = document.getElementById('pinball-canvas');
const startBtn = document.getElementById('btn-start-game');
const restartBtn = document.getElementById('btn-restart');
const pauseBtn = document.getElementById('btn-pause');
const mobilePauseBtn = document.getElementById('mobile-pause-btn');
const helpBtn = document.getElementById('btn-help');
const helpModal = document.getElementById('help-modal');
const helpCloseBtn = document.getElementById('help-close-btn');
const openLeaderboardBtn = document.getElementById('btn-open-leaderboard');
const mobileRankBtn = document.getElementById('mobile-rank-btn');
const sfxToggle = document.getElementById('btn-sfx-toggle');
const bgmToggle = document.getElementById('btn-bgm-toggle');
const sfxVol = document.getElementById('sfx-volume');
const bgmVol = document.getElementById('bgm-volume');

const sound = createSoundEngine();
const hud = createHud();
const engine = createPinballEngine({ seed: Date.now() >>> 0 });
const renderer = createRenderer(canvas, engine.table);

let input = null;

const leaderboard = createLeaderboard({
  onChange(scores, source) {
    hud.updateTop5(scores, source);
  },
  onModalVisibilityChange(open) {
    if (open) input?.releaseAll();
  },
  onPlayAgain() {
    sound.unlock();
    engine.startNewGame(Date.now() >>> 0);
  },
});

function syncAudioUi() {
  const s = sound.getSettings();
  sfxToggle.textContent = s.sfxEnabled ? '🔊 SFX ON' : '🔇 SFX OFF';
  sfxToggle.classList.toggle('is-off', !s.sfxEnabled);
  bgmToggle.textContent = s.bgmEnabled ? '🎵 BGM ON' : '🔇 BGM OFF';
  bgmToggle.classList.toggle('is-off', !s.bgmEnabled);
  sfxVol.value = `${s.sfxVolume}`;
  bgmVol.value = `${s.bgmVolume}`;
}

engine.onEvent((ev) => {
  const snap = engine.getSnapshot();
  renderer.onGameEvent(ev);
  sound.handleEvent(ev, snap.bumpersLevel);

  if (ev.type === 'game_over') {
    if (ev.score > 0) {
      leaderboard.openEntryModal(ev);
    } else {
      leaderboard.openBoard('スコア 0 のため登録をスキップしました', true);
    }
  }
});

input = createInputController({
  canvas,
  plungerZone: document.getElementById('mobile-plunger-zone'),
  desktopPlungerBtn: document.getElementById('desktop-plunger-btn'),
  nudgeLeftBtn: document.getElementById('nudge-left-btn'),
  nudgeRightBtn: document.getElementById('nudge-right-btn'),
  onFirstGesture: () => sound.unlock(),
  onTogglePause: () => {
    const snap = engine.getSnapshot();
    if (snap.phase === 'playing' || snap.phase === 'paused') {
      engine.togglePause();
      input.releaseAll();
    }
  },
  onToggleMute: () => {
    const s = sound.getSettings();
    sound.setSfxEnabled(!s.sfxEnabled);
    sound.setBgmEnabled(!s.bgmEnabled);
    syncAudioUi();
  },
  isModalOpen: () => leaderboard.isAnyOpen(),
  isBallWaitingLaunch: () => engine.getSnapshot().ballWaitingLaunch,
  getPlungerCharge: () => engine.getSnapshot().plungerCharge,
});

// UI ボタン結線
startBtn.addEventListener('click', () => {
  sound.unlock();
  const snap = engine.getSnapshot();
  if (snap.phase === 'paused') engine.togglePause();
  else engine.startNewGame(Date.now() >>> 0);
});

restartBtn.addEventListener('click', () => {
  sound.unlock();
  engine.startNewGame(Date.now() >>> 0);
});

const togglePauseAction = () => {
  const snap = engine.getSnapshot();
  if (snap.phase === 'playing' || snap.phase === 'paused') {
    engine.togglePause();
    input.releaseAll();
  }
};
pauseBtn.addEventListener('click', togglePauseAction);
mobilePauseBtn.addEventListener('click', togglePauseAction);

helpBtn.addEventListener('click', () => {
  helpModal.hidden = false;
  input.releaseAll();
});
helpCloseBtn.addEventListener('click', () => {
  helpModal.hidden = true;
});

const showLeaderboard = () => {
  leaderboard.fetchScores();
  leaderboard.openBoard('', engine.getSnapshot().phase === 'gameover');
};
openLeaderboardBtn.addEventListener('click', showLeaderboard);
mobileRankBtn.addEventListener('click', showLeaderboard);

sfxToggle.addEventListener('click', () => {
  sound.unlock();
  sound.setSfxEnabled(!sound.getSettings().sfxEnabled);
  syncAudioUi();
});
bgmToggle.addEventListener('click', () => {
  sound.unlock();
  sound.setBgmEnabled(!sound.getSettings().bgmEnabled);
  syncAudioUi();
});
sfxVol.addEventListener('input', () => {
  sound.setSfxVolume(Number(sfxVol.value));
});
bgmVol.addEventListener('input', () => {
  sound.setBgmVolume(Number(bgmVol.value));
});

// タブ非表示時は自動ポーズ
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    engine.setPaused(true);
    input.releaseAll();
  }
});

// リサイズ追従
function fitCanvas() {
  const rect = stage.getBoundingClientRect();
  renderer.resize(rect.width, rect.height);
}
window.addEventListener('resize', fitCanvas);
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(fitCanvas).observe(stage);
}

// 初期化
syncAudioUi();
fitCanvas();
leaderboard.fetchScores();

// 固定タイムステップ駆動ループ
let lastTime = performance.now();
let accumulator = 0;
let hudTick = 0;
let elapsed = 0;

function frame(now) {
  const rawDt = (now - lastTime) / 1000;
  lastTime = now;
  const clampedDt = Math.min(0.05, Math.max(0, rawDt));
  elapsed += clampedDt;
  accumulator += clampedDt;

  const fixedDt = TABLE.fixedDt;
  let steps = 0;
  while (accumulator >= fixedDt && steps < 5) {
    engine.step(fixedDt, input.readInput());
    accumulator -= fixedDt;
    steps += 1;
  }
  if (steps >= 5) accumulator = 0;

  const snap = engine.getSnapshot();
  renderer.render(snap, elapsed, clampedDt);

  hudTick += clampedDt;
  if (hudTick >= 0.05 || steps > 0) {
    hud.update(snap, leaderboard.getHighScore());
    hudTick = 0;
  }

  requestAnimationFrame(frame);
}

hud.update(engine.getSnapshot(), leaderboard.getHighScore());
requestAnimationFrame(frame);
