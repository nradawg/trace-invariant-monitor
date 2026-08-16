/**
 * Trace admission.
 *
 * Nothing is evaluated until the recorded clocks are proved to be clocks that
 * some real run could have produced. A monitor that accepts a damaged trace
 * still emits a verdict, and that verdict is worse than no verdict at all,
 * because it looks exactly like a good one.
 */

import { compareClocks, dominates, formatClock, type VectorClock } from './clock.js';

export class TraceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TraceError';
  }
}

export interface TraceEvent {
  /** Stable identifier, used to report verdicts back to the caller. */
  readonly id: string;
  /** The process, thread, or agent that executed this event. */
  readonly agent: string;
  /** Vector clock as observed immediately after the event was executed. */
  readonly clock: VectorClock;
  /** Atomic propositions true at this event. Anything absent is false. */
  readonly props?: Readonly<Record<string, boolean>>;
}

export interface TraceInput {
  readonly events: readonly TraceEvent[];
  /**
   * The proposition names this trace is allowed to use. Optional, and when it
   * is given it is enforced in both directions: events may not assign names
   * outside it, and formulas may not reference names outside it.
   */
  readonly propositions?: readonly string[];
}

export interface PreparedTrace {
  readonly kind: 'prepared-trace';
  /** Events in a canonical causal order: causes always precede effects. */
  readonly events: readonly TraceEvent[];
  readonly indexOf: ReadonlyMap<string, number>;
  readonly size: number;
  /** `{ f : f happens-before e } union { e }`, the smallest prefix ending at e. */
  readonly pastInclusive: readonly (readonly number[])[];
  /** `{ f : not (e happens-before f) }`, the largest prefix ending at e. */
  readonly notAfter: readonly (readonly number[])[];
  readonly concurrent: readonly (readonly number[])[];
  /**
   * Every event that could be scheduled directly before e in some run: the
   * maximal elements of e's strict causal past, plus everything concurrent
   * with e. Anything strictly below one of e's causes can never be the
   * immediate predecessor, because that cause is always between the two.
   */
  readonly predecessorCandidates: readonly (readonly number[])[];
  readonly hasStrictPast: readonly boolean[];
  readonly vocabulary: ReadonlySet<string>;
  readonly concurrentPairs: number;
  strictlyBefore(i: number, j: number): boolean;
  holds(i: number, proposition: string): boolean;
}

export function isPreparedTrace(value: unknown): value is PreparedTrace {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { kind?: unknown }).kind === 'prepared-trace'
  );
}

export function requireIndex<T>(items: readonly T[], index: number, what: string): T {
  const value = items[index];
  if (value === undefined) {
    throw new Error(
      `Internal error: ${what} has no entry at index ${index}. This is a bug in trace-invariant-monitor rather than a problem with your trace, and it should be reported with the trace that produced it.`,
    );
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function prepareTrace(input: TraceInput): PreparedTrace {
  if (!isPlainObject(input) || !Array.isArray(input.events)) {
    throw new TraceError(
      'A trace must be an object with an "events" array. The monitor derives the entire happens-before relation from those events, so there is no default it could fall back to. Pass { events: [...] }.',
    );
  }

  const events = input.events;
  if (events.length === 0) {
    throw new TraceError(
      'The trace contains no events. A monitor cannot report on a run it never saw, and answering "no violation" for an empty trace is exactly the false confidence this module exists to prevent. Pass the recorded events, or skip the check when there is nothing to check.',
    );
  }

  const declaredVocabulary = readDeclaredVocabulary(input.propositions);
  checkEventShapes(events, declaredVocabulary);

  const byAgent = groupByAgent(events);
  const sequences = checkLocalSequences(byAgent);
  checkCausalClosure(events, sequences);
  checkDistinctClocks(events);

  return buildRelation(events, declaredVocabulary);
}

function readDeclaredVocabulary(
  propositions: readonly string[] | undefined,
): ReadonlySet<string> | undefined {
  if (propositions === undefined) return undefined;
  if (!Array.isArray(propositions)) {
    throw new TraceError(
      'The "propositions" field of a trace must be an array of proposition names when it is present. It exists so you can assert the vocabulary a trace is allowed to use, which is what lets the monitor tell a deliberately unused proposition from a typo. Pass an array of strings or leave the field out entirely.',
    );
  }
  const declared = new Set<string>();
  for (const name of propositions) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new TraceError(
        `The declared proposition vocabulary contains ${JSON.stringify(name)}, which is not a non empty string. Proposition names are looked up as keys on each event's props, so a name that cannot be a key can never be satisfied. Remove it or replace it with the name you actually record.`,
      );
    }
    if (declared.has(name)) {
      throw new TraceError(
        `The declared proposition vocabulary lists "${name}" more than once. A duplicate usually means two parts of a configuration were concatenated, and the monitor would rather stop here than let you believe the vocabulary is what you think it is. List each proposition exactly once.`,
      );
    }
    declared.add(name);
  }
  return declared;
}

function checkEventShapes(
  events: readonly TraceEvent[],
  declaredVocabulary: ReadonlySet<string> | undefined,
): void {
  const seenIds = new Map<string, number>();

  for (let position = 0; position < events.length; position += 1) {
    const event = requireIndex(events, position, 'the event list');

    if (!isPlainObject(event)) {
      throw new TraceError(
        `The entry at position ${position} of the trace is not an event object. Every entry needs an id, an agent, and a vector clock, because those three fields are what the happens-before relation is built from.`,
      );
    }
    if (typeof event.id !== 'string' || event.id.length === 0) {
      throw new TraceError(
        `The event at position ${position} has no usable id (${JSON.stringify(event.id)}). Ids are how a verdict points back at the event that produced it, so an unnamed event could be reported as a violation and still be impossible to find. Give every event a distinct non empty id.`,
      );
    }
    const firstUse = seenIds.get(event.id);
    if (firstUse !== undefined) {
      throw new TraceError(
        `Two events share the id "${event.id}" (positions ${firstUse} and ${position} in the input). Duplicate ids make a reported violation ambiguous, and they usually mean two logs were merged without re-keying. Give every event a distinct id.`,
      );
    }
    seenIds.set(event.id, position);

    if (typeof event.agent !== 'string' || event.agent.length === 0) {
      throw new TraceError(
        `Event "${event.id}" has no usable agent (${JSON.stringify(event.agent)}). The agent names the sequential process the event ran on, and the monitor needs it to check that the process's own events form a chain. Set agent to the process, thread, or agent identifier used in the vector clock.`,
      );
    }
    if (!isPlainObject(event.clock)) {
      throw new TraceError(
        `Event "${event.id}" has no vector clock object. Without a clock there is no causality to read, and falling back to the order the events happen to appear in the array is the unsound linearization this module refuses to perform. Attach the vector clock recorded when the event executed.`,
      );
    }

    checkClockValues(event);
    checkProps(event, declaredVocabulary);
  }
}

function checkClockValues(event: TraceEvent): void {
  const keys = Object.keys(event.clock);
  if (keys.length === 0) {
    throw new TraceError(
      `Event "${event.id}" has an empty vector clock. Every event advances at least its own agent's counter, so an empty clock means the clock was read before it was stamped rather than after.`,
    );
  }
  for (const key of keys) {
    if (key.length === 0) {
      throw new TraceError(
        `Event "${event.id}" has a vector clock component with an empty name. Components are keyed by agent identifier, and an empty key cannot be matched against any agent in the trace.`,
      );
    }
    const value = event.clock[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new TraceError(
        `Event "${event.id}" has clock component "${key}" set to ${JSON.stringify(value)}, which is not a non negative integer. Vector clock components count events, so a fractional, negative, or non numeric value means the value did not come from a vector clock, and every comparison derived from it would be meaningless. Fix the instrumentation that emitted this clock.`,
      );
    }
  }
  const own = event.clock[event.agent] ?? 0;
  if (own < 1) {
    throw new TraceError(
      `Event "${event.id}" runs on agent "${event.agent}" but its clock has no positive component for "${event.agent}" (clock is ${formatClock(event.clock)}). An event must advance its own agent's counter, otherwise the monitor cannot place it in that agent's local sequence and cannot tell it apart from the event before it. Increment the local counter before stamping the clock.`,
    );
  }
}

function checkProps(
  event: TraceEvent,
  declaredVocabulary: ReadonlySet<string> | undefined,
): void {
  if (event.props === undefined) return;
  if (!isPlainObject(event.props)) {
    throw new TraceError(
      `Event "${event.id}" has a props field that is not an object. Props map proposition names to booleans, and anything else cannot be looked up by name. Use { propositionName: true } or leave props out when nothing holds at this event.`,
    );
  }
  for (const name of Object.keys(event.props)) {
    if (name.length === 0) {
      throw new TraceError(
        `Event "${event.id}" assigns a proposition with an empty name. No formula can reference it, so the assignment can only be a mistake in whatever produced the trace.`,
      );
    }
    const value = event.props[name];
    if (typeof value !== 'boolean') {
      throw new TraceError(
        `Event "${event.id}" assigns proposition "${name}" the value ${JSON.stringify(value)}, which is not a boolean. This monitor already reports a third verdict for genuinely unresolved cases, so it will not additionally guess at the truthiness of a string or a number: doing that would let a logging change flip a verdict without anyone noticing. Record true or false.`,
      );
    }
    if (declaredVocabulary !== undefined && !declaredVocabulary.has(name)) {
      const known = [...declaredVocabulary].sort().join(', ');
      throw new TraceError(
        `Event "${event.id}" assigns proposition "${name}", which is not in the declared vocabulary (${known || 'empty'}). You declared the vocabulary in order to catch exactly this, so the monitor is treating the mismatch as a misspelling rather than quietly adding a proposition no formula will ever mention. Correct the name, or add it to the "propositions" list.`,
      );
    }
  }
}

function groupByAgent(events: readonly TraceEvent[]): Map<string, TraceEvent[]> {
  const byAgent = new Map<string, TraceEvent[]>();
  for (const event of events) {
    const bucket = byAgent.get(event.agent);
    if (bucket === undefined) byAgent.set(event.agent, [event]);
    else bucket.push(event);
  }
  return byAgent;
}

/**
 * Each agent's events must occupy local positions 1..n with no gaps and no
 * repeats. A gap is not a cosmetic problem: `historically(p)` over a trace that
 * is missing an event is a claim about a run the monitor never saw, and it is
 * precisely the missing event that would have falsified it.
 */
function checkLocalSequences(
  byAgent: ReadonlyMap<string, TraceEvent[]>,
): Map<string, TraceEvent[]> {
  const sequences = new Map<string, TraceEvent[]>();

  for (const [agent, agentEvents] of byAgent) {
    const slots = new Map<number, TraceEvent>();
    for (const event of agentEvents) {
      const position = event.clock[agent] ?? 0;
      const existing = slots.get(position);
      if (existing !== undefined) {
        throw new TraceError(
          `Events "${existing.id}" and "${event.id}" both claim local position ${position} on agent "${agent}". An agent executes its events one at a time, so two of them cannot share a position: one of these clocks was stamped without advancing the counter, and accepting both would hide whichever one the monitor happened to order second.`,
        );
      }
      slots.set(position, event);
    }

    const ordered: TraceEvent[] = [];
    for (let position = 1; position <= agentEvents.length; position += 1) {
      const event = slots.get(position);
      if (event === undefined) {
        const present = [...slots.keys()].sort((a, b) => a - b).join(', ');
        throw new TraceError(
          `Agent "${agent}" has events at local positions ${present} but nothing at position ${position}. A missing event means the recorded trace is not the trace that ran, and any "historically" or "since" verdict over it would be a claim about events the monitor never saw, with the missing event being the likeliest one to have broken the invariant. Record the agent's complete local sequence, or leave that agent out of the trace entirely.`,
        );
      }
      ordered.push(event);
    }
    sequences.set(agent, ordered);
  }

  return sequences;
}

/**
 * Anything an event claims to know about must be reflected in its own clock,
 * component by component, because a receive merges the sender's clock in. This
 * is the check that catches clocks stitched together from separate runs, which
 * otherwise produce a happens-before relation that is not even a partial order
 * of anything real.
 */
function checkCausalClosure(
  events: readonly TraceEvent[],
  sequences: ReadonlyMap<string, TraceEvent[]>,
): void {
  for (const event of events) {
    for (const agent of Object.keys(event.clock)) {
      const position = event.clock[agent] ?? 0;
      if (position === 0) continue;

      const agentEvents = sequences.get(agent);
      if (agentEvents === undefined) {
        throw new TraceError(
          `Event "${event.id}" has clock component "${agent}"=${position}, but the trace contains no events from agent "${agent}". The clock says this event causally depends on something the trace does not contain, so its causal past is incomplete and no verdict computed over that past would be trustworthy. Include the missing agent's events, or drop the stale component from the clock.`,
        );
      }
      if (position > agentEvents.length) {
        throw new TraceError(
          `Event "${event.id}" claims knowledge of local position ${position} on agent "${agent}", but "${agent}" has only ${agentEvents.length} event${agentEvents.length === 1 ? '' : 's'} in this trace. The trace has been truncated somewhere upstream, and the events it is missing are exactly the ones inside the causal past this event depends on.`,
        );
      }

      // The event's own current position is itself, so there is nothing to
      // compare against. Its immediate predecessor is checked instead, which is
      // what forces one agent's events into a chain.
      const isSelf = agent === event.agent && position === (event.clock[event.agent] ?? 0);
      const observedPosition = isSelf ? position - 1 : position;
      if (observedPosition < 1) continue;

      const observed = requireIndex(agentEvents, observedPosition - 1, `agent "${agent}"`);
      if (!dominates(event.clock, observed.clock)) {
        throw new TraceError(
          `Event "${event.id}" (clock ${formatClock(event.clock)}) claims to have observed event "${observed.id}" (clock ${formatClock(observed.clock)}), but the observed clock is not dominated component by component. A vector clock is merged on receipt and on every local step, so anything an event knows about is reflected in its own clock. These two clocks cannot both have come from the same run, which usually means logs from two runs were merged.`,
        );
      }
    }
  }
}

function checkDistinctClocks(events: readonly TraceEvent[]): void {
  const seen = new Map<string, TraceEvent>();
  for (const event of events) {
    const key = formatClock(event.clock);
    const existing = seen.get(key);
    if (existing !== undefined) {
      throw new TraceError(
        `Events "${existing.id}" and "${event.id}" have identical vector clocks (${key}). Identical clocks place two events at the same point in the happens-before order, so the monitor cannot tell whether it is looking at one event logged twice or at two events whose order was lost. Deduplicate the log, or fix the clock that failed to advance.`,
      );
    }
    seen.set(key, event);
  }
}

function buildRelation(
  events: readonly TraceEvent[],
  declaredVocabulary: ReadonlySet<string> | undefined,
): PreparedTrace {
  const n = events.length;
  const raw = new Uint8Array(n * n);
  const pastSize = new Array<number>(n).fill(0);

  for (let i = 0; i < n; i += 1) {
    const a = requireIndex(events, i, 'the event list');
    for (let j = i + 1; j < n; j += 1) {
      const b = requireIndex(events, j, 'the event list');
      const relation = compareClocks(a.clock, b.clock);
      if (relation === 'before') {
        raw[i * n + j] = 1;
        pastSize[j] = (pastSize[j] ?? 0) + 1;
      } else if (relation === 'after') {
        raw[j * n + i] = 1;
        pastSize[i] = (pastSize[i] ?? 0) + 1;
      }
    }
  }

  // Report events in a causal order so that a reader scanning the verdict list
  // never sees an effect above its cause. Ordering by the size of the causal
  // past is a topological order because a strict cause has a strictly smaller
  // past, and the id breaks ties so that the output is stable run to run.
  const order = [...events.keys()].sort((i, j) => {
    const sizeDiff = (pastSize[i] ?? 0) - (pastSize[j] ?? 0);
    if (sizeDiff !== 0) return sizeDiff;
    const a = requireIndex(events, i, 'the event list');
    const b = requireIndex(events, j, 'the event list');
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const ordered = order.map((i) => requireIndex(events, i, 'the event list'));
  const hb = new Uint8Array(n * n);
  for (let i = 0; i < n; i += 1) {
    const from = requireIndex(order, i, 'the causal order');
    for (let j = 0; j < n; j += 1) {
      const to = requireIndex(order, j, 'the causal order');
      hb[i * n + j] = raw[from * n + to] ?? 0;
    }
  }

  const pastInclusive: number[][] = [];
  const notAfter: number[][] = [];
  const concurrent: number[][] = [];
  const predecessorCandidates: number[][] = [];
  const hasStrictPast: boolean[] = [];
  let concurrentPairs = 0;

  const shadowed = new Uint8Array(n);

  for (let i = 0; i < n; i += 1) {
    const past: number[] = [];
    const reachable: number[] = [];
    const parallel: number[] = [];
    for (let j = 0; j < n; j += 1) {
      const jBeforeI = hb[j * n + i] === 1;
      const iBeforeJ = hb[i * n + j] === 1;
      if (jBeforeI || j === i) past.push(j);
      if (!iBeforeJ) reachable.push(j);
      if (j !== i && !jBeforeI && !iBeforeJ) {
        parallel.push(j);
        if (j > i) concurrentPairs += 1;
      }
    }

    // An event that lies strictly below one of i's own causes can never be
    // adjacent to i, because that cause has to be scheduled between them. This
    // is what keeps prev() precise: without it, a totally ordered trace would
    // treat every earlier event as a possible predecessor and report unknown
    // for a formula that has only one possible answer.
    shadowed.fill(0);
    for (const cause of past) {
      if (cause === i) continue;
      for (let j = 0; j < n; j += 1) {
        if (hb[j * n + cause] === 1) shadowed[j] = 1;
      }
    }
    const adjacent: number[] = [];
    for (const j of reachable) {
      if (j === i || shadowed[j] === 1) continue;
      adjacent.push(j);
    }

    pastInclusive.push(past);
    notAfter.push(reachable);
    concurrent.push(parallel);
    predecessorCandidates.push(adjacent);
    hasStrictPast.push(past.length > 1);
  }

  const vocabulary =
    declaredVocabulary ?? new Set(ordered.flatMap((event) => Object.keys(event.props ?? {})));

  const indexOf = new Map<string, number>();
  ordered.forEach((event, index) => indexOf.set(event.id, index));

  return {
    kind: 'prepared-trace',
    events: ordered,
    indexOf,
    size: n,
    pastInclusive,
    notAfter,
    concurrent,
    predecessorCandidates,
    hasStrictPast,
    vocabulary,
    concurrentPairs,
    strictlyBefore: (i, j) => hb[i * n + j] === 1,
    holds: (i, proposition) =>
      requireIndex(ordered, i, 'the causal order').props?.[proposition] === true,
  };
}
