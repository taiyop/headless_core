import type { CompletionMetadata } from "./conversation.js";
import { isRecord } from "./progress.js";
import type { RunUsage } from "./types.js";

type UsageFields = Omit<RunUsage, "scope" | "costScope">;
type UsageKey = keyof UsageFields;

export function parseRunUsage(scope: RunUsage["scope"], fields: Partial<Record<UsageKey, unknown>>): RunUsage | undefined {
  const usage: RunUsage = { scope };
  let hasUsage = false;
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      usage[key as UsageKey] = value;
      hasUsage = true;
    }
  }
  return hasUsage ? usage : undefined;
}

export function claudeResultMetadata(result: Record<string, unknown>, cumulativeCost = true): CompletionMetadata {
  const value = isRecord(result.usage) ? result.usage : {};
  const reasoning = isRecord(value.output_tokens_details) ? value.output_tokens_details : {};
  const usage = parseRunUsage("turn", {
    inputTokens: value.input_tokens,
    outputTokens: value.output_tokens,
    cachedInputTokens: value.cache_read_input_tokens,
    cacheWriteInputTokens: value.cache_creation_input_tokens,
    reasoningOutputTokens: reasoning.thinking_tokens,
    costUsd: result.total_cost_usd
  });
  if (usage?.costUsd !== undefined && cumulativeCost) {
    usage.costScope = "session";
  }
  return {
    ...(typeof result.session_id === "string" && result.session_id ? { sessionId: result.session_id } : {}),
    ...withUsage(usage)
  };
}

export function withUsage(usage: RunUsage | undefined): Pick<CompletionMetadata, "usage"> {
  return usage ? { usage } : {};
}
