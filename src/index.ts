/**
 * trace-invariant-monitor
 *
 * Past time temporal invariants over partially ordered agent traces.
 *
 * The order events were written to a log is not the order they happened in. A
 * monitor that sorts by timestamp and evaluates a formula down the list is
 * answering a question about one arbitrary interleaving, and it answers it
 * confidently. This module reads causality out of vector clocks instead, and
 * returns a third verdict for the cases where the trace genuinely does not
 * decide.
 */

export {
  atom,
  and,
  childrenOf,
  collectAtoms,
  FALSE,
  formatFormula,
  FormulaError,
  historically,
  implies,
  not,
  once,
  or,
  prev,
  since,
  subformulas,
  TRUE,
  type Formula,
} from './formula.js';

export {
  compareClocks,
  dominates,
  formatClock,
  happensBefore,
  type ClockRelation,
  type VectorClock,
} from './clock.js';

export {
  isPreparedTrace,
  prepareTrace,
  TraceError,
  type PreparedTrace,
  type TraceEvent,
  type TraceInput,
} from './trace.js';

export {
  evaluateAt,
  InternalMonitorError,
  monitor,
  type EventVerdict,
  type MonitorReport,
  type Verdict,
} from './monitor.js';

export {
  EnumerationBudgetError,
  evaluateByEnumeration,
  type EnumerationOptions,
  type EnumerationResult,
} from './enumerate.js';

export {
  traceFromCausalGraph,
  traceFromMessages,
  type CausalEvent,
  type CausalGraphInput,
  type TranscriptEvent,
  type TranscriptOptions,
} from './adapt.js';

export { parseFormula } from './parse.js';

export { check, type CheckOptions, type CheckResult } from './check.js';
