// The one place GRYFYN calls Claude. The engine depends on the ModelClient interface so its loop mechanics
// (persistence, approvals, limits, resume) can be tested deterministically; production uses AnthropicModel.
import Anthropic from '@anthropic-ai/sdk';
import { systemPrompt } from './prompt.ts';
import { toolDefinitions } from './tools.ts';

export type Message = Anthropic.Beta.BetaMessage;
export type MessageParam = Anthropic.Beta.BetaMessageParam;
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelClient {
  readonly model: string;
  createMessage(messages: MessageParam[], signal: AbortSignal): Promise<Message>;
  /** Whether an error from createMessage is worth retrying. Defaults to isTransientModelError. */
  isTransient?(err: unknown): boolean;
}

export interface AnthropicModelOptions {
  model: string;
  effort: Effort;
  /** Server-side refusal fallbacks ("default" routing). Off only if the operator disables it. */
  fallbacks: boolean;
  /** Input-token count at which the API compacts earlier context server-side. */
  compactAtTokens: number;
  /** Offer the browser tool (the workspace image has GRYFYN's browser helper). */
  browser?: boolean;
  /** Offer the child-session tools. */
  children?: boolean;
  maxTokens?: number;
  client?: Anthropic;
}

export class AnthropicModel implements ModelClient {
  readonly model: string;
  readonly #client: Anthropic;
  readonly #opts: AnthropicModelOptions;

  constructor(opts: AnthropicModelOptions) {
    this.model = opts.model;
    this.#opts = opts;
    // Credentials resolve from the environment (ANTHROPIC_API_KEY, or an `ant auth login` profile).
    this.#client = opts.client ?? new Anthropic({ maxRetries: 4 });
  }

  createMessage(messages: MessageParam[], signal: AbortSignal): Promise<Message> {
    const betas: Anthropic.Beta.AnthropicBeta[] = ['compact-2026-01-12'];
    if (this.#opts.fallbacks) betas.push('server-side-fallback-2026-07-01');
    const stream = this.#client.beta.messages.stream({
      model: this.#opts.model,
      max_tokens: this.#opts.maxTokens ?? 64_000,
      // Static prefix (tools + system) is cached explicitly; the growing conversation tail is cached automatically.
      system: [{ type: 'text', text: systemPrompt({ browser: !!this.#opts.browser, children: !!this.#opts.children }), cache_control: { type: 'ephemeral' } }],
      tools: toolDefinitions({ browser: !!this.#opts.browser, children: !!this.#opts.children }),
      cache_control: { type: 'ephemeral' },
      messages,
      output_config: { effort: this.#opts.effort },
      context_management: { edits: [{ type: 'compact_20260112', trigger: { type: 'input_tokens', value: this.#opts.compactAtTokens } }] },
      ...(this.#opts.fallbacks ? { fallbacks: 'default' as const } : {}),
      betas,
    }, { signal });
    return stream.finalMessage();
  }
}

/** Errors worth retrying at the engine level after the SDK's own retries are exhausted. */
export function isTransientModelError(err: unknown): boolean {
  return err instanceof Anthropic.RateLimitError
    || err instanceof Anthropic.InternalServerError
    || err instanceof Anthropic.APIConnectionError
    || (err instanceof Anthropic.APIError && (err.status === 529 || err.status === 503));
}
