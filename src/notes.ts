//! 便签面板（从 main.ts 拆出，2026-11-14）：桌面版存 exe 同目录 notes.json
//! （便携），浏览器预览降级 localStorage。悬浮位置、宽度和折叠状态均在本地记住。

import { backend } from "./backend";
import { state, isTauriRuntime } from "./state";
import { query, showToast } from "./ui";

// 桌面版便签存 exe 同目录 notes.json（便携）；浏览器预览降级 localStorage。
const NOTES_STORAGE_KEY = "ociq.ui.notes";
const NOTES_COLLAPSED_STORAGE_KEY = "ociq.ui.notes-collapsed";
const NOTES_WIDTH_STORAGE_KEY = "ociq.ui.notes-width";
const NOTES_POSITION_KEY = "ociq.ui.notes-position";
const NOTES_WIDTH_MIN = 180;
const NOTES_WIDTH_MAX = 480;
let notesContactId: string | null = null;
let notesSaveTimer: number | null = null;
let notesMap: Record<string, string> | null = null; // null = 尚未从后端加载

function notesKey(contactId: string | null): string {
  return contactId ?? "_default";
}

/** 桌面版：从 exe 同目录 notes.json 载入（失败静默降级 localStorage 已有内容） */
async function loadNotesMap(): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    notesMap = await backend.readNotes();
  } catch {
    notesMap = {};
  }
}

function readNotesEntry(key: string): string {
  if (notesMap !== null) return notesMap[key] ?? "";
  try {
    return localStorage.getItem(`${NOTES_STORAGE_KEY}.${key}`) ?? "";
  } catch {
    return "";
  }
}

function writeNotesEntry(key: string, value: string): void {
  if (notesMap !== null) {
    notesMap[key] = value;
  } else {
    try {
      localStorage.setItem(`${NOTES_STORAGE_KEY}.${key}`, value);
    } catch {
      // 存储不可用时静默，下次输入重试
    }
  }
}

function readStoredNotesCollapsed(): boolean {
  try {
    return localStorage.getItem(NOTES_COLLAPSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function applyNotesCollapsed(collapsed: boolean, announce = false): void {
  query<HTMLElement>(".workspace").classList.toggle("notes-collapsed", collapsed);
  query<HTMLButtonElement>("#notes-expand").hidden = !collapsed;
  try {
    localStorage.setItem(NOTES_COLLAPSED_STORAGE_KEY, collapsed ? "1" : "0");
  } catch {
    if (announce) showToast("无法保存便签折叠状态");
  }
  if (announce) {
    showToast(collapsed ? "便签已收起" : "便签已展开");
    query<HTMLElement>(collapsed ? "#notes-expand" : "#notes-input").focus();
  }
}

function updateNotesCount(): void {
  const input = query<HTMLTextAreaElement>("#notes-input");
  query("#notes-count").textContent = `${input.value.length} 字`;
}

async function persistNotesMap(): Promise<void> {
  if (notesMap === null || !isTauriRuntime()) return;
  try {
    await backend.writeNotes(notesMap);
  } catch {
    // 写盘失败保持内存态，下次保存重试
  }
}

function flushNotesSave(): void {
  if (notesSaveTimer === null) return;
  window.clearTimeout(notesSaveTimer);
  notesSaveTimer = null;
  writeNotesEntry(notesKey(notesContactId), query<HTMLTextAreaElement>("#notes-input").value);
  void persistNotesMap();
}

function scheduleNotesSave(): void {
  if (notesSaveTimer !== null) window.clearTimeout(notesSaveTimer);
  notesSaveTimer = window.setTimeout(() => {
    notesSaveTimer = null;
    writeNotesEntry(notesKey(notesContactId), query<HTMLTextAreaElement>("#notes-input").value);
    void persistNotesMap();
  }, 400);
}

/** 切换联系人：先把旧内容落盘，再载入该联系人自己的便签 */
export function loadNotesForContact(contactId: string): void {
  if (notesContactId === contactId) return;
  flushNotesSave();
  notesContactId = contactId;
  query<HTMLTextAreaElement>("#notes-input").value = readNotesEntry(notesKey(contactId));
  updateNotesCount();
}

function applyNotesWidth(width: number): void {
  const clamped = Math.min(NOTES_WIDTH_MAX, Math.max(NOTES_WIDTH_MIN, Math.round(width)));
  query<HTMLElement>(".workspace").style.setProperty("--notes-width", `${clamped}px`);
}

function initFloatingNotes(): void {
  const workspace = query<HTMLElement>(".workspace");
  const pane = query<HTMLElement>(".notes-pane");
  const setPosition = (right: number, top: number) => {
    workspace.style.setProperty("--notes-right", `${Math.round(right)}px`);
    workspace.style.setProperty("--notes-top", `${Math.round(top)}px`);
  };
  try {
    const pos = JSON.parse(localStorage.getItem(NOTES_POSITION_KEY) ?? "null");
    if (pos && Number.isFinite(pos.right) && Number.isFinite(pos.top)) setPosition(pos.right, pos.top);
  } catch { /* 用右上角默认位置 */ }

  for (const selector of [".notes-head", ".notes-splitter"]) {
    const handle = query<HTMLElement>(selector);
    handle.addEventListener("pointerdown", (start) => {
      if (!start.isPrimary || start.button !== 0 || (start.target as Element).closest("button")) return;
      start.preventDefault();
      const resize = selector === ".notes-splitter";
      const right = workspace.clientWidth - pane.offsetLeft - pane.offsetWidth;
      const top = pane.offsetTop;
      const width = pane.offsetWidth;
      const scale = workspace.getBoundingClientRect().width / workspace.offsetWidth;
      let changed = false;
      const move = (e: PointerEvent) => {
        if (e.pointerId !== start.pointerId) return;
        const dx = (e.clientX - start.clientX) / scale;
        const dy = (e.clientY - start.clientY) / scale;
        if (resize) {
          if (!changed && dx === 0) return;
          setPosition(right, top);
          applyNotesWidth(Math.min(width - dx, workspace.clientWidth - right - 6));
        } else {
          if (!changed && dx === 0 && dy === 0) return;
          setPosition(right - dx, top + dy);
        }
        changed = true;
      };
      const finish = (e: PointerEvent) => {
        if (e.pointerId !== start.pointerId) return;
        handle.classList.remove("is-dragging");
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("lostpointercapture", finish);
        if (!changed) return;
        // 记实际位置，不把拖到窗外的坐标带到下次启动。
        const pos = { right: workspace.clientWidth - pane.offsetLeft - pane.offsetWidth, top: pane.offsetTop };
        setPosition(pos.right, pos.top);
        try {
          if (resize) {
            localStorage.setItem(NOTES_WIDTH_STORAGE_KEY, workspace.style.getPropertyValue("--notes-width"));
          }
          localStorage.setItem(NOTES_POSITION_KEY, JSON.stringify(pos));
        } catch { /* 本次拖动仍然生效 */ }
      };
      handle.setPointerCapture(start.pointerId);
      handle.classList.add("is-dragging");
      handle.addEventListener("pointermove", move);
      handle.addEventListener("lostpointercapture", finish);
    });
  }
}

export async function initNotesPane(): Promise<void> {
  await loadNotesMap();
  const input = query<HTMLTextAreaElement>("#notes-input");
  updateNotesCount();
  input.addEventListener("input", () => {
    updateNotesCount();
    scheduleNotesSave();
  });
  query<HTMLButtonElement>("#notes-collapse").addEventListener("click", () => {
    applyNotesCollapsed(true, true);
  });
  query<HTMLButtonElement>("#notes-expand").addEventListener("click", () => {
    applyNotesCollapsed(false, true);
  });
  initFloatingNotes();
  try {
    const storedWidth = Number.parseInt(localStorage.getItem(NOTES_WIDTH_STORAGE_KEY) ?? "", 10);
    if (Number.isFinite(storedWidth) && storedWidth >= NOTES_WIDTH_MIN) applyNotesWidth(storedWidth);
  } catch {
    // 无保存宽度时用 CSS 默认 236px
  }
  applyNotesCollapsed(readStoredNotesCollapsed());
  notesContactId = null; // 强制下面这次载入生效（renderChatHeader 可能已用空 map 跑过）
  loadNotesForContact(state.snapshot.activeContactId);
}
