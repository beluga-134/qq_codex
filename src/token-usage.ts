// 「最近」栏目的 token 消耗面板（像素风）。
// 数据来自 backend.tokenUsageSnapshot()（Rust token_usage.rs），这里只负责画：
// 周期切换（今日 / 近 24h / 近 7 天）、顶部汇总、OPENLUX 卡、官方 KEY 卡（智谱 / Kimi / DeepSeek）、
// 近 7 天柱状图、刷新。三个周期的数据一次采集全带着，切换不用再等。
import "./token-usage.css";
import {
  backend,
  type ModelUsageRow,
  type PeriodData,
  type PeriodId,
  type ProviderSection,
  type SurfaceStyle,
  type TokenUsageSnapshot,
} from "./backend";
import { clamp01, mix, normalizeHex, rgba } from "./color";

const REFRESH_MS = 5 * 60 * 1000;

// ---- 底色 / 透明度：来自 exe 同目录 config.json 的 tokenPanel 节，面板每次重建都套一遍 ----
let panelStyle: SurfaceStyle | null = null;

/** config.json 的 tokenPanel 节（#rrggbb + 0~1）；不调就用 token-usage.css 里的默认色 */
export function setTokenPanelStyle(style: SurfaceStyle): void {
  panelStyle = { background: normalizeHex(style.background, "#111425"), opacity: clamp01(style.opacity) };
}

/** --px-bg 铺底，--px-bg2/--px-bg3 是卡片的浅一档，--px-panel 是更深的内框：同色派生，透明度一致 */
function applyPanelStyle(panel: HTMLElement): void {
  if (!panelStyle) return;
  const { background, opacity } = panelStyle;
  panel.style.setProperty("--px-bg", rgba(background, opacity));
  panel.style.setProperty("--px-bg2", rgba(mix(background, "#ffffff", 0.06), opacity));
  panel.style.setProperty("--px-bg3", rgba(mix(background, "#ffffff", 0.14), opacity));
  panel.style.setProperty("--px-panel", rgba(mix(background, "#000000", 0.35), opacity));
}
const PERIOD_STORAGE_KEY = "oicq-token-period";
const PERIODS: ReadonlyArray<{ id: PeriodId; label: string }> = [
  { id: "today", label: "今日" },
  { id: "h24", label: "近 24h" },
  { id: "d7", label: "近 7 天" },
];
const WEEKDAY_LABELS = ["日", "一", "二", "三", "四", "五", "六"];

let host: HTMLElement | null = null;
let visible = false;
let snapshot: TokenUsageSnapshot | null = null;
/** 当前亮的是台账里的旧数，后台正在刷 */
let stale = false;
let failure: string | null = null;
let loading = false;
let timer: number | null = null;
let periodId: PeriodId = readPeriod();

/** 应用启动后就可以调：后台先采一次，等用户点开「最近」时基本已经就绪 */
export function prefetchTokenUsage(): void {
  if (snapshot || loading) return;
  void refreshTokenUsage();
}

/** 列表区切成「最近」时由 main.ts 调用：先把上一次的结果亮出来（台账里的，毫秒级），再后台刷新 */
export function renderTokenUsagePane(container: HTMLElement): void {
  host = container;
  visible = true;
  paint();
  if (!snapshot) void showLastThenRefresh();
  else if (Date.now() - snapshot.updatedAtMs > REFRESH_MS) void refreshTokenUsage();
}

/** 「最近」显示期间每 5 分钟自动刷新；切走就停 */
export function setTokenUsageAutoRefresh(enabled: boolean): void {
  if (!enabled) visible = false;
  if (timer !== null) {
    window.clearInterval(timer);
    timer = null;
  }
  if (enabled) timer = window.setInterval(() => void refreshTokenUsage(), REFRESH_MS);
}

function readPeriod(): PeriodId {
  try {
    const saved = window.localStorage.getItem(PERIOD_STORAGE_KEY);
    return PERIODS.some((item) => item.id === saved) ? (saved as PeriodId) : "today";
  } catch {
    return "today";
  }
}

function writePeriod(id: PeriodId): void {
  periodId = id;
  try {
    window.localStorage.setItem(PERIOD_STORAGE_KEY, id);
  } catch {
    // 存不住就只在本次会话里记着
  }
}

async function showLastThenRefresh(): Promise<void> {
  try {
    const last = await backend.tokenUsageLast();
    if (last && !snapshot) {
      snapshot = last;
      stale = true;
      paint();
    }
  } catch {
    // 台账还没有或读不出来：直接等新数据
  }
  void refreshTokenUsage();
}

async function refreshTokenUsage(): Promise<void> {
  if (loading) return;
  loading = true;
  paint();
  try {
    snapshot = await backend.tokenUsageSnapshot();
    failure = null;
    stale = false;
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    // 刷失败但手里有旧数：继续亮旧数，把失败原因挂在底部
  } finally {
    loading = false;
    paint();
  }
}

// ---------------------------------------------------------------------------
// 画
// ---------------------------------------------------------------------------

function paint(): void {
  // 切到别的栏目后后台请求才回来的话，不能再往列表区里塞面板
  if (!host || !visible) return;
  host.replaceChildren(buildPanel());
}

function currentPeriod(s: TokenUsageSnapshot): PeriodData {
  return s.periods.find((item) => item.id === periodId) ?? s.periods[0] ?? emptyPeriod();
}

function emptyPeriod(): PeriodData {
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0, costUsd: null, costRatio: null, costGroup: null, peakCny: null, offPeakCny: null };
  return { id: periodId, label: "", totals: zero, lux: zero, luxModels: [], luxModelsCostCny: null, luxApiUsd: null, luxApiPartial: false, off: zero, providerModels: {}, balanceSpent: {} };
}

function buildPanel(): HTMLElement {
  const panel = document.createElement("div");
  panel.className = "tp";
  applyPanelStyle(panel);
  if (!snapshot) {
    panel.innerHTML = `<div class="tp-state">${loading ? "加载中" : "暂无数据"}${failure ? `<span class="warnc">! ${escapeHtml(failure)}</span>` : ""}<button type="button" class="pxbtn" ${loading ? "disabled" : ""}>${icon("refresh", "var(--px-text)")}重试</button></div>`;
    panel.querySelector(".pxbtn")?.addEventListener("click", () => void refreshTokenUsage());
    return panel;
  }
  const s = snapshot;
  const p = currentPeriod(s);
  const now = Date.now();
  const total = p.totals.total;
  const luxShare = total > 0 ? p.lux.total / total : 0;
  // 接口口径的消费：台账有基准就用差分；没有基准（刚开始记）就退回本地估算（标 ≈）
  const apiUsable = p.luxApiUsd != null && !p.luxApiPartial;
  const luxMoneyCny = apiUsable ? (p.luxApiUsd as number) * s.rate : p.luxModelsCostCny;
  const luxMoneyIsEstimate = !apiUsable && luxMoneyCny != null;
  const luxMoneyNote = apiUsable
    ? apiNote(p, s.rate)
    : p.luxApiUsd != null ? "台账刚开始记、算不出这段的接口消费，先按本地日志 × 价目估算（≈）" : "接口没给数，按本地日志 × 价目估算（≈）";
  const luxTotalCny = s.lux.totalUsd == null ? null : s.lux.totalUsd * s.rate;
  const weekMax = Math.max(1, ...s.week.map((d) => d.lux.total + d.off.total));

  panel.innerHTML = `
    <div class="tp-head">
      <div class="tp-topline"><span class="tp-title"><i class="tp-led${loading ? " busy" : ""}"></i>TOKEN 用量</span><span class="tp-live">${loading ? "SYNC" : "LIVE"}</span></div>
      <div class="tp-subhead"><span>USAGE MONITOR</span><span class="tp-date">${escapeHtml(p.label)} · ${shortDate(s.today)}</span></div>
      <div class="tp-periods" role="tablist" aria-label="统计周期">${PERIODS.map((item) => `<button type="button" role="tab" class="pper${item.id === periodId ? " on" : ""}" data-period="${item.id}" aria-selected="${item.id === periodId}">${item.label}</button>`).join("")}</div>
      <div class="tp-hero" title="${escapeHtml(p.label)}全部 token（输入 ${fmtT(p.totals.input)} · 输出 ${fmtT(p.totals.output)} · 缓存 ${fmtT(p.totals.cacheRead)}）；按本地会话日志统计。右下是 OPENLUX ${escapeHtml(p.label)}消费，接口给美元按 ${s.rate} 折算">
        <div class="hero-cap"><span>TOTAL TOKENS</span><i></i><i></i><i></i></div>
        <div class="hero-main"><span class="n big">${fmtT(total)}</span><span class="hero-unit">TKN</span><span class="n cost" title="${escapeHtml(luxMoneyNote)}">${luxMoneyCny == null ? "--" : `${luxMoneyIsEstimate ? "≈" : ""}${fmtY(luxMoneyCny)}`}</span></div>
      </div>
      <div class="tp-share" title="OPENLUX ${pct(luxShare * 100)} · 官方 KEY ${pct((1 - luxShare) * 100)}"><i style="width:${(luxShare * 100).toFixed(1)}%;background:var(--lux)"></i><i style="flex:1;background:var(--off)"></i></div>
      <div class="tp-legend">
        <span title="OPENLUX ${escapeHtml(p.label)} tokens"><i style="background:var(--lux)"></i>OPENLUX <span class="n">${fmtT(p.lux.total)}</span></span>
        <span title="官方 KEY ${escapeHtml(p.label)} tokens"><i style="background:var(--off)"></i>官方 KEY <span class="n">${fmtT(p.off.total)}</span></span>
      </div>
    </div>
    ${openLuxCard(s, p, luxMoneyCny, luxMoneyIsEstimate, luxMoneyNote, luxTotalCny)}
    ${officialCard(s, p, now)}
    <div class="card">
      <div class="card-head">${icon("clock", "var(--px-line2)")}<span class="nm">近 7 天</span>
        <span class="right"><span class="dim">日均</span><span class="n">${fmtT(s.week.reduce((acc, d) => acc + d.lux.total + d.off.total, 0) / Math.max(1, s.week.length))}</span></span></div>
      ${weekChart(s.week, weekMax)}
    </div>
    ${s.errors.length ? `<div class="tp-errors">${s.errors.map((e) => `! ${escapeHtml(e)}`).join("<br />")}</div>` : ""}
    <span class="tp-grow"></span>
    <div class="tp-foot">
      <button type="button" class="pxbtn" ${loading ? "disabled" : ""}>${icon("refresh", "var(--px-text)")}刷新</button>
      <span class="upd"><i class="foot-dot"></i>${loading || stale ? "更新中 · 亮的是" : "更新于"} ${fmtClock(s.updatedAtMs)} 的数</span>
    </div>${failure ? `<div class="tp-errors">! ${escapeHtml(failure)}</div>` : ""}`;
  panel.querySelector(".pxbtn")?.addEventListener("click", () => void refreshTokenUsage());
  panel.querySelectorAll<HTMLButtonElement>(".pper").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      writePeriod(button.dataset.period as PeriodId);
      paint();
    });
  });
  return panel;
}

function apiNote(p: PeriodData, rate: number): string {
  const how = p.luxApiPartial
    ? "台账在这段之内才开始记：自最早一个采样点起算"
    : p.id === "today" ? "接口累计值差分：现在 − 今天 0 点前最后一次采样" : "接口累计值差分：现在 − 这段起点前最后一次采样";
  return `OPENLUX ${p.label} ${fmtUsd(p.luxApiUsd ?? 0)} × ${rate}；${how}`;
}

function openLuxCard(s: TokenUsageSnapshot, p: PeriodData, moneyCny: number | null, isEstimate: boolean, moneyNote: string, totalCny: number | null): string {
  const lux = s.lux;
  return `
    <div class="card lux" title="数据：openlux 自己的用量接口（api.openlux.ai，只认 key）${lux.tokenName ? `；key 名字：${escapeHtml(lux.tokenName)}` : ""}${lux.group ? `；分组：${escapeHtml(lux.group)}` : ""}">
      <div class="card-head">${icon("gem", "var(--lux)", "var(--lux2)")}<span class="nm">OPENLUX</span><span class="tag lux">中转</span>
        <span class="right" title="这把 key 的累计消费，接口返回 ${lux.totalUsd == null ? "--" : fmtUsd(lux.totalUsd)}，按 ${s.rate} 折算；余额接口只认登录令牌，key 查不到"><span class="dim">累计</span><span class="n luxc">${totalCny == null ? "--" : fmtY(totalCny)}</span></span></div>
      <div class="card-sum">
        <div class="l1" title="${escapeHtml(moneyNote)}"><span>${escapeHtml(p.label)}</span><span class="n luxc">${moneyCny == null ? "--" : `${isEstimate ? "≈" : ""}${fmtY(moneyCny)}`}</span></div>
        <div class="l2" title="${escapeHtml(p.label)} token（本地会话日志）"><span>入</span><span class="n">${fmtT(p.lux.input)}</span><span>·</span><span>出</span><span class="n">${fmtT(p.lux.output)}</span><span>·</span><span>缓</span><span class="n">${fmtT(p.lux.cacheRead)}</span></div>
      </div>
      ${p.luxModels.length ? `<div class="models-cap" title="接口给不出按模型，这里是本地会话日志的 token × openlux 公开价目估算；接口累计值已含真实分组倍率">按模型 · 估算${p.luxModelsCostCny == null ? "" : ` ≈${fmtCnyShort(p.luxModelsCostCny)}`}</div>${modelRows(p.luxModels, true)}` : ""}
      ${lux.error ? `<div class="perr-l" title="${escapeHtml(lux.error)}">! ${escapeHtml(lux.error)}</div>` : ""}
    </div>`;
}

function officialCard(s: TokenUsageSnapshot, p: PeriodData, now: number): string {
  return `
    <div class="card off">
      <div class="card-head">${icon("key")}<span class="nm">官方 KEY</span><span class="tag off">直连</span></div>
      <div class="card-sum">
        <div class="l1"><span>${escapeHtml(p.label)}</span><span class="n offc">${fmtT(p.off.total)}</span></div>
        <div class="l2" title="${escapeHtml(p.label)} token（本地会话日志）"><span>入</span><span class="n">${fmtT(p.off.input)}</span><span>·</span><span>出</span><span class="n">${fmtT(p.off.output)}</span><span>·</span><span>缓</span><span class="n">${fmtT(p.off.cacheRead)}</span></div>
      </div>
      ${s.providers.map((provider) => providerBlock(provider, p, now)).join("")}
    </div>`;
}

function providerBlock(provider: ProviderSection, p: PeriodData, now: number): string {
  const models = p.providerModels[provider.id] ?? [];
  const periodTotal = models.reduce((acc, row) => acc + row.usage.total, 0);
  const hasCost = models.some((row) => row.costCny != null);
  const costCny = hasCost ? models.reduce((acc, row) => acc + (row.costCny ?? 0), 0) : null;
  const peakCny = models.reduce((acc, row) => acc + (row.usage.peakCny ?? 0), 0);
  const offPeakCny = models.reduce((acc, row) => acc + (row.usage.offPeakCny ?? 0), 0);
  const firstReset = provider.quotas.find((q) => q.resetAtMs != null)?.resetAtMs ?? null;
  const right: string[] = [];
  if (firstReset != null) right.push(`<span class="via" title="${escapeHtml(provider.quotas[0]?.label ?? "")}重置时间">${fmtReset(firstReset, now)} 重置</span>`);
  // 单模型又没有配额条的（Kimi / DeepSeek）：这段的 token 直接跟在名字后面；有配额条的那行已经满了，不再挤
  if (models.length === 1 && provider.quotas.length === 0) right.push(`<span class="n tk" title="${escapeHtml(models[0].model)}  ${escapeHtml(p.label)} ${periodTotal.toLocaleString()} tokens">${fmtT(periodTotal)}</span>`);
  if (provider.balanceCny != null) {
    const warn = provider.available === false || provider.balanceCny < 0;
    right.push(`<span class="dim">余额</span><span class="n bal${warn ? " warn" : ""}" title="${provider.available === false ? "接口说这把 key 不能用（欠费或被停）" : "接口返回的当前余额，不是本周期消费"}">${fmtY(provider.balanceCny)}</span>`);
  }
  // Kimi / DeepSeek：消费 = 余额时间线差分（所有渠道的真实值，不带 ≈）；台账刚开始记时标“自 HH:mm 起”
  const byBalance = provider.id === "kimi" || provider.id === "deepseek";
  const spent = p.balanceSpent?.[provider.id];
  const spentText = !byBalance ? ""
    : spent?.cny == null ? "--"
    : `${fmtY(spent.cny)}${spent.partial ? `<span class="dim" title="${escapeHtml(p.label)}的基准点落在周期里，只算得出自这以后">（自 ${fmtReset(spent.sinceMs ?? 0, now)} 起）</span>` : ""}`;
  const spend = provider.id === "zai" ? "" : `<div class="prov-spend" title="${escapeHtml(byBalance ? balanceNote(provider.id, spent, p) : officialCostNote(provider.id, models))}"><span>${escapeHtml(p.label)}消费${byBalance ? "" : "估算"}</span><span class="n spend">${byBalance ? spentText : costCny == null ? models.length ? "价目未收录" : "--" : `≈${fmtY(costCny)}`}</span></div>${provider.id === "deepseek" && hasCost ? `<div class="cost-split" title="按本地会话日志里每条请求的北京时间分档，只含模型调用；高峰：工作日 9–12、14–18（法定节假日除外），其余为空闲"><span>高峰 ≈¥${peakCny.toFixed(2)}</span><span>空闲 ≈¥${offPeakCny.toFixed(2)}</span></div>` : ""}`;
  const quotas = provider.quotas.map((q) => `<div class="quota" title="${q.current} / ${q.limit} 额度点${q.resetAtMs != null ? `，${fmtReset(q.resetAtMs, now)} 重置` : ""}"><span class="lb">${escapeHtml(q.label)}</span>${cells(q.percentage / 100, "--off")}<span class="n pc">${pct(q.percentage)}</span></div>`).join("");
  const rows = models.length > 1 ? `<div class="models-cap" title="本地会话日志 × 价目，只含模型调用（不含搜索等按次接口）；${byBalance ? "总消费以上面的余额差分为准" : "官方 key 费用按逐请求峰谷价估算"}">按模型</div>${modelRows(models, provider.id !== "zai", provider.id)}` : "";
  const error = provider.error ? `<div class="perr" title="${escapeHtml(provider.error)}">! ${escapeHtml(provider.error)}</div>` : "";
  const source = provider.id === "zai" ? "智谱 Coding Plan 配额接口" : provider.id === "kimi" ? "Kimi 余额接口（消费 = 余额时间线差分）+ 本地日志按模型" : "DeepSeek 余额接口（消费 = 余额时间线差分）+ 本地日志按模型";
  return `
    <div class="prov" title="数据：${source}">
      <div class="prov-head">${icon(PROVIDER_ICONS[provider.id] ?? "key")}${provider.plan ? `<span class="nm">${escapeHtml(provider.name)}</span><span class="tag" title="套餐档位">${escapeHtml(provider.plan.toUpperCase())}</span>` : `<span class="nm">${escapeHtml(provider.name)}</span>`}<span class="right">${right.join("")}</span></div>
      ${spend}${quotas}${rows}${error}
    </div>`;
}

const PROVIDER_ICONS: Record<string, string> = { zai: "spark", kimi: "moon", deepseek: "fish" };

// ---------------------------------------------------------------------------
// 小部件
// ---------------------------------------------------------------------------

function cells(used: number, colorVar: string, n = 12): string {
  const filled = Math.round(Math.min(1, Math.max(0, used)) * n);
  const color = used >= 0.9 ? "var(--warn)" : `var(${colorVar})`;
  let html = '<span class="cells">';
  for (let i = 0; i < n; i++) html += `<i class="${i < filled ? "on" : ""}" style="--c:${color}"></i>`;
  return `${html}</span>`;
}

/** 按模型一行一个：名字 | 用量 [| 估算人民币]。OPENLUX 与官方 key 的价目说明分开。 */
function modelRows(models: ModelUsageRow[], withCost: boolean, providerId = "openlux"): string {
  const top = Math.max(...models.map((m) => m.usage.total));
  return `<ul class="models">${models.map((m) => {
    const cost = withCost && m.costCny != null
      ? `<span class="mc" title="${escapeHtml(costNote(m, providerId))}">≈${fmtCnyShort(m.costCny)}</span>`
      : withCost ? `<span class="mc dim" title="价目表里没有这个模型，估不出">≈--</span>` : "";
    return `
    <li class="${m.usage.total === top ? "top " : ""}${withCost ? "cost" : "no-bar"}" title="${escapeHtml(m.model)}  ${m.usage.total.toLocaleString()} tokens（入 ${fmtT(m.usage.input)} · 出 ${fmtT(m.usage.output)} · 缓 ${fmtT(m.usage.cacheRead)} · ${m.usage.calls} 次）">
      <span class="mn">${escapeHtml(m.model)}</span><span class="mt">${fmtT(m.usage.total)}</span>${cost}
    </li>`;
  }).join("")}</ul>`;
}

/** 估算说明：美元原值、按哪个分组倍率（取该模型可用分组里最低的，接口不告诉实际走了哪个） */
function costNote(row: ModelUsageRow, providerId = "openlux"): string {
  const u = row.usage;
  if (providerId !== "openlux") return officialCostNote(providerId, [row]);
  const ratio = u.costRatio == null ? "" : ` · 分组 ${u.costGroup ?? "?"} ×${u.costRatio}`;
  return `估算：${fmtUsd(u.costUsd ?? 0)} × 6.8${ratio}；按 openlux 公开价目（$2/M × 模型倍率）算，实际扣费以接口累计值为准`;
}

function officialCostNote(providerId: string, rows: ModelUsageRow[]): string {
  const peak = rows.reduce((acc, row) => acc + (row.usage.peakCny ?? 0), 0);
  const off = rows.reduce((acc, row) => acc + (row.usage.offPeakCny ?? 0), 0);
  const price = providerId === "kimi"
    ? "Kimi 国内统一价：K3.1 Pro 输入 ¥13/M、输出 ¥68/M、缓存读 ¥1.30/M、缓存写（5min）¥13/M"
    : "DeepSeek 国内价：Flash 高峰输入 ¥2/M、输出 ¥8/M、缓存读 ¥0.04/M；空闲减半";
  return `${price}。按本地逐请求日志计算${providerId === "deepseek" ? `；高峰 ≈¥${peak.toFixed(2)}，空闲 ≈¥${off.toFixed(2)}` : "；当前 K3 系列不分高峰/空闲"}。不含单独计费工具，实际账单为准`;
}

/** Kimi / DeepSeek 余额差分那行的提示：接口只给余额，所以消费 = 这段时间余额下降的累计 */
function balanceNote(providerId: string, spent: PeriodData["balanceSpent"][string] | undefined, p: PeriodData): string {
  const name = providerId === "kimi" ? "Kimi" : "DeepSeek";
  if (!spent || spent.cny == null) return `${name}接口只给余额，消费按余额时间线差分；台账还没记到余额点，下一轮采集（5 分钟）后才有数`;
  return `${p.label}内 ${name} 余额下降的累计：每 5 分钟记一次余额，只算下降、上升当充值跳过；覆盖所有渠道（含搜索等按次接口）${spent.partial ? `；基准点落在周期里，只算自这部分起` : ""}。下面“按模型”是本地会话日志 × 价目，只含模型调用`;
}

function weekChart(days: TokenUsageSnapshot["week"], max: number): string {
  const H = 34;
  const unit = 2;
  return `<div class="week">${days.map((d, i) => {
    const oh = Math.round(d.off.total / max * H / unit) * unit;
    const lh = Math.round(d.lux.total / max * H / unit) * unit;
    const weekday = WEEKDAY_LABELS[new Date(`${d.date}T00:00:00`).getDay()] ?? "";
    return `<div class="day${i === days.length - 1 ? " today" : ""}" title="${d.date} 周${weekday}  官方 ${fmtT(d.off.total)} · OPENLUX ${fmtT(d.lux.total)}"><div class="stack"><i class="l" style="height:${lh}px"></i><i class="o" style="height:${oh}px"></i></div><span class="dl">${weekday}</span></div>`;
  }).join("")}</div>`;
}

/** 8×8 点阵小图标，画成 SVG 方块（crispEdges 保证不糊） */
const ICONS: Record<string, string[]> = {
  gem: ["..####..", ".#++++#.", "#+####+#", "#++##++#", "#+####+#", ".#++++#.", "..####..", "........"],
  key: ["........", ".##.....", "#..#####", "#..#..+.", "#..#+...", ".##.+...", "........", "........"],
  spark: ["...##...", "...##...", ".######.", "########", ".######.", "...##...", "...##...", "........"],
  moon: ["..####..", ".##.....", "##......", "##......", "##......", ".##.....", "..####..", "........"],
  fish: ["........", "..####.#", ".#####..", "######..", ".#####..", "..####.#", "........", "........"],
  refresh: ["..###.#.", ".#...##.", "#....###", "#.......", "#.......", "#.......", ".#....#.", "..####.."],
  clock: ["..####..", ".#....#.", "#...#...", "#...#...", "#...####", "#.......", ".#....#.", "..####.."],
};

function icon(name: string, main = "var(--off)", light = "var(--off2)", accent = light, px = 2): string {
  const grid = ICONS[name] ?? ICONS.key;
  const h = grid.length;
  const w = grid[0].length;
  // 应用全局样式给 svg 定了 1em 宽高，这里要显式写死像素尺寸
  let svg = `<svg class="pxi" width="${w * px}" height="${h * px}" style="width:${w * px}px;height:${h * px}px" viewBox="0 0 ${w} ${h}" shape-rendering="crispEdges" aria-hidden="true">`;
  grid.forEach((row, y) => [...row].forEach((ch, x) => {
    const fill = ch === "#" ? main : ch === "+" ? light : ch === "o" ? accent : null;
    if (fill) svg += `<rect x="${x}" y="${y}" width="1" height="1" fill="${fill}"/>`;
  }));
  return `${svg}</svg>`;
}

// ---------------------------------------------------------------------------
// 格式化
// ---------------------------------------------------------------------------

const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch] ?? ch));

const fmtT = (n: number): string => n >= 1e6 ? `${(n / 1e6).toFixed(2).replace(/\.?0+$/, "")}M`
  : n >= 1e4 ? `${Math.round(n / 1e3)}K`
  : n >= 1e3 ? `${(n / 1e3).toFixed(1).replace(/\.0$/, "")}K` : String(Math.round(n));

const fmtY = (n: number): string => `¥${n.toFixed(2)}`;
const fmtUsd = (n: number): string => `$${n.toFixed(2)}`;
/** 行内跟在用量后面的人民币：窄栏里省地方——1 位小数，≥¥10 不带小数，≥¥1000 用 k */
const fmtCnyShort = (n: number): string => n >= 1000 ? `¥${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : n >= 10 ? `¥${Math.round(n)}` : n >= 1 ? `¥${n.toFixed(1)}` : `¥${n.toFixed(2)}`;
const pct = (p: number): string => `${Math.round(p)}%`;
const two = (n: number): string => String(n).padStart(2, "0");
const fmtClock = (ms: number): string => { const d = new Date(ms); return `${two(d.getHours())}:${two(d.getMinutes())}`; };
/** 重置时间：今天之内只写时分，跨天写 月/日 时:分 */
const fmtReset = (ms: number, now: number): string => {
  const d = new Date(ms);
  return d.toDateString() === new Date(now).toDateString() ? fmtClock(ms) : `${d.getMonth() + 1}/${d.getDate()} ${fmtClock(ms)}`;
};
const shortDate = (iso: string): string => iso.slice(5).replace("-", "/");
