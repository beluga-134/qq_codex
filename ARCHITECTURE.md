# OICQ（原 qq_codex / retro-messenger）架构总览

> 2026-11-14 清扫后定稿，2026-12-01 砍掉聊天假机器人后更新。Tauri 2.11 + xterm 6 + portable-pty。
> 核心原则：**纯终端模拟器**——前端只读展示终端输出，不向 PTY 写任何用户未敲入的内容；
> 会话命名等智能全部下沉到 pi 侧（扩展），shell/WSL 零侵入。
> 联系人只有两种：WSL 终端、项目文件夹（也是终端）。没有聊天、没有假人。

## 1. 分层总览

```
┌─────────────────────────── Windows 进程 ───────────────────────────┐
│  formal_2.exe (Tauri)                                              │
│  ┌────────────── WebView2 (前端, TS) ───────────────┐  ┌────────┐ │
│  │ main.ts      UI 装配/联系人/笔记/设置 (2189行⚠巨石) │  │ Rust   │ │
│  │ terminal.ts  窗格/xterm/PTY流/图片提取  (1713行)    │←→│ 后端   │ │
│  │ backend.ts   invoke 唯一通道，全类型化    (299行)   │  │ (下述) │ │
│  │ preview-mock 浏览器预览假数据（桌面版不用）          │  └───┬────┘ │
│  │ token-usage/project-store/notes/ui/state/types     │      │      │
│  └───────────────────────────────────────────────────┘      │      │
│                                                     portable-pty│
│                                                            │      │
│  wsl.exe (--cd 项目路径) ←──────────────────────────────────┘      │
└────────────────────────────────────────────────────────────────────┘
                                        │ WSL 内
                        bash → pi（auto-session-name 扩展自动命名）
                        sessions: ~/.pi/agent/sessions/<slug>/*.jsonl
```

## 2. Rust 后端（src-tauri/src/，共 ~3600 行 .rs + 381 行 .py，26 测试）

| 模块 | 行数 | 职责 |
|---|---|---|
| token_usage.rs | 1150 | 「最近」栏目 token 面板数据面：openlux 累计值差分台账（token-usage.json）、原始数据→前端结构；采集脚本经 wsl.exe 跑 python3 |
| token_usage_collector.py | 381 | 上面那个 python3 脚本的本体，`include_str!` 嵌进 exe；扫 ~/.pi/agent 会话日志 + 打 4 家接口，stdout 一行 JSON |
| chat_history.rs | 300 | 「查看聊天记录」悬浮窗的数据面：内嵌脚本经 wsl.exe 跑 python3，在 WSL 里读 pi 的会话文件；路径先挡一道（只许 ~/.pi/agent/sessions 里的 .jsonl） |
| chat_history_collector.py | 220 | 上面那个脚本的本体：`sessions [target]` 列会话（给会话文件 = 同目录兄弟；给目录 = 那个 slug 目录；不给 = 全部）、`load <path>` 把一个会话整成一轮轮「提问 → 纯回复」（思考/工具调用不要，中途解说标 final=false；只走最后一片叶子到根的活跃分支）。**只认 pi** |
| config.rs | 340 | exe 同目录 `config.json`：token 面板底色/透明度、左栏鱼缸（开关/底色/透明度/鱼数/占高比例 share）、文件打开方式 `openWith`（缺节回落旧 `open-with.json`）；缺文件生成默认一份，1.5s 轮询 mtime 热重载并广播 `config-changed`，写坏时保留上一份能用的 |
| projects.rs | 805 | 项目文件夹全链路：Windows 盘符 / UNC(\\wsl.localhost\分布版) / WSL home 相对路径的解析与规范化；OneCommander/配置化开文件夹 |
| lib.rs | 506 | 装配：Builder/生命周期、invoke_handler 命令注册表、ContactStore/PtyState 管理、项目存储热重载 watcher；另 ~400 行是 tests 模块 |
| pty.rs | 379 | PTY 会话表（HashMap<id,Session>）：open/write/resize/close；wsl.exe + WSLENV 注入；kill_all 于 Drop |
| terminal_files.rs | 320 | 终端产物文件：图片读盘/stat/导出、路径安全校验（防目录穿越） |
| contacts.rs | 178 | 自己的资料 + WSL 终端联系人（create/rename）；2026-12-01 从 chat.rs 砍掉假联系人/消息/自动回复后剩下的 |
| applog.rs | 116 | **仅 panic.log 兜底**（release 无控制台，崩溃唯一线索） |
| types.rs | 86 | 共享序列化类型 |
| notes.rs | 51 | exe 同目录 notes.json 读写 |

命令面（invoke_handler，31 个）：bootstrap / get_config / create_terminal_contact / rename_terminal_contact / set_presence / pty_* / parse_project_folder / project_store_* / notes_* / terminal 图片与文件命令 / token_usage_* / chat_history_sessions / chat_history_load。

## 3. 前端（src/，共 ~8500 行）

| 模块 | 行数 | 职责 |
|---|---|---|
| styles.css | 2766 | 全部样式；2026-12-01 加了 16 条 `/* ═══ 分节 ═══ */` 横线注释，按注释找 |
| main.ts | 2189 | UI 装配 + ~100 函数：联系人列表渲染、项目目录管理、缩放/窗口状态、各对话框。⚠ 唯一巨石（项目文件夹 UI 层 29 个函数可拆） |
| terminal.ts | 1713 | 终端子系统：workspace/pane 生命周期、分屏布局树、xterm 挂载与 fit、PTY 字节流队列、OSC 图片提取器、图片悬浮预览、AI 活动检测 |
| token-usage.ts/.css | 574 | 「最近」栏目像素风 token 面板 |
| aquarium.ts/.css | 1420 | 左栏下半部分的鱼缸（**只在「好友」页显示**，群组/最近收起、列表占满，main.ts `setTab` 调 `setAquariumWanted`）：模型照搬 cyber-aquarium（MIT）并扩种，30fps Canvas 2D，纯装饰。`#roster-body` = 联系人 + 7px 玻璃分割条 + `#aq-pane` 鱼缸，鱼缸高度 = `share`×(容器高−7px)；太矮（<8 行）/太窄（<12 格）整体收起；底色深浅自动切亮色/压深两套用色。内容：鱼 9 种（外形/配色/习性各不同，河豚会鼓、斗鱼护地盘、灯鱼群游、清道夫贴底）、水草 5 种 + 浮萍、石头/沉木（静态层离屏画一次）、陶罐/宝箱/气石/潜水员/加热棒/温度计/螺/螃蟹（字符画）、水面光束、沙面波光；鱼按像素平滑滑行，追食/跟光标够近就停住不翻面。光影/材质（12-02）：水体越深越暗、水面反光带、光束顶亮渐隐+呼吸、沙面焦散光斑、鱼/装饰落在沙上的影子、玻璃壁高光、CSS 暗角；沙面受光/沙粒、石头沉木带投影与受光面。动作（12-02）：鱼尾摆（频率跟速度）、慢起伏、巡游冲一下滑一下、掉头压扁弹开、受惊发抖；撒食有涟漪、气泡加速上升并带微光 |
| app-config.ts | 45 | `config.json` 的前端一侧：启动拉一次、监听 `config-changed` 再拉；分发到 token 面板底色和鱼缸 |
| chat-history.ts/.css | 1000 | 工具栏「查看聊天记录」的悬浮窗（XP 风小窗，可拖/可拉大小/可最大化）：读当前窗格里 pi 正在用的会话文件（pi 侧扩展经 OSC 777 报上来，`terminal.ts` 的 `registerOscHandler(777)` 记到 `pane.sessionFile`），左列 AI 回复（默认折 3 行可展开，中途解说折叠）、右列你的提问；往上翻后底栏出「回底」；自带极简 Markdown 渲染；位置大小记 localStorage。浏览器预览 `#chat-history` 自动弹出 |
| color.ts | 40 | #rrggbb→rgba、混色、亮度（面板和鱼缸共用） |
| backend.ts | 299 | 全部 Tauri invoke 的类型化包装 + IPC 结果类型；前端唯一 IPC 出口 |
| preview-mock.ts | 296 | 浏览器预览（vite dev，没 Tauri）的内存假数据：自己的资料、默认终端、项目路径解析、假终端输出、token 示例数字。桌面版不碰 |
| project-store.ts | 255 | project-folders.json 的解析/序列化/缓存 |
| notes.ts | 205 | 窗口内悬浮便签（不挤窄终端） |
| ui/state/types | 210 | toast/hover 预览、全局状态快照、类型 |

**backend.ts 是架构纪律点**：前端任何地方不允许直接 import invoke。预览假数据全在 preview-mock.ts，不混进 backend.ts。

## 4. 核心数据流

**PTY 字节流（双向）**
```
键入: xterm onData ─→ queuePanePtyWrite(串行队列) ─→ invoke pty_write
      ─→ PtySession.writer ─→ wsl.exe ─→ bash/pi
输出: pty 读线程 ─→ 事件 channel ─→ 前端 onPtyData
      ─→ xterm.write(渲染) ＋ PtyImageExtractor(OSC 图片标记→base64→悬浮/大图)
```

**项目文件夹**
```
project-folders.json ─热重载→ 前端 contact 注册
点开 → parse_project_folder_path(盘符/UNC/WSL路径解析)
     → ProjectShellTarget{distribution, wsl_path}
     → pty open: wsl.exe -d <dist> --cd <path>   （cwd 一个参数，防注入）
```

**外观配置（不用重新编译）**
```
exe 同目录 config.json ──启动读进内存──→ get_config ──→ 前端 app-config.ts
        │                                   ↓
        └─1.5s 轮询 mtime，变了就重读并 emit config-changed─→ 面板底色 / 鱼缸立即换
openWith 节只给 Rust 用（点开文件/文件夹时现读），缺节回落旧 open-with.json
```

**会话命名（pi 侧）**：裸 `pi` 启动 → 扩展 `~/.pi/agent/extensions/auto-session-name.ts`
于 session_start 检测无名 → `yyyymmdd <目录名> #N`（N=该 slug 今日会话数）→
pi 状态栏自渲染。resume/fork/已命名不碰。

**当前会话（pi 侧）**：扩展 `~/.pi/agent/extensions/qqcodex-session.ts` 只在 `TERM_PROGRAM=RetroMessenger` 时干活，session_start / turn_start 时 `pi.sessionManager.getSessionFile()` → 往终端吐 `OSC 777 ; qqcodex-session;<path>` BEL（终端看不见），qqcodex 的 xterm parser 收下来记在窗格上；没认出就退到按项目目录列。

## 5. 构建与工具链

- **家族工具链** `E:\qq_codex\.tooling\windows\`：cargo+registry / rustup / node / npm-global / portable-git（flow、pin_note、sql_viewer 共享）
- **项目内** `.tooling\windows\vs-build-tools\`（ACL 锁死搬不动，路径经 $PSScriptRoot 推导，随改名自动跟随）
- **部署** `scripts\deploy-formal2.ps1`：Windows npm 前端 → cargo fmt → cargo test →
  `cargo build --release --features custom-protocol`（⚠必须带 feature，否则连 devUrl 白屏）
  → 换 formal_2.exe → 拉起
- 版本钉死：Cargo.lock + package-lock.json；rustc 钉版可选（rust-toolchain.toml，未做）

## 6. 已知债务与守则

1. main.ts 巨石（项目文件夹 UI 层 29 个函数是下一刀；共享 20 多个模块级 `let`，硬拆要重做状态传递）
2. 前端零测试（terminal.ts 布局树纯函数可补 vitest）
3. 底部输入区（composer）在 styles.css 里整体 `display:none`，但 main.ts 里 messageInput/sendButton 那套绑定还在——要么连代码一起砍，要么把隐藏去掉
4. invoke_handler 平铺清单（加分组注释即可）
5. WebView2 UDF = %LOCALAPPDATA%\com.retro.messenger（损坏时删目录重生成）
6. 守则：ps1 必须 ASCII 或带 BOM；前端构建必须 Windows node（WSL 里 `node node_modules/typescript/bin/tsc --noEmit` 能做类型检查）；杀进程前查僵尸 cargo/rustc；改 .tooling 前确认无进程持有句柄；**exe 不进 git**（.gitignore 有 `formal*.exe` 和 `retro-messenger.exe`，历史里那 82MB 旧 blob 要清得 filter-repo）
