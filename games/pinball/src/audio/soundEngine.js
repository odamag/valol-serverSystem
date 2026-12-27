/**
 * Web Audio API レトロシンセ効果音 & Space Cadet 風ループ BGM エンジン。
 * 外部音声ファイル不要。設定は localStorage に保存する。
 */

const STORAGE_KEY = 'pinball_audio_settings_v1';

export function createSoundEngine() {
  let ctx = null;
  let sfxGain = null;
  let bgmGain = null;
  let bgmTimer = null;
  let bgmStep = 0;

  const settings = loadSettings();

  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          sfxEnabled: parsed.sfxEnabled !== false,
          bgmEnabled: parsed.bgmEnabled !== false,
          sfxVolume: typeof parsed.sfxVolume === 'number' ? parsed.sfxVolume : 0.65,
          bgmVolume: typeof parsed.bgmVolume === 'number' ? parsed.bgmVolume : 0.25,
        };
      }
    } catch {
      // ignore storage errors
    }
    return { sfxEnabled: true, bgmEnabled: true, sfxVolume: 0.65, bgmVolume: 0.25 };
  }

  function saveSettings() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
      // ignore
    }
  }

  function ensureContext() {
    if (ctx) {
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      return ctx;
    }
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    ctx = new AudioCtx();
    sfxGain = ctx.createGain();
    bgmGain = ctx.createGain();
    sfxGain.gain.value = settings.sfxEnabled ? settings.sfxVolume : 0;
    bgmGain.gain.value = settings.bgmEnabled ? settings.bgmVolume : 0;
    sfxGain.connect(ctx.destination);
    bgmGain.connect(ctx.destination);
    return ctx;
  }

  function unlock() {
    ensureContext();
    if (settings.bgmEnabled) startBgm();
  }

  function applyGains() {
    if (!ctx) return;
    sfxGain.gain.setTargetAtTime(settings.sfxEnabled ? settings.sfxVolume : 0, ctx.currentTime, 0.02);
    bgmGain.gain.setTargetAtTime(settings.bgmEnabled ? settings.bgmVolume : 0, ctx.currentTime, 0.04);
  }

  function tone(freq, endFreq, duration, type = 'square', gainVal = 0.25, dest = sfxGain, delay = 0) {
    const c = ensureContext();
    if (!c || !dest) return;
    const t0 = c.currentTime + delay;
    const osc = c.createOscillator();
    const g = c.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    if (endFreq !== freq) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), t0 + duration);
    }
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(gainVal, t0 + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    osc.connect(g);
    g.connect(dest);
    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
  }

  function noise(duration, gainVal = 0.14, freq = 1200) {
    const c = ensureContext();
    if (!c || !sfxGain) return;
    const len = Math.floor(c.sampleRate * duration);
    const buf = c.createBuffer(1, len, c.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    const src = c.createBufferSource();
    src.buffer = buf;
    const filter = c.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = freq;
    const g = c.createGain();
    g.gain.setValueAtTime(gainVal, c.currentTime);
    g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + duration);
    src.connect(filter);
    filter.connect(g);
    g.connect(sfxGain);
    src.start();
  }

  // Space Cadet 風アルペジオ＆ベースループ (132 BPM 16分刻み)
  const BASS_PATTERN = [110, 0, 110, 130.8, 146.8, 0, 146.8, 130.8, 98, 0, 98, 110, 123.5, 0, 146.8, 164.8];
  const ARP_PATTERN = [440, 523.3, 659.3, 880, 587.3, 659.3, 880, 659.3, 392, 493.9, 587.3, 784, 523.3, 659.3, 784, 987.8];

  function startBgm() {
    if (bgmTimer || !settings.bgmEnabled) return;
    bgmTimer = setInterval(() => {
      if (!ctx || ctx.state !== 'running' || !settings.bgmEnabled) return;
      const idx = bgmStep % 16;
      const b = BASS_PATTERN[idx];
      if (b > 0) tone(b, b * 0.98, 0.19, 'sawtooth', 0.18, bgmGain);
      const a = ARP_PATTERN[idx];
      if (bgmStep % 2 === 0 || idx % 4 === 3) {
        tone(a, a, 0.13, 'triangle', 0.1, bgmGain);
      }
      bgmStep += 1;
    }, 155);
  }

  function stopBgm() {
    if (bgmTimer) {
      clearInterval(bgmTimer);
      bgmTimer = null;
    }
  }

  function handleEvent(ev, bumperLevel = 1) {
    if (!settings.sfxEnabled) return;
    switch (ev.type) {
      case 'game_start':
        [261.6, 329.6, 392, 523.3, 659.3].forEach((f, i) => tone(f, f * 1.01, 0.18, 'triangle', 0.22, sfxGain, i * 0.08));
        break;
      case 'plunger_pull':
        tone(180, 110, 0.08, 'sawtooth', 0.12);
        break;
      case 'plunger_launch':
        noise(0.14, 0.18, 900);
        tone(160, 740, 0.22, 'sawtooth', 0.22);
        break;
      case 'flipper':
        noise(0.04, ev.up ? 0.16 : 0.08, ev.up ? 1900 : 800);
        tone(ev.up ? 280 : 140, ev.up ? 420 : 95, 0.045, 'square', 0.1);
        break;
      case 'bumper': {
        const base = 240 + bumperLevel * 95;
        tone(base, base * 1.65, 0.09, 'square', 0.2);
        tone(base * 0.5, base * 0.35, 0.08, 'triangle', 0.2);
        break;
      }
      case 'slingshot':
        tone(310, 580, 0.07, 'sawtooth', 0.18);
        break;
      case 'drop_target':
        tone(520, 880, 0.1, 'triangle', 0.22);
        break;
      case 'drop_bank_clear':
        [523.3, 659.3, 784, 1046.5].forEach((f, i) => tone(f, f, 0.14, 'square', 0.15, sfxGain, i * 0.055));
        break;
      case 'mission_target':
      case 'mission_armed':
      case 'mission_selected':
        tone(660, 990, 0.1, 'sine', 0.2);
        break;
      case 'mission_start':
        [330, 440, 554.4, 659.3].forEach((f, i) => tone(f, f, 0.15, 'sawtooth', 0.15, sfxGain, i * 0.06));
        break;
      case 'mission_complete':
        [523.3, 659.3, 784, 1046.5, 1318.5].forEach((f, i) => tone(f, f, 0.2, 'triangle', 0.22, sfxGain, i * 0.075));
        break;
      case 'rank_up':
        [392, 523.3, 659.3, 784, 1046.5].forEach((f, i) => tone(f, f, 0.24, 'square', 0.14, sfxGain, i * 0.09));
        break;
      case 'ramp_enter':
        tone(280, 1200, 0.35, 'sawtooth', 0.18);
        break;
      case 'ramp_complete':
      case 'hyperspace_reward':
        tone(440, 1760, 0.28, 'triangle', 0.22);
        break;
      case 'hole_enter':
        tone(420, 120, 0.24, 'sine', 0.22);
        break;
      case 'hole_eject':
        tone(180, 620, 0.18, 'triangle', 0.22);
        break;
      case 'kickback':
      case 'gravity_well_save':
        tone(220, 980, 0.22, 'sawtooth', 0.22);
        break;
      case 'skill_shot':
      case 'multiball':
      case 'extra_ball':
        [523.3, 784, 1046.5, 1318.5].forEach((f, i) => tone(f, f, 0.2, 'square', 0.16, sfxGain, i * 0.06));
        break;
      case 'fuel_low':
        tone(880, 440, 0.12, 'square', 0.15);
        tone(880, 440, 0.12, 'square', 0.15, sfxGain, 0.16);
        break;
      case 'nudge':
        noise(0.08, 0.2, 220);
        break;
      case 'tilt':
        tone(110, 82, 0.65, 'sawtooth', 0.25);
        break;
      case 'ball_lost':
        tone(340, 95, 0.42, 'triangle', 0.22);
        break;
      default:
        break;
    }
  }

  return {
    unlock,
    handleEvent,
    startBgm,
    stopBgm,
    getSettings: () => ({ ...settings }),
    setSfxEnabled(on) {
      settings.sfxEnabled = !!on;
      saveSettings();
      applyGains();
    },
    setBgmEnabled(on) {
      settings.bgmEnabled = !!on;
      saveSettings();
      applyGains();
      if (settings.bgmEnabled) startBgm();
      else stopBgm();
    },
    setSfxVolume(v) {
      settings.sfxVolume = Math.max(0, Math.min(1, v));
      saveSettings();
      applyGains();
    },
    setBgmVolume(v) {
      settings.bgmVolume = Math.max(0, Math.min(1, v));
      saveSettings();
      applyGains();
    },
  };
}
