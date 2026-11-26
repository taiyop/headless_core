import { resolve } from "node:path";
import { SandboxError } from "./errors.js";
import { resolveTools, type ResolvedTools } from "./claudeTools.js";
import type { AgentSpec } from "./types.js";

const READ_TOOLS = ["Read", "Grep", "Glob"];
const WORKSPACE_TOOLS = [...READ_TOOLS, "Edit", "Write", "MultiEdit", "Bash"];

export function resolveSandbox(agent: AgentSpec, cwd: string) {
  const { sandbox, writableDirs } = agent;
  if (sandbox !== undefined && sandbox !== "read-only" && sandbox !== "workspace-write" && sandbox !== "full-access") {
    throw new SandboxError("INVALID_SANDBOX", 'agent.sandbox must be "read-only", "workspace-write", or "full-access"');
  }
  if (writableDirs !== undefined && (
    !Array.isArray(writableDirs) || writableDirs.some((dir) => typeof dir !== "string" || !dir.trim() || dir.includes("\0"))
  )) {
    throw new SandboxError("INVALID_SANDBOX", "agent.writableDirs must be an array of non-empty paths");
  }
  if (writableDirs?.length && sandbox !== "workspace-write") {
    throw new SandboxError("INVALID_SANDBOX", 'agent.writableDirs requires agent.sandbox "workspace-write"');
  }
  if (sandbox !== undefined && agent.provider !== "codex" && agent.provider !== "claude") {
    throw new SandboxError("UNSUPPORTED_SANDBOX", `Provider "${agent.provider}" cannot enforce agent.sandbox`);
  }
  const directories = [...new Set((writableDirs ?? []).map((dir) => resolve(cwd, dir)))];
  return { mode: sandbox, directories };
}

export type ResolvedSandbox = ReturnType<typeof resolveSandbox>;

export function codexSandboxMode(sandbox: ResolvedSandbox): "read-only" | "workspace-write" | "danger-full-access" {
  return sandbox.mode === "full-access" ? "danger-full-access" : sandbox.mode ?? "read-only";
}

export function claudeSandboxOptions(agent: AgentSpec, sandbox: ResolvedSandbox) {
  const tools = resolveTools(agent);
  if (sandbox.mode === undefined) {
    return { tools };
  }
  if (sandbox.mode === "full-access") {
    if (agent.tools?.permissionMode && agent.tools.permissionMode !== "bypassPermissions") {
      throw new SandboxError("INVALID_SANDBOX", 'Claude "full-access" requires permissionMode "bypassPermissions"');
    }
    const fullTools: ResolvedTools = {
      allow: agent.tools ? tools?.allow ?? [] : ["default"],
      permissionMode: "bypassPermissions",
      allowedRules: tools?.allowedRules ?? []
    };
    return { tools: fullTools, settings: { enabled: false } };
  }

  const readOnly = sandbox.mode === "read-only";
  const supported = readOnly ? READ_TOOLS : WORKSPACE_TOOLS;
  const permissionMode = readOnly ? "dontAsk" : "acceptEdits";
  if (tools && (
    tools.allow.some((tool) => !supported.includes(tool)) ||
    (agent.tools?.permissionMode && agent.tools.permissionMode !== permissionMode) ||
    tools.allowedRules.some((rule) => !supported.includes(rule.split("(")[0]!.trim()))
  )) {
    throw new SandboxError(
      "INVALID_SANDBOX",
      `Claude "${sandbox.mode}" requires ${permissionMode} and tools from: ${supported.join(", ")}`
    );
  }
  const restrictedTools: ResolvedTools = {
    allow: agent.tools ? tools?.allow ?? [] : [...supported],
    permissionMode,
    allowedRules: tools?.allowedRules ?? (readOnly ? [...READ_TOOLS] : [])
  };
  return {
    tools: restrictedTools,
    strictMcpConfig: true,
    settings: readOnly ? undefined : {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      filesystem: { disabled: false }
    }
  };
}
