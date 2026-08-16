import { describe, expect, it } from 'vitest';

import {
  and,
  atom,
  formatFormula,
  historically,
  not,
  once,
  or,
  prev,
  since,
  type Formula,
} from '../src/formula.js';
import { monitor, type Verdict } from '../src/monitor.js';
import { EnumerationBudgetError, evaluateByEnumeration } from '../src/enumerate.js';
import { prepareTrace, type TraceInput } from '../src/trace.js';
import { builder, pick, rng } from './helpers.js';

function randomTrace(random: () => number, agents: readonly string[], count: number): TraceInput {
  const build = builder();
  const created: { id: string; agent: string }[] = [];
  for (let i = 0; i < count; i += 1) {
    const agent = pick(random, agents);
    const id = `e${i}`;
    const props = { p: random() < 0.5, q: random() < 0.5 };
    const elsewhere = created.filter((event) => event.agent !== agent);
    if (elsewhere.length > 0 && random() < 0.4) {
      build.receive(agent, id, pick(random, elsewhere).id, props);
    } else {
      build.step(agent, id, props);
    }
    created.push({ id, agent });
  }
  return build.build();
}

function randomFormula(random: () => number, depth: number): Formula {
  if (depth <= 0) return random() < 0.5 ? atom('p') : atom('q');
  switch (Math.floor(random() * 9)) {
    case 0:
      return atom('p');
    case 1:
      return atom('q');
    case 2:
      return not(randomFormula(random, depth - 1));
    case 3:
      return and(randomFormula(random, depth - 1), randomFormula(random, depth - 1));
    case 4:
      return or(randomFormula(random, depth - 1), randomFormula(random, depth - 1));
    case 5:
      return once(randomFormula(random, depth - 1));
    case 6:
      return historically(randomFormula(random, depth - 1));
    case 7:
      return prev(randomFormula(random, depth - 1));
    default:
      return since(randomFormula(random, depth - 1), randomFormula(random, depth - 1));
  }
}

describe('exact enumeration', () => {
  it('counts the runs of a trace as the interleavings of its agents', () => {
    const trace = builder()
      .step('a', 'a1', { p: true })
      .step('a', 'a2', { p: false })
      .step('b', 'b1', { p: false })
      .step('b', 'b2', { p: true })
      .build();
    // Two independent chains of two: four choose two orderings.
    expect(evaluateByEnumeration(trace, atom('p')).runs).toBe(6);
  });

  it('reduces to a single run when the trace is totally ordered', () => {
    const trace = builder()
      .step('a', 'a1', { p: true })
      .receive('b', 'b1', 'a1', { p: false })
      .receive('a', 'a2', 'b1', { p: true })
      .build();
    expect(evaluateByEnumeration(trace, once(atom('p'))).runs).toBe(1);
  });

  it('finds the disagreement the abstraction reports as unknown', () => {
    const trace = builder()
      .step('planner', 'p1', { approved: true, tool_call: false })
      .step('worker', 'w1', { approved: false, tool_call: true })
      .build();
    const exact = evaluateByEnumeration(trace, once(atom('approved')));
    expect(exact.verdicts.get('w1')).toBe('unknown');
    expect(exact.verdicts.get('p1')).toBe('true');
    expect(exact.formula).toBe('once("approved")');
  });

  it('refuses rather than grinding once the run count passes the budget', () => {
    const build = builder();
    for (const agent of ['a', 'b', 'c']) {
      for (let i = 1; i <= 4; i += 1) build.step(agent, `${agent}${i}`, { p: i === 2 });
    }
    const trace = build.build();

    let error: EnumerationBudgetError | undefined;
    try {
      evaluateByEnumeration(trace, once(atom('p')));
    } catch (thrown) {
      if (thrown instanceof EnumerationBudgetError) error = thrown;
      else throw thrown;
    }
    expect(error?.budget).toBe(20_000);
    expect(error?.message).toMatch(/grows factorially/);

    // The same trace and formula through the polynomial path, no complaint.
    expect(monitor(trace, once(atom('p'))).verdict).toBe('unknown');
  });

  it('honours a smaller budget', () => {
    const trace = builder()
      .step('a', 'a1', { p: true })
      .step('a', 'a2', { p: false })
      .step('b', 'b1', { p: false })
      .step('b', 'b2', { p: true })
      .build();
    expect(() => evaluateByEnumeration(trace, atom('p'), { maxRuns: 3 })).toThrow(
      EnumerationBudgetError,
    );
    expect(evaluateByEnumeration(trace, atom('p'), { maxRuns: 6 }).runs).toBe(6);
  });

  it('refuses a budget that is not a positive integer', () => {
    const trace = builder().step('a', 'a1', { p: true }).build();
    expect(() => evaluateByEnumeration(trace, atom('p'), { maxRuns: 0 })).toThrow(
      /positive integer/,
    );
    expect(() => evaluateByEnumeration(trace, atom('p'), { maxRuns: 2.5 })).toThrow(
      /positive integer/,
    );
  });

  it('accepts a prepared trace', () => {
    const prepared = prepareTrace(builder().step('a', 'a1', { p: true }).build());
    expect(evaluateByEnumeration(prepared, atom('p')).verdicts.get('a1')).toBe('true');
  });
});

describe('the abstraction never contradicts the exact answer', () => {
  it('holds over randomly generated traces and formulas', () => {
    const random = rng(20260815);
    let checks = 0;
    let exactlyDecided = 0;
    let widened = 0;

    for (let round = 0; round < 240; round += 1) {
      const agents = round % 3 === 0 ? ['a', 'b'] : ['a', 'b', 'c'];
      const trace = randomTrace(random, agents, 4 + Math.floor(random() * 3));
      const formula = randomFormula(random, 2 + Math.floor(random() * 2));

      const abstract = monitor(trace, formula);
      const exact = evaluateByEnumeration(trace, formula);

      for (const entry of abstract.perEvent) {
        const truth = exact.verdicts.get(entry.event);
        checks += 1;
        if (entry.verdict === 'unknown') {
          if (truth !== 'unknown') widened += 1;
          continue;
        }
        exactlyDecided += 1;
        expect(
          `${formatFormula(formula)} @ ${entry.event}: ${entry.verdict}`,
        ).toBe(`${formatFormula(formula)} @ ${entry.event}: ${truth as Verdict}`);
      }
    }

    expect(checks).toBeGreaterThan(1000);
    // The test would pass vacuously if the monitor answered unknown to
    // everything, so require that most verdicts are actually decided.
    expect(exactlyDecided / checks).toBeGreaterThan(0.5);
    // And record that widening is real: the abstraction is sound, not exact.
    expect(widened).toBeGreaterThan(0);
  });

  it('is exact on single agent traces, where there is only one run', () => {
    const random = rng(7);
    for (let round = 0; round < 120; round += 1) {
      const trace = randomTrace(random, ['solo'], 5);
      const formula = randomFormula(random, 3);
      const abstract = monitor(trace, formula);
      const exact = evaluateByEnumeration(trace, formula);
      expect(abstract.ambiguous).toEqual([]);
      for (const entry of abstract.perEvent) {
        expect(entry.verdict).toBe(exact.verdicts.get(entry.event));
      }
    }
  });

  it('is exact on totally ordered multi agent traces', () => {
    const build = builder();
    build.step('a', 'a1', { p: true, q: false });
    build.receive('b', 'b1', 'a1', { p: false, q: true });
    build.receive('a', 'a2', 'b1', { p: true, q: false });
    build.receive('b', 'b2', 'a2', { p: true, q: true });
    const trace = build.build();

    const random = rng(99);
    for (let round = 0; round < 60; round += 1) {
      const formula = randomFormula(random, 3);
      const abstract = monitor(trace, formula);
      const exact = evaluateByEnumeration(trace, formula);
      expect(abstract.ambiguous).toEqual([]);
      for (const entry of abstract.perEvent) {
        expect(entry.verdict).toBe(exact.verdicts.get(entry.event));
      }
    }
  });
});

describe('documented imprecision', () => {
  it('answers unknown for a formula that no run can satisfy', () => {
    // and() widens: both sides are separately possible, so the pair is
    // reported as possible even though they need incompatible interleavings.
    const trace = builder()
      .step('planner', 'p1', { approved: true })
      .step('worker', 'w1', { approved: false })
      .build();
    const contradiction = and(once(atom('approved')), not(once(atom('approved'))));
    expect(monitor(trace, contradiction).perEvent[1]?.verdict).toBe('unknown');
    expect(evaluateByEnumeration(trace, contradiction).verdicts.get('w1')).toBe('false');
  });
});
