//! 「最近」栏目的 token 消耗面板（像素风）的数据面。
//!
//! 一次 wsl.exe 调用拿齐原始数据：内嵌的 python3 脚本在 WSL 里读 ~/.pi/agent 的 key
//! 与会话日志（按天/厂家/模型汇总 token），再打 4 家接口——openlux 走 openlux 自己的
//! 用量接口（美元累计值），官 key 各走各的：智谱 Coding Plan 配额、Kimi 余额、DeepSeek 余额。
//! Rust 这边只做两件事：openlux 累计值的差分台账（token-usage.json，exe 同目录，便携），
//! 以及把原始数据整理成前端要的结构。对 WSL 零写入。

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const HISTORY_FILE_NAME: &str = "token-usage.json";
/// 会话日志按文件的汇总缓存（exe 同目录；python 从 /mnt/<盘符>/... 读，Windows 这边写）
const SESSION_CACHE_FILE_NAME: &str = "token-usage-cache.json";
/// openlux 接口给的是美元，面板统一按这个汇率折成人民币（用户定，2026-11-30）
pub(crate) const OPENLUX_RATE: f64 = 6.8;
/// 会话日志往回扫几天（近 7 天柱状图）
const SCAN_DAYS: u32 = 7;
/// 采集最长等多久（python 里每个接口 15 秒超时，5 个接口 + 扫日志）
const COLLECT_TIMEOUT: Duration = Duration::from_secs(150);
/// 台账保留天数；更早的只留每天最后一个点
const HISTORY_KEEP_FULL_DAYS: u64 = 2;
/// Kimi / DeepSeek 余额点近 7 天全留：要看出“充值—消费”的交替，只留日末点会把充过值那天的消费算丢
const BALANCE_KEEP_FULL_DAYS: u64 = 7;
const HISTORY_KEEP_DAYS: u64 = 30;
/// 后台定时采集间隔（面板没开也记，余额时间线才连续）
const COLLECT_INTERVAL: Duration = Duration::from_secs(5 * 60);

// ---------------------------------------------------------------------------
// 前端要的结构
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct UsageTotals {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub total: u64,
    pub calls: u64,
    /// 这段用量折多少钱（美元）。只有 openlux 有：按官方价目 × 分组倍率估算；查不到价目或官 key 为 None
    pub cost_usd: Option<f64>,
    /// 估算时按的分组倍率与分组名（只在按模型那几行有意义）
    pub cost_ratio: Option<f64>,
    pub cost_group: Option<String>,
    /// 官方 key 按逐请求峰谷价算出的高峰费用（人民币）；没采用官方价目或估不出为 None
    pub peak_cny: Option<f64>,
    /// 官方 key 的空闲时段费用；Kimi 统一价记在 peak_cny，这里为 0
    pub off_peak_cny: Option<f64>,
}

impl UsageTotals {
    fn add(&mut self, other: &UsageTotals) {
        self.input += other.input;
        self.output += other.output;
        self.cache_read += other.cache_read;
        self.cache_write += other.cache_write;
        self.total += other.total;
        self.calls += other.calls;
        self.cost_usd = match (self.cost_usd, other.cost_usd) {
            (Some(left), Some(right)) => Some(left + right),
            (None, Some(right)) => Some(right),
            (left, None) => left,
        };
        self.peak_cny = match (self.peak_cny, other.peak_cny) {
            (Some(left), Some(right)) => Some(left + right),
            (None, Some(right)) => Some(right),
            (left, None) => left,
        };
        self.off_peak_cny = match (self.off_peak_cny, other.off_peak_cny) {
            (Some(left), Some(right)) => Some(left + right),
            (None, Some(right)) => Some(right),
            (left, None) => left,
        };
    }
}

impl ModelUsageRow {
    fn from_usage(model: String, usage: &UsageTotals, rate: f64) -> Self {
        let official_cny = if usage.peak_cny.is_none() && usage.off_peak_cny.is_none() {
            None
        } else {
            Some(usage.peak_cny.unwrap_or(0.0) + usage.off_peak_cny.unwrap_or(0.0))
        };
        Self {
            model,
            // OPENLUX 的费用在 cost_usd；官 key 的在峰谷字段。前者存在时优先，不能让空峰谷字段覆盖它。
            cost_cny: usage.cost_usd.map(|usd| usd * rate).or(official_cny),
            usage: usage.clone(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct ModelUsageRow {
    pub model: String,
    pub usage: UsageTotals,
    /// usage.cost_usd 折成人民币（没有估算时为 None）
    pub cost_cny: Option<f64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct QuotaWindow {
    pub label: String,
    pub current: f64,
    pub limit: f64,
    pub remaining: f64,
    pub percentage: f64,
    pub reset_at_ms: Option<u64>,
}

/// 官 key 里的一家：只放不随统计周期变的东西（配额、余额、套餐），用量在 periods 里
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct ProviderSection {
    pub id: String,
    pub name: String,
    pub quotas: Vec<QuotaWindow>,
    pub plan: Option<String>,
    pub balance_cny: Option<f64>,
    pub available: Option<bool>,
    pub error: Option<String>,
}

/// OPENLUX 卡里不随统计周期变的部分
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct OpenLuxSection {
    /// 接口给的累计消费（美元，整把 key 的，已含真实分组倍率）
    pub total_usd: Option<f64>,
    pub token_name: Option<String>,
    /// key 所在分组（subscription 接口给的，default = 自动分组）
    pub group: Option<String>,
    pub error: Option<String>,
}

/// 一个统计周期（今日 / 近 24h / 近 7 天）下的用量，面板切周期不用再采集
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct PeriodData {
    /// today | h24 | d7
    pub id: String,
    pub label: String,
    /// 全部（OPENLUX + 官方 KEY）
    pub totals: UsageTotals,
    pub lux: UsageTotals,
    pub lux_models: Vec<ModelUsageRow>,
    /// 各模型估算费用合计（人民币，本地日志 × 价目）
    pub lux_models_cost_cny: Option<f64>,
    /// 接口累计值差分出来的这段时间消费（美元）；台账不够长时为 None
    pub lux_api_usd: Option<f64>,
    /// 基准点落在周期之内（只能算“自 HH:mm 起”）
    pub lux_api_partial: bool,
    pub off: UsageTotals,
    /// 官 key 各家按模型：key = ProviderSection.id
    pub provider_models: BTreeMap<String, Vec<ModelUsageRow>>,
    /// Kimi / DeepSeek 按余额时间线差分出来的这段时间消费（元）：key = ProviderSection.id。
    /// 这两家接口只给余额，这是唯一能覆盖所有渠道（含搜索等按次接口）的口径；智谱走配额接口、OPENLUX 走累计值，不用这个
    pub balance_spent: BTreeMap<String, BalanceSpent>,
}

/// 余额差分出来的周期消费
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct BalanceSpent {
    /// 这段时间余额下降的累计（元）；台账里一个点都没有时为 None
    pub cny: Option<f64>,
    /// 基准点落在周期之内（只能算“自 since_ms 起”）
    pub partial: bool,
    pub since_ms: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct DayUsage {
    pub date: String,
    pub lux: UsageTotals,
    pub off: UsageTotals,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct TokenUsageSnapshot {
    pub updated_at_ms: u64,
    pub rate: f64,
    pub today: String,
    /// 三个周期的数据都在，面板上切 今日 / 近 24h / 近 7 天 只是换一份亮
    pub periods: Vec<PeriodData>,
    pub lux: OpenLuxSection,
    pub providers: Vec<ProviderSection>,
    pub week: Vec<DayUsage>,
    pub errors: Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RawSnapshot {
    generated_at: u64,
    today: String,
    today_start_ms: u64,
    days: BTreeMap<String, BTreeMap<String, BTreeMap<String, UsageTotals>>>,
    /// 近 24h 的小时桶：键 "YYYY-MM-DD-HH"，只有最近一天多的记录
    hours: BTreeMap<String, BTreeMap<String, BTreeMap<String, UsageTotals>>>,
    /// 近 24h 要数哪些小时桶（python 按本地时间算好）
    hours24: Vec<String>,
    zai: RawZai,
    kimi: RawKimi,
    deepseek: RawDeepseek,
    openlux: RawOpenlux,
    errors: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RawWindow {
    unit: Option<i64>,
    number: Option<i64>,
    current: Option<f64>,
    limit: Option<f64>,
    remaining: Option<f64>,
    percentage: Option<f64>,
    reset_at_ms: Option<u64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RawZai {
    level: Option<String>,
    windows: Vec<RawWindow>,
    error: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RawKimi {
    available_balance: Option<f64>,
    error: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RawDeepseek {
    is_available: Option<bool>,
    total_balance: Option<f64>,
    error: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RawOpenlux {
    total_usd: Option<f64>,
    token_name: Option<String>,
    group: Option<String>,
    error: Option<String>,
}

// ---------------------------------------------------------------------------
// openlux 差分台账
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct HistoryFile {
    version: u32,
    openlux: Vec<HistoryPoint>,
    /// Kimi / DeepSeek 每次采集时的余额（元），用来按时间线差分消费
    kimi: Vec<BalancePoint>,
    deepseek: Vec<BalancePoint>,
    /// 上一次采集的完整结果：面板刚打开时先把它亮出来，再后台刷新
    last_snapshot: Option<TokenUsageSnapshot>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
struct HistoryPoint {
    /// 采样时刻（毫秒）
    t: u64,
    /// 采样时的本地日期
    d: String,
    /// 接口给的累计消费（美元）
    u: f64,
}

/// Kimi / DeepSeek 的余额采样点：b 是接口返回的余额（元），只会被消费压低、被充值抬高
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
struct BalancePoint {
    t: u64,
    d: String,
    b: f64,
}

/// 采样点的公共字段，让裁剪能同时处理两种点
trait PointMeta {
    fn t(&self) -> u64;
    fn d(&self) -> &str;
}
impl PointMeta for HistoryPoint {
    fn t(&self) -> u64 {
        self.t
    }
    fn d(&self) -> &str {
        &self.d
    }
}
impl PointMeta for BalancePoint {
    fn t(&self) -> u64 {
        self.t
    }
    fn d(&self) -> &str {
        &self.d
    }
}

fn history_file_path() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|error| format!("无法定位可执行文件：{error}"))?;
    let directory = exe
        .parent()
        .ok_or_else(|| "无法定位可执行文件所在目录".to_string())?;
    Ok(directory.join(HISTORY_FILE_NAME))
}

/// 台账版本：1 = 采样点记接口原值（美分），2 = 美元，3 = 多了 Kimi/DeepSeek 的余额采样点。读到旧版就地把点换成美元
const HISTORY_VERSION: u32 = 3;

fn load_history() -> HistoryFile {
    let path = match history_file_path() {
        Ok(path) => path,
        Err(_) => return HistoryFile::default(),
    };
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(_) => return HistoryFile::default(),
    };
    let mut history = serde_json::from_str::<HistoryFile>(&text).unwrap_or_default();
    migrate_history(&mut history);
    history
}

/// 2026-11-30 23:20（本地）之前的采样点记的是接口原值（美分），之后的构建已经直接记美元；
/// 旧版台账换算只针对之前的点，不然后头的会被再除一次
const CENTS_BEFORE_MS: u64 = 1_796_052_000_000;

fn migrate_history(history: &mut HistoryFile) {
    if history.version >= HISTORY_VERSION {
        return;
    }
    for point in &mut history.openlux {
        if history.version < 2 && point.t < CENTS_BEFORE_MS {
            point.u /= 100.0;
        }
    }
    history.version = HISTORY_VERSION;
}

fn save_history(history: &HistoryFile) -> Result<(), String> {
    let path = history_file_path()?;
    let mut json = serde_json::to_string_pretty(history)
        .map_err(|error| format!("无法序列化 token 台账：{error}"))?;
    json.push('\n');
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|error| format!("无法写入 token 台账：{error}"))?;
    std::fs::rename(&tmp, &path).map_err(|error| format!("无法替换 token 台账：{error}"))
}

/// 从 start_ms 到现在花了多少（接口累计值差分）：以 start_ms 之前的最后一个点为基准；
/// 台账在周期之内才建的，用最早的那个点当基准并标记 partial（只能算“自 HH:mm 起”）。没有点 → None。
fn window_usd(history: &[HistoryPoint], start_ms: u64, latest: Option<f64>) -> (Option<f64>, bool) {
    let Some(latest) = latest else {
        return (None, false);
    };
    let mut before_start: Option<&HistoryPoint> = None;
    let mut earliest: Option<&HistoryPoint> = None;
    for point in history {
        if point.t < start_ms {
            if before_start.map_or(true, |current| current.t <= point.t) {
                before_start = Some(point);
            }
        }
        if earliest.map_or(true, |current| current.t > point.t) {
            earliest = Some(point);
        }
    }
    match (before_start, earliest) {
        (Some(base), _) => (Some(latest - base.u), false),
        (None, Some(base)) => (Some(latest - base.u), true),
        (None, None) => (None, false),
    }
}

/// 从 start_ms 到现在花了多少（余额时间线差分）：以 start_ms 之前的最后一个点为基准，往后只累加“余额下降”的量，
/// 余额上升当充值跳过、不抵消消费；latest 是接口刚返回的余额（可能还没进台账）。
/// 台账在周期之内才建的，用最早的点当基准并标记 partial（只能算“自 since_ms 起”）。一个点都没有 → cny 为 None。
fn window_balance(history: &[BalancePoint], start_ms: u64, latest: Option<f64>) -> BalanceSpent {
    let mut before_start: Option<&BalancePoint> = None;
    let mut earliest: Option<&BalancePoint> = None;
    for point in history {
        if point.t < start_ms && before_start.map_or(true, |current| current.t <= point.t) {
            before_start = Some(point);
        }
        if earliest.map_or(true, |current| current.t > point.t) {
            earliest = Some(point);
        }
    }
    let (base, partial) = match (before_start, earliest) {
        (Some(base), _) => (base, false),
        (None, Some(base)) => (base, true),
        (None, None) => return BalanceSpent::default(),
    };
    let mut spent = 0.0;
    let mut prev = base.b;
    let mut reached = false;
    for point in history {
        if !reached {
            if std::ptr::eq(point, base) {
                reached = true;
            }
            continue;
        }
        if point.b < prev {
            spent += prev - point.b;
        }
        prev = point.b;
    }
    if let Some(latest) = latest {
        if latest < prev {
            spent += prev - latest;
        }
    }
    BalanceSpent {
        cny: Some(spent),
        partial,
        since_ms: partial.then_some(base.t),
    }
}

/// 采样点裁剪：近 keep_full_days 天保留全部点，更早的每天只留最后一个；超过 30 天的丢掉
fn trim_points<T: PointMeta + Clone>(points: &mut Vec<T>, keep_full_days: u64, now_ms: u64) {
    let full_before = now_ms.saturating_sub(keep_full_days * 86_400_000);
    let thirty_days_ago = now_ms.saturating_sub(HISTORY_KEEP_DAYS * 86_400_000);
    let mut last_of_day: BTreeMap<String, T> = BTreeMap::new();
    let mut kept: Vec<T> = Vec::new();
    for point in points.drain(..) {
        if point.t() < thirty_days_ago {
            continue;
        }
        if point.t() >= full_before {
            kept.push(point);
            continue;
        }
        last_of_day.insert(point.d().to_string(), point);
    }
    kept.extend(last_of_day.into_values());
    kept.sort_by_key(|point| point.t());
    *points = kept;
}

/// OPENLUX 近 2 天全留；Kimi/DeepSeek 余额点近 7 天全留；更早的每天只留最后一个
fn trim_history(history: &mut HistoryFile, now_ms: u64) {
    trim_points(&mut history.openlux, HISTORY_KEEP_FULL_DAYS, now_ms);
    trim_points(&mut history.kimi, BALANCE_KEEP_FULL_DAYS, now_ms);
    trim_points(&mut history.deepseek, BALANCE_KEEP_FULL_DAYS, now_ms);
    history.version = HISTORY_VERSION;
}

// ---------------------------------------------------------------------------
// 原始数据 → 面板结构
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Bucket {
    OpenLux,
    Zai,
    Kimi,
    Deepseek,
    Other,
}

fn bucket_of(provider: &str) -> Bucket {
    match provider {
        "openlux" => Bucket::OpenLux,
        "zai-coding-cn" => Bucket::Zai,
        "moonshotai-cn" => Bucket::Kimi,
        "deepseek" => Bucket::Deepseek,
        _ => Bucket::Other,
    }
}

/// 智谱配额窗口的名字：unit 3 = 小时（5 小时窗口），unit 6 = 月（1 个月 = 本月）；其余原样写 unit×number
fn window_label(unit: Option<i64>, number: Option<i64>) -> String {
    match (unit, number) {
        (Some(3), Some(n)) => format!("{n}h 窗口"),
        (Some(3), None) => "小时窗口".to_string(),
        (Some(6), Some(1)) | (Some(6), None) => "本月".to_string(),
        (Some(6), Some(n)) => format!("{n} 个月"),
        (Some(u), Some(n)) => format!("unit{u}×{n}"),
        (Some(u), None) => format!("unit{u}"),
        (None, _) => "配额".to_string(),
    }
}

/// 近 N 天里某个厂家按模型合并（费用一并累加）
fn window_models(
    days: &BTreeMap<String, BTreeMap<String, BTreeMap<String, UsageTotals>>>,
    dates: &[String],
    provider: &str,
) -> BTreeMap<String, UsageTotals> {
    let mut merged: BTreeMap<String, UsageTotals> = BTreeMap::new();
    for date in dates {
        if let Some(models) = days.get(date).and_then(|d| d.get(provider)) {
            for (model, usage) in models {
                merged.entry(model.clone()).or_default().add(usage);
            }
        }
    }
    merged
}

fn model_rows(map: &BTreeMap<String, UsageTotals>, rate: f64) -> Vec<ModelUsageRow> {
    let mut rows: Vec<ModelUsageRow> = map
        .iter()
        .map(|(model, usage)| ModelUsageRow::from_usage(model.clone(), usage, rate))
        .collect();
    rows.sort_by(|left, right| {
        right
            .usage
            .total
            .cmp(&left.usage.total)
            .then(left.model.cmp(&right.model))
    });
    rows
}

fn day_usage(
    days: &BTreeMap<String, BTreeMap<String, BTreeMap<String, UsageTotals>>>,
    date: &str,
) -> (UsageTotals, UsageTotals) {
    let mut lux = UsageTotals::default();
    let mut off = UsageTotals::default();
    if let Some(providers) = days.get(date) {
        for (provider, models) in providers {
            let target = match bucket_of(provider) {
                Bucket::OpenLux => &mut lux,
                Bucket::Zai | Bucket::Kimi | Bucket::Deepseek => &mut off,
                Bucket::Other => continue,
            };
            for usage in models.values() {
                target.add(usage);
            }
        }
    }
    (lux, off)
}

fn build_snapshot(raw: &RawSnapshot, history: &HistoryFile) -> TokenUsageSnapshot {
    let now_ms = raw.generated_at;
    let mut snapshot = TokenUsageSnapshot {
        rate: OPENLUX_RATE,
        today: raw.today.clone(),
        ..TokenUsageSnapshot::default()
    };
    for error in raw.errors.values() {
        snapshot.errors.push(
            error
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| error.to_string()),
        );
    }

    // 近 7 天（本地会话日志），没有记录的日子补 0，方便画柱子
    let mut dates: Vec<String> = Vec::new();
    if let Ok(today) = chrono_like_date(&raw.today) {
        for offset in (0..SCAN_DAYS).rev() {
            let date = shift_date(today, -(offset as i64));
            let (lux, off) = day_usage(&raw.days, &date);
            snapshot.week.push(DayUsage {
                date: date.clone(),
                lux,
                off,
            });
            dates.push(date);
        }
    }
    if dates.is_empty() {
        dates.push(raw.today.clone());
    }

    let day_ms = 86_400_000u64;
    let today_key = dates[dates.len() - 1].clone();
    snapshot.periods = vec![
        build_period(
            "today",
            "今日",
            &[today_key],
            &[],
            raw,
            history,
            raw.today_start_ms,
        ),
        build_period(
            "h24",
            "近 24h",
            &[],
            &raw.hours24,
            raw,
            history,
            now_ms.saturating_sub(day_ms),
        ),
        build_period(
            "d7",
            "近 7 天",
            &dates,
            &[],
            raw,
            history,
            now_ms.saturating_sub(day_ms * SCAN_DAYS as u64),
        ),
    ];

    snapshot.lux.total_usd = raw.openlux.total_usd;
    snapshot.lux.token_name = raw.openlux.token_name.clone();
    snapshot.lux.group = raw.openlux.group.clone();
    snapshot.lux.error = raw.openlux.error.clone();

    snapshot.providers = vec![
        ProviderSection {
            id: "zai".into(),
            name: "智谱 GLM".into(),
            plan: raw.zai.level.clone(),
            quotas: raw
                .zai
                .windows
                .iter()
                .map(|window| QuotaWindow {
                    label: window_label(window.unit, window.number),
                    current: window.current.unwrap_or(0.0),
                    limit: window.limit.unwrap_or(0.0),
                    remaining: window.remaining.unwrap_or(0.0),
                    percentage: window.percentage.unwrap_or(0.0),
                    reset_at_ms: window.reset_at_ms,
                })
                .collect(),
            error: raw.zai.error.clone(),
            ..ProviderSection::default()
        },
        ProviderSection {
            id: "kimi".into(),
            name: "Kimi".into(),
            balance_cny: raw.kimi.available_balance,
            error: raw.kimi.error.clone(),
            ..ProviderSection::default()
        },
        ProviderSection {
            id: "deepseek".into(),
            name: "DeepSeek".into(),
            balance_cny: raw.deepseek.total_balance,
            available: raw.deepseek.is_available,
            error: raw.deepseek.error.clone(),
            ..ProviderSection::default()
        },
    ];
    snapshot
}

/// 一个周期的用量：天桶（day_keys）和小时桶（hour_keys）里该周期的记录合起来，按厂家/模型汇总；
/// OPENLUX 那段还从台账差分出接口口径的消费
fn build_period(
    id: &str,
    label: &str,
    day_keys: &[String],
    hour_keys: &[String],
    raw: &RawSnapshot,
    history: &HistoryFile,
    api_start_ms: u64,
) -> PeriodData {
    let mut period = PeriodData {
        id: id.into(),
        label: label.into(),
        ..PeriodData::default()
    };
    let lux_models = merge_maps(
        window_models(&raw.days, day_keys, "openlux"),
        window_models(&raw.hours, hour_keys, "openlux"),
    );
    if !lux_models.is_empty() {
        period.lux_models = model_rows(&lux_models, OPENLUX_RATE);
    }
    let mut cost: Option<f64> = None;
    for usage in lux_models.values() {
        period.lux.add(usage);
        if let Some(usd) = usage.cost_usd {
            cost = Some(cost.unwrap_or(0.0) + usd * OPENLUX_RATE);
        }
    }
    period.lux_models_cost_cny = cost;

    for (provider, section_id) in [
        ("zai-coding-cn", "zai"),
        ("moonshotai-cn", "kimi"),
        ("deepseek", "deepseek"),
    ] {
        let merged = merge_maps(
            window_models(&raw.days, day_keys, provider),
            window_models(&raw.hours, hour_keys, provider),
        );
        for usage in merged.values() {
            period.off.add(usage);
        }
        period
            .provider_models
            .insert(section_id.into(), model_rows(&merged, OPENLUX_RATE));
    }
    period.totals = period.lux.clone();
    period.totals.add(&period.off);

    let (usd, partial) = window_usd(&history.openlux, api_start_ms, raw.openlux.total_usd);
    period.lux_api_usd = usd.map(|value| value.max(0.0));
    period.lux_api_partial = partial;
    // Kimi / DeepSeek：余额时间线差分（所有渠道的真实消费）；智谱、OPENLUX 不走这里
    period.balance_spent.insert(
        "kimi".into(),
        window_balance(&history.kimi, api_start_ms, raw.kimi.available_balance),
    );
    period.balance_spent.insert(
        "deepseek".into(),
        window_balance(&history.deepseek, api_start_ms, raw.deepseek.total_balance),
    );
    period
}

fn merge_maps(
    mut left: BTreeMap<String, UsageTotals>,
    right: BTreeMap<String, UsageTotals>,
) -> BTreeMap<String, UsageTotals> {
    for (model, usage) in right {
        left.entry(model).or_default().add(&usage);
    }
    left
}

/// "YYYY-MM-DD" → (年, 月, 日)
fn chrono_like_date(date: &str) -> Result<(i64, u32, u32), ()> {
    let mut parts = date.splitn(3, '-');
    let year: i64 = parts.next().ok_or(())?.parse().map_err(|_| ())?;
    let month: u32 = parts.next().ok_or(())?.parse().map_err(|_| ())?;
    let day: u32 = parts.next().ok_or(())?.parse().map_err(|_| ())?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return Err(());
    }
    Ok((year, month, day))
}

/// 日期加减天数（Hinnant 的 civil/days 互转，不依赖 chrono）
fn shift_date(date: (i64, u32, u32), days: i64) -> String {
    fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
        let y = if m <= 2 { y - 1 } else { y };
        let era = if y >= 0 { y } else { y - 399 } / 400;
        let yoe = (y - era * 400) as u64;
        let mp = if m > 2 { m - 3 } else { m + 9 } as i64;
        let doy = (153 * mp + 2) / 5 + d as i64 - 1;
        let doe = yoe as i64 * 365 + yoe as i64 / 4 - yoe as i64 / 100 + doy;
        era * 146097 + doe - 719468
    }
    fn civil_from_days(z: i64) -> (i64, u32, u32) {
        let z = z + 719468;
        let era = if z >= 0 { z } else { z - 146096 } / 146097;
        let doe = (z - era * 146097) as u64;
        let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
        let y = yoe as i64 + era * 400;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
        let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
        (if m <= 2 { y + 1 } else { y }, m, d)
    }
    let (y, m, d) = civil_from_days(days_from_civil(date.0, date.1, date.2) + days);
    format!("{y:04}-{m:02}-{d:02}")
}

// ---------------------------------------------------------------------------
// 采集
// ---------------------------------------------------------------------------

#[tauri::command]
pub(crate) async fn token_usage_snapshot() -> Result<TokenUsageSnapshot, String> {
    tauri::async_runtime::spawn_blocking(collect_snapshot)
        .await
        .map_err(|error| format!("token 面板采集任务异常：{error}"))?
}

/// 上一次采集的结果（台账里存着），没有就 None；毫秒级返回，给面板先亮旧数用
#[tauri::command]
pub(crate) async fn token_usage_last() -> Result<Option<TokenUsageSnapshot>, String> {
    tauri::async_runtime::spawn_blocking(|| -> Result<Option<TokenUsageSnapshot>, String> {
        Ok(load_history().last_snapshot)
    })
    .await
    .map_err(|error| format!("token 面板读取台账任务异常：{error}"))?
}

/// 采集锁：面板刷新和后台定时采集可能同时来，不锁的话各自读台账再各自写，后写的把先写的点盖掉
static COLLECT_LOCK: Mutex<()> = Mutex::new(());

fn collect_snapshot() -> Result<TokenUsageSnapshot, String> {
    let _guard = COLLECT_LOCK.lock();
    let raw = run_collector()?;
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let mut history = load_history();
    migrate_history(&mut history);
    if let Some(total) = raw.openlux.total_usd {
        history.openlux.push(HistoryPoint {
            t: now_ms,
            d: raw.today.clone(),
            u: total,
        });
    }
    // Kimi / DeepSeek 记余额点（接口没给数就不记）
    if let Some(balance) = raw.kimi.available_balance {
        history.kimi.push(BalancePoint {
            t: now_ms,
            d: raw.today.clone(),
            b: balance,
        });
    }
    if let Some(balance) = raw.deepseek.total_balance {
        history.deepseek.push(BalancePoint {
            t: now_ms,
            d: raw.today.clone(),
            b: balance,
        });
    }
    let mut snapshot = build_snapshot(&raw, &history);
    snapshot.updated_at_ms = now_ms;
    trim_history(&mut history, now_ms);
    history.last_snapshot = Some(snapshot.clone());
    if let Err(error) = save_history(&history) {
        snapshot.errors.push(error);
    }
    Ok(snapshot)
}

/// 后台定时采集：面板没开也每 5 分钟记一次，Kimi/DeepSeek 的余额时间线才连续；启动先采一次
pub(crate) fn spawn_background_collector() {
    std::thread::Builder::new()
        .name("token-usage-collector".into())
        .spawn(|| loop {
            let _ = collect_snapshot();
            std::thread::sleep(COLLECT_INTERVAL);
        })
        .ok();
}

fn run_collector() -> Result<RawSnapshot, String> {
    let output = run_python_collector()?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(format!(
            "WSL 里的 token 采集脚本失败（退出码 {}）：{}",
            output.status.code().unwrap_or(-1),
            if detail.is_empty() {
                "没有输出"
            } else {
                &detail
            }
        ));
    }
    serde_json::from_slice::<RawSnapshot>(&output.stdout)
        .map_err(|error| format!("token 采集脚本返回的内容无法解析：{error}"))
}

struct CollectorOutput {
    status: std::process::ExitStatus,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

#[cfg(target_os = "windows")]
fn collector_command() -> Command {
    use std::os::windows::process::CommandExt;
    // 从图形界面进程拉起 wsl.exe 会闪一个黑色终端窗口，必须带上 CREATE_NO_WINDOW
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut command = Command::new("wsl.exe");
    command
        .args(["--exec", "python3", "-", &SCAN_DAYS.to_string()])
        .creation_flags(CREATE_NO_WINDOW);
    if let Some(cache) = session_cache_wsl_path() {
        command.arg(cache);
    }
    command
}

#[cfg(not(target_os = "windows"))]
fn collector_command() -> Command {
    let mut command = Command::new("python3");
    command.args(["-", &SCAN_DAYS.to_string()]);
    command
}

/// `E:\x\y` → `/mnt/e/x/y`（WSL 对 Windows 盘的 drvfs 挂载，与应用其余部分同一约定）；不在盘符上返回 None
fn windows_path_to_wsl_mount(path: &std::path::Path) -> Option<String> {
    let text = path.to_str()?;
    let bytes = text.as_bytes();
    if bytes.len() < 2 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' {
        return None;
    }
    let tail = text[2..].trim_start_matches(['\\', '/']);
    if tail.is_empty() {
        return None;
    }
    Some(format!(
        "/mnt/{}/{}",
        (bytes[0] as char).to_ascii_lowercase(),
        tail.replace('\\', "/")
    ))
}

fn session_cache_wsl_path() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    windows_path_to_wsl_mount(&exe.parent()?.join(SESSION_CACHE_FILE_NAME))
}

/// 把内嵌脚本从 stdin 喂给 python3（它读完 stdin 才开始跑，不会和读 stdout 抢管道），
/// stdout/stderr 各用一个线程收，主线程轮询等退出；到点就杀掉，别让面板卡死。
fn run_python_collector() -> Result<CollectorOutput, String> {
    let mut child = collector_command()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("无法启动 WSL 采集脚本：{error}"))?;
    {
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| "无法连接采集脚本的标准输入".to_string())?;
        stdin
            .write_all(COLLECTOR_PY.as_bytes())
            .map_err(|error| format!("无法送入采集脚本：{error}"))?;
    }
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "无法连接采集脚本的标准输出".to_string())?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| "无法连接采集脚本的错误输出".to_string())?;
    let stdout_reader = std::thread::spawn(move || read_all(&mut stdout));
    let stderr_reader = std::thread::spawn(move || read_all(&mut stderr));
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {}
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("无法等待采集脚本：{error}"));
            }
        }
        if started.elapsed() >= COLLECT_TIMEOUT {
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    let stdout_bytes = stdout_reader.join().unwrap_or_default();
    let stderr_bytes = stderr_reader.join().unwrap_or_default();
    let status = status.ok_or_else(|| "token 面板采集超时（150 秒），已放弃".to_string())?;
    Ok(CollectorOutput {
        status,
        stdout: stdout_bytes,
        stderr: stderr_bytes,
    })
}

fn read_all(reader: &mut impl std::io::Read) -> Vec<u8> {
    let mut buffer = Vec::new();
    let _ = reader.read_to_end(&mut buffer);
    buffer
}

// ---------------------------------------------------------------------------
// 在 WSL 里跑的采集脚本（python3 标准库，3.8+）。stdout 只打一行 JSON。
// 脚本本体在同目录 token_usage_collector.py，编译时嵌进来（exe 照样单文件便携）；
// 单跑调试：wsl.exe --exec python3 - 7 <cache> < token_usage_collector.py
// ---------------------------------------------------------------------------

const COLLECTOR_PY: &str = include_str!("token_usage_collector.py");

#[cfg(test)]
mod tests {
    use super::*;

    fn with_cost(mut usage: UsageTotals, usd: f64) -> UsageTotals {
        usage.cost_usd = Some(usd);
        usage
    }

    fn totals(input: u64, output: u64, total: u64, calls: u64) -> UsageTotals {
        UsageTotals {
            input,
            output,
            cache_read: total - input - output,
            cache_write: 0,
            total,
            calls,
            cost_usd: None,
            cost_ratio: None,
            cost_group: None,
            peak_cny: None,
            off_peak_cny: None,
        }
    }

    #[test]
    fn quota_window_labels_follow_zai_unit_codes() {
        assert_eq!(window_label(Some(3), Some(5)), "5h 窗口");
        assert_eq!(window_label(Some(6), Some(1)), "本月");
        assert_eq!(window_label(Some(6), Some(3)), "3 个月");
        assert_eq!(window_label(Some(9), Some(2)), "unit9×2");
        assert_eq!(window_label(None, None), "配额");
    }

    #[test]
    fn window_usd_uses_last_point_before_window_start() {
        let history = vec![
            HistoryPoint {
                t: 1_000,
                d: "2026-11-29".into(),
                u: 5000.0,
            },
            HistoryPoint {
                t: 2_000,
                d: "2026-11-29".into(),
                u: 5060.0,
            },
            HistoryPoint {
                t: 9_000,
                d: "2026-11-30".into(),
                u: 5070.0,
            },
        ];
        let (usd, partial) = window_usd(&history, 5_000, Some(5064.5));
        assert_eq!((usd, partial), (Some(4.5), false));
    }

    #[test]
    fn window_usd_falls_back_to_earliest_point_and_flags_partial() {
        let history = vec![
            HistoryPoint {
                t: 6_000,
                d: "2026-11-30".into(),
                u: 5060.0,
            },
            HistoryPoint {
                t: 7_000,
                d: "2026-11-30".into(),
                u: 5061.0,
            },
        ];
        let (usd, partial) = window_usd(&history, 5_000, Some(5064.5));
        assert_eq!((usd, partial), (Some(4.5), true));
        assert_eq!(window_usd(&[], 5_000, Some(1.0)), (None, false));
        assert_eq!(window_usd(&history, 5_000, None), (None, false));
    }

    /// (时刻, 余额) → 余额点；d 按天编号，裁剪测试靠它分天
    fn balance_points(items: &[(u64, f64)]) -> Vec<BalancePoint> {
        items
            .iter()
            .map(|(t, b)| BalancePoint {
                t: *t,
                d: (t / 86_400_000).to_string(),
                b: *b,
            })
            .collect()
    }

    #[test]
    fn window_balance_sums_only_drops_and_skips_topups() {
        // 10 → 8（花 2）→ 15（充 7）→ 13（花 2）→ 12.5（花 0.5）；latest 12 再花 0.5
        let history = balance_points(&[
            (0, 10.0),
            (1_000, 8.0),
            (2_000, 15.0),
            (3_000, 13.0),
            (4_000, 12.5),
        ]);
        let spent = window_balance(&history, 500, Some(12.0));
        assert_eq!(
            (spent.cny, spent.partial, spent.since_ms),
            (Some(5.0), false, None)
        );
    }

    #[test]
    fn window_balance_falls_back_to_earliest_point_and_flags_partial() {
        let history = balance_points(&[(1_000, 10.0), (2_000, 9.0)]);
        let spent = window_balance(&history, 0, None);
        assert_eq!(
            (spent.cny, spent.partial, spent.since_ms),
            (Some(1.0), true, Some(1_000))
        );
        assert_eq!(window_balance(&[], 0, Some(5.0)).cny, None);
    }

    #[test]
    fn window_balance_treats_topup_as_no_spend() {
        // 窗口内只充值、没消费；latest 跟最后一个点一样，不重复算
        let history = balance_points(&[(0, 10.0), (1_000, 20.0)]);
        let spent = window_balance(&history, 500, Some(20.0));
        assert_eq!((spent.cny, spent.partial), (Some(0.0), false));
    }

    #[test]
    fn balance_points_keep_seven_full_days_but_openlux_only_two() {
        let mut history = HistoryFile::default();
        let now = 100 * 86_400_000;
        let day = |t: u64| now - t * 86_400_000;
        // 8 天前同一天两个点（只留最后一个）、6/3 天前各一个（全留）、1 天前 + 今天（全留）
        history.kimi = balance_points(&[
            (day(8), 1.0),
            (day(8) + 60_000, 2.0),
            (day(6), 3.0),
            (day(3), 4.0),
            (day(1), 5.0),
            (now, 6.0),
        ]);
        trim_history(&mut history, now);
        let kept: Vec<f64> = history.kimi.iter().map(|p| p.b).collect();
        assert_eq!(kept, vec![2.0, 3.0, 4.0, 5.0, 6.0]);
        // 同样的点给 OPENLUX：3 天前的两个只留最后一个，近 2 天全留
        let hist = |t: u64, u: f64| HistoryPoint {
            t,
            d: (t / 86_400_000).to_string(),
            u,
        };
        history.openlux = vec![
            hist(day(3), 1.0),
            hist(day(3) + 60_000, 2.0),
            hist(day(1), 3.0),
            hist(now, 4.0),
        ];
        trim_history(&mut history, now);
        let kept: Vec<f64> = history.openlux.iter().map(|p| p.u).collect();
        assert_eq!(kept, vec![2.0, 3.0, 4.0]);
    }

    #[test]
    fn old_history_in_cents_is_migrated_to_usd() {
        let mut history = HistoryFile {
            version: 1,
            openlux: vec![
                HistoryPoint {
                    t: 1_000,
                    d: "2026-11-30".into(),
                    u: 5080.8262,
                },
                HistoryPoint {
                    t: CENTS_BEFORE_MS + 1,
                    d: "2026-12-01".into(),
                    u: 50.5,
                },
            ],
            last_snapshot: None,
            ..Default::default()
        };
        migrate_history(&mut history);
        assert_eq!(history.version, HISTORY_VERSION);
        assert!(
            (history.openlux[0].u - 50.808262).abs() < 1e-9,
            "旧点换算成美元"
        );
        assert!(
            (history.openlux[1].u - 50.5).abs() < 1e-9,
            "截止时间之后已经是美元的点不能再除"
        );
        migrate_history(&mut history);
        assert!(
            (history.openlux[0].u - 50.808262).abs() < 1e-9,
            "已是 v2 不能再除一次"
        );
    }

    #[test]
    fn history_keeps_recent_points_and_one_per_older_day() {
        let mut history = HistoryFile::default();
        let day = |d: &str, t: u64, u: f64| HistoryPoint { t, d: d.into(), u };
        let now = 100 * 86_400_000;
        history.openlux = vec![
            day("2026-01-01", 1_000, 1.0),
            day("2026-09-05", now - 10 * 86_400_000, 2.0),
            day("2026-09-05", now - 10 * 86_400_000 + 60_000, 3.0),
            day("2026-09-10", now - 1 * 86_400_000, 4.0),
            day("2026-09-10", now - 1 * 86_400_000 + 60_000, 5.0),
        ];
        trim_history(&mut history, now);
        let kept: Vec<(u64, f64)> = history.openlux.iter().map(|p| (p.t, p.u)).collect();
        assert_eq!(
            kept,
            vec![
                (now - 10 * 86_400_000 + 60_000, 3.0),
                (now - 1 * 86_400_000, 4.0),
                (now - 1 * 86_400_000 + 60_000, 5.0),
            ]
        );
    }

    #[test]
    fn windows_paths_map_to_wsl_drive_mounts() {
        assert_eq!(
            windows_path_to_wsl_mount(std::path::Path::new(
                r"E:\qq_codex\x\token-usage-cache.json"
            ))
            .as_deref(),
            Some("/mnt/e/qq_codex/x/token-usage-cache.json")
        );
        assert_eq!(
            windows_path_to_wsl_mount(std::path::Path::new(r"d:\a")).as_deref(),
            Some("/mnt/d/a")
        );
        assert_eq!(
            windows_path_to_wsl_mount(std::path::Path::new(r"\\wsl$\Ubuntu\home")),
            None
        );
        assert_eq!(windows_path_to_wsl_mount(std::path::Path::new("E:")), None);
    }

    #[test]
    fn shift_date_walks_month_and_year_boundaries() {
        let date = chrono_like_date("2026-11-30").unwrap();
        assert_eq!(shift_date(date, -7), "2026-11-23");
        assert_eq!(shift_date(date, 1), "2026-12-01");
        assert_eq!(shift_date((2027, 1, 1), -1), "2026-12-31");
        assert_eq!(shift_date((2024, 2, 28), 1), "2024-02-29");
        assert_eq!(shift_date((2023, 2, 28), 1), "2023-03-01");
    }

    #[test]
    fn openlux_cost_usd_is_not_hidden_by_zero_official_fields() {
        let mut usage = totals(10, 5, 25, 1);
        usage.cost_usd = Some(2.0);
        usage.peak_cny = Some(0.0);
        usage.off_peak_cny = Some(0.0);
        let row = ModelUsageRow::from_usage("claude-fable-5".into(), &usage, OPENLUX_RATE);
        assert_eq!(row.cost_cny, Some(13.6));
    }

    #[test]
    fn official_peak_and_off_peak_costs_merge_into_model_rows() {
        let mut merged: BTreeMap<String, UsageTotals> = BTreeMap::new();
        for (peak, off_peak) in [(1.25, 0.5), (2.0, 1.0)] {
            let mut usage = totals(10, 5, 25, 1);
            usage.peak_cny = Some(peak);
            usage.off_peak_cny = Some(off_peak);
            merged
                .entry("deepseek-flash".into())
                .or_default()
                .add(&usage);
        }
        merged
            .entry("unpriced-model".into())
            .or_default()
            .add(&totals(1, 1, 5, 1));
        let rows = model_rows(&merged, OPENLUX_RATE);
        assert_eq!(rows[0].model, "deepseek-flash");
        assert_eq!(rows[0].usage.peak_cny, Some(3.25));
        assert_eq!(rows[0].usage.off_peak_cny, Some(1.5));
        assert_eq!(rows[0].cost_cny, Some(4.75));
        assert_eq!(rows[1].cost_cny, None);
    }

    #[test]
    fn snapshot_groups_providers_and_merges_official_buckets() {
        let raw: RawSnapshot = serde_json::from_str(
            r#"{
              "generatedAt": 1796041200000,
              "today": "2026-11-30", "todayStartMs": 1795968000000,
              "days": {
                "2026-11-29": {"openlux": {"claude-fable-5": {"input": 10, "output": 5, "cacheRead": 100, "cacheWrite": 0, "total": 115, "calls": 1}}},
                "2026-11-30": {
                  "openlux": {"gpt-6.2-astra": {"input": 1, "output": 1, "cacheRead": 8, "cacheWrite": 0, "total": 10, "calls": 1},
                              "claude-fable-5": {"input": 2, "output": 2, "cacheRead": 16, "cacheWrite": 0, "total": 20, "calls": 2, "costUsd": 0.5}},
                  "zai-coding-cn": {"glm-5.4": {"input": 3, "output": 3, "cacheRead": 24, "cacheWrite": 0, "total": 30, "calls": 1}},
                  "moonshotai-cn": {"kimi-k3.1-pro": {"input": 1, "output": 1, "cacheRead": 8, "cacheWrite": 0, "total": 10, "calls": 1}},
                  "openai-proxy": {"gpt-6-sol": {"input": 99, "output": 99, "cacheRead": 0, "cacheWrite": 0, "total": 198, "calls": 1}}
                }
              },
              "hours": {"2026-11-30-23": {"zai-coding-cn": {"glm-5.4": {"input": 1, "output": 1, "cacheRead": 8, "cacheWrite": 0, "total": 10, "calls": 1}}}},
              "hours24": ["2026-11-30-23"],
              "zai": {"level": "max", "windows": [{"unit": 3, "number": 5, "current": 7787, "limit": 28000, "remaining": 20213, "percentage": 27, "resetAtMs": 1796035788375},
                                                   {"unit": 6, "number": 1, "current": 45699, "limit": 140000, "remaining": 94301, "percentage": 32, "resetAtMs": 1796375799999}]},
              "kimi": {"availableBalance": 39.22},
              "deepseek": {"isAvailable": false, "totalBalance": -6.30},
              "openlux": {"totalUsd": 5064.5, "tokenName": "claude", "group": "default"},
              "errors": {"sessions": "boom"}
            }"#,
        )
        .unwrap();
        let history = HistoryFile {
            version: 1,
            openlux: vec![HistoryPoint {
                t: 1_795_900_000_000,
                d: "2026-11-29".into(),
                u: 5060.0,
            }],
            last_snapshot: None,
            ..Default::default()
        };
        let snapshot = build_snapshot(&raw, &history);
        assert_eq!(snapshot.week.len(), 7);
        assert_eq!(snapshot.week[0].date, "2026-11-24");
        assert_eq!(snapshot.week[6].date, "2026-11-30");
        assert_eq!(snapshot.week[5].lux, totals(10, 5, 115, 1));
        assert_eq!(snapshot.week[6].lux, with_cost(totals(3, 3, 30, 3), 0.5));
        assert_eq!(snapshot.week[6].off, totals(4, 4, 40, 2));

        let ids: Vec<&str> = snapshot.periods.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, vec!["today", "h24", "d7"]);

        // 今日：只数今天的天桶
        let today = &snapshot.periods[0];
        // openlux 的桶带估算费用（只有 11-30 的 fable 一条 0.5 美元），官 key 的没有
        assert_eq!(today.totals, with_cost(totals(7, 7, 70, 5), 0.5));
        assert_eq!(today.lux, with_cost(totals(3, 3, 30, 3), 0.5));
        assert_eq!(today.lux_models[0].model, "claude-fable-5");
        assert_eq!(
            today.lux_models[0].usage,
            with_cost(totals(2, 2, 20, 2), 0.5)
        );
        assert_eq!(today.lux_models_cost_cny, Some(0.5 * OPENLUX_RATE));
        assert_eq!(today.provider_models["zai"][0].model, "glm-5.4");
        assert_eq!(today.lux_api_usd, Some(4.5));
        assert!(!today.lux_api_partial);

        // 近 24h：只数小时桶
        let h24 = &snapshot.periods[1];
        assert_eq!(h24.off, totals(1, 1, 10, 1));
        assert!(h24.lux_models.is_empty());
        assert_eq!(h24.lux_api_usd, Some(4.5));

        // 近 7 天：两天合起来；台账只有周期内的点，所以是“自 HH:mm 起”
        let d7 = &snapshot.periods[2];
        assert_eq!(d7.totals, with_cost(totals(17, 12, 185, 6), 0.5));
        assert_eq!(d7.off, totals(4, 4, 40, 2));
        assert_eq!(
            d7.lux_models[0].usage,
            with_cost(totals(12, 7, 135, 3), 0.5)
        );
        assert_eq!(d7.lux_models[1].model, "gpt-6.2-astra");
        assert_eq!(d7.lux_api_usd, Some(4.5));
        assert!(d7.lux_api_partial);

        assert_eq!(snapshot.lux.total_usd, Some(5064.5));
        assert_eq!(snapshot.lux.group.as_deref(), Some("default"));
        let ids: Vec<&str> = snapshot.providers.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, vec!["zai", "kimi", "deepseek"]);
        assert_eq!(snapshot.providers[0].quotas[0].label, "5h 窗口");
        assert_eq!(snapshot.providers[0].quotas[1].label, "本月");
        assert_eq!(snapshot.providers[0].plan.as_deref(), Some("max"));
        assert_eq!(snapshot.providers[1].balance_cny, Some(39.22));
        assert_eq!(snapshot.providers[2].available, Some(false));
        assert_eq!(snapshot.errors, vec!["boom".to_string()]);
    }
}
