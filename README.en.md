# Triad Studio

[简体中文](README.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [MIT](LICENSE)

Talk to a planner in one local workspace. It can answer directly, ask an advisor for design or architecture advice, dispatch coding tasks to an executor, or ask for a review before implementation. In that last flow, the planner also checks the execution report against your request. New installs use Codex as planner, Claude as advisor and Gemini as executor. The classic roles (Gemini plans, Claude advises, Codex executes) are one click away.

![Triad Studio website showing a simulated portfolio redesign](docs/images/overview.png)

## Roles

The workspace has three roles. The **planner** reads the request, routes it and accepts the result. The **advisor** gives read-only advice. The **executor** edits files and runs checks. In Settings → Roles, pick a preset or choose the CLI (Codex CLI or agy), model, reasoning effort and executor access for each role.

| Preset | Planner | Advisor | Executor |
| --- | --- | --- | --- |
| Codex lead (default for new installs) | Codex | Claude (agy) | Gemini (agy) |
| Classic | Gemini (agy) | Claude (agy) | Codex |
| Custom | any | any | any |

An existing config file without role settings keeps the classic roles and is not rewritten. If the role settings can't be used, the workspace falls back to Codex lead and shows why at the top and in Settings.

**Current limits**

- An executor running through agy can only edit files. agy refuses terminal commands, so it does not run tests or builds. Refused actions are recorded on the task, the task list marks it "Needs review", and the acceptance sees the record.
- agy may refuse to write to projects outside `~/Documents/Triad Studio/`. Those tasks are also marked "Needs review".
- Parsing of agy's stream-json output is based on one real probe and the fake CLIs in the tests. Some tool names may be missing.
- The Codex lead preset has not had an end-to-end smoke test with real models yet. It is covered by fake CLIs only.
## Run on macOS

### Ask an agent to set up Triad Studio

Copy the whole prompt into your preferred AI assistant. An agent with access to your Mac’s terminal can run the setup. A chat assistant can walk you through it. Triad Studio uses your existing CLI sign-ins, so you don’t need a separate account.

```text
Help me install and start Triad Studio on this Mac.
If you can't run commands on my Mac, guide me one step at a time and wait for my reply.

1. Use the source folder I provide, or download the project into a new folder without overwriting files.
   https://github.com/JaneEric/triad-studio
2. Read docs/install.md. Check for Node.js 24, npm, Antigravity CLI (agy) and Codex CLI (codex).
   Follow the official instructions for missing tools. Keep my settings and ask before using admin privileges.
3. Check for Gemini and Claude with agy models. Run codex login status.
   Reuse existing sign-ins. If needed, pause for me to complete agy login or codex login, then check again.
   Never read or ask for passwords, verification codes, keys or credential files. Skip model test requests.
4. In the project root, run npm ci, npm run doctor, npm run build and npm start in order.
   Keep the service local. If port 4325 is busy, use a free port, for example PORT=4335 npm start.
5. Check the home page and verify that /api/health identifies the service as triad-studio.
   Report the working URL, model checks and how to stop and restart. Explain any blockers and the next step.
```

### Manual installation

Install [Node.js 24](https://nodejs.org/en/download), [Antigravity CLI](https://antigravity.google/docs/getting-started/?tab=cli) and [Codex CLI](https://developers.openai.com/codex/cli/). Sign in with `agy login` and `codex login`. Check `agy models` for both Gemini and Claude, then run `codex login status`. Model availability and charges depend on your accounts.

From the source directory, run the following commands.

```sh
npm ci
npm run doctor
npm run build
npm start
```

Open [the workspace](http://127.0.0.1:4325/). Review language, roles, models and permissions in Settings. Start a new chat and choose a trusted folder, or enter a project name to create a directory under `~/Documents/Triad Studio/` when you send your first message. Try asking for a portfolio layout review followed by a working HTML prototype. The UI supports English and three Chinese locales. Some model instructions and responses use Chinese.

Stop jobs before stopping the server with Control + C. Use `PORT=4335 npm start` if the default port is busy. Set `AGY_BIN` or `CODEX_BIN` to absolute executable paths if needed. Run tests with `npm test` after `npx playwright install chromium`, or use an installed Chrome with `PLAYWRIGHT_CHANNEL=chrome npm test`. Run `npm run site` for the independent Chinese site and interactive examples at [localhost](http://127.0.0.1:4390/).

## Trust boundaries

The server is for one trusted local user. Never expose it to a network. The executor can write to the workspace by default. Set the executor to read-only for inspection. Records, logs and attachments live under `~/.triad-studio/`. Context may be sent to providers. Browser dictation may use a remote service. See [security policy](SECURITY.md) and [third-party notices](THIRD_PARTY_NOTICES.md).

Created by [Oliver Chen](https://github.com/JaneEric) and released under the [MIT license](LICENSE). Independent software. No accounts, model weights, service credits or provider endorsement are included.
