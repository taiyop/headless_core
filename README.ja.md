# headless_core

AI Agent CLI を Node.js から headless mode で実行するためのコアライブラリです。

Claude Code、Codex、Grok、Agy、Devin、Mistral Vibe などのローカル CLI を、同じ `run()` API、進捗イベント、fallback hook、モデル選択の仕組みで扱えます。

## Features

- Claude Code / Codex / Grok / Agy / Devin / Mistral Vibe の CLI 実行
- TypeScript API
- `onProgress` で本文の差分・思考・ツール呼び出し（コマンド、ファイルの読み取り・編集、検索）・計画を、全 provider 共通の形で通知
- claude のツール使用をオプトインで有効化（リポジトリの clone、ファイル読み取り、Web 取得）
- `timeoutMs` と `AbortSignal` による停止
- provider 別の model / reasoning effort option 変換
- 失敗分類と fallback hook
- 共有 `models.json` によるモデル候補管理
- `getUsageLimits` / `headless-core usage` による agent ごとのプラン利用残量(5時間 / weekly など)
- `headless-core models init|inspect` CLI

## Demo

最小チャット UI のサンプルがあります。

```sh
npm run example
```

起動後、ブラウザで開きます。

```txt
http://127.0.0.1:4173
```

`PORT` / `HOST` 環境変数で変更できます。ポートが使用中の場合は自動で次のポートを試します(最大20ポート)。

詳細は [example/README.md](./example/README.md) を参照してください。

## Installation

npm の [@headless-core/core](https://www.npmjs.com/package/@headless-core/core) からインストールできます。

```sh
npm install @headless-core/core
```

ローカル開発で試す場合:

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

実行例:

```txt
Hello.
```

`model: "default"` を指定した場合、provider CLI には `--model` を渡しません。

## How It Works

```mermaid
flowchart TD
  App[Your app] --> SDK[headless_core]
  SDK --> Adapter[Provider adapter]
  Adapter --> CLI[Local AI Agent CLI]
  CLI --> Provider[Claude / OpenAI / xAI / other provider]
```

`headless_core` は API proxy ではありません。利用者のローカル環境にある AI Agent CLI を `spawn` で起動し、出力と終了状態を扱います。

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

各 agent のプラン利用残量(5時間 / daily / weekly / monthly ウィンドウ)を取得します。プロバイダーはトークン数ではなくプラン上限に対する使用率(%)を返します。

```ts
const limits = await headless.getAllUsageLimits();
// [{ provider: "claude", supported: true, available: true, plan: "pro",
//    windows: [{ id: "five_hour", period: "five_hour", label: "5-hour",
//                usedPercent: 12, remainingPercent: 88, resetsAt: "2026-10-29T12:20:00Z", windowMinutes: 300 }, ...] }, ...]

const codex = await headless.getUsageLimits({ agent: "codex" });
```

| Agent | 取得元 | ウィンドウ |
| --- | --- | --- |
| codex | `codex app-server` の `account/rateLimits/read` | プランに応じて(例: 5時間 + weekly、free は monthly) |
| claude | Claude Agent SDK の `/usage` データ(`@anthropic-ai/claude-agent-sdk` と claude.ai ログインが必要) | 5時間、weekly、モデル別 weekly |
| agy / grok / devin / mistral | — | `supported: false`(CLI がプラン利用量を公開していない) |

プロバイダー側の失敗は throw せず `available: false` と `error` で返します。プロンプトは送らないので、取得自体で利用量は消費しません。claude の取得元は SDK の experimental API のため将来変わる可能性があります。

### `headless.shutdown()`

この core が保持する全 session を閉じ、常駐 agent process を全て終了します。

## Persistent sessions

`run()` は呼び出しごとに新しい CLI プロセスを spawn します（transport `cli`、デフォルト）。起動オーバーヘッドを減らし会話を継続したい場合は、`createSession()` が常駐 agent プロセスを維持し、複数回の `session.run()` で再利用します。

| provider | `transport` | 常駐プロセス |
| --- | --- | --- |
| `codex` | `app-server` | `codex app-server`（stdio 上の JSON-RPC） |
| `agy` | `acp` | `agy_acp_server`（stdio 上の Agent Client Protocol） |
| `grok` | `acp` | `grok agent --always-approve stdio`（stdio 上の Agent Client Protocol） |
| `devin` | `acp` | `devin acp`（stdio 上の Agent Client Protocol） |
| `mistral` | `acp` | `vibe-acp` (Agent Client Protocol over stdio) |
| `claude` | `sdk` | Claude Agent SDK の streaming input query（`@anthropic-ai/claude-agent-sdk`） |
| 任意 | `cli`（デフォルト） | `run()` ごとの one-shot spawn |

Codex app-server と ACP は、provider、実行ファイル、環境変数が同じセッション間でプロセスを共有します。Codex の再開時は指定した実行設定を適用するため、新しいプロセスを使います。同一セッションの `run()` は順番に実行し、別セッションは並行実行できます。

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
await session.run({ prompt: "同じ thread で追撃" });

// プロセスは維持したまま新しい会話へ:
await session.reset();

// プロセス再起動なしのモデル一覧取得・切替:
const models = await session.getAvailableModels();
await session.setModel("MODEL_ID", "low");

await session.close();

// Devin / Grok / Agy も同じ API
//（ACP 経由: `devin acp` / `grok agent stdio` / `agy_acp_server`）:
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

// Claude は Claude Agent SDK 経由（`npm install @anthropic-ai/claude-agent-sdk`）:
const claude = await headless.createSession({
  agent: { provider: "claude", transport: "sdk", model: "sonnet", reasoningEffort: "high" }
});
await claude.run({ prompt: "Hello" });
await claude.close();

// この core が持つ常駐プロセスを全て終了:
await headless.shutdown();
```

`session.run()` は `prompt`、`signal`（`AbortSignal`）、`timeoutMs`、`onProgress` を受け付け、`headless.run()` と同じ progress event を返します。abort / timeout はリモート側の turn をキャンセルするため（`turn/interrupt` / `session/cancel`）、session は再利用可能なままです。権限は各 provider の CLI 経路と同等です。Codex の thread は `agent.sandbox`（既定は `read-only`）と `approvalPolicy: "never"` で動きます。Devin session は回答専用の `ask` モードを選択し、権限リクエストを既定で拒否します。Grok session は `grok agent --always-approve` で動き、権限リクエストを自動承認します。Agy session は server が提示する中で最も強い編集モード（build に応じて `accept-edits` / `auto_edit` / `yolo`）を選択し、権限リクエストを自動承認します。

#### Claude Agent SDK（`sdk`）

claude の `sdk` transport は [`@anthropic-ai/claude-agent-sdk`](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) を streaming input モードで動かします。SDK は初回利用時に読み込まれる **optional peer dependency** なので、この transport を使う場合は `@headless-core/core` と一緒にインストールしてください。

```sh
npm install @anthropic-ai/claude-agent-sdk
```

他の常駐 transport と異なり、`sdk` session は session ごとに Claude Code プロセス（会話ごとに 1 つの SDK query）を持ちます。`reset()` は query を作り直し、session id も変わります。認証は SDK / Claude Code の規則に従います（`ANTHROPIC_API_KEY`、または既存の Claude Code ログイン）。headless posture は claude の `cli` 経路（`--tools ""`）と同じで、built-in tool は無効（`tools: []`）、`permissionMode: "dontAsk"` で事前許可のない操作は拒否、既定の `persistSession: false` では会話をメモリ上に保持します（ツールを有効にする場合はツール使用（claude）参照）。`CLAUDE_SDK_BIN` にインストール済みの `claude` を指定すると、SDK 同梱の実行ファイルの代わりにそれを使います（`pathToClaudeCodeExecutable`）。`setModel()` は query の `setModel()` を呼び、effort は `applyFlagSettings({ effortLevel })` で適用します。`default` を渡すとそれぞれの上書きを解除します。`getAvailableModels()` は SDK の `supportedModels()` を返し、effort は送信前に各 model の `supportedEffortLevels` で検証されます。

agy の `acp` transport は `agy` CLI ではなく、独立バイナリの `agy_acp_server`（ACP レジストリの `antigravity-acp`）を起動します。`AGY_ACP_BIN`、または PATH 上の `agy_acp_server` / `agy_acp_server.par`（Windows は `agy_acp_server.exe`）から解決されます。model と reasoning effort は session の ACP config option 経由で適用されます: level 埋め込み variant id（`gemini-3-8-flash-low`）が advertise されていればそれを選択し、それ以外の flag 範囲内の level は session の effort 系 option（`effort`、`thought_level` など）へ送ります。

#### `agy_acp_server` のインストール

`acp` transport には Google Antigravity 公式の ACP server が必要です。[ACP レジストリ](https://github.com/agentclientprotocol/registry/blob/main/antigravity-acp/agent.json)（registry id `antigravity-acp`、binary `agy_acp_server.par`。Windows は `agy_acp_server.exe`）で配布されています。最新バージョンと各 platform のダウンロード URL はレジストリを確認してください。以下は [setup wiki](https://github.com/taiyop/headless_core/wiki/Antigravity-ACP-Server-(agy_acp_server)-%E3%81%AE%E3%82%BB%E3%83%83%E3%83%88%E3%82%A2%E3%83%83%E3%83%97) の手順に沿った macOS での例です:

```sh
mkdir -p ~/.local/share/antigravity-acp && cd ~/.local/share/antigravity-acp
uname -m   # arm64（Apple Silicon）または x86_64（Intel）
curl -L -o agy-acp.zip \
  https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.2.1-darwin-arm64.zip
# Intel Mac は ...-darwin-x86_64.zip。Linux / Windows はレジストリ参照
unzip agy-acp.zip && chmod +x agy_acp_server.par
xattr -cr ~/.local/share/antigravity-acp   # Gatekeeper にブロックされた場合のみ
```

その後、`AGY_ACP_BIN=~/.local/share/antigravity-acp/agy_acp_server.par` を設定するか、symlink で PATH に置きます:

```sh
mkdir -p ~/.local/bin
ln -s ~/.local/share/antigravity-acp/agy_acp_server.par ~/.local/bin/agy_acp_server
```

server は `~/.gemini/` 配下の Antigravity credential（Antigravity app / `agy` CLI と共通）で Google アカウント認証を行います。先にそちらでサインインしておけば、`initialize` / `session/new` は非対話で通ります。

grok の `acp` transport は `cli` transport と同じ Grok Build バイナリ（`grok` または `GROK_BIN`）から `grok agent --always-approve stdio` を起動します — 別途 server のインストールは不要です。認証は `cached_token` method（`~/.grok/auth.json`）で行うため、先に `grok login`（または TUI）で一度サインインしてください。`session/new` は `models` カタログと `model` / `reasoning_effort` の config option を提示し、`setModel()` は model を選択したうえで effort を session の effort option へ適用します。effort は各 model が advertise する level（reasoning 対応 model では `low` / `medium` / `high` / `xhigh`）に対して検証されます。`default` を渡すと session 開始時の model / effort に戻ります。

devin の ACP session では、`model` config option が thinking level 埋め込みの variant uid（`swe-2-high`、`claude-opus-5-5-medium`）を提示する一方、`models.json` には通常 family slug（`swe-2`、`claude-opus-5.5`）が入ります。`setModel()` / session 作成時は、effort 合成 uid（`claude-opus-5.5` + `high` → `claude-opus-5-5-high`）→ 完全一致 / dashed 化した id → family が提示する唯一の variant（`swe-2` → `swe-2-high`、`gpt-6-astra` → `gpt-6-astra-medium`）の順に解決します。残った effort は session が `thought_level` config option を持つ場合にそこへ適用します。`default` を渡すと session 開始時の model / thought level に戻ります。

## Progress events

`onProgress` は `ProgressEvent` を受け取ります（`headless.run()` と `session.run()` で共通）。

| state | `partialOutput` | 備考 |
| --- | --- | --- |
| `starting` | — | `message` に provider 名 |
| `running` | **差分**（その時点までの累積ではない）。chunk を連結するとストリーミングされた出力になる | 思考・ツール呼び出し・計画は、代わりに `thought` / `toolUse` / `plan` を持つ `running` event で届く |
| `completed` | 最終出力全体（戻り値と同じ） | |
| `failed` | 失敗までに得られた出力 | timeout / abort は `error.kind: "agent_stopped"` |
| `fallback` | — | `onFallback` を呼ぶ直前 |

`running` event は本文のほかに、エージェントが何をしているかを全 provider 共通の形で運びます。表示コードは provider を意識せずに 1 つで済みます。

| フィールド | 内容 |
| --- | --- |
| `thought` | 思考テキストの差分（要約された思考を含む）。`partialOutput` と同じ event には入らず、最終出力にも混ざらない |
| `toolUse` | ツール呼び出し: `{ id, name, status, kind?, title?, locations?, input?, output?, parentToolUseId? }`。`id` ごとにマージする。title や input が後から確定すると `started` が再送され、最後に `completed` / `failed` / `denied` のどれかが 1 回だけ届く |
| `toolUse.kind` | `ToolKind`（ACP に準拠）: `read` / `edit` / `delete` / `move` / `search` / `execute` / `think` / `fetch` / `other` |
| `toolUse.title` | 人が読む 1 行の説明（例: `git status`、`src/index.ts`、検索クエリ）。最大 `TOOL_TITLE_LIMIT`（200）文字 |
| `toolUse.locations` | 読んだ・変更したファイル: `{ path, line? }[]` |
| `toolUse.output` | 結果のテキスト。`TOOL_OUTPUT_LIMIT`（8192）文字で切り詰め |
| `sessionId` | `completed` イベントに付くプロバイダーの会話 ID。報告がある場合に設定される |
| `usage` | `completed` イベントに付くトークン数や USD コスト。Codex は会話累計を `scope: "session"` で返す。Claude のトークン数はターン単位で、累計コストには `costScope: "session"` が付く。内訳は transport の報告に従う |
| `plan` | 作業計画。毎回、全体のスナップショット: `{ content, status: "pending" \| "in_progress" \| "completed", priority? }[]` |

```ts
await headless.run({
  agent: { provider: "codex" },
  prompt: "ファイル一覧を見てから README を読んで",
  onProgress(event) {
    if (event.thought) renderThinking(event.thought);
    else if (event.toolUse) renderToolCall(event.toolUse); // event.toolUse.id ごとにマージ
    else if (event.plan) renderPlan(event.plan);
    else if (event.state === "running" && event.partialOutput) appendAnswer(event.partialOutput);
  }
});
```

provider / transport ごとの対応:

| provider | transport | 本文の差分 | 思考 | ツール | 計画 |
| --- | --- | --- | --- | --- | --- |
| claude | `cli` | ✓ | ✓ ¹ | ✓（`agent.tools` 指定時） | ✓ TodoWrite ² |
| claude | `sdk` | ✓ | ✓ ¹ | ✓（`agent.tools` 指定時） | ✓ TodoWrite ² |
| codex | `cli` | メッセージ単位 ³ | ✓ reasoning item | ✓ コマンド・ファイル変更・Web 検索・MCP | ✓ `todo_list` |
| codex | `app-server` | ✓ | ✓ reasoning の差分 | ✓ コマンド・ファイル変更・Web 検索・MCP | ✓ `turn/plan/updated` |
| agy | `cli` | ✓ | —（agy は思考のトークン数しか出さない） | ✓ | — |
| agy | `acp` | ✓ | ✓ server が thought chunk を送る場合 | ✓ | ✓ server が plan を送る場合 |
| grok | `cli` | ✓ | ✓ | ✓ | ✓ `todo_write` の todo リスト ² |
| grok | `acp` | ✓ | ✓ | ✓ | ✓ |
| devin | `cli` | stdout のまま | — | — | — |
| devin | `acp` | ✓ | ✓ | ✓ | ✓ |
| mistral | `cli` | ✓ (per completed message) | ✓ | ✓ (per completed call) | — |
| mistral | `acp` | ✓ | ✓ | ✓ | ✓ |

¹ claude 2.1.312 は thinking の差分を空のテキストで送る（thinking display が `updates`）ため、この build では `thought` は届きません。CLI / SDK が思考テキストを送れば、そのまま転送します。
² ツールが使える環境で実際に使われた場合のみ。claude 2.1.312 には TodoWrite がなく、grok の `todo_write` の入力形式は未確認です。
³ `codex exec --json` はエージェントのメッセージを、トークン単位ではなく 1 件ずつまとめて送ります。

devin の CLI には構造化出力がありません（人間向けの `--verbosity` だけで、パースはしません）。devin の思考やツールを表示したいときは `transport: "acp"` を使ってください。

構造化出力は codex-cli 0.159.3（`exec --json`）、claude 2.1.312（`stream-json`）、agy 1.4.10（`--output-format stream-json`）、grok 1.0.70（`--output-format streaming-messages-json`）で確認しています。これらのオプションがない古い build は `cli` transport では使えません。

### 生のイベントを見る

`HEADLESS_CORE_DEBUG_EVENTS=1`（`createHeadlessCore({ env })` またはプロセスの環境変数）を指定すると、各 transport が受け取った生のイベントを 1 行の JSON として stderr に出します。対象は CLI の stdout のイベント、codex app-server の通知、ACP の `session/update` の params、Agent SDK のメッセージです。

```bash
HEADLESS_CORE_DEBUG_EVENTS=1 node app.mjs 2> events.jsonl
# {"headlessCoreEvent":"codex:cli","event":{"type":"item.completed","item":{...}}}
```

変数がなければ何も出力しません。

## ツール使用（claude）

既定ではすべての実行がテキスト入出力のみです。claude は `--tools ""`（cli）/ `tools: []`（sdk）で起動するため、リポジトリの clone や Web の閲覧はできません。`agent.tools` を指定すると有効になります。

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
  prompt: "https://github.com/owner/repo を clone して README の要点を述べて",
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

| field | 説明 |
| --- | --- |
| `allow` | 使える組み込みツール。`tools` 未指定、または `allow` が空なら従来どおりテキストのみ（引数も従来と同一） |
| `permissionMode` | `dontAsk`（既定）: 事前許可された呼び出しだけ実行。`acceptEdits`: さらに `cwd` 内のファイル編集を許可。`bypassPermissions`: 権限チェックなし |
| `allowedRules` | 事前許可ルール（claude の `--allowedTools`）。例: `Bash(git clone:*)`。複合コマンド（`cd x && git clone ...`）は `git clone` のルールに一致しない |

| transport | 変換 |
| --- | --- |
| `cli` | `--output-format stream-json --verbose --include-partial-messages --tools <allow を "," 区切り> --permission-mode <mode> --permission-prompts none [--allowedTools <rules...>] -- <prompt>` |
| `sdk` | `tools`、`permissionMode`、`allowedTools`、`permissionPrompts: "none"`（`bypassPermissions` のときは `allowDangerouslySkipPermissions` も） |

- 許可待ちで止まることはありません。許可されていない操作はその場で拒否され、Claude にその旨が伝わって実行が続きます。拒否は `status: "denied"` の `toolUse` event として通知され、run は正常に完了します。一方 timeout は `error.kind: "agent_stopped"` で失敗するため区別できます。
- `toolUse` event: `started`（`input`、`kind`、`title` 付き）→ `completed` / `failed`（ツール側のエラー、`output` 付き）または `denied`（理由が `output`）。subagent 内の呼び出しには `parentToolUseId` が付きます。`partialOutput` に流れるのはトップレベルのテキストだけ（subagent のテキストは除外）で、`result` メッセージが最終出力になります。
- エージェントの作業場所は `cwd` です。`HeadlessCoreConfig.cwd`、または `run()` / `createSession()` ごとの `cwd`（会話ごとに clone 先を分ける場合など）。`cli` transport は常に `stream-json` で実行します。テキストのみの実行は `--tools ""` を付け、`--output-format text` が出力していたのと同じ `result` のテキストを返します。
- claude 以外の provider に `agent.tools` を渡すと `ToolsError`（`UNSUPPORTED_TOOLS`）、形式が不正なら `INVALID_TOOLS` になります。どちらも `onFallback` には回りません。
- ツールを使う実行はテキスト回答より時間がかかるため、`timeoutMs` を長めにしてください。

## サンドボックスと追加の書き込み先

Codex（`cli`、`app-server`）と Claude（`cli`、`sdk`）で `agent.sandbox` を指定できます。省略時は各 transport の既定動作が適用されます。Codex の既定値は `read-only` で、全モードの承認ポリシーは `never` です。

| モード | Codex | Claude |
| --- | --- | --- |
| `read-only` | ファイルシステムを読み取り専用にする | `dontAsk` で Read、Grep、Glob を許可する |
| `workspace-write` | 作業領域と追加ディレクトリへの書き込みを許可する | `acceptEdits` でファイル編集を許可し、Bash は Claude Code の OS サンドボックス内で実行する |
| `full-access` | `danger-full-access` を指定する | Bash サンドボックスを無効にし、既定のツールを `bypassPermissions` で実行する |

Claude の制限付きモードでは使える組み込みツールを絞り、厳格な MCP 設定を使います。`agent.tools.allow` でツールをさらに絞れます。`workspace-write` には OS サンドボックスが必要です。プロバイダーの管理ポリシーとファイル保護も適用されます。他の provider に明示的なモードを渡すと `UNSUPPORTED_SANDBOX`、不正な値や設定の衝突は `INVALID_SANDBOX` になります。

`workspace-write` の `agent.writableDirs` は絶対パスと `cwd` からの相対パスに対応します。Git worktree でエージェントが Git の管理情報を更新する場合は、該当する管理ディレクトリを追加します。

```ts
await headless.run({
  agent: { provider: "codex", sandbox: "workspace-write", writableDirs: [gitCommonDir] },
  cwd: worktreePath,
  env: { JOB_ID: jobId },
  prompt: "失敗しているテストを修正し、再実行してください。"
});
```

## ジョブごとの環境変数と会話履歴

`run()` と `createSession()` の `env` は、Core の `env`（未設定なら `process.env`）をキー単位で上書きします。値に `undefined` を指定したキーは渡しません。

`persistSession: true` を指定すると、対応する transport で履歴を保存できます。`completed` イベントの `sessionId` または `session.id` を記録し、同じ provider、transport、作業ディレクトリ、履歴の保存先を使って `resumeSessionId` で再開します。

```ts
const agent = { provider: "codex", transport: "app-server" } as const;
let sessionId: string | undefined;
await headless.run({
  agent, cwd, persistSession: true, prompt: "失敗しているテストの原因を調べてください。",
  onProgress(event) {
    if (event.state === "completed") sessionId = event.sessionId;
  }
});

if (sessionId) {
  await headless.run({
    agent, cwd, resumeSessionId: sessionId, prompt: "先ほどの修正案を実装してください。"
  });
}
```

| Transport | 履歴の保存と再開 |
| --- | --- |
| Codex CLI、Claude CLI | 既定で CLI に履歴を保存します。`persistSession: false` で保存を無効にできます。`createSession()` に `persistSession: true` または `resumeSessionId` を渡すと、次のターンに会話を引き継ぎます。 |
| Codex app-server、Claude SDK | 既定ではメモリ上に履歴を保持します。再開したい会話は開始時に `persistSession: true` を指定します。 |
| ACP | エージェントが `session/resume` または `session/load` を通知する場合に対応します。`persistSession: true` でクローズ後にも履歴を残します。保存先と保持期間はエージェントが決めます。 |

`resumeSessionId` を指定すると履歴保存も有効になります。同じ会話は一度に一つのワーカーで操作してください。`reset()` で新しい会話を開始でき、保存済みの履歴は以前の ID で再開できます。

## Reasoning effort

`agent.reasoningEffort` は全 provider 共通の語彙を受け付けます:

```ts
type Effort = "default" | "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
```

各値は互換ではありません:

- `default` — effort を明示指定しない。provider / CLI / model のデフォルトが使われます。`reasoningEffort` 未指定と同じ挙動です。
- `none` — reasoning / thinking を完全に無効化します。`minimal` とは別物で、model が本当の OFF（advertise された `none` level や non-thinking variant）を持つ場合のみ有効です。`minimal` / `low` への暗黙変換は行いません。
- `minimal` — reasoning を OFF にせず動く最小 level で、「OFF」ではありません。
- `low` / `medium` / `high` / `xhigh` / `max` — 対応範囲内で段階的な effort。

各 adapter は level を provider 固有の仕組みに変換し、リクエスト送信**前**に model capability に照らして検証します（capability は `codex debug models`、app-server `model/list`、`devin models list`、ACP config option、`agy models` など runtime から取得）。非対応の値は `EffortError` になります:

- `INVALID_EFFORT` — 語彙外の値（例: `"banana"`）。
- `UNSUPPORTED_EFFORT` — 値は有効だが選択した model が表現できない。エラーメッセージに model の supported efforts を列挙し、暗黙のフォールバックは行いません。

provider 別の変換:

| provider | 仕組み | 備考 |
| --- | --- | --- |
| Codex | `model_reasoning_effort`（CLI `-c` / app-server `turn/start` の `effort`） | level はそのまま透過。`supported_reasoning_levels` / `supportedReasoningEfforts` で model ごとの対応を検証。`default` はパラメータ自体を送らない |
| Claude Code | `--effort`（cli）/ Agent SDK の `effort` option と `effortLevel` flag setting（sdk） | `low`, `medium`, `high`, `xhigh`, `max`。`sdk` では `supportedModels()` の model ごとの対応 level で検証 |
| Grok | `--effort`（cli）/ ACP `reasoning_effort` config option（acp） | `low`, `medium`, `high`, `xhigh`。`acp` では session の `models` カタログから model ごとの対応を検証 |
| Mistral Vibe | ACP `thinking` config option | CLI accepts only `default`; ACP validates advertised levels and maps `none` to `off` |
| Agy（Gemini 系） | level 埋め込み variant id（`--model gemini-3-8-flash-low`）または `--effort` | 要求 level を持つ variant が優先。`none` は明示的な non-thinking variant（`gemini-2-5-flash-none`）にのみマップし、`minimal` へは変換しない。それ以外の flag 範囲内の level は `--effort low|medium|high` |
| Devin | variant uid（`--model <model>-<level>`）または ACP `thought_level` | `none` は明示的な non-reasoning variant（`gpt-5-4-none`、または thinking variant と並ぶ level 無しの sibling）にのみマップ — 機械的な `<model>-none` は生成しない。その他の level も advertised variant か `thought_level` に一致する必要がある |

capability を取得できなかった場合、codex / agy は provider 側の検証に委譲します。devin の `none` は advertise された variant のみが担えるため、catalog 無しでは常に reject します。

### transport ごとの capability 差異（devin）

devin の capability は transport ごとに読み取られ、両者は一致しないことがあります:

- `cli` — `devin models list` が全 variant uid を提示します（`gpt-6-luna-none`、`gpt-5-4-none` など non-thinking variant を含む）。
- `acp` — session の `model` config option は**精選された subset**（例: `gpt-6-luna-medium` のみ）しか提示せず、`session/set_config_option` はその一覧外の値を拒否します（`Invalid value ... for config option 'model'`）。

そのため、`cli` では使える effort が `acp` では非対応になりえます: `gpt-6-luna` + `none` は `cli` では `gpt-6-luna-none` に解決されますが、`acp` では session がその variant を提示していないため `UNSUPPORTED_EFFORT` になります。エラーの `supportedEfforts` は常に選択した transport の実際の選択肢を反映します。

## Options

### `createHeadlessCore`

| option | description |
| --- | --- |
| `cwd` | Agent CLI を実行する作業ディレクトリ。`run()` / `createSession()` の `cwd` で呼び出しごとに上書きできる |
| `timeoutMs` | デフォルトの実行 timeout。未指定時は 120 秒 |
| `env` | Agent CLI に渡す環境変数 |

### `run`

| option | description |
| --- | --- |
| `agent.provider` | `codex`、`claude`、`grok`、`agy`、`devin` |
| `agent.transport` | `cli`（デフォルト）、`app-server`（codex）、`acp`（agy、grok、devin）、`sdk`（claude）。Persistent sessions 参照 |
| `agent.model` | provider に渡す model id。`default` の場合は `--model` を渡さない |
| `agent.reasoningEffort` | 共通 effort 語彙（`default`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`）。`default` / 未指定は effort を送らない。非対応値は `EffortError`。Reasoning effort 参照 |
| `agent.sandbox` | Codex、Claude の `read-only`、`workspace-write`、`full-access` |
| `agent.writableDirs` | `workspace-write` の追加書き込み先 |
| `env` | 実行またはセッションごとの環境変数の上書き |
| `persistSession` | 対応する transport で会話履歴を保存する |
| `resumeSessionId` | 保存済みの会話 ID を指定して再開する |
| `agent.tools` | ツール使用のオプトイン（claude のみ）: `{ allow, permissionMode?, allowedRules? }`。未指定ならツールなし。ツール使用（claude）参照 |
| `prompt` | Agent CLI に渡す指示 |
| `cwd` | この実行の作業ディレクトリ（`createHeadlessCore({ cwd })` を上書き） |
| `onProgress` | 状態変化と途中出力の callback。Progress events 参照 |
| `onFallback` | 失敗時の fallback callback |
| `signal` | 実行を中断する `AbortSignal` |
| `timeoutMs` | この実行だけの timeout |

### Mistral Vibe

`provider: "mistral"` で Mistral Vibe 3.1 以降を利用できます。[公式手順](https://github.com/mistralai/mistral-vibe)でインストール・サインインを済ませてください。`vibe` と `vibe-acp` は同じ認証情報を利用します。Headless Core からブラウザ認証は開始しません。

```ts
const output = await headless.run({
  agent: { provider: "mistral" },
  prompt: "このプロジェクトを説明して"
});
const session = await headless.createSession({
  agent: { provider: "mistral", transport: "acp" }
});
const models = await session.getAvailableModels();
await session.run({ prompt: "このプロジェクトを説明して" });
await session.close();
await headless.shutdown();
```

CLI は `vibe --agent ask --output streaming --prompt ...` を使い、完了した history entry ごとに本文・思考・ツール結果を通知します。戻り値は最後の assistant message です。ACP も `ask` モードを選択し、権限要求は拒否するため、確認入力で停止しません。model は API のモデル名ではなく、カスタム設定も含む Vibe の **alias** を指定します。`default` は Vibe の設定値を使います。`models inspect` は推論プロンプトを送らずに ACP から alias を取得します。実行ファイルは `VIBE_BIN` / `VIBE_ACP_BIN` で変更できます。

CLI の effort は省略または `default` のみで、明示指定は `UNSUPPORTED_EFFORT` になります。ACP は提示された `thinking` level を検証し、`none` を `off` に変換します。model / effort に `default` を明示すると session 開始時の値へ戻ります。

## Supported Agents

| agent | binary | model option | reasoning effort |
| --- | --- | --- | --- |
| Codex | `codex` or `CODEX_BIN` | `--model` | `--config model_reasoning_effort="..."` |
| Claude Code | `claude` or `CLAUDE_BIN`（cli）; `@anthropic-ai/claude-agent-sdk`（sdk。`CLAUDE_SDK_BIN` で使う `claude` 本体を指定） | `--model`（cli）/ SDK の `model` option（sdk） | `--effort`（cli）/ SDK の `effort` option（sdk） |
| Grok | `grok` or `GROK_BIN`（両 transport 共通。acp は `grok agent --always-approve stdio` を起動） | `--model`（cli）/ ACP `model` config option（acp） | `--effort low|medium|high|xhigh`（cli）/ ACP `reasoning_effort` config option（acp） |
| Agy | `agy` or `AGY_BIN`（cli）; `agy_acp_server` or `AGY_ACP_BIN`（acp） | `--model` | level 埋め込み variant id が優先（`gemini-3-8-flash-low`）、それ以外は `--effort low|medium|high`（cli）または ACP effort config option（acp）。`none` は advertise された non-thinking variant が必要 |
| Devin | `devin` or `DEVIN_BIN` | `--model` | model uid に折り畳む: `model` + effort は `--model <model>-<effort>` になる（例: `claude-opus-5` + `high` -> `claude-opus-5-high`）。model の明示指定が必要。advertise された variant のみ使用 — `none` は明示的な non-reasoning variant にマップ、無ければエラー |
| Mistral Vibe (`mistral`) | `vibe` / `VIBE_BIN` (cli); `vibe-acp` / `VIBE_ACP_BIN` (acp) | `--model <alias>` (cli) / ACP `model` option | CLI: `default` only; ACP: advertised `thinking` levels (`none` → `off`) |

### Headless 時のツール / 権限

| agent | Headless 時の挙動 |
| --- | --- |
| Codex | `agent.sandbox` で選択したモードと、承認ポリシー `never` を使用する。`codex exec --json` では最後のエージェントメッセージを出力にし、stderr はエラーメッセージに使う |
| Claude Code | `--tools ""`（ツール無効・テキスト入出力のみ）と `--output-format stream-json --verbose --include-partial-messages`。`sdk` transport も同じ posture（`tools: []` と `permissionMode: "dontAsk"`）。`agent.tools` でツールを有効にでき、その場合も許可待ちで止まらない（ツール使用（claude）参照）。prompt は `--` の後に渡す |
| Agy | 非対話の `--print` でもツール実行とファイル書き込み（画像生成など）ができるよう、`--dangerously-skip-permissions` と `--mode accept-edits` を付与する。`--print-timeout` は実行の `timeoutMs` に合わせる。`--output-format stream-json` で実行する（`--print` は prompt を値として受け取るので、その前に置く）。ツールがそれでも自動拒否された場合、Agy は stdout 空のまま exit 0 で stderr に通知を出すことがあり、そのときは失敗として扱う。`acp` transport でも同じ posture を維持する: session は編集可能な mode（`accept-edits` / `auto_edit` / `yolo`）を選択し、`session/request_permission` は自動承認される。 |
| Grok | 特別な sandbox フラグなし（`grok --single` の headless 実行はツール確認で停止しない）。`--output-format streaming-messages-json --include-partial-messages` で実行する。`acp` transport も同じ posture: `grok agent` を `--always-approve` で起動し、`session/request_permission` は自動承認 |
| Devin | `--print --respect-workspace-trust false --permission-mode auto`（read-only ツールのみ自動承認・ファイル書き込み不可）。prompt は `--` の後に渡す |

## Models Config

モデル候補は共有設定ファイルから読みます。

```txt
~/.config/headless-core/models.json
```

別のパスを使う場合:

```sh
HEADLESS_CORE_MODELS_PATH=./example/models.json npm run example
```

初期化:

```sh
headless-core models init
```

現在の環境から候補を確認:

```sh
headless-core models inspect
```

`inspect` は JSON を stdout に出力します。設定ファイルは上書きしません。

## CLI

```sh
headless-core models init
headless-core models inspect
headless-core usage [agent...] [--json]   # agent ごとのプラン利用残量
```

ソースチェックアウトから実行する場合は、先にビルドして `dist/cli.js` を直接呼びます(`headless-core` bin はここを指します):

```sh
npm run build                          # bin は dist/cli.js を指すので先にビルド必須
node dist/cli.js models inspect        # 全プロバイダーを inspect して JSON を stdout に出力
```

## Examples

- [example/README.md](./example/README.md): model selector 付きの最小チャット UI
- [example/app.js](./example/app.js): ブラウザ側 UI
- [example/server.mjs](./example/server.mjs): Node.js server からの実行例
- [example/models.sample.json](./example/models.sample.json): models config サンプル

## Requirements

- Node.js 20+
- 利用する Agent CLI がローカル環境にインストール済みであること
- claude の `sdk` transport を使う場合は `@anthropic-ai/claude-agent-sdk`（optional peer dependency）が必要
- agy の `acp` transport を使う場合は、公式の `agy_acp_server` バイナリが別途必要（[インストール手順](#agy_acp_server-のインストール)）
- macOS / Linux 推奨
- Windows は未検証

## Limitations

- 会話履歴は使用する provider と transport が管理します。
- retry は自動では行いません。必要な場合は `onFallback` で実装します
- provider 固有の認証、課金、rate limit は各 CLI の設定に依存します
- Agent CLI がローカルファイルを読み書きする可能性があります
- prompt、途中出力、最終結果、エラー内容が application log に残る可能性があります

## Security

`headless_core` はローカルの AI Agent CLI を実行します。本番利用では次を検討してください。

- `cwd` を必要最小限のディレクトリにする
- secret、API key、個人情報を prompt や log に含めない
- 信頼できない入力を prompt に含める場合は prompt injection を前提に扱う
- 書き込みを伴うタスクでは Git などで実行前の状態を保存する
- timeout / abort / fallback 後の後処理を application 側で定義する

## Development

```sh
npm install
npm run build
npm test
```

すべて確認する場合:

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
