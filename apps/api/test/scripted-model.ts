// A scripted ModelClient for engine and delivery tests: it plays fixed replies and asserts on what GRYFYN sends.
import { randomBytes } from 'node:crypto';
import type { Message, MessageParam, ModelClient } from '../src/agent/model.ts';

export type Block = Record<string, unknown>;
export type Step = (messages: MessageParam[], signal: AbortSignal) => Block[] | Promise<Block[]>;

export const toolUse = (name: string, input: Record<string, unknown>): Block =>
  ({ type: 'tool_use', id: 'toolu_' + randomBytes(8).toString('hex'), name, input });
export const text = (t: string): Block => ({ type: 'text', text: t, citations: null });

export function reply(content: Block[]): Message {
  return {
    id: 'msg_' + randomBytes(8).toString('hex'), type: 'message', role: 'assistant', model: 'scripted', content,
    stop_reason: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn', stop_sequence: null,
    usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    container: null, context_management: null,
  } as unknown as Message;
}

/** Plays `steps` in order, one per model call. A failed assertion inside a step fails the run with its message. */
export class ScriptedModel implements ModelClient {
  readonly model = 'scripted';
  calls: MessageParam[][] = [];
  #steps: Step[];
  constructor(steps: Step[]) { this.#steps = steps; }
  isTransient() { return false; }
  async createMessage(messages: MessageParam[], signal: AbortSignal): Promise<Message> {
    this.calls.push(structuredClone(messages));
    const step = this.#steps.shift();
    if (!step) throw new Error('scripted model: no more steps');
    return reply(await step(messages, signal));
  }
}

/** A step that never answers until its call is aborted (takeover, stop, shutdown). */
export const blockUntilAborted: Step = (_m, signal) => new Promise((_, reject) => {
  signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
});

export const lastUser = (messages: MessageParam[]) => messages[messages.length - 1];
export const blocksOf = (m: MessageParam) => (Array.isArray(m.content) ? m.content : []) as unknown as Block[];
export const resultsOf = (m: MessageParam) => blocksOf(m).filter((b) => b.type === 'tool_result') as { tool_use_id: string; content: string; is_error?: boolean }[];
export const textsOf = (m: MessageParam) => blocksOf(m).filter((b) => b.type === 'text').map((b) => b.text as string);


/**
 * Several scripted agents behind one model: each call goes to the script whose marker appears in the session's
 * first message (its task), so parallel sessions each follow their own script.
 */
export class RoutedModel implements ModelClient {
  readonly model = 'scripted';
  #routes: [string, ScriptedModel][];
  constructor(routes: Record<string, Step[]>) { this.#routes = Object.entries(routes).map(([k, s]) => [k, new ScriptedModel(s)]); }
  isTransient() { return false; }
  async createMessage(messages: MessageParam[], signal: AbortSignal): Promise<Message> {
    const first = JSON.stringify(messages[0]?.content ?? '');
    const hit = this.#routes.find(([marker]) => first.includes(marker));
    if (!hit) throw new Error(`routed model: no script for ${first.slice(0, 200)}`);
    return hit[1].createMessage(messages, signal);
  }
}
