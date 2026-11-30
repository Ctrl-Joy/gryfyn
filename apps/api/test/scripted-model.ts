// TEST DOUBLE. A ModelClient that returns pre-written assistant turns instead of calling Claude, so the agent
// engine's mechanics (persistence, tool execution in NAV, approvals, takeover, limits, resume) can be verified
// deterministically. It says nothing about the model's coding ability; agent.live.test.ts covers that with the
// real API when ANTHROPIC_API_KEY is set.
//
// A session selects its script with a "[script:<name>]" marker in its prompt.
import type { Message, MessageParam, ModelClient } from '../src/agent/model.ts';

export interface ToolCall { name: string; input: Record<string, unknown>; id?: string }
export interface Step {
  text?: string;
  tools?: ToolCall[];
  stopReason?: 'end_turn' | 'tool_use' | 'refusal' | 'max_tokens';
  /** Runs before the turn is returned; may wait (e.g. on the abort signal) to simulate a long model call. */
  before?: (history: MessageParam[], signal: AbortSignal) => Promise<void> | void;
}

let seq = 0;

export class ScriptedModel implements ModelClient {
  readonly model = 'scripted-test-model';
  readonly #scripts = new Map<string, Step[]>();
  readonly #cursor = new Map<string, number>();
  /** Every history the engine sent, per script, for assertions. */
  readonly calls = new Map<string, MessageParam[][]>();

  script(name: string, steps: Step[]): void { this.#scripts.set(name, steps); this.#cursor.set(name, 0); this.calls.set(name, []); }

  async createMessage(history: MessageParam[], signal: AbortSignal): Promise<Message> {
    const first = history[0];
    const firstText = Array.isArray(first?.content) ? (first.content as { type: string; text?: string }[]).map((b) => b.text ?? '').join('') : String(first?.content ?? '');
    const name = firstText.match(/\[script:([\w-]+)\]/)?.[1];
    if (!name || !this.#scripts.has(name)) throw new Error(`no script for this session (${name ?? 'missing marker'})`);
    this.calls.get(name)!.push(structuredClone(history));
    const i = this.#cursor.get(name)!;
    const step = this.#scripts.get(name)![i];
    if (!step) throw new Error(`script ${name} has no step ${i + 1}`);
    this.#cursor.set(name, i + 1);
    await step.before?.(history, signal);
    if (signal.aborted) throw new Error('aborted');

    const content: unknown[] = [];
    if (step.text) content.push({ type: 'text', text: step.text, citations: null });
    for (const t of step.tools ?? []) content.push({ type: 'tool_use', id: t.id ?? `toolu_test_${++seq}`, name: t.name, input: t.input });
    const stop = step.stopReason ?? (step.tools?.length ? 'tool_use' : 'end_turn');
    return {
      id: `msg_test_${++seq}`, type: 'message', role: 'assistant', model: this.model, content, stop_reason: stop,
      stop_sequence: null, stop_details: stop === 'refusal' ? { type: 'refusal', category: 'test', explanation: 'scripted refusal' } : null,
      usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 800, cache_creation_input_tokens: 0 },
    } as unknown as Message;
  }
}

/** Text of every tool_result in a history, by tool_use_id. */
export function toolResults(history: MessageParam[]): Map<string, { content: string; isError: boolean }> {
  const out = new Map<string, { content: string; isError: boolean }>();
  for (const m of history) {
    if (m.role !== 'user' || !Array.isArray(m.content)) continue;
    for (const b of m.content as { type: string; tool_use_id?: string; content?: unknown; is_error?: boolean }[]) {
      if (b.type === 'tool_result') out.set(b.tool_use_id!, { content: String(b.content), isError: !!b.is_error });
    }
  }
  return out;
}
