import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createHeadlessCore,
  DEFAULT_MODEL_ID,
  DEFAULT_REASONING_EFFORT_ID,
  EffortError,
  SandboxError,
  type AgentSpec,
  type ProgressEvent
} from "../src/index.js";

let tmpDir: string;

/**
 * Fake CLI source that prints `expression` as the final answer in every
 * structured format headless_core reads: a claude/grok stream-json text
 * delta and `result`,
 * a `codex exec --json` agent_message + turn.completed, and an agy
 * stream-json `result`. Each converter ignores the other formats' lines.
 */
function structuredEcho(expression: string): string {
  return [
    `{ const out = ${expression};`,
    "for (const message of [",
    '  { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: out } } },',
    '  { type: "result", subtype: "success", is_error: false, result: out },',
    '  { type: "item.completed", item: { id: "m", type: "agent_message", text: out } },',
    '  { type: "turn.completed" },',
    '  { event: "result", result: { status: "SUCCESS", response: out } }',
    "]) process.stdout.write(JSON.stringify(message) + \"\\n\"); }"
  ].join(" ");
}

/** structuredEcho of the argv the fake CLI received. */
const STRUCTURED_ECHO_ARGV = structuredEcho("JSON.stringify(process.argv.slice(2))");

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(tmpdir(), "headless-core-run-test-"));
});

afterEach(async () => {
  await rm(tmpDir, { force: true, recursive: true });
});

describe("createHeadlessCore", () => {
  it("runs codex with model and reasoning effort mapped to reasoning args", async () => {
    const bin = await writeExecutable(
      "fake-codex.mjs",
      [
        "#!/usr/bin/env node",
        STRUCTURED_ECHO_ARGV
      ].join("\n")
    );
    const headless = createHeadlessCore({ env: { ...process.env, CODEX_BIN: bin } });

    const output = await headless.run({
      agent: { provider: "codex", model: "gpt-5.5", reasoningEffort: "low" },
      prompt: "hello"
    });

    expect(JSON.parse(output)).toEqual([
      "exec",
      "--json",
      "--model",
      "gpt-5.5",
      "--config",
      'approval_policy="never"',
      "--config",
      'model_reasoning_effort="low"',
      "--sandbox",
      "read-only",
      "--skip-git-repo-check",
      "--color",
      "never",
      "hello"
    ]);
  });

  it("omits model args when the default model is selected", async () => {
    const bin = await writeExecutable(
      "fake-codex-default.mjs",
      [
        "#!/usr/bin/env node",
        STRUCTURED_ECHO_ARGV
      ].join("\n")
    );
    const headless = createHeadlessCore({ env: { ...process.env, CODEX_BIN: bin } });

    const output = await headless.run({
      agent: { provider: "codex", model: DEFAULT_MODEL_ID },
      prompt: "hello"
    });

    expect(JSON.parse(output)).toEqual([
      "exec",
      "--json",
      "--config",
      'approval_policy="never"',
      "--sandbox",
      "read-only",
      "--skip-git-repo-check",
      "--color",
      "never",
      "hello"
    ]);
  });

  it("opts into workspace-write for codex CLI without enabling approvals", async () => {
    const bin = await writeExecutable("fake-codex.mjs", `#!/usr/bin/env node\n${STRUCTURED_ECHO_ARGV}\n`);
    const headless = createHeadlessCore({ env: { ...process.env, CODEX_BIN: bin } });
    const output = await headless.run({
      agent: { provider: "codex", sandbox: "workspace-write", writableDirs: ["../git metadata"] },
      cwd: tmpDir,
      prompt: "edit"
    });

    expect(JSON.parse(output)).toEqual([
      "exec",
      "--json",
      "--config",
      'approval_policy="never"',
      "--sandbox",
      "workspace-write",
      "--add-dir",
      path.resolve(tmpDir, "../git metadata"),
      "--skip-git-repo-check",
      "--color",
      "never",
      "edit"
    ]);
  });

  it.each([
    {
      agent: { provider: "codex", sandbox: "danger-full-access" as unknown as AgentSpec["sandbox"] },
      code: "INVALID_SANDBOX"
    },
    { agent: { provider: "grok", sandbox: "workspace-write" }, code: "UNSUPPORTED_SANDBOX" },
    { agent: { provider: "codex", sandbox: "read-only", writableDirs: ["."] }, code: "INVALID_SANDBOX" },
    { agent: { provider: "claude", sandbox: "read-only", tools: { allow: ["Bash"] } }, code: "INVALID_SANDBOX" }
  ] satisfies { agent: AgentSpec; code: string }[])("rejects $code before running fallback", async ({ agent, code }) => {
    const headless = createHeadlessCore();
    const onFallback = vi.fn(() => ({ type: "final" as const, output: "fallback" }));

    await expect(headless.run({ agent, prompt: "hello", onFallback })).rejects.toThrow(SandboxError);
    await expect(headless.createSession({ agent })).rejects.toMatchObject({ code });
    expect(onFallback).not.toHaveBeenCalled();
  });

  it("merges each CLI run's environment without mutating core settings", async () => {
    const bin = await writeExecutable("fake-codex-env.mjs", [
      "#!/usr/bin/env node",
      structuredEcho("JSON.stringify([process.env.JOB_ID, process.env.INHERITED, process.env.REMOVE_ME])")
    ].join("\n"));
    const env = { ...process.env, CODEX_BIN: bin, INHERITED: "base", REMOVE_ME: "keep" };
    const core = createHeadlessCore({ env });
    const results = await Promise.all(["a", "b"].map((job) => core.run({
      agent: { provider: "codex" },
      env: { JOB_ID: job, ...(job === "a" ? { REMOVE_ME: undefined } : {}) },
      prompt: "env"
    })));
    expect(results.map((result) => JSON.parse(result))).toEqual([["a", "base", null], ["b", "base", "keep"]]);
    expect(env.REMOVE_ME).toBe("keep");
  });

  it("reopens a CLI session, tracks its id and clears it on reset", async () => {
    const bin = await writeExecutable("fake-codex-resume.mjs", [
      "#!/usr/bin/env node",
      'const argv = process.argv.slice(2);',
      'const id = argv.includes("resume") ? argv[argv.indexOf("resume") + 1] : "new-id";',
      'console.log(JSON.stringify({ type: "thread.started", thread_id: id }));',
      'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: argv.join("|") } }));',
      'console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 20, cached_input_tokens: 0, output_tokens: 3 } }));'
    ].join("\n"));
    const env = { ...process.env, CODEX_BIN: bin };
    const agent = { provider: "codex", sandbox: "full-access" } satisfies AgentSpec;
    const events: ProgressEvent[] = [];
    const output = await createHeadlessCore({ env }).run({
      agent,
      prompt: "first",
      onProgress: (event) => void events.push(event)
    });
    expect(output).toContain("--sandbox|danger-full-access");
    expect(events.at(-1)).toMatchObject({
      state: "completed", sessionId: "new-id",
      usage: { scope: "session", inputTokens: 20, cachedInputTokens: 0, outputTokens: 3 }
    });

    const session = await createHeadlessCore({ env }).createSession({ agent, resumeSessionId: events.at(-1)!.sessionId });
    expect(await session.run({ prompt: "-follow-up" })).toContain("resume|new-id|--|-follow-up");
    expect(session.id).toBe("new-id");
    await session.reset();
    expect(session.id).toBeNull();
    expect(await session.run({ prompt: "fresh" })).not.toContain("|resume|");
    expect(session.id).toBe("new-id");
  });

  it("maps Claude CLI workspace-write, roots and resume to native options", async () => {
    const bin = await writeExecutable("fake-claude-sandbox.mjs", `#!/usr/bin/env node\n${STRUCTURED_ECHO_ARGV}\n`);
    const core = createHeadlessCore({ env: { ...process.env, CLAUDE_BIN: bin } });
    const dir = path.join(tmpDir, "extra");
    const output = await core.run({
      agent: { provider: "claude", sandbox: "workspace-write", writableDirs: ["extra"] },
      cwd: tmpDir,
      resumeSessionId: "claude-history",
      prompt: "edit"
    });
    const args = JSON.parse(output) as string[];
    expect(JSON.parse(args[args.indexOf("--settings") + 1]!)).toEqual({
      sandbox: {
        enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false,
        autoAllowBashIfSandboxed: true, filesystem: { disabled: false }
      }
    });
    expect(args.slice(args.indexOf("--add-dir"))).toEqual(["--add-dir", dir, "--resume", "claude-history", "--", "edit"]);
  });

  it("rejects unsupported or contradictory resume options before fallback", async () => {
    const core = createHeadlessCore();
    const onFallback = vi.fn();
    await expect(core.run({
      agent: { provider: "agy" }, resumeSessionId: "session", prompt: "hello", onFallback
    })).rejects.toMatchObject({ code: "UNSUPPORTED_SESSION_RESUME" });
    await expect(core.createSession({
      agent: { provider: "codex" }, resumeSessionId: "session", persistSession: false
    })).rejects.toMatchObject({ code: "INVALID_SESSION_OPTIONS" });
    expect(onFallback).not.toHaveBeenCalled();
  });

  it("omits reasoning effort args when the default reasoning effort is selected", async () => {
    const bin = await writeExecutable(
      "fake-codex-default-reasoning-effort.mjs",
      [
        "#!/usr/bin/env node",
        STRUCTURED_ECHO_ARGV
      ].join("\n")
    );
    const headless = createHeadlessCore({ env: { ...process.env, CODEX_BIN: bin } });

    const output = await headless.run({
      agent: { provider: "codex", model: "gpt-5.5", reasoningEffort: DEFAULT_REASONING_EFFORT_ID },
      prompt: "hello"
    });

    expect(JSON.parse(output)).toEqual([
      "exec",
      "--json",
      "--model",
      "gpt-5.5",
      "--config",
      'approval_policy="never"',
      "--sandbox",
      "read-only",
      "--skip-git-repo-check",
      "--color",
      "never",
      "hello"
    ]);
  });

  it("runs claude with model and reasoning effort mapped to effort args", async () => {
    const bin = await writeExecutable(
      "fake-claude.mjs",
      [
        "#!/usr/bin/env node",
        STRUCTURED_ECHO_ARGV
      ].join("\n")
    );
    const headless = createHeadlessCore({ env: { ...process.env, CLAUDE_BIN: bin } });

    const output = await headless.run({
      agent: { provider: "claude", model: "opus", reasoningEffort: "xhigh" },
      prompt: "hello"
    });

    expect(JSON.parse(output)).toEqual([
      "--print",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--tools",
      "",
      "--model",
      "opus",
      "--effort",
      "xhigh",
      "--",
      "hello"
    ]);
  });

  it("runs agy with skip-permissions, accept-edits, and timeout-aligned print-timeout", async () => {
    const bin = await writeExecutable(
      "fake-agy.mjs",
      [
        "#!/usr/bin/env node",
        STRUCTURED_ECHO_ARGV
      ].join("\n")
    );
    const headless = createHeadlessCore({ env: { ...process.env, AGY_BIN: bin } });

    const output = await headless.run({
      agent: { provider: "agy", model: "gemini-3.5-flash" },
      prompt: "create image",
      timeoutMs: 300_000
    });

    expect(JSON.parse(output)).toEqual([
      "--model",
      "gemini-3.5-flash",
      "--dangerously-skip-permissions",
      "--mode",
      "accept-edits",
      "--print-timeout",
      "5m",
      "--output-format",
      "stream-json",
      "--print",
      "create image"
    ]);
  });

  it("fails agy when headless mode auto-denies a command permission with empty stdout", async () => {
    const bin = await writeExecutable(
      "fake-agy-permission-denied.mjs",
      [
        "#!/usr/bin/env node",
        "process.stderr.write('jetski: no output produced — a tool required the \"command\" permission that headless mode cannot prompt for, so it was auto-denied. Add an allow-rule under permissions.allow in settings.json (e.g. command(<target>)). Alternatively, re-run with --dangerously-skip-permissions to auto-approve all tools.');",
        "process.exit(0);"
      ].join("\n")
    );
    const headless = createHeadlessCore({ env: { ...process.env, AGY_BIN: bin } });

    await expect(
      headless.run({
        agent: { provider: "agy", model: "gemini-3.5-flash" },
        prompt: "hello"
      })
    ).rejects.toThrow(/command" permission that headless mode cannot prompt/);
  });

  it("omits agy model args when the default model is selected", async () => {
    const bin = await writeExecutable(
      "fake-agy-default.mjs",
      [
        "#!/usr/bin/env node",
        STRUCTURED_ECHO_ARGV
      ].join("\n")
    );
    const headless = createHeadlessCore({
      env: { ...process.env, AGY_BIN: bin },
      timeoutMs: 120_000
    });

    const output = await headless.run({
      agent: { provider: "agy", model: DEFAULT_MODEL_ID },
      prompt: "hello"
    });

    expect(JSON.parse(output)).toEqual([
      "--dangerously-skip-permissions",
      "--mode",
      "accept-edits",
      "--print-timeout",
      "2m",
      "--output-format",
      "stream-json",
      "--print",
      "hello"
    ]);
  });

  it("runs devin in print mode with workspace trust skipped and read-only permissions", async () => {
    const bin = await writeExecutable(
      "fake-devin.mjs",
      [
        "#!/usr/bin/env node",
        "process.stdout.write(JSON.stringify(process.argv.slice(2)));"
      ].join("\n")
    );
    const headless = createHeadlessCore({ env: { ...process.env, DEVIN_BIN: bin } });

    const output = await headless.run({
      agent: { provider: "devin", model: "claude-opus-5-high" },
      prompt: "hello"
    });

    expect(JSON.parse(output)).toEqual([
      "--print",
      "--respect-workspace-trust",
      "false",
      "--permission-mode",
      "auto",
      "--model",
      "claude-opus-5-high",
      "--",
      "hello"
    ]);
  });

  it("folds devin reasoning effort into the model uid suffix", async () => {
    const bin = await writeExecutable(
      "fake-devin-effort.mjs",
      [
        "#!/usr/bin/env node",
        "process.stdout.write(JSON.stringify(process.argv.slice(2)));"
      ].join("\n")
    );
    const headless = createHeadlessCore({ env: { ...process.env, DEVIN_BIN: bin } });

    const output = await headless.run({
      agent: { provider: "devin", model: "claude-opus-5", reasoningEffort: "high" },
      prompt: "hello"
    });

    expect(JSON.parse(output)).toEqual([
      "--print",
      "--respect-workspace-trust",
      "false",
      "--permission-mode",
      "auto",
      "--model",
      "claude-opus-5-high",
      "--",
      "hello"
    ]);
  });

  it("replaces an existing devin model level suffix with the selected effort", async () => {
    const bin = await writeExecutable(
      "fake-devin-effort-replace.mjs",
      [
        "#!/usr/bin/env node",
        "process.stdout.write(JSON.stringify(process.argv.slice(2)));"
      ].join("\n")
    );
    const headless = createHeadlessCore({ env: { ...process.env, DEVIN_BIN: bin } });

    const output = await headless.run({
      agent: { provider: "devin", model: "claude-opus-5-medium-fast", reasoningEffort: "xhigh" },
      prompt: "hello"
    });

    expect(JSON.parse(output)).toEqual([
      "--print",
      "--respect-workspace-trust",
      "false",
      "--permission-mode",
      "auto",
      "--model",
      "claude-opus-5-xhigh-fast",
      "--",
      "hello"
    ]);
  });

  it("converts dotted devin family slugs when folding the effort", async () => {
    const bin = await writeExecutable(
      "fake-devin-effort-dotted.mjs",
      [
        "#!/usr/bin/env node",
        "process.stdout.write(JSON.stringify(process.argv.slice(2)));"
      ].join("\n")
    );
    const headless = createHeadlessCore({ env: { ...process.env, DEVIN_BIN: bin } });

    const output = await headless.run({
      agent: { provider: "devin", model: "gpt-5.6-sol", reasoningEffort: "low" },
      prompt: "hello"
    });

    expect(JSON.parse(output)).toEqual([
      "--print",
      "--respect-workspace-trust",
      "false",
      "--permission-mode",
      "auto",
      "--model",
      "gpt-5-6-sol-low",
      "--",
      "hello"
    ]);
  });

  it("rejects devin reasoning effort when the default model is selected", async () => {
    const bin = await writeExecutable(
      "fake-devin-effort-default.mjs",
      [
        "#!/usr/bin/env node",
        "process.stdout.write(JSON.stringify(process.argv.slice(2)));"
      ].join("\n")
    );
    const headless = createHeadlessCore({ env: { ...process.env, DEVIN_BIN: bin } });

    await expect(
      headless.run({
        agent: { provider: "devin", model: DEFAULT_MODEL_ID, reasoningEffort: "high" },
        prompt: "hello"
      })
    ).rejects.toThrow(/devin reasoningEffort requires an explicit agent\.model/);
  });

  it("omits devin model args when the default model is selected", async () => {
    const bin = await writeExecutable(
      "fake-devin-default.mjs",
      [
        "#!/usr/bin/env node",
        "process.stdout.write(JSON.stringify(process.argv.slice(2)));"
      ].join("\n")
    );
    const headless = createHeadlessCore({ env: { ...process.env, DEVIN_BIN: bin } });

    const output = await headless.run({
      agent: { provider: "devin", model: DEFAULT_MODEL_ID },
      prompt: "hello"
    });

    expect(JSON.parse(output)).toEqual([
      "--print",
      "--respect-workspace-trust",
      "false",
      "--permission-mode",
      "auto",
      "--",
      "hello"
    ]);
  });

  it("runs grok with model and reasoning effort mapped to effort args", async () => {
    const bin = await writeExecutable(
      "fake-grok-args.mjs",
      [
        "#!/usr/bin/env node",
        STRUCTURED_ECHO_ARGV
      ].join("\n")
    );
    const headless = createHeadlessCore({ env: { ...process.env, GROK_BIN: bin } });

    const output = await headless.run({
      agent: { provider: "grok", model: "grok-4.5", reasoningEffort: "medium" },
      prompt: "hello"
    });

    expect(JSON.parse(output)).toEqual([
      "--model",
      "grok-4.5",
      "--effort",
      "medium",
      "--output-format",
      "streaming-messages-json",
      "--include-partial-messages",
      "--single",
      "hello"
    ]);
  });

  it("omits grok effort args when the default reasoning effort is selected", async () => {
    const bin = await writeExecutable(
      "fake-grok-default-reasoning-effort.mjs",
      [
        "#!/usr/bin/env node",
        STRUCTURED_ECHO_ARGV
      ].join("\n")
    );
    const headless = createHeadlessCore({ env: { ...process.env, GROK_BIN: bin } });

    const output = await headless.run({
      agent: { provider: "grok", model: DEFAULT_MODEL_ID, reasoningEffort: DEFAULT_REASONING_EFFORT_ID },
      prompt: "hello"
    });

    expect(JSON.parse(output)).toEqual([
      "--output-format",
      "streaming-messages-json",
      "--include-partial-messages",
      "--single",
      "hello"
    ]);
  });

  it("emits progress events and returns stdout", async () => {
    const bin = await writeExecutable(
      "fake-grok.mjs",
      [
        "#!/usr/bin/env node",
        structuredEcho("'ok'")
      ].join("\n")
    );
    const events: ProgressEvent[] = [];
    const headless = createHeadlessCore({ env: { ...process.env, GROK_BIN: bin } });

    const output = await headless.run({
      agent: { provider: "grok", model: "grok-build" },
      prompt: "hello",
      onProgress(event) {
        events.push(event);
      }
    });

    expect(output).toBe("ok");
    expect(events.map((event) => event.state)).toContain("starting");
    expect(events.map((event) => event.state)).toContain("running");
    expect(events.map((event) => event.state)).toContain("completed");
  });

  it("can rerun through fallback", async () => {
    const codexBin = await writeExecutable(
      "fake-codex-fail.mjs",
      [
        "#!/usr/bin/env node",
        "process.stderr.write('rate limit');",
        "process.exit(1);"
      ].join("\n")
    );
    const grokBin = await writeExecutable(
      "fake-grok-success.mjs",
      [
        "#!/usr/bin/env node",
        structuredEcho("'fallback ok'")
      ].join("\n")
    );
    const headless = createHeadlessCore({
      env: { ...process.env, CODEX_BIN: codexBin, GROK_BIN: grokBin }
    });

    const output = await headless.run({
      agent: { provider: "codex", model: "gpt-5.5" },
      prompt: "hello",
      onFallback({ error, prompt }) {
        expect(error.kind).toBe("rate_limit");
        return {
          type: "rerun",
          agent: { provider: "grok", model: "grok-build" },
          prompt
        };
      }
    });

    expect(output).toBe("fallback ok");
  });

  describe("reasoning effort", () => {
    // A codex CLI that answers `debug models` with a capability catalog and
    // echoes argv otherwise.
    async function fakeCodexWithCatalog(): Promise<string> {
      return writeExecutable(
        "fake-codex-catalog.mjs",
        [
          "#!/usr/bin/env node",
          "const args = process.argv.slice(2);",
          'if (args[0] === "debug" && args[1] === "models") {',
          "  process.stdout.write(JSON.stringify({ models: [",
          '    { slug: "gpt-5.5", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "xhigh" }] },',
          '    { slug: "gpt-6", supported_reasoning_levels: [{ effort: "none" }, { effort: "minimal" }, { effort: "low" }, { effort: "max" }] }',
          "  ] }));",
          "} else {",
          `  ${STRUCTURED_ECHO_ARGV}`,
          "}"
        ].join("\n")
      );
    }

    it("maps codex none to model_reasoning_effort on a model that supports it", async () => {
      const bin = await fakeCodexWithCatalog();
      const headless = createHeadlessCore({ env: { ...process.env, CODEX_BIN: bin } });

      const output = await headless.run({
        agent: { provider: "codex", model: "gpt-6", reasoningEffort: "none" },
        prompt: "hello"
      });

      expect(JSON.parse(output)).toContain('model_reasoning_effort="none"');
    });

    it("maps codex minimal to model_reasoning_effort on a model that supports it", async () => {
      const bin = await fakeCodexWithCatalog();
      const headless = createHeadlessCore({ env: { ...process.env, CODEX_BIN: bin } });

      const output = await headless.run({
        agent: { provider: "codex", model: "gpt-6", reasoningEffort: "minimal" },
        prompt: "hello"
      });

      expect(JSON.parse(output)).toContain('model_reasoning_effort="minimal"');
    });

    it("rejects codex none on a model without it, listing supported efforts", async () => {
      const bin = await fakeCodexWithCatalog();
      const headless = createHeadlessCore({ env: { ...process.env, CODEX_BIN: bin } });

      const failure = await headless
        .run({
          agent: { provider: "codex", model: "gpt-5.5", reasoningEffort: "none" },
          prompt: "hello"
        })
        .catch((cause) => cause);

      expect(failure).toBeInstanceOf(EffortError);
      expect(failure.code).toBe("UNSUPPORTED_EFFORT");
      expect(failure.message).toContain('does not support reasoning effort "none"');
      expect(failure.message).toContain("low, medium, high, xhigh");
      expect(failure.supportedEfforts).toEqual(["low", "medium", "high", "xhigh"]);
    });

    it("rejects an invalid effort string before contacting the provider", async () => {
      const bin = await writeExecutable(
        "fake-codex-invalid-effort.mjs",
        ["#!/usr/bin/env node", STRUCTURED_ECHO_ARGV].join("\n")
      );
      const headless = createHeadlessCore({ env: { ...process.env, CODEX_BIN: bin } });

      const failure = await headless
        .run({
          agent: { provider: "codex", model: "gpt-5.5", reasoningEffort: "banana" },
          prompt: "hello"
        })
        .catch((cause) => cause);

      expect(failure).toBeInstanceOf(EffortError);
      expect(failure.code).toBe("INVALID_EFFORT");
      expect(failure.message).toContain('Unknown reasoning effort "banana"');
    });

    it("treats omitted effort and explicit default identically", async () => {
      const bin = await writeExecutable(
        "fake-codex-default-equivalence.mjs",
        ["#!/usr/bin/env node", STRUCTURED_ECHO_ARGV].join("\n")
      );
      const headless = createHeadlessCore({ env: { ...process.env, CODEX_BIN: bin } });

      const omitted = JSON.parse(
        await headless.run({ agent: { provider: "codex", model: "gpt-5.5" }, prompt: "hello" })
      ) as string[];
      const explicit = JSON.parse(
        await headless.run({
          agent: { provider: "codex", model: "gpt-5.5", reasoningEffort: "default" },
          prompt: "hello"
        })
      ) as string[];

      expect(explicit).toEqual(omitted);
      expect(omitted.join(" ")).not.toContain("model_reasoning_effort");
    });

    // An agy CLI that answers `models` with an id<TAB>name listing.
    async function fakeAgyWithCatalog(): Promise<string> {
      return writeExecutable(
        "fake-agy-catalog.mjs",
        [
          "#!/usr/bin/env node",
          "const args = process.argv.slice(2);",
          'if (args[0] === "models") {',
          "  process.stdout.write([",
          '    "Fetching available models...",',
          '    "gemini-3-8-flash-minimal\\tGemini 3.8 Flash (Minimal)",',
          '    "gemini-3-8-flash-low\\tGemini 3.8 Flash (Low)",',
          '    "gemini-3-8-flash-medium\\tGemini 3.8 Flash (Medium)",',
          '    "gemini-3-8-flash-high\\tGemini 3.8 Flash (High)",',
          '    "gemini-2-5-flash-none\\tGemini 2.5 Flash (No Thinking)",',
          '    "gemini-2-5-flash-low\\tGemini 2.5 Flash (Low)",',
          '    "gemini-2-5-flash-medium\\tGemini 2.5 Flash (Medium)",',
          '    "gemini-2-5-flash-high\\tGemini 2.5 Flash (High)",',
          '    "gemini-2-5-pro-low\\tGemini 2.5 Pro (Low)",',
          '    "gemini-2-5-pro-medium\\tGemini 2.5 Pro (Medium)",',
          '    "gemini-2-5-pro-high\\tGemini 2.5 Pro (High)"',
          "  ].join(\"\\n\"));",
          "} else {",
          `  ${STRUCTURED_ECHO_ARGV}`,
          "}"
        ].join("\n")
      );
    }

    it("maps agy minimal to the advertised minimal variant id", async () => {
      const bin = await fakeAgyWithCatalog();
      const headless = createHeadlessCore({ env: { ...process.env, AGY_BIN: bin } });

      const output = (JSON.parse(
        await headless.run({
          agent: { provider: "agy", model: "gemini-3-8-flash", reasoningEffort: "minimal" },
          prompt: "hello"
        })
      ) as string[]).join(" ");

      expect(output).toContain("--model gemini-3-8-flash-minimal");
      expect(output).not.toContain("--effort");
    });

    it("maps agy none to an advertised non-thinking variant only", async () => {
      const bin = await fakeAgyWithCatalog();
      const headless = createHeadlessCore({ env: { ...process.env, AGY_BIN: bin } });

      const output = (JSON.parse(
        await headless.run({
          agent: { provider: "agy", model: "gemini-2-5-flash", reasoningEffort: "none" },
          prompt: "hello"
        })
      ) as string[]).join(" ");

      expect(output).toContain("--model gemini-2-5-flash-none");
      expect(output).not.toContain("--effort");
    });

    it("rejects agy none when the model family cannot disable thinking", async () => {
      const bin = await fakeAgyWithCatalog();
      const headless = createHeadlessCore({ env: { ...process.env, AGY_BIN: bin } });

      const failure = await headless
        .run({
          agent: { provider: "agy", model: "gemini-2-5-pro", reasoningEffort: "none" },
          prompt: "hello"
        })
        .catch((cause) => cause);

      expect(failure).toBeInstanceOf(EffortError);
      expect(failure.code).toBe("UNSUPPORTED_EFFORT");
      expect(failure.supportedEfforts).not.toContain("none");
      expect(failure.supportedEfforts).toEqual(expect.arrayContaining(["low", "medium", "high"]));
    });

    it("rejects agy none for gemini-3.x without a non-thinking variant", async () => {
      const bin = await fakeAgyWithCatalog();
      const headless = createHeadlessCore({ env: { ...process.env, AGY_BIN: bin } });

      const failure = await headless
        .run({
          agent: { provider: "agy", model: "gemini-3-8-flash", reasoningEffort: "none" },
          prompt: "hello"
        })
        .catch((cause) => cause);

      expect(failure).toBeInstanceOf(EffortError);
      expect(failure.code).toBe("UNSUPPORTED_EFFORT");
      expect(failure.message).not.toContain("gemini-3-8-flash-none");
    });

    it("prefers the advertised level variant over the agy --effort flag", async () => {
      const bin = await fakeAgyWithCatalog();
      const headless = createHeadlessCore({ env: { ...process.env, AGY_BIN: bin } });

      const output = (JSON.parse(
        await headless.run({
          agent: { provider: "agy", model: "gemini-2-5-pro", reasoningEffort: "low" },
          prompt: "hello"
        })
      ) as string[]).join(" ");

      // The gemini-2-5-pro-low variant carries the level.
      expect(output).toContain("--model gemini-2-5-pro-low");
      expect(output).not.toContain("--effort");
    });

    it("uses the agy --effort flag when the model has no level variants", async () => {
      const bin = await fakeAgyWithCatalog();
      const headless = createHeadlessCore({ env: { ...process.env, AGY_BIN: bin } });

      const output = (JSON.parse(
        await headless.run({
          agent: { provider: "agy", model: "m-plain", reasoningEffort: "low" },
          prompt: "hello"
        })
      ) as string[]).join(" ");

      expect(output).toContain("--model m-plain");
      expect(output).toContain("--effort low");
    });

    // A devin CLI that answers `models list --format json` with variants.
    async function fakeDevinWithCatalog(): Promise<string> {
      return writeExecutable(
        "fake-devin-catalog.mjs",
        [
          "#!/usr/bin/env node",
          "const args = process.argv.slice(2);",
          'if (args[0] === "models" && args[1] === "list") {',
          "  process.stdout.write(JSON.stringify({ families: [",
          '    { slug: "swe-2", variants: [{ model_uid: "swe-2-high" }] },',
          '    { slug: "claude-opus-5", variants: [{ model_uid: "claude-opus-5-medium" }, { model_uid: "claude-opus-5-high" }] },',
          '    { slug: "gpt-5.4", variants: [{ model_uid: "gpt-5-4-low" }, { model_uid: "gpt-5-4-none" }] }',
          "  ] }));",
          "} else {",
          "  process.stdout.write(JSON.stringify(args));",
          "}"
        ].join("\n")
      );
    }

    it("maps devin none to an advertised non-reasoning variant uid", async () => {
      const bin = await fakeDevinWithCatalog();
      const headless = createHeadlessCore({ env: { ...process.env, DEVIN_BIN: bin } });

      const output = (JSON.parse(
        await headless.run({
          agent: { provider: "devin", model: "gpt-5.4", reasoningEffort: "none" },
          prompt: "hello"
        })
      ) as string[]).join(" ");

      expect(output).toContain("--model gpt-5-4-none");
    });

    it("rejects devin none when the family has no non-reasoning variant", async () => {
      const bin = await fakeDevinWithCatalog();
      const headless = createHeadlessCore({ env: { ...process.env, DEVIN_BIN: bin } });

      const failure = await headless
        .run({
          agent: { provider: "devin", model: "swe-2", reasoningEffort: "none" },
          prompt: "hello"
        })
        .catch((cause) => cause);

      expect(failure).toBeInstanceOf(EffortError);
      expect(failure.code).toBe("UNSUPPORTED_EFFORT");
      expect(failure.message).not.toContain("swe-2-none");
    });

    it("rejects a devin level the family does not advertise instead of converting", async () => {
      const bin = await fakeDevinWithCatalog();
      const headless = createHeadlessCore({ env: { ...process.env, DEVIN_BIN: bin } });

      const failure = await headless
        .run({
          agent: { provider: "devin", model: "swe-2", reasoningEffort: "low" },
          prompt: "hello"
        })
        .catch((cause) => cause);

      expect(failure).toBeInstanceOf(EffortError);
      expect(failure.code).toBe("UNSUPPORTED_EFFORT");
      expect(failure.supportedEfforts).toContain("high");
    });
  });
});

async function writeExecutable(name: string, source: string): Promise<string> {
  const filePath = path.join(tmpDir, name);
  await writeFile(filePath, `${source}\n`);
  await chmod(filePath, 0o755);
  return filePath;
}
