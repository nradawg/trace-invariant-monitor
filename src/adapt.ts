/**
 * Adapters from the shapes people actually have.
 *
 * Nobody's agent harness writes vector clocks. What it writes is a transcript:
 * a list of messages, some of which carry tool calls and tool results. The
 * list is a total order, and most of it is a real one, because a model cannot
 * answer a message it has not seen. The part that is not real is the order
 * inside one assistant turn that issues several tool calls at once. Those are
 * handed to the harness as a batch, the harness runs them however it likes,
 * and the position of each block in the array says nothing about which
 * finished first.
 *
 * So the adapter here does not assign clocks from list position. It first
 * writes down what the transcript proves about causality, as a graph of
 * "this happened after that" edges, and then derives vector clocks that
 * encode exactly that graph and nothing more.
 */

import type { VectorClock } from './clock.js';
import { TraceError, type TraceEvent, type TraceInput } from './trace.js';

export interface CausalEvent {
  /** Stable identifier, used to report verdicts back to the caller. */
  readonly id: string;
  /**
   * Preferred agent name. It is a preference rather than an assignment: two
   * events can share an agent only when one is known to precede the other, so
   * a second concurrent event asking for the same name is given `name#2`.
   */
  readonly agent?: string;
  /** Ids of the events this one is known to have happened after. */
  readonly after?: readonly string[];
  /** Atomic propositions true at this event. Anything absent is false. */
  readonly props?: Readonly<Record<string, boolean>>;
}

export interface CausalGraphInput {
  readonly events: readonly CausalEvent[];
  /** Passed through unchanged. See `TraceInput.propositions`. */
  readonly propositions?: readonly string[];
}

interface Lane {
  readonly name: string;
  count: number;
}

/**
 * Turns "happened after" edges into a trace with vector clocks.
 *
 * Use this when causality is known from structure rather than from clocks:
 * span parent and link ids, graph supersteps, a fan out followed by a join.
 * The happens-before relation of the result is the transitive closure of the
 * edges, with no order added between events the edges leave unrelated.
 */
export function traceFromCausalGraph(input: CausalGraphInput): TraceInput {
  if (typeof input !== 'object' || input === null || !Array.isArray(input.events)) {
    throw new TraceError(
      'A causal graph needs an `events` array. Without one there is nothing to derive clocks for. Pass { events: [{ id, after, props }, ...] }.',
    );
  }

  // Array.isArray widens a readonly array to any[], so pin the type back down.
  const source: readonly CausalEvent[] = input.events;

  const byId = new Map<string, CausalEvent>();
  for (const event of source) {
    if (typeof event !== 'object' || event === null || typeof event.id !== 'string' || event.id.length === 0) {
      throw new TraceError(
        'Every event in a causal graph needs a non empty string `id`. The id is how other events name it in `after` and how verdicts are reported back, so an event without one can be neither ordered nor blamed. Give each event a unique id.',
      );
    }
    if (byId.has(event.id)) {
      throw new TraceError(
        `Two events in the causal graph share the id "${event.id}". An \`after\` edge naming that id would be ambiguous, and the two readings give different orders. Make the ids unique, for example by suffixing the position in the log.`,
      );
    }
    byId.set(event.id, event);
  }

  const pending = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const event of source) {
    const causes = new Set(event.after ?? []);
    for (const cause of causes) {
      if (!byId.has(cause)) {
        throw new TraceError(
          `Event "${event.id}" is declared to happen after "${cause}", and no event has that id. An edge to a missing event usually means the log was truncated, and the missing event is the likeliest one to matter. Include the event, or remove the edge if the dependency is not real.`,
        );
      }
      const list = dependents.get(cause);
      if (list === undefined) dependents.set(cause, [event.id]);
      else list.push(event.id);
    }
    pending.set(event.id, causes.size);
  }

  // Kahn's algorithm, taking ready events in input order so that the output
  // is deterministic and stays close to the log the caller started with.
  const ordered: CausalEvent[] = [];
  const ready = source.filter((event) => pending.get(event.id) === 0);
  for (let next = 0; next < ready.length; next += 1) {
    const event = ready[next] as CausalEvent;
    ordered.push(event);
    for (const dependent of dependents.get(event.id) ?? []) {
      const remaining = (pending.get(dependent) ?? 0) - 1;
      pending.set(dependent, remaining);
      if (remaining === 0) ready.push(byId.get(dependent) as CausalEvent);
    }
  }
  if (ordered.length !== source.length) {
    const stuck = source.filter((event) => (pending.get(event.id) ?? 0) > 0).map((event) => event.id);
    throw new TraceError(
      `The \`after\` edges form a cycle through ${stuck.map((id) => `"${id}"`).join(', ')}. An event cannot happen after itself, so no run produces this graph and no clocks can encode it. Check the edges between those events; one of them points the wrong way.`,
    );
  }

  // Each agent in the output is a chain: every event on it is causally after
  // the one before. That is what lets one counter per agent stand for a whole
  // prefix of it, and it is why an event may only join an agent whose latest
  // event it already knows about. Joining any other would invent an order
  // between two events the graph says are unrelated.
  const lanes = new Map<string, Lane[]>();
  const taken = new Set<string>();
  const clocks = new Map<string, Record<string, number>>();
  const events: TraceEvent[] = [];

  for (const event of ordered) {
    const clock: Record<string, number> = {};
    for (const cause of event.after ?? []) {
      for (const [agent, count] of Object.entries(clocks.get(cause) ?? {})) {
        if (count > (clock[agent] ?? 0)) clock[agent] = count;
      }
    }

    const preferred = event.agent ?? 'agent';
    if (typeof preferred !== 'string' || preferred.length === 0) {
      throw new TraceError(
        `Event "${event.id}" has an \`agent\` that is not a non empty string. The agent names the component of the vector clock this event advances. Pass a name, or leave the field out to have one assigned.`,
      );
    }
    let candidates = lanes.get(preferred);
    if (candidates === undefined) {
      candidates = [];
      lanes.set(preferred, candidates);
    }
    let lane = candidates.find((candidate) => clock[candidate.name] === candidate.count);
    if (lane === undefined) {
      let name = preferred;
      for (let suffix = 2; taken.has(name); suffix += 1) name = `${preferred}#${suffix}`;
      taken.add(name);
      lane = { name, count: 0 };
      candidates.push(lane);
    }
    lane.count += 1;
    clock[lane.name] = lane.count;
    clocks.set(event.id, clock);

    const stamped: VectorClock = { ...clock };
    events.push(
      event.props === undefined
        ? { id: event.id, agent: lane.name, clock: stamped }
        : { id: event.id, agent: lane.name, clock: stamped, props: event.props },
    );
  }

  return input.propositions === undefined ? { events } : { events, propositions: input.propositions };
}

/** What the transcript adapter hands to the `props` callback for each event it emits. */
export type TranscriptEvent =
  | {
      readonly kind: 'message';
      readonly id: string;
      readonly role: string;
      /** The text of the message, with non text blocks left out. */
      readonly text: string;
      /** Position of the source message in the transcript. */
      readonly index: number;
    }
  | {
      readonly kind: 'tool_call';
      readonly id: string;
      readonly name: string;
      /** The arguments, parsed when they arrived as a JSON string. */
      readonly input: unknown;
      readonly index: number;
    }
  | {
      readonly kind: 'tool_result';
      readonly id: string;
      readonly callId: string;
      readonly name: string;
      readonly isError: boolean;
      readonly content: unknown;
      readonly index: number;
    };

export interface TranscriptOptions {
  /**
   * How tool calls issued in one assistant turn relate to each other.
   * `'concurrent'`, the default, claims nothing: the calls and their results
   * are unordered across the batch. `'sequential'` asserts that your harness
   * runs each call to completion before starting the next, in block order.
   * Only say that if it is true of the code that ran the tools.
   */
  readonly parallelToolCalls?: 'concurrent' | 'sequential';
  /** Extra propositions for an event, derived from its arguments or text. */
  readonly props?: (event: TranscriptEvent) => Readonly<Record<string, boolean>> | undefined;
  /**
   * Proposition names your formulas use that a given transcript may never
   * exhibit, such as the name of a tool that was not called this time. They
   * are declared alongside everything the transcript does assign, so that an
   * invariant about a tool holds vacuously on a run that never used it
   * instead of being refused as a possible misspelling.
   */
  readonly propositions?: readonly string[];
}

interface OpenCall {
  readonly name: string;
  /** The call the harness would start next under `'sequential'`. */
  readonly successor: string | undefined;
}

interface Draft {
  readonly id: string;
  readonly agent: string;
  readonly after: string[];
  readonly props: Record<string, boolean>;
}

type Loose = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Loose {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block): block is Loose => isRecord(block) && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('\n');
}

function parseArguments(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * Builds a trace from a chat transcript.
 *
 * Accepts the Anthropic Messages shape (`tool_use` blocks in an assistant
 * message, `tool_result` blocks in the user message that follows) and the
 * OpenAI Chat Completions shape (`tool_calls` on an assistant message,
 * `role: 'tool'` messages after it), mixed freely.
 *
 * Each message becomes one event, each tool call one event, and each tool
 * result one event. A tool call is after the message that issued it, a result
 * is after its call, and a message is after everything that precedes it.
 *
 * Propositions set for you: `message` and `role:<role>` on messages,
 * `tool_call` and `tool:<name>` on calls, `tool_result` and `result:<name>`
 * on results, plus `tool_error` on a result flagged as an error.
 */
export function traceFromMessages(messages: readonly unknown[], options: TranscriptOptions = {}): TraceInput {
  if (!Array.isArray(messages)) {
    throw new TraceError(
      'A transcript must be an array of messages. Pass the `messages` array you sent to the model with the assistant turns appended, not the request object that wraps it.',
    );
  }
  const sequential = options.parallelToolCalls === 'sequential';

  const drafts: Draft[] = [];
  const draftById = new Map<string, Draft>();
  const open = new Map<string, OpenCall>();
  const observed = new Set<string>();
  /** The maximal events so far: what the next message is known to come after. */
  let frontier: string[] = [];

  const emit = (described: TranscriptEvent, agent: string, after: string[], builtin: Record<string, boolean>) => {
    if (draftById.has(described.id)) {
      throw new TraceError(
        `The transcript uses the tool call id "${described.id}" more than once (message ${described.index}). Results are matched to calls by id, so a repeated id makes it impossible to say which call a result answers. This usually means two transcripts were concatenated; check them one at a time.`,
      );
    }
    const extra = options.props?.(described) ?? {};
    const props = { ...builtin, ...extra };
    for (const name of Object.keys(props)) observed.add(name);
    const draft: Draft = { id: described.id, agent, after, props };
    drafts.push(draft);
    draftById.set(draft.id, draft);
  };

  const result = (callId: unknown, isError: boolean, content: unknown, index: number) => {
    const call = typeof callId === 'string' ? open.get(callId) : undefined;
    if (typeof callId !== 'string' || call === undefined) {
      throw new TraceError(
        `Message ${index} carries a tool result for call id ${JSON.stringify(callId)}, and no earlier assistant message issued an unanswered call with that id. The start of the transcript was probably trimmed to fit a context window, and a past time invariant over a trace with its past removed is a claim about events the monitor never saw. Pass the transcript from the first message.`,
      );
    }
    open.delete(callId);
    const id = `${callId}:result`;
    const builtin: Record<string, boolean> = { tool_result: true, [`result:${call.name}`]: true };
    if (isError) builtin.tool_error = true;
    emit(
      { kind: 'tool_result', id, callId, name: call.name, isError, content, index },
      `tool:${call.name}`,
      [callId],
      builtin,
    );
    frontier = frontier.map((entry) => (entry === callId ? id : entry));
    if (call.successor !== undefined) draftById.get(call.successor)?.after.push(id);
  };

  messages.forEach((message, index) => {
    if (!isRecord(message) || typeof message.role !== 'string') {
      throw new TraceError(
        `Message ${index} is not an object with a string \`role\`. The role decides whether a message can issue tool calls or answer them, so it cannot be guessed. Pass messages in the Anthropic Messages or OpenAI Chat Completions shape.`,
      );
    }
    const role = message.role;
    const blocks: readonly unknown[] = Array.isArray(message.content) ? message.content : [];

    if (role === 'tool') {
      result(message.tool_call_id, false, message.content, index);
      return;
    }

    const answers = blocks.filter((block): block is Loose => isRecord(block) && block.type === 'tool_result');
    for (const block of answers) result(block.tool_use_id, block.is_error === true, block.content, index);

    const calls: { id: unknown; name: unknown; input: unknown }[] = [];
    for (const block of blocks) {
      if (isRecord(block) && block.type === 'tool_use') calls.push({ id: block.id, name: block.name, input: block.input });
    }
    if (Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls as readonly unknown[]) {
        if (!isRecord(call)) continue;
        const fn = isRecord(call.function) ? call.function : {};
        calls.push({ id: call.id, name: fn.name, input: parseArguments(fn.arguments) });
      }
    }

    // A user message holding nothing but tool results is the harness handing
    // results back, not somebody speaking, so it gets no event of its own.
    const text = textOf(message.content);
    if (answers.length > 0 && calls.length === 0 && text.length === 0) return;

    const id = `m${index}`;
    emit({ kind: 'message', id, role, text, index }, role, [...frontier], { message: true, [`role:${role}`]: true });
    frontier = [id];
    if (calls.length === 0) return;

    for (const call of calls) {
      if (typeof call.id !== 'string' || call.id.length === 0 || typeof call.name !== 'string' || call.name.length === 0) {
        throw new TraceError(
          `A tool call in message ${index} is missing a string \`id\` or tool name. The id is what ties the result back to the call, and the name is what invariants are written about. Pass the tool call blocks exactly as the API returned them.`,
        );
      }
    }
    const batch = calls as { id: string; name: string; input: unknown }[];
    batch.forEach((call, position) => {
      const successor = sequential ? batch[position + 1]?.id : undefined;
      // Under 'sequential' only the first call hangs off the message; each
      // later one is attached to the result before it when that result
      // arrives. Until then it is ordered after the call it waits for.
      const previous = sequential ? batch[position - 1]?.id : undefined;
      emit(
        { kind: 'tool_call', id: call.id, name: call.name, input: call.input, index },
        `tool:${call.name}`,
        previous === undefined ? [id] : [previous],
        { tool_call: true, [`tool:${call.name}`]: true },
      );
      open.set(call.id, { name: call.name, successor });
    });
    frontier = sequential ? [(batch[batch.length - 1] as { id: string }).id] : batch.map((call) => call.id);
  });

  const graph = traceFromCausalGraph({ events: drafts });
  if (options.propositions === undefined) return graph;
  return { events: graph.events, propositions: [...new Set([...options.propositions, ...observed])] };
}
