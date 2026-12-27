/**
 * 2.5D 台形パース投影＆逆投影（描画とタッチ座標変換で共用）。
 * 奥 (y = 0) を横幅 0.80 倍に絞り、手前 (y = 1000) を 1.00 倍にする。
 * 高さ z に応じて画面 Y 方向へ持ち上げることで立体感を出す。
 */

import { TABLE } from '../config.js';

const TOP_SCALE = 0.8;
const BOTTOM_SCALE = 1.0;
const PADDING_TOP = 18;
const PADDING_BOTTOM = 16;
const PADDING_SIDE = 16;

/**
 * キャンバス論理寸法 (width x height) に対する投影オブジェクトを生成する。
 * @param {number} viewW CSS ピクセル幅
 * @param {number} viewH CSS ピクセル高さ
 */
export function createProjection(viewW, viewH) {
  const usableW = Math.max(100, viewW - PADDING_SIDE * 2);
  const usableH = Math.max(100, viewH - PADDING_TOP - PADDING_BOTTOM);

  // 縦横比 600:1000 を維持して中央にフィットさせる
  const scale = Math.min(usableW / TABLE.width, usableH / TABLE.height);
  const drawW = TABLE.width * scale;
  const drawH = TABLE.height * scale;
  const originX = (viewW - drawW) / 2;
  const originY = PADDING_TOP + (usableH - drawH) / 2;
  const centerX = viewW / 2;

  // 少し奥を縮めて台形の遠近感を出す（Y方向も非線形に軽く圧縮）
  function depthFactor(y) {
    const t = Math.max(-0.08, Math.min(1.12, y / TABLE.height));
    return TOP_SCALE + (BOTTOM_SCALE - TOP_SCALE) * t;
  }

  function depthY(y) {
    const t = Math.max(-0.08, Math.min(1.12, y / TABLE.height));
    // 二次カーブで奥をわずかに詰めて見下ろし角度を演出する
    const eased = 0.86 * t + 0.14 * t * t;
    return originY + eased * drawH;
  }

  /**
   * テーブル論理座標 (x, y, z) を画面座標 (sx, sy, s) へ変換する。
   * @param {number} x 0..600
   * @param {number} y 0..1000
   * @param {number} [z=0] 高さ（上方向が正）
   */
  function project(x, y, z = 0) {
    const df = depthFactor(y);
    const localScale = scale * df;
    const dx = x - TABLE.width / 2;
    const sx = centerX + dx * localScale;
    const sy = depthY(y) - z * localScale * 0.92;
    return { x: sx, y: sy, s: localScale, df };
  }

  /**
   * 画面座標 (sx, sy) をテーブル平面 (z=0) の論理座標 (x, y) へ逆変換する。
   */
  function unproject(sx, sy) {
    const yNorm = Math.max(0, Math.min(1, (sy - originY) / drawH));
    // eased = 0.86t + 0.14t^2 の逆関数
    const t = (-0.86 + Math.sqrt(0.86 * 0.86 + 4 * 0.14 * yNorm)) / (2 * 0.14);
    const y = t * TABLE.height;
    const df = depthFactor(y);
    const localScale = scale * df;
    const x = TABLE.width / 2 + (sx - centerX) / (localScale || 1);
    return { x, y };
  }

  return {
    viewW,
    viewH,
    scale,
    drawW,
    drawH,
    originX,
    originY,
    centerX,
    project,
    unproject,
  };
}
