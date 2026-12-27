/**
 * キーボード + PointerEvent マルチタッチ + プランジャードラッグ入力コントローラー。
 * - モーダル表示中はゲームキー処理をスキップして入力フォーム/ドラムへ譲る。
 * - タッチは pointerId ごとに追跡し、左右同時押しや pointercancel / blur に安全に対応する。
 */

export function createInputController({
  canvas,
  plungerZone,
  nudgeLeftBtn,
  nudgeRightBtn,
  onFirstGesture,
  onTogglePause,
  onToggleMute,
  isModalOpen,
  isBallWaitingLaunch,
}) {
  const keys = new Set();
  const touchLeftIds = new Set();
  const touchRightIds = new Set();
  let plungerPointerId = null;
  let plungerStartY = 0;
  let plungerDragCharge = null;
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

  function releaseAll() {
    keys.clear();
    touchLeftIds.clear();
    touchRightIds.clear();
    plungerPointerId = null;
    plungerDragCharge = null;
    btnNudgeLeft = false;
    btnNudgeRight = false;
  }

  function onCanvasPointerDown(e) {
    if (isModalOpen()) return;
    onFirstGesture?.();
    const rect = canvas.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / (rect.width || 1);
    const relY = (e.clientY - rect.top) / (rect.height || 1);

    // ボール待機中に右端プランジャー付近をタップ/ドラッグした場合は発射操作に割り当てる
    if (isBallWaitingLaunch() && relX > 0.84 && relY > 0.45) {
      e.preventDefault();
      plungerPointerId = e.pointerId;
      plungerStartY = e.clientY;
      plungerDragCharge = 0.12;
      canvas.setPointerCapture?.(e.pointerId);
      return;
    }

    e.preventDefault();
    if (relX < 0.5) touchLeftIds.add(e.pointerId);
    else touchRightIds.add(e.pointerId);
    canvas.setPointerCapture?.(e.pointerId);
  }

  function onCanvasPointerMove(e) {
    if (e.pointerId !== plungerPointerId) return;
    e.preventDefault();
    const deltaY = Math.max(0, e.clientY - plungerStartY);
    plungerDragCharge = Math.max(0.12, Math.min(1, 0.12 + deltaY / 110));
  }

  function onCanvasPointerUp(e) {
    if (e.pointerId === plungerPointerId) {
      plungerPointerId = null;
      plungerDragCharge = null;
    }
    touchLeftIds.delete(e.pointerId);
    touchRightIds.delete(e.pointerId);
  }

  function onPlungerZoneDown(e) {
    if (isModalOpen()) return;
    e.preventDefault();
    onFirstGesture?.();
    plungerPointerId = e.pointerId;
    plungerStartY = e.clientY;
    plungerDragCharge = 0.2;
    plungerZone.setPointerCapture?.(e.pointerId);
  }

  function onPlungerZoneMove(e) {
    if (e.pointerId !== plungerPointerId) return;
    e.preventDefault();
    const deltaY = Math.max(0, e.clientY - plungerStartY);
    plungerDragCharge = Math.max(0.2, Math.min(1, 0.2 + deltaY / 95));
  }

  function onPlungerZoneUp(e) {
    if (e.pointerId !== plungerPointerId) return;
    plungerPointerId = null;
    plungerDragCharge = null;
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
  canvas.addEventListener('pointermove', onCanvasPointerMove, { passive: false });
  canvas.addEventListener('pointerup', onCanvasPointerUp);
  canvas.addEventListener('pointercancel', onCanvasPointerUp);

  if (plungerZone) {
    plungerZone.addEventListener('pointerdown', onPlungerZoneDown, { passive: false });
    plungerZone.addEventListener('pointermove', onPlungerZoneMove, { passive: false });
    plungerZone.addEventListener('pointerup', onPlungerZoneUp);
    plungerZone.addEventListener('pointercancel', onPlungerZoneUp);
  }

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
    return {
      leftFlipper: hasAny(LEFT_CODES) || touchLeftIds.size > 0,
      rightFlipper: hasAny(RIGHT_CODES) || touchRightIds.size > 0,
      plungerHeld: hasAny(PLUNGER_CODES),
      plungerManualCharge: plungerPointerId !== null ? plungerDragCharge : null,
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
    canvas.removeEventListener('pointermove', onCanvasPointerMove);
    canvas.removeEventListener('pointerup', onCanvasPointerUp);
    canvas.removeEventListener('pointercancel', onCanvasPointerUp);
    if (plungerZone) {
      plungerZone.removeEventListener('pointerdown', onPlungerZoneDown);
      plungerZone.removeEventListener('pointermove', onPlungerZoneMove);
      plungerZone.removeEventListener('pointerup', onPlungerZoneUp);
      plungerZone.removeEventListener('pointercancel', onPlungerZoneUp);
    }
    unbindNL();
    unbindNR();
  }

  return { readInput, releaseAll, dispose };
}
