# headless_core

A core library for running AI Agent CLIs in headless mode from Node.js.

It allows you to run local CLIs such as Claude Code, Codex, Grok, Agy, Devin, and Mistral Vibe using the same `run()` API, progress events, fallback hooks, and model selection mechanisms.

## Features

- CLI execution for Claude Code / Codex / Grok / Agy / Devin / Mistral Vibe
- TypeScript API
- Progress notifications via `onProgress`: answer deltas, thinking, tool calls (commands, file reads/edits, searches) and plans, in one shape for every provider
- Opt-in tool use for claude (clone repositories, read files, fetch the web)
- Cancellation using `timeoutMs` and `AbortSignal`
- Provider-specific model and reasoning effort option conversion
- Failure classification and fallback hooks
- Model candidate management via a shared `models.json` file
- Remaining plan usage (5-hour / weekly / ...) per agent via `getUsageLimits` and `headless-core usage`
- `headless-core models init|inspect` CLI

## Demo

A minimal chat UI sample is provided.

```sh
npm run example
```

After starting, open it in your browser.

```txt
http://127.0.0.1:4173
```

You can override the address with the `PORT` / `HOST` environment variables. If the port is already in use, the next ports are tried automatically (up to 20).

For details, please refer to [example/README.md](./example/README.md).

## Installation

Install the package from npm: [@headless-core/core](https://www.npmjs.com/package/@headless-core/core)

```sh
npm install @headless-core/core
```

To try it with local development:

```sh
npm install
npm run build
```

## Quick Start

```ts
import { createHeadlessCore } from "@headless-core/core";

const headless = createHeadlessCore({
  cwd: process.cwd(),
  timeoutMs: 120_000
});

const output = await headless.run({
  agent: {
    provider: "codex",
    model: "default",
    reasoningEffort: "medium"
  },
  prompt: "Say hello in one line."
});

console.log(output);
```

Execution example:

```txt
Hello.
```

If `model: "default"` is specified, the `--model` option is not passed to the provider CLI.

## How It Works

```mermaid
flowchart TD
  App[Your app] --> SDK[headless_core]
  SDK --> Adapter[Provider adapter]
  Adapter --> CLI[Local AI Agent CLI]
  CLI --> Provider[Claude / OpenAI / xAI / other provider]
```

`headless_core` is not an API proxy. It runs the AI Agent CLI located in the user's local environment via `spawn`, and handles its output and exit status.

## API

### `createHeadlessCore(config?)`

```ts
const headless = createHeadlessCore({
  cwd: "/path/to/project",
  timeoutMs: 120_000,
  env: process.env
});
```

### `headless.run(options)`

```ts
const output = await headless.run({
  agent: { provider: "claude", model: "opus", reasoningEffort: "high" },
  prompt: "Summarize this project.",
  onProgress(event) {
    console.log(event.state, event.partialOutput ?? event.message);
  },
  onFallback({ error, prompt }) {
    if (error.kind === "rate_limit") {
      return {
        type: "rerun",
        agent: { provider: "codex", model: "default" },
        prompt
      };
    }

    return { type: "fail" };
  }
});
```

### `getAvailableModels(options)`

```ts
import { getAvailableModels } from "@headless-core/core";

const models = await getAvailableModels({ agent: "codex" });
```

### `getAvailableReasoningEffortOptions(options)`

```ts
import { getAvailableReasoningEffortOptions } from "@headless-core/core";

const efforts = getAvailableReasoningEffortOptions({ agent: "claude" });
```

### `headless.createSession(options)`

```ts
const session = await headless.createSession({
  agent: { provider: "codex", transport: "app-server", model: "default" }
});
```

### `headless.getUsageLimits(options)` / `headless.getAllUsageLimits()`

Reads the remaining plan usage (5-hour / daily / weekly / monthly windows) of each agent. Providers report usage as a percentage of the plan allowance, not as token counts.

```ts
const limits = await headless.getAllUsageLimits();
// [{ provider: "claude", supported: true, available: true, plan: "pro",
//    windows: [{ id: "five_hour", period: "five_hour", label: "5-hour",
//                usedPercent: 12, remainingPercent: 88, resetsAt: "2026-10-29T12:20:00Z", windowMinutes: 300 }, ...] }, ...]

const codex = await headless.getUsageLimits({ agent: "codex" });
```

| Agent | Source | Windows |
| --- | --- | --- |
| codex | `codex app-server` `account/rateLimits/read` | Whatever the plan defines (e.g. 5-hour + weekly, or monthly on free) |
| claude | Claude Agent SDK `/usage` data (requires `@anthropic-ai/claude-agent-sdk` and a claude.ai login) | 5-hour, weekly, per-model weekly |
| agy / grok / devin / mistral | — | `supported: false` (the CLIs expose no plan usage) |

Provider-side failures never throw: they come back as `available: false` with `error`. No prompt is sent, so reading usage does not consume any. The claude source is an experimental SDK API and may change.

### `headless.shutdown()`

Closes all sessions and terminates every persistent agent process owned by this core.

## Persistent sessions

`run()` spawns a fresh CLI process per call (transport `cli`, the default). For lower latency and conversation continuity, `createSession()` keeps a persistent agent process alive and reuses it across `session.run()` calls:

| provider | `transport` | persistent process |
| --- | --- | --- |
| `codex` | `app-server` | `codex app-server` (JSON-RPC over stdio) |
| `agy` | `acp` | `agy_acp_server` (Agent Client Protocol over stdio) |
| `grok` | `acp` | `grok agent --always-approve stdio` (Agent Client Protocol over stdio) |
| `devin` | `acp` | `devin acp` (Agent Client Protocol over stdio) |
| `mistral` | `acp` | `vibe-acp` (Agent Client Protocol over stdio) |
| `claude` | `sdk` | Claude Agent SDK streaming-input query (`@anthropic-ai/claude-agent-sdk`) |
| any | `cli` (default) | one-shot spawn per `run()` |

Codex app-server and ACP sessions share a process when they use the same provider, binary, and effective environment. A resumed Codex thread opens a fresh process so the requested execution settings apply. Calls on one session run in order, while separate sessions can run in parallel.

```ts
const session = await headless.createSession({
  agent: { provider: "codex", transport: "app-server" }
});

await session.run({
  prompt: "Hello",
  onProgress(event) {
    console.log(event.state, event.partialOutput);
  }
});
await session.run({ prompt: "Follow-up on the same thread" });

// New conversation, same process:
await session.reset();

// Dynamic model list / switching without restarting the process:
const models = await session.getAvailableModels();
await session.setModel("MODEL_ID", "low");

await session.close();

// Devin, Grok, and Agy use the same API over ACP
// (`devin acp` / `grok agent stdio` / `agy_acp_server`):
const devin = await headless.createSession({
  agent: { provider: "devin", transport: "acp" }
});
await devin.run({ prompt: "Hello" });
await devin.close();

const grok = await headless.createSession({
  agent: { provider: "grok", transport: "acp" }
});
await grok.run({ prompt: "Hello" });
await grok.close();

const agy = await headless.createSession({
  agent: { provider: "agy", transport: "acp" }
});
await agy.run({ prompt: "Hello" });
await agy.close();

// Claude uses the Claude Agent SDK (`npm install @anthropic-ai/claude-agent-sdk`):
const claude = await headless.createSession({
  agent: { provider: "claude", transport: "sdk", model: "sonnet", reasoningEffort: "high" }
});
await claude.run({ prompt: "Hello" });
await claude.close();

// Kill every persistent process owned by this core:
await headless.shutdown();
```

`session.run()` accepts `prompt`, `signal` (`AbortSignal`), `timeoutMs`, and `onProgress` — the same progress events as `headless.run()`. Abort and timeout cancel the remote turn (`turn/interrupt` / `session/cancel`), so the session stays reusable. Headless permissions match each provider's CLI path. Codex threads use `agent.sandbox` (default `read-only`) and `approvalPolicy: "never"`. Devin sessions select the answer-only `ask` mode with permission requests denied by default. Grok sessions run `grok agent --always-approve` and auto-approve permission requests. Agy sessions select the most capable advertised mode (`accept-edits`, `auto_edit`, or `yolo`, depending on the server build) and auto-approve permission requests.

The agy `acp` transport spawns the standalone `agy_acp_server` binary (the `antigravity-acp` ACP registry entry), not the `agy` CLI. It is resolved from `AGY_ACP_BIN`, or `agy_acp_server` / `agy_acp_server.par` on `PATH` (`agy_acp_server.exe` on Windows). Models and reasoning effort are applied through the session's ACP config options: a level-embedded variant id (`gemini-3-8-flash-low`) is selected when advertised, and in-range levels otherwise go to the session's effort option (`effort`, `thought_level`, ...).

#### Installing `agy_acp_server`

The `acp` transport needs the official Google Antigravity ACP server, which is distributed through the [ACP registry](https://github.com/agentclientprotocol/registry/blob/main/antigravity-acp/agent.json) (registry id `antigravity-acp`; binary `agy_acp_server.par`, or `agy_acp_server.exe` on Windows). Check the registry for the latest version and the download URL for your platform — the walkthrough below follows the [setup wiki](https://github.com/taiyop/headless_core/wiki/Antigravity-ACP-Server-(agy_acp_server)-%E3%81%AE%E3%82%BB%E3%83%83%E3%83%88%E3%82%A2%E3%83%83%E3%83%97):

```sh
mkdir -p ~/.local/share/antigravity-acp && cd ~/.local/share/antigravity-acp
uname -m   # arm64 (Apple Silicon) or x86_64 (Intel)
curl -L -o agy-acp.zip \
  https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.2.1-darwin-arm64.zip
# Intel Macs: use ...-darwin-x86_64.zip; see the registry for Linux/Windows builds
unzip agy-acp.zip && chmod +x agy_acp_server.par
xattr -cr ~/.local/share/antigravity-acp   # only if Gatekeeper blocks execution
```

Then either export `AGY_ACP_BIN=~/.local/share/antigravity-acp/agy_acp_server.par`, or put it on `PATH` via a symlink:

```sh
mkdir -p ~/.local/bin
ln -s ~/.local/share/antigravity-acp/agy_acp_server.par ~/.local/bin/agy_acp_server
```

The server authenticates with your Google account using the Antigravity credentials under `~/.gemini/` (shared with the Antigravity app / `agy` CLI). Sign in there first — once credentials exist, `initialize`/`session/new` work without an interactive flow.

#### Claude Agent SDK (`sdk`)

The claude `sdk` transport runs [`@anthropic-ai/claude-agent-sdk`](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) in streaming-input mode. The SDK is an **optional peer dependency** loaded on first use, so install it next to `@headless-core/core` when you need this transport:

```sh
npm install @anthropic-ai/claude-agent-sdk
```

Unlike the other persistent transports, each `sdk` session owns its own Claude Code process (one SDK query per conversation); `reset()` replaces that query and the session id changes. Authentication follows the SDK/Claude Code rules (`ANTHROPIC_API_KEY`, or an existing Claude Code login). The headless posture matches the claude `cli` path (`--tools ""`): built-in tools are disabled (`tools: []`), `permissionMode: "dontAsk"` denies anything not pre-approved, and the default `persistSession: false` keeps conversations in memory (see Tool use to opt in to tools). Set `CLAUDE_SDK_BIN` to an installed `claude` to run it instead of the executable bundled with the SDK (`pathToClaudeCodeExecutable`). `setModel()` calls the query's `setModel()` and applies effort through `applyFlagSettings({ effortLevel })`; `default` clears either override. `getAvailableModels()` returns the SDK's `supportedModels()` catalog, and efforts are validated against each model's `supportedEffortLevels` before they are sent.

The grok `acp` transport spawns `grok agent --always-approve stdio` from the same Grok Build binary the `cli` transport uses (`grok` or `GROK_BIN`) — no separate server to install. It authenticates with the `cached_token` method (`~/.grok/auth.json`), so run `grok login` (or use the TUI) once first. `session/new` advertises a `models` catalog plus `model`/`reasoning_effort` config options: `setModel()` selects the model and applies the effort through the session's effort option, validated against the levels each model advertises (`low`/`medium`/`high`/`xhigh` on reasoning models). Passing `default` restores the model/effort the session started with.

For devin ACP sessions the `model` config option advertises variant uids that embed the thinking level (`swe-2-high`, `claude-opus-5-5-medium`), while `models.json` typically holds family slugs (`swe-2`, `claude-opus-5.5`). `setModel()`/session creation resolve them in this order: the effort-folded uid (`claude-opus-5.5` + `high` -> `claude-opus-5-5-high`), the exact or dashed id, then the family's only advertised variant (`swe-2` -> `swe-2-high`, `gpt-6-astra` -> `gpt-6-astra-medium`). Any remaining effort is applied via the `thought_level` config option when the session offers it. Passing `default` restores the model/thought level the session started with.

## Progress events

`onProgress` receives `ProgressEvent`s (`headless.run()` and `session.run()` alike):

| state | `partialOutput` | notes |
| --- | --- | --- |
| `starting` | — | `message` names the provider |
| `running` | An **incremental chunk** (delta), not the text so far. Concatenate the chunks to rebuild the streamed output | Thinking, tool calls and plans arrive as `running` events with `thought`, `toolUse` or `plan` set instead |
| `completed` | The full final output (same as the resolved value) | |
| `failed` | The output collected before the failure | `error.kind` is `agent_stopped` for timeout/abort |
| `fallback` | — | `onFallback` is about to run |

Besides the answer text, `running` events carry what the agent is doing, in the same shape for every provider, so one renderer covers them all:

| field | content |
| --- | --- |
| `thought` | A delta of the agent's thinking (including summarized reasoning). Never set together with `partialOutput`, and never part of the final output |
| `toolUse` | A tool call: `{ id, name, status, kind?, title?, locations?, input?, output?, parentToolUseId? }`. Merge events by `id`: `started` can repeat once the title or input is known, followed by exactly one `completed` / `failed` / `denied` |
| `toolUse.kind` | `ToolKind`, aligned with ACP: `read` / `edit` / `delete` / `move` / `search` / `execute` / `think` / `fetch` / `other` |
| `toolUse.title` | One human-readable line, e.g. `git status`, `src/index.ts`, a search query (at most `TOOL_TITLE_LIMIT` = 200 characters) |
| `toolUse.locations` | Files the call reads or changes: `{ path, line? }[]` |
| `toolUse.output` | The result as text, truncated to `TOOL_OUTPUT_LIMIT` (8192) characters |
| `sessionId` | Provider conversation ID on `completed`, when available |
| `usage` | Provider-reported token counts and USD cost on `completed`. Codex reports conversation totals with `scope: "session"`. Claude reports turn tokens and marks its cumulative estimate with `costScope: "session"`. Individual fields depend on the transport. |
| `plan` | The agent's work plan, always the full current snapshot: `{ content, status: "pending" \| "in_progress" \| "completed", priority? }[]` |

```ts
await headless.run({
  agent: { provider: "codex" },
  prompt: "List the files here, then read the README.",
  onProgress(event) {
    if (event.thought) renderThinking(event.thought);
    else if (event.toolUse) renderToolCall(event.toolUse); // merge by event.toolUse.id
    else if (event.plan) renderPlan(event.plan);
    else if (event.state === "running" && event.partialOutput) appendAnswer(event.partialOutput);
  }
});
```

What each provider/transport reports:

| provider | transport | text deltas | thought | tools | plan |
| --- | --- | --- | --- | --- | --- |
| claude | `cli` | ✓ | ✓ ¹ | ✓ (with `agent.tools`) | ✓ TodoWrite ² |
| claude | `sdk` | ✓ | ✓ ¹ | ✓ (with `agent.tools`) | ✓ TodoWrite ² |
| codex | `cli` | per message ³ | ✓ reasoning items | ✓ commands, file changes, web search, MCP | ✓ `todo_list` |
| codex | `app-server` | ✓ | ✓ reasoning deltas | ✓ commands, file changes, web search, MCP | ✓ `turn/plan/updated` |
| agy | `cli` | ✓ | — (agy reports only thinking token counts) | ✓ | — |
| agy | `acp` | ✓ | ✓ when the server sends thought chunks | ✓ | ✓ when the server sends plans |
| grok | `cli` | ✓ | ✓ | ✓ | ✓ `todo_write` todo lists ² |
| grok | `acp` | ✓ | ✓ | ✓ | ✓ |
| devin | `cli` | stdout as printed | — | — | — |
| devin | `acp` | ✓ | ✓ | ✓ | ✓ |
| mistral | `cli` | ✓ (per completed message) | ✓ | ✓ (per completed call) | — |
| mistral | `acp` | ✓ | ✓ | ✓ | ✓ |

¹ claude 2.1.312 streams thinking deltas with empty text (thinking display `updates`), so no `thought` is reported with that build; thinking text is forwarded whenever the CLI/SDK sends it.
² Only when the tool is available and used: claude 2.1.312 does not offer TodoWrite, and the grok `todo_write` input shape is unverified.
³ `codex exec --json` delivers each agent message whole, not token by token.

devin's CLI has no structured output (only the human-readable `--verbosity`, which is not parsed). To show devin's thinking and tool calls, use `transport: "acp"`.

The structured CLI modes were verified with codex-cli 0.159.3 (`exec --json`), claude 2.1.312 (`stream-json`), agy 1.4.10 (`--output-format stream-json`) and grok 1.0.70 (`--output-format streaming-messages-json`); older builds without these options are not supported by the `cli` transport.

### Debugging raw events

Set `HEADLESS_CORE_DEBUG_EVENTS=1` (in `createHeadlessCore({ env })` or the process environment) to write every raw event a transport receives to stderr, one JSON line each: CLI stdout events, codex app-server notifications, ACP `session/update` params and Agent SDK messages.

```bash
HEADLESS_CORE_DEBUG_EVENTS=1 node app.mjs 2> events.jsonl
# {"headlessCoreEvent":"codex:cli","event":{"type":"item.completed","item":{...}}}
```

Nothing is written when the variable is unset.

## Tool use (claude)

By default every run is text-in/text-out: claude starts with `--tools ""` (cli) or `tools: []` (sdk), so it cannot clone a repository or read the web. Set `agent.tools` to opt in:

```ts
const output = await headless.run({
  agent: {
    provider: "claude",
    tools: {
      allow: ["Bash", "Read", "Grep", "Glob", "WebFetch"],
      permissionMode: "dontAsk",
      allowedRules: ["Bash(git clone:*)", "WebFetch(domain:github.com)"]
    }
  },
  prompt: "Clone https://github.com/owner/repo and summarize its README.",
  cwd: "/path/to/workspaces/conversation-42",
  timeoutMs: 600_000,
  onProgress(event) {
    if (event.toolUse) {
      console.log(event.toolUse.status, event.toolUse.name, event.toolUse.input ?? event.toolUse.output);
    } else if (event.partialOutput && event.state === "running") {
      process.stdout.write(event.partialOutput);
    }
  }
});
```

| field | description |
| --- | --- |
| `allow` | Built-in tools to make available. Omitted `tools` or an empty `allow` keeps the text-only posture (identical arguments to before) |
| `permissionMode` | `dontAsk` (default): only pre-approved calls run. `acceptEdits`: also accepts file edits in `cwd`. `bypassPermissions`: no permission checks |
| `allowedRules` | Pre-approved permission rules (claude `--allowedTools`), e.g. `Bash(git clone:*)`. A compound Bash command (`cd x && git clone ...`) does not match a `git clone` rule |

| transport | mapping |
| --- | --- |
| `cli` | `--output-format stream-json --verbose --include-partial-messages --tools <allow joined by ","> --permission-mode <mode> --permission-prompts none [--allowedTools <rules...>] -- <prompt>` |
| `sdk` | `tools`, `permissionMode`, `allowedTools`, `permissionPrompts: "none"` (plus `allowDangerouslySkipPermissions` for `bypassPermissions`) |

- A run never waits for approval: anything not allowed is denied at once, Claude is told so, and the run continues. The denial is reported as a `toolUse` event with `status: "denied"` and the run completes normally — a timeout, in contrast, fails with `error.kind: "agent_stopped"`.
- `toolUse` events: `started` (with `input`, `kind` and `title`) → `completed` / `failed` (tool error, with `output`) or `denied` (with the reason in `output`). `parentToolUseId` is set for calls made inside a subagent. Only top-level text (not subagent text) is streamed as `partialOutput`, and the `result` message becomes the final output.
- The agent works in `cwd` — `HeadlessCoreConfig.cwd`, or the per-call `cwd` on `run()` / `createSession()` (e.g. one clone directory per conversation). The `cli` transport always runs `stream-json`; text-only runs add `--tools ""` and return the same `result` text `--output-format text` printed.
- Any other provider rejects `agent.tools` with `ToolsError` (`UNSUPPORTED_TOOLS`); a malformed spec raises `INVALID_TOOLS`. Neither is routed through `onFallback`.
- Tool runs take longer than text answers — raise `timeoutMs` accordingly.

## Sandbox and writable directories

Codex (`cli`, `app-server`) and Claude (`cli`, `sdk`) accept `agent.sandbox`. Omitting it uses the existing provider defaults. Codex defaults to `read-only` and uses the `never` approval policy in all modes.

| Mode | Codex | Claude |
| --- | --- | --- |
| `read-only` | Read-only filesystem sandbox | Read, Grep, and Glob under `dontAsk` |
| `workspace-write` | Native workspace sandbox with optional extra writable roots | File editing under `acceptEdits` and Bash in Claude Code's OS sandbox |
| `full-access` | `danger-full-access` | Default tools under `bypassPermissions` with the Bash sandbox disabled |

Claude's restricted modes allow a subset of built-in tools and use strict MCP configuration. Use `agent.tools.allow` to narrow that subset. Claude's workspace mode requires an available OS sandbox. Provider-managed policies and built-in filesystem protections still apply. Other providers return `UNSUPPORTED_SANDBOX` for explicit modes. Invalid or conflicting settings return `INVALID_SANDBOX`.

Additional `writableDirs` are absolute or relative to `cwd`. For a Git worktree, include the Git metadata directory when the agent needs to update it.

```ts
await headless.run({
  agent: { provider: "codex", sandbox: "workspace-write", writableDirs: [gitCommonDir] },
  cwd: worktreePath,
  env: { JOB_ID: jobId },
  prompt: "Fix the failing test and run it again."
});
```

## Job environment and conversation history

Pass `env` to `run()` or `createSession()` to override individual keys from the core environment, which defaults to `process.env`. An explicit `undefined` removes a key.

Use `persistSession: true` to retain provider history. Save the `sessionId` from a `completed` event or read `session.id`. To reopen it, pass `resumeSessionId` with the same provider, transport, workspace, and history location.

```ts
const agent = { provider: "codex", transport: "app-server" } as const;
let sessionId: string | undefined;
await headless.run({
  agent, cwd, persistSession: true, prompt: "Investigate the failing test.",
  onProgress(event) {
    if (event.state === "completed") sessionId = event.sessionId;
  }
});

if (sessionId) {
  await headless.run({
    agent, cwd, resumeSessionId: sessionId, prompt: "Apply the fix we discussed."
  });
}
```

| Transport | History and resumption |
| --- | --- |
| Codex CLI, Claude CLI | Use the CLI's saved history by default. `persistSession: false` disables saving. A CLI-backed `createSession()` carries history across turns when given `persistSession: true` or `resumeSessionId`. |
| Codex app-server, Claude SDK | Default to in-memory conversations. Set `persistSession: true` when creating a conversation you want to reopen. |
| ACP | Requires the agent to advertise `session/resume` or `session/load`. Set `persistSession: true` to retain history on close. The agent controls history storage and retention. |

`resumeSessionId` enables persistence. Use one worker at a time per saved conversation. `reset()` starts a new conversation and saved history remains available under its previous ID.

## Reasoning effort

`agent.reasoningEffort` accepts a shared vocabulary across providers:

```ts
type Effort = "default" | "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
```

The values are **not** interchangeable aliases:

- `default` — do not send an explicit effort; the provider/CLI/model default applies. Omitting `reasoningEffort` behaves identically.
- `none` — fully disable reasoning/thinking. Distinct from `minimal`; it is only honored when the model exposes a real off switch (an advertised `none` level or a non-thinking variant). It is never silently converted to `minimal`/`low`.
- `minimal` — the smallest level that still runs reasoning, not "off".
- `low`/`medium`/`high`/`xhigh`/`max` — increasing effort as supported.

Each adapter maps a level to the provider's native mechanism and validates it against model capabilities **before** the request is sent (capability data comes from the runtime where available — `codex debug models`, the app-server `model/list`, `devin models list`, ACP config options, `agy models`). Unsupported values raise an `EffortError`:

- `INVALID_EFFORT` — the value is outside the vocabulary (e.g. `"banana"`).
- `UNSUPPORTED_EFFORT` — valid value, but the selected model cannot express it. The error message lists the model's supported efforts; no implicit fallback is applied.

Per-provider mapping:

| provider | mechanism | notes |
| --- | --- | --- |
| Codex | `model_reasoning_effort` (CLI `-c` / app-server `turn/start` `effort`) | Levels pass through verbatim. Per-model support is enforced from `supported_reasoning_levels` / `supportedReasoningEfforts`. `default` omits the parameter |
| Claude Code | `--effort` (cli) / Agent SDK `effort` option and `effortLevel` flag setting (sdk) | Accepts `low`, `medium`, `high`, `xhigh`, `max`. On `sdk`, per-model support is enforced from `supportedModels()` |
| Grok | `--effort` (cli) / ACP `reasoning_effort` config option (acp) | Accepts `low`, `medium`, `high`, `xhigh`. On `acp`, per-model support is enforced from the session's `models` catalog |
| Mistral Vibe | ACP `thinking` config option | CLI accepts only `default`; ACP validates advertised levels and maps `none` to `off` |
| Agy (Gemini-family) | level-embedded variant ids (`--model gemini-3-8-flash-low`) or `--effort` | A variant carrying the requested level wins; `none` maps only to an explicit non-thinking variant (`gemini-2-5-flash-none`), never to `minimal`; remaining in-range levels use `--effort low|medium|high` |
| Devin | variant uids (`--model <model>-<level>`) or ACP `thought_level` | `none` maps only to an explicit non-reasoning variant (`gpt-5-4-none`, or the family's level-less sibling among thinking variants) — never to a mechanical `<model>-none`. Other levels must match an advertised variant or `thought_level` |

When capability data cannot be fetched, codex/agy degrade to provider-side validation; devin `none` is always rejected without a catalog since only an advertised variant may carry it.

### Transport-specific capabilities (devin)

Devin capabilities are read per transport, and they do not always agree:

- `cli` — `devin models list` advertises every variant uid, including non-thinking variants (`gpt-6-luna-none`, `gpt-5-4-none`).
- `acp` — the session's `model` config option advertises a **curated subset** (e.g. only `gpt-6-luna-medium`), and `session/set_config_option` rejects values outside that list (`Invalid value ... for config option 'model'`).

So an effort can be supported on `cli` while unsupported on `acp`: `gpt-6-luna` + `none` resolves to `gpt-6-luna-none` on `cli`, but on `acp` it fails with `UNSUPPORTED_EFFORT` because the session never offered that variant. `supportedEfforts` in the error always reflects the selected transport's actual options.

## Options

### `createHeadlessCore`

| option | description |
| --- | --- |
| `cwd` | Working directory where the Agent CLI is executed. `run()` / `createSession()` accept `cwd` to override it per call |
| `timeoutMs` | Default execution timeout. Defaults to 120 seconds if not specified |
| `env` | Environment variables passed to the Agent CLI |

### `run`

| option | description |
| --- | --- |
| `agent.provider` | `codex`, `claude`, `grok`, `agy`, `devin` |
| `agent.transport` | `cli` (default), `app-server` (codex), `acp` (agy, grok, devin), `sdk` (claude). See Persistent sessions |
| `agent.model` | Model ID passed to the provider. If `default`, `--model` is not passed |
| `agent.reasoningEffort` | Shared effort vocabulary (`default`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). `default`/omitted sends no effort; unsupported values raise `EffortError`. See Reasoning effort |
| `agent.sandbox` | `read-only`, `workspace-write`, or `full-access` for Codex and Claude |
| `agent.writableDirs` | Extra writable paths for `workspace-write` |
| `env` | Environment overrides for this run or session |
| `persistSession` | Retain conversation history when supported |
| `resumeSessionId` | Reopen a saved conversation |
| `agent.tools` | Opt-in tool use (claude only): `{ allow, permissionMode?, allowedRules? }`. Omitted = no tools. See Tool use |
| `prompt` | Instructions passed to the Agent CLI |
| `cwd` | Working directory for this run (overrides `createHeadlessCore({ cwd })`) |
| `onProgress` | Callback for state changes and intermediate output. See Progress events |
| `onFallback` | Fallback callback on failure |
| `signal` | `AbortSignal` to abort execution |
| `timeoutMs` | Timeout specific to this execution |

### Mistral Vibe

Use `provider: "mistral"` with Mistral Vibe 3.1 or later. Install and sign in using [Mistral's setup instructions](https://github.com/mistralai/mistral-vibe), then use the same credentials for `vibe` and `vibe-acp`. Headless Core never starts browser authentication.

```ts
const output = await headless.run({
  agent: { provider: "mistral" },
  prompt: "Explain this project"
});
const session = await headless.createSession({
  agent: { provider: "mistral", transport: "acp" }
});
const models = await session.getAvailableModels();
await session.run({ prompt: "Explain this project" });
await session.close();
await headless.shutdown();
```

CLI runs use `vibe --agent ask --output streaming --prompt ...`; answers and thoughts arrive per completed history entry, and the final output is the last assistant message. ACP sessions also select `ask` and deny permission requests, so neither transport waits for approval. Model IDs are Vibe **aliases**, including custom aliases, rather than API model names. `default` uses Vibe's configured model. `models inspect` reads aliases through ACP without sending a model prompt. Override the binaries with `VIBE_BIN` and `VIBE_ACP_BIN`.

CLI effort must be omitted or `default`; other values raise `UNSUPPORTED_EFFORT`. ACP uses its advertised `thinking` levels, mapping `none` to `off`. An explicit `default` model/effort restores the session's initial selection.

## Supported Agents

| agent | binary | model option | reasoning effort |
| --- | --- | --- | --- |
| Codex | `codex` or `CODEX_BIN` | `--model` | `--config model_reasoning_effort="..."` |
| Claude Code | `claude` or `CLAUDE_BIN` (cli); `@anthropic-ai/claude-agent-sdk` (sdk; `CLAUDE_SDK_BIN` selects the `claude` executable) | `--model` (cli) / SDK `model` option (sdk) | `--effort` (cli) / SDK `effort` option (sdk) |
| Grok | `grok` or `GROK_BIN` (both transports; acp runs `grok agent --always-approve stdio`) | `--model` (cli) / ACP `model` config option (acp) | `--effort low|medium|high|xhigh` (cli) / ACP `reasoning_effort` config option (acp) |
| Agy | `agy` or `AGY_BIN` (cli); `agy_acp_server` or `AGY_ACP_BIN` (acp) | `--model` | Level-embedded variant ids win (`gemini-3-8-flash-low`); otherwise `--effort low|medium|high` (cli) or the ACP effort config option (acp). `none` requires an advertised non-thinking variant |
| Devin | `devin` or `DEVIN_BIN` | `--model` | Folded into the model uid: `model` + effort becomes `--model <model>-<effort>` (e.g. `claude-opus-5` + `high` -> `claude-opus-5-high`). Requires an explicit model; only advertised variants are used — `none` maps to an explicit non-reasoning variant or fails |
| Mistral Vibe (`mistral`) | `vibe` / `VIBE_BIN` (cli); `vibe-acp` / `VIBE_ACP_BIN` (acp) | `--model <alias>` (cli) / ACP `model` option | CLI: `default` only; ACP: advertised `thinking` levels (`none` → `off`) |

### Headless tool / permission notes

| agent | Headless behavior |
| --- | --- |
| Codex | Uses the selected `agent.sandbox` and the `never` approval policy. `codex exec --json` returns the last agent message as output and uses stderr for error messages |
| Claude Code | `--tools ""` (no tools; text-in/text-out only) with `--output-format stream-json --verbose --include-partial-messages`. The `sdk` transport keeps the same posture: `tools: []` and `permissionMode: "dontAsk"`. `agent.tools` opts in to tools without ever waiting for approval (see Tool use). The prompt is passed after `--` |
| Agy | `--dangerously-skip-permissions` and `--mode accept-edits` so non-interactive `--print` can run tools and write files (e.g. image generation). `--print-timeout` matches the run `timeoutMs`. Runs `--output-format stream-json` (placed before `--print`, which takes the prompt as its value). If a tool is still auto-denied, Agy may exit 0 with an empty stdout and a stderr notice; that is treated as a failed run. The `acp` transport keeps the same posture: sessions select an edit-capable mode (`accept-edits`/`auto_edit`/`yolo`) and `session/request_permission` is auto-approved. |
| Grok | No special sandbox flags (`grok --single` headless runs never pause for tool prompts). Runs `--output-format streaming-messages-json --include-partial-messages`. The `acp` transport keeps the same posture: `grok agent` runs with `--always-approve` and `session/request_permission` is auto-approved |
| Devin | `--print --respect-workspace-trust false --permission-mode auto` (read-only tools auto-approved; no file writes). The prompt is passed after `--` |

## Models Config

Model candidates are read from a shared configuration file:

```txt
~/.config/headless-core/models.json
```

To use a different path:

```sh
HEADLESS_CORE_MODELS_PATH=./example/models.json npm run example
```

Initialization:

```sh
headless-core models init
```

Inspect candidates in the current environment:

```sh
headless-core models inspect
```

`inspect` outputs JSON to stdout. It does not overwrite the configuration file.

## CLI

```sh
headless-core models init
headless-core models inspect
headless-core usage [agent...] [--json]   # remaining plan usage per agent
```

To run the CLI from a source checkout, build first and invoke `dist/cli.js` (the `headless-core` bin points to it):

```sh
npm run build                          # required: the bin entry points to dist/cli.js
node dist/cli.js models inspect        # inspects all providers and prints JSON to stdout
```

## Examples

- [example/README.md](./example/README.md): Minimal chat UI with a model selector
- [example/app.js](./example/app.js): Browser-side UI
- [example/server.mjs](./example/server.mjs): Execution example from a Node.js server
- [example/models.sample.json](./example/models.sample.json): Models config sample

## Requirements

- Node.js 20+
- The corresponding Agent CLI must be installed in the local environment
- For the claude `sdk` transport: `@anthropic-ai/claude-agent-sdk` (optional peer dependency)
- For the agy `acp` transport: the official `agy_acp_server` binary (see [Installing `agy_acp_server`](#installing-agy_acp_server))
- macOS / Linux recommended
- Windows is not verified

## Limitations

- The selected provider and transport manage conversation history.
- Automatic retries are not performed. Implement in `onFallback` if needed
- Provider-specific authentication, billing, and rate limits depend on the settings of each CLI
- The Agent CLI may read and write local files
- The prompt, intermediate output, final result, and error details may remain in the application log

## Security

`headless_core` runs local AI Agent CLIs. For production use, consider the following:

- Restrict `cwd` to the minimum necessary directory
- Do not include secrets, API keys, or personal information in prompts or logs
- If untrusted input is included in prompts, treat it assuming prompt injection is possible
- For tasks involving file modifications, save the state (e.g., using Git) before execution
- Define post-processing after timeout, abort, or fallback on the application side

## Development

```sh
npm install
npm run build
npm test
```

To run all checks:

```sh
npm run check
```

## Project Structure

```txt
src/      TypeScript source
test/     Vitest tests
example/  Local demo app
docs/     Design notes and references
```

## License

MIT. See [LICENSE](./LICENSE).
