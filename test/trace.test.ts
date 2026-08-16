import { describe, expect, it } from 'vitest';

import { compareClocks, dominates, formatClock, happensBefore } from '../src/clock.js';
import { atom, FormulaError, formatFormula, not, once, since, subformulas, and } from '../src/formula.js';
import { prepareTrace, TraceError, type TraceInput } from '../src/trace.js';
import { evaluateAt, monitor } from '../src/monitor.js';
import { builder } from './helpers.js';

function refuse(input: unknown): TraceError {
  try {
    prepareTrace(input as TraceInput);
  } catch (error) {
    if (error instanceof TraceError) return error;
    throw error;
  }
  throw new Error('expected prepareTrace to refuse this trace');
}

describe('vector clock comparison', () => {
  it('orders a clock that is dominated and strictly smaller', () => {
    expect(compareClocks({ a: 1 }, { a: 2 })).toBe('before');
    expect(compareClocks({ a: 2 }, { a: 1 })).toBe('after');
  });

  it('reports concurrency when neither clock dominates', () => {
    expect(compareClocks({ a: 1 }, { b: 1 })).toBe('concurrent');
    expect(compareClocks({ a: 2, b: 1 }, { a: 1, b: 2 })).toBe('concurrent');
  });

  it('treats a missing component as zero in both directions', () => {
    expect(compareClocks({ a: 1 }, { a: 1, b: 1 })).toBe('before');
    expect(compareClocks({ a: 1, b: 1 }, { a: 1 })).toBe('after');
    expect(compareClocks({ a: 1, b: 0 }, { a: 1 })).toBe('equal');
  });

  it('never calls an event its own predecessor', () => {
    expect(happensBefore({ a: 3, b: 2 }, { a: 3, b: 2 })).toBe(false);
    expect(compareClocks({ a: 3 }, { a: 3 })).toBe('equal');
  });

  it('reports domination for equal and smaller clocks alike', () => {
    expect(dominates({ a: 2, b: 1 }, { a: 1 })).toBe(true);
    expect(dominates({ a: 2, b: 1 }, { a: 2, b: 1 })).toBe(true);
    expect(dominates({ a: 2 }, { b: 1 })).toBe(false);
  });

  it('formats clocks stably and drops zero components', () => {
    expect(formatClock({ b: 2, a: 1, c: 0 })).toBe('a=1, b=2');
    expect(formatClock({ a: 0 })).toBe('(zero)');
  });
});

describe('trace admission', () => {
  it('refuses an empty trace instead of reporting a vacuous pass', () => {
    expect(refuse({ events: [] }).message).toMatch(/contains no events/);
  });

  it('refuses input that is not a trace object', () => {
    expect(refuse(null).message).toMatch(/must be an object with an "events" array/);
    expect(refuse({ events: 'nope' }).message).toMatch(/must be an object with an "events" array/);
  });

  it('refuses duplicate event ids', () => {
    const input: TraceInput = {
      events: [
        { id: 'e1', agent: 'a', clock: { a: 1 } },
        { id: 'e1', agent: 'a', clock: { a: 2 } },
      ],
    };
    expect(refuse(input).message).toMatch(/Two events share the id "e1"/);
  });

  it('refuses an event with no usable id', () => {
    expect(refuse({ events: [{ id: '', agent: 'a', clock: { a: 1 } }] }).message).toMatch(
      /no usable id/,
    );
  });

  it('refuses an event with no usable agent', () => {
    expect(refuse({ events: [{ id: 'e1', agent: '', clock: { a: 1 } }] }).message).toMatch(
      /no usable agent/,
    );
  });

  it('refuses an event with no clock', () => {
    expect(refuse({ events: [{ id: 'e1', agent: 'a' }] }).message).toMatch(
      /no vector clock object/,
    );
  });

  it('refuses an empty clock', () => {
    expect(refuse({ events: [{ id: 'e1', agent: 'a', clock: {} }] }).message).toMatch(
      /empty vector clock/,
    );
  });

  it('refuses fractional and negative clock components', () => {
    expect(refuse({ events: [{ id: 'e1', agent: 'a', clock: { a: 1.5 } }] }).message).toMatch(
      /not a non negative integer/,
    );
    expect(refuse({ events: [{ id: 'e1', agent: 'a', clock: { a: -1 } }] }).message).toMatch(
      /not a non negative integer/,
    );
    expect(
      refuse({ events: [{ id: 'e1', agent: 'a', clock: { a: Number.NaN } }] }).message,
    ).toMatch(/not a non negative integer/);
  });

  it('refuses an event that did not advance its own agent counter', () => {
    const input: TraceInput = {
      events: [
        { id: 'e1', agent: 'b', clock: { a: 1 } },
        { id: 'e2', agent: 'a', clock: { a: 1 } },
      ],
    };
    expect(refuse(input).message).toMatch(/no positive component for "b"/);
  });

  it('refuses two events claiming the same local position', () => {
    const input: TraceInput = {
      events: [
        { id: 'e1', agent: 'a', clock: { a: 1 } },
        { id: 'e2', agent: 'a', clock: { a: 1, b: 1 } },
        { id: 'f1', agent: 'b', clock: { b: 1 } },
      ],
    };
    expect(refuse(input).message).toMatch(/both claim local position 1 on agent "a"/);
  });

  it('refuses a gap in an agent local sequence, because the missing event is the one that matters', () => {
    const input: TraceInput = {
      events: [
        { id: 'e1', agent: 'a', clock: { a: 1 } },
        { id: 'e3', agent: 'a', clock: { a: 3 } },
      ],
    };
    const message = refuse(input).message;
    expect(message).toMatch(/nothing at position 2/);
    expect(message).toMatch(/not the trace that ran/);
  });

  it('refuses a clock component naming an agent with no events', () => {
    const input: TraceInput = { events: [{ id: 'e1', agent: 'a', clock: { a: 1, ghost: 1 } }] };
    expect(refuse(input).message).toMatch(/no events from agent "ghost"/);
  });

  it('refuses a clock that claims knowledge past the end of another agent', () => {
    const input: TraceInput = {
      events: [
        { id: 'e1', agent: 'a', clock: { a: 1, b: 5 } },
        { id: 'f1', agent: 'b', clock: { b: 1 } },
      ],
    };
    expect(refuse(input).message).toMatch(/only 1 event in this trace/);
  });

  it('refuses clocks that cannot come from one run', () => {
    const input: TraceInput = {
      events: [
        { id: 'g1', agent: 'c', clock: { c: 1 } },
        { id: 'f1', agent: 'b', clock: { b: 1, c: 1 } },
        { id: 'e1', agent: 'a', clock: { a: 1, b: 1 } },
      ],
    };
    const message = refuse(input).message;
    expect(message).toMatch(/claims to have observed event "f1"/);
    expect(message).toMatch(/not dominated component by component/);
  });

  it('refuses two events with identical clocks', () => {
    const input: TraceInput = {
      events: [
        { id: 'e1', agent: 'a', clock: { a: 1, b: 1 } },
        { id: 'f1', agent: 'b', clock: { a: 1, b: 1 } },
      ],
    };
    expect(refuse(input).message).toMatch(/identical vector clocks/);
  });

  it('refuses a same agent chain that runs backwards', () => {
    const input: TraceInput = {
      events: [
        { id: 'e1', agent: 'a', clock: { a: 1, b: 1 } },
        { id: 'e2', agent: 'a', clock: { a: 2 } },
        { id: 'f1', agent: 'b', clock: { b: 1 } },
      ],
    };
    expect(refuse(input).message).toMatch(/not dominated component by component/);
  });

  it('refuses a non boolean proposition value', () => {
    const input = {
      events: [{ id: 'e1', agent: 'a', clock: { a: 1 }, props: { ready: 'yes' } }],
    };
    const message = refuse(input).message;
    expect(message).toMatch(/is not a boolean/);
    expect(message).toMatch(/will not additionally guess/);
  });

  it('refuses a props field that is not an object', () => {
    expect(
      refuse({ events: [{ id: 'e1', agent: 'a', clock: { a: 1 }, props: ['ready'] }] }).message,
    ).toMatch(/props field that is not an object/);
  });

  it('refuses a proposition with an empty name', () => {
    expect(
      refuse({ events: [{ id: 'e1', agent: 'a', clock: { a: 1 }, props: { '': true } }] }).message,
    ).toMatch(/empty name/);
  });

  it('refuses an event proposition outside a declared vocabulary', () => {
    const input: TraceInput = {
      events: [{ id: 'e1', agent: 'a', clock: { a: 1 }, props: { aproved: true } }],
      propositions: ['approved'],
    };
    expect(refuse(input).message).toMatch(/not in the declared vocabulary/);
  });

  it('refuses a duplicated declared proposition', () => {
    const input: TraceInput = {
      events: [{ id: 'e1', agent: 'a', clock: { a: 1 } }],
      propositions: ['approved', 'approved'],
    };
    expect(refuse(input).message).toMatch(/lists "approved" more than once/);
  });

  it('refuses a propositions field that is not an array', () => {
    const input = { events: [{ id: 'e1', agent: 'a', clock: { a: 1 } }], propositions: 'approved' };
    expect(refuse(input).message).toMatch(/must be an array of proposition names/);
  });

  it('accepts a well formed trace and reports it in causal order', () => {
    const trace = builder()
      .step('worker', 'w1', { busy: true })
      .step('planner', 'p1', { approved: true })
      .receive('worker', 'w2', 'p1', { busy: false })
      .build();
    const prepared = prepareTrace(trace);
    const ids = prepared.events.map((event) => event.id);
    expect(ids.indexOf('p1')).toBeLessThan(ids.indexOf('w2'));
    expect(ids.indexOf('w1')).toBeLessThan(ids.indexOf('w2'));
    expect(prepared.size).toBe(3);
  });

  it('counts concurrent pairs rather than assuming a total order', () => {
    const trace = builder()
      .step('a', 'a1')
      .step('b', 'b1')
      .receive('a', 'a2', 'b1')
      .build();
    // a1 is concurrent with b1 only: a2 causally follows both.
    expect(prepareTrace(trace).concurrentPairs).toBe(1);
  });

  it('reuses a prepared trace without revalidating it', () => {
    const prepared = prepareTrace(builder().step('a', 'a1', { p: true }).build());
    expect(monitor(prepared, atom('p')).verdict).toBe('true');
    expect(evaluateAt(prepared, atom('p'), 'a1')).toBe('true');
  });
});

describe('formula construction', () => {
  it('refuses an atom with no name', () => {
    expect(() => atom('')).toThrow(FormulaError);
  });

  it('refuses an operand that is not a formula', () => {
    expect(() => not('approved' as never)).toThrow(FormulaError);
    expect(() => since(atom('p'), null as never)).toThrow(FormulaError);
  });

  it('formats formulas unambiguously', () => {
    expect(formatFormula(since(not(atom('unsafe')), atom('reset')))).toBe(
      'since(not("unsafe"), "reset")',
    );
  });

  it('lists subformulas children first and deduplicates shared structure', () => {
    const shared = once(atom('p'));
    const ordered = subformulas(and(shared, shared)).map(formatFormula);
    expect(ordered).toEqual(['"p"', 'once("p")', 'and(once("p"), once("p"))']);
  });
});

describe('vocabulary', () => {
  it('refuses a formula naming a proposition the trace never assigns', () => {
    const trace = builder().step('a', 'a1', { approved: true }).build();
    let message = '';
    try {
      monitor(trace, once(atom('aproved')));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/cannot tell a proposition that is deliberately false everywhere/);
  });

  it('accepts a declared proposition that no event happens to set', () => {
    const trace = builder().step('a', 'a1', { approved: true }).build(['approved', 'unsafe']);
    expect(monitor(trace, once(atom('unsafe'))).verdict).toBe('false');
  });

  it('refuses a verdict request for an event that is not in the trace', () => {
    const trace = builder().step('a', 'a1', { p: true }).build();
    expect(() => evaluateAt(trace, atom('p'), 'nope')).toThrow(/No event with id "nope"/);
  });
});
