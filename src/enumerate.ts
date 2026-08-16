/**
 * The exact answer, computed the expensive way.
 *
 * This walks every run of the trace, evaluates the formula along each one with
 * the ordinary total order recurrence, and collects which verdicts each event
 * saw. It is the definition that `monitor` approximates, and it exists for two
 * reasons: it is the oracle the abstraction is tested against, and it makes the
 * cost of exactness visible. The number of runs of a trace with k independent
 * agents of m events each is the multinomial coefficient in m and k, so a
 * fifteen event trace across three agents already has more than seven hundred
 * thousand of them. That is why the default budget is small and why exceeding
 * it is an error rather than a slow answer.
 */

import { formatFormula, subformulas, type Formula } from './formula.js';
import {
  isPreparedTrace,
  prepareTrace,
  requireIndex,
  type PreparedTrace,
  type TraceInput,
} from './trace.js';
import type { Verdict } from './monitor.js';

export class EnumerationBudgetError extends Error {
  readonly examined: number;
  readonly budget: number;
  constructor(message: string, examined: number, budget: number) {
    super(message);
    this.name = 'EnumerationBudgetError';
    this.examined = examined;
    this.budget = budget;
  }
}

export interface EnumerationOptions {
  /** Maximum number of runs to walk before refusing. Defaults to 20000. */
  readonly maxRuns?: number;
}

export interface EnumerationResult {
  readonly formula: string;
  readonly verdicts: ReadonlyMap<string, Verdict>;
  readonly runs: number;
}

export function evaluateByEnumeration(
  trace: TraceInput | PreparedTrace,
  formula: Formula,
  options: EnumerationOptions = {},
): EnumerationResult {
  const prepared: PreparedTrace = isPreparedTrace(trace) ? trace : prepareTrace(trace);
  const budget = options.maxRuns ?? 20_000;
  if (!Number.isInteger(budget) || budget < 1) {
    throw new EnumerationBudgetError(
      `maxRuns must be a positive integer, not ${JSON.stringify(budget)}. It is the number of runs the enumerator is allowed to walk before it gives up, and a zero or fractional limit would make the refusal depend on rounding rather than on the trace.`,
      0,
      0,
    );
  }

  const nodes = subformulas(formula);
  const nodeIndex = new Map<string, number>();
  nodes.forEach((node, i) => nodeIndex.set(formatFormula(node), i));
  const indexOfChild = (child: Formula): number => {
    const found = nodeIndex.get(formatFormula(child));
    if (found === undefined) {
      throw new Error(
        `Internal error: subformula ${formatFormula(child)} is missing from the evaluation table. This is a bug in trace-invariant-monitor.`,
      );
    }
    return found;
  };

  const n = prepared.size;
  const width = nodes.length;
  const seenTrue = new Uint8Array(n);
  const seenFalse = new Uint8Array(n);

  // remaining[j] counts how many events still have to be placed before j.
  const remaining = new Int32Array(n);
  for (let j = 0; j < n; j += 1) {
    let count = 0;
    for (let i = 0; i < n; i += 1) if (prepared.strictlyBefore(i, j)) count += 1;
    remaining[j] = count;
  }

  const placed = new Uint8Array(n);
  // One row per position in the run, holding the value of every subformula at
  // that position. Kept as a stack so the recurrence can read the previous row
  // without recomputing the prefix.
  const rows: Uint8Array[] = [];
  for (let depth = 0; depth <= n; depth += 1) rows.push(new Uint8Array(width));

  let runs = 0;

  const step = (depth: number): void => {
    if (depth === n) {
      runs += 1;
      if (runs > budget) {
        throw new EnumerationBudgetError(
          `Enumerating the runs of this trace passed the limit of ${budget}. The trace has ${n} events with ${prepared.concurrentPairs} concurrent pairs, and the number of runs grows factorially in how many events are mutually concurrent, so raising the limit will usually not be enough. Use monitor() instead, which answers the same question in polynomial time and reports unknown where this enumeration would have had to disagree with itself, or raise maxRuns if you know the trace is small.`,
          runs,
          budget,
        );
      }
      return;
    }

    for (let candidate = 0; candidate < n; candidate += 1) {
      if (placed[candidate] === 1 || remaining[candidate] !== 0) continue;

      const previous = requireIndex(rows, depth, 'the evaluation stack');
      const current = requireIndex(rows, depth + 1, 'the evaluation stack');
      evaluateRow(prepared, nodes, indexOfChild, candidate, depth > 0, previous, current);

      const top = width - 1;
      if (current[top] === 1) seenTrue[candidate] = 1;
      else seenFalse[candidate] = 1;

      placed[candidate] = 1;
      for (let j = 0; j < n; j += 1) {
        if (prepared.strictlyBefore(candidate, j)) remaining[j] = (remaining[j] ?? 0) - 1;
      }

      step(depth + 1);

      placed[candidate] = 0;
      for (let j = 0; j < n; j += 1) {
        if (prepared.strictlyBefore(candidate, j)) remaining[j] = (remaining[j] ?? 0) + 1;
      }
    }
  };

  step(0);

  const verdicts = new Map<string, Verdict>();
  for (let i = 0; i < n; i += 1) {
    const event = requireIndex(prepared.events, i, 'the causal order');
    const yes = seenTrue[i] === 1;
    const no = seenFalse[i] === 1;
    verdicts.set(event.id, yes && no ? 'unknown' : yes ? 'true' : 'false');
  }

  return { formula: formatFormula(formula), verdicts, runs };
}

/**
 * The textbook past time recurrence, one position at a time. Every operator
 * reads only the current event and the row for the previous position, which is
 * exactly the property that makes past time logic monitorable at all.
 */
function evaluateRow(
  trace: PreparedTrace,
  nodes: readonly Formula[],
  indexOfChild: (child: Formula) => number,
  event: number,
  hasPrevious: boolean,
  previous: Uint8Array,
  current: Uint8Array,
): void {
  for (let k = 0; k < nodes.length; k += 1) {
    const node = requireIndex(nodes, k, 'the subformula list');
    let value = 0;
    switch (node.kind) {
      case 'constant':
        value = node.value ? 1 : 0;
        break;
      case 'atom':
        value = trace.holds(event, node.name) ? 1 : 0;
        break;
      case 'not':
        value = current[indexOfChild(node.operand)] === 1 ? 0 : 1;
        break;
      case 'and':
        value =
          current[indexOfChild(node.left)] === 1 && current[indexOfChild(node.right)] === 1
            ? 1
            : 0;
        break;
      case 'or':
        value =
          current[indexOfChild(node.left)] === 1 || current[indexOfChild(node.right)] === 1
            ? 1
            : 0;
        break;
      case 'prev':
        value = hasPrevious && previous[indexOfChild(node.operand)] === 1 ? 1 : 0;
        break;
      case 'once':
        value =
          current[indexOfChild(node.operand)] === 1 || (hasPrevious && previous[k] === 1) ? 1 : 0;
        break;
      case 'historically':
        value =
          current[indexOfChild(node.operand)] === 1 && (!hasPrevious || previous[k] === 1) ? 1 : 0;
        break;
      case 'since':
        value =
          current[indexOfChild(node.trigger)] === 1 ||
          (current[indexOfChild(node.held)] === 1 && hasPrevious && previous[k] === 1)
            ? 1
            : 0;
        break;
    }
    current[k] = value;
  }
}
