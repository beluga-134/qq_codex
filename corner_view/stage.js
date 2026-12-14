// 左栏下半部分「展示窗口」的外置场景脚本（config.json 的 cornerView.script 默认指向这里）。
//
// ─── 规则 ───────────────────────────────────────────────────────────────────
// 1. 必须是浏览器原生 ES Module：不能有 TS 语法、不能 import 裸包名（如 "three"）。
// 2. 导出一个 StageScene：`export default createScene` 或 `export function createScene()`。
//       StageScene = { mount(ctx), update?(ctx), pause?(), resume?(), destroy() }
//       ctx = { container, width, height, background, opacity, options, setVignette(color) }
// 3. 内置库已挂在全局 window.__qqStageLib，不用打包直接用：
//       .THREE / .CANNON            —— three 和 cannon-es 整包
//       .scenes.terraglass3D()      —— 内置 3D 微缩玻璃箱庭（6 自由度 + 物理）
//       .scenes.terraglass2D()      —— 内置 2D 雪原微体素
//       .scenes.aquarium()          —— 内置鱼缸
//       .scenes.video(src, opts)    —— 视频场景
//       .scenes.iframe(src)         —— 外嵌网页场景
//    一行套用内置场景：  export default () => window.__qqStageLib.scenes.terraglass3D();
// 4. 改完保存 1.5s 内自动热重载（cornerView.autoReload = true）；语法错保留上一个能用的画面。
// ─────────────────────────────────────────────────────────────────────────────
//
// 本示例：独立用 three 写的「玻璃罐里的发光小鱼群」——演示外置脚本不依赖内置场景也能写 3D。

const { THREE } = window.__qqStageLib;

export default function createScene() {
  let renderer, scene, camera, raf = 0, running = false, last = 0;
  const fish = [];
  let mouse = { x: 0, y: 0, in: false };
  let W = 1, H = 1;

  function build(ctx) {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.domElement.className = "stage-media";
    ctx.container.appendChild(renderer.domElement);

    scene = new THREE.Scene();
    camera = new THREE.PerspectiveCamera(40, 1, 0.1, 50);
    camera.position.set(0, 2.5, 9);
    camera.lookAt(0, 0, 0);

    scene.add(new THREE.HemisphereLight(0xcfe8ff, 0x1a2440, 1.2));
    const sun = new THREE.DirectionalLight(0xffffff, 1.1);
    sun.position.set(3, 6, 4);
    scene.add(sun);

    // 水体：一块半透明蓝盒子
    const water = new THREE.Mesh(
      new THREE.BoxGeometry(8, 5, 5),
      new THREE.MeshPhysicalMaterial({
        color: 0x4cc9f0, transparent: true, opacity: 0.18, roughness: 0.1,
        transmission: 0.5, side: THREE.BackSide, depthWrite: false,
      }),
    );
    water.position.y = 0;
    scene.add(water);
    // 玻璃棱线
    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(8, 5, 5)),
      new THREE.LineBasicMaterial({ color: 0xbfe6ff, transparent: true, opacity: 0.5 }),
    );
    scene.add(edges);

    // 鱼群：小椭球 + 尾巴，发光材质
    const palette = [0xff7849, 0x5ce1e6, 0xffd166, 0xff8ada, 0x90dbf4];
    for (let i = 0; i < 14; i++) {
      const color = palette[i % palette.length];
      const g = new THREE.Group();
      const body = new THREE.Mesh(
        new THREE.SphereGeometry(0.22, 12, 10),
        new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.35, roughness: 0.6 }),
      );
      body.scale.set(1.6, 0.8, 0.7);
      g.add(body);
      const tail = new THREE.Mesh(
        new THREE.ConeGeometry(0.18, 0.4, 8),
        new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.2, roughness: 0.7 }),
      );
      tail.rotation.z = Math.PI / 2;
      tail.position.x = -0.45;
      g.add(tail);
      g.position.set((Math.random() - 0.5) * 6, (Math.random() - 0.5) * 3.5, (Math.random() - 0.5) * 3);
      scene.add(g);
      fish.push({ g, tail, vx: (Math.random() < 0.5 ? -1 : 1) * (0.6 + Math.random()), vy: 0, vz: 0, t: Math.random() * 10 });
    }

    ctx.container.addEventListener("pointermove", onMove);
    ctx.container.addEventListener("pointerleave", () => { mouse.in = false; });
  }

  function onMove(e) {
    const r = renderer.domElement.getBoundingClientRect();
    mouse.x = ((e.clientX - r.left) / r.width) * 2 - 1;
    mouse.y = -((e.clientY - r.top) / r.height) * 2 + 1;
    mouse.in = true;
  }

  function step(dt, time) {
    for (const f of fish) {
      f.t += dt;
      // 鼠标吸引：把鼠标位置投到 z=0 平面
      if (mouse.in) {
        const target = new THREE.Vector3(mouse.x * 4.5, mouse.y * 3, 0).sub(f.g.position);
        const d = target.length();
        if (d < 3.5) {
          target.normalize().multiplyScalar(1.8 * dt);
          f.g.position.add(target);
        }
      }
      // 游动：横向巡游 + 上下起伏 + 边界反弹
      f.g.position.x += f.vx * dt;
      f.g.position.y += Math.sin(f.t * 2.2) * 0.4 * dt;
      f.g.position.z += Math.cos(f.t * 1.3) * 0.3 * dt;
      if (f.g.position.x > 3.6) { f.vx = -Math.abs(f.vx); }
      if (f.g.position.x < -3.6) { f.vx = Math.abs(f.vx); }
      f.g.position.y = Math.max(-2.1, Math.min(2.1, f.g.position.y));
      f.g.position.z = Math.max(-2.1, Math.min(2.1, f.g.position.z));
      f.g.rotation.y = f.vx > 0 ? 0 : Math.PI;
      f.tail.rotation.y = Math.sin(f.t * 12) * 0.5;
    }
  }

  function frame(now) {
    if (!running) return;
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - last) / 1000 || 0.016);
    last = now;
    step(dt, now / 1000);
    renderer.render(scene, camera);
  }

  return {
    mount(ctx) {
      build(ctx);
      W = ctx.width; H = ctx.height;
      ctx.container.style.cursor = "crosshair";
      ctx.setVignette("rgba(0, 10, 30, .35)");
      running = true; last = performance.now();
      raf = requestAnimationFrame(frame);
    },
    update(ctx) {
      W = ctx.width; H = ctx.height;
      if (!W || !H || !renderer) return;
      renderer.setSize(W, H, false);
      camera.aspect = W / H;
      camera.updateProjectionMatrix();
    },
    pause() { running = false; cancelAnimationFrame(raf); },
    resume() {
      if (running) return;
      running = true; last = performance.now();
      raf = requestAnimationFrame(frame);
    },
    destroy() {
      running = false;
      cancelAnimationFrame(raf);
      renderer?.dispose();
      renderer?.domElement.remove();
      renderer = null; scene = null; camera = null;
      fish.length = 0;
    },
  };
}
