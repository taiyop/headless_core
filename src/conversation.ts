import type * as acp from "@agentclientprotocol/sdk";
import { HeadlessSessionError } from "./errors.js";
import { parseRunUsage } from "./runUsage.js";
import { resolveTransport } from "./runtimeManager.js";
import type { CreateSessionOptions, ProgressEvent } from "./types.js";

export type CompletionMetadata = Pick<ProgressEvent, "sessionId" | "usage">;

export function resolveConversation(options: CreateSessionOptions) {
  const { agent, resumeSessionId, persistSession } = options;
  if (resumeSessionId !== undefined && (
    typeof resumeSessionId !== "string" || !resumeSessionId.trim() ||
    resumeSessionId.startsWith("-") || resumeSessionId.includes("\0")
  )) {
    throw new HeadlessSessionError("INVALID_SESSION_OPTIONS", "resumeSessionId must be a non-empty session id");
  }
  if (persistSession !== undefined && typeof persistSession !== "boolean") {
    throw new HeadlessSessionError("INVALID_SESSION_OPTIONS", "persistSession must be a boolean");
  }
  if (resumeSessionId && persistSession === false) {
    throw new HeadlessSessionError("INVALID_SESSION_OPTIONS", "resumeSessionId requires session persistence");
  }
  const transport = resolveTransport(agent);
  if (
    transport === "cli" && agent.provider !== "codex" && agent.provider !== "claude" &&
    (resumeSessionId !== undefined || persistSession !== undefined)
  ) {
    throw new HeadlessSessionError(
      "UNSUPPORTED_SESSION_RESUME",
      `${agent.provider} CLI does not support these session options`
    );
  }
  return { resumeSessionId, persistSession: resumeSessionId ? true : persistSession };
}

export type Conversation = ReturnType<typeof resolveConversation>;

type AcpSessionRuntime = {
  readonly alive: boolean;
  capabilities: acp.AgentCapabilities | undefined;
  hasSession(id: string): boolean;
  detachSession(id: string): void;
  request<T>(method: string, params: unknown): Promise<T>;
};

export async function openAcpSession<T extends { sessionId?: string }>(
  runtime: AcpSessionRuntime,
  cwd: string,
  persist: boolean,
  resumeSessionId?: string
): Promise<T> {
  const params = { cwd, mcpServers: [] };
  if (persist && !runtime.capabilities?.loadSession && !runtime.capabilities?.sessionCapabilities?.resume) {
    throw new HeadlessSessionError("UNSUPPORTED_SESSION_RESUME", "ACP agent does not advertise session/load or session/resume");
  }
  if (!resumeSessionId) {
    return runtime.request<T>("session/new", params);
  }
  if (runtime.hasSession(resumeSessionId)) {
    throw new HeadlessSessionError("SESSION_ALREADY_OPEN", "ACP session is already open");
  }
  const method = runtime.capabilities?.sessionCapabilities?.resume ? "session/resume" : "session/load";
  const response = await runtime.request<T>(method, { ...params, sessionId: resumeSessionId });
  return { ...response, sessionId: resumeSessionId };
}

export async function closeAcpSession(runtime: AcpSessionRuntime, sessionId: string, persist: boolean): Promise<void> {
  try {
    if (!runtime.alive) {
      return;
    }
    if (!persist || runtime.capabilities?.sessionCapabilities?.close) {
      try {
        await runtime.request("session/close", { sessionId });
        return;
      } catch {
        // Some legacy agents only accept session/delete.
      }
    }
    if (!persist) {
      await runtime.request("session/delete", { sessionId }).catch(() => undefined);
    }
  } finally {
    runtime.detachSession(sessionId);
  }
}

export type AcpPromptResponse = { stopReason?: string; usage?: acp.Usage | null };

export function acpPromptUsage(value: AcpPromptResponse["usage"], sessionCostUsd: number | undefined) {
  const turnUsage = value ? parseRunUsage("turn", {
    inputTokens: value.inputTokens,
    outputTokens: value.outputTokens,
    cachedInputTokens: value.cachedReadTokens,
    cacheWriteInputTokens: value.cachedWriteTokens,
    reasoningOutputTokens: value.thoughtTokens,
    totalTokens: value.totalTokens
  }) : undefined;
  if (sessionCostUsd === undefined) {
    return turnUsage;
  }
  return turnUsage
    ? { ...turnUsage, costUsd: sessionCostUsd, costScope: "session" as const }
    : { scope: "session" as const, costUsd: sessionCostUsd };
}
