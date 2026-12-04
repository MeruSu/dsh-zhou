/**
 * 整数夹取(`clampInteger`)——本插件所有「带上下限的数字入参」共用。
 *
 * 这里的 `clampInteger(value, fallback, min, max)` 是**四参数**签名。
 * 2026-11-28 的事故:调用点只传了三个参数(`input.minutes ?? 15, 3, 180`),
 * 形参对位变成 `value / fallback=3 / min=180 / max=undefined`,
 * 于是任何 ≤180 的输入都被夹成 180,>180 反而穿透无上限。
 * 单测 `test/clamp-integer.test.mjs` 里有静态检查:每个调用点必须四个实参。
 *
 * @module dsh-session-core/clamp
 */

/**
 * 把可选整数夹进 `[min, max]`;不是有限数就用 `fallback`。
 *
 * @param {unknown} value - 待夹取的输入。
 * @param {number} fallback - 非数值时的回退值。
 * @param {number} min - 下限(含)。
 * @param {number} max - 上限(含)。
 * @returns {number} 夹取后的整数。
 */
export function clampInteger(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.trunc(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}
