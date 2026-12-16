# OICQ 2003 Desktop

一个使用 Rust + Tauri 2 重写的复古即时通讯风格桌面应用。界面以 OICQ 为主体，融合 MSN 的联系人信息区和 Windows XP 的窗口控件；「好友」就是 WSL 终端（`portable-pty` + xterm.js 连接 Windows `wsl.exe` 默认发行版），「群组」是项目文件夹（每个点开就是一个从该项目目录启动的终端）。没有聊天功能，也不带假联系人。

## Windows 原生运行

请在 Windows Terminal 或 `cmd.exe` 中进入项目根目录后运行以下命令。桌面版必须作为 Windows 原生进程启动，以直接使用 WebView2、Windows 图形界面和系统中文输入法；嵌入终端和 Codex 则运行在 WSL2 中。

### 系统要求

- 64 位 Windows 10 或 Windows 11
- Microsoft Edge WebView2 Runtime
- WSL2、一个默认 Linux 发行版，以及该发行版中已安装并登录的 Codex
- Visual Studio 2022 Build Tools，包含“使用 C++ 的桌面开发”和 Windows 10/11 SDK

可先用 `wsl --status` 和 `wsl -l -v` 确认默认发行版及 WSL 版本。应用不会安装或调用 Windows 版 Codex，也不会把 WSL 内的 Codex 登录信息复制到 Windows。

```batch
REM 首次安装或修复完整 Windows 开发环境；缺少 MSVC 时会请求 UAC
.\scripts\setup-windows.cmd -InstallBuildTools
```

如果系统已安装带 Windows SDK 的 MSVC Build Tools，可省略 `-InstallBuildTools`。安装脚本发现 WebView2、WSL 或 MSVC 缺失时会返回失败，不会把不完整环境报告为“ready”。

首次配置脚本会把 Windows Node、MinGit、Rust 和 Cargo 工具链放在项目的 `.tooling/` 中，并把下载缓存放在 `.cache/` 中，不依赖系统 PATH 中的 Node 或 Rust。MSVC、Windows SDK 和 WebView2 是 Windows 系统组件，即使主体安装到项目目录也会写入系统注册信息，无法作为完全免安装的便携目录使用。

仓库级 `.npmrc` 使用 npmmirror，`.cargo/config.toml` 使用 rsproxy；首次配置脚本也会为 Rustup 下载设置国内镜像。依赖版本由 `package-lock.json` 和 `src-tauri/Cargo.lock` 锁定。

所有安装包、版本、校验值、落盘目录、Windows 系统写入和安全清理方式统一记录在 [WINDOWS_INSTALLATION.md](WINDOWS_INSTALLATION.md)。

### 启动与检查

```batch
REM 启动 Windows 原生 Tauri 桌面窗口
.\start.cmd

REM 只启动浏览器预览
.\scripts\web.cmd

REM 构建前端并执行 Rust 测试、检查
.\scripts\check.cmd
```

浏览器预览地址为 `http://127.0.0.1:1420/`。桌面版的联系人状态由 Rust 管理；浏览器预览使用内存里的假数据（`src/preview-mock.ts`），不会启动 `wsl.exe` 或执行真实系统命令。

### 卡死排查

窗口"未响应"时先别关：双击 `scripts\hang-report.cmd`。它用调试器（便携版，在 `E:\qq_codex\.tooling\windows\windbg\`：`cdb.exe` 是命令行版，`windbg.exe` 是图形版）把 formal_2 每条活此刻停在哪个函数抓下来，存成 `logs\hang-report-时间.txt` 并自动打开。抓的时候只读不动程序，qqcodex 原样留在那儿。报告抬头写着负责界面的线程编号，到下面找 `Id: xxxx.yyyy` 相同的那段，它停在哪窗口就卡在哪；每个 `#` 段是一条活的调用栈，从上往下是从里到外；`formal_2!` 开头、名字里带 `retro_messenger_lib` 的是本程序自己的代码。

选择“终端”后，Windows GUI 会通过 `wsl.exe` 启动默认发行版的持久 Linux shell。`cd`、环境变量、ANSI、方向键、Tab、Ctrl+C 和交互程序会保留在同一个 PTY 中。直接输入 `codex` 会使用 WSL 发行版内已有的 Codex、`HOME`、登录状态和网络配置，不需要也不应安装 Windows 版 Codex。

窗口使用无边框原生拖动与缩放：小窗口可拖动顶部，最大化后双击顶部还原。消息输入框和终端命令输入框使用 Windows 原生中文输入法组合事件，并以 UTF-8 把确认后的文本发送到 WSL，候选词确认时不会误触发送。

左侧好友/项目功能区可通过分隔线上的折叠按钮或 Ctrl+B 折叠为窄条，折叠状态会保存在本地，为右侧 WSL 终端腾出空间。

在项目终端里运行 codex、Claude Code 或 pi 等 AI CLI 时，左侧对应的项目文件夹会显示实时状态：整行填充浅色底色并随状态脉动——黄色呼吸表示 AI 正在工作，红色闪烁表示等待审批，绿色短暂常亮表示已完成；行首竖条与文件夹角标同步显示同色。检测基于终端输出启发式，匹配失败时静默降级，不影响终端本身。

工具栏的「查看聊天记录」按钮会弹一个悬浮小窗，读的是 pi 写在 WSL 里的会话文件（`~/.pi/agent/sessions`），而不是从终端画面上猜：默认选中**这个窗格里 pi 正在用的那个会话**（pi 侧扩展 `~/.pi/agent/extensions/qqcodex-session.ts` 在会话启动时把会话文件路径经 OSC 777 报给窗口），同目录的其他 pi 会话在下拉里切；窗格里没认出 pi 时退到按项目目录列。每轮左边是 AI 的纯回复（思考、工具调用不收；中途解说折叠；默认只显示 3 行，点「展开」看全），右边是你的提问。窗口可拖、右下角可拉大小、可最大化、Esc 关闭，位置大小会记住；往上翻以后底栏出现「回底」。

## 便携配置（project-folders.json / notes.json / open-with.json）

以下文件都在 exe 同目录、不进仓库（.gitignore），拷贝 exe + 这几个 json 即可在另一台电脑带走全部数据：

- `project-folders.json`：群组与项目文件夹（见下节）
- `notes.json`：悬浮便签，按联系人/项目分键。展开或收起便签都不改变终端宽度。
- `open-with.json`：打开器配置。`openFolderWith` 配置双击项目标签的文件夹打开器；
  `openFileWith` 配置终端里点击文件路径的指定打开器——键为小写扩展名（如 `.md`）或
  `default` 兜底，值为 `{ "exe": "程序路径", "args": ["{path}"] }`（`exe` 支持相对本 exe
  目录的相对路径，`{path}` 替换为文件宿主路径，WSL 路径自动映射 UNC）；
  未命中配置时回落系统默认关联程序；文件每次点击时现读，保存即生效。
- `token-usage.json`：「最近」栏目 token 面板的采样台账（OPENLUX 接口只给累计消费，
  今日消费靠两次采样相减；里面还存着上一次的完整结果，面板一打开先亮它），删了就从下一次采样重新记。
- `token-usage-cache.json`：会话日志按文件的汇总缓存 + openlux 价目表缓存（6 小时一换），
  有了它采集从七八秒降到两秒左右；删了只是慢一次。

## 「最近」栏目 = token 消耗面板（像素风）

左侧「最近」不再列最近联系人，改成一块深底像素风面板：顶部今日 token 总量与
OPENLUX / 官方 KEY 占比；OPENLUX 卡（今日/累计消费，美元按 6.8 折人民币，按模型 token）；
官方 KEY 卡（智谱 GLM 的 5h 窗口/本月配额与重置时间、Kimi 余额、DeepSeek 余额）；近 7 天柱状图；
每 5 分钟自动刷新，也可手动点「刷新」。

- 数据来源：OPENLUX 走 `api.openlux.ai/v1/dashboard/billing/usage`（只认 key；返回的 `total_usage` 单位是**美分**，
  已含真实分组倍率）；官 key 各走各的官方接口——智谱 `open.bigmodel.cn/api/monitor/usage/quota/limit`、
  Kimi `api.moonshot.cn/v1/users/me/balance`、DeepSeek `api.deepseek.com/user/balance`。key 从 WSL 里 pi 的
  `~/.pi/agent/models.json` 与 `auth.json` 读，只在本机内存里过一遍，不落盘不打印。
- 按模型的 token 数来自本地 pi 会话日志（`~/.pi/agent/sessions`，只扫近 7 天改过的文件）；OPENLUX 每个模型
  后面跟的人民币是**估算**：token × openlux 公开价目（`/api/pricing`，$2/M × 模型倍率）× 该模型可用分组里
  最低的分组倍率（key 在 default 自动分组，接口不告诉实际走了哪个；实测 gemini-4-carbon 走的就是最低档），悬浮可见明细。
- 采集是一段内嵌在 Rust 里的 python3 脚本，通过 `wsl.exe` 跑（对 WSL 零写入）；
  代码在 `src-tauri/src/token_usage.rs` 与 `src/token-usage.ts` / `src/token-usage.css`。
- OPENLUX 的余额接口只认登录令牌，key 查不到，所以面板上显示的是累计消费而不是余额。

## 便携项目数据（project-folders.json）

左侧群组里的项目目录和项目文件夹不再绑定本机 WebView 存储，而是保存在 exe 同目录的 `project-folders.json`：

- 首次运行时自动把原有 localStorage 数据迁移进该文件，之后数据只随 exe 目录走，拷贝 exe + json 即可在另一台电脑上保留全部群组和项目。
- 文件可随时用任意编辑器修改；应用每 1.5 秒检测变更，保存后界面自动刷新生效，外部删除的项目会同时关闭对应终端会话。
- 在应用内新建、重命名、删除项目也会实时写回该文件（原子替换写入）。
- 项目目录工具栏的笔形按钮会用系统默认程序打开该文件，便于快速外部编辑。
- 文件损坏或目录只读时应用自动降级回本机存储并提示，修复后重新检测到文件即可恢复便携模式。
- 浏览器预览（非桌面版）仍使用内存/localStorage，不涉及该文件。

## 目录

- `src/`：TypeScript 界面、复古主题；`preview-mock.ts` 是浏览器预览用的假数据
- `src-tauri/`：Rust 联系人状态、Tauri commands、WSL PTY 与 Windows 桌面配置
- `project-folders.json`：可外部编辑的便携项目数据，与 exe 同目录，详见下节
- `.tooling/`：项目内的 Windows Node、MinGit、Rust、Cargo 和构建工具
- `.cache/`：npm、Cargo、Rustup 等下载与运行缓存
- `.cargo/`、`.npmrc`：项目级国内镜像配置
- `scripts/`：Windows 环境安装、启动和检查入口
