//! Terraglass 3D：真透视 WebGL（three）+ 刚体物理（cannon-es）的微缩玻璃箱庭，独立 StageScene 脚本。
//!
//! 6 自由度相机：左键拖拽=环绕旋转（俯仰/偏航）、右键拖拽=平移、滚轮=推拉缩放、W/S=升降、A/D=横移、Q/E=滚转。
//! 物理：玻璃箱底/四壁是静态刚体，箱里的方块/小球是动态刚体，会掉落、弹跳、滚动、堆叠，撞箱壁会被弹回。
//! 交互：点击箱内任意位置投放一个体素方块/小球（按工具条选择），按「清空」收回；地形本身静态。
//!
//! 场景内容（照参考图的冬季雪原配色）：微体素雪地小岛 + 冰蓝水池 + 冰柱群 + 覆雪云杉 + 三层地层剖面 + 玻璃箱。
import type { StageContext, StageScene } from "./stage";
import * as THREE from "three";
import * as CANNON from "cannon-es";

type SpawnKind = "cube" | "sphere" | "ice" | "lava";

interface DynamicBody {
  mesh: THREE.Object3D;
  body: CANNON.Body;
}

const TERRAIN_N = 14;
const MAX_DYNAMICS = 48;
const GRAVITY = -18;

const PALETTE = {
  snow: [0xf2f6f8, 0xe4ecf0, 0xd8e2e8] as const,
  stone: [0x8a8f96, 0x6b7076, 0x4a4e54] as const,
  ice: [0xb8e8f0, 0x8fd4e8, 0xc4eaf2] as const,
  fir: [0x2e6b3e, 0x1e4a2e, 0x3e8450] as const,
  trunk: 0x4a3222,
  water: 0xa8dde8,
  glass: 0xdff4ff,
};

function hash(x: number, y: number, salt = 0): number {
  let a = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(salt, 1274126177);
  a = Math.imul(a ^ (a >>> 13), 1274126177);
  return ((a ^ (a >>> 16)) >>> 0) / 4294967296;
}

export function createTerraglass3DScene(): StageScene {
  let renderer: THREE.WebGLRenderer | null = null;
  let scene: THREE.Scene | null = null;
  let camera: THREE.PerspectiveCamera | null = null;
  let world: CANNON.World | null = null;
  let physicsTimer = 0;
  let frameId = 0;
  let running = false;
  let paused = false;
  let events: AbortController | undefined;
  let bar: HTMLDivElement | null = null;
  let dyn: DynamicBody[] = [];
  let terrain: THREE.Group | null = null;
  let boxSize = { x: 10, y: 7, z: 10 };
  let spawnKind: SpawnKind = "cube";

  // 6 自由度相机状态
  const cam = {
    target: new THREE.Vector3(0, 2.4, 0),
    distance: 15,
    yaw: Math.PI / 4,
    pitch: 0.6,
    roll: 0,
    minDistance: 4,
    maxDistance: 40,
    minPitch: -1.3,
    maxPitch: 1.4,
  };
  const keys = new Set<string>();
  const drag = { mode: null as "orbit" | "pan" | null, x: 0, y: 0, moved: false };
  const tmpV = new THREE.Vector3();

  function applyCamera(): void {
    if (!camera) return;
    const cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
    const cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw);
    camera.position.set(
      cam.target.x + cam.distance * cp * sy,
      cam.target.y + cam.distance * sp,
      cam.target.z + cam.distance * cp * cy,
    );
    camera.up.set(0, 1, 0);
    camera.lookAt(cam.target);
    camera.rotateZ(cam.roll);
  }

  function stepCamera(dt: number): void {
    if (!keys.size) return;
    const pan = 8 * dt * (cam.distance / 15);
    const forward = tmpV.set(Math.sin(cam.yaw), 0, Math.cos(cam.yaw)).multiplyScalar(-1);
    const right = new THREE.Vector3(forward.z, 0, -forward.x);
    if (keys.has("KeyW")) cam.target.addScaledVector(forward, pan);
    if (keys.has("KeyS")) cam.target.addScaledVector(forward, -pan);
    if (keys.has("KeyA")) cam.target.addScaledVector(right, -pan);
    if (keys.has("KeyD")) cam.target.addScaledVector(right, pan);
    if (keys.has("KeyR")) cam.target.y += pan;
    if (keys.has("KeyF")) cam.target.y -= pan;
    if (keys.has("KeyQ")) cam.roll += 1.6 * dt;
    if (keys.has("KeyE")) cam.roll -= 1.6 * dt;
    applyCamera();
  }

  function buildTerrain(group: THREE.Group): void {
    const n = TERRAIN_N;
    const boxGeo = new THREE.BoxGeometry(1, 1, 1);
    const mats = {
      snow: new THREE.MeshStandardMaterial({ color: PALETTE.snow[0], roughness: 0.92, metalness: 0 }),
      snowShadow: new THREE.MeshStandardMaterial({ color: PALETTE.snow[1], roughness: 0.95 }),
      stone: new THREE.MeshStandardMaterial({ color: PALETTE.stone[0], roughness: 0.9 }),
      stoneDark: new THREE.MeshStandardMaterial({ color: PALETTE.stone[1], roughness: 0.9 }),
      stoneDeep: new THREE.MeshStandardMaterial({ color: PALETTE.stone[2], roughness: 0.9 }),
      water: new THREE.MeshStandardMaterial({
        color: PALETTE.water, roughness: 0.15, metalness: 0.05, transparent: true, opacity: 0.68,
      }),
      ice: new THREE.MeshStandardMaterial({
        color: PALETTE.ice[1], roughness: 0.18, metalness: 0.0, transparent: true, opacity: 0.82,
      }),
      fir: new THREE.MeshStandardMaterial({ color: PALETTE.fir[0], roughness: 0.95 }),
      firDark: new THREE.MeshStandardMaterial({ color: PALETTE.fir[1], roughness: 0.95 }),
      trunk: new THREE.MeshStandardMaterial({ color: PALETTE.trunk, roughness: 0.95 }),
      cap: new THREE.MeshStandardMaterial({ color: PALETTE.snow[0], roughness: 0.9 }),
    };

    // 高度图：雪丘 + 前左下挖水池（按世界坐标 x,z 计算，地形中心在原点）
    const hmap: number[][] = [];
    for (let z = 0; z < n; z++) {
      const row: number[] = [];
      for (let x = 0; x < n; x++) {
        const a = (x + 0.5) / n - 0.5, b = (z + 0.5) / n - 0.5;
        const hill = 2.6 * Math.exp(-((a - 0.18) ** 2 + (b + 0.22) ** 2) / 0.055) +
          1.6 * Math.exp(-((a - 0.3) ** 2 + (b - 0.1) ** 2) / 0.035);
        const pond = Math.hypot((a + 0.22) / 0.26, (b - 0.22) / 0.2);
        let h = 1 + Math.round(hill + hash(x, z) * 0.6);
        if (pond < 1) h = -Math.ceil((1 - pond) * 2);
        row.push(h);
      }
      hmap.push(row);
    }

    // 地层剖面：底层深灰 → 中层灰石 → 表层雪
    for (let z = 0; z < n; z++) {
      for (let x = 0; x < n; x++) {
        const h = hmap[z][x];
        const wx = (x - n / 2 + 0.5), wz = (z - n / 2 + 0.5);
        // 地层 3 层
        for (let layer = -4; layer <= -1; layer++) {
          const mat = layer <= -3 ? mats.stoneDeep : layer === -2 ? mats.stoneDark : mats.stone;
          const m = new THREE.Mesh(boxGeo, mat);
          m.position.set(wx, layer + 0.5, wz);
          group.add(m);
        }
        // 雪层
        for (let y = 0; y <= Math.max(h, 0); y++) {
          const m = new THREE.Mesh(boxGeo, y === Math.max(h, 0) ? mats.snow : mats.snowShadow);
          m.position.set(wx, y + 0.5, wz);
          group.add(m);
        }
        // 水池
        if (h < 0) {
          const water = new THREE.Mesh(boxGeo, mats.water);
          water.scale.set(1, -h + 0.3, 1);
          water.position.set(wx, -h / 2 + 0.15, wz);
          group.add(water);
        }
      }
    }

    // 冰柱群（左后侧，参差竖条）
    for (let i = 0; i < 9; i++) {
      const x = Math.floor(1 + hash(i, 11) * 3);
      const z = Math.floor(1 + hash(i, 12) * 5);
      const h = 3 + Math.floor(hash(i, 13) * 6);
      const wx = x - n / 2 + 0.5, wz = z - n / 2 + 0.5;
      for (let y = 0; y < h; y++) {
        const m = new THREE.Mesh(boxGeo, mats.ice);
        m.position.set(wx, y + 0.5 + Math.max(hmap[z]?.[x] ?? 0, 0), wz);
        group.add(m);
      }
      const cap = new THREE.Mesh(boxGeo, mats.cap);
      cap.position.set(wx, h + 0.5 + Math.max(hmap[z]?.[x] ?? 0, 0), wz);
      group.add(cap);
    }

    // 覆雪云杉（右侧/后方，高低错落）
    const firs = [
      [9, 2, 5], [11, 4, 7], [12, 7, 4], [8, 6, 6], [10, 9, 5], [7, 10, 4], [3, 3, 3], [12, 11, 3], [6, 12, 4],
    ];
    for (const [x, z, h] of firs) {
      const wx = x - n / 2 + 0.5, wz = z - n / 2 + 0.5;
      const base = Math.max(hmap[z]?.[x] ?? 0, 0) + 1;
      const trunk = new THREE.Mesh(boxGeo, mats.trunk);
      trunk.scale.set(0.5, 1.2, 0.5);
      trunk.position.set(wx, base + 0.6, wz);
      group.add(trunk);
      // 锥形层叠：自下而上每层半径递减
      for (let layer = 0; layer < h; layer++) {
        const t = layer / h;
        const r = 1.5 * (1 - t) + 0.35;
        const mat = layer % 2 === 0 ? mats.fir : mats.firDark;
        const m = new THREE.Mesh(boxGeo, mat);
        m.scale.set(r * 2, 0.55, r * 2);
        m.position.set(wx, base + 1.2 + layer * 0.5, wz);
        group.add(m);
      }
      const cap = new THREE.Mesh(boxGeo, mats.cap);
      cap.scale.set(0.7, 0.3, 0.7);
      cap.position.set(wx, base + 1.2 + h * 0.5 + 0.1, wz);
      group.add(cap);
    }
  }

  function buildGlassBox(group: THREE.Group): void {
    const { x, y, z } = boxSize;
    const glassMat = new THREE.MeshPhysicalMaterial({
      color: PALETTE.glass, roughness: 0.04, metalness: 0, transparent: true, opacity: 0.14,
      transmission: 0.6, thickness: 0.3, side: THREE.DoubleSide, depthWrite: false,
    });
    const wall = (w: number, h: number, d: number, px: number, py: number, pz: number) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), glassMat);
      m.position.set(px, py, pz);
      group.add(m);
    };
    const half = { x: x / 2, y: y / 2, z: z / 2 };
    wall(x, y, 0.08, 0, half.y, -half.z);
    wall(x, y, 0.08, 0, half.y, half.z);
    wall(0.08, y, z, -half.x, half.y, 0);
    wall(0.08, y, z, half.x, half.y, 0);
    wall(x, 0.08, z, 0, y, 0);
    // 底部木托
    const wood = new THREE.MeshStandardMaterial({ color: 0x4a3728, roughness: 0.85 });
    const base = new THREE.Mesh(new THREE.BoxGeometry(x + 0.8, 0.6, z + 0.8), wood);
    base.position.set(0, -0.3, 0);
    group.add(base);
    // 玻璃棱线
    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(x, y, z)),
      new THREE.LineBasicMaterial({ color: 0xbfe6ff, transparent: true, opacity: 0.45 }),
    );
    edges.position.y = half.y;
    group.add(edges);
  }

  function buildPhysics(): CANNON.World {
    const w = new CANNON.World({ gravity: new CANNON.Vec3(0, GRAVITY, 0) });
    w.broadphase = new CANNON.SAPBroadphase(w);
    w.allowSleep = true;
    const { x, y, z } = boxSize;
    const mat = new CANNON.Material("glass");
    w.addContactMaterial(new CANNON.ContactMaterial(mat, mat, { friction: 0.35, restitution: 0.45 }));
    w.defaultContactMaterial.friction = 0.35;
    w.defaultContactMaterial.restitution = 0.45;
    const half = { x: x / 2, y: y / 2, z: z / 2 };
    const addStatic = (shape: CANNON.Shape, p: [number, number, number]) => {
      const b = new CANNON.Body({ mass: 0, material: mat, shape });
      b.position.set(...p);
      w.addBody(b);
    };
    addStatic(new CANNON.Box(new CANNON.Vec3(x / 2, 0.25, z / 2)), [0, -0.25, 0]);
    addStatic(new CANNON.Box(new CANNON.Vec3(x / 2, y / 2, 0.05)), [0, half.y, -half.z]);
    addStatic(new CANNON.Box(new CANNON.Vec3(x / 2, y / 2, 0.05)), [0, half.y, half.z]);
    addStatic(new CANNON.Box(new CANNON.Vec3(0.05, y / 2, z / 2)), [-half.x, half.y, 0]);
    addStatic(new CANNON.Box(new CANNON.Vec3(0.05, y / 2, z / 2)), [half.x, half.y, 0]);
    return w;
  }

  function spawn(kind: SpawnKind, at: THREE.Vector3): void {
    if (!scene || !world || dyn.length >= MAX_DYNAMICS) return;
    const snow = new THREE.MeshStandardMaterial({ color: PALETTE.snow[0], roughness: 0.9 });
    const ice = new THREE.MeshStandardMaterial({
      color: PALETTE.ice[1], roughness: 0.2, transparent: true, opacity: 0.85,
    });
    const lava = new THREE.MeshStandardMaterial({ color: 0xff5a1f, emissive: 0xff3a00, emissiveIntensity: 0.9, roughness: 0.6 });
    const fir = new THREE.MeshStandardMaterial({ color: PALETTE.fir[0], roughness: 0.95 });
    let mesh: THREE.Object3D, body: CANNON.Body;
    if (kind === "sphere") {
      mesh = new THREE.Mesh(new THREE.SphereGeometry(0.42, 18, 14), fir);
      body = new CANNON.Body({ mass: 1.2, shape: new CANNON.Sphere(0.42) });
    } else if (kind === "ice") {
      mesh = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.8, 0.8), ice);
      body = new CANNON.Body({ mass: 0.8, shape: new CANNON.Box(new CANNON.Vec3(0.4, 0.4, 0.4)) });
    } else if (kind === "lava") {
      mesh = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.7, 0.7), lava);
      body = new CANNON.Body({ mass: 1.6, shape: new CANNON.Box(new CANNON.Vec3(0.35, 0.35, 0.35)) });
    } else {
      mesh = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.75, 0.75), snow);
      body = new CANNON.Body({ mass: 1, shape: new CANNON.Box(new CANNON.Vec3(0.375, 0.375, 0.375)) });
    }
    const safe = at.clone();
    const hx = boxSize.x / 2 - 0.6, hz = boxSize.z / 2 - 0.6;
    safe.x = Math.max(-hx, Math.min(hx, safe.x));
    safe.z = Math.max(-hz, Math.min(hz, safe.z));
    safe.y = Math.max(safe.y, boxSize.y - 1.2);
    mesh.position.copy(safe);
    body.position.set(safe.x, safe.y, safe.z);
    body.angularVelocity.set((Math.random() - 0.5) * 6, (Math.random() - 0.5) * 6, (Math.random() - 0.5) * 6);
    body.linearDamping = 0.05;
    body.angularDamping = 0.12;
    world.addBody(body);
    scene.add(mesh);
    dyn.push({ mesh, body });
  }

  function clearDynamics(): void {
    for (const d of dyn) {
      world?.removeBody(d.body);
      scene?.remove(d.mesh);
      (d.mesh as THREE.Mesh).geometry?.dispose();
    }
    dyn = [];
  }

  function syncDynamics(): void {
    for (const d of dyn) {
      d.mesh.position.set(d.body.position.x, d.body.position.y, d.body.position.z);
      d.mesh.quaternion.set(d.body.quaternion.x, d.body.quaternion.y, d.body.quaternion.z, d.body.quaternion.w);
    }
  }

  function buildToolbar(pane: HTMLElement): void {
    bar = document.createElement("div");
    bar.style.cssText = "position:absolute;top:5px;left:50%;transform:translateX(-50%);z-index:2;display:flex;gap:2px;" +
      "width:min(300px,96%);padding:3px;box-sizing:border-box;border-radius:10px;background:#eef6ffdf;" +
      "opacity:0;transition:opacity .24s;pointer-events:none;user-select:none";
    const refresh = () => {
      for (const b of bar!.querySelectorAll<HTMLButtonElement>("button[data-tool]")) {
        const on = b.dataset.tool === spawnKind;
        b.style.background = on ? "#b3d8eb" : "transparent";
        if (b.dataset.tool !== "clear") b.setAttribute("aria-pressed", String(on));
      }
    };
    for (const [key, label] of [
      ["cube", "雪块"], ["sphere", "松果"], ["ice", "冰块"], ["lava", "熔岩"], ["clear", "清空"],
    ] as const) {
      const b = document.createElement("button");
      b.type = "button"; b.dataset.tool = key; b.title = label; b.textContent = label;
      b.style.cssText = "flex:1;min-width:0;padding:2px 0;border:none;border-radius:7px;color:#294659;font:12px/16px sans-serif;cursor:pointer";
      b.onclick = () => {
        if (key === "clear") clearDynamics(); else spawnKind = key;
        refresh();
      };
      bar.append(b);
    }
    refresh(); pane.append(bar);
  }

  function showBar(v: boolean): void {
    if (!bar) return;
    bar.style.opacity = v ? "1" : "0";
    bar.style.pointerEvents = v ? "auto" : "none";
  }

  function pointerToGround(cx: number, cy: number): THREE.Vector3 {
    // 把屏幕坐标投到箱内底面(y=boxSize.y-0.8 的水平面)上，作为投放点
    const r = renderer!.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1);
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, camera!);
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -(boxSize.y - 0.8));
    const hit = new THREE.Vector3();
    ray.ray.intersectPlane(plane, hit);
    return hit ?? new THREE.Vector3(0, boxSize.y - 1, 0);
  }

  function frame(now: number): void {
    if (!running) return;
    frameId = requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - lastFrame) / 1000 || 0.016);
    lastFrame = now;
    stepCamera(dt);
    physicsTimer += dt;
    const STEP = 1 / 60;
    let n = 0;
    while (physicsTimer >= STEP && n < 4) {
      world?.step(STEP);
      physicsTimer -= STEP; n++;
    }
    syncDynamics();
    renderer?.render(scene!, camera!);
  }
  let lastFrame = 0;

  function layout(w: number, h: number): void {
    if (!renderer || !camera || !w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }

  function resume(): void {
    if (paused || running || !renderer) return;
    running = true;
    lastFrame = performance.now();
    frameId = requestAnimationFrame(frame);
  }

  return {
    mount(ctx: StageContext) {
      const pane = ctx.container;
      events = new AbortController();
      const opts = { signal: events.signal };
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "low-power" });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.domElement.className = "stage-media";
      renderer.domElement.style.cssText = "cursor:grab;touch-action:none";
      pane.append(renderer.domElement);

      scene = new THREE.Scene();
      scene.background = new THREE.Color(0xb0aec0);
      scene.fog = new THREE.Fog(0xb0aec0, 22, 48);
      camera = new THREE.PerspectiveCamera(38, 1, 0.1, 120);
      applyCamera();

      // 柔和顶光 + 冷色补光，照参考图的漫射感
      const hemi = new THREE.HemisphereLight(0xf4f8ff, 0x9aa4b4, 1.1);
      scene.add(hemi);
      const sun = new THREE.DirectionalLight(0xffffff, 1.35);
      sun.position.set(6, 12, 4);
      sun.castShadow = true;
      sun.shadow.mapSize.set(1024, 1024);
      sun.shadow.camera.left = sun.shadow.camera.bottom = -12;
      sun.shadow.camera.right = sun.shadow.camera.top = 12;
      sun.shadow.camera.far = 40;
      scene.add(sun);
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = THREE.PCFSoftShadowMap;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.05;

      terrain = new THREE.Group();
      terrain.traverse(o => { if ((o as THREE.Mesh).isMesh) o.castShadow = o.receiveShadow = true; });
      buildTerrain(terrain);
      terrain.traverse(o => { if ((o as THREE.Mesh).isMesh) { o.castShadow = true; o.receiveShadow = true; } });
      scene.add(terrain);
      const glass = new THREE.Group();
      buildGlassBox(glass);
      scene.add(glass);

      world = buildPhysics();
      buildToolbar(pane);
      ctx.setVignette("rgba(150,160,190,.18)");

      // 预放几个动态体做演示
      spawn("cube", new THREE.Vector3(0, boxSize.y - 1.2, 0));
      spawn("sphere", new THREE.Vector3(1.4, boxSize.y - 1.0, 0.8));
      spawn("ice", new THREE.Vector3(-1.6, boxSize.y - 0.8, -1.2));
      spawn("lava", new THREE.Vector3(0.8, boxSize.y - 1.5, -1.6));

      const el = renderer.domElement;
      el.addEventListener("pointerdown", e => {
        el.setPointerCapture(e.pointerId);
        drag.mode = e.button === 2 || e.shiftKey ? "pan" : "orbit";
        drag.x = e.clientX; drag.y = e.clientY; drag.moved = false;
      }, opts);
      el.addEventListener("pointermove", e => {
        if (!drag.mode) return;
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
        drag.x = e.clientX; drag.y = e.clientY;
        if (drag.mode === "orbit") {
          cam.yaw -= dx * 0.008;
          cam.pitch = Math.max(cam.minPitch, Math.min(cam.maxPitch, cam.pitch + dy * 0.006));
        } else {
          const k = cam.distance * 0.0016;
          const fx = Math.sin(cam.yaw), fz = Math.cos(cam.yaw);
          cam.target.x += (dx * fz - dy * fx) * k;
          cam.target.z += (-dx * fx - dy * fz) * k;
          cam.target.y += dy * k * 0.6;
        }
        applyCamera();
      }, opts);
      const endDrag = (e: PointerEvent) => {
        if (!drag.mode) return;
        const wasClick = !drag.moved && e.button === 0 && drag.mode === "orbit";
        drag.mode = null;
        if (wasClick) spawn(spawnKind, pointerToGround(e.clientX, e.clientY));
      };
      el.addEventListener("pointerup", endDrag, opts);
      el.addEventListener("pointercancel", () => { drag.mode = null; }, opts);
      el.addEventListener("contextmenu", e => e.preventDefault(), opts);
      el.addEventListener("wheel", e => {
        e.preventDefault();
        cam.distance = Math.max(cam.minDistance, Math.min(cam.maxDistance, cam.distance * (e.deltaY > 0 ? 1.1 : 0.9)));
        applyCamera();
      }, { signal: events.signal, passive: false });
      pane.addEventListener("pointerenter", () => showBar(true), opts);
      pane.addEventListener("pointerleave", () => showBar(false), opts);
      el.addEventListener("pointerenter", () => {
        keys.clear();
        window.addEventListener("keydown", onKey, opts);
        window.addEventListener("keyup", onKeyUp, opts);
      }, opts);
      el.addEventListener("pointerleave", () => {
        keys.clear();
        window.removeEventListener("keydown", onKey);
        window.removeEventListener("keyup", onKeyUp);
      }, opts);

      paused = false;
      layout(ctx.width, ctx.height);
      resume();
    },
    update(ctx: StageContext) {
      layout(ctx.width, ctx.height);
    },
    pause() {
      paused = true;
      running = false;
      cancelAnimationFrame(frameId);
      showBar(false);
    },
    resume,
    destroy() {
      this.pause?.();
      events?.abort(); events = undefined;
      clearDynamics();
      renderer?.dispose();
      renderer?.domElement.remove();
      bar?.remove();
      renderer = null; scene = null; camera = null; world = null; bar = null; terrain = null;
    },
  };

  function onKey(e: KeyboardEvent): void {
    if (["KeyW", "KeyA", "KeyS", "KeyD", "KeyQ", "KeyE", "KeyR", "KeyF"].includes(e.code)) {
      e.preventDefault();
      keys.add(e.code);
    }
  }
  function onKeyUp(e: KeyboardEvent): void {
    keys.delete(e.code);
  }
}

export default createTerraglass3DScene;
