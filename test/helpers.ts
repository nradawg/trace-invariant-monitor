import type { Formula } from '../src/formula.js';
import type { TraceEvent, TraceInput } from '../src/trace.js';

/**
 * Builds vector clocks the way a correct runtime would, so that the tests
 * exercise the monitor rather than the trace validator.
 */
export function builder() {
  const local = new Map<string, Record<string, number>>();
  const byId = new Map<string, Record<string, number>>();
  const events: TraceEvent[] = [];

  function stamp(agent: string, id: string, props: Record<string, boolean> | undefined) {
    const current = { ...(local.get(agent) ?? {}) };
    current[agent] = (current[agent] ?? 0) + 1;
    local.set(agent, current);
    const clock = { ...current };
    byId.set(id, clock);
    events.push(props === undefined ? { id, agent, clock } : { id, agent, clock, props });
  }

  return {
    step(agent: string, id: string, props?: Record<string, boolean>) {
      stamp(agent, id, props);
      return this;
    },
    receive(agent: string, id: string, from: string, props?: Record<string, boolean>) {
      const sender = byId.get(from);
      if (sender === undefined) throw new Error(`test builder: unknown source event ${from}`);
      const current = { ...(local.get(agent) ?? {}) };
      for (const key of Object.keys(sender)) {
        current[key] = Math.max(current[key] ?? 0, sender[key] ?? 0);
      }
      local.set(agent, current);
      stamp(agent, id, props);
      return this;
    },
    build(propositions?: readonly string[]): TraceInput {
      return propositions === undefined ? { events } : { events, propositions };
    },
    events(): TraceEvent[] {
      return events;
    },
  };
}

/**
 * The monitor this module exists to replace: assume the recorded order is the
 * real order and run the textbook total order recurrence down it.
 */
export function linearEvaluate(order: readonly TraceEvent[], k: number, f: Formula): boolean {
  const event = order[k];
  if (event === undefined) throw new Error('test evaluator: position out of range');
  switch (f.kind) {
    case 'constant':
      return f.value;
    case 'atom':
      return event.props?.[f.name] === true;
    case 'not':
      return !linearEvaluate(order, k, f.operand);
    case 'and':
      return linearEvaluate(order, k, f.left) && linearEvaluate(order, k, f.right);
    case 'or':
      return linearEvaluate(order, k, f.left) || linearEvaluate(order, k, f.right);
    case 'prev':
      return k > 0 && linearEvaluate(order, k - 1, f.operand);
    case 'once':
      return linearEvaluate(order, k, f.operand) || (k > 0 && linearEvaluate(order, k - 1, f));
    case 'historically':
      return (
        linearEvaluate(order, k, f.operand) && (k === 0 || linearEvaluate(order, k - 1, f))
      );
    case 'since':
      return (
        linearEvaluate(order, k, f.trigger) ||
        (linearEvaluate(order, k, f.held) && k > 0 && linearEvaluate(order, k - 1, f))
      );
  }
}

export function linearVerdictAt(
  order: readonly TraceEvent[],
  eventId: string,
  f: Formula,
): boolean {
  const index = order.findIndex((event) => event.id === eventId);
  if (index < 0) throw new Error(`test evaluator: no event ${eventId}`);
  return linearEvaluate(order, index, f);
}

/** Deterministic PRNG so a failing property test can be reproduced exactly. */
export function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

export function pick<T>(random: () => number, items: readonly T[]): T {
  const chosen = items[Math.floor(random() * items.length)];
  if (chosen === undefined) throw new Error('test generator: empty choice list');
  return chosen;
}
