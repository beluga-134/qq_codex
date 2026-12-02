//! 左栏下半部分的鱼缸：鱼/鱼食/气泡/爱心/水草的模型照搬 cyber-aquarium（MIT）并扩种，30fps，Canvas 2D。
//! 纯装饰：开关、底色、透明度、鱼数、占左栏列表区的高度比例，全来自 exe 同目录 config.json 的 `aquarium` 节（见 app-config.ts）。
//!
//! DOM：`#roster-body`（竖向 flex）= `#contact-list` 联系人 + `.aq-divider` 玻璃分割条 + `#aq-pane` 鱼缸面板；
//! 鱼缸面板高度 = share × (roster-body 高 − 分割条 7px)。整个面板都是水：7×12px 一格，
//! 第 1 行水面（第 2 行只留波峰）、中间鱼、最后两行沙。太矮（<8 行）或太窄（<12 格）就整个收起，联系人占满。
//! 只在左栏「好友」页显示（main.ts 切 tab 时调 setAquariumWanted），「群组」「最近」收起、列表占满。
//!
//! 里面有什么（位置按比例放、种子固定，重排尺寸不乱跳）：
//!   鱼 9 种：小丑鱼(跟鼠标) 金鱼 神仙鱼 灯鱼(群游) 孔雀鱼 河豚(被吓会鼓起来) 斗鱼(护地盘) 清道夫(贴底) 斑马鱼
//!   水草 5 种：长带草 / 水蕨 / 菊花草 / 皇冠草(三成红) / 莫斯球，水面另加浮萍
//!   装饰：石头、沉木、陶罐、宝箱(定时开盖冒泡)、气石气泡柱、潜水员小人、加热棒、温度计、螺、螃蟹、水面光束、沙面波光
//! 底色深（默认夜晶 #0d1020）用原版亮色 + 辉光；底色调浅了自动换成压深一档的用色（ink），字才看得见。
//!
//! 光影/材质/动作（2026-12-02 美化，风格不变，没加新物种/装饰/配置项）：
//!   静态层：水体越深越暗、水面下一条反光带、沙面受光/深处压暗/沙粒、石头和沉木带投影与受光面、水草根部阴影、玻璃壁高光
//!   每帧：光束顶亮往下渐隐并呼吸、沙面焦散光斑、鱼和装饰落在沙上的影子（越高越淡越大）
//!   鱼：尾摆（越靠尾摆幅越大，频率跟速度）、慢起伏、巡游冲一下滑一下、掉头时压扁弹开、受惊发抖；撒食有涟漪、气泡上升加速
import "./aquarium.css";
import { clamp01, luminance, mix, normalizeHex, rgba } from "./color";

/** config.json 的 aquarium 节 */
export interface AquariumOptions {
  enabled: boolean;
  /** #rrggbb */
  background: string;
  /** 0~1 */
  opacity: number;
  /** 1~8 */
  fishCount: number;
  /** 占列表区高度比例 0.1~0.9 */
  share: number;
  snail: boolean;
  crab: boolean;
}

// ---------------------------------------------------------------- 常量

const CW = 7;
const CH = 12;
const FRAME_MS = 1000 / 30;
const FISH_SPEED = 0.85;
const MIN_CELLS = 12;
const MIN_ROWS = 8;
const DIVIDER_PX = 7;
const MIRROR: Record<string, string> = { "<": ">", ">": "<", "(": ")", ")": "(", "/": "\\", "\\": "/", "{": "}", "}": "{", "[": "]", "]": "[" };
const SURF_GLYPHS = ["~", "-", "~", "'", "~", "`"];
/** 鱼掉头时身子横向压扁再弹开的时长（秒） */
const FLIP_S = 0.22;

type SpeciesKey = "clown" | "goldfish" | "angel" | "neon" | "guppy" | "puffer" | "betta" | "catfish" | "zebra";
type Temper = "clown" | "shy" | "still" | "calm" | "territorial";
type Paint = "clown" | "duo" | "rainbow" | "mono" | "stripe" | "neon" | "shimmer";

interface Species {
  label: string;
  /** 基础游速（格/秒，再乘 FISH_SPEED） */
  base: number;
  greed: number;
  sleepW: number;
  temper: Temper;
  color: string;
  accent: string;
  paint: Paint;
  bodies: string[];
  /** 受惊时换成这个身子（河豚鼓起来） */
  puff?: string;
  /** 常驻水层 0=最上 1=最下 */
  depth: [number, number];
}

const SPECIES: Record<SpeciesKey, Species> = {
  clown: { label: "小丑鱼", base: 2.4, greed: 1.25, sleepW: 1.2, temper: "clown", color: "#ff5a00", accent: "#ffe9a8", paint: "clown", bodies: ["><(((·>"], depth: [0.1, 0.9] },
  goldfish: { label: "金鱼", base: 2.0, greed: 1.1, sleepW: 1.8, temper: "calm", color: "#ff7a1a", accent: "#ffd27a", paint: "shimmer", bodies: ["><((°>", "><(((°>"], depth: [0.15, 0.85] },
  angel: { label: "神仙鱼", base: 1.7, greed: 0.9, sleepW: 2.0, temper: "still", color: "#d8dde6", accent: "#2a2f3a", paint: "stripe", bodies: [">^((^>"], depth: [0.2, 0.7] },
  neon: { label: "灯鱼", base: 3.0, greed: 0.9, sleepW: 1.4, temper: "shy", color: "#6ef9ff", accent: "#ff5a5a", paint: "neon", bodies: ["><>"], depth: [0.05, 0.45] },
  guppy: { label: "孔雀鱼", base: 2.3, greed: 1.0, sleepW: 1.6, temper: "calm", color: "#ff8ada", accent: "#8affd0", paint: "duo", bodies: ["><~°>"], depth: [0.1, 0.6] },
  puffer: { label: "河豚", base: 1.5, greed: 1.3, sleepW: 2.4, temper: "shy", color: "#ffe28a", accent: "#8a6a10", paint: "duo", bodies: ["><{°}>"], puff: "><{((°})>", depth: [0.3, 0.95] },
  betta: { label: "斗鱼", base: 2.1, greed: 1.1, sleepW: 1.5, temper: "territorial", color: "#d84cff", accent: "#6ef9ff", paint: "duo", bodies: [">=><((°>"], depth: [0.1, 0.8] },
  catfish: { label: "清道夫", base: 1.4, greed: 1.4, sleepW: 3.5, temper: "calm", color: "#b08a60", accent: "#5a3f24", paint: "stripe", bodies: ["><[_]>"], depth: [0.8, 1.0] },
  zebra: { label: "斑马鱼", base: 2.8, greed: 1.0, sleepW: 1.4, temper: "shy", color: "#c9d6e8", accent: "#3a4a6a", paint: "stripe", bodies: ["><(#>", ">=<(#(>"], depth: [0.1, 0.7] },
};
const OTHER_SPECIES = (Object.keys(SPECIES) as SpeciesKey[]).filter((key) => key !== "clown");
const ACCENTS = ["#ff8ada", "#ffe28a", "#8affd0", "#b7a4ff", "#ff9f6e"];
const RAINBOW = ["#6ef9ff", "#8affd0", "#ffe28a", "#ff8ada", "#b7a4ff"];
const CLOWN_BANDS = ["#ff2d00", "#ffe9a8", "#ff5a00", "#ff7a00", "#ffe9a8", "#240800", "#ff8a1f"];
const GREENS = ["#8affd0", "#6fe89a", "#b7ff8a", "#4fd0a0", "#9be07a"];
const RED_PLANT = ["#ff9f6e", "#ff7a5a"];
/** 装置/装饰的颜色（过一遍 ink 适配浅底） */
const DECO = {
  pot: "#c7734a", potHi: "#e8a07a", dark: "#241a10", chest: "#8a5a2b", chestHi: "#c98a3a", gold: "#ffc95c",
  diver: "#ff7a1a", helmet: "#ffe28a", fins: "#3a4150", metal: "#8aa0b8", metalHi: "#c8d0dc", red: "#ff5a5a",
  snail: "#d8a070", crab: "#ff6a3a", crabHi: "#ffe28a", eye: "#241a10",
};

/** 深底用色（原版） */
const DARK = {
  surf: "#6ef9ff", bubble: "#8ad8ff", pellet: "#ffd27a", heart: "#ff8ada",
  sleep: "#b7c7d8", emote: "#ffd27a", alert: "#ff7379", scare: "#ffffff", eye: "#241a10",
  water: "rgba(110, 240, 255, 0.05)", sand: "rgba(214, 190, 140, 0.35)", sandLine: "rgba(255, 230, 180, 0.35)",
  caustic: "rgba(160, 255, 255, 0.22)",
  rocks: ["#4a5568", "#8a95a8", "#2a3038"], wood: ["#6a4a2a", "#9a7a4a"], pebbles: ["#c4b090", "#a89070", "#d8c8a8"],
  // 光影/材质：影子、越深越暗、反光带、沙面受光/压暗、沙粒、玻璃壁高光、暗角（走 CSS 变量）
  shadow: "rgba(0, 0, 0, 0.55)", shade: "rgba(0, 4, 24, 0.32)", sheen: "rgba(180, 250, 255, 0.10)",
  sandSheen: "rgba(255, 236, 190, 0.12)", sandShade: "rgba(0, 0, 0, 0.32)", grainHi: "rgba(255, 240, 200, 0.35)", grainLo: "rgba(60, 40, 20, 0.35)",
  glass: "rgba(200, 240, 255, 0.12)", vignette: "rgba(0, 2, 12, 0.45)",
  inkK: 0,
};
/** 浅底用色：同一套角色压深 */
const LIGHT = {
  surf: "#3f8f9f", bubble: "#4a9cc0", pellet: "#6b4a26", heart: "#e04a9a",
  sleep: "#5a6b7a", emote: "#7a5a2a", alert: "#c03030", scare: "#111111", eye: "#111111",
  water: "rgba(110, 190, 200, 0.16)", sand: "rgba(196, 170, 120, 0.5)", sandLine: "rgba(120, 90, 50, 0.35)",
  caustic: "rgba(255, 255, 255, 0.35)",
  rocks: ["#8a95a8", "#c8d0dc", "#5a6474"], wood: ["#5a3a1a", "#7a5a3a"], pebbles: ["#b8a080", "#98785a", "#d0c0a0"],
  shadow: "rgba(20, 30, 40, 0.22)", shade: "rgba(0, 30, 50, 0.10)", sheen: "rgba(255, 255, 255, 0.35)",
  sandSheen: "rgba(255, 255, 255, 0.30)", sandShade: "rgba(60, 40, 20, 0.16)", grainHi: "rgba(255, 255, 255, 0.5)", grainLo: "rgba(80, 60, 30, 0.3)",
  glass: "rgba(255, 255, 255, 0.45)", vignette: "rgba(40, 60, 80, 0.18)",
  inkK: 0.45,
};

// ---------------------------------------------------------------- 小工具

const rand = (a: number, b: number): number => a + Math.random() * (b - a);
const clamp = (v: number, a: number, b: number): number => Math.max(a, Math.min(b, v));
const mirror = (text: string): string => [...text].reverse().map((ch) => MIRROR[ch] ?? ch).join("");
const sgn = (positive: boolean): 1 | -1 => (positive ? 1 : -1);
/** mulberry32：给"每次重排都一样"的东西用（石头、装饰、水草的位置） */
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = s;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- 实体

interface Fish {
  id: number;
  sp: SpeciesKey;
  bodyIdx: number;
  body: string;
  len: number;
  base: number;
  greed: number;
  sleepW: number;
  temper: Temper;
  color: string;
  accent: string;
  paint: Paint;
  hue: number;
  x: number;
  y: number;
  targetY: number;
  yLo: number;
  yHi: number;
  dir: 1 | -1;
  vx: number;
  mode: "cruise" | "idle" | "burst" | "sleep";
  modeT: number;
  satiety: number;
  digest: number;
  scareT: number;
  glowT: number;
  bubT: number;
  orbit: number;
  petT: number;
  petCool: number;
  puffT: number;
  fleeCool: number;
  /** 尾摆相位（弧度，按速度累计）；bob 慢起伏的初相 */
  swim: number;
  bob: number;
  /** 掉头压扁剩余时间；上一帧的朝向（用来发现掉头） */
  flipT: number;
  lastDir: 1 | -1;
}
interface Pellet { x: number; y: number; vy: number; age: number; drift: number; rest: boolean }
interface Bubble { x: number; y: number; v: number; ph: number }
interface Heart { x: number; y: number; age: number }
/** 撒食落点的涟漪：从 x 向两边荡开 */
interface Ripple { x: number; age: number }
type PlantKind = "ribbon" | "fern" | "feather" | "sword" | "moss";
interface Plant { kind: PlantKind; u: number; h: number; amp: number; rate: number; phase: number; color: string; dim: string; bud: boolean; bubbleT: number }
type DecoKind = "rocks" | "airstone" | "chest" | "wood" | "pot" | "diver" | "heater";
interface Deco { kind: DecoKind; u: number; w: number; h: number; x0: number }
interface Snail { x: number; y: number; dir: 1 | -1; mode: "crawl" | "pause" | "up" | "down"; modeT: number }
interface Crab { x: number; dir: 1 | -1; mode: "walk" | "rest" | "pinch"; modeT: number }
/** glow：0 不发光、1 微光（气泡）、2 亮光（爱心） */
interface Glyph { ch: string; color: string; glow: 0 | 1 | 2 }
interface Zone { c0: number; c1: number; rSurf: number; rFishMin: number; rFishMax: number; rSand: number }

const FOOD: Record<number, [number, number]> = { 3: [4, 5], 4: [4, 5], 7: [3, 4] };

// ---------------------------------------------------------------- 状态

let body: HTMLElement | null = null;
let pane: HTMLElement | null = null;
let canvas: HTMLCanvasElement | null = null;
let ctx: CanvasRenderingContext2D | null = null;
/** 静态层：底色、水色、沙、鹅卵石、石头、沉木——只在尺寸/配色变了时重画 */
let staticCanvas: HTMLCanvasElement | null = null;
let opts: AquariumOptions = { enabled: false, background: "#0d1020", opacity: 0.92, fishCount: 3, share: 0.5, snail: false, crab: true };
/** 当前左栏 tab 要不要鱼缸（只有「好友」要）；收起时跟窗口太矮一样走 relayout，鱼的位置留着 */
let tabWanted = true;
let L = { w: 0, h: 0, cols: 0, rows: 0 };
let zone: Zone = { c0: 0, c1: -1, rSurf: 1, rFishMin: 3, rFishMax: 2, rSand: 1 };
const fish: Fish[] = [];
const pellets: Pellet[] = [];
const bubbles: Bubble[] = [];
const hearts: Heart[] = [];
const ripples: Ripple[] = [];
let grid: Array<Glyph | null> = [];
let palette = DARK;
let glowBlur = 6;
let t = 0;
let running = false;
let last = 0;
let acc = 0;
let fishSeq = 0;
const mouse = { x: -99, y: -99, in: false, lastMove: -99, still: 99 };
/** 造景种子：固定一次，之后重排尺寸/换色都按它摆，不会乱跳 */
const worldSeed = Math.floor(Math.random() * 1e9);
const world = {
  decos: [] as Deco[],
  plants: [] as Plant[],
  duckweed: [] as { u: number; spd: number; ch: string }[],
  snail: { x: 2, y: 4, dir: 1, mode: "crawl", modeT: 3 } as Snail,
  crab: { x: 6, dir: 1, mode: "walk", modeT: 5 } as Crab,
  chestT: rand(14, 24),
  chestOpen: 0,
  chestBubbleT: 0,
  airT: 0,
  diverT: 2,
};

// ---------------------------------------------------------------- 对外

/** 挂到左栏的鱼缸面板上（main.ts 的 DOM 装好后调一次）；body 是「联系人 + 分割条 + 鱼缸」那个容器 */
export function initAquarium(bodyEl: HTMLElement, paneEl: HTMLElement, canvasEl: HTMLCanvasElement): void {
  body = bodyEl;
  pane = paneEl;
  canvas = canvasEl;
  ctx = canvas.getContext("2d", { alpha: true });
  pane.addEventListener("pointermove", onPointerMove);
  pane.addEventListener("pointerleave", () => { mouse.in = false; });
  pane.addEventListener("pointerdown", onPointerDown);
  // 盯容器而不是面板：面板收起后尺寸为 0，窗口再拉大时只有容器会变，这样才能重新放出来
  new ResizeObserver(() => relayout()).observe(body);
  relayout();
}

/** 换设置（config.json 改了 / 启动时）；鱼数变了只增减，不重抽已有的鱼 */
export function configureAquarium(next: AquariumOptions): void {
  const share = clamp(Number(next.share) || 0.5, 0.1, 0.9);
  opts = {
    enabled: next.enabled,
    background: normalizeHex(next.background, "#0d1020"),
    opacity: clamp01(Number(next.opacity)),
    fishCount: clamp(Math.round(next.fishCount) || 3, 1, 8),
    share,
    snail: next.snail,
    crab: next.crab,
  };
  body?.style.setProperty("--aq-share", String(share));
  while (fish.length > opts.fishCount) fish.pop();
  while (fish.length < opts.fishCount) fish.push(makeFish(fish.length));
  relayout();
}

/** 左栏换 tab：只有「好友」要鱼缸，其他页收起（联系人占满）；换回来鱼还在原位 */
export function setAquariumWanted(wanted: boolean): void {
  if (tabWanted === wanted) return;
  tabWanted = wanted;
  relayout();
}

/** 尺寸变了（窗口 / 左栏收放 / 配置）：重量格子，太矮太窄就整个收起 */
export function relayout(): void {
  if (!body || !pane || !canvas || !ctx) return;
  const bodyH = body.clientHeight;
  const bodyW = body.clientWidth;
  const paneH = Math.round(opts.share * Math.max(0, bodyH - DIVIDER_PX));
  // 按容器尺寸判断放不放得下：面板一旦收起宽高就是 0，按它算永远放不回来
  const fits = opts.enabled && tabWanted && paneH >= MIN_ROWS * CH && bodyW - 2 >= MIN_CELLS * CW;
  body.classList.toggle("aq-off", !fits);
  if (!fits) {
    L = { w: 0, h: 0, cols: 0, rows: 0 };
    syncLoop();
    return;
  }
  const w = pane.clientWidth;
  const h = pane.clientHeight;
  if (!w || !h) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.font = '100px Consolas, "Cascadia Mono", "Courier New", monospace';
  const advance = Math.max(0.4, ctx.measureText("M").width / 100);
  const fontSize = Math.min(CW / advance, CH * 0.98);
  ctx.font = `${fontSize.toFixed(2)}px Consolas, "Cascadia Mono", "Courier New", monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  L = { w, h, cols: Math.floor(w / CW), rows: Math.floor(h / CH) };

  zone.c0 = 0;
  zone.c1 = L.cols - 1;
  zone.rSurf = 1;
  zone.rSand = L.rows - 2;
  zone.rFishMin = zone.rSurf + 2;
  zone.rFishMax = Math.max(zone.rFishMin, zone.rSand - 1);

  // 底色深浅 → 用色。透明度低时左栏的浅蓝会透上来，所以按混合后的实际颜色判断
  const effective = mix(opts.background, "#cde6f7", 1 - opts.opacity);
  palette = luminance(effective) < 0.5 ? DARK : LIGHT;
  glowBlur = palette === DARK ? 6 : 2;
  pane.style.backgroundColor = rgba(opts.background, opts.opacity);
  pane.style.setProperty("--aq-vignette", palette.vignette);

  layoutWorld();
  for (const f of fish) clampFish(f);
  for (const p of pellets) {
    p.x = clamp(p.x, 0.5, zone.c1);
    p.y = Math.min(p.y, zone.rSand - 0.35);
  }
  if (!staticCanvas) staticCanvas = document.createElement("canvas");
  renderStatic();
  if (running) paint();
  syncLoop();
}

// ---------------------------------------------------------------- 造景：装饰 / 水草 / 浮萍（按比例摆，种子固定）

/** 装饰：中心 u、宽 w 格、高 h 行。窄缸（<34 格）只留石头/气石/沉木/宝箱 */
const DECO_PLAN: Array<{ kind: DecoKind; u: number; w: number; h: number; narrow?: boolean }> = [
  { kind: "rocks", u: 0.14, w: 9, h: 3 },
  { kind: "airstone", u: 0.26, w: 4, h: 1 },
  { kind: "chest", u: 0.37, w: 7, h: 3 },
  { kind: "wood", u: 0.54, w: 11, h: 4 },
  { kind: "pot", u: 0.7, w: 8, h: 4, narrow: true },
  { kind: "diver", u: 0.82, w: 3, h: 4, narrow: true },
  { kind: "heater", u: 0.93, w: 1, h: 7, narrow: true },
];

/** 莫斯球贴着哪个装饰 */
const mossAnchors: Deco[] = [];

function layoutWorld(): void {
  const cols = L.cols;
  const narrow = cols < 34;
  world.decos = DECO_PLAN.filter((d) => !narrow || !d.narrow).map((d) => {
    const x0 = clamp(Math.round(d.u * (cols - 1)) - Math.floor(d.w / 2), 1, cols - 1 - d.w);
    return { kind: d.kind, u: d.u, w: d.w, h: d.h, x0 };
  });

  // 水草：沿宽度均匀撒，各种轮着来；皇冠草三成红色
  const rng = makeRng(worldSeed + 3);
  const kinds: PlantKind[] = ["ribbon", "fern", "feather", "sword", "ribbon", "fern", "feather"];
  const n = narrow ? 4 : 7;
  world.plants = [];
  for (let i = 0; i < n; i++) {
    const kind = kinds[i % kinds.length];
    const red = kind === "sword" && rng() < 0.3;
    const color = red ? RED_PLANT[Math.floor(rng() * RED_PLANT.length)] : GREENS[Math.floor(rng() * GREENS.length)];
    const maxH = clamp(zone.rSand - zone.rSurf - 2, 1, kind === "ribbon" ? 8 : kind === "sword" ? 5 : 6);
    world.plants.push({
      kind,
      u: (i + 0.5) / n + (rng() - 0.5) * 0.06,
      h: Math.round(rand(Math.min(3, maxH), maxH)),
      amp: kind === "ribbon" ? rand(2, 3) : rand(1, 2),
      rate: rand(0.45, 0.8),
      phase: rng() * 6.28,
      color,
      dim: mix(color, "#000000", 0.45),
      bud: rng() < 0.4,
      bubbleT: rand(4, 12),
    });
  }
  // 浮萍：贴着水面慢慢往右漂
  world.duckweed = [];
  const dn = Math.round(cols / 7);
  for (let i = 0; i < dn; i++) {
    world.duckweed.push({ u: rng(), spd: rand(0.08, 0.25), ch: [",", ".", ";"][Math.floor(rng() * 3)] });
  }
  // 螺、螃蟹：起点固定在造景种子上
  world.snail.x = 1 + rng() * (cols - 3);
  world.snail.y = zone.rSand - 1;
  world.crab.x = 1 + rng() * Math.max(1, cols - 8);
  // 莫斯球贴着石头和沉木脚下（各一个，画的时候按装饰位置算）
  mossAnchors.length = 0;
  const rocks = world.decos.find((d) => d.kind === "rocks");
  const wood = world.decos.find((d) => d.kind === "wood");
  if (rocks) mossAnchors.push(rocks);
  if (wood) mossAnchors.push(wood);
}

// ---------------------------------------------------------------- 建 fish

let speciesBag: SpeciesKey[] = [];

function makeFish(index: number): Fish {
  // 保底一条小丑鱼（01），其余从别的种里不重复地抽，抽完一轮再抽
  let sp: SpeciesKey;
  if (index === 0) sp = "clown";
  else {
    if (!speciesBag.length) speciesBag = [...OTHER_SPECIES].sort(() => Math.random() - 0.5);
    sp = speciesBag.pop() ?? OTHER_SPECIES[0];
  }
  const s = SPECIES[sp];
  const bodyIdx = Math.floor(Math.random() * s.bodies.length);
  const bodyChars = s.bodies[bodyIdx];
  let paint = s.paint;
  if (sp !== "clown" && sp !== "angel" && sp !== "neon" && sp !== "catfish" && sp !== "zebra") {
    // 金鱼/孔雀/河豚/斗鱼：原版那套"六成彩色、四成单色"
    const styles: Paint[] = ["duo", "duo", "rainbow", "mono", "mono"];
    if (Math.random() < 0.5) paint = styles[Math.floor(Math.random() * styles.length)];
  }
  const span = zone.rFishMax - zone.rFishMin;
  const yLo = zone.rFishMin + s.depth[0] * span;
  const yHi = zone.rFishMin + s.depth[1] * span;
  const dir: 1 | -1 = Math.random() < 0.5 ? 1 : -1;
  return {
    id: ++fishSeq, sp, bodyIdx, body: bodyChars, len: bodyChars.length, base: s.base, greed: s.greed * rand(0.85, 1.15), sleepW: s.sleepW,
    temper: s.temper, color: s.color, accent: sp === "guppy" ? ACCENTS[Math.floor(Math.random() * ACCENTS.length)] : s.accent, paint,
    hue: Math.floor(rand(0, RAINBOW.length)),
    x: rand(1, Math.max(2, zone.c1 - 7)), y: rand(yLo, yHi), targetY: rand(yLo, yHi), yLo, yHi,
    dir, vx: 0, mode: "cruise", modeT: rand(2, 6), satiety: rand(35, 75),
    digest: 0, scareT: 0, glowT: 0, bubT: rand(1, 3), orbit: rand(0, 6.28), petT: 0, petCool: 0, puffT: 0, fleeCool: 0,
    swim: rand(0, 6.28), bob: rand(0, 6.28), flipT: 0, lastDir: dir,
  };
}

function clampFish(f: Fish): void {
  const span = zone.rFishMax - zone.rFishMin;
  const d = SPECIES[f.sp].depth;
  f.yLo = zone.rFishMin + d[0] * span;
  f.yHi = zone.rFishMin + d[1] * span;
  f.x = clamp(f.x, zone.c0, zone.c1 + 1 - f.len);
  f.y = clamp(f.y, f.yLo, f.yHi);
  f.targetY = clamp(f.targetY, f.yLo, f.yHi);
}

// ---------------------------------------------------------------- 实体

function spawnPellet(x?: number): void {
  const c = x ?? rand(zone.c0 + 1, zone.c1);
  pellets.push({ x: c, y: zone.rSurf + 0.3, vy: 0.5, age: 0, drift: rand(-0.15, 0.15), rest: false });
  if (pellets.length > 24) pellets.shift();
}
function spawnBubble(x: number, y: number, v?: number): void {
  bubbles.push({ x, y, v: v ?? rand(1.2, 2.4), ph: rand(0, 6.28) });
  if (bubbles.length > 64) bubbles.shift();
}
function spawnHeart(x: number, y: number): void {
  if (hearts.length >= 12) hearts.shift();
  hearts.push({ x, y, age: 0 });
}
/** 撒食：食粒落在随机位置，水面在 cx 处荡开一圈涟漪 */
function feed(n: number, cx?: number): void {
  for (let i = 0; i < n; i++) spawnPellet();
  ripples.push({ x: cx ?? pellets[pellets.length - 1]?.x ?? zone.c1 / 2, age: 0 });
  if (ripples.length > 6) ripples.shift();
}
function scare(f: Fish): void {
  f.scareT = 0.6;
  f.satiety = Math.max(0, f.satiety - 0.35);
  f.mode = "burst";
  f.modeT = rand(0.9, 1.5);
  if (SPECIES[f.sp].puff) f.puffT = 1.6;
  for (let i = 0; i < 3; i++) spawnBubble(f.x + f.len / 2, f.y - 0.2, rand(1.5, 2.5));
}
function eat(f: Fish, p: Pellet): void {
  const i = pellets.indexOf(p);
  if (i >= 0) pellets.splice(i, 1);
  const food = FOOD[f.len] ?? [3, 4];
  f.satiety = Math.min(100, f.satiety + rand(food[0], food[1]));
  f.digest = f.satiety >= 40 ? rand(6, 12) : rand(0.7, 1.4);
  f.glowT = 1.2;
}

// ---------------------------------------------------------------- 鱼（简化自 app.js 的 stepFish / stepCursorPull）

function pickMode(f: Fish): void {
  const weights: [Fish["mode"], number][] = [["cruise", 5], ["idle", 3], ["burst", 2], ["sleep", pellets.length ? 0.2 : f.sleepW]];
  let r = Math.random() * weights.reduce((a, [, v]) => a + v, 0);
  let mode: Fish["mode"] = "cruise";
  for (const [m, v] of weights) {
    r -= v;
    if (r <= 0) { mode = m; break; }
  }
  f.mode = mode;
  f.modeT = mode === "cruise" ? rand(4, 10) : mode === "idle" ? rand(1.6, 4.2) : mode === "burst" ? rand(0.9, 2.2) : rand(7, 16) * (0.7 + f.len * 0.06);
  if (mode === "burst") f.dir = Math.random() < 0.5 ? 1 : -1;
  // 灯鱼群游：往同伙的平均高度凑
  if (f.sp === "neon") {
    const mates = fish.filter((o) => o !== f && o.sp === "neon");
    if (mates.length) {
      f.targetY = clamp(mates.reduce((a, o) => a + o.y, 0) / mates.length + rand(-0.6, 0.6), f.yLo, f.yHi);
      return;
    }
  }
  f.targetY = rand(f.yLo, f.yHi);
}

function cursorPull(f: Fish, hx: number):
  | { away: boolean; k: number }
  | { orbit: boolean; R: number; k: number }
  | { toward: boolean; k: number }
  | null {
  if (!mouse.in) return null;
  const d = Math.hypot(mouse.x - hx, mouse.y - f.y);
  switch (f.temper) {
    case "shy": return d < 5.5 ? { away: true, k: 2.1 } : null;
    case "still": return mouse.still >= 1.8 && d < 11 ? { orbit: true, R: 3.4, k: 1.0 } : null;
    case "calm": return mouse.still < 0.7 && d < 6.5 ? { toward: true, k: 0.4 } : null;
    case "territorial": return mouse.still >= 1.8 && d < 9 ? { orbit: true, R: 3.0, k: 1.1 } : null;
    case "clown": return d < 14 ? { orbit: true, R: 2.2, k: 1.0 } : null;
  }
  return null;
}

function stepFish(f: Fish, dt: number): void {
  f.modeT -= dt;
  f.digest = Math.max(0, f.digest - dt);
  f.scareT = Math.max(0, f.scareT - dt);
  f.glowT = Math.max(0, f.glowT - dt);
  f.petCool = Math.max(0, f.petCool - dt);
  f.fleeCool = Math.max(0, f.fleeCool - dt);
  f.satiety = Math.max(0, f.satiety - dt * (100 / (5 * 3600)) - Math.abs(f.vx) * dt * 0.02);
  const z = zone;
  const hx = (): number => (f.dir > 0 ? f.x + f.len - 1 : f.x);
  if (f.mode === "sleep") {
    f.vx = 0;
    f.swim += dt * 1.3;
    f.y += Math.sin(t * 1.3 + f.id) * 0.08 * dt;
    if (Math.random() < dt * 0.5) spawnBubble(f.x + f.len / 2, f.y - 0.6, 0.6);
    if (pellets.length) { f.mode = "cruise"; f.modeT = rand(3, 6); }
    else if (f.modeT <= 0) { f.mode = "cruise"; f.modeT = rand(4, 10); }
    return;
  }
  if (f.modeT <= 0) pickMode(f);
  let speed = f.base * FISH_SPEED;
  // 河豚：鼠标凑近或被点就鼓起来，鼓着的时候慢半拍
  const sp = SPECIES[f.sp];
  if (sp.puff) {
    if (mouse.in && Math.hypot(mouse.x - hx(), mouse.y - f.y) < 2.5) f.puffT = 1.6;
    f.body = f.puffT > 0 ? sp.puff ?? sp.bodies[f.bodyIdx] : sp.bodies[f.bodyIdx];
    if (f.puffT > 0) {
      f.puffT -= dt;
      speed *= 0.55;
    }
    if (f.body.length !== f.len) f.len = f.body.length;
  }
  if (f.mode === "burst") speed *= 2.9;
  if (f.scareT > 0) speed *= 3.2;
  const hunger = f.satiety < 15 ? 3.0 : f.satiety < 40 ? 2.2 : 1.9;

  // 摸鱼：光标停在鱼身上 → 停下冒 ♥
  const held = mouse.in && f.petCool <= 0 && Math.abs(mouse.x - (f.x + f.len / 2)) < f.len / 2 + 0.5 && Math.abs(mouse.y - f.y) < 0.6;
  if (held) {
    f.petT += dt;
    f.vx = 0;
    if (f.petT >= 0.6) { spawnHeart(hx(), f.y - 0.6); f.petT = 0; f.petCool = 10; f.glowT = 1.5; }
  } else {
    f.petT = 0;
    let target: Pellet | null = null;
    if (f.digest <= 0 && f.satiety < 99) {
      let best: Pellet | null = null;
      let bestD = 14;
      for (const p of pellets) {
        const d = Math.hypot(p.x - hx(), p.y - f.y);
        if (d < bestD) { bestD = d; best = p; }
      }
      if (best) { target = best; speed *= hunger; }
    }
    const pull = target ? null : cursorPull(f, hx());
    if (target) {
      // 追食：离食粒横向 0.5 格内就停住等（浮在水面上的够不着，鱼在下面等着），步长永远不越过目标
      const dx = target.x - hx();
      const dy = target.y - f.y;
      if (Math.abs(dx) > 0.5) {
        f.dir = dx >= 0 ? 1 : -1;
        f.vx = f.dir * speed;
        f.x += f.dir * Math.min(Math.abs(dx), speed * dt);
      } else {
        f.vx = 0;
      }
      f.y += clamp(dy, -1.6, 1.6) * dt * 2.2;
      if (Math.abs(dx) < 0.9 && Math.abs(dy) < 0.7) eat(f, target);
    } else if (pull && "orbit" in pull) {
      const a = f.orbit + t * 1.2;
      const tx = mouse.x + Math.cos(a) * pull.R;
      const ty = clamp(mouse.y + Math.sin(a) * pull.R * 0.5, f.yLo, f.yHi);
      const dx = tx - hx();
      if (Math.abs(dx) > 0.3) f.dir = dx >= 0 ? 1 : -1;
      const step = speed * pull.k * (Math.abs(dx) < 0.6 ? 0.3 : 1);
      f.vx = f.dir * step;
      f.x += f.dir * Math.min(Math.abs(dx), step * dt);
      f.y += clamp(ty - f.y, -1, 1) * dt * 1.2;
    } else if (pull) {
      const dx = hx() - mouse.x;
      const dy = f.y - mouse.y;
      if ("away" in pull) {
        // 躲：背对光标跑，边跑边冒泡
        f.dir = sgn(dx >= 0);
        f.vx = f.dir * speed * pull.k;
        f.x += f.vx * dt;
        f.y += clamp(dy, -1, 1) * dt;
        if (Math.random() < dt * 4) spawnBubble(hx(), f.y - 0.3, 1.2);
      } else {
        // 靠：慢慢凑到光标旁边 1.5 格就停住，不再翻面
        if (Math.abs(dx) > 1.5) {
          f.dir = sgn(dx < 0);
          f.vx = f.dir * speed * pull.k;
          f.x += f.dir * Math.min(Math.abs(dx) - 1.5, speed * pull.k * dt);
        } else {
          f.vx = 0;
        }
        f.y += clamp(-dy, -1, 1) * dt;
      }
    } else {
      // 巡游是"冲一下、滑一下"：速度随时间起伏（0.7~1.25 倍），尾摆频率跟着速度走
      const glide = f.mode === "idle" ? 0.12 : 0.7 + 0.55 * Math.max(0, Math.sin(t * 1.3 + f.id * 2.1));
      f.vx = f.dir * speed * glide;
      f.x += f.vx * dt;
      f.y += clamp(f.targetY - f.y, -0.8, 0.8) * dt;
      if (f.mode === "idle") f.y += Math.sin(t * 2 + f.id) * 0.05 * dt;
    }
  }
  if (f.x + f.len > z.c1 + 1) { f.x = z.c1 + 1 - f.len; f.dir = -1; }
  if (f.x < z.c0) { f.x = z.c0; f.dir = 1; }
  f.y = clamp(f.y, f.yLo, f.yHi);
  f.swim += dt * (0.8 + Math.abs(f.vx) * 1.1) * 6.283;
  f.bubT -= dt;
  if (f.bubT <= 0) { f.bubT = rand(2.5, 6); spawnBubble(hx(), f.y - 0.4, 1); }
}

/** 鱼碰鱼：同一行、身子叠在一起时各让开半个身位（纵向 1.15 格/秒）；斗鱼靠得太近的鱼会被赶走 */
function stepBumps(dt: number): void {
  for (let i = 0; i < fish.length; i++) {
    const a = fish[i];
    if (a.mode === "sleep") continue;
    for (let j = i + 1; j < fish.length; j++) {
      const b = fish[j];
      if (b.mode === "sleep") continue;
      const overlapX = a.x + a.len > b.x && b.x + b.len > a.x;
      const dy = a.y - b.y;
      // 斗鱼护地盘：别的鱼进到 5 格内就被赶
      const betta = a.temper === "territorial" ? a : b.temper === "territorial" ? b : null;
      if (betta) {
        const other = betta === a ? b : a;
        if (other.fleeCool <= 0 && Math.abs(dy) < 1.3 && Math.abs(other.x - betta.x) < 5) {
          other.fleeCool = 4;
          other.mode = "burst";
          other.modeT = 0.9;
          other.dir = sgn(other.x >= betta.x);
          betta.glowT = 1;
        }
        continue;
      }
      if (Math.abs(dy) >= 0.7 || !overlapX) continue;
      // 上面的往上让、下面的往下让（y 越小越靠上）
      const away = dy <= 0 ? -1 : 1;
      a.y = clamp(a.y + away * 1.15 * dt, a.yLo, a.yHi);
      b.y = clamp(b.y - away * 1.15 * dt, b.yLo, b.yHi);
      a.targetY = clamp(a.y + away * 1.2, a.yLo, a.yHi);
      b.targetY = clamp(b.y - away * 1.2, b.yLo, b.yHi);
    }
  }
}

function stepPellets(dt: number): void {
  for (let i = pellets.length - 1; i >= 0; i--) {
    const p = pellets[i];
    p.age += dt;
    if (p.age > 45) { pellets.splice(i, 1); continue; }
    if (p.rest) continue;
    p.vy = Math.min(1.6, p.vy + dt * 1.2);
    p.y += p.vy * dt;
    p.x = clamp(p.x + p.drift * dt, zone.c0 + 0.5, zone.c1);
    if (p.y >= zone.rSand - 0.35) { p.y = zone.rSand - 0.35; p.rest = true; }
  }
}
function stepBubbles(dt: number): void {
  for (let i = bubbles.length - 1; i >= 0; i--) {
    const b = bubbles[i];
    b.v = Math.min(3.4, b.v + dt * 0.3);
    b.y -= b.v * dt;
    b.x += Math.sin(t * 3 + b.ph) * (0.2 + b.v * 0.08) * dt;
    if (b.y < zone.rSurf + 0.2) bubbles.splice(i, 1);
  }
}
function stepHearts(dt: number): void {
  for (let i = hearts.length - 1; i >= 0; i--) {
    const h = hearts[i];
    h.age += dt;
    h.y -= 1.7 * dt;
    if (h.age >= 1.15) hearts.splice(i, 1);
  }
}
function stepRipples(dt: number): void {
  for (let i = ripples.length - 1; i >= 0; i--) {
    ripples[i].age += dt;
    if (ripples[i].age >= 0.9) ripples.splice(i, 1);
  }
}

/** 装置动画：宝箱定时开盖冒泡、气石不停冒泡、潜水员隔几秒吐一串 */
function stepDecos(dt: number): void {
  const g = zone.rSand - 1;
  for (const d of world.decos) {
    if (d.kind === "chest") {
      world.chestT -= dt;
      if (world.chestOpen > 0) {
        world.chestOpen -= dt;
        world.chestBubbleT -= dt;
        if (world.chestBubbleT <= 0) {
          world.chestBubbleT = 0.22;
          spawnBubble(d.x0 + 3 + rand(-0.6, 0.6), g - 2.6, rand(1.4, 2.2));
        }
        if (world.chestOpen <= 0) world.chestT = rand(22, 45);
      } else if (world.chestT <= 0) {
        world.chestOpen = 1.6;
        world.chestBubbleT = 0;
      }
    } else if (d.kind === "airstone") {
      world.airT -= dt;
      if (world.airT <= 0) {
        world.airT = 0.22;
        spawnBubble(d.x0 + 1.5 + rand(-0.4, 0.4), g - 0.4, rand(1.9, 2.8));
      }
    } else if (d.kind === "diver") {
      world.diverT -= dt;
      if (world.diverT <= 0) {
        world.diverT = rand(2.5, 4.5);
        spawnBubble(d.x0 + 1, g - 3.6, rand(1.2, 1.8));
      }
    }
  }
}

/** 螺：沿沙面慢慢爬，时不时停下，偶尔顺玻璃往上爬一段再下来 */
function stepSnail(dt: number): void {
  const s = world.snail;
  const g = zone.rSand - 1;
  s.modeT -= dt;
  if (s.modeT <= 0) {
    const r = Math.random();
    if (s.mode === "up") { s.mode = "down"; s.modeT = 99; }
    else if (s.mode === "down") { s.mode = "crawl"; s.modeT = rand(4, 9); s.dir = Math.random() < 0.5 ? 1 : -1; }
    else if (r < 0.3) { s.mode = "up"; s.modeT = rand(3, 6); }
    else if (r < 0.6) { s.mode = "pause"; s.modeT = rand(2, 5); }
    else { s.mode = "crawl"; s.modeT = rand(4, 9); }
  }
  if (s.mode === "crawl") {
    s.x += s.dir * 0.35 * dt;
    if (s.x < zone.c0 + 1) { s.x = zone.c0 + 1; s.dir = 1; }
    if (s.x > zone.c1) { s.x = zone.c1; s.dir = -1; }
  } else if (s.mode === "up") {
    s.y = Math.max(zone.rSurf + 2, s.y - 0.8 * dt);
  } else if (s.mode === "down") {
    s.y = Math.min(g, s.y + 0.8 * dt);
    if (s.y >= g) { s.mode = "crawl"; s.modeT = rand(4, 9); }
  }
}

/** 螃蟹：横着溜达、睡觉、被点了夹人并横着窜开 */
function stepCrab(dt: number): void {
  const c = world.crab;
  c.modeT -= dt;
  if (c.modeT <= 0) {
    if (c.mode === "pinch") { c.mode = "walk"; c.modeT = rand(4, 9); }
    else if (c.mode === "walk") {
      c.mode = Math.random() < 0.4 ? "rest" : "walk";
      c.modeT = c.mode === "rest" ? rand(8, 18) : rand(5, 12);
      if (Math.random() < 0.5) c.dir = -c.dir as 1 | -1;
    } else {
      c.mode = "walk";
      c.modeT = rand(6, 14);
      c.dir = Math.random() < 0.5 ? 1 : -1;
    }
  }
  const speed = c.mode === "pinch" ? 2.5 : c.mode === "walk" ? 0.75 : 0;
  c.x += c.dir * speed * dt;
  const min = zone.c0 + 1;
  const max = zone.c1 - 6;
  if (c.x < min) { c.x = min; c.dir = 1; }
  if (c.x > max) { c.x = max; c.dir = -1; }
}

function stepPlants(dt: number): void {
  const g = zone.rSand - 1;
  for (const pl of world.plants) {
    if (pl.kind === "moss") continue;
    pl.bubbleT -= dt;
    if (pl.bubbleT <= 0) {
      pl.bubbleT = rand(5, 12);
      spawnBubble(1 + pl.u * (L.cols - 2), g - pl.h * 0.7, 0.9);
    }
  }
}

function step(dt: number): void {
  t += dt;
  mouse.still = t - mouse.lastMove;
  for (const f of fish) stepFish(f, dt);
  stepBumps(dt);
  // 掉头：朝向跟上一帧不一样 → 接下来 FLIP_S 秒身子横向压扁再弹开（drawFish 里画）
  for (const f of fish) {
    f.flipT = Math.max(0, f.flipT - dt);
    if (f.dir !== f.lastDir) { f.flipT = FLIP_S; f.lastDir = f.dir; }
  }
  stepDecos(dt);
  if (opts.snail) stepSnail(dt);
  if (opts.crab) stepCrab(dt);
  stepPlants(dt);
  stepPellets(dt);
  stepBubbles(dt);
  stepHearts(dt);
  stepRipples(dt);
}

// ---------------------------------------------------------------- 画：静态层（底色/沙/石头/沉木）+ 每帧（光束/字符格/鱼/波光）

/** 当前配色下的字色：浅底时压深 */
function ink(color: string): string {
  return palette.inkK > 0 ? mix(color, "#000000", palette.inkK) : color;
}

function sandWave(u: number): number {
  return zone.rSand * CH + 4 + Math.sin(u * 11 + 1.3) * 2.2 + Math.sin(u * 27) * 1;
}
/** 沙带的闭合路径（从左沿沙面走到右，再到底边）；填两次：底色、受光/压暗渐变 */
function sandPath(g: CanvasRenderingContext2D): void {
  g.beginPath();
  g.moveTo(0, L.h);
  for (let x = 0; x <= L.w; x += 2) g.lineTo(x, sandWave(x / L.w));
  g.lineTo(L.w, L.h);
  g.closePath();
}

function renderStatic(): void {
  if (!staticCanvas) return;
  const dpr = window.devicePixelRatio || 1;
  staticCanvas.width = Math.round(L.w * dpr);
  staticCanvas.height = Math.round(L.h * dpr);
  const g = staticCanvas.getContext("2d");
  if (!g) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = rgba(opts.background, opts.opacity);
  g.fillRect(0, 0, L.w, L.h);
  const ySurf = zone.rSurf * CH + 2;
  const ySand = sandWave(0.5);
  // 水体：原色打底，再叠一层"越深越暗"；水面下贴一条反光带
  g.fillStyle = palette.water;
  g.fillRect(0, ySurf, L.w, ySand - ySurf);
  let grad = g.createLinearGradient(0, ySurf, 0, L.h);
  grad.addColorStop(0, "rgba(0,0,0,0)");
  grad.addColorStop(1, palette.shade);
  g.fillStyle = grad;
  g.fillRect(0, ySurf, L.w, L.h - ySurf);
  grad = g.createLinearGradient(0, ySurf + CH, 0, ySurf + CH + 14);
  grad.addColorStop(0, palette.sheen);
  grad.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = grad;
  g.fillRect(0, ySurf + CH, L.w, 14);
  // 沙带：底色 → 沙面受光/深处压暗 → 沙面那条亮线 → 沙粒
  g.fillStyle = palette.sand;
  sandPath(g);
  g.fill();
  grad = g.createLinearGradient(0, ySand - 3, 0, L.h);
  grad.addColorStop(0, palette.sandSheen);
  grad.addColorStop(0.45, "rgba(0,0,0,0)");
  grad.addColorStop(1, palette.sandShade);
  g.fillStyle = grad;
  sandPath(g);
  g.fill();
  g.strokeStyle = palette.sandLine;
  g.lineWidth = 1;
  g.beginPath();
  for (let x = 0; x <= L.w; x += 2) {
    const y = sandWave(x / L.w);
    if (x === 0) g.moveTo(x, y); else g.lineTo(x, y);
  }
  g.stroke();
  // 沙粒：种子固定的细点，亮暗各半
  const rngG = makeRng(worldSeed + 13);
  const grains = Math.round(L.w * 1.2);
  for (let i = 0; i < grains; i++) {
    const gx = rngG() * L.w;
    const top = sandWave(gx / L.w) + 3;
    const gy = top + rngG() * Math.max(1, L.h - top - 2);
    g.fillStyle = rngG() < 0.55 ? palette.grainHi : palette.grainLo;
    g.fillRect(Math.round(gx), Math.round(gy), 1, 1);
  }
  // 沙里的鹅卵石
  const rng = makeRng(worldSeed + 7);
  const pebbles = Math.round(L.w / 12);
  for (let i = 0; i < pebbles; i++) {
    const px = rng() * L.w;
    const py = sandWave(px / L.w) + 4 + rng() * Math.max(1, L.h - sandWave(px / L.w) - 7);
    const r = 1.2 + rng() * 1.8;
    g.fillStyle = palette.pebbles[Math.floor(rng() * palette.pebbles.length)] ?? palette.pebbles[0];
    g.beginPath();
    g.ellipse(px, py, r * 1.3, r, 0, 0, Math.PI * 2);
    g.fill();
  }
  // 字符画装饰（宝箱/陶罐/潜水员/气石）落在沙上的影子：装饰本身每帧画，影子固定，放静态层
  for (const d of world.decos) {
    if (d.kind !== "chest" && d.kind !== "pot" && d.kind !== "diver" && d.kind !== "airstone") continue;
    const cx = (d.x0 + d.w / 2) * CW;
    g.fillStyle = palette.shadow;
    g.beginPath();
    g.ellipse(cx, sandWave(cx / L.w) + 3, d.w * CW * 0.5, 2, 0, 0, Math.PI * 2);
    g.fill();
  }
  // 石头：三块，后面的大、前面的小；先铺投影再画石身，带暗面、受光面、几个纹理点
  const rocks = world.decos.find((d) => d.kind === "rocks");
  if (rocks) {
    const x0 = rocks.x0 * CW;
    const w = rocks.w * CW;
    const baseY = sandWave(0.5) + 3;
    const r2 = makeRng(worldSeed + 11);
    const stones: Array<{ rx: number; rw: number; rh: number }> = [];
    for (let i = 2; i >= 0; i--) {
      const rx = x0 + w * (0.2 + 0.3 * i) + (r2() - 0.5) * 8;
      const rw = (8 + r2() * 6) * (i === 1 ? 1.3 : 1);
      stones.push({ rx, rw, rh: rw * 0.9 });
    }
    g.fillStyle = palette.shadow;
    for (const s of stones) {
      g.beginPath();
      g.ellipse(s.rx, baseY, s.rw * 1.05, s.rh * 0.32, 0, 0, Math.PI * 2);
      g.fill();
    }
    for (const s of stones) {
      g.fillStyle = palette.rocks[0] ?? "#4a5568";
      g.beginPath();
      g.ellipse(s.rx, baseY - s.rh * 0.55, s.rw, s.rh, 0, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = palette.rocks[2] ?? "#2a3038";
      g.beginPath();
      g.ellipse(s.rx + s.rw * 0.15, baseY - s.rh * 0.25, s.rw * 0.85, s.rh * 0.35, 0, 0, Math.PI * 2);
      g.fill();
      // 纹理点：两处暗点
      g.fillRect(Math.round(s.rx - s.rw * 0.1), Math.round(baseY - s.rh * 0.95), 2, 1);
      g.fillRect(Math.round(s.rx + s.rw * 0.4), Math.round(baseY - s.rh * 0.7), 1, 1);
      g.fillStyle = palette.rocks[1] ?? "#8a95a8";
      g.beginPath();
      g.ellipse(s.rx - s.rw * 0.35, baseY - s.rh * 1.0, s.rw * 0.4, s.rh * 0.3, -0.4, 0, Math.PI * 2);
      g.fill();
    }
  }
  // 沉木：一根主枝往右上翘、一根小枝、一段末梢；投影 → 半透明树皮层 → 主枝 → 末梢 → 高光
  const wood = world.decos.find((d) => d.kind === "wood");
  if (wood) {
    const x0 = wood.x0 * CW;
    const w = wood.w * CW;
    const y0 = sandWave(0.5) + 2;
    g.fillStyle = palette.shadow;
    g.beginPath();
    g.ellipse(x0 + w * 0.3, y0 + 1.5, w * 0.32, 2, 0, 0, Math.PI * 2);
    g.fill();
    g.lineCap = "round";
    g.lineJoin = "round";
    const main = (): void => {
      g.beginPath();
      g.moveTo(x0, y0);
      g.bezierCurveTo(x0 + w * 0.3, y0 - 10, x0 + w * 0.45, y0 - 24, x0 + w * 0.8, y0 - 32);
    };
    g.globalAlpha = 0.45;
    g.strokeStyle = palette.wood[0] ?? "#6a4a2a";
    g.lineWidth = 6;
    main();
    g.stroke();
    g.globalAlpha = 1;
    g.lineWidth = 4;
    main();
    g.stroke();
    g.lineWidth = 3;
    g.beginPath();
    g.moveTo(x0 + w * 0.45, y0 - 22);
    g.quadraticCurveTo(x0 + w * 0.4, y0 - 32, x0 + w * 0.3, y0 - 38);
    g.stroke();
    // 末梢：从主枝尖端再伸出一段细的
    g.lineWidth = 1.6;
    g.beginPath();
    g.moveTo(x0 + w * 0.8, y0 - 32);
    g.quadraticCurveTo(x0 + w * 0.88, y0 - 37, x0 + w * 0.96, y0 - 42);
    g.stroke();
    g.strokeStyle = palette.wood[1] ?? "#9a7a4a";
    g.lineWidth = 1.2;
    g.beginPath();
    g.moveTo(x0 + 1, y0 - 1);
    g.bezierCurveTo(x0 + w * 0.3, y0 - 11, x0 + w * 0.45, y0 - 25, x0 + w * 0.8, y0 - 33);
    g.stroke();
  }
  // 水草根部一小片阴影
  for (const pl of world.plants) {
    if (pl.kind === "moss") continue;
    const cx = (1 + pl.u * (L.cols - 2) + 0.5) * CW;
    g.fillStyle = palette.shadow;
    g.beginPath();
    g.ellipse(cx, sandWave(cx / L.w) + 2.5, 5, 1.6, 0, 0, Math.PI * 2);
    g.fill();
  }
  // 玻璃壁高光：左边一道宽的、右边一道窄的（光从左上来）
  g.fillStyle = palette.glass;
  g.fillRect(0, ySurf, 2, L.h - ySurf);
  g.globalAlpha = 0.5;
  g.fillRect(L.w - 1, ySurf, 1, L.h - ySurf);
  g.globalAlpha = 1;
}

function put(c: number, r: number, ch: string, color: string, glow: 0 | 1 | 2 = 0): void {
  const cc = Math.round(c);
  const rr = Math.round(r);
  if (cc < 0 || cc >= L.cols || rr < 0 || rr >= L.rows) return;
  grid[rr * L.cols + cc] = { ch, color: ink(color), glow };
}

/** 把一张字符画按颜色表贴到格子里；x0 左沿，rBottom 底行 */
function drawSprite(rows: string[], colors: Record<string, string>, x0: number, rBottom: number): void {
  const top = rBottom - (rows.length - 1);
  rows.forEach((row, ri) => {
    for (let i = 0; i < row.length; i++) {
      const ch = row[i];
      const color = colors[ch];
      if (color) put(x0 + i, top + ri, ch, color);
    }
  });
}

/** 水面占两行：第一行密，第二行只留较高的波峰（原版做法） */
function drawSurface(): void {
  const s = t * 2.1;
  for (let c = zone.c0; c <= zone.c1; c++) {
    const p = c - s;
    const base = Math.sin(p * 0.52) + Math.sin(p * 1.63 + 1.2) * 0.55 + Math.sin(p * 0.27 + 4.1) * 0.85;
    const k = Math.abs(Math.floor(p));
    put(c, zone.rSurf, SURF_GLYPHS[k % SURF_GLYPHS.length] ?? "~", palette.surf);
    if (base > 0.9) put(c, zone.rSurf + 1, SURF_GLYPHS[(k + 3) % SURF_GLYPHS.length] ?? "~", palette.surf);
  }
  for (let i = 0; i < world.duckweed.length; i++) {
    const d = world.duckweed[i];
    if (!d) continue;
    put((d.u * L.cols + t * d.spd) % L.cols, zone.rSurf, d.ch, GREENS[i % GREENS.length] ?? GREENS[0]);
  }
  // 撒食的涟漪：从落点向两边荡开的两道短横，画在第二行（那行只留波峰，大多空着）
  for (const rp of ripples) {
    const r = rp.age * 7;
    put(rp.x - r, zone.rSurf + 1, "-", palette.surf);
    put(rp.x + r, zone.rSurf + 1, "-", palette.surf);
    if (rp.age < 0.35) put(rp.x, zone.rSurf + 1, "·", palette.surf);
  }
}

function drawDecos(): void {
  const g = zone.rSand - 1;
  for (const d of world.decos) {
    const x0 = d.x0;
    switch (d.kind) {
      case "airstone":
        drawSprite(["[~~]"], { "[": DECO.metal, "]": DECO.metal, "~": DECO.metalHi }, x0, g);
        break;
      case "chest": {
        const open = world.chestOpen > 0;
        drawSprite(open ? [" /___/ ", "|#####|", "|=====|"] : [" .---. ", "|#####|", "|=====|"],
          { "/": DECO.chestHi, "_": DECO.chestHi, ".": DECO.chestHi, "-": DECO.chestHi, "|": DECO.chest, "=": DECO.chest, "#": DECO.gold }, x0, g);
        if (open && Math.floor(t * 8) % 2 === 0) put(x0 + 6, g - 3, "*", DECO.gold);
        break;
      }
      case "pot":
        drawSprite(["  ~~~~  ", " /    \\ ", "|  []  |", " \\____/ "],
          { "~": DECO.potHi, "/": DECO.pot, "\\": DECO.pot, "|": DECO.pot, "[": DECO.dark, "]": DECO.dark, "_": DECO.pot }, x0, g);
        break;
      case "diver":
        drawSprite([" o ", "/|\\", " | "], { "o": DECO.helmet, "/": DECO.diver, "|": DECO.diver, "\\": DECO.diver }, x0, g - 1);
        drawSprite(["/\\"], { "/": DECO.fins, "\\": DECO.fins }, x0, g);
        break;
      case "heater":
        for (let k = 0; k < d.h; k++) {
          const ch = k === d.h - 1 ? "[" : k === 0 ? "]" : k === d.h - 3 ? "•" : "|";
          put(x0, g - k, ch, ch === "•" ? DECO.red : k === 0 || k === d.h - 1 ? DECO.metalHi : DECO.metal);
        }
        break;
      default:
        break;
    }
  }
  // 温度计贴在右边玻璃上
  const rows = ["°", "|", "•", "•", "•", "|", "|", "o"];
  rows.forEach((ch, k) => put(zone.c1, zone.rSurf + 2 + k, ch, ch === "•" || ch === "o" ? DECO.red : DECO.metalHi));
}

function drawPlants(): void {
  const g = zone.rSand - 1;
  const xOf = (pl: Plant): number => 1 + pl.u * (L.cols - 2);
  for (const pl of world.plants) {
    if (pl.kind === "moss") continue;
    const x = xOf(pl);
    for (let k = 0; k < pl.h; k++) {
      const tt = (k + 1) / pl.h;
      // 大摆（慢）叠一层小颤（快、幅度小）；取整后只在临界处多抖一下，看着不机械
      const off = Math.round(Math.sin(t * pl.rate + pl.phase - k * 0.35) * pl.amp * tt + Math.sin(t * pl.rate * 2.7 + pl.phase * 1.3 - k * 0.6) * 0.3 * tt);
      const r = g - k;
      const color = tt < 0.45 ? pl.dim : pl.color;
      switch (pl.kind) {
        case "ribbon":
          put(x + off, r, off > 0 ? ")" : off < 0 ? "(" : pl.bud && k === pl.h - 1 ? "°" : "|", color);
          break;
        case "fern":
          put(x + off, r, pl.bud && k === pl.h - 1 ? "°" : "|", color);
          if (k > 0 && k < pl.h - 1) put(x + off + (k % 2 === 0 ? -1 : 1), r, k % 2 === 0 ? "," : "'", pl.dim);
          break;
        case "feather":
          put(x + off, r, k === pl.h - 1 ? (pl.bud ? "*" : "Y") : k % 2 === 1 ? "Y" : "|", color);
          break;
        case "sword":
          break;
        default:
          break;
      }
    }
    if (pl.kind === "sword") {
      // 皇冠草：五片叶子张成扇形
      const leaves = [-2, -1, 0, 1, 2];
      leaves.forEach((j) => {
        const hj = Math.max(1, Math.round(pl.h * (1 - Math.abs(j) * 0.25)));
        for (let k = 0; k < hj; k++) {
          const tt = (k + 1) / hj;
          const sway = Math.round(Math.sin(t * pl.rate + pl.phase - k * 0.3) * pl.amp * tt * 0.6 * (j === 0 ? 0.3 : 1));
          const ch = j < 0 ? "/" : j > 0 ? "\\" : pl.bud && k === hj - 1 ? "°" : "|";
          put(x + j + sway, g - k, ch, tt < 0.45 ? pl.dim : pl.color);
        }
      });
    }
  }
  // 莫斯球：贴着石头/沉木
  let n = 0;
  for (const anchor of mossAnchors) {
    const color = GREENS[n % GREENS.length] ?? GREENS[0];
    drawSprite(["(~~)", "\\__/"], { "(": color, "~": color, ")": color, "\\": color, "_": color, "/": color }, anchor.x0 + (n === 0 ? 1 : anchor.w - 4), g);
    n++;
  }
}

function drawSnail(): void {
  const s = world.snail;
  put(s.x, s.y, "@", DECO.snail);
  put(s.x + s.dir * 0.6, s.y - 0.6, "'", DECO.snail);
}

function drawCrab(): void {
  const c = world.crab;
  const g = zone.rSand - 1;
  const x0 = Math.round(c.x);
  if (c.mode === "rest") {
    drawSprite(["(-oo-)"], { "(": DECO.crab, "-": DECO.crab, "o": DECO.eye, ")": DECO.crab }, x0, g);
    return;
  }
  const claw = c.mode === "pinch" && Math.floor(t * 10) % 2 === 0 ? "*" : "^";
  put(x0, g - 1, claw, DECO.crabHi);
  put(x0 + 5, g - 1, claw, DECO.crabHi);
  drawSprite(["<(oo)>"], { "<": DECO.crab, "(": DECO.crab, "o": DECO.eye, ")": DECO.crab, ">": DECO.crab }, x0, g);
  put(x0 + 1, g + 1, "v", DECO.crab);
  put(x0 + 3, g + 1, "v", DECO.crab);
  put(x0 + 5, g + 1, "v", DECO.crab);
}

function fishColor(f: Fish, i: number): string {
  const len = f.body.length;
  switch (f.paint) {
    case "clown": return CLOWN_BANDS[i] ?? f.color;
    case "duo": return i === 0 || i === len - 1 ? f.accent : f.color;
    case "rainbow": return RAINBOW[(f.hue + i) % RAINBOW.length] ?? f.color;
    case "stripe": return i % 2 === 1 ? f.accent : f.color;
    case "neon": return i < 2 ? f.accent : f.color;
    case "shimmer": return mix(f.color, f.accent, len > 1 ? i / (len - 1) : 0);
    default: return f.color;
  }
}

/** 鱼身后的格子先让出来（水草/气泡/装饰被鱼挡住），头顶表情进格子 */
function reserveFish(f: Fish): void {
  const r = Math.round(f.y);
  for (let i = 0; i < f.len; i++) {
    const c = Math.round(f.x + i);
    if (c >= 0 && c < L.cols && r >= 0 && r < L.rows) grid[r * L.cols + c] = null;
  }
  const hx = f.dir > 0 ? f.x + f.len - 1 : f.x;
  if (f.mode === "sleep") put(hx, f.y - 1, "z", palette.sleep);
  else if (f.satiety <= 5) put(hx, f.y - 1, "!", palette.alert);
  else if (f.satiety < 40 && Math.sin(t * 0.9 + f.id * 1.7) > 0.3) put(hx, f.y - 1, "…", palette.emote);
}

/** 鱼按像素位置直接画（不进字符格），横竖都平滑滑行；只有鱼带辉光。
 *  动作：尾摆（越靠尾摆幅越大，频率跟速度走）、慢起伏、受惊发抖、掉头时横向压扁再弹开 */
function drawFish(f: Fish): void {
  if (!ctx) return;
  const s = f.dir > 0 ? f.body : mirror(f.body);
  const flash = f.scareT > 0 && Math.floor(t * 15) % 2 === 0;
  const sleeping = f.mode === "sleep";
  const speed = Math.abs(f.vx);
  const tailAmp = (sleeping ? 0.15 : Math.min(1, 0.28 + speed * 0.2)) * 1.6;
  const shiver = f.scareT > 0 ? Math.sin(t * 60) * 0.6 : 0;
  const baseY = f.y * CH + CH / 2 + 1 + Math.sin(t * 0.8 + f.bob) * 0.7 * (sleeping ? 1.6 : 1) + shiver;
  const scaled = f.flipT > 0;
  if (scaled) {
    const cx = (f.x + f.len / 2) * CW;
    ctx.save();
    ctx.translate(cx, 0);
    ctx.scale(1 - 0.7 * Math.sin(Math.PI * (1 - f.flipT / FLIP_S)), 1);
    ctx.translate(-cx, 0);
  }
  ctx.shadowBlur = f.glowT > 0 ? glowBlur * 1.8 : glowBlur;
  for (let i = 0; i < s.length; i++) {
    const w = i / Math.max(1, s.length - 1);
    const color = flash ? palette.scare : s[i] === "°" || s[i] === "·" ? palette.eye : fishColor(f, i);
    ctx.shadowColor = color;
    ctx.fillStyle = ink(color);
    ctx.fillText(s[i], (f.x + i + 0.5) * CW, baseY + Math.sin(f.swim - w * 4.2) * tailAmp * Math.pow(w, 1.6));
  }
  ctx.shadowBlur = 0;
  if (scaled) ctx.restore();
}

/** 把字符格里的东西按辉光等级画出来：0 不发光（水面/装饰/水草/鱼食/表情），1 微光（气泡），2 亮光（爱心） */
function flushGrid(glow: 0 | 1 | 2): void {
  if (!ctx) return;
  ctx.shadowBlur = glow === 2 ? glowBlur : glow === 1 ? glowBlur * 0.45 : 0;
  for (let r = 0; r < L.rows; r++) {
    for (let c = 0; c < L.cols; c++) {
      const g = grid[r * L.cols + c];
      if (!g || g.glow !== glow) continue;
      if (glow) ctx.shadowColor = g.color;
      ctx.fillStyle = g.color;
      ctx.fillText(g.ch, c * CW + CW / 2, r * CH + CH / 2 + 1);
    }
  }
  ctx.shadowBlur = 0;
}

/** 鱼落在沙面上的影子：越贴底越小越浓，越高越大越淡（水面漫射光）；贴底的清道夫不画 */
function drawFishShadows(): void {
  if (!ctx || zone.rSand <= zone.rFishMin) return;
  ctx.fillStyle = palette.shadow;
  for (const f of fish) {
    if (f.y >= zone.rSand - 0.6) continue;
    const cx = (f.x + f.len / 2) * CW;
    const up = clamp((zone.rSand - f.y) / Math.max(1, zone.rSand - zone.rFishMin), 0, 1);
    ctx.globalAlpha = 1 - up * 0.5;
    ctx.beginPath();
    ctx.ellipse(cx, sandWave(cx / L.w) + 3, f.len * CW * (0.35 + 0.25 * up), 1.5 + up * 1.2, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

let rayGrad: CanvasGradient | null = null;
let rayGradSpan = 0;

/** 水面斜下来的三道光：顶部亮、往下渐隐，宽度慢慢呼吸，每道里再一道更亮的细芯；渐变按高度缓存 */
function drawRays(): void {
  if (!ctx || palette === LIGHT) return;
  const ySurf = zone.rSurf * CH + 2;
  const ySand = sandWave(0.5);
  const span = ySand - ySurf;
  if (!rayGrad || rayGradSpan !== span) {
    rayGrad = ctx.createLinearGradient(0, ySurf, 0, ySand);
    rayGrad.addColorStop(0, "rgba(190, 255, 255, 0.09)");
    rayGrad.addColorStop(0.55, "rgba(190, 255, 255, 0.035)");
    rayGrad.addColorStop(1, "rgba(190, 255, 255, 0)");
    rayGradSpan = span;
  }
  ctx.fillStyle = rayGrad;
  for (let k = 0; k < 3; k++) {
    const bx = L.w * (0.08 + 0.3 * k) + Math.sin(t * 0.12 + k * 1.7) * 10;
    const breathe = 1 + Math.sin(t * 0.3 + k * 2.3) * 0.22;
    ctx.globalAlpha = 0.8 + Math.sin(t * 0.17 + k * 0.9) * 0.2;
    rayQuad(bx, 24 * breathe, 70 * breathe, ySurf, ySand);
    ctx.globalAlpha *= 0.7;
    rayQuad(bx + 9 * breathe, 5 * breathe, 14 * breathe, ySurf, ySand);
  }
  ctx.globalAlpha = 1;
}
/** 一道光束的四边形：顶边在 ySurf 从 bx 到 bx+top，底边在 ySand 整体右移 bot */
function rayQuad(bx: number, top: number, bot: number, ySurf: number, ySand: number): void {
  if (!ctx) return;
  ctx.beginPath();
  ctx.moveTo(bx, ySurf);
  ctx.lineTo(bx + top, ySurf);
  ctx.lineTo(bx + top + bot, ySand);
  ctx.lineTo(bx + bot, ySand);
  ctx.closePath();
  ctx.fill();
}

/** 沙面上的波光：一片慢慢呼吸的焦散光斑（位置种子固定）+ 两条慢慢晃的细线 */
function drawCaustics(): void {
  if (!ctx) return;
  const n = Math.max(4, Math.round(L.w / 14));
  ctx.fillStyle = palette.caustic;
  for (let i = 0; i < n; i++) {
    const u = (i + 0.5) / n + Math.sin(t * 0.13 + i * 2.4) * 0.025;
    const pulse = 0.5 + 0.5 * Math.sin(t * 0.8 + i * 1.9);
    ctx.globalAlpha = pulse;
    ctx.beginPath();
    ctx.ellipse(u * L.w, sandWave(u) + 2 + Math.sin(t * 0.45 + i * 1.7) * 1.2, 3.5 + pulse * 4, 1.1 + pulse * 0.6, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  ctx.strokeStyle = palette.caustic;
  ctx.lineWidth = 1;
  for (let k = 0; k < 2; k++) {
    ctx.beginPath();
    for (let x = 0; x <= L.w; x += 4) {
      const y = sandWave(x / L.w) - 1 + Math.sin(x * 0.09 + t * 1.3 + k * 2.1) * 1.5 + Math.sin(x * 0.05 - t * 0.7) * 1.2;
      if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}

function paint(): void {
  if (!ctx) return;
  ctx.clearRect(0, 0, L.w, L.h);
  if (staticCanvas) ctx.drawImage(staticCanvas, 0, 0, L.w, L.h);
  drawRays();
  drawFishShadows();
  grid = new Array<Glyph | null>(L.cols * L.rows).fill(null);
  drawPlants();
  drawDecos();
  drawSurface();
  if (opts.snail) drawSnail();
  if (opts.crab) drawCrab();
  for (const b of bubbles) put(b.x, b.y, b.v > 1.8 ? "o" : "°", palette.bubble, 1);
  for (const p of pellets) {
    if (p.age > 42 && Math.floor(t * 6) % 2 === 0) continue;
    put(p.x, p.y, "•", palette.pellet);
  }
  for (const h of hearts) put(h.x, h.y, "♥", palette.heart, 2);
  for (const f of fish) reserveFish(f);
  flushGrid(0);
  for (const f of fish) drawFish(f);
  flushGrid(1);
  flushGrid(2);
  drawCaustics();
}

function syncLoop(): void {
  const should = L.cols >= MIN_CELLS && L.rows >= MIN_ROWS;
  if (should && !running) {
    running = true;
    last = 0;
    acc = 0;
    requestAnimationFrame(loop);
  } else if (!should) {
    running = false;
    if (ctx && canvas) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  }
}
function loop(now: number): void {
  if (!running) return;
  requestAnimationFrame(loop);
  if (!last) last = now;
  const delta = Math.min(now - last, 120);
  last = now;
  acc += delta;
  if (acc < FRAME_MS) return;
  const dt = Math.min(acc, 120) / 1000;
  acc = 0;
  step(dt);
  paint();
}

// ---------------------------------------------------------------- 输入（面板自己接：点水面撒食、点鱼惊一下、点螃蟹夹人、停在鱼身上摸）

function cellPos(e: PointerEvent): { x: number; y: number } {
  const r = pane?.getBoundingClientRect();
  return { x: (e.clientX - (r?.left ?? 0)) / CW, y: (e.clientY - (r?.top ?? 0)) / CH };
}
function onPointerMove(e: PointerEvent): void {
  const { x, y } = cellPos(e);
  if (Math.abs(x - mouse.x) > 0.05 || Math.abs(y - mouse.y) > 0.05) mouse.lastMove = t;
  mouse.x = x;
  mouse.y = y;
  mouse.in = y >= zone.rSurf - 0.5 && y <= zone.rSand + 0.5;
}
function onPointerDown(e: PointerEvent): void {
  if (e.button !== 0 || (e.target as HTMLElement | null)?.closest("button, a, input, textarea, select")) return;
  const { x, y } = cellPos(e);
  if (y < zone.rSurf) return;
  const g = zone.rSand - 1;
  const crab = world.crab;
  if (opts.crab && Math.abs(y - g) <= 1.3 && x >= crab.x - 1 && x <= crab.x + 7) {
    crab.mode = "pinch";
    crab.modeT = 0.75;
    crab.dir = Math.random() < 0.5 ? 1 : -1;
    return;
  }
  const snail = world.snail;
  if (opts.snail && Math.abs(y - snail.y) <= 0.7 && Math.abs(x - snail.x) <= 1) {
    snail.mode = "pause";
    snail.modeT = rand(3, 6);
    return;
  }
  const f = fish.find((o) => Math.abs(y - o.y) <= 0.6 && x >= o.x - 0.3 && x <= o.x + o.len + 0.3);
  if (f) scare(f);
  else feed(Math.round(rand(1, 3)), x);
}
