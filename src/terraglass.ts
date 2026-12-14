import type { StageContext, StageScene } from "./stage";

export interface TerraglassOptions {
  gridSize?: number;
  waterLevel?: number;
}

type Tool = "snow" | "pond" | "ice" | "fir";
type Pen = CanvasRenderingContext2D;
interface Branch { z: number; depth: number; snow: boolean; tint: number }
interface Cell {
  x: number; y: number; u: number; v: number; id: number; seed: number;
  h: number; ice: number; tree: number; rock: boolean; shade: number;
  branches: Branch[];
}
interface Spark { x: number; y: number; phase: number }
interface Particle { x: number; y: number; vx: number; vy: number; life: number }

// 8×4 的菱形以两像素为一级。先在整数坐标上拼合，再一次性缩到面板尺寸。
const Z = 6, FRAME = 1000 / 30, RADIUS = 3;
const clamp = (x: number, a: number, b: number) => Math.max(a, Math.min(b, x));
function hash(x: number, y: number, salt = 0) {
  let a = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(salt, 1274126177);
  a = Math.imul(a ^ (a >>> 13), 1274126177);
  return ((a ^ (a >>> 16)) >>> 0) / 4294967296;
}
function layer() {
  return document.createElement("canvas").getContext("2d")!;
}
function surface(c: Cell) { return c.v - (Math.max(0, c.h) + c.ice) * Z; }

// RGB 插值只在生成静态材质时使用。
function mix(a: number, b: number, t: number) {
  const s = 1 - t;
  return (((a >> 16) * s + (b >> 16) * t + .5) << 16) |
    ((((a >> 8) & 255) * s + ((b >> 8) & 255) * t + .5) << 8) |
    (((a & 255) * s + (b & 255) * t + .5) | 0);
}

// 坐标按 56 格标注；第三项为树高。留出中央的雪道和右前方的裸岩。
const forest = [
  [8, 8, 23], [14, 5, 30], [21, 9, 26], [27, 4, 38], [35, 7, 32],
  [44, 5, 26], [50, 10, 34], [29, 16, 22], [39, 15, 41], [47, 21, 29],
  [36, 24, 21], [51, 29, 24], [43, 32, 31], [49, 40, 18],
];

export function createTerraglassScene(initOpts: TerraglassOptions = {}): StageScene {
  const n = clamp(Math.round(initOpts.gridSize || 56), 48, 64);
  const sea = clamp(Math.round(initOpts.waterLevel || 3), 1, 5);
  const base = (9 + sea) * Z;
  const W = n * 8 + 24, horizon = 165, H = horizon + n * 4 + base + 20;
  const cells: Cell[] = [], grid: Cell[][] = Array.from({ length: n }, () => []);
  const at = (x: number, y: number) => grid[y]?.[x];
  const owner = new Int32Array(W * H);
  const sparks: Spark[] = [], particles: Particle[] = [];
  const flakes = Array.from({ length: 68 }, (_, i) => ({
    x: hash(i, 1), y: hash(i, 2), speed: 9 + hash(i, 3) * 20, size: .6 + hash(i, 4) * 1.4,
  }));
  let screen: Pen, cache: Pen, model: Pen, staticCanvas: HTMLCanvasElement;
  let image: ImageData, pixels: Uint8ClampedArray, bar: HTMLDivElement, events: AbortController | undefined;
  let tool: Tool = "snow", hover: Cell | null = null, pointer = -1;
  let scale = 1, zoom = 1, ox = 0, oy = 0, dpr = 1, dirty = true;
  let raf = 0, last = 0, time = 0;

  function reset() {
    cells.length = particles.length = 0;
    hover = null;
    // id 亦为遮挡顺序，沿 x+y 从后向前扫描。
    for (let d = 0; d < 2 * n - 1; d++) {
      for (let x = Math.max(0, d - n + 1); x <= Math.min(d, n - 1); x++) {
        const y = d - x, a = (x + .5) * 56 / n, b = (y + .5) * 56 / n;
        const seed = hash(x, y), ripple = Math.sin(a * .43 + b * .15) + Math.cos(b * .51);
        const shore = Math.hypot((a - 18) / 20, (b - 44) / 13) + ripple * .045 + seed * .026;
        const hill = 7.6 * Math.exp(-((a - 34) ** 2 + (b - 9) ** 2) / 520) +
          3.2 * Math.exp(-((a - 49) ** 2 + (b - 28) ** 2) / 150);
        let h = shore < 1 ? -Math.ceil((1 - shore) * sea) :
          1 + Math.round(Math.min(hill + .45 * ripple + seed * .29, (shore - 1) * 6));
        if (shore >= 1) h = Math.max(1, Math.min(h, 1 + Math.floor((56 - Math.max(a, b)) * .8)));
        // 冰脊从远岸弯向左边缘，外围是碎冰，脊线内的每根冰柱独立变高。
        const ridge = Math.hypot((a - 7) / 8.6, (b - 28 + a * .72 + 1.4 * Math.sin(a * .6)) / 13);
        const ice = ridge + seed * .12 < 1 ? Math.round(3 + 15 * (1 - ridge) +
          6 * hash(x >> 1, y >> 1, 8) + seed * 4) : 0;
        if (ice) h = 1;
        const vein = Math.abs(b - 38 + 4 * Math.sin(a * .3));
        const rock = !ice && h > 0 && seed > (vein < 1.6 && a > 32 ? .64 : .991);
        const c: Cell = { x, y, id: cells.length, u: W / 2 + (x - y) * 4, v: horizon + (d + 1) * 2,
          h, ice, tree: 0, rock, seed, shade: 0, branches: [] };
        grid[y][x] = c;
        cells.push(c);
      }
    }
    for (const [x, y, size] of forest) {
      const c = at(Math.floor(x * n / 56), Math.floor(y * n / 56));
      c.tree = size;
      c.rock = false;
      c.ice = 0;
    }
    dirty = true;
  }

  // 树冠拆成各格上的短柱，跟地形共用遮挡顺序，而非整棵贴在雪面上。
  function spruce(root: Cell) {
    const height = root.tree, layers = height < 25 ? 3 : 4;
    const radius = Math.round(height / 8), step = (height - 4) / layers;
    for (let y = -radius - 2; y <= radius + 2; y++) {
      for (let x = -radius - 2; x <= radius + 2; x++) {
        const c = at(root.x + x, root.y + y);
        if (!c) continue;
        const distance = Math.hypot(x, y);
        c.shade = Math.max(c.shade, .96 - Math.hypot(x - 1.6, y + .6) / (radius + 2));
        for (let i = 0; i < layers; i++) {
          const tint = hash(c.x, c.y, root.id + i);
          const r = radius * (1 - .63 * i / (layers - 1));
          const f = (distance + (tint - .5) * 1.15) / r;
          if (f > 1.08) continue;
          const bottom = root.h + Math.round(3 + step * i + tint * 1.5);
          const depth = Math.max(2, Math.round(step * (1.18 - .88 * Math.max(0, f))));
          c.branches.push({ z: bottom + depth, depth, tint, snow: tint > .56 || distance === 0 });
        }
      }
    }
  }

  // 同步记录可见像素所属的格子，鼠标命中和波光遮挡都无需逐帧遍历网格。
  function strip(c: Cell, x: number, top: number, bottom: number, rgb: number, water = false) {
    const end = Math.min(H, bottom) * W + x;
    for (let k = Math.max(0, top) * W + x; k < end; k += W) {
      const i = k * 4;
      if (water && owner[k] > c.id) continue;
      owner[k] = c.id;
      if (water) {
        pixels[i] = pixels[i] * .28 + (rgb >> 16) * .72;
        pixels[i + 1] = pixels[i + 1] * .28 + ((rgb >> 8) & 255) * .72;
        pixels[i + 2] = pixels[i + 2] * .28 + (rgb & 255) * .72;
      } else {
        pixels[i] = rgb >> 16;
        pixels[i + 1] = (rgb >> 8) & 255;
        pixels[i + 2] = rgb & 255;
      }
      pixels[i + 3] = 255;
    }
  }

  function block(c: Cell, y: number, depth: number, top: number, left: number, right: number, water = false) {
    for (let i = -4; i < 4; i++) {
      const inner = i >= -2 && i < 2 ? 1 : 0;
      const edge = y + inner + 1, x = c.u + i;
      strip(c, x, y - inner, edge, top, water);
      if (depth && (!water || (i < 0 ? c.y : c.x) === n - 1)) {
        strip(c, x, edge, edge + depth, i < 0 ? left : right, water);
      }
    }
  }

  function column(c: Cell) {
    const { x, y, seed, h, v } = c;
    const ground = v - h * Z;
    let ao = c.shade;
    for (const neighbor of [at(x - 1, y), at(x, y - 1), at(x + 1, y), at(x, y + 1)]) {
      if (neighbor) ao += clamp(neighbor.h + neighbor.ice - h, 0, 3) * .15;
    }
    ao = Math.min(1, ao);
    const snow = mix(mix(0xf2f6f8, seed < .5 ? 0xe4ecf0 : 0xffffff, Math.abs(seed - .5) * 1.7), 0xc8d4e0, ao);
    const lakebed = mix(0x578ca4, 0xd3edf1, clamp(.85 + h * .18 + seed * .23, 0, 1));
    const cap = c.rock ? 0x788591 : h < 0 ? lakebed : snow;
    // 仅填露出的侧面。外缘按统一海拔分带，内侧台阶保留雪檐。
    for (const side of [-1, 1]) {
      const next = side < 0 ? at(x, y + 1) : at(x + 1, y);
      const end = next ? v - next.h * Z : v + base;
      const light = side < 0;
      for (let a = ground; a < end; a += Z) {
        const z = (v - a) / Z;
        let color = z > -2 ? (light ? 0xd6e3ec : 0xb8c9da) :
          z > -7 ? (light ? 0x8a8f96 : 0x6b7076) : (light ? 0x4a4e54 : 0x393e47);
        if (h < 0 && a === ground) color = 0x6896a9;
        if (c.rock && a === ground) color = light ? 0x586371 : 0x424e5b;
        const grain = hash(x, y, z);
        color = mix(color, grain < .5 ? 0x253448 : 0xffffff, Math.abs(grain - .5) * (z > -2 ? .11 : .24));
        for (let j = 0; j < 4; j++) {
          const offset = j < 2 ? 2 : 1;
          strip(c, c.u + (light ? -1 - j : j), a + offset, a + offset + Z, color);
        }
      }
    }
    block(c, ground, 0, cap, 0, 0);
    if (c.ice) {
      const top = surface(c);
      block(c, top + Z, ground - top - Z, 0xb8e8f0, mix(0xb8e8f0, 0x8fd4e8, seed), mix(0x8fd4e8, 0x66afcc, seed));
      for (const i of [-3, 1]) {
        const first = top + Z + Math.floor(12 * seed);
        strip(c, c.u + i, first, ground, mix(i < 0 ? 0xb8e8f0 : 0x8fd4e8, 0xffffff, .18 + .44 * seed));
      }
      block(c, top, Z, 0xfaffff, 0xe3f4fa, 0xc8dfe9);
    }
    if (c.tree) block(c, ground - c.tree * Z, c.tree * Z, 0xffffff, 0x705952, 0x473e40);
    for (const b of c.branches) {
      if (b.z <= h + c.ice) continue;
      const top = v - b.z * Z;
      const depth = Math.min(b.depth, b.z - h - c.ice) * Z;
      block(c, top, depth, 0x438456, mix(0x2e6b3e, 0x18492f, b.tint), mix(0x1e4a2e, 0x103529, b.tint));
      if (b.snow) block(c, top - 4, 4, 0xf6fcff, 0xdbeaf0, 0xbcd4dc);
    }
  }

  function rebuild() {
    pixels.fill(0);
    owner.fill(-1);
    sparks.length = 0;
    for (const c of cells) { c.shade = 0; c.branches.length = 0; }
    for (const c of cells) if (c.tree) spruce(c);
    for (const c of cells) column(c);
    // 池底和岸壁完整画完再混一次水色，不在相邻格之间反复叠透明面。
    for (const c of cells) if (c.h < 0) {
      block(c, c.v, -c.h * Z, 0xa8dde8, 0x74c3d8, 0x61adc9, true);
      if (c.seed < .12 && owner[c.v * W + c.u] === c.id) sparks.push({ x: c.u, y: c.v, phase: hash(c.x, c.y, 3) * 30 });
    }
    model.putImageData(image, 0, 0);
    const p = cache, w = staticCanvas.width, h = staticCanvas.height;
    p.setTransform(1, 0, 0, 1, 0, 0);
    const bg = p.createLinearGradient(0, 0, w * .25, h);
    bg.addColorStop(0, "#B0AEC0"); bg.addColorStop(1, "#9A98AC");
    p.fillStyle = bg;
    p.fillRect(0, 0, w, h);
    const mist = p.createRadialGradient(w * .25, h * .4, 0, w * .25, h * .4, w * .72);
    mist.addColorStop(0, "#eef6ff68"); mist.addColorStop(1, "#eef6ff00");
    p.fillStyle = mist;
    p.fillRect(0, 0, w, h);
    p.setTransform(scale, 0, 0, scale, ox, oy);
    const mid = W / 2, edge = n * 4, floor = horizon + base + n * 2;
    p.save();
    p.translate(mid, floor + 12);
    p.scale(1, .49);
    const shade = p.createRadialGradient(0, 0, 0, 0, 0, edge * 1.1);
    shade.addColorStop(0, "#34385488"); shade.addColorStop(1, "#34385400");
    p.fillStyle = shade; p.fillRect(-W, -H, 2 * W, 2 * H);
    p.restore();
    p.imageSmoothingQuality = "high";
    p.drawImage(model.canvas, 0, 0);
    p.lineWidth = .7 * dpr / scale;
    for (const side of [-1, 1]) {
      const x = mid + side * (edge + 3);
      p.strokeStyle = "#f4fcff45";
      p.beginPath(); p.moveTo(mid, floor + edge / 2 + 2); p.lineTo(x, floor);
      p.lineTo(x, floor - 238); p.lineTo(x - side * 48, floor - 262); p.stroke();
    }
    dirty = false;
  }

  function paint(dt: number) {
    if (dirty) rebuild();
    const p = screen, w = p.canvas.width, h = p.canvas.height;
    p.setTransform(1, 0, 0, 1, 0, 0);
    p.drawImage(staticCanvas, 0, 0);
    p.fillStyle = "#fff";
    for (const f of flakes) {
      const x = (w * f.x + dpr * (12 + 10 * Math.sin(time * .65 + f.y * 30))) % w;
      const y = (f.y * h + time * f.speed * dpr) % h;
      p.globalAlpha = .19 + f.size * .22;
      p.fillRect(x, y, f.size * dpr, f.size * dpr);
    }
    p.setTransform(scale, 0, 0, scale, ox, oy);
    for (const s of sparks) {
      const pulse = .5 + .5 * Math.sin(time * (1.4 + s.phase * .05) + s.phase);
      p.globalAlpha = pulse * pulse;
      p.fillRect(s.x - 2, s.y - 1, 3 + pulse * 3, 2.6);
    }
    for (let i = particles.length - 1; i >= 0; i--) {
      const m = particles[i];
      m.life -= dt;
      if (m.life <= 0) { particles.splice(i, 1); continue; }
      m.x += m.vx * dt; m.y += m.vy * dt; m.vy += 360 * dt;
      p.globalAlpha = Math.min(1, m.life * 3);
      p.fillRect(m.x, m.y, 4, 4);
    }
    p.globalAlpha = 1;
    if (hover) {
      p.beginPath();
      p.ellipse(hover.u, surface(hover), 18, 9, 0, 0, Math.PI * 2);
      p.fillStyle = "#73cdfa52"; p.fill();
      p.strokeStyle = "#437baaba"; p.lineWidth = dpr / scale; p.stroke();
    }
  }

  const touched = new Map<Cell, number>();
  function brush(center: Cell) {
    let changed = false;
    if (tool === "fir") {
      if (center.h < 0 || center.ice || cells.some(c => c.tree && Math.hypot(c.x - center.x, c.y - center.y) < 6)) return;
      center.tree = 20 + Math.round(center.seed * 10);
      center.rock = false;
      changed = true;
    } else {
      for (let y = -RADIUS; y <= RADIUS; y++) for (let x = -RADIUS; x <= RADIUS; x++) {
        const c = at(center.x + x, center.y + y), r = Math.hypot(x, y);
        if (!c || r > RADIUS) continue;
        // 同一笔内取覆盖到的最大力度，避免慢拖时叠成尖峰。
        const strength = Math.round(1 + 2 * (1 - r / RADIUS));
        const delta = strength - (touched.get(c) ?? 0);
        if (delta <= 0) continue;
        touched.set(c, strength);
        c.rock = false;
        if (tool === "pond") {
          c.tree = c.ice = 0;
          c.h = Math.max(-sea - 1, Math.min(-strength, c.h - delta));
        } else if (tool === "ice") {
          c.tree = 0; c.h = Math.max(0, c.h);
          c.ice = Math.min(26, c.ice + delta * (3 + Math.round(c.seed * 2)));
        } else {
          c.h = Math.min(15, c.h + delta);
        }
        changed = true;
      }
    }
    if (!changed) return;
    dirty = true;
    for (let i = 0; i < 6 && particles.length < 72; i++) {
      particles.push({ x: center.u, y: surface(center), vx: Math.random() * 110 - 55,
        vy: -45 - Math.random() * 75, life: .3 + Math.random() * .25 });
    }
  }

  let previous: Cell | null = null;
  function move(e: PointerEvent) {
    if (pointer !== -1 && e.pointerId !== pointer) return;
    const canvas = screen.canvas, rect = canvas.getBoundingClientRect();
    const x = Math.floor(((e.clientX - rect.left) * canvas.width / rect.width - ox) / scale);
    const y = Math.floor(((e.clientY - rect.top) * canvas.height / rect.height - oy) / scale);
    hover = x >= 0 && x < W && y >= 0 && y < H ? cells[owner[y * W + x]] ?? null : null;
    if (pointer === -1) return;
    if (hover && hover !== previous) {
      const from = previous ?? hover;
      const dx = hover.x - from.x, dy = hover.y - from.y;
      const steps = Math.max(1, Math.abs(dx), Math.abs(dy));
      for (let i = 1; i <= steps; i++) brush(at(from.x + Math.round(dx * i / steps), from.y + Math.round(dy * i / steps)));
    }
    previous = hover;
  }
  function endStroke() {
    const canvas = screen.canvas;
    if (pointer >= 0 && canvas.hasPointerCapture(pointer)) canvas.releasePointerCapture(pointer);
    pointer = -1;
    previous = hover = null;
    touched.clear();
  }

  function applyZoom(nextZoom: number) {
    const clamped = clamp(nextZoom, 0.6, 2.6);
    if (Math.abs(clamped - zoom) < 0.001) return;
    zoom = clamped;
    const w = screen.canvas.width, h = screen.canvas.height;
    if (!w || !h) return;
    scale = Math.min(w / W, h / H) * 0.92 * zoom;
    ox = (w - W * scale) / 2; oy = (h - H * scale) / 2;
    dirty = true;
    paint(0);
  }

  function toolbar(pane: HTMLElement) {
    bar = document.createElement("div");
    bar.style.cssText = "position:absolute;top:5px;left:50%;transform:translateX(-50%);z-index:2;display:flex;gap:2px;" +
      "width:min(268px,96%);padding:3px;box-sizing:border-box;border-radius:10px;background:#eef6ffdf;" +
      "opacity:0;transition:opacity .24s;pointer-events:none;user-select:none";
    const refresh = () => {
      for (const b of bar.querySelectorAll("button")) {
        const selected = b.dataset.tool === tool;
        b.style.background = selected ? "#b3d8eb" : "transparent";
        if (b.dataset.tool && !["reset", "zoomOut", "zoomIn"].includes(b.dataset.tool)) {
          b.setAttribute("aria-pressed", String(selected));
        }
      }
    };
    for (const [key, label] of [
      ["snow", "堆雪"], ["pond", "挖池"], ["ice", "冰柱"], ["fir", "云杉"],
      ["zoomOut", "−"], ["zoomIn", "+"], ["reset", "重置"],
    ] as const) {
      const b = document.createElement("button");
      b.type = "button"; b.dataset.tool = key;
      b.title = key === "zoomOut" ? "缩小（或滚轮向下）" : key === "zoomIn" ? "放大（或滚轮向上）" : label;
      b.textContent = label;
      const compact = key === "zoomOut" || key === "zoomIn";
      b.style.cssText = (compact ? "flex:0 0 22px;" : "flex:1;") +
        "min-width:0;padding:2px 0;border:none;border-radius:7px;color:#294659;font:12px/16px sans-serif;cursor:pointer";
      b.onclick = () => {
        endStroke();
        if (key === "reset") { zoom = 1; reset(); applyZoom(1); }
        else if (key === "zoomOut") applyZoom(zoom / 1.18);
        else if (key === "zoomIn") applyZoom(zoom * 1.18);
        else tool = key;
        refresh();
      };
      bar.append(b);
    }
    refresh(); pane.append(bar);
  }
  function showBar(visible: boolean) {
    bar.style.opacity = visible ? "1" : "0";
    bar.style.pointerEvents = visible ? "auto" : "none";
  }
  function layout({ width, height }: StageContext) {
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(width * ratio)), h = Math.max(1, Math.round(height * ratio));
    if (screen.canvas.width === w && screen.canvas.height === h && dpr === ratio && !dirty) return;
    dpr = ratio;
    screen.canvas.width = staticCanvas.width = w;
    screen.canvas.height = staticCanvas.height = h;
    scale = Math.min(w / W, h / H) * 0.92 * zoom;
    ox = (w - W * scale) / 2; oy = (h - H * scale) / 2;
    dirty = true;
    paint(0);
  }
  function frame(now: number) {
    raf = requestAnimationFrame(frame);
    const elapsed = now - last;
    if (elapsed < FRAME - .1) return;
    const advance = Math.floor((elapsed + .1) / FRAME) * FRAME;
    last += advance;
    const dt = Math.min(.1, advance / 1000);
    time += dt;
    paint(dt);
  }
  function resume() {
    if (!events || raf) return;
    last = performance.now();
    raf = requestAnimationFrame(frame);
  }
  function pause() {
    cancelAnimationFrame(raf); raf = 0;
    if (events) { endStroke(); showBar(false); }
  }
  return {
    mount(ctx) {
      const pane = ctx.container;
      events = new AbortController();
      const opts = { signal: events.signal };
      screen = layer(); cache = layer(); staticCanvas = cache.canvas;
      model = layer(); model.canvas.width = W; model.canvas.height = H;
      image = model.createImageData(W, H);
      pixels = image.data;
      const canvas = screen.canvas;
      canvas.className = "stage-media";
      canvas.style.cssText = "cursor:crosshair;touch-action:none";
      pane.append(canvas);
      toolbar(pane);
      pane.addEventListener("pointerenter", () => showBar(true), opts);
      pane.addEventListener("pointerleave", () => { hover = null; showBar(false); }, opts);
      bar.addEventListener("pointerenter", () => { hover = null; }, opts);
      bar.addEventListener("focusin", () => showBar(true), opts);
      bar.addEventListener("focusout", () => showBar(pane.matches(":hover")), opts);
      canvas.addEventListener("pointermove", move, opts);
      canvas.addEventListener("wheel", e => {
        e.preventDefault();
        applyZoom(e.deltaY < 0 ? zoom * 1.12 : zoom / 1.12);
      }, { signal: events.signal, passive: false });
      canvas.addEventListener("pointerdown", e => {
        if (e.button !== 0 || pointer !== -1) return;
        pointer = e.pointerId;
        canvas.setPointerCapture(pointer);
        move(e);
      }, opts);
      for (const name of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
        canvas.addEventListener(name, e => {
          if (pointer !== e.pointerId) return;
          endStroke();
          if (name === "pointerup" && e.pointerType === "mouse") move(e);
        }, opts);
      }
      window.addEventListener("blur", endStroke, opts);
      ctx.setVignette("rgba(222,235,255,.12)");
      reset(); layout(ctx); resume();
    },
    update: layout, pause, resume,
    destroy() {
      pause(); events?.abort(); events = undefined;
      screen?.canvas.remove(); bar?.remove();
    },
  };
}

export default createTerraglassScene;
