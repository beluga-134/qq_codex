//! 左栏下半部分的通用交互式展示窗口：
//! 可挂载任意带鼠标交互的动画脚本（StageScene）、动态视频（video）或外置交互页面（iframe）。
//! 配置不再依赖 config.json，全部由脚本自行管理或通过 window.__qqStage 传入。
import "./stage.css";
import { createAquariumScene } from "./aquarium";
import { createTerraglassScene } from "./terraglass";
import { createTerraglass3DScene } from "./terraglass3d";
import { backend, type CornerViewConfig } from "./backend";
import { clamp01, normalizeHex, rgba } from "./color";
import { showToast } from "./ui";
import * as THREE from "three";
import * as CANNON from "cannon-es";

/** 给外置脚本用的全局句柄 `window.__qqStageLib`：内置库和内置场景都挂在这里，
 * 外置 .js 不用打包也能直接用 three/cannon，或一行套用内置场景 */
declare global {
  interface Window {
    __qqStage?: ReturnType<typeof makeStageGlobal>;
    __qqStageLib?: StageLib;
  }
}

export interface StageLib {
  THREE: typeof THREE;
  CANNON: typeof CANNON;
  scenes: {
    aquarium: typeof createAquariumScene;
    terraglass2D: typeof createTerraglassScene;
    terraglass3D: typeof createTerraglass3DScene;
    video: typeof createVideoScene;
    iframe: typeof createIframeScene;
  };
}

const DIVIDER_PX = 7;
const MIN_WIDTH = 84;
const MIN_HEIGHT = 96;

/** 展示窗口传给场景的上下文 */
export interface StageContext {
  /** 展示窗口容器，场景可自由挂载 canvas / video / iframe / DOM 并监听鼠标事件 */
  container: HTMLElement;
  /** 当前容器宽度（CSS px） */
  width: number;
  /** 当前容器高度（CSS px） */
  height: number;
  /** 底色 #rrggbb */
  background: string;
  /** 透明度 0~1 */
  opacity: number;
  /** 透传给具体场景的配置项（如鱼缸的 fishCount/snail/crab） */
  options: Record<string, unknown>;
  /** 设置展示窗口四周暗角颜色 */
  setVignette(color: string): void;
}

/** 任意内置或外置交互动画脚本只要实现此接口即可挂载到展示窗口 */
export interface StageScene {
  mount(ctx: StageContext): void;
  update?(ctx: StageContext): void;
  pause?(): void;
  resume?(): void;
  destroy(): void;
}

export interface StageOptions {
  enabled: boolean;
  background: string;
  opacity: number;
  share: number;
  /** 透传给当前场景的自定义参数 */
  sceneOptions?: Record<string, unknown>;
}

export interface StageVideoOptions {
  objectFit?: "cover" | "contain" | "fill";
  playbackRate?: number;
  muted?: boolean;
  loop?: boolean;
}

let body: HTMLElement | null = null;
let pane: HTMLElement | null = null;
let resizeObserver: ResizeObserver | null = null;
let tabWanted = true;
let visible = false;
let mounted = false;
let activeScene: StageScene = createAquariumScene();
let opts: StageOptions = {
  enabled: true,
  background: "#0d1020",
  opacity: 0.92,
  share: 0.5,
  sceneOptions: {},
};
/** 外置脚本加载状态：正在挂的脚本路径/修改时间，用来去重和避免旧请求覆盖新请求 */
let scriptKey = "";
let scriptToken = 0;
let cornerView: CornerViewConfig = { script: "corner_view/stage.js", autoReload: true };

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function buildContext(): StageContext {
  return {
    container: pane!,
    width: pane?.clientWidth ?? 0,
    height: pane?.clientHeight ?? 0,
    background: opts.background,
    opacity: opts.opacity,
    options: opts.sceneOptions ?? {},
    setVignette(color: string) {
      pane?.style.setProperty("--stage-vignette", color);
    },
  };
}

/** 内置：动态视频场景 */
export function createVideoScene(src: string, videoOpts: StageVideoOptions = {}): StageScene {
  let video: HTMLVideoElement | null = null;
  return {
    mount(ctx) {
      video = document.createElement("video");
      video.className = "stage-media";
      video.src = src;
      video.autoplay = true;
      video.loop = videoOpts.loop ?? true;
      video.muted = videoOpts.muted ?? true;
      video.playsInline = true;
      video.style.objectFit = videoOpts.objectFit ?? "cover";
      if (videoOpts.playbackRate) video.playbackRate = videoOpts.playbackRate;
      ctx.container.appendChild(video);
      void video.play().catch(() => {});
    },
    pause() {
      video?.pause();
    },
    resume() {
      if (video) void video.play().catch(() => {});
    },
    destroy() {
      if (!video) return;
      video.pause();
      video.removeAttribute("src");
      video.load();
      video.remove();
      video = null;
    },
  };
}

/** 内置：外置交互网页/Canvas/WebGL iframe 场景 */
export function createIframeScene(src: string): StageScene {
  let iframe: HTMLIFrameElement | null = null;
  return {
    mount(ctx) {
      iframe = document.createElement("iframe");
      iframe.className = "stage-media";
      iframe.src = src;
      iframe.setAttribute("sandbox", "allow-scripts allow-same-origin");
      iframe.setAttribute("allow", "autoplay");
      ctx.container.appendChild(iframe);
    },
    destroy() {
      iframe?.remove();
      iframe = null;
    },
  };
}

/** 初始化展示窗口（main.ts 的 DOM 装好后调一次） */
export function initStage(bodyEl: HTMLElement, paneEl: HTMLElement): void {
  body = bodyEl;
  pane = paneEl;
  resizeObserver?.disconnect();
  // 盯容器而不是面板：面板收起后尺寸为 0，窗口再拉大时只有容器会变，这样才能重新放出来
  resizeObserver = new ResizeObserver(() => relayoutStage());
  resizeObserver.observe(body);
  exposeStageGlobal();
  relayoutStage();
}

/** 更新展示窗口配置（开关、底色、透明度、占高比例、场景参数） */
export function configureStage(next: StageOptions): void {
  const share = clamp(Number(next.share) || 0.5, 0.1, 0.9);
  opts = {
    enabled: next.enabled,
    background: normalizeHex(next.background, "#0d1020"),
    opacity: clamp01(Number(next.opacity)),
    share,
    sceneOptions: next.sceneOptions ?? opts.sceneOptions ?? {},
  };
  body?.style.setProperty("--stage-share", String(share));
  relayoutStage();
}

/** 左栏换 tab：只有「好友」页显示展示窗口，其他页收起并暂停场景 */
export function setStageWanted(wanted: boolean): void {
  if (tabWanted === wanted) return;
  tabWanted = wanted;
  relayoutStage();
}

/** 替换为任意自定义交互场景（实现 StageScene 即可） */
export function setStageScene(scene: StageScene): void {
  if (mounted) {
    activeScene.destroy();
    mounted = false;
  }
  if (pane) {
    pane.replaceChildren();
    pane.style.cursor = "";
    pane.style.removeProperty("--stage-vignette");
  }
  activeScene = scene;
  relayoutStage();
}

/** 切换为动态视频展示 */
export function setStageVideo(src: string, videoOpts?: StageVideoOptions): void {
  setStageScene(createVideoScene(src, videoOpts));
}

/** 切换为外置交互页面展示 */
export function setStageIframe(src: string): void {
  setStageScene(createIframeScene(src));
}

/** 从外置 ES Module 脚本 URL 动态加载场景（导出 default() => StageScene / default StageScene / createScene()）。
 * 先验证导出合法再替换，导出不合法时当前场景不动 */
export async function loadStageScript(scriptUrl: string): Promise<void> {
  const mod = (await import(/* @vite-ignore */ scriptUrl)) as {
    default?: StageScene | (() => StageScene);
    createScene?: () => StageScene;
  };
  const candidate = mod.default ?? mod.createScene;
  const scene = typeof candidate === "function" ? candidate() : candidate;
  if (!scene || typeof scene.mount !== "function" || typeof scene.destroy !== "function") {
    throw new Error("脚本未导出合法的 StageScene（需要 default 或 createScene）");
  }
  setStageScene(scene);
}

/** 恢复默认场景（内置鱼缸） */
export function resetDefaultStage(): void {
  scriptKey = "";
  scriptToken++;
  setStageScene(createAquariumScene());
}

/** 应用 config.json 的 cornerView 节：读脚本并挂上；文件不在/写坏时保留当前（或回落到鱼缸） */
export async function applyCornerViewConfig(next: CornerViewConfig): Promise<void> {
  cornerView = next;
  if (!next.script) {
    resetDefaultStage();
    return;
  }
  await loadCornerViewScript("config");
}

/**
 * 读 exe 目录下的外置场景脚本并挂载。幂等：同一文件同一修改时间不重复加载。
 * 失败策略：文件不存在 → 如果当前挂的不是内置场景就回落鱼缸；读错/语法错 → 保留当前场景并提示一次。
 */
export async function loadCornerViewScript(reason: "config" | "file" = "file"): Promise<void> {
  if (!cornerView.autoReload && reason === "file") return;
  const token = ++scriptToken;
  let response;
  try {
    response = await backend.readCornerViewScript();
  } catch (error) {
    showToast(`读展示窗口脚本失败：${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  if (token !== scriptToken) return; // 期间又来了新请求，让新的赢
  if (response.error) {
    showToast(`展示窗口脚本有问题，保留当前画面：${response.error}`);
    return;
  }
  if (!response.url) {
    // 文件不存在：只在当前不是内置场景时才回落，避免反复重挂鱼缸
    if (scriptKey !== "") {
      scriptKey = "";
      setStageScene(createAquariumScene());
    }
    return;
  }
  const key = `${response.path}@${response.modified ?? ""}`;
  if (key === scriptKey) return; // 没改
  try {
    await loadStageScript(response.url);
    scriptKey = key;
  } catch (error) {
    // 语法错/导出不合法：保留上一个能用的场景，只提示
    const message = error instanceof Error ? error.message : String(error);
    showToast(`展示窗口脚本加载失败，保留当前画面：${message}`);
  }
}

/** 尺寸/配置/可见性变化时重算布局并同步当前场景 */
export function relayoutStage(): void {
  if (!body || !pane) return;
  const bodyH = body.clientHeight;
  const bodyW = body.clientWidth;
  const paneH = Math.round(opts.share * Math.max(0, bodyH - DIVIDER_PX));
  const fits = opts.enabled && tabWanted && paneH >= MIN_HEIGHT && bodyW - 2 >= MIN_WIDTH;
  body.classList.toggle("stage-off", !fits);

  if (!fits) {
    if (visible && mounted) activeScene.pause?.();
    visible = false;
    return;
  }

  pane.style.backgroundColor = rgba(opts.background, opts.opacity);
  const w = pane.clientWidth;
  const h = pane.clientHeight;
  if (!w || !h) return;

  const ctx = buildContext();
  if (!mounted) {
    activeScene.mount(ctx);
    mounted = true;
    visible = true;
    return;
  }
  if (!visible) {
    visible = true;
    activeScene.resume?.();
  }
  activeScene.update?.(ctx);
}

function makeStageGlobal() {
  return {
    configure: configureStage,
    setScene: setStageScene,
    setVideo: setStageVideo,
    setIframe: setStageIframe,
    loadScript: async (url: string) => {
      scriptKey = `manual:${url}`;
      await loadStageScript(url);
    },
    setTerraglass: () => { scriptKey = ""; setStageScene(createTerraglass3DScene()); },
    setTerraglass2D: () => { scriptKey = ""; setStageScene(createTerraglassScene()); },
    setAquarium: () => { scriptKey = ""; setStageScene(createAquariumScene()); },
    reloadCornerView: () => loadCornerViewScript("file"),
    resetDefault: resetDefaultStage,
  };
}

function exposeStageGlobal(): void {
  window.__qqStage = makeStageGlobal();
  window.__qqStageLib = {
    THREE,
    CANNON,
    scenes: {
      aquarium: createAquariumScene,
      terraglass2D: createTerraglassScene,
      terraglass3D: createTerraglass3DScene,
      video: createVideoScene,
      iframe: createIframeScene,
    },
  };
}
