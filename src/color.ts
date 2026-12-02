//! 颜色小工具：config.json 里写的是 #rrggbb + 透明度，这里负责转成 CSS 能用的 rgba()、混色、判深浅。

export function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 1;
}

/** `#rgb` / `#rrggbb` / 不带 # → [r, g, b]；不合规返回 null */
export function hexToRgb(hex: string): [number, number, number] | null {
  const digits = hex.trim().replace(/^#/, "");
  const full = digits.length === 3 ? [...digits].map((ch) => ch + ch).join("") : digits;
  if (!/^[0-9a-f]{6}$/i.test(full)) return null;
  const value = parseInt(full, 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

/** 规范成 `#rrggbb`；不合规返回 fallback */
export function normalizeHex(hex: string, fallback: string): string {
  const rgb = hexToRgb(hex);
  if (!rgb) return fallback;
  return `#${((1 << 24) | (rgb[0] << 16) | (rgb[1] << 8) | rgb[2]).toString(16).slice(1)}`;
}

export function rgba(hex: string, alpha: number): string {
  const rgb = hexToRgb(hex);
  if (!rgb) return hex;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${clamp01(alpha)})`;
}

/** 两个 #rrggbb 按 k 混（k=0 偏 a，k=1 偏 b） */
export function mix(a: string, b: string, k: number): string {
  const pa = hexToRgb(a);
  const pb = hexToRgb(b);
  if (!pa || !pb) return a;
  const channel = (i: number): number => Math.round(pa[i] * (1 - k) + pb[i] * k);
  return `#${((1 << 24) | (channel(0) << 16) | (channel(1) << 8) | channel(2)).toString(16).slice(1)}`;
}

/** 0~1 相对亮度，<0.5 算深底 */
export function luminance(hex: string): number {
  const rgb = hexToRgb(hex);
  if (!rgb) return 0;
  return (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
}
