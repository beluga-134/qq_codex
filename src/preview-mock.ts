//! 浏览器预览（`npm run web` / vite dev，没有 Tauri）用的内存假数据与假行为。
//! 2026-12-01 砍掉聊天假机器人后，这里只剩：自己的资料、一个默认终端联系人、
//! 项目路径解析（给预览里加项目文件夹用）、假终端输出、token 面板的示例数字。
//! 桌面版一律走 backend.ts 的 invoke，不会碰到这个文件里的东西。
import type {
  AppConfig, ChatAnswer, ChatHistorySession, ChatHistorySessions, ChatSessionMeta, ChatTurn, DayUsage, ModelUsageRow,
  PeriodData, PeriodId, TokenUsageSnapshot, UsageTotals,
} from "./backend";
import { TERMINAL_CONTACT_ID, type Contact, type ProjectFolderLocation } from "./types";

export const previewUser: Contact = {
  id: "me",
  displayName: "小鲸",
  account: "10001",
  avatarSeed: "self",
  presence: "online",
  statusMessage: "今天也要保持联络",
  group: "self",
  unreadCount: 0,
  lastMessage: "",
  lastMessageAt: Date.now(),
};

export const previewContacts: Contact[] = [
  {
    id: TERMINAL_CONTACT_ID,
    displayName: "WSL 终端",
    account: "WSL SHELL",
    avatarSeed: "terminal",
    presence: "online",
    statusMessage: "WSL2 默认发行版 · Linux shell",
    group: "工具",
    unreadCount: 0,
    lastMessage: "",
    lastMessageAt: Date.now() - 2 * 60_000,
  },
];

export let previewActiveContactId = TERMINAL_CONTACT_ID;
export function setPreviewActiveContactId(contactId: string): void {
  previewActiveContactId = contactId;
}

/** 预览里新建一个终端联系人（和 Rust 侧 create_terminal_contact 同一套编号规则） */
export function previewCreateTerminalContact(): Contact {
  let ordinal = 2;
  while (previewContacts.some((contact) => contact.id === `terminal-${ordinal}`)) {
    ordinal += 1;
  }
  const contact: Contact = {
    id: `terminal-${ordinal}`,
    displayName: `WSL 终端 ${ordinal}`,
    account: `WSL SHELL #${ordinal}`,
    avatarSeed: "terminal",
    presence: "online",
    statusMessage: "独立 WSL2 终端会话",
    group: "工具",
    unreadCount: 0,
    lastMessage: "",
    lastMessageAt: Date.now(),
  };
  previewContacts.push(contact);
  previewActiveContactId = contact.id;
  return structuredClone(contact);
}

export function normalizeTerminalName(displayName: string): string {
  const normalized = displayName.trim();
  if (!normalized) throw new Error("终端名称不能为空");
  if ([...normalized].length > 24) throw new Error("终端名称不能超过 24 个字符");
  if ([...normalized].some((character) => /[\u0000-\u001f\u007f]/.test(character))) {
    throw new Error("终端名称包含不支持的控制字符");
  }
  return normalized;
}

// ---------------------------------------------------------------------------
// 项目文件夹路径解析（预览版：和 Rust 侧 parse_project_folder 同一套规则，不碰 WSL）
// ---------------------------------------------------------------------------

function isValidWindowsComponent(component: string): boolean {
  return Boolean(component)
    && component !== "."
    && component !== ".."
    && !/[\u0000-\u001f\u007f<>:"|?*]/.test(component)
    && !/[. ]$/.test(component);
}

function normalizeProjectPathComponents(input: string, windowsRules: boolean): string[] {
  const components: string[] = [];
  input.split(/[\\/]+/).forEach((component) => {
    if (!component || component === ".") return;
    if (component === "..") {
      if (!components.pop()) throw new Error("项目路径不能越过根目录");
      return;
    }
    if (/[\u0000-\u001f\u007f]/.test(component)) {
      throw new Error("项目路径包含不支持的控制字符");
    }
    if (windowsRules && !isValidWindowsComponent(component)) {
      throw new Error("项目路径包含 Windows 不支持的字符");
    }
    components.push(component);
  });
  return components;
}

function resolvePreviewProjectPath(input: string): ProjectFolderLocation {
  const value = input.trim();
  if (!value) throw new Error("请输入项目文件夹路径");
  if ([...value].length > 1024) throw new Error("项目路径不能超过 1024 个字符");
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error("项目路径包含不支持的控制字符");
  }

  const driveMatch = /^([a-z]):[\\/](.*)$/i.exec(value);
  if (driveMatch) {
    const drive = driveMatch[1]!.toUpperCase();
    const components = normalizeProjectPathComponents(driveMatch[2] ?? "", true);
    const path = components.length > 0 ? `${drive}:\\${components.join("\\")}` : `${drive}:\\`;
    return {
      name: components.at(-1) ?? `${drive} 盘`,
      path,
      wslPath: components.length > 0
        ? `/mnt/${drive.toLowerCase()}/${components.join("/")}`
        : `/mnt/${drive.toLowerCase()}`,
      wslDistribution: null,
    };
  }
  if (/^[^\\/]:/.test(value)) {
    throw new Error("Windows 项目路径必须是盘符绝对路径，例如 C:\\workspace\\project");
  }

  if (value === "~" || /^~[\\/]/.test(value)) {
    const relativeComponents = normalizeProjectPathComponents(value.slice(1), false);
    const components = ["home", "wsl-user", ...relativeComponents];
    const path = `/${components.join("/")}`;
    return {
      name: relativeComponents.at(-1) ?? "wsl-user",
      path,
      wslPath: path,
      wslDistribution: null,
    };
  }
  if (value.startsWith("~")) {
    throw new Error("WSL 用户主目录路径仅支持 ~ 或 ~/...");
  }

  if (/^(?:\\\\|\/\/)/.test(value)) {
    const components = value.replace(/^[\\/]+/, "").split(/[\\/]+/).filter(Boolean);
    if (components.length < 2) throw new Error("UNC 项目路径必须包含服务器和共享名称");
    const [rawServer, share, ...rest] = components as [string, string, ...string[]];
    const isWslUnc = /^(?:wsl\.localhost|wsl\$)$/i.test(rawServer);
    if (isWslUnc) {
      if (!isValidWindowsComponent(share)) throw new Error("WSL 发行版名称无效");
      const linuxComponents = normalizeProjectPathComponents(rest.join("/"), false);
      const server = rawServer.toLowerCase() === "wsl.localhost" ? "wsl.localhost" : "wsl$";
      const path = `\\\\${server}\\${share}${linuxComponents.length ? `\\${linuxComponents.join("\\")}` : ""}`;
      return {
        name: linuxComponents.at(-1) ?? share,
        path,
        wslPath: linuxComponents.length ? `/${linuxComponents.join("/")}` : "/",
        wslDistribution: share,
      };
    }

    if (!isValidWindowsComponent(rawServer) || !isValidWindowsComponent(share)) {
      throw new Error("UNC 项目路径的服务器或共享名称无效");
    }
    const pathComponents = normalizeProjectPathComponents(rest.join("/"), true);
    const path = `\\\\${rawServer}\\${share}${pathComponents.length ? `\\${pathComponents.join("\\")}` : ""}`;
    const wslPath = `/mnt/unc/${[rawServer, share, ...pathComponents].join("/")}`;
    return {
      name: pathComponents.at(-1) ?? share,
      path,
      wslPath,
      wslDistribution: null,
    };
  }

  const components = normalizeProjectPathComponents(value, false);
  const path = components.length ? `/${components.join("/")}` : "/";
  return {
    name: components.at(-1) ?? "/",
    path,
    wslPath: path,
    wslDistribution: null,
  };
}

export const resolvePreviewProjectFolder = (input: string): ProjectFolderLocation =>
  resolvePreviewProjectPath(input);

// ---------------------------------------------------------------------------
// 假终端：预览里在 xterm 敲回车后给点什么（桌面版走 PTY，不用这个）
// ---------------------------------------------------------------------------

export function previewTerminalOutput(command: string, projectPath?: string): string {
  const normalized = command.trim();
  const lower = normalized.toLocaleLowerCase();
  const projectRoot = projectPath ? resolvePreviewProjectPath(projectPath).wslPath : "/home/developer/project";
  if (lower === "help" || lower === "?") {
    return "可用命令：help  pwd  ls  whoami  date  echo <文字>\n浏览器预览不会启动 wsl.exe，桌面版才有真终端。";
  } if (lower === "pwd") {
    return projectRoot;
  } if (lower === "ls") {
    return "README.md\npackage.json\nsrc\nsrc-tauri\nscripts";
  } if (lower === "whoami") {
    return "wsl-user";
  } if (lower === "date") {
    return new Date().toString();
  } if (lower.startsWith("echo ")) {
    return normalized.slice(5);
  }
  return "浏览器预览不会启动 wsl.exe。请使用桌面版访问 WSL 终端。";
}

// ---------------------------------------------------------------------------
// token 面板示例数字（和像素风 demo 同一套）
// ---------------------------------------------------------------------------

const RATE = 6.8;
const usage = (input: number, output: number, cacheRead: number, costUsd: number | null = null): UsageTotals => ({
  input, output, cacheRead, cacheWrite: 0, total: input + output + cacheRead, calls: 1,
  costUsd, costGroup: null, costRatio: null, peakCny: null, offPeakCny: null,
});
const priced = (model: string, u: UsageTotals): ModelUsageRow => ({ model, usage: u, costCny: u.costUsd == null ? null : u.costUsd * RATE });
const plain = (model: string, u: UsageTotals): ModelUsageRow => ({ model, usage: u, costCny: null });
const sum = (...items: UsageTotals[]): UsageTotals => items.reduce((acc, item) => ({
  input: acc.input + item.input, output: acc.output + item.output, cacheRead: acc.cacheRead + item.cacheRead,
  cacheWrite: 0, total: acc.total + item.total, calls: acc.calls + item.calls,
  costUsd: null, costRatio: null, costGroup: null, peakCny: null, offPeakCny: null,
}), usage(0, 0, 0));
const scale = (u: UsageTotals, k: number): UsageTotals => ({
  ...u, input: Math.round(u.input * k), output: Math.round(u.output * k), cacheRead: Math.round(u.cacheRead * k),
  total: Math.round(u.total * k), calls: Math.round(u.calls * k),
});

const luxModelsToday: ModelUsageRow[] = [
  priced("claude-fable-5", usage(600, 300_000, 2_651_400, 1.34)),
  priced("gpt-6.2-astra", usage(10_000, 90_000, 1_014_000, 0.33)),
  priced("gemini-4-carbon", usage(1_200, 12_000, 198_800, 0.07)),
  priced("claude-opus-5", usage(600, 10_000, 45_400, 0.04)),
];
const luxToday = usage(12_400, 412_000, 3_316_000, 1.76);
const zaiModels = [plain("glm-5.4", usage(1_200_000, 400_000, 230_000)), plain("glm-5.3-flash", usage(300_000, 100_000, 20_000))];
const kimiModel = plain("kimi-k3.1-pro", usage(10_000, 20_000, 102_000));
const deepseekModel = plain("deepseek-flash", usage(1_390_000, 180_000, 3_330_400));
const offToday = usage(2_900_000, 700_000, 3_682_400);
const week: DayUsage[] = [
  { date: "2026-11-24", lux: usage(0, 0, 0), off: usage(300_000, 100_000, 80_000) },
  { date: "2026-11-25", lux: usage(100_000, 50_000, 670_000), off: usage(400_000, 150_000, 60_000) },
  { date: "2026-11-26", lux: usage(80_000, 40_000, 420_000), off: usage(900_000, 300_000, 280_000) },
  { date: "2026-11-27", lux: usage(300_000, 120_000, 1_490_000), off: usage(700_000, 200_000, 300_000) },
  { date: "2026-11-28", lux: usage(150_000, 60_000, 750_000), off: usage(1_200_000, 400_000, 450_000) },
  { date: "2026-11-29", lux: usage(900_000, 400_000, 3_940_000), off: usage(1_000_000, 300_000, 460_000) },
  { date: new Date().toISOString().slice(0, 10), lux: luxToday, off: offToday },
];
const period = (id: PeriodId, label: string, lux: UsageTotals, luxModels: ModelUsageRow[], luxApiUsd: number | null, zai: ModelUsageRow[], kimi: ModelUsageRow, deepseek: ModelUsageRow, luxApiPartial = false): PeriodData => ({
  id, label, lux, luxModels,
  luxModelsCostCny: luxModels.reduce((acc, row) => (row.costCny == null ? acc : acc + row.costCny), 0),
  luxApiUsd, luxApiPartial,
  off: sum(...zai.map((row) => row.usage), kimi.usage, deepseek.usage),
  totals: sum(lux, ...zai.map((row) => row.usage), kimi.usage, deepseek.usage),
  providerModels: { zai, kimi: [kimi], deepseek: [deepseek] },
  // 预览里拿日志估算当余额差分的假值
  balanceSpent: { kimi: { cny: kimi.costCny, partial: false, sinceMs: null }, deepseek: { cny: deepseek.costCny, partial: false, sinceMs: null } },
});
const scaledRows = (rows: ModelUsageRow[], k: number): ModelUsageRow[] => rows.map((row) => ({
  ...row, usage: scale(row.usage, k), costCny: row.costCny == null ? null : row.costCny * k,
}));

export function previewTokenUsage(shiftMs = 0): TokenUsageSnapshot {
  const now = Date.now();
  return {
    updatedAtMs: now - shiftMs,
    rate: RATE,
    today: new Date().toISOString().slice(0, 10),
    periods: [
      period("today", "今日", luxToday, luxModelsToday, 0.51, zaiModels, kimiModel, deepseekModel),
      period("h24", "近 24h", scale(luxToday, 0.8), scaledRows(luxModelsToday, 0.8), 0.41, scaledRows(zaiModels, 0.8), scaledRows([kimiModel], 0.8)[0]!, scaledRows([deepseekModel], 0.8)[0]!, true),
      period("d7", "近 7 天", sum(...week.map((d) => d.lux)), scaledRows(luxModelsToday, 4), 7.2, scaledRows(zaiModels, 5), scaledRows([kimiModel], 3)[0]!, scaledRows([deepseekModel], 4)[0]!, true),
    ],
    lux: { totalUsd: 50.82, tokenName: "claude", group: "default", error: null },
    providers: [
      {
        id: "zai", name: "智谱 GLM", plan: "max", balanceCny: null, available: null, error: null,
        quotas: [
          { label: "5h 窗口", current: 7787, limit: 28000, remaining: 20213, percentage: 27, resetAtMs: now + 2 * 3_600_000 },
          { label: "本月", current: 45699, limit: 140000, remaining: 94301, percentage: 32, resetAtMs: null },
        ],
      },
      { id: "kimi", name: "Kimi", quotas: [], plan: null, balanceCny: 39.22, available: null, error: null },
      { id: "deepseek", name: "DeepSeek", quotas: [], plan: null, balanceCny: -6.3, available: false, error: null },
    ],
    week,
    errors: [],
  };
}

/** 浏览器预览用的 config.json 假数据：跟 Rust 的 AppConfig::default() 一个值 */
export const previewConfig: AppConfig = {
  tokenPanel: { background: "#111425", opacity: 1 },
  aquarium: { enabled: true, background: "#0d1020", opacity: 0.92, fishCount: 3, share: 0.5, snail: false, crab: true },
  openWith: null,
  cornerView: { script: "corner_view/stage.js", autoReload: true },
};

// ---- 聊天记录对话框的假会话（浏览器预览看样子用） ----

const previewChatNow = Date.now();
const previewChatMinutesAgo = (minutes: number): number => previewChatNow - minutes * 60_000;

const previewChatSessions: ChatSessionMeta[] = [
  { cli: "pi", path: "/home/u/.pi/agent/sessions/--mnt-e-qq_codex-qq_codex--/a.jsonl", id: "a", cwd: "/mnt/e/qq_codex/qq_codex", name: "20261215 qq_codex #1", startedAt: previewChatMinutesAgo(90), updatedAt: previewChatMinutesAgo(3), size: 834_000 },
];

const previewChatAnswer = (text: string, minutesAgo: number, final = true): ChatAnswer => ({ text, at: previewChatMinutesAgo(minutesAgo), final });

const previewChatTurns: ChatTurn[] = [
  {
    q: { text: "给几个脚本的相对路径给我我测试下", at: previewChatMinutesAgo(88) },
    answers: [previewChatAnswer("当前目录下的几个脚本相对路径：\n\n- `scripts/check.sh`\n- `scripts/dev.sh`\n- `scripts/deploy-formal2.ps1`\n\n点击路径可以直接打开。", 87)],
  },
  {
    q: { text: "打开还是失败啊", at: previewChatMinutesAgo(60) },
    answers: [
      previewChatAnswer("我先看看 `openTerminalFile` 里是怎么处理的。", 59, false),
      previewChatAnswer("找到一个先挡路的坑：`src/terminal.ts` 的 `openTerminalFile` 里只判断了 `error instanceof Error`，但 Tauri 后端返回的错误是字符串，所以全被吞成了\"打开文件失败\"。\n\n```ts\nif (error instanceof Error) {\n  return error.message;\n}\nreturn String(error);\n```\n\n改法：把 `String(error)` 兜底加上，**同时**把 toast 透出后端的原始错误，这样下次失败能看到真实原因。\n\n- 第一行改 `error instanceof Error ? error.message : String(error)`\n- 后端 `open_terminal_file` 的错误原样返回\n- 这一条故意写得很长，用来看折叠成三行之后展开/收起的效果，多写几句凑一下长度，再补一句。", 58),
    ],
  },
  {
    q: { text: "可以点击，但打开文件失败", at: previewChatMinutesAgo(20) },
    answers: [
      previewChatAnswer("收到，我先复现一下。", 19, false),
      previewChatAnswer("复现了：toast 里显示的是 \"打开文件失败\"，看不到真实原因。", 18, false),
      previewChatAnswer("已修：`src/terminal.ts` 改成 `error instanceof Error ? error.message : String(error)`，并部署到 formal_8。", 4),
    ],
  },
];

const previewChatTurnsByPath: Record<string, ChatTurn[]> = {
  [previewChatSessions[0]!.path]: previewChatTurns,
};

export function previewChatHistorySessions(target: string): ChatHistorySessions {
  // 预览里只有一个假会话：给目录就按 cwd 过滤，给会话文件就当它同目录的兄弟
  const key = target.trim().replace(/\/+$/, "").replace(/\//g, "-");
  const sessions = target.endsWith(".jsonl") || !key
    ? previewChatSessions
    : previewChatSessions.filter((s) => (s.cwd ?? "").replace(/\//g, "-") === key);
  return { home: "/home/u", sessions: structuredClone(sessions), errors: {} };
}

export async function previewChatHistoryLoad(path: string): Promise<ChatHistorySession> {
  const meta = previewChatSessions.find((s) => s.path === path) ?? previewChatSessions[0]!;
  await new Promise((resolve) => setTimeout(resolve, 250));
  return { ...structuredClone(meta), turns: structuredClone(previewChatTurnsByPath[meta.path] ?? []) };
}
