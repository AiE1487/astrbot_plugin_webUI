/**
 * theme.js — 主题模式常量与归一化（store / app / panels 单一来源）。
 *
 * 合法模式：light（浅色纸面，默认签名主题）| dark（深色临床仪器）|
 * breach（黑化档案，高对比暗黑）| auto（跟随宿主）；
 * 任何非法值（含旧版本脏数据）一律回退 light。
 */

/** @type {ReadonlyArray<string>} */
export const THEME_MODES = Object.freeze(["light", "dark", "breach", "auto"]);

/** 默认主题模式（非合法值时的回退值） */
export const DEFAULT_THEME_MODE = "light";

/**
 * 主题模式合法化。
 * @param {any} value
 * @returns {string} 合法主题模式（缺省/非法回退 light）
 */
export function normalizeThemeMode(value) {
  return THEME_MODES.includes(value) ? value : DEFAULT_THEME_MODE;
}
