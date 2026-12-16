//! 前端唯一 IPC 出口：所有 Tauri invoke 的类型化包装。前端任何地方不允许直接 import invoke。
//! 浏览器预览（没有 Tauri）走的假数据在 preview-mock.ts，这里只在 `!isTauri()` 分支引用它。
import { Channel, invoke } from "@tauri-apps/api/core";

import {
  type AppSnapshot,
  type Contact,
  type Presence,
  type ProjectDirectory,
  type ProjectFolder,
  type ProjectFolderLocation,
} from "./types";
import {
  normalizeTerminalName, previewActiveContactId, previewChatHistoryLoad, previewChatHistorySessions, previewContacts, previewConfig,
  previewCreateTerminalContact, previewTokenUsage, previewUser, resolvePreviewProjectFolder,
} from "./preview-mock";

export interface PtyExit {
  sessionId: number;
  exitCode: number | null;
  signal: string | null;
  error: string | null;
}

export interface PtyOpenResult {
  sessionId: number;
  project: ProjectFolderLocation | null;
}

export type PtyData = ArrayBuffer | Uint8Array | number[];

export interface ProjectStore {
  directories: ProjectDirectory[];
  folders: ProjectFolder[];
}

/** 「最近」栏目 token 面板：Rust token_usage_snapshot 的返回结构（见 src-tauri/src/token_usage.rs） */
export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  calls: number;
  /** 折多少钱（美元）：只有 OPENLUX 有，按公开价目 × 分组倍率估算；其余为 null */
  costUsd: number | null;
  /** 估算时按的分组倍率与分组名 */
  costRatio: number | null;
  costGroup: string | null;
  /** 官方 key 逐请求按峰谷价累计；没有采用官方价目时为 null */
  peakCny: number | null;
  offPeakCny: number | null;
}

export interface ModelUsageRow {
  model: string;
  usage: UsageTotals;
  /** usage.costUsd 折成人民币，或官方 key 峰谷费用之和 */
  costCny: number | null;
}

export interface QuotaWindow {
  label: string;
  current: number;
  limit: number;
  remaining: number;
  percentage: number;
  resetAtMs: number | null;
}

/** 官 key 里的一家：只放不随周期变的（配额、余额、套餐），用量在 periods 里 */
export interface ProviderSection {
  id: string;
  name: string;
  quotas: QuotaWindow[];
  plan: string | null;
  balanceCny: number | null;
  available: boolean | null;
  error: string | null;
}

/** OPENLUX 卡里不随周期变的部分 */
export interface OpenLuxSection {
  /** 接口给的累计消费（美元，已含真实分组倍率） */
  totalUsd: number | null;
  tokenName: string | null;
  group: string | null;
  error: string | null;
}

export type PeriodId = "today" | "h24" | "d7";

/** 一个统计周期（今日 / 近 24h / 近 7 天）下的用量 */
export interface PeriodData {
  id: PeriodId;
  label: string;
  totals: UsageTotals;
  lux: UsageTotals;
  luxModels: ModelUsageRow[];
  /** 各模型估算费用合计（人民币） */
  luxModelsCostCny: number | null;
  /** 接口累计值差分出来的这段时间消费（美元）；台账不够长时为 null */
  luxApiUsd: number | null;
  luxApiPartial: boolean;
  off: UsageTotals;
  /** 官 key 各家按模型：key = ProviderSection.id */
  providerModels: Record<string, ModelUsageRow[]>;
  /** Kimi / DeepSeek 按余额时间线差分的这段时间消费（元）：key = ProviderSection.id；cny 为 null = 台账还没点 */
  balanceSpent: Record<string, { cny: number | null; partial: boolean; sinceMs: number | null }>;
}

export interface DayUsage {
  date: string;
  lux: UsageTotals;
  off: UsageTotals;
}

export interface TokenUsageSnapshot {
  updatedAtMs: number;
  rate: number;
  today: string;
  /** 三个周期的数据都在，面板上切 今日 / 近 24h / 近 7 天 只是换一份亮 */
  periods: PeriodData[];
  lux: OpenLuxSection;
  providers: ProviderSection[];
  week: DayUsage[];
  errors: string[];
}

// ---- exe 同目录 config.json（改完不用重新编译，保存即热重载） ----

/** 一块底色：十六进制颜色 + 不透明度（1 = 不透明） */
export interface SurfaceStyle {
  background: string;
  opacity: number;
}

export interface AquariumConfig extends SurfaceStyle {
  enabled: boolean;
  /** 1~8 */
  fishCount: number;
  /** 占左栏列表区的高度比例，0.1~0.9 */
  share: number;
  snail: boolean;
  crab: boolean;
}

/** 打开器：exe 路径 + 参数模板（`{path}` 占位） */
export interface OpenWithEntry {
  exe: string;
  args?: string[];
}

export interface OpenWithConfig {
  openFolderWith?: OpenWithEntry | null;
  /** 键是小写扩展名（".md"）或 "default" */
  openFileWith?: Record<string, OpenWithEntry> | null;
}

/** 左栏下半部分展示窗口：加载 exe 目录下的外置场景脚本 */
export interface CornerViewConfig {
  /** 相对 exe 目录的脚本路径，必须是 `.js`/`.mjs` 的浏览器原生 ES Module */
  script: string;
  /** 脚本文件改动后自动重载 */
  autoReload: boolean;
}

export interface AppConfig {
  tokenPanel: SurfaceStyle;
  aquarium: AquariumConfig;
  /** 没写 = Rust 回落读旧 open-with.json */
  openWith?: OpenWithConfig | null;
  cornerView: CornerViewConfig;
}

export interface ConfigResponse {
  config: AppConfig;
  /** config.json 的完整路径 */
  path: string;
  /** 文件写坏时的说明；正常 null */
  error: string | null;
}

/** `read_corner_view_script` 的返回 */
export interface CornerViewScriptResponse {
  /** `data:text/javascript;base64,...`，可直接 `import()`；null = 文件不存在/不可用 */
  url: string | null;
  /** 脚本绝对路径 */
  path: string;
  /** 文件修改时间（Unix 毫秒），用来判断改没改 */
  modified: number | null;
  /** 读文件/校验失败的说明；正常 null */
  error: string | null;
}

// ---- 聊天记录对话框：读 pi 写在 WSL 里的会话文件（见 src-tauri/src/chat_history.rs） ----

export interface ChatSessionMeta {
  /** 固定 "pi" */
  cli: "pi";
  /** WSL 里的绝对路径 */
  path: string;
  id: string | null;
  cwd: string | null;
  /** pi 的会话名 / Claude 的 summary；Codex 没有 */
  name: string | null;
  startedAt: number | null;
  updatedAt: number;
  size: number;
}

export interface ChatHistorySessions {
  home: string | null;
  sessions: ChatSessionMeta[];
  /** 目录读不了就记在这里 */
  errors: Record<string, string>;
}

export interface ChatMessage {
  text: string;
  /** Unix 毫秒 */
  at: number | null;
}

export interface ChatAnswer extends ChatMessage {
  /** true = 这一轮的正式回复；false = 中途解说（"我先看看…"），界面默认折起来 */
  final: boolean;
}

export interface ChatTurn {
  q: ChatMessage;
  answers: ChatAnswer[];
}

export interface ChatHistorySession extends ChatSessionMeta {
  turns: ChatTurn[];
}

function isTauri(): boolean {
  return "__TAURI_INTERNALS__" in window;
}

export const backend = {
  async bootstrap(): Promise<AppSnapshot> {
    if (isTauri()) return invoke<AppSnapshot>("bootstrap");
    return structuredClone({
      currentUser: previewUser,
      contacts: previewContacts,
      activeContactId: previewActiveContactId,
    });
  },

  async createTerminalContact(): Promise<Contact> {
    if (isTauri()) return invoke<Contact>("create_terminal_contact");
    return previewCreateTerminalContact();
  },

  async renameTerminalContact(
    contactId: string,
    displayName: string,
  ): Promise<Contact> {
    if (isTauri()) {
      return invoke<Contact>("rename_terminal_contact", { contactId, displayName });
    }
    const contact = previewContacts.find((item) => item.id === contactId);
    if (!contact) throw new Error("终端不存在");
    contact.displayName = normalizeTerminalName(displayName);
    return structuredClone(contact);
  },

  async setPresence(presence: Presence): Promise<Contact> {
    if (isTauri()) return invoke<Contact>("set_presence", { presence });
    previewUser.presence = presence;
    return structuredClone(previewUser);
  },

  async parseProjectFolder(path: string): Promise<ProjectFolderLocation> {
    if (isTauri()) return invoke<ProjectFolderLocation>("parse_project_folder", { path });
    return resolvePreviewProjectFolder(path);
  },

  async projectStorePath(): Promise<string> {
    if (isTauri()) return invoke<string>("project_store_path");
    throw new Error("浏览器预览没有外部项目数据文件");
  },

  async readProjectStore(): Promise<ProjectStore | null> {
    if (isTauri()) return invoke<ProjectStore | null>("read_project_store");
    return null;
  },

  async writeProjectStore(store: ProjectStore): Promise<void> {
    if (isTauri()) await invoke<void>("write_project_store", { store });
  },

  async openProjectStoreFile(): Promise<void> {
    if (isTauri()) await invoke<void>("open_project_store_file");
    else throw new Error("浏览器预览不支持打开项目数据文件");
  },

  async openProjectFolderInOneCommander(folder: ProjectFolder): Promise<void> {
    if (!isTauri()) throw new Error("仅 Windows 桌面版支持使用 OneCommander 打开项目文件夹");
    await invoke<void>("open_project_folder_in_onecommander", {
      path: folder.path,
      wslDistribution: folder.wslDistribution ?? undefined,
    });
  },

  async openPty(
    rows: number,
    cols: number,
    onData: (data: PtyData) => void,
    onExit: (exit: PtyExit) => void,
    project?: ProjectFolder,
  ): Promise<PtyOpenResult> {
    if (!isTauri()) return { sessionId: 0, project: null };
    const dataChannel = new Channel<PtyData>();
    dataChannel.onmessage = onData;
    const exitChannel = new Channel<PtyExit>();
    exitChannel.onmessage = onExit;
    return invoke<PtyOpenResult>("pty_open", {
      rows: Math.max(1, Math.round(rows)),
      cols: Math.max(2, Math.round(cols)),
      onData: dataChannel,
      onExit: exitChannel,
      projectPath: project?.path,
      projectWslPath: project?.wslPath,
      projectWslDistribution: project?.wslDistribution ?? undefined,
    });
  },

  async writePty(sessionId: number, data: Uint8Array): Promise<void> {
    if (!isTauri() || data.length === 0) return;
    return invoke<void>("pty_write", {
      sessionId,
      data: Array.from(data),
    });
  },

  async saveTerminalImage(bytes: Uint8Array, fileName: string): Promise<string> {
    if (!isTauri() || bytes.length === 0) return "";
    return invoke<string>("save_terminal_image", {
      bytes: Array.from(bytes),
      fileName,
    });
  },

  /** 读取终端图片文件，返回 data: URL（悬浮预览/大图查看用） */
  async readTerminalImage(path: string): Promise<string> {
    if (!isTauri()) throw new Error("仅桌面版支持查看终端图片");
    return invoke<string>("read_terminal_image", { path });
  },

  /** 读取终端图片文件信息（mtime/size），悬浮缓存失效判定用 */
  async statTerminalImage(path: string): Promise<{ mtimeMs: number; size: number }> {
    if (!isTauri()) throw new Error("仅桌面版支持查看终端图片");
    return invoke<{ mtimeMs: number; size: number }>("stat_terminal_image", { path });
  },

  /** 把终端图片保存到宿主图片文件夹，返回保存路径 */
  async exportTerminalImage(path: string): Promise<string> {
    if (!isTauri()) throw new Error("仅桌面版支持保存终端图片");
    return invoke<string>("export_terminal_image", { path });
  },

  /** 用系统默认程序打开终端里输出的文件路径，返回实际打开的宿主路径 */
  async openTerminalFile(path: string): Promise<string> {
    if (!isTauri()) throw new Error("仅桌面版支持打开文件");
    return invoke<string>("open_terminal_file", { path });
  },

  /** 读取全部便签（exe 同目录 notes.json；联系人 id → 文本） */
  async readNotes(): Promise<Record<string, string>> {
    return invoke<Record<string, string>>("read_notes");
  },

  /** 全量写回便签（原子替换） */
  async writeNotes(notes: Record<string, string>): Promise<void> {
    return invoke<void>("write_notes", { notes });
  },

  async resizePty(sessionId: number, rows: number, cols: number): Promise<void> {
    if (!isTauri()) return;
    return invoke<void>("pty_resize", {
      sessionId,
      rows: Math.max(1, Math.round(rows)),
      cols: Math.max(2, Math.round(cols)),
    });
  },

  async closePty(sessionId: number): Promise<void> {
    if (!isTauri() || !sessionId) return;
    try {
      await invoke<void>("pty_close", { sessionId });
    } catch {
      // The shell may already have exited; closing an expired session is safe.
    }
  },

  async tokenUsageSnapshot(): Promise<TokenUsageSnapshot> {
    if (isTauri()) return invoke<TokenUsageSnapshot>("token_usage_snapshot");
    return previewTokenUsage();
  },

  /** 上一次采集的结果（台账里存的，毫秒级返回），没有就 null */
  async tokenUsageLast(): Promise<TokenUsageSnapshot | null> {
    if (isTauri()) return invoke<TokenUsageSnapshot | null>("token_usage_last");
    return previewTokenUsage(60_000);
  },

  /** exe 同目录 config.json 的现行内容（Rust 已夹好范围） */
  async getConfig(): Promise<ConfigResponse> {
    if (isTauri()) return invoke<ConfigResponse>("get_config");
    return { config: previewConfig, path: "", error: null };
  },

  /** 读 cornerView.script 指向的场景脚本，返回可直接 import() 的 data URL；url 为 null = 文件不存在/不可用 */
  async readCornerViewScript(): Promise<CornerViewScriptResponse> {
    if (!isTauri()) return { url: null, path: "", modified: null, error: null };
    return invoke<CornerViewScriptResponse>("read_corner_view_script");
  },

  /** 列 WSL 里 pi 的会话文件：target 是会话文件 → 同目录的兄弟；是目录 → 那个目录；空 → 全部 */
  async chatHistorySessions(target: string, distribution: string | null): Promise<ChatHistorySessions> {
    if (isTauri()) {
      return invoke<ChatHistorySessions>("chat_history_sessions", {
        target: target.trim() || null,
        distribution: distribution?.trim() || null,
      });
    }
    return previewChatHistorySessions(target);
  },

  /** 解析一个会话文件成一轮轮「提问 → 纯回复」 */
  async chatHistoryLoad(path: string, distribution: string | null): Promise<ChatHistorySession> {
    if (isTauri()) {
      return invoke<ChatHistorySession>("chat_history_load", {
        path,
        distribution: distribution?.trim() || null,
      });
    }
    return previewChatHistoryLoad(path);
  },
};
