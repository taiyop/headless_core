import type { Conversation } from "./conversation.js";
import { HeadlessSessionError } from "./errors.js";
import { getAvailableModels } from "./modelAvailability.js";
import type {
  AgentSpec,
  Effort,
  HeadlessRunOptions,
  HeadlessSession,
  HeadlessSessionRunOptions,
  ModelCandidate
} from "./types.js";

/** A session that starts a fresh CLI process for each turn. */
export class CliSession implements HeadlessSession {
  readonly transport = "cli" as const;
  private sessionId: string | null;

  private closed = false;
  private busy: Promise<void> = Promise.resolve();

  constructor(
    private agent: AgentSpec,
    private readonly conversation: Conversation,
    private readonly runner: (options: HeadlessRunOptions) => Promise<string>
  ) {
    this.sessionId = conversation.resumeSessionId ?? null;
  }

  get id(): string | null {
    return this.sessionId;
  }

  get provider(): string {
    return this.agent.provider;
  }

  run(options: HeadlessSessionRunOptions): Promise<string> {
    // Serialize turns for parity with the persistent transports.
    const op = this.busy.then(() => this.runOnce(options));
    this.busy = op.then(
      () => undefined,
      () => undefined
    );
    return op;
  }

  reset(): Promise<void> {
    const op = this.busy.then(() => {
      this.assertUsable();
      this.sessionId = null;
    });
    this.busy = op.catch(() => undefined);
    return op;
  }

  async setModel(model: string, reasoningEffort?: Effort | (string & {})): Promise<void> {
    this.assertUsable();
    this.agent = {
      ...this.agent,
      model,
      reasoningEffort: reasoningEffort ?? this.agent.reasoningEffort
    };
  }

  async getAvailableModels(): Promise<ModelCandidate[]> {
    this.assertUsable();
    const models = await getAvailableModels({ agent: this.agent.provider });
    return models.map((id) => ({ id }));
  }

  close(): Promise<void> {
    this.closed = true;
    return this.busy;
  }

  private async runOnce(options: HeadlessSessionRunOptions): Promise<string> {
    this.assertUsable();
    return this.runner({
      agent: this.agent,
      prompt: options.prompt,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      ...this.conversation,
      resumeSessionId: this.sessionId ?? undefined,
      onProgress: this.conversation.persistSession ? (event) => {
        if (event.state === "completed" && event.sessionId) {
          this.sessionId = event.sessionId;
        }
        return options.onProgress?.(event);
      } : options.onProgress
    });
  }

  private assertUsable(): void {
    if (this.closed) {
      throw new HeadlessSessionError("SESSION_CLOSED", "Session is closed");
    }
  }
}
