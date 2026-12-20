# 变更记录

## 0.1.4 — 2026-12-20
- workspace 档的写入守卫重写为 `guard.js`（零依赖、可在 unittest 里直接 require）：判定不再按「命令里出现绝对路径」的字符串比对，而是把每条命令的**写目标还原成真实绝对路径**再比对工作区——展开 `%变量%`（`%TEMP%`、自定义变量、`%%` 转义）、按同一行里的 `cd`/`chdir`/`pushd` 推进当前目录、用 `fs.realpath` 解开 junction 与符号链接（对尚未创建的目标取其已存在祖先再拼回尾部）。
- 新守卫修掉旧实现的四个洞：`echo x > %TEMP%\a.txt` 因变量无法展开被放行；`cd .. & echo x > a.txt` 与 `cd /d C:\ & …` 绕过相对路径判断；`powershell -Command "Set-Content -Path C:\…"` 整段被引号包住时抓不到目标；`mklink /J`、`subst` 这类会改变路径含义的命令完全没有检查（现在整条拒绝）。
- 旧实现「命中写意图 + 含 `..\` 就整条拒绝」的粗暴规则改为按实际落点判断：`dir C:\ /b > list.txt`、`copy a.txt b.txt`、`del /s /q sub`、`cd sub & echo y.txt` 这类完全落在工作区内的写法不再被误拦。
- `curl -o/--output`、`certutil -urlcache`、`bitsadmin /transfer` 的保存路径单独解析；不带输出参数的 `curl`、`certutil -hashfile`、`bitsadmin /list` 视为只读放行。
- 新增 `tools/test_guard.js`：零依赖断言脚本，覆盖 44 条放行/拒绝用例（含 junction 逃逸、变量展开、大小写与引号路径、嵌套宿主、无空格重定向），`node tools/test_guard.js` 直接跑。
- 修复守卫一处重定向漏判：`>` 紧贴前一个参数（`echo hi>C:\x.txt`、`echo hi>..\esc.txt`）时旧分词抓不到重定向目标，会被当成无写意图放行；现在对未加引号的词按第一个 `>` 截断再解析。
- 新增 `tools/test_e2e_perm.js`：端到端权限验证。进程内启动 server.js 并接一个假上游（返回 terminal tool_call 的 SSE），断言 `/api/chat → terminal 工具 → guard 拦截` 整条链路，10 条用例全绿（workspace / readonly / full 三档；请求需带 `x-token`）。
- server.js 删掉旧的 `hasWriteIntent` / `extractAbsPaths` / `isPathInsideWorkspace` / `WRITE_KEYWORDS` 死代码，`buildSystemPrompt` 里 workspace 档的说明同步更新。
- **AppContainer 沙箱默认禁用**：实验确认 `cmd` 起在 AppContainer 下会丢失目录枚举能力（`dir` 一律 Access denied，授权目录也一样），不适合做终端的默认执行环境。`lib/sandbox.js` 连同 `tools/acbox.*` / `tools/ac_probe*.ps1` 作为实验记录保留，`server.js` 只有 `AITERMINAL_SANDBOX=1` 时才尝试调用；**日常写入隔离完全由 `guard.js` 承担**（它本身就是完整可用的拦截层，不依赖内核沙箱），这是现在的默认行为。
- 沙箱（实验性、需 `AITERMINAL_SANDBOX=1` 显式开启）落地需要三项环境前提，`-i` 会自动补齐：工作区给包 SID `(OI)(CI)F`、盘根给 `(RX)`、工作区强制标签设为 **Low**。开启后仍有目录枚举限制，只用于验证内核隔离可行性，不建议日常使用。

## 0.1.3 — 2026-12-20
- 开源版不预置任何供应商与密钥：全新环境首次打开没有任何供应商，请在「设置 → 模型」里新增供应商，填入自己的接口地址与 API Key
- 左侧栏拆成「会话 / 终端」两页：终端页是一个常驻的 cmd 会话，命令回车即发、输出经 SSE 实时回来；↑↓ 翻历史、Ctrl+L 清屏、右上 ↻ 重启、清空本页
- 后端新增 `/api/term`：一个持久 `cmd.exe` 子进程，每条命令后回传退出码与当前目录；工作区切换时（只要你在终端里没手动 `cd` 过）自动跟随
- 中文命令能正常执行：Node 只带 GBK 解码器没有编码器，这里用内置解码器反推一张 GBK 编码表，把输入转成系统代码页再写进管道，避免 `chcp 65001` 在管道下卡死
- 设置弹窗左侧改为分类导航：**通用**（语言 / 外观 / 字号大小）、**模型**（供应商 + 模型列表）、**工具**（terminal 的用途描述 + 命令超时、单流输出上限）；原来塞在表单底部的终端设置独立成「工具」页，弹窗改固定高度，切分类不跳
- 「通用」页三项：
  - **语言**：简体中文 / 繁體中文 / 日本語 / English (UK) 四种界面语言；选项里每种语言都显示自己的名字，选完在设置窗里即时预览，保存后写入配置文件，刷新仍生效
  - **外观**：浅色 / 深色 / 跟随系统；跟随系统时随 Windows 深浅色变化实时切换
  - **字号大小**：12–20 px，仅影响会话内容（正文、代码、表格、思考过程等同步缩放），侧栏、输入框、按钮等界面字号不变
- 外观与字号在设置窗口里改完立即预览，点「保存并关闭」才写入本机配置文件并记住；不改直接关闭会恢复原样
- 新增完整的浅色主题样式：侧栏、聊天区、输入框、终端页、设置弹窗、欢迎页、文件卡片与工具输出都有对应浅色配色
- 侧栏宽度可拖拽（190–560px），拖过之后记住；地址栏带 `#terminal` 可直接打开终端页
- 界面文本全部抽到 `public/i18n.js`（约 150 个键）：静态文案挂在 `data-i18n` / `data-i18n-title` / `data-i18n-ph` / `data-i18n-aria` 属性上，动态文案走 `t(key, vars)`；缺键自动回落中文，服务端把 `zh` / `zh-hant` / `jp` / `en-us` 等别名统一归一为 `zh-CN` / `zh-TW` / `ja` / `en-GB`，未知值回落 `zh-CN`

## 0.1.2 — 2026-12-20
- 修 workspace 档权限缺口：terminal 命令内容此前零检查，`echo x > D:\某处\a.txt` 这类工作区外写入能直接落盘。现在该档会识别写意图（`>` 重定向、del/rd/ren/move/copy/xcopy/robocopy/md，以及 powershell、curl -o、certutil -urlcache、bitsadmin 等可写宿主），提取命令里的绝对路径，任一路径越出工作区即拦截；含 `..\` 的写命令按路径逃逸保守拒绝。full 档不受影响，readonly 档白名单照旧。
- 终端单流输出上限默认 120000 字节

- 聊天回复按 Markdown 渲染：粗体、斜体、行内代码、标题、列表、表格、引用、链接、代码块；渲染前先转义 HTML，链接只放行 http/https，防止注入
- 流式渲染性能优化：回答逐字到达期间用 rAF 合帧只写纯文本，回答结束后才渲染一次 Markdown，长回答不再越流越卡
- 修复设置弹窗因 display:flex 覆盖 dialog 关闭态导致的「入场就显示、点关闭无效」；弹窗固定视口居中，打开时锁定背景页面滚动、内容自动回顶

## 0.1.1 — 2026-12-20

工具层收成两个工具，围绕一条真实命令行：

- **`terminal` 取代 read_file / write_file / list_directory / run_command**：直接跑 cmd 命令，读写文件、跑脚本都用它；工作目录固定在工作区
- 命令超时（默认 120000 毫秒）与单流输出上限（默认 120000 字节）可在设置里调；输出超限自动转存到临时文件，并把路径告诉模型
- 子进程用 shell 模式启动，`node -e "..."` / 带引号路径不再因参数转义静默失败；超时与“停止”用 taskkill /T 连子孙进程一起清
- `readonly` 档改为命令白名单（dir/type/findstr 等），拒绝 `>`、`|` 等重定向与管道
- 设置窗口新增「终端工具」一栏，对话框改为固定页脚 + 内部滚动，小屏不再看不到「保存并关闭」
## 0.1.0 — 2026-12-19

首个公开预览 / 分享版本：接口与配置结构可能继续调整，请勿当作稳定版依赖。

- 单文件服务端 `server.js`，只用 Node.js 自带模块
- OpenAI 兼容接口：Base URL + API Key + 多模型
- 三档权限：`readonly` / `workspace` / `full`
- 工作区与会话管理，聊天记录存本机 `sessions.json`
- 文件卡片：在线预览（Markdown 排版）或交给系统默认程序打开
- 图片输入（自动压缩）、回答中断超时保护
- 只监听 `127.0.0.1`，带一次性 CSRF 令牌
