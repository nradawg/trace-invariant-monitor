import { describe, expect, it } from 'vitest';
import {
  and,
  atom,
  check,
  FALSE,
  formatFormula,
  FormulaError,
  historically,
  implies,
  not,
  once,
  or,
  parseFormula,
  prev,
  since,
  TraceError,
  TRUE,
} from '../src/index.js';

describe('parseFormula', () => {
  it('reads back everything formatFormula writes', () => {
    const formulas = [
      TRUE,
      FALSE,
      atom('approved'),
      atom('has space, a comma and a "quote"'),
      since(not(atom('a')), or(prev(atom('b')), and(once(atom('c')), historically(TRUE)))),
      implies(atom('tool:delete_file'), once(atom('result:backup'))),
    ];
    for (const formula of formulas) expect(parseFormula(formatFormula(formula))).toEqual(formula);
  });

  it('accepts bare proposition names and implies', () => {
    expect(parseFormula(' implies( tool:delete_file ,once(result:backup) ) ')).toEqual(
      implies(atom('tool:delete_file'), once(atom('result:backup'))),
    );
    expect(parseFormula('once')).toEqual(atom('once'));
  });

  it('refuses text that is not a formula, and says where', () => {
    expect(() => parseFormula('eventually(done)')).toThrow(/"eventually" is not an operator at position 0/);
    expect(() => parseFormula('once(a')).toThrow(FormulaError);
    expect(() => parseFormula('once(a, b)')).toThrow(/expected "\)"/);
    expect(() => parseFormula('since(a)')).toThrow(/expected ","/);
    expect(() => parseFormula('a b')).toThrow(/after the end/);
    expect(() => parseFormula('')).toThrow(/ends early/);
    expect(() => parseFormula('"open')).toThrow(/never closed/);
  });
});

describe('check', () => {
  const batch = [
    { role: 'user', content: 'Clean up.' },
    {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'toolu_1', name: 'backup', input: {} },
        { type: 'tool_use', id: 'toolu_2', name: 'delete_file', input: {} },
      ],
    },
  ];
  const guard = 'implies(tool:delete_file, once(result:backup))';

  it('maps the three verdicts onto three exit codes', () => {
    expect(check(batch, ['implies(tool_call, once(role:user))'])).toMatchObject({ verdict: 'true', exitCode: 0 });
    expect(check(batch, [guard])).toMatchObject({ verdict: 'false', exitCode: 1 });
    const answered = [
      ...batch,
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' },
          { type: 'tool_result', tool_use_id: 'toolu_2', content: 'ok' },
        ],
      },
    ];
    expect(check({ messages: answered }, [guard])).toMatchObject({ verdict: 'unknown', exitCode: 2 });
    expect(check(answered, [guard], { parallelToolCalls: 'sequential' }).exitCode).toBe(0);
  });

  it('lets false in one invariant dominate unknown in another, and keeps a report for each', () => {
    const result = check(batch, ['historically(not(tool:delete_file))', 'implies(tool:rm, once(tool:backup))']);
    expect(result.reports.map((report) => report.verdict)).toEqual(['false', 'true']);
    expect(result.verdict).toBe('false');
  });

  it('holds vacuously for a tool the transcript never called', () => {
    expect(check([{ role: 'user', content: 'Hello.' }], [guard]).verdict).toBe('true');
  });

  it('takes a causal graph, a trace with clocks, and built formulas', () => {
    const graph = {
      events: [
        { id: 'approve', props: { approved: true } },
        { id: 'act', props: { tool_call: true } },
      ],
    };
    const formula = implies(atom('tool_call'), once(atom('approved')));
    expect(check(graph, [formula]).verdict).toBe('unknown');
    graph.events[1] = { ...graph.events[1], after: ['approve'] } as (typeof graph.events)[number];
    expect(check(graph, [formula]).verdict).toBe('true');
    const clocked = {
      events: [
        { id: 'p1', agent: 'planner', clock: { planner: 1 }, props: { approved: true } },
        { id: 'w1', agent: 'worker', clock: { worker: 1 }, props: { tool_call: true } },
      ],
    };
    expect(check(clocked, ['implies(tool_call, once(approved))']).verdict).toBe('unknown');
  });

  it('refuses input that is none of those', () => {
    expect(() => check({ spans: [] }, ['true'])).toThrow(TraceError);
    expect(() => check('transcript.json', ['true'])).toThrow(TraceError);
  });
});
