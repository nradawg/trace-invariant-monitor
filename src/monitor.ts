/**
 * Three valued evaluation of past time formulas over a partial order.
 *
 * The semantics being approximated is defined over runs. A run is any total
 * order of the trace consistent with happens-before. A prefix ending at event e
 * is the part of a run up to and including e, so it is a consistent cut in
 * which e is maximal. A formula gets verdict TRUE at e when it holds at the end
 * of every such prefix, FALSE when it holds at the end of none, and UNKNOWN
 * otherwise.
 *
 * Enumerating those prefixes is exponential, so each subformula is evaluated
 * into a pair of bits instead:
 *
 *   must[e]  underapproximates "holds at the end of every prefix ending at e"
 *   may[e]   overapproximates  "holds at the end of some prefix ending at e"
 *
 * The pair is what makes the abstraction sound in both directions at once, and
 * it is what keeps UNKNOWN from collapsing under negation: `not` swaps the two
 * bits, so an unknown subformula stays unknown instead of being read as false.
 *
 * The rules below all reduce to two sets, computed once from the clocks:
 *
 *   pastInclusive(e)  the smallest prefix ending at e, present in every run
 *   notAfter(e)       the largest prefix ending at e, the union of all of them
 *
 * `must` quantifies over one and `may` over the other, and which way round it
 * goes is decided per operator by whether the operator is monotone in the
 * prefix. That duality is the whole algorithm.
 */

import {
  collectAtoms,
  formatFormula,
  subformulas,
  type Formula,
} from './formula.js';
import {
  isPreparedTrace,
  prepareTrace,
  requireIndex,
  TraceError,
  type PreparedTrace,
  type TraceInput,
} from './trace.js';

export class InternalMonitorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InternalMonitorError';
  }
}

export type Verdict = 'true' | 'false' | 'unknown';

export interface EventVerdict {
  readonly event: string;
  readonly agent: string;
  readonly verdict: Verdict;
  /**
   * Events concurrent with this one. Populated only for an unknown verdict,
   * where it is the answer to "why can you not decide": these are the events
   * whose position relative to this one the trace does not pin down.
   */
  readonly concurrent: readonly string[];
}

export interface MonitorReport {
  readonly formula: string;
  /** Kleene conjunction over every event: false dominates, then unknown. */
  readonly verdict: Verdict;
  readonly perEvent: readonly EventVerdict[];
  readonly violations: readonly string[];
  readonly ambiguous: readonly string[];
  readonly concurrentPairs: number;
}

interface Valuation {
  readonly must: Uint8Array;
  readonly may: Uint8Array;
}

export function monitor(trace: TraceInput | PreparedTrace, formula: Formula): MonitorReport {
  const prepared = isPreparedTrace(trace) ? trace : prepareTrace(trace);
  const table = evaluateAll(prepared, formula);

  const perEvent: EventVerdict[] = [];
  const violations: string[] = [];
  const ambiguous: string[] = [];

  for (let i = 0; i < prepared.size; i += 1) {
    const event = requireIndex(prepared.events, i, 'the causal order');
    const verdict = verdictAt(table, i);
    if (verdict === 'false') violations.push(event.id);
    if (verdict === 'unknown') ambiguous.push(event.id);
    perEvent.push({
      event: event.id,
      agent: event.agent,
      verdict,
      concurrent:
        verdict === 'unknown'
          ? requireIndex(prepared.concurrent, i, 'the concurrency index').map(
              (j) => requireIndex(prepared.events, j, 'the causal order').id,
            )
          : [],
    });
  }

  return {
    formula: formatFormula(formula),
    verdict:
      violations.length > 0 ? 'false' : ambiguous.length > 0 ? 'unknown' : 'true',
    perEvent,
    violations,
    ambiguous,
    concurrentPairs: prepared.concurrentPairs,
  };
}

export function evaluateAt(
  trace: TraceInput | PreparedTrace,
  formula: Formula,
  eventId: string,
): Verdict {
  const prepared = isPreparedTrace(trace) ? trace : prepareTrace(trace);
  const index = prepared.indexOf.get(eventId);
  if (index === undefined) {
    const known = prepared.events
      .slice(0, 8)
      .map((event) => event.id)
      .join(', ');
    throw new TraceError(
      `No event with id "${eventId}" is in this trace. A verdict is always relative to an observation point, so the monitor will not fall back to the last event or to the whole trace: those answer a different question. Known ids start with: ${known}${prepared.size > 8 ? ', ...' : ''}.`,
    );
  }
  return verdictAt(evaluateAll(prepared, formula), index);
}

function verdictAt(table: Valuation, index: number): Verdict {
  if (table.must[index] === 1) return 'true';
  if (table.may[index] === 1) return 'unknown';
  return 'false';
}

function evaluateAll(trace: PreparedTrace, formula: Formula): Valuation {
  checkVocabulary(trace, formula);

  const computed = new Map<string, Valuation>();
  for (const node of subformulas(formula)) {
    const key = formatFormula(node);
    const value = evaluateNode(trace, node, computed);
    assertConsistent(trace, key, value);
    computed.set(key, value);
  }

  const result = computed.get(formatFormula(formula));
  if (result === undefined) {
    throw new InternalMonitorError(
      'The subformula table did not contain the top level formula after evaluation. This is a bug in trace-invariant-monitor and should be reported with the formula that triggered it.',
    );
  }
  return result;
}

/**
 * A proposition that appears in no event is refused rather than treated as
 * false everywhere. "False everywhere" and "misspelled" are indistinguishable
 * from inside the monitor and they produce opposite verdicts for anything under
 * a negation, so the caller has to say which one it meant.
 */
function checkVocabulary(trace: PreparedTrace, formula: Formula): void {
  for (const name of collectAtoms(formula)) {
    if (trace.vocabulary.has(name)) continue;
    const known = [...trace.vocabulary].sort().join(', ');
    throw new TraceError(
      `The formula references proposition "${name}", which no event in this trace assigns and which the trace does not declare. The monitor cannot tell a proposition that is deliberately false everywhere from a misspelled one, and the two give opposite answers for anything under a negation, such as historically(not(${name})). Declare the intended vocabulary with the "propositions" field of the trace to assert that the name is deliberate. Names currently in the trace: ${known || 'none'}.`,
    );
  }
}

/**
 * `must` implies `may` for every operator, by construction. Checking it is
 * cheap and it catches a wrong quantification range immediately, which is the
 * mistake that would otherwise surface as a confident and wrong verdict.
 */
function assertConsistent(trace: PreparedTrace, key: string, value: Valuation): void {
  for (let i = 0; i < trace.size; i += 1) {
    if (value.must[i] === 1 && value.may[i] !== 1) {
      const event = requireIndex(trace.events, i, 'the causal order');
      throw new InternalMonitorError(
        `Subformula ${key} was computed as necessarily true and possibly false at event "${event.id}" at the same time. That combination cannot arise from a sound rule, so this is a bug in trace-invariant-monitor and should be reported with the trace and formula that produced it.`,
      );
    }
  }
}

function lookup(computed: ReadonlyMap<string, Valuation>, node: Formula): Valuation {
  const value = computed.get(formatFormula(node));
  if (value === undefined) {
    throw new InternalMonitorError(
      `Subformula ${formatFormula(node)} was evaluated before one of its children. The subformula ordering is supposed to make that impossible, so this is a bug in trace-invariant-monitor.`,
    );
  }
  return value;
}

function evaluateNode(
  trace: PreparedTrace,
  node: Formula,
  computed: ReadonlyMap<string, Valuation>,
): Valuation {
  const n = trace.size;
  const must = new Uint8Array(n);
  const may = new Uint8Array(n);

  switch (node.kind) {
    case 'constant': {
      const bit = node.value ? 1 : 0;
      must.fill(bit);
      may.fill(bit);
      return { must, may };
    }

    case 'atom': {
      // An atom is a property of one event, so it does not depend on the order
      // anything else was scheduled in. This is the only place where must and
      // may are exactly equal by definition rather than by luck.
      for (let i = 0; i < n; i += 1) {
        const bit = trace.holds(i, node.name) ? 1 : 0;
        must[i] = bit;
        may[i] = bit;
      }
      return { must, may };
    }

    case 'not': {
      const child = lookup(computed, node.operand);
      for (let i = 0; i < n; i += 1) {
        must[i] = child.may[i] === 1 ? 0 : 1;
        may[i] = child.must[i] === 1 ? 0 : 1;
      }
      return { must, may };
    }

    case 'and': {
      const left = lookup(computed, node.left);
      const right = lookup(computed, node.right);
      for (let i = 0; i < n; i += 1) {
        must[i] = left.must[i] === 1 && right.must[i] === 1 ? 1 : 0;
        // Overapproximate: both sides being separately possible does not make
        // them possible together, since they may need different interleavings.
        // Widening here is what keeps the verdict sound rather than exact.
        may[i] = left.may[i] === 1 && right.may[i] === 1 ? 1 : 0;
      }
      return { must, may };
    }

    case 'or': {
      const left = lookup(computed, node.left);
      const right = lookup(computed, node.right);
      for (let i = 0; i < n; i += 1) {
        must[i] = left.must[i] === 1 || right.must[i] === 1 ? 1 : 0;
        may[i] = left.may[i] === 1 || right.may[i] === 1 ? 1 : 0;
      }
      return { must, may };
    }

    case 'prev': {
      const child = lookup(computed, node.operand);
      for (let i = 0; i < n; i += 1) {
        // The immediate predecessor is not a single event: it is a choice the
        // run makes among the maximal elements of the prefix below this one.
        // `must` demands the property from every candidate, `may` accepts it
        // from any one of them. The guard on the strict causal past is
        // separate, because the smallest prefix ending here has a predecessor
        // only when this event actually has a cause.
        const candidates = requireIndex(trace.predecessorCandidates, i, 'the adjacency index');
        let all = requireIndex(trace.hasStrictPast, i, 'the causal past index');
        let some = false;
        for (const j of candidates) {
          if (child.must[j] !== 1) all = false;
          if (child.may[j] === 1) some = true;
        }
        must[i] = all ? 1 : 0;
        may[i] = some ? 1 : 0;
      }
      return { must, may };
    }

    case 'once': {
      const child = lookup(computed, node.operand);
      for (let i = 0; i < n; i += 1) {
        // Once is monotone in the prefix: a witness cannot be taken away by
        // adding events. So it is guaranteed exactly when the smallest prefix
        // already contains a witness, and possible when the largest one does.
        must[i] = someOf(requireIndex(trace.pastInclusive, i, 'the causal past index'), child.must);
        may[i] = someOf(requireIndex(trace.notAfter, i, 'the prefix index'), child.may);
      }
      return { must, may };
    }

    case 'historically': {
      const child = lookup(computed, node.operand);
      for (let i = 0; i < n; i += 1) {
        // Antitone in the prefix, so the quantifiers swap sides relative to
        // once. Getting this backwards is the classic bug: it would let a
        // violation sitting on a concurrent branch go unreported.
        must[i] = everyOf(requireIndex(trace.notAfter, i, 'the prefix index'), child.must);
        may[i] = everyOf(requireIndex(trace.pastInclusive, i, 'the causal past index'), child.may);
      }
      return { must, may };
    }

    case 'since': {
      const held = lookup(computed, node.held);
      const trigger = lookup(computed, node.trigger);
      for (let i = 0; i < n; i += 1) {
        must[i] = sinceMust(trace, i, held, trigger);
        may[i] = sinceMay(trace, i, held, trigger);
      }
      return { must, may };
    }
  }
}

/**
 * Guaranteed since: there is a trigger in the causal past, so every run passes
 * through it, and every event that could possibly land after it satisfies the
 * held condition. "Could possibly land after it" is everything in the largest
 * prefix that is not forced to come before the trigger, which is why the test
 * is `not strictlyBefore(g, f)` rather than `strictlyBefore(f, g)`. Using the
 * narrower test would ignore events concurrent with the trigger, and those are
 * exactly the ones a hostile scheduler puts after it.
 */
function sinceMust(
  trace: PreparedTrace,
  index: number,
  held: Valuation,
  trigger: Valuation,
): number {
  const candidates = requireIndex(trace.pastInclusive, index, 'the causal past index');
  const exposed = requireIndex(trace.notAfter, index, 'the prefix index');

  for (const witness of candidates) {
    if (trigger.must[witness] !== 1) continue;
    let intact = true;
    for (const other of exposed) {
      if (other === witness) continue;
      if (trace.strictlyBefore(other, witness)) continue;
      if (held.must[other] !== 1) {
        intact = false;
        break;
      }
    }
    if (intact) return 1;
  }
  return 0;
}

/**
 * Possible since: a trigger anywhere in the largest prefix, and the held
 * condition only on the events that no run can avoid placing after it, namely
 * the ones causally after the trigger and inside the smallest prefix. Demanding
 * more than that here would underapproximate `may`, which is the unsound
 * direction: it would turn an unknown into a confident false.
 */
function sinceMay(
  trace: PreparedTrace,
  index: number,
  held: Valuation,
  trigger: Valuation,
): number {
  const candidates = requireIndex(trace.notAfter, index, 'the prefix index');
  const forced = requireIndex(trace.pastInclusive, index, 'the causal past index');

  for (const witness of candidates) {
    if (trigger.may[witness] !== 1) continue;
    let intact = true;
    for (const other of forced) {
      if (!trace.strictlyBefore(witness, other)) continue;
      if (held.may[other] !== 1) {
        intact = false;
        break;
      }
    }
    if (intact) return 1;
  }
  return 0;
}

function someOf(indexes: readonly number[], bits: Uint8Array): number {
  for (const i of indexes) if (bits[i] === 1) return 1;
  return 0;
}

function everyOf(indexes: readonly number[], bits: Uint8Array): number {
  for (const i of indexes) if (bits[i] !== 1) return 0;
  return 1;
}
