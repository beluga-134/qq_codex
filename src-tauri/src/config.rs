//! exe 同目录 `config.json`：不用重新编译就能改的东西都放这里。
//!
//! | 节 | 内容 |
//! |---|---|
//! | `tokenPanel` | 左侧 token 面板的底色 + 透明度 |
//! | `aquarium` | 左栏下半部分的鱼缸：开关、底色、透明度、鱼数、占高比例 `share`、要不要螺/螃蟹 |
//! | `openWith` | 文件/文件夹打开方式（原来在 `open-with.json`；这一节缺失或为空时回落读旧文件） |
//! | `cornerView` | 左栏下半部分展示窗口要加载的外置场景脚本（相对 exe 目录的 `.js` ES Module，文件改动自动重载） |
//!
//! 改完保存即生效：后台线程每 1.5s 看一次文件大小/修改时间，变了就重新读进内存并广播 `config-changed`。
//! 文件不存在时按默认值生成一份（`openWith` 从旧 `open-with.json` 原样搬进来，旧文件不动）。
//! 文件写坏时保留上一份能用的配置，错误文本通过 `get_config` 交给前端提示。

use crate::projects::FolderOpenerConfig;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, SystemTime};
use tauri::Emitter;

pub(crate) const CONFIG_FILE_NAME: &str = "config.json";
pub(crate) const CONFIG_POLL_INTERVAL_MS: u64 = 1_500;
pub(crate) const CONFIG_CHANGED_EVENT: &str = "config-changed";

/// 一块底色：CSS 十六进制颜色（`#rrggbb`，# 可省）+ 不透明度（1 = 完全不透明）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct SurfaceStyle {
    pub background: String,
    pub opacity: f32,
}

impl Default for SurfaceStyle {
    fn default() -> Self {
        // 现在像素面板的底色
        Self {
            background: "#111425".to_string(),
            opacity: 1.0,
        }
    }
}

impl SurfaceStyle {
    /// 透明度夹到 0~1；颜色不是十六进制就退回默认色，免得手滑写成整块黑/透明
    fn sanitized(&self) -> Self {
        let background = if is_hex_color(&self.background) {
            let text = self.background.trim();
            if text.starts_with('#') {
                text.to_string()
            } else {
                format!("#{text}")
            }
        } else {
            Self::default().background
        };
        Self {
            background,
            opacity: clamp01(self.opacity),
        }
    }
}

/// 标题栏鱼缸
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct AquariumConfig {
    pub enabled: bool,
    pub background: String,
    pub opacity: f32,
    /// 1~8
    pub fish_count: u8,
    /// 鱼缸占左栏列表区的高度比例，0.1~0.9（0.5 = 联系人和鱼缸各一半）
    pub share: f32,
    /// 要不要螺（沿沙面爬的那只）
    pub snail: bool,
    /// 要不要螃蟹
    pub crab: bool,
}

impl Default for AquariumConfig {
    fn default() -> Self {
        // 夜晶同款深底：鱼用原版亮色 + 辉光。不要浅绿。
        Self {
            enabled: true,
            background: "#0d1020".to_string(),
            opacity: 0.92,
            fish_count: 3,
            share: 0.5,
            snail: false,
            crab: true,
        }
    }
}

impl AquariumConfig {
    fn sanitized(&self) -> Self {
        let style = SurfaceStyle {
            background: self.background.clone(),
            opacity: self.opacity,
        }
        .sanitized();
        Self {
            enabled: self.enabled,
            background: style.background,
            opacity: style.opacity,
            fish_count: self.fish_count.clamp(1, 8),
            share: if self.share.is_finite() {
                self.share.clamp(0.1, 0.9)
            } else {
                0.5
            },
            snail: self.snail,
            crab: self.crab,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct AppConfig {
    pub token_panel: SurfaceStyle,
    pub aquarium: AquariumConfig,
    /// `None`（没写这一节）= 回落读旧 `open-with.json`
    #[serde(skip_serializing_if = "Option::is_none")]
    pub open_with: Option<FolderOpenerConfig>,
    pub corner_view: CornerViewConfig,
}

/// 左栏下半部分展示窗口：加载 exe 目录下的外置场景脚本，不重编就能换。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct CornerViewConfig {
    /// 相对 exe 目录的脚本路径（正反斜杠都行），必须是 `.js`/`.mjs` 的浏览器原生 ES Module；空 = 用内置鱼缸
    pub script: String,
    /// 文件改动后是否自动重载（改坏了保留上一个能用的）
    pub auto_reload: bool,
}

impl Default for CornerViewConfig {
    fn default() -> Self {
        Self {
            script: "corner_view/stage.js".to_string(),
            auto_reload: true,
        }
    }
}

impl AppConfig {
    fn sanitized(&self) -> Self {
        Self {
            token_panel: self.token_panel.sanitized(),
            aquarium: self.aquarium.sanitized(),
            open_with: self.open_with.clone(),
            corner_view: CornerViewConfig {
                script: sanitize_relative_script(&self.corner_view.script),
                auto_reload: self.corner_view.auto_reload,
            },
        }
    }
}

/// 脚本路径清洗：统一成正斜杠、去掉开头的 `./` 和 `..`，只认 `.js` / `.mjs`；不合格就回默认
fn sanitize_relative_script(raw: &str) -> String {
    let text = raw.trim().replace('\\', "/");
    let text = text.trim_start_matches("./");
    let ok = !text.is_empty()
        && !text.starts_with('/')
        && !text.contains("://")
        && !text.split('/').any(|part| part == "..")
        && (text.ends_with(".js") || text.ends_with(".mjs"));
    if ok {
        text.to_string()
    } else {
        CornerViewConfig::default().script
    }
}

/// exe 同目录下的场景脚本绝对路径
pub(crate) fn corner_view_script_path(config: &AppConfig) -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|error| format!("无法定位可执行文件：{error}"))?;
    let directory = exe
        .parent()
        .ok_or_else(|| "无法定位可执行文件所在目录".to_string())?;
    Ok(directory.join(
        config
            .corner_view
            .script
            .replace('/', &std::path::MAIN_SEPARATOR.to_string()),
    ))
}

/// `get_config` 的返回
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConfigResponse {
    pub config: AppConfig,
    pub path: String,
    /// 文件缺失/写坏时的说明；正常为 `None`
    pub error: Option<String>,
}

/// 内存里的现行配置 + 最近一次读文件的错误
#[derive(Debug, Default)]
pub(crate) struct ConfigState {
    pub config: AppConfig,
    pub error: Option<String>,
}

fn clamp01(value: f32) -> f32 {
    if value.is_finite() {
        value.clamp(0.0, 1.0)
    } else {
        1.0
    }
}

pub(crate) fn is_hex_color(text: &str) -> bool {
    let digits = text.trim().trim_start_matches('#');
    matches!(digits.len(), 3 | 6 | 8) && digits.chars().all(|ch| ch.is_ascii_hexdigit())
}

pub(crate) fn config_file_path() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|error| format!("无法定位可执行文件：{error}"))?;
    let directory = exe
        .parent()
        .ok_or_else(|| "无法定位可执行文件所在目录".to_string())?;
    Ok(directory.join(CONFIG_FILE_NAME))
}

pub(crate) fn file_signature(path: &Path) -> Option<(u64, Option<SystemTime>)> {
    let metadata = std::fs::metadata(path).ok()?;
    Some((metadata.len(), metadata.modified().ok()))
}

pub(crate) fn parse_config(raw: &str) -> Result<AppConfig, String> {
    serde_json::from_str::<AppConfig>(raw.trim_start_matches('\u{FEFF}'))
        .map(|config| config.sanitized())
        .map_err(|error| format!("config.json 格式无效：{error}"))
}

/// 读文件；`Ok(None)` = 文件不存在
pub(crate) fn read_config_file() -> Result<Option<AppConfig>, String> {
    let path = config_file_path()?;
    match std::fs::read_to_string(&path) {
        Ok(raw) => parse_config(&raw).map(Some),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("无法读取 config.json：{error}")),
    }
}

/// 启动时用：文件不在就生成一份默认的（`openWith` 从旧 `open-with.json` 搬进来）
pub(crate) fn ensure_default_config_file() -> Result<PathBuf, String> {
    let path = config_file_path()?;
    if path.is_file() {
        return Ok(path);
    }
    let mut config = AppConfig::default();
    if let Some(raw) = crate::projects::folder_opener_config_path()
        .and_then(|path| std::fs::read_to_string(path).ok())
    {
        match serde_json::from_str::<FolderOpenerConfig>(raw.trim_start_matches('\u{FEFF}')) {
            Ok(open_with) => config.open_with = Some(open_with),
            Err(error) => eprintln!("open-with.json 读不懂，config.json 里 openWith 留空：{error}"),
        }
    }
    write_config_file(&path, &config)?;
    Ok(path)
}

fn write_config_file(path: &Path, config: &AppConfig) -> Result<(), String> {
    let mut json =
        serde_json::to_string_pretty(config).map_err(|error| format!("无法序列化配置：{error}"))?;
    json.push('\n');
    let temp_path = path.with_extension("json.tmp");
    std::fs::write(&temp_path, json).map_err(|error| format!("无法写入配置文件：{error}"))?;
    std::fs::rename(&temp_path, path).map_err(|error| format!("无法更新配置文件：{error}"))?;
    Ok(())
}

/// 把一次读文件的结果落进状态；返回是否需要广播。写坏时保留上一份能用的配置，只记错误
pub(crate) fn apply_read_result(
    state: &mut ConfigState,
    result: Result<Option<AppConfig>, String>,
) -> bool {
    match result {
        Ok(Some(config)) => {
            let changed = state.config != config || state.error.is_some();
            state.config = config;
            state.error = None;
            changed
        }
        Ok(None) => {
            // 文件被删了：回默认值
            let changed = state.config != AppConfig::default() || state.error.is_some();
            state.config = AppConfig::default();
            state.error = None;
            changed
        }
        Err(error) => {
            let changed = state.error.as_deref() != Some(error.as_str());
            state.error = Some(error);
            changed
        }
    }
}

pub(crate) fn reload_into(state: &mut ConfigState) -> bool {
    apply_read_result(state, read_config_file())
}

pub(crate) fn spawn_config_watcher(app: tauri::AppHandle) {
    thread::spawn(move || {
        use tauri::Manager;
        type Sig = Option<(u64, Option<SystemTime>)>;
        // 盯两个文件：config.json 自己，以及它指向的场景脚本（换脚本/改脚本都要重载）
        let mut last_config: Option<Sig> = None;
        let mut last_script: Option<Sig> = None;
        loop {
            thread::sleep(Duration::from_millis(CONFIG_POLL_INTERVAL_MS));
            let state = app.state::<Mutex<ConfigState>>();
            let config_sig = config_file_path()
                .ok()
                .and_then(|path| file_signature(&path));
            let script_sig = {
                let Ok(guard) = state.lock() else { continue };
                corner_view_script_path(&guard.config)
                    .ok()
                    .and_then(|path| file_signature(&path))
            };
            let config_changed = last_config.is_some_and(|previous| previous != config_sig);
            let script_changed = last_script.is_some_and(|previous| previous != script_sig);
            last_config = Some(config_sig);
            last_script = Some(script_sig);
            if !config_changed && !script_changed {
                continue;
            }
            // config.json 变了才重新读进内存；只是脚本改了则配置不动，仅广播让前端重读脚本
            let mut broadcast = false;
            if config_changed {
                let Ok(mut guard) = state.lock() else {
                    continue;
                };
                broadcast = reload_into(&mut guard);
            }
            if broadcast || script_changed {
                if let Err(error) = app.emit(CONFIG_CHANGED_EVENT, ()) {
                    eprintln!("无法广播配置变更：{error}");
                }
            }
        }
    });
}

#[tauri::command]
pub(crate) fn get_config(
    state: tauri::State<'_, Mutex<ConfigState>>,
) -> Result<ConfigResponse, String> {
    let (config, error) = {
        let guard = state
            .lock()
            .map_err(|_| "配置状态被占用，稍后再试".to_string())?;
        (guard.config.clone(), guard.error.clone())
    };
    Ok(ConfigResponse {
        config,
        path: config_file_path()?.to_string_lossy().into_owned(),
        error,
    })
}

/// `read_corner_view_script` 的返回
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CornerViewScriptResponse {
    /// `data:text/javascript;base64,...`，直接给前端 `import()`；`None` = 文件不存在/不可用（前端回落到内置鱼缸）
    pub url: Option<String>,
    /// 脚本绝对路径（提示用）
    pub path: String,
    /// 文件修改时间（Unix 毫秒），前端据此判断要不要重读；`None` = 文件不存在
    pub modified: Option<u128>,
    /// 文件读取/校验失败的说明；正常为 `None`
    pub error: Option<String>,
}

fn corner_view_base64(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let triple = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(TABLE[(triple >> 18) as usize & 63] as char);
        out.push(TABLE[(triple >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            TABLE[(triple >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[triple as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

/// 读 exe 目录下 `cornerView.script` 指向的场景脚本，转成 data URL 供前端 `import()`。
/// 前端在挂载/配置变更/文件轮询发现改动时调。
#[tauri::command]
pub(crate) fn read_corner_view_script(
    state: tauri::State<'_, Mutex<ConfigState>>,
) -> Result<CornerViewScriptResponse, String> {
    let config = {
        let guard = state
            .lock()
            .map_err(|_| "配置状态被占用，稍后再试".to_string())?;
        guard.config.clone()
    };
    let path = corner_view_script_path(&config)?;
    let path_text = path.to_string_lossy().into_owned();
    let modified = std::fs::metadata(&path)
        .ok()
        .and_then(|meta| meta.modified().ok())
        .and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|delta| delta.as_millis());
    let read = std::fs::read(&path);
    let mut response = match read {
        Ok(bytes) => {
            // 体积上限 4MB：场景脚本不该比这更大，防手滑指向大文件把 WebView 噎死
            if bytes.len() > 4 * 1024 * 1024 {
                CornerViewScriptResponse {
                    url: None,
                    path: path_text,
                    modified,
                    error: Some("场景脚本超过 4MB，已拒绝加载".to_string()),
                }
            } else if bytes.iter().any(|&b| b == 0) {
                CornerViewScriptResponse {
                    url: None,
                    path: path_text,
                    modified,
                    error: Some("场景脚本不是文本文件".to_string()),
                }
            } else {
                CornerViewScriptResponse {
                    url: Some(format!(
                        "data:text/javascript;base64,{}",
                        corner_view_base64(&bytes)
                    )),
                    path: path_text,
                    modified,
                    error: None,
                }
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => CornerViewScriptResponse {
            url: None,
            path: path_text,
            modified: None,
            error: None,
        },
        Err(error) => CornerViewScriptResponse {
            url: None,
            path: path_text,
            modified,
            error: Some(format!("无法读取场景脚本：{error}")),
        },
    };
    response.modified = modified;
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_sections_fill_defaults_and_unknown_keys_are_ignored() {
        let config =
            parse_config(r##"{"tokenPanel":{"background":"#abcdef"},"whatever":1}"##).unwrap();
        assert_eq!(config.token_panel.background, "#abcdef");
        assert_eq!(config.token_panel.opacity, 1.0);
        assert_eq!(config.aquarium, AquariumConfig::default());
        assert!(config.open_with.is_none());
    }

    #[test]
    fn values_are_sanitized() {
        let config = parse_config(
            r##"{"tokenPanel":{"background":"red","opacity":7},"aquarium":{"fishCount":99,"background":"abc","opacity":-1}}"##,
        )
        .unwrap();
        // 非十六进制颜色 → 默认色；透明度夹到 0~1；鱼数夹到 1~8
        assert_eq!(
            config.token_panel.background,
            SurfaceStyle::default().background
        );
        assert_eq!(config.token_panel.opacity, 1.0);
        assert_eq!(config.aquarium.fish_count, 8);
        assert_eq!(config.aquarium.background, "#abc");
        assert_eq!(config.aquarium.opacity, 0.0);
        // share 缺省 0.5；越界夹到 0.1~0.9
        assert_eq!(config.aquarium.share, 0.5);
        let config = parse_config(r##"{"aquarium":{"share":3}}"##).unwrap();
        assert_eq!(config.aquarium.share, 0.9);
    }

    #[test]
    fn open_with_section_migrates_from_legacy_file_shape() {
        let config = parse_config(
            r##"{"openWith":{"openFolderWith":{"exe":"C:\\x\\y.exe"},"openFileWith":{".md":{"exe":"C:\\e.exe","args":["{path}"]}}}}"##,
        )
        .unwrap();
        let open_with = config.open_with.expect("openWith 应被解析");
        assert!(open_with.open_folder_with.is_some());
        let table = open_with.open_file_with.expect("openFileWith 应被解析");
        assert_eq!(table.len(), 1);
        assert!(table.contains_key(".md"));
    }

    #[test]
    fn broken_file_reports_error_instead_of_panicking() {
        let error = parse_config("{ not json").unwrap_err();
        assert!(error.contains("config.json"));
        let error = parse_config(r##"{"aquarium":{"opacity":"high"}}"##).unwrap_err();
        assert!(error.contains("config.json"));
    }

    #[test]
    fn corner_view_script_is_sanitized_and_defaults_to_corner_view_dir() {
        let config =
            parse_config(r##"{"cornerView":{"script":".\\\\corner_view\\\\my-scene.ts"}}"##)
                .unwrap();
        // .ts 浏览器不认 → 回默认
        assert_eq!(config.corner_view.script, "corner_view/stage.js");
        assert!(config.corner_view.auto_reload);
        let config =
            parse_config(r##"{"cornerView":{"script":"./sub/scene.mjs","autoReload":false}}"##)
                .unwrap();
        assert_eq!(config.corner_view.script, "sub/scene.mjs");
        assert!(!config.corner_view.auto_reload);
        let config = parse_config(r##"{"cornerView":{"script":"../../x.js"}}"##).unwrap();
        assert_eq!(config.corner_view.script, "corner_view/stage.js");
        let config = parse_config(r##"{"cornerView":{"script":"https://a/b.js"}}"##).unwrap();
        assert_eq!(config.corner_view.script, "corner_view/stage.js");
        // 没写这一节 = 默认
        let config = parse_config("{}").unwrap();
        assert_eq!(config.corner_view, CornerViewConfig::default());
    }

    #[test]
    fn default_file_round_trips_and_carries_legacy_open_with() {
        let dir = std::env::temp_dir().join(format!("oicq-config-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.json");
        let mut config = AppConfig::default();
        config.open_with =
            Some(serde_json::from_str(r##"{"openFolderWith":{"exe":"C:\\x\\y.exe"}}"##).unwrap());
        write_config_file(&path, &config).unwrap();
        let raw = std::fs::read_to_string(&path).unwrap();
        let back = parse_config(&raw).unwrap();
        assert_eq!(back, config.sanitized());
        assert!(raw.contains("\"openWith\""));
        assert!(raw.contains("\"fishCount\": 3"));
        assert!(raw.contains("\"crab\": true"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reload_keeps_last_good_config_when_file_breaks() {
        let mut state = ConfigState::default();
        state.config.aquarium.fish_count = 5;
        let before = state.config.clone();
        // 写坏 → 配置不变、记错误、要广播（让前端提示）
        assert!(apply_read_result(&mut state, Err("坏了".to_string())));
        assert_eq!(state.config, before);
        assert_eq!(state.error.as_deref(), Some("坏了"));
        // 同一个错误再读一次 → 不重复广播
        assert!(!apply_read_result(&mut state, Err("坏了".to_string())));
        // 修好了 → 换新配置、清错误
        assert!(apply_read_result(
            &mut state,
            Ok(Some(AppConfig::default()))
        ));
        assert_eq!(state.config, AppConfig::default());
        assert!(state.error.is_none());
        // 文件被删 → 回默认值；内容没变就不广播
        assert!(!apply_read_result(&mut state, Ok(None)));
        // 读出来和现行一样 → 不广播
        state.config.aquarium.fish_count = 5;
        assert!(apply_read_result(
            &mut state,
            Ok(Some(AppConfig::default()))
        ));
        assert!(!apply_read_result(
            &mut state,
            Ok(Some(AppConfig::default()))
        ));
    }
}
