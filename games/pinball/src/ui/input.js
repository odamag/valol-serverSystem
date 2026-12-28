/**
 * キーボード + PointerEvent マルチタッチ + プランジャー長押し往復＆上下ドラッグ入力コントローラー。
 * - モーダル表示中はゲームキー処理をスキップして入力フォーム/ドラムへ譲る。
 * - プランジャー（PULL ボタン・PC ボタン・キャンバス右端）は長押しで往復チャージ、
 *   10px 以上の上下ドラッグで任意の強さに直接調整して離すと発射する。
 */

export function createInputController({
  canvas,
  plungerZone,
  desktopPlungerBtn,
  nudgeLeftBtn,
  nudgeRightBtn,
  onFirstGesture,
  onTogglePause,
  onToggleMute,
  isModalOpen,
  isBallWaitingLaunch,
  getPlungerCharge,
}) {
  const keys = new Set();
  const touchLeftIds = new Set();
  const touchRightIds = new Set();
  let plungerPointerId = null;
  let plungerPointerMode = null; // 'hold' | 'drag' | null
  let plungerStartY = 0;
  let plungerDragBase = 0.25;
  let plungerDragCharge = null;
  let plungerTrackEl = null;
  let btnNudgeLeft = false;
  let btnNudgeRight = false;

  const LEFT_CODES = new Set(['KeyZ', 'ArrowLeft', 'KeyA', 'ShiftLeft']);
  const RIGHT_CODES = new Set(['Slash', 'ArrowRight', 'KeyD', 'ShiftRight']);
  const PLUNGER_CODES = new Set(['Space', 'ArrowDown', 'Enter']);
  const NUDGE_LEFT_CODES = new Set(['KeyX']);
  const NUDGE_RIGHT_CODES = new Set(['Period']);
  const NUDGE_UP_CODES = new Set(['ArrowUp']);

  const ALL_GAME_CODES = new Set([
    ...LEFT_CODES,
    ...RIGHT_CODES,
    ...PLUNGER_CODES,
    ...NUDGE_LEFT_CODES,
    ...NUDGE_RIGHT_CODES,
    ...NUDGE_UP_CODES,
    'KeyP',
    'Escape',
    'KeyM',
  ]);

  function onKeyDown(e) {
    if (isModalOpen()) return;
    if (ALL_GAME_CODES.has(e.code)) {
      e.preventDefault();
    }
    onFirstGesture?.();
    if (e.repeat && (e.code === 'KeyP' || e.code === 'Escape' || e.code === 'KeyM')) return;
    if (e.code === 'KeyP' || e.code === 'Escape') {
      onTogglePause?.();
      return;
    }
    if (e.code === 'KeyM') {
      onToggleMute?.();
      return;
    }
    keys.add(e.code);
  }

  function onKeyUp(e) {
    keys.delete(e.code);
  }

  function resetPlungerPointer() {
    plungerPointerId = null;
    plungerPointerMode = null;
    plungerDragCharge = null;
    plungerTrackEl = null;
  }

  function releaseAll() {
    keys.clear();
    touchLeftIds.clear();
    touchRightIds.clear();
    resetPlungerPointer();
    btnNudgeLeft = false;
    btnNudgeRight = false;
  }

  function beginPlungerPointer(e, captureTarget, trackEl = null) {
    e.preventDefault();
    plungerPointerId = e.pointerId;
    plungerPointerMode = 'hold';
    plungerStartY = e.clientY;
    plungerDragBase = Math.max(0.05, Math.min(1, getPlungerCharge?.() || 0.25));
    plungerDragCharge = null;
    plungerTrackEl = trackEl;
    captureTarget?.setPointerCapture?.(e.pointerId);
  }

  function updatePlungerPointerMove(e) {
    if (e.pointerId !== plungerPointerId) return;
    e.preventDefault();
    const deltaY = e.clientY - plungerStartY;
    if (plungerPointerMode === 'hold' && Math.abs(deltaY) > 10) {
      plungerPointerMode = 'drag';
      if (!plungerTrackEl) {
        plungerDragBase = Math.max(0.05, Math.min(1, getPlungerCharge?.() || plungerDragBase));
        plungerStartY = e.clientY;
      }
    }
    if (plungerPointerMode !== 'drag') return;

    if (plungerTrackEl) {
      const rect = plungerTrackEl.getBoundingClientRect();
      const pad = 12;
      const ratio = (e.clientY - (rect.top + pad)) / Math.max(24, rect.height - pad * 2);
      plungerDragCharge = Math.max(0.05, Math.min(1, ratio));
    } else {
      const next = plungerDragBase + (e.clientY - plungerStartY) / 110;
      plungerDragCharge = Math.max(0.05, Math.min(1, next));
    }
  }

  function endPlungerPointer(e) {
    if (e.pointerId === plungerPointerId) {
      resetPlungerPointer();
    }
  }

  function onCanvasPointerDown(e) {
    if (isModalOpen()) return;
    onFirstGesture?.();
    const rect = canvas.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / (rect.width || 1);
    const relY = (e.clientY - rect.top) / (rect.height || 1);

    // ボール待機中に右端プランジャー付近をタップ/ドラッグした場合は発射操作に割り当てる
    if (isBallWaitingLaunch() && relX > 0.78 && relY > 0.35) {
      beginPlungerPointer(e, canvas, null);
      return;
    }

    e.preventDefault();
    if (relX < 0.5) touchLeftIds.add(e.pointerId);
    else touchRightIds.add(e.pointerId);
    canvas.setPointerCapture?.(e.pointerId);
  }

  function onCanvasPointerUp(e) {
    endPlungerPointer(e);
    touchLeftIds.delete(e.pointerId);
    touchRightIds.delete(e.pointerId);
  }

  function bindPlungerControl(el, isVerticalTrack) {
    if (!el) return () => {};
    const down = (e) => {
      if (isModalOpen()) return;
      onFirstGesture?.();
      beginPlungerPointer(e, el, isVerticalTrack ? el : null);
    };
    const move = (e) => updatePlungerPointerMove(e);
    const up = (e) => endPlungerPointer(e);
    el.addEventListener('pointerdown', down, { passive: false });
    el.addEventListener('pointermove', move, { passive: false });
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    return () => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
    };
  }

  function bindNudgeButton(btn, setFlag) {
    if (!btn) return () => {};
    const down = (e) => {
      if (isModalOpen()) return;
      e.preventDefault();
      onFirstGesture?.();
      setFlag(true);
    };
    const up = () => setFlag(false);
    btn.addEventListener('pointerdown', down);
    btn.addEventListener('pointerup', up);
    btn.addEventListener('pointercancel', up);
    btn.addEventListener('pointerleave', up);
    return () => {
      btn.removeEventListener('pointerdown', down);
      btn.removeEventListener('pointerup', up);
      btn.removeEventListener('pointercancel', up);
      btn.removeEventListener('pointerleave', up);
    };
  }

  window.addEventListener('keydown', onKeyDown, { passive: false });
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', releaseAll);
  canvas.addEventListener('pointerdown', onCanvasPointerDown, { passive: false });
  canvas.addEventListener('pointermove', updatePlungerPointerMove, { passive: false });
  canvas.addEventListener('pointerup', onCanvasPointerUp);
  canvas.addEventListener('pointercancel', onCanvasPointerUp);

  const unbindZone = bindPlungerControl(plungerZone, true);
  const unbindDesktopPlunger = bindPlungerControl(desktopPlungerBtn, false);
  const unbindNL = bindNudgeButton(nudgeLeftBtn, (v) => {
    btnNudgeLeft = v;
  });
  const unbindNR = bindNudgeButton(nudgeRightBtn, (v) => {
    btnNudgeRight = v;
  });

  function hasAny(set) {
    for (const code of set) {
      if (keys.has(code)) return true;
    }
    return false;
  }

  function readInput() {
    const pointerHold = plungerPointerId !== null && plungerPointerMode === 'hold';
    const pointerDrag = plungerPointerId !== null && plungerPointerMode === 'drag';
    return {
      leftFlipper: hasAny(LEFT_CODES) || touchLeftIds.size > 0,
      rightFlipper: hasAny(RIGHT_CODES) || touchRightIds.size > 0,
      plungerHeld: hasAny(PLUNGER_CODES) || pointerHold,
      plungerManualCharge: pointerDrag ? plungerDragCharge : null,
      nudgeLeft: hasAny(NUDGE_LEFT_CODES) || btnNudgeLeft,
      nudgeRight: hasAny(NUDGE_RIGHT_CODES) || btnNudgeRight,
      nudgeUp: hasAny(NUDGE_UP_CODES),
    };
  }

  function dispose() {
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
    window.removeEventListener('blur', releaseAll);
    canvas.removeEventListener('pointerdown', onCanvasPointerDown);
    canvas.removeEventListener('pointermove', updatePlungerPointerMove);
    canvas.removeEventListener('pointerup', onCanvasPointerUp);
    canvas.removeEventListener('pointercancel', onCanvasPointerUp);
    unbindZone();
    unbindDesktopPlunger();
    unbindNL();
    unbindNR();
  }

  return { readInput, releaseAll, dispose };
}
