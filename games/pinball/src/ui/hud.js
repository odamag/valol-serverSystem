/**
 * XP 風右パネル HUD & モバイル上部コンパクト HUD の更新モジュール。
 */

export function createHud() {
  const el = {
    score: document.getElementById('hud-score'),
    mobileScore: document.getElementById('mobile-score'),
    highScore: document.getElementById('hud-highscore'),
    ball: document.getElementById('hud-ball'),
    mobileBall: document.getElementById('mobile-ball'),
    multiplier: document.getElementById('hud-multiplier'),
    rankName: document.getElementById('hud-rank-name'),
    rankLevel: document.getElementById('hud-rank-level'),
    rankBadge: document.getElementById('hud-rank-badge'),
    rankProgressBar: document.getElementById('hud-rank-bar'),
    dmdMain: document.getElementById('dmd-main'),
    dmdSub: document.getElementById('dmd-sub'),
    mobileDmd: document.getElementById('mobile-dmd'),
    missionName: document.getElementById('hud-mission-name'),
    missionDesc: document.getElementById('hud-mission-desc'),
    missionBar: document.getElementById('hud-mission-bar'),
    missionStatus: document.getElementById('hud-mission-status'),
    fuelBar: document.getElementById('hud-fuel-bar'),
    fuelValue: document.getElementById('hud-fuel-value'),
    bumperLevel: document.getElementById('hud-bumper-level'),
    hyperCount: document.getElementById('hud-hyper-count'),
    top5List: document.getElementById('hud-top5-list'),
    sourceBadge: document.getElementById('leaderboard-source-badge'),
    plungerZone: document.getElementById('mobile-plunger-zone'),
    plungerZoneFill: document.getElementById('plunger-zone-fill'),
    plungerZonePct: document.getElementById('plunger-zone-pct'),
    desktopPlungerCard: document.getElementById('hud-plunger-card'),
    desktopPlungerFill: document.getElementById('hud-plunger-fill'),
    desktopPlungerPct: document.getElementById('hud-plunger-pct'),
    desktopPlungerBtn: document.getElementById('desktop-plunger-btn'),
    statusOverlay: document.getElementById('table-overlay'),
    overlayTitle: document.getElementById('overlay-title'),
    overlaySub: document.getElementById('overlay-sub'),
    startBtn: document.getElementById('btn-start-game'),
  };

  let lastRankLevel = -1;

  function renderRankEmblem(level, color) {
    if (!el.rankBadge || level === lastRankLevel) return;
    lastRankLevel = level;
    const chevrons = Math.min(4, Math.ceil(level / 2));
    const stars = level >= 7 ? level - 6 : 0;
    const parts = [];
    for (let i = 0; i < chevrons; i++) {
      const y = 34 - i * 6;
      parts.push(`<polyline points="8,${y} 24,${y - 8} 40,${y}" fill="none" stroke="${color}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`);
    }
    for (let i = 0; i < stars; i++) {
      const x = 24 + (i - (stars - 1) / 2) * 11;
      parts.push(`<circle cx="${x}" cy="8" r="2.6" fill="#fef08a"/>`);
    }
    el.rankBadge.innerHTML = `<svg viewBox="0 0 48 42" width="44" height="38" aria-hidden="true">${parts.join('')}</svg>`;
  }

  function formatScore(n) {
    return Math.floor(n).toLocaleString('en-US');
  }

  function update(snap, highScore) {
    const scoreStr = formatScore(snap.score);
    if (el.score) el.score.textContent = scoreStr;
    if (el.mobileScore) el.mobileScore.textContent = scoreStr;
    if (el.highScore) el.highScore.textContent = formatScore(Math.max(highScore, snap.score));

    const ballStr = `${snap.ballNumber} / ${snap.ballNumber + snap.ballsRemaining - 1}`;
    if (el.ball) el.ball.textContent = ballStr;
    if (el.mobileBall) el.mobileBall.textContent = `B${snap.ballNumber}`;
    if (el.multiplier) el.multiplier.textContent = `${snap.fieldMultiplier}X`;

    if (el.rankName) {
      el.rankName.textContent = snap.rankName;
      el.rankName.style.color = snap.rankColor;
    }
    if (el.rankLevel) el.rankLevel.textContent = `RANK ${snap.rankLevel}/9`;
    renderRankEmblem(snap.rankLevel, snap.rankColor);

    if (el.rankProgressBar) {
      const pct =
        snap.rankLevel >= 9
          ? 100
          : Math.min(100, Math.round((snap.rankProgress / Math.max(1, snap.nextRankRequired)) * 100));
      el.rankProgressBar.style.width = `${pct}%`;
      el.rankProgressBar.style.background = snap.rankColor;
    }

    // ドットマトリクス
    const mainMsg = snap.dmd
      ? snap.dmd.text
      : snap.ballWaitingLaunch
        ? 'READY FOR LAUNCH'
        : snap.mission.active
          ? snap.mission.activeName
          : `SPACE CADET`;
    const subMsg = snap.dmd
      ? snap.dmd.subText
      : snap.ballWaitingLaunch
        ? 'HOLD / DRAG TO SET POWER'
        : snap.mission.active
          ? `${snap.mission.progress} / ${snap.mission.goal} ${snap.mission.activeLabel}`
          : snap.mission.armed
            ? 'SHOOT MISSION HOLE'
            : `${snap.rankName}  •  ${snap.fieldMultiplier}X BONUS`;

    if (el.dmdMain) el.dmdMain.textContent = mainMsg;
    if (el.dmdSub) el.dmdSub.textContent = subMsg;
    if (el.mobileDmd) el.mobileDmd.textContent = mainMsg;

    // ミッションカード
    if (el.missionName) {
      el.missionName.textContent = snap.mission.active
        ? snap.mission.activeName
        : snap.mission.selectedName;
    }
    if (el.missionDesc) {
      el.missionDesc.textContent = snap.mission.active
        ? snap.mission.activeDesc
        : snap.mission.selectedDesc;
    }
    if (el.missionStatus) {
      el.missionStatus.textContent = snap.mission.active
        ? `ACTIVE ${snap.mission.progress}/${snap.mission.goal}`
        : snap.mission.armed
          ? 'ARMED → HOLE'
          : 'STANDBY';
      el.missionStatus.dataset.state = snap.mission.active
        ? 'active'
        : snap.mission.armed
          ? 'armed'
          : 'standby';
    }
    if (el.missionBar) {
      const pct =
        snap.mission.active && snap.mission.goal > 0
          ? Math.round((snap.mission.progress / snap.mission.goal) * 100)
          : 0;
      el.missionBar.style.width = `${pct}%`;
    }

    // 燃料ゲージ
    const fuelPct = Math.max(0, Math.min(100, Math.round((snap.fuel / snap.fuelMax) * 100)));
    if (el.fuelBar) {
      el.fuelBar.style.width = `${fuelPct}%`;
      el.fuelBar.dataset.low = fuelPct <= 25 ? 'true' : 'false';
    }
    if (el.fuelValue) el.fuelValue.textContent = `${fuelPct}%`;

    if (el.bumperLevel) {
      el.bumperLevel.textContent = `LV${snap.bumpersLevel} ${snap.bumperInfo.name}`;
      el.bumperLevel.style.color = snap.bumperInfo.color;
    }
    if (el.hyperCount) el.hyperCount.textContent = `${snap.hyperspaceCount}`;

    // プランジャーパワー表示（スマホ縦トラック & PC 右パネル）
    const plungerReady = snap.ballWaitingLaunch && snap.phase === 'playing';
    const powerPct = Math.round(snap.plungerCharge * 100);
    const powerZone = powerPct > 72 ? 'high' : powerPct >= 30 ? 'skill' : 'low';
    if (el.plungerZone) {
      el.plungerZone.dataset.ready = plungerReady ? 'true' : 'false';
      el.plungerZone.dataset.pulling = snap.plungerPulling ? 'true' : 'false';
    }
    if (el.plungerZoneFill) {
      el.plungerZoneFill.style.height = `${powerPct}%`;
      el.plungerZoneFill.dataset.zone = powerZone;
    }
    if (el.plungerZonePct) {
      el.plungerZonePct.textContent = snap.plungerPulling || powerPct > 0 ? `${powerPct}%` : 'PULL';
    }
    if (el.desktopPlungerCard) {
      el.desktopPlungerCard.dataset.ready = plungerReady ? 'true' : 'false';
    }
    if (el.desktopPlungerFill) {
      el.desktopPlungerFill.style.width = `${powerPct}%`;
      el.desktopPlungerFill.dataset.zone = powerZone;
    }
    if (el.desktopPlungerPct) {
      el.desktopPlungerPct.textContent = `${powerPct}%`;
    }
    if (el.desktopPlungerBtn) {
      el.desktopPlungerBtn.disabled = !plungerReady;
    }

    // タイトル / ポーズオーバーレイ
    if (el.statusOverlay) {
      if (snap.phase === 'ready') {
        el.statusOverlay.hidden = false;
        el.overlayTitle.textContent = '3D PINBALL';
        el.overlaySub.textContent = 'SPACE CADET ARCHIVES';
        el.startBtn.textContent = 'PLAY START';
        el.startBtn.hidden = false;
      } else if (snap.phase === 'paused') {
        el.statusOverlay.hidden = false;
        el.overlayTitle.textContent = 'PAUSED';
        el.overlaySub.textContent = 'P / ESC で再開';
        el.startBtn.textContent = 'RESUME';
        el.startBtn.hidden = false;
      } else {
        el.statusOverlay.hidden = true;
      }
    }
  }

  function updateTop5(scores, source) {
    if (el.sourceBadge) {
      el.sourceBadge.textContent = source === 'online' ? 'ONLINE' : 'LOCAL';
      el.sourceBadge.dataset.source = source;
    }
    if (!el.top5List) return;
    el.top5List.replaceChildren();
    const top = scores.slice(0, 5);
    if (top.length === 0) {
      const li = document.createElement('li');
      li.className = 'top5-empty';
      li.textContent = 'まだ記録がありません';
      el.top5List.appendChild(li);
      return;
    }
    for (const row of top) {
      const li = document.createElement('li');
      li.className = 'top5-row';
      const rankSpan = document.createElement('span');
      rankSpan.className = 'top5-rank';
      rankSpan.textContent = `${row.rank}.`;
      const initSpan = document.createElement('span');
      initSpan.className = 'top5-initials';
      initSpan.textContent = row.initials;
      const scoreSpan = document.createElement('span');
      scoreSpan.className = 'top5-score';
      scoreSpan.textContent = formatScore(row.score);
      li.append(rankSpan, initSpan, scoreSpan);
      el.top5List.appendChild(li);
    }
  }

  return { update, updateTop5 };
}
