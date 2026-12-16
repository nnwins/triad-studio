# 安装并启动

Triad Studio 是运行在本机的多模型工作台。推荐使用 macOS、Node.js 24 和桌面版 Chrome。工作台连接你已有的命令行工具，需要联网调用模型。请先确认服务所在地区、账号权限、费用和使用条款。

## 让 Agent 帮你安装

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

安装成功后可以直接[开始第一条对话](usage.md)。想自己安装，请从下面的第 01 步开始。

## 01　准备命令行工具

从 [Node.js 官网](https://nodejs.org/en/download) 安装 24.x，重新打开终端。已有 Node.js 版本管理器的用户可以在仓库根目录运行 `nvm install` 和 `nvm use`。

按 [Antigravity CLI 安装指南](https://antigravity.google/docs/getting-started/?tab=cli) 安装命令行版。运行以下命令，根据提示完成登录。检查模型列表中是否同时有 Gemini 和 Claude。此项目通过 agy 调用 Claude，无需单独安装 Claude Code。

```sh
node -v
npm -v
agy --version
agy login
agy models
```

安装 [Codex CLI](https://developers.openai.com/codex/cli/)，在浏览器完成授权。已有可用版本可跳过第一行。

```sh
npm install -g @openai/codex
codex login
codex login status
```

## 02　安装工作台

取得源码 ZIP 并解压，在包含 `package.json` 的目录打开终端。可以先输入 `cd` 和空格，再把文件夹拖进终端，按回车。Git 用户在克隆的仓库根目录执行相同命令。

```sh
npm ci
npm run doctor
```

看到 Node、构建依赖、调度脚本、agy 和 codex 五项通过后继续。检查只读取本机版本，不能确认账号是否有额度。两个 CLI 都准备好后，也可以直接在源码目录执行 `sh start.sh` 完成安装、检查、构建和启动。

## 03　启动服务

```sh
npm run build
npm start
```

等终端显示 Studio server listening，打开 [本地工作台](http://127.0.0.1:4325/)。保持终端运行。下次直接在同一目录运行 `npm start`。按 Control + C 停止服务，后台任务要先在工作台里停止。

右上角打开「设置」，刷新模型列表。在「角色分工」里选预设：新安装默认「Codex 主导」（Codex 规划、Claude 提建议、Gemini 执行，后两者通过 agy 调用），「经典」是 Gemini 规划、Claude 提建议、Codex 执行，「自定义」可以分别指定每个角色。按账号实际支持情况选择模型、思考程度和访问权限，点击「保存设置」。首次运行请保留默认权限。

从旧版本升级时，已有的 `~/.triad-studio/config.json` 里没有角色设置，工作台继续按经典分工运行，不会改写这个文件。想改用 Codex 主导，在设置里切换预设并保存即可，原有的按模型设置会保留。

![设置中的三个模型与默认权限，候选模型仅作示例。截图来自加入角色分工之前的版本](images/settings.png)

可以先读[第一条对话](usage.md)，或查看[故障排查](troubleshooting.md)。
