# Triad Studio

[English](README.en.md) · [安装指南](docs/install.md) · [第一条对话](docs/usage.md) · [权限与数据](docs/privacy.md) · [故障排查](docs/troubleshooting.md)

**三个模型，一个工作台。** 规划者理解需求并分工，顾问帮你判断设计和架构取舍，执行者在本地项目里改代码、跑检查。新安装默认由 Codex 规划、Claude 提建议、Gemini 执行，也可以切回经典分工（Gemini 规划、Claude 提建议、Codex 执行）。每个项目的对话、命令和结果都在同一个窗口里。

![Triad Studio 官网与交互示例，使用虚构的作品集项目演示三模型协作](docs/images/overview.png)

## 试一个日常任务

> 我想把作品集首页做得像本摄影杂志。大图要有冲击力，也要让人知道下面还有作品。先帮我想清楚布局，再动手改，最后检查一下图片路径和导航。

规划者根据请求选择处理方式。它可以直接回答、单独请顾问给建议、安排执行者执行，或先评审再实现。最后一种路径还会把执行报告交回规划者复核。你可以继续补充要求、查看命令或停止正在执行的任务。

## 角色分工

工作台有三个角色：**规划者**理解需求、分工和验收，**顾问**只读给建议，**执行者**改文件和运行检查。在「设置 → 角色分工」里切换预设，或为每个角色选择调用方式（Codex CLI 或 agy）、模型、思考程度和执行者权限。

| 预设 | 规划者 | 顾问 | 执行者 |
| --- | --- | --- | --- |
| Codex 主导（新安装默认） | Codex | Claude（agy） | Gemini（agy） |
| 经典 | Gemini（agy） | Claude（agy） | Codex |
| 自定义 | 任选 | 任选 | 任选 |

已有的配置文件里没有角色设置时，继续按经典分工运行，不会被自动改写。角色设置无效时，工作台临时改用 Codex 主导，并在顶部和设置里提示原因。

**当前限制**

- 通过 agy 执行时只能编辑文件，终端命令会被自动拒绝，因此不会运行测试或构建。被拒绝的操作记入任务，任务列表标记「待核对」，验收也会看到这些记录。
- 项目放在 `~/Documents/Triad Studio/` 以外时，agy 可能拒绝写文件，任务同样标记「待核对」。
- agy 执行输出（stream-json）的解析基于一次真实探测和测试用的模拟 CLI，工具名称可能不全。
- Codex 主导预设尚未用真实模型做端到端冒烟测试，目前只用模拟 CLI 验证。
## 快速开始

### 让 Agent 帮你安装

复制下面整段提示词，发给你常用的 AI Agent。能操作本机终端的 Agent 可以直接安装，聊天助手会逐步指导你。Triad Studio 复用本机的命令行登录状态，无需另绑账号。

```text
请帮我在这台 Mac 上安装并启动 Triad Studio。
如果你不能操作我的终端，请一次给我一个步骤，等我反馈后再继续。

1. 优先使用我提供的源码目录。没有源码时，把下面的项目下载到新目录，保留已有文件。
   https://github.com/JaneEric/triad-studio
2. 先读 docs/install.md，检查 Node.js 24、npm、Antigravity CLI（agy）和 Codex CLI（codex）。
   按官方说明补齐缺少的工具，保留已有配置。需要管理员权限时先问我。
3. 用 agy models 查看是否列出 Gemini 和 Claude，用 codex login status 检查登录状态。
   复用已有登录。需要授权时，提示我亲自完成 agy login 或 codex login，完成后再检查。
   不要读取或索要密码、验证码、密钥或登录凭据文件，也不要发送测试任务消耗额度。
4. 在项目根目录依次运行 npm ci、npm run doctor、npm run build、npm start。
   只在本机启动。如果 4325 端口被占用，用空闲端口启动，例如 PORT=4335 npm start。
5. 检查工作台首页和 /api/health，确认服务名是 triad-studio。
   告诉我实际访问地址、模型检查结果、停止和下次启动的方法。若有失败，说明卡在哪一步和怎么解决。
```

### 手动安装

面向 macOS 桌面。准备 Node.js 24、[Antigravity CLI](https://antigravity.google/docs/getting-started/?tab=cli) 和 [Codex CLI](https://developers.openai.com/codex/cli/)。先用 `agy login` 和 `codex login` 登录，用 `agy models` 确认 Gemini 和 Claude 可用。模型能力、计费和地区限制取决于你的账户。

在源码目录中运行以下命令。

```sh
npm ci
npm run doctor
npm run build
npm start
```

打开 [127.0.0.1:4325](http://127.0.0.1:4325/)，在设置中核对角色分工、模型和权限。点击「新对话」，选一个已有项目，或只填名称，首次发送时会在 `~/Documents/Triad Studio/` 下建目录。也可使用 `sh start.sh` 一键执行上述四步。

**请先在空目录试用。** 工作台服务只监听本机，无多用户认证。默认允许执行者写入项目，请为需要保护的项目把执行者切换到只读。任务日志与附件保存在 `~/.triad-studio/`，模型请求可能将上下文发送给服务提供方。不要暴露服务端口或提交凭据。详见[安全说明](SECURITY.md)。

## 官网和开发

- `npm run site` 构建并在 [4390 端口](http://127.0.0.1:4390/) 预览官网。示例为本地回放，不调用模型。
- `npm run build:site` 生成独立静态官网和文档。Git 仓库中会附上当前提交的源码 ZIP 和 SHA-256。解压版不含 Git 历史，重建官网时隐藏下载按钮。
- `npm run typecheck` 检查类型和 UI 规范。首次测试安装浏览器 `npx playwright install chromium`，再执行 `npm test`。已装 Chrome 时也可以不下载，用 `PLAYWRIGHT_CHANNEL=chrome npm test` 改用本机 Chrome。
- 工作台支持简体中文、英语、繁體中文（台灣、香港）。安装文档与官网以简体中文为主。

[参与贡献](CONTRIBUTING.md) · [版本记录](CHANGELOG.md) · [发布清单](docs/RELEASE.md)

## 许可

[Oliver Chen](https://github.com/JaneEric) 与 Triad Studio 贡献者的原创代码采用 [MIT](LICENSE)。品牌、字体、第三方图标和依赖见[第三方声明](THIRD_PARTY_NOTICES.md)。本项目独立开发，未获相关模型厂商背书，不附带模型、CLI、订阅或额度。
