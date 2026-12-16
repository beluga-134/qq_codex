//! 聊天记录对话框：点工具栏「查看聊天记录」弹出来的悬浮窗。
//! 数据走 backend.chatHistorySessions / chatHistoryLoad（Rust 在 WSL 里读 pi 的会话文件，
//! 一轮 = 你的提问 + 若干条纯回复，思考/工具调用不在里面，中途解说带 final=false）。
//! 当前窗格在跑哪个会话：pi 侧扩展 qqcodex-session.ts 经 OSC 777 报上来，记在窗格的 sessionFile 上；
//! 没认出就退而按项目目录列。
//! 版式：左列 AI 回复（默认折成 3 行，点「展开」看全），右列你的提问；整窗可拖、右下角可拉大小、
//! 可最大化/关闭，位置大小记在 localStorage；正文有滚动条，往上翻后底栏出现「回底」。
import { backend, type ChatAnswer, type ChatHistorySession, type ChatSessionMeta, type ChatTurn } from "./backend";
import { icon, refreshIcons } from "./ui";
import "./chat-history.css";

export interface ChatHistoryOptions {
  /** pi 侧扩展经 OSC 777 报上来的当前会话文件（WSL 路径）；窗格里没认出为 null */
  sessionFile: string | null;
  /** 当前窗格的项目目录（WSL 路径）：没认出会话时按它列这个目录的 pi 会话 */
  cwd: string;
  distribution: string | null;
  /** 标题栏副标题：项目名 / 终端名 */
  title: string;
}

interface WindowRect {
  x: number;
  y: number;
  w: number;
  h: number;
  maximized: boolean;
}

interface ChatHistoryWindow {
  root: HTMLElement;
  titleText: HTMLElement;
  maximizeButton: HTMLButtonElement;
  select: HTMLSelectElement;
  status: HTMLElement;
  body: HTMLElement;
  list: HTMLElement;
  count: HTMLElement;
  options: ChatHistoryOptions;
  sessions: ChatSessionMeta[];
  /** pi 报上来的“当前终端里的会话”，下拉里打 ★ */
  currentPath: string | null;
  loadToken: number;
}

const STORAGE_KEY = "qqcodex.chatHistory.rect";
const MIN_WIDTH = 460;
const MIN_HEIGHT = 320;
const COLLAPSED_LINES = 3;


let chatWindow: ChatHistoryWindow | null = null;

export function openChatHistory(options: ChatHistoryOptions): void {
  const win = ensureWindow();
  win.options = options;
  win.titleText.textContent = `聊天记录 - ${options.title || "WSL 终端"}`;
  win.root.hidden = false;
  applyRect(win, loadRect());
  refreshIcons();
  win.root.focus();
  void reloadSessions(win, false);
}

// ---------------------------------------------------------------------------
// 窗口骨架（只建一次）
// ---------------------------------------------------------------------------

function ensureWindow(): ChatHistoryWindow {
  if (chatWindow) return chatWindow;
  const root = document.createElement("div");
  root.className = "ch-window";
  root.hidden = true;
  root.tabIndex = -1;
  root.innerHTML = `
    <div class="ch-titlebar" data-ch-drag>
      <span class="ch-title-icon">${icon("History", 14)}</span>
      <span class="ch-title-text"></span>
      <button class="ch-titlebtn" data-act="maximize" title="最大化 / 还原" aria-label="最大化或还原">${icon("Maximize2", 12)}</button>
      <button class="ch-titlebtn ch-close" data-act="close" title="关闭 (Esc)" aria-label="关闭">${icon("X", 12)}</button>
    </div>
    <div class="ch-toolbar">
      <select class="ch-select" aria-label="选择会话"></select>
      <button class="ch-tool" data-act="refresh" title="重新读取会话文件" aria-label="刷新">${icon("RefreshCw", 13)}</button>
      <span class="ch-status" role="status"></span>
    </div>
    <div class="ch-body">
      <div class="ch-list"></div>
    </div>
    <div class="ch-footer">
      <span class="ch-count"></span>
      <button class="ch-tool ch-to-bottom" data-act="bottom" title="回到最新一条" aria-label="回到最新一条">${icon("ArrowDownToLine", 13)} 回底</button>
    </div>
    <div class="ch-grip" data-ch-resize title="拖动调整大小"></div>
  `;
  document.body.appendChild(root);
  const win: ChatHistoryWindow = {
    root,
    titleText: root.querySelector<HTMLElement>(".ch-title-text")!,
    maximizeButton: root.querySelector<HTMLButtonElement>('[data-act="maximize"]')!,
    select: root.querySelector<HTMLSelectElement>(".ch-select")!,
    status: root.querySelector<HTMLElement>(".ch-status")!,
    body: root.querySelector<HTMLElement>(".ch-body")!,
    list: root.querySelector<HTMLElement>(".ch-list")!,
    count: root.querySelector<HTMLElement>(".ch-count")!,
    options: { sessionFile: null, cwd: "", distribution: null, title: "" },
    sessions: [],
    currentPath: null,
    loadToken: 0,
  };
  root.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const action = target.closest<HTMLElement>("[data-act]")?.dataset.act;
    if (action === "close") close(win);
    else if (action === "maximize") toggleMaximize(win);
    else if (action === "refresh") void reloadSessions(win, true);
    else if (action === "bottom") scrollToBottom(win, "smooth");
    else if (target.closest<HTMLElement>("[data-ch-toggle]")) {
      const button = target.closest<HTMLElement>("[data-ch-toggle]")!;
      const bubble = button.closest(".ch-bubble")!;
      const expanded = bubble.classList.toggle("is-expanded");
      button.textContent = expanded ? "收起 ▲" : "展开 ▼";
      button.setAttribute("aria-expanded", String(expanded));
    } else if (target.closest<HTMLElement>("[data-ch-narration]")) {
      const button = target.closest<HTMLElement>("[data-ch-narration]")!;
      const panel = win.list.querySelector<HTMLElement>(`[data-ch-narration-panel="${button.dataset.chNarration}"]`);
      if (panel) {
        const open = panel.hidden;
        panel.hidden = !open;
        button.textContent = `${open ? "▼" : "▶"} 中途解说 ${panel.children.length} 条`;
      }
    }
  });
  win.select.addEventListener("change", () => void loadSession(win, win.select.value));
  win.body.addEventListener("scroll", () => updateScrollState(win), { passive: true });
  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape") close(win);
  });
  root.addEventListener("pointerdown", (event) => {
    const target = event.target as HTMLElement;
    if (target.closest("[data-ch-drag]")) startDrag(win, event, false);
    else if (target.closest("[data-ch-resize]")) startDrag(win, event, true);
  });
  window.addEventListener("resize", () => {
    if (!win.root.hidden) applyRect(win, currentRect(win));
  });
  chatWindow = win;
  return win;
}

function close(win: ChatHistoryWindow): void {
  saveRect(win);
  win.root.hidden = true;
}

// ---------------------------------------------------------------------------
// 位置 / 大小：拖标题栏移动，拖右下角拉大小，最大化切换，记进 localStorage
// ---------------------------------------------------------------------------

function loadRect(): WindowRect {
  const fallback: WindowRect = { x: 80, y: 60, w: 860, h: 600, maximized: false };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<WindowRect>;
    return {
      x: Number.isFinite(parsed.x) ? parsed.x! : fallback.x,
      y: Number.isFinite(parsed.y) ? parsed.y! : fallback.y,
      w: Math.max(MIN_WIDTH, Number.isFinite(parsed.w) ? parsed.w! : fallback.w),
      h: Math.max(MIN_HEIGHT, Number.isFinite(parsed.h) ? parsed.h! : fallback.h),
      maximized: parsed.maximized === true,
    };
  } catch {
    return fallback;
  }
}

function currentRect(win: ChatHistoryWindow): WindowRect {
  const rect = win.root.getBoundingClientRect();
  return {
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    w: Math.round(rect.width),
    h: Math.round(rect.height),
    maximized: win.root.classList.contains("is-maximized"),
  };
}

function applyRect(win: ChatHistoryWindow, rect: WindowRect): void {
  win.root.classList.toggle("is-maximized", rect.maximized);
  win.maximizeButton.innerHTML = icon(rect.maximized ? "Minimize2" : "Maximize2", 12);
  if (rect.maximized) {
    win.root.style.left = win.root.style.top = win.root.style.width = win.root.style.height = "";
    return;
  }
  const w = clamp(rect.w, MIN_WIDTH, window.innerWidth);
  const h = clamp(rect.h, MIN_HEIGHT, window.innerHeight);
  win.root.style.width = `${w}px`;
  win.root.style.height = `${h}px`;
  win.root.style.left = `${clamp(rect.x, 0, Math.max(0, window.innerWidth - w))}px`;
  win.root.style.top = `${clamp(rect.y, 0, Math.max(0, window.innerHeight - h))}px`;
}

function saveRect(win: ChatHistoryWindow): void {
  if (win.root.classList.contains("is-maximized")) {
    // 最大化时留着还原用的那套位置大小，只记状态
    const previous = loadRect();
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...previous, maximized: true }));
    return;
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(currentRect(win)));
}

function toggleMaximize(win: ChatHistoryWindow): void {
  const rect = currentRect(win);
  const previous = loadRect();
  if (rect.maximized) {
    applyRect(win, { ...previous, maximized: false });
  } else {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...rect, maximized: true }));
    applyRect(win, { ...rect, maximized: true });
  }
  refreshIcons();
}

function startDrag(win: ChatHistoryWindow, event: PointerEvent, resize: boolean): void {
  if (event.button !== 0) return;
  if ((event.target as HTMLElement).closest("button, select, input, textarea")) return;
  if (win.root.classList.contains("is-maximized")) return;
  event.preventDefault();
  const origin = { x: event.clientX, y: event.clientY };
  const rect = win.root.getBoundingClientRect();
  const target = event.currentTarget as HTMLElement;
  target.setPointerCapture?.(event.pointerId);
  const onMove = (move: PointerEvent) => {
    const dx = move.clientX - origin.x;
    const dy = move.clientY - origin.y;
    if (resize) {
      win.root.style.width = `${clamp(Math.round(rect.width + dx), MIN_WIDTH, window.innerWidth)}px`;
      win.root.style.height = `${clamp(Math.round(rect.height + dy), MIN_HEIGHT, window.innerHeight)}px`;
    } else {
      win.root.style.left = `${clamp(Math.round(rect.left + dx), -Math.round(rect.width) + 80, window.innerWidth - 80)}px`;
      win.root.style.top = `${clamp(Math.round(rect.top + dy), 0, window.innerHeight - 40)}px`;
    }
  };
  const onUp = () => {
    target.removeEventListener("pointermove", onMove);
    target.removeEventListener("pointerup", onUp);
    target.removeEventListener("pointercancel", onUp);
    saveRect(win);
  };
  target.addEventListener("pointermove", onMove);
  target.addEventListener("pointerup", onUp);
  target.addEventListener("pointercancel", onUp);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

// ---------------------------------------------------------------------------
// 数据：先列会话，再解析选中的那个
// ---------------------------------------------------------------------------

async function reloadSessions(win: ChatHistoryWindow, keepSelection: boolean): Promise<void> {
  const previousPath = keepSelection ? win.select.value : "";
  setStatus(win, "正在读 WSL 里的会话文件…");
  try {
    // 列哪个目录：刷新时留在当前选中的会话所在目录；否则优先 pi 报上来的当前会话，再退到项目目录
    const target = previousPath || win.options.sessionFile || win.options.cwd.trim();
    if (!target) {
      renderMessage(win, "这个窗格里还没认出 pi 会话：先在这里启动 pi（需要 ~/.pi/agent/extensions/qqcodex-session.ts 扩展），或者给这个终端选一个项目文件夹。");
      return;
    }
    const listed = await backend.chatHistorySessions(target, win.options.distribution);
    win.sessions = listed.sessions;
    if (!win.sessions.length) {
      renderMessage(
        win,
        win.options.sessionFile
          ? "这个会话文件还没落盘（pi 要到第一条消息才写文件）。"
          : "这个目录下还没有 pi 会话记录。",
      );
      return;
    }
    const current = win.options.sessionFile;
    win.currentPath = current && win.sessions.some((session) => session.path === current) ? current : null;
    renderSessionSelect(win, previousPath || current || "");
    const isCurrent = current !== null && win.select.value === current;
    const how = isCurrent
      ? "当前终端里的会话"
      : current === null && win.options.cwd.trim()
        ? "这个窗格里没认出 pi 会话，先列这个目录的"
        : "";
    await loadSession(win, win.select.value, how);
  } catch (error) {
    console.error("[chat-history]", error instanceof Error ? error.stack : error);
    renderMessage(win, error instanceof Error ? error.message : String(error));
  }
}

function renderSessionSelect(win: ChatHistoryWindow, preferredPath: string): void {
  const select = win.select;
  select.innerHTML = "";
  for (const session of win.sessions) {
    const option = document.createElement("option");
    option.value = session.path;
    option.textContent = sessionLabel(session) + (session.path === win.currentPath ? "  ★当前" : "");
    select.appendChild(option);
  }
  const preferred = win.sessions.find((session) => session.path === preferredPath);
  select.value = (preferred ?? win.sessions[0])!.path;
}

function sessionLabel(session: ChatSessionMeta): string {
  const when = session.updatedAt ? formatDateTime(session.updatedAt) : "?";
  const name = session.name?.trim() || (session.id ? session.id.slice(0, 8) : session.path.split("/").pop());
  return `${when} · ${name}`;
}

async function loadSession(win: ChatHistoryWindow, path: string, how = ""): Promise<void> {
  const token = ++win.loadToken;
  win.select.value = path;
  setStatus(win, "正在解析会话…");
  try {
    const session = await backend.chatHistoryLoad(path, win.options.distribution);
    if (token !== win.loadToken || win.root.hidden) return;
    renderTurns(win, session, how);
  } catch (error) {
    if (token !== win.loadToken) return;
    console.error("[chat-history]", error instanceof Error ? error.stack : error);
    renderMessage(win, error instanceof Error ? error.message : String(error));
  }
}

function setStatus(win: ChatHistoryWindow, text: string): void {
  win.status.textContent = text;
}

function renderMessage(win: ChatHistoryWindow, text: string): void {
  win.list.innerHTML = "";
  const box = document.createElement("div");
  box.className = "ch-message";
  box.textContent = text;
  win.list.appendChild(box);
  win.count.textContent = "";
  setStatus(win, "");
}

// ---------------------------------------------------------------------------
// 渲染一轮轮：左列回复、右列提问
// ---------------------------------------------------------------------------

function renderTurns(win: ChatHistoryWindow, session: ChatHistorySession, how: string): void {
  const fragment = document.createDocumentFragment();
  if (!session.turns.length) {
    const empty = document.createElement("div");
    empty.className = "ch-message";
    empty.textContent = "这个会话里还没有提问和回复。";
    fragment.appendChild(empty);
  }
  session.turns.forEach((turn, index) => fragment.appendChild(renderTurn(turn, index)));
  win.list.innerHTML = "";
  win.list.appendChild(fragment);
  const finals = session.turns.reduce((sum, turn) => sum + turn.answers.filter((answer) => answer.final).length, 0);
  win.count.textContent = `${sessionLabel(session)} ｜ ${session.turns.length} 轮 · ${finals} 条回复`;
  setStatus(win, how ? `${how}${session.cwd ? " · " + session.cwd : ""}` : session.cwd ?? "");
  requestAnimationFrame(() => {
    measureBubbles(win);
    scrollToBottom(win, "auto");
  });
}

function renderTurn(turn: ChatTurn, index: number): HTMLElement {
  const row = document.createElement("div");
  row.className = "ch-turn";

  const answers = document.createElement("div");
  answers.className = "ch-col ch-col-answers";
  const finals = turn.answers.filter((answer) => answer.final);
  const narration = turn.answers.filter((answer) => !answer.final);
  if (narration.length) {
    const button = document.createElement("button");
    button.className = "ch-narration";
    button.dataset.chNarration = String(index);
    button.textContent = `▶ 中途解说 ${narration.length} 条`;
    answers.appendChild(button);
    const panel = document.createElement("div");
    panel.className = "ch-narration-list";
    panel.dataset.chNarrationPanel = String(index);
    panel.hidden = true;
    narration.forEach((answer) => panel.appendChild(renderBubble(answer, "is-narration")));
    answers.appendChild(panel);
  }
  if (finals.length) {
    finals.forEach((answer) => answers.appendChild(renderBubble(answer, "")));
  } else {
    const none = document.createElement("div");
    none.className = "ch-no-answer";
    none.textContent = "（这一轮没有正式回复）";
    answers.appendChild(none);
  }
  row.appendChild(answers);

  const question = document.createElement("div");
  question.className = "ch-col ch-col-question";
  const bubble = document.createElement("div");
  bubble.className = "ch-bubble ch-question";
  const body = document.createElement("div");
  body.className = "ch-md";
  body.appendChild(renderMarkdown(turn.q.text));
  bubble.appendChild(body);
  question.appendChild(bubble);
  if (turn.q.at) {
    const time = document.createElement("div");
    time.className = "ch-time";
    time.textContent = formatDateTime(turn.q.at);
    question.appendChild(time);
  }
  row.appendChild(question);
  return row;
}

function renderBubble(answer: ChatAnswer, extraClass: string): HTMLElement {
  const bubble = document.createElement("div");
  bubble.className = `ch-bubble ch-answer is-clamped ${extraClass}`.trim();
  const body = document.createElement("div");
  body.className = "ch-md";
  body.appendChild(renderMarkdown(answer.text));
  bubble.appendChild(body);
  const toggle = document.createElement("button");
  toggle.className = "ch-toggle";
  toggle.dataset.chToggle = "1";
  toggle.hidden = true;
  toggle.textContent = "展开 ▼";
  toggle.setAttribute("aria-expanded", "false");
  bubble.appendChild(toggle);
  if (answer.at) {
    const time = document.createElement("div");
    time.className = "ch-time";
    time.textContent = formatTime(answer.at);
    bubble.appendChild(time);
  }
  return bubble;
}

/** 折着的时候内容超出 3 行才显示「展开」 */
function measureBubbles(win: ChatHistoryWindow): void {
  win.list.querySelectorAll<HTMLElement>(".ch-answer.is-clamped").forEach((bubble) => {
    const body = bubble.querySelector<HTMLElement>(".ch-md")!;
    const lineHeight = parseFloat(getComputedStyle(body).lineHeight) || 18;
    const limit = Math.round(lineHeight * COLLAPSED_LINES) + 2;
    const overflow = body.scrollHeight > limit;
    bubble.querySelector<HTMLElement>(".ch-toggle")!.hidden = !overflow;
    if (!overflow) bubble.classList.add("is-expanded");
  });
}

function updateScrollState(win: ChatHistoryWindow): void {
  const distance = win.body.scrollHeight - win.body.scrollTop - win.body.clientHeight;
  win.root.classList.toggle("is-scrolled-up", distance > 24);
}

function scrollToBottom(win: ChatHistoryWindow, behavior: ScrollBehavior): void {
  win.body.scrollTo({ top: win.body.scrollHeight, behavior });
  updateScrollState(win);
}

// ---------------------------------------------------------------------------
// 极简 Markdown：只认回复里常见的几种（段落/换行、代码块、行内代码、粗斜体、链接文字、
// 标题、列表、引用、分割线、表格原文）。所有文字先转义，不认的标记原样显示。
// ---------------------------------------------------------------------------

function renderMarkdown(text: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let paragraph: string[] = [];
  let list: { ordered: boolean; element: HTMLElement } | null = null;
  let quote: string[] = [];
  const flushParagraph = () => {
    if (!paragraph.length) return;
    const p = document.createElement("p");
    p.innerHTML = inline(paragraph.join("\n"));
    fragment.appendChild(p);
    paragraph = [];
  };
  const flushList = () => {
    if (!list) return;
    fragment.appendChild(list.element);
    list = null;
  };
  const flushQuote = () => {
    if (!quote.length) return;
    const block = document.createElement("blockquote");
    block.innerHTML = inline(quote.join("\n"));
    fragment.appendChild(block);
    quote = [];
  };
  const flushAll = () => {
    flushParagraph();
    flushList();
    flushQuote();
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      flushAll();
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i]!)) {
        code.push(lines[i]!);
        i += 1;
      }
      const pre = document.createElement("pre");
      const codeElement = document.createElement("code");
      codeElement.textContent = code.join("\n");
      pre.appendChild(codeElement);
      fragment.appendChild(pre);
      continue;
    }
    if (!line.trim()) {
      flushAll();
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushAll();
      const level = heading[1]!.length;
      const h = document.createElement(`h${Math.min(level, 6)}`);
      h.innerHTML = inline(heading[2]!);
      fragment.appendChild(h);
      continue;
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      flushAll();
      fragment.appendChild(document.createElement("hr"));
      continue;
    }
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || numbered) {
      flushParagraph();
      flushQuote();
      const ordered = Boolean(numbered);
      if (!list || list.ordered !== ordered) {
        flushList();
        list = { ordered, element: document.createElement(ordered ? "ol" : "ul") };
      }
      const li = document.createElement("li");
      li.innerHTML = inline((bullet ?? numbered)![1]!);
      list.element.appendChild(li);
      continue;
    }
    const quoted = /^\s*>\s?(.*)$/.exec(line);
    if (quoted) {
      flushParagraph();
      flushList();
      quote.push(quoted[1]!);
      continue;
    }
    if (line.trimStart().startsWith("|")) {
      flushAll();
      const table: string[] = [line];
      while (i + 1 < lines.length && lines[i + 1]!.trimStart().startsWith("|")) {
        i += 1;
        table.push(lines[i]!);
      }
      const pre = document.createElement("pre");
      pre.className = "ch-table";
      pre.textContent = table.join("\n");
      fragment.appendChild(pre);
      continue;
    }
    paragraph.push(line);
  }
  flushAll();
  return fragment;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

/** 行内标记：先整体转义，再替换 `code`、**粗**、*斜*、[文字](链接)。段落内换行显示成 <br> */
function inline(text: string): string {
  const codes: string[] = [];
  const stash = (html: string) => {
    codes.push(html);
    return `\u0000${codes.length - 1}\u0000`;
  };
  let html = text.replace(/`([^`\n]+)`/g, (_match, code: string) => stash(`<code>${escapeHtml(code)}</code>`));
  html = escapeHtml(html);
  html = html.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_match, label: string, url: string) =>
    `<span class="ch-link" title="${escapeHtml(url)}">${label}</span>`);
  html = html.replace(/\*\*([^*\n][^*\n]*?)\*\*/g, "<b>$1</b>").replace(/(^|[\s(])\*([^*\n]+)\*/g, "$1<i>$2</i>");
  html = html.replace(/\n/g, "<br>");
  return html.replace(/\u0000(\d+)\u0000/g, (_match, index: string) => codes[Number(index)] ?? "");
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function formatTime(ms: number): string {
  const date = new Date(ms);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatDateTime(ms: number): string {
  const date = new Date(ms);
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${formatTime(ms)}`;
}
