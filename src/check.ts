/**
 * One call from parsed JSON to verdicts, for the place this usually runs: a
 * CI step or an eval harness holding a transcript file and a list of
 * invariants. `bin/cli.mjs` is a thin wrapper around this function.
 */

import { traceFromCausalGraph, traceFromMessages, type CausalGraphInput, type TranscriptOptions } from './adapt.js';
import { collectAtoms, type Formula } from './formula.js';
import { monitor, type MonitorReport, type Verdict } from './monitor.js';
import { parseFormula } from './parse.js';
import { prepareTrace, TraceError, type TraceInput } from './trace.js';

export interface CheckOptions {
  /** Passed to `traceFromMessages` when the input is a transcript. */
  readonly parallelToolCalls?: TranscriptOptions['parallelToolCalls'];
}

export interface CheckResult {
  /** Kleene conjunction over every invariant: false dominates, then unknown. */
  readonly verdict: Verdict;
  readonly reports: readonly MonitorReport[];
  /** 0 when every invariant is true, 1 when any is false, 2 when none is false and any is unknown. */
  readonly exitCode: 0 | 1 | 2;
}

/**
 * Accepts a transcript (an array of messages, or an object with a `messages`
 * array), a causal graph (`events` without clocks), or a trace (`events` with
 * clocks). For a transcript, every proposition the invariants name is
 * declared, so an invariant about a tool that was not called holds vacuously.
 */
export function check(
  input: unknown,
  invariants: readonly (string | Formula)[],
  options: CheckOptions = {},
): CheckResult {
  const formulas = invariants.map((invariant) => (typeof invariant === 'string' ? parseFormula(invariant) : invariant));
  const named = new Set<string>();
  for (const formula of formulas) for (const name of collectAtoms(formula)) named.add(name);

  const wrapper = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  const messages = Array.isArray(input) ? input : wrapper.messages;
  let trace: TraceInput;
  if (Array.isArray(messages)) {
    trace = traceFromMessages(messages, {
      propositions: [...named],
      ...(options.parallelToolCalls === undefined ? {} : { parallelToolCalls: options.parallelToolCalls }),
    });
  } else if (Array.isArray(wrapper.events)) {
    const clocked = wrapper.events.some(
      (event) => typeof event === 'object' && event !== null && 'clock' in (event as object),
    );
    trace = clocked ? (input as TraceInput) : traceFromCausalGraph(input as CausalGraphInput);
  } else {
    throw new TraceError(
      'The input is neither a transcript nor a trace. Nothing in it says what happened, so there is nothing to check. Pass an array of messages, an object with a `messages` array, or an object with an `events` array.',
    );
  }

  const prepared = prepareTrace(trace);
  const reports = formulas.map((formula) => monitor(prepared, formula));
  const verdict: Verdict = reports.some((report) => report.verdict === 'false')
    ? 'false'
    : reports.some((report) => report.verdict === 'unknown')
      ? 'unknown'
      : 'true';
  return { verdict, reports, exitCode: verdict === 'true' ? 0 : verdict === 'false' ? 1 : 2 };
}
