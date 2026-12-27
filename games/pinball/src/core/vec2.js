/**
 * 純粋2Dベクトル・幾何ユーティリティ。
 */

export function add(a, b) {
  return { x: a.x + b.x, y: a.y + b.y };
}

export function sub(a, b) {
  return { x: a.x - b.x, y: a.y - b.y };
}

export function scale(v, s) {
  return { x: v.x * s, y: v.y * s };
}

export function dot(a, b) {
  return a.x * b.x + a.y * b.y;
}

export function lenSq(v) {
  return v.x * v.x + v.y * v.y;
}

export function len(v) {
  return Math.hypot(v.x, v.y);
}

export function norm(v) {
  const l = Math.hypot(v.x, v.y);
  if (l < 1e-9) return { x: 0, y: 0 };
  return { x: v.x / l, y: v.y / l };
}

/** 反時計回り90度回転 (x, y) -> (-y, x) */
export function perp(v) {
  return { x: -v.y, y: v.x };
}

export function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

export function lerp(a, b, t) {
  return a + (b - a) * t;
}

/**
 * 点 p から線分 ab 上の最接近点とパラメータ t (0..1) を返す。
 * @param {{x:number,y:number}} p
 * @param {{x:number,y:number}} a
 * @param {{x:number,y:number}} b
 * @returns {{x:number, y:number, t:number, distSq:number}}
 */
export function closestPointOnSegment(p, a, b) {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const abLenSq = abx * abx + aby * aby;
  if (abLenSq < 1e-12) {
    const dx = p.x - a.x;
    const dy = p.y - a.y;
    return { x: a.x, y: a.y, t: 0, distSq: dx * dx + dy * dy };
  }
  const t = clamp(((p.x - a.x) * abx + (p.y - a.y) * aby) / abLenSq, 0, 1);
  const cx = a.x + abx * t;
  const cy = a.y + aby * t;
  const dx = p.x - cx;
  const dy = p.y - cy;
  return { x: cx, y: cy, t, distSq: dx * dx + dy * dy };
}

/**
 * 点 p と線分 ab の距離を返す。
 */
export function distToSegment(p, a, b) {
  return Math.sqrt(closestPointOnSegment(p, a, b).distSq);
}
