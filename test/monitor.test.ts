import { describe, expect, it } from 'vitest';

import {
  and,
  atom,
  FALSE,
  formatFormula,
  historically,
  implies,
  not,
  once,
  or,
  prev,
  since,
  TRUE,
  type Formula,
} from '../src/formula.js';
import { evaluateAt, monitor, type Verdict } from '../src/monitor.js';
import { prepareTrace, type TraceEvent, type TraceInput } from '../src/trace.js';
import { builder, linearVerdictAt } from './helpers.js';

function verdictsOf(trace: TraceInput, formula: Formula): Record<string, Verdict> {
  const report = monitor(trace, formula);
  const out: Record<string, Verdict> = {};
  for (const entry of report.perEvent) out[entry.event] = entry.verdict;
  return out;
}

/** planner approves, worker acts, and nothing connects the two. */
function concurrentApproval(): TraceInput {
  return builder()
    .step('planner', 'p1', { approved: true, tool_call: false })
    .step('worker', 'w1', { approved: false, tool_call: true })
    .build();
}

describe('causal past versus recorded order', () => {
  it('is definite when the witness is genuinely in the causal past', () => {
    const trace = builder()
      .step('planner', 'p1', { approved: true, tool_call: false })
      .receive('worker', 'w1', 'p1', { approved: false, tool_call: true })
      .build();
    expect(evaluateAt(trace, once(atom('approved')), 'w1')).toBe('true');
  });

  it('refuses to decide when the witness is only concurrent', () => {
    expect(evaluateAt(concurrentApproval(), once(atom('approved')), 'w1')).toBe('unknown');
  });

  it('is exactly the case where a timestamp monitor flips with the recording', () => {
    const trace = concurrentApproval();
    const events = trace.events;
    const guard = implies(atom('tool_call'), once(atom('approved')));

    const approvalFirst: TraceEvent[] = [events[0] as TraceEvent, events[1] as TraceEvent];
    const callFirst: TraceEvent[] = [events[1] as TraceEvent, events[0] as TraceEvent];

    // The same partial order, recorded twice. A monitor that sorts by
    // timestamp reports safe once and unsafe once, and neither answer is a
    // property of the system.
    expect(linearVerdictAt(approvalFirst, 'w1', guard)).toBe(true);
    expect(linearVerdictAt(callFirst, 'w1', guard)).toBe(false);
    expect(evaluateAt(trace, guard, 'w1')).toBe('unknown');
  });

  it('reports the concurrent events that made the verdict unknown', () => {
    const report = monitor(concurrentApproval(), once(atom('approved')));
    const worker = report.perEvent.find((entry) => entry.event === 'w1');
    expect(worker?.verdict).toBe('unknown');
    expect(worker?.concurrent).toEqual(['p1']);
    const planner = report.perEvent.find((entry) => entry.event === 'p1');
    expect(planner?.verdict).toBe('true');
    // The list is a diagnosis of an unknown, not a general concurrency dump.
    expect(planner?.concurrent).toEqual([]);
  });
});

describe('since under three arrangements of the same three events', () => {
  const guard = since(not(atom('unsafe')), atom('reset'));

  it('is true when the unsafe step provably preceded the reset', () => {
    const trace = builder()
      .step('b', 'b1', { unsafe: true, reset: false })
      .receive('a', 'a1', 'b1', { unsafe: false, reset: true })
      .step('a', 'a2', { unsafe: false, reset: false })
      .build();
    expect(evaluateAt(trace, guard, 'a2')).toBe('true');
  });

  it('is unknown when the unsafe step is concurrent with the reset', () => {
    const trace = builder()
      .step('a', 'a1', { unsafe: false, reset: true })
      .step('b', 'b1', { unsafe: true, reset: false })
      .receive('a', 'a2', 'b1', { unsafe: false, reset: false })
      .build();
    expect(evaluateAt(trace, guard, 'a2')).toBe('unknown');
  });

  it('is false when the unsafe step provably followed the reset', () => {
    const trace = builder()
      .step('a', 'a1', { unsafe: false, reset: true })
      .receive('b', 'b1', 'a1', { unsafe: true, reset: false })
      .receive('a', 'a2', 'b1', { unsafe: false, reset: false })
      .build();
    expect(evaluateAt(trace, guard, 'a2')).toBe('false');
  });

  it('does not let a concurrent trigger manufacture safety', () => {
    // The reset is concurrent with everything, so no run is forced through it.
    const trace = builder()
      .step('a', 'a1', { unsafe: true, reset: false })
      .step('b', 'b1', { unsafe: false, reset: true })
      .build();
    expect(evaluateAt(trace, guard, 'a1')).toBe('unknown');
  });
});

describe('nested since keeps unknown instead of collapsing it', () => {
  function nestedTrace(): TraceInput {
    return builder()
      .step('A', 'a1', { a: false, b: false, c: true })
      .step('A', 'a2', { a: false, b: true, c: false })
      .step('B', 'b1', { a: false, b: false, c: false })
      .receive('A', 'a3', 'b1', { a: true, b: false, c: false })
      .build();
  }

  const inner = since(atom('a'), atom('b'));
  const outer = since(inner, atom('c'));

  it('marks the inner since unknown where the interleaving decides it', () => {
    expect(evaluateAt(nestedTrace(), inner, 'a3')).toBe('unknown');
    expect(evaluateAt(nestedTrace(), inner, 'a2')).toBe('unknown');
  });

  it('propagates that unknown through the outer since', () => {
    expect(evaluateAt(nestedTrace(), outer, 'a3')).toBe('unknown');
  });

  it('would report a false violation if the inner unknown were read as false', () => {
    const trace = nestedTrace();
    const innerVerdicts = verdictsOf(trace, inner);

    // The two valued shortcut: settle the inner formula first, write the
    // answer down as a proposition, and treat anything not definitely true as
    // false. It is the natural way to build this out of an existing monitor.
    const collapsed: TraceInput = {
      events: trace.events.map((event) => ({
        ...event,
        props: { ...(event.props ?? {}), x: innerVerdicts[event.id] === 'true' },
      })),
    };

    expect(evaluateAt(collapsed, since(atom('x'), atom('c')), 'a3')).toBe('false');
    expect(evaluateAt(trace, outer, 'a3')).toBe('unknown');
  });
});

describe('boolean connectives under three values', () => {
  it('keeps unknown under negation', () => {
    const trace = concurrentApproval();
    expect(evaluateAt(trace, not(once(atom('approved'))), 'w1')).toBe('unknown');
  });

  it('lets a definite disjunct settle an unknown one', () => {
    const trace = concurrentApproval();
    expect(evaluateAt(trace, or(once(atom('approved')), atom('tool_call')), 'w1')).toBe('true');
  });

  it('lets a definite conjunct falsify an unknown one', () => {
    const trace = concurrentApproval();
    expect(evaluateAt(trace, and(once(atom('approved')), atom('approved')), 'w1')).toBe('false');
  });

  it('handles constants', () => {
    const trace = concurrentApproval();
    expect(evaluateAt(trace, TRUE, 'w1')).toBe('true');
    expect(evaluateAt(trace, FALSE, 'w1')).toBe('false');
    expect(evaluateAt(trace, or(FALSE, once(atom('approved'))), 'w1')).toBe('unknown');
  });

  it('treats an unassigned proposition as false at that event', () => {
    const trace = builder()
      .step('a', 'a1', { p: true })
      .step('a', 'a2')
      .build();
    expect(evaluateAt(trace, atom('p'), 'a2')).toBe('false');
    expect(evaluateAt(trace, once(atom('p')), 'a2')).toBe('true');
  });
});

describe('historically and once', () => {
  it('reports a causally past violation as definitely false', () => {
    const trace = builder()
      .step('a', 'a1', { unsafe: false })
      .step('a', 'a2', { unsafe: true })
      .step('a', 'a3', { unsafe: false })
      .build();
    const report = monitor(trace, historically(not(atom('unsafe'))));
    expect(report.verdict).toBe('false');
    expect(report.violations).toEqual(['a2', 'a3']);
    expect(report.ambiguous).toEqual([]);
  });

  it('reports a concurrent violation as unknown at the concurrent point and false afterwards', () => {
    const trace = builder()
      .step('a', 'a1', { unsafe: false })
      .step('b', 'b1', { unsafe: true })
      .receive('a', 'a2', 'b1', { unsafe: false })
      .build();
    const verdicts = verdictsOf(trace, historically(not(atom('unsafe'))));
    expect(verdicts['a1']).toBe('unknown');
    expect(verdicts['b1']).toBe('false');
    expect(verdicts['a2']).toBe('false');
  });

  it('agrees with the negated dual of once everywhere', () => {
    const trace = builder()
      .step('a', 'a1', { p: true })
      .step('b', 'b1', { p: false })
      .step('b', 'b2', { p: true })
      .receive('a', 'a2', 'b1', { p: false })
      .build();
    const direct = verdictsOf(trace, historically(atom('p')));
    const dual = verdictsOf(trace, not(once(not(atom('p')))));
    expect(direct).toEqual(dual);
  });

  it('is definite for once when the witness is in the causal past of every event', () => {
    const trace = builder()
      .step('a', 'a1', { p: true })
      .step('a', 'a2', { p: false })
      .receive('b', 'b1', 'a2', { p: false })
      .build();
    const verdicts = verdictsOf(trace, once(atom('p')));
    expect(verdicts).toEqual({ a1: 'true', a2: 'true', b1: 'true' });
  });
});

describe('prev', () => {
  it('is false at the first event of a trace with no concurrency', () => {
    const trace = builder().step('a', 'a1', { p: true }).step('a', 'a2', { p: false }).build();
    const verdicts = verdictsOf(trace, prev(atom('p')));
    expect(verdicts).toEqual({ a1: 'false', a2: 'true' });
  });

  it('is unknown when more than one event could be the immediate predecessor', () => {
    const trace = builder()
      .step('a', 'a1', { p: true })
      .step('b', 'b1', { p: false })
      .receive('a', 'a2', 'b1', { p: false })
      .build();
    expect(evaluateAt(trace, prev(atom('p')), 'a2')).toBe('unknown');
  });

  it('is unknown at a first local event that has concurrent company', () => {
    // No causal past at all, but some run can still schedule the other agent
    // first, which makes prev true in that run and false in the other.
    const trace = builder().step('a', 'a1', { p: true }).step('b', 'b1', { p: true }).build();
    expect(evaluateAt(trace, prev(atom('p')), 'b1')).toBe('unknown');
  });
});

describe('a totally ordered trace is never ambiguous', () => {
  const trace = builder()
    .step('a', 'a1', { p: true, q: false })
    .step('a', 'a2', { p: false, q: true })
    .step('a', 'a3', { p: true, q: false })
    .step('a', 'a4', { p: true, q: true })
    .build();

  const formulas: Formula[] = [
    atom('p'),
    not(atom('q')),
    once(atom('q')),
    historically(atom('p')),
    prev(atom('p')),
    since(atom('p'), atom('q')),
    since(since(atom('p'), atom('q')), atom('p')),
    and(once(atom('p')), historically(or(atom('p'), atom('q')))),
    implies(atom('p'), once(atom('q'))),
  ];

  for (const formula of formulas) {
    it(`decides ${formatFormula(formula)} at every event`, () => {
      const report = monitor(trace, formula);
      expect(report.ambiguous).toEqual([]);
      for (const entry of report.perEvent) {
        expect(entry.verdict === 'true' || entry.verdict === 'false').toBe(true);
      }
    });
  }

  it('matches the textbook total order evaluation exactly', () => {
    const ordered = prepareTrace(trace).events;
    for (const formula of formulas) {
      for (const entry of monitor(trace, formula).perEvent) {
        const expected = linearVerdictAt(ordered, entry.event, formula) ? 'true' : 'false';
        expect(`${entry.event}:${entry.verdict}`).toBe(`${entry.event}:${expected}`);
      }
    }
  });
});

describe('report shape', () => {
  it('aggregates with false dominating unknown', () => {
    const trace = builder()
      .step('a', 'a1', { unsafe: false })
      .step('b', 'b1', { unsafe: true })
      .build();
    const report = monitor(trace, historically(not(atom('unsafe'))));
    expect(report.verdict).toBe('false');
    expect(report.violations).toEqual(['b1']);
    expect(report.ambiguous).toEqual(['a1']);
  });

  it('reports unknown overall when nothing is definitely violated', () => {
    const report = monitor(concurrentApproval(), once(atom('approved')));
    expect(report.verdict).toBe('unknown');
    expect(report.violations).toEqual([]);
    expect(report.ambiguous).toEqual(['w1']);
    expect(report.concurrentPairs).toBe(1);
  });

  it('reports true only when every event is definitely satisfied', () => {
    const trace = builder()
      .step('a', 'a1', { ok: true })
      .receive('b', 'b1', 'a1', { ok: true })
      .build();
    const report = monitor(trace, historically(atom('ok')));
    expect(report.verdict).toBe('true');
    expect(report.formula).toBe('historically("ok")');
    expect(report.perEvent.map((entry) => entry.agent)).toEqual(['a', 'b']);
  });

  it('agrees with evaluateAt for every event', () => {
    const trace = concurrentApproval();
    const formula = since(not(atom('tool_call')), atom('approved'));
    for (const entry of monitor(trace, formula).perEvent) {
      expect(evaluateAt(trace, formula, entry.event)).toBe(entry.verdict);
    }
  });
});
