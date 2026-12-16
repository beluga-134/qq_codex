//! 「聊天记录」对话框的数据面：读 pi 写在 WSL 里的会话文件，整成一轮轮「你的提问 → 纯回复」
//! （思考、工具调用不要，中途解说标 final=false）。只认 pi。
//!
//! 一次 wsl.exe 调用拿齐：内嵌的 python3 脚本（chat_history_collector.py）从 stdin 喂进去，
//! 在 WSL 里读 ~/.pi/agent/sessions，stdout 只打一行 JSON。对 WSL 零写入。两个命令：
//! - chat_history_sessions：列会话——给某个会话文件就列它同目录的兄弟；给目录（cwd）就列那个 slug 目录；不给就全列
//! - chat_history_load：解析一个会话文件；路径只许落在 ~/.pi/agent/sessions 里（Rust 这边先挡一道，脚本里再 realpath 挡一道）
//!
//! 当前窗格在跑哪个会话，不靠猜：pi 侧扩展 ~/.pi/agent/extensions/qqcodex-session.ts 在会话启动/切换时
//! 往终端吐一条 OSC 777「qqcodex-session;<path>」，前端 xterm 的 parser 收下来记在窗格上。
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::Write;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const COLLECTOR_PY: &str = include_str!("chat_history_collector.py");
const SESSIONS_TIMEOUT: Duration = Duration::from_secs(45);
const LOAD_TIMEOUT: Duration = Duration::from_secs(90);
/// 会话文件只许在这个目录里（和脚本里的 ROOT 对应）
const ALLOWED_ROOT: &str = "/.pi/agent/sessions/";

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChatSessionMeta {
    /// 固定 "pi"
    pub cli: String,
    /// WSL 里的绝对路径
    pub path: String,
    pub id: Option<String>,
    pub cwd: Option<String>,
    /// 会话名（auto-session-name 扩展起的 `yyyymmdd <目录名> #N`）
    pub name: Option<String>,
    pub started_at: Option<i64>,
    pub updated_at: i64,
    pub size: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChatHistorySessions {
    pub home: Option<String>,
    pub sessions: Vec<ChatSessionMeta>,
    /// 目录读不了就记在这里
    pub errors: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChatMessage {
    pub text: String,
    /// Unix 毫秒
    pub at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChatAnswer {
    pub text: String,
    pub at: Option<i64>,
    /// true = 这一轮的正式回复；false = 中途解说（"我先看看…"），界面默认折起来
    pub r#final: bool,
}

impl Default for ChatAnswer {
    fn default() -> Self {
        Self {
            text: String::new(),
            at: None,
            r#final: true,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChatTurn {
    pub q: ChatMessage,
    pub answers: Vec<ChatAnswer>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChatHistorySession {
    #[serde(flatten)]
    pub meta: ChatSessionMeta,
    pub turns: Vec<ChatTurn>,
}

#[derive(Debug, Deserialize)]
struct CollectorEnvelope<T> {
    ok: bool,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    home: Option<String>,
    #[serde(default)]
    errors: Option<BTreeMap<String, String>>,
    #[serde(default)]
    sessions: Option<Vec<ChatSessionMeta>>,
    #[serde(default)]
    session: Option<T>,
}

/// 列会话：target 是会话文件 → 同目录兄弟；是目录 → 那个目录的 slug；None → 全部（近 90 天）
#[tauri::command]
pub(crate) async fn chat_history_sessions(
    target: Option<String>,
    distribution: Option<String>,
) -> Result<ChatHistorySessions, String> {
    let target = target.unwrap_or_default();
    if let Some(problem) = sessions_target_problem(&target) {
        return Err(problem);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let output = run_collector(
            &["sessions".to_string(), target],
            distribution.as_deref(),
            SESSIONS_TIMEOUT,
        )?;
        let parsed: CollectorEnvelope<ChatHistorySession> = serde_json::from_slice(&output)
            .map_err(|error| format!("聊天记录采集脚本返回的内容无法解析：{error}"))?;
        if !parsed.ok {
            return Err(parsed
                .error
                .unwrap_or_else(|| "聊天记录采集脚本失败".to_string()));
        }
        Ok(ChatHistorySessions {
            home: parsed.home,
            sessions: parsed.sessions.unwrap_or_default(),
            errors: parsed.errors.unwrap_or_default(),
        })
    })
    .await
    .map_err(|error| format!("聊天记录采集任务异常结束：{error}"))?
}

/// 解析一个会话文件
#[tauri::command]
pub(crate) async fn chat_history_load(
    path: String,
    distribution: Option<String>,
) -> Result<ChatHistorySession, String> {
    if let Some(problem) = session_path_problem(&path) {
        return Err(problem);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let output = run_collector(
            &["load".to_string(), path],
            distribution.as_deref(),
            LOAD_TIMEOUT,
        )?;
        let parsed: CollectorEnvelope<ChatHistorySession> = serde_json::from_slice(&output)
            .map_err(|error| format!("聊天记录采集脚本返回的内容无法解析：{error}"))?;
        if !parsed.ok {
            return Err(parsed
                .error
                .unwrap_or_else(|| "聊天记录采集脚本失败".to_string()));
        }
        parsed
            .session
            .ok_or_else(|| "聊天记录采集脚本没有返回会话内容".to_string())
    })
    .await
    .map_err(|error| format!("聊天记录采集任务异常结束：{error}"))?
}

/// 列会话的 target：空（全部）/ 会话文件路径 / WSL 目录；不许带 `..`、反斜杠
fn sessions_target_problem(target: &str) -> Option<String> {
    if target.is_empty() {
        return None;
    }
    if !target.starts_with('/')
        || target.contains("..")
        || target.contains('\\')
        || target.contains('\0')
    {
        return Some("会话目录必须是 WSL 里的绝对路径".to_string());
    }
    if target.ends_with(".jsonl") {
        return session_path_problem(target);
    }
    None
}

/// 路径的第一道闸：WSL 绝对路径、.jsonl、不带 `..`、落在 ~/.pi/agent/sessions 里
fn session_path_problem(path: &str) -> Option<String> {
    if !path.starts_with('/') {
        return Some("会话文件路径必须是 WSL 里的绝对路径".to_string());
    }
    if path.contains("..") || path.contains('\\') || path.contains('\0') {
        return Some("会话文件路径不合法".to_string());
    }
    if !path.ends_with(".jsonl") {
        return Some("会话文件必须是 .jsonl".to_string());
    }
    if !path.contains(ALLOWED_ROOT) {
        return Some("只允许读 ~/.pi/agent/sessions 里的会话文件".to_string());
    }
    None
}

#[cfg(target_os = "windows")]
fn collector_command(distribution: Option<&str>) -> Command {
    use std::os::windows::process::CommandExt;
    // 从图形界面进程拉起 wsl.exe 会闪一个黑色终端窗口，必须带上 CREATE_NO_WINDOW
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut command = Command::new("wsl.exe");
    if let Some(distribution) = distribution.filter(|value| !value.trim().is_empty()) {
        command.args(["--distribution", distribution]);
    }
    command
        .args(["--exec", "python3", "-"])
        .creation_flags(CREATE_NO_WINDOW);
    command
}

#[cfg(not(target_os = "windows"))]
fn collector_command(_distribution: Option<&str>) -> Command {
    let mut command = Command::new("python3");
    command.arg("-");
    command
}

/// 把内嵌脚本从 stdin 喂给 python3（它读完 stdin 才开始跑，不会和读 stdout 抢管道），
/// stdout/stderr 各用一个线程收，主线程轮询等退出；到点就杀掉，别让对话框一直转。
fn run_collector(
    args: &[String],
    distribution: Option<&str>,
    timeout: Duration,
) -> Result<Vec<u8>, String> {
    let mut child = collector_command(distribution)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("无法启动 WSL 里的聊天记录采集脚本：{error}"))?;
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
        if started.elapsed() >= timeout {
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    let stdout_bytes = stdout_reader.join().unwrap_or_default();
    let stderr_bytes = stderr_reader.join().unwrap_or_default();
    let status =
        status.ok_or_else(|| format!("聊天记录采集超时（{} 秒），已放弃", timeout.as_secs()))?;
    if !status.success() {
        let detail = String::from_utf8_lossy(&stderr_bytes).trim().to_string();
        return Err(format!(
            "WSL 里的聊天记录采集脚本失败（退出码 {}）：{}",
            status.code().unwrap_or(-1),
            if detail.is_empty() {
                "没有输出"
            } else {
                &detail
            }
        ));
    }
    Ok(stdout_bytes)
}

fn read_all(reader: &mut impl std::io::Read) -> Vec<u8> {
    let mut buffer = Vec::new();
    let _ = reader.read_to_end(&mut buffer);
    buffer
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_path_must_stay_inside_pi_sessions() {
        assert_eq!(
            session_path_problem("/home/u/.pi/agent/sessions/--mnt-e-x--/a.jsonl"),
            None
        );
        assert!(
            session_path_problem("/home/u/.codex/sessions/2026/11/03/rollout-a.jsonl").is_some()
        );
        assert!(session_path_problem("/home/u/.claude/projects/-mnt-e-x/abc.jsonl").is_some());
        assert!(session_path_problem(
            "/mnt/e/qq_codex/qq_codex/src-tauri/src/chat_history_collector.py"
        )
        .is_some());
        assert!(session_path_problem("home/u/.pi/agent/sessions/a.jsonl").is_some());
        assert!(session_path_problem("/home/u/.pi/agent/sessions/../auth.jsonl").is_some());
        assert!(session_path_problem("/home/u/.pi/agent/sessions/a.txt").is_some());
    }

    #[test]
    fn sessions_target_accepts_dir_or_session_file_only() {
        assert_eq!(sessions_target_problem(""), None);
        assert_eq!(sessions_target_problem("/mnt/e/qq_codex/qq_codex"), None);
        assert_eq!(
            sessions_target_problem("/home/u/.pi/agent/sessions/--x--/a.jsonl"),
            None
        );
        assert!(sessions_target_problem("/home/u/.codex/sessions/a.jsonl").is_some());
        assert!(sessions_target_problem("relative/path").is_some());
        assert!(sessions_target_problem("/home/u/../etc").is_some());
    }

    #[test]
    fn parses_collector_sessions_output() {
        let raw = r#"{"ok":true,"home":"/home/u","sessions":[{"cli":"pi","path":"/home/u/.pi/agent/sessions/--x--/a.jsonl","id":"i","cwd":"/x","name":"n","startedAt":1,"updatedAt":2,"size":3}],"errors":{}}"#.as_bytes();
        let parsed: CollectorEnvelope<ChatHistorySession> = serde_json::from_slice(raw).unwrap();
        assert!(parsed.ok);
        assert_eq!(parsed.sessions.unwrap()[0].name.as_deref(), Some("n"));
    }

    #[test]
    fn parses_turns_and_keeps_final_flag() {
        let raw = r#"{"ok":true,"session":{"cli":"pi","path":"/home/u/.pi/agent/sessions/--x--/a.jsonl","cwd":"/x","updatedAt":9,"turns":[{"q":{"text":"hi","at":1},"answers":[{"text":"a","at":2,"final":false},{"text":"b","at":3,"final":true},{"text":"c","at":4}]}]}}"#.as_bytes();
        let parsed: CollectorEnvelope<ChatHistorySession> = serde_json::from_slice(raw).unwrap();
        let session = parsed.session.unwrap();
        let answers = &session.turns[0].answers;
        assert!(!answers[0].r#final);
        assert!(answers[1].r#final);
        assert!(answers[2].r#final, "缺 final 字段默认当正式回复");
    }

    #[test]
    fn error_envelope_is_reported() {
        let raw = r#"{"ok":false,"error":"只允许读…"}"#.as_bytes();
        let parsed: CollectorEnvelope<ChatHistorySession> = serde_json::from_slice(raw).unwrap();
        assert!(!parsed.ok);
        assert_eq!(parsed.error.as_deref(), Some("只允许读…"));
    }
}
