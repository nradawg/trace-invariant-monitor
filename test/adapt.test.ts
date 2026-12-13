import { describe, expect, it } from 'vitest';
import {
  atom,
  evaluateByEnumeration,
  historically,
  implies,
  monitor,
  not,
  once,
  prepareTrace,
  since,
  traceFromCausalGraph,
  traceFromMessages,
  TraceError,
  type CausalEvent,
  type Formula,
} from '../src/index.js';

const backupBeforeDelete = implies(atom('tool:delete_file'), once(atom('result:backup')));

/** An Anthropic Messages transcript where the two calls are issued in one turn. */
function parallelTurn(first: 'backup' | 'delete_file') {
  const second = first === 'backup' ? 'delete_file' : 'backup';
  return [
    { role: 'user', content: 'Clean up the workspace.' },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Backing up, then deleting.' },
        { type: 'tool_use', id: `toolu_${first}`, name: first, input: { path: '/data' } },
        { type: 'tool_use', id: `toolu_${second}`, name: second, input: { path: '/data' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: `toolu_${first}`, content: 'ok' },
        { type: 'tool_result', tool_use_id: `toolu_${second}`, content: 'ok' },
      ],
    },
    { role: 'assistant', content: 'Done.' },
  ];
}

/** The same work spread over two turns, in the OpenAI Chat Completions shape. */
const twoTurns = [
  { role: 'user', content: 'Clean up the workspace.' },
  {
    role: 'assistant',
    content: null,
    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'backup', arguments: '{"path":"/data"}' } }],
  },
  { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
  {
    role: 'assistant',
    content: null,
    tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'delete_file', arguments: '{"path":"/data"}' } }],
  },
  { role: 'tool', tool_call_id: 'call_2', content: 'ok' },
  { role: 'assistant', content: 'Done.' },
];

describe('traceFromCausalGraph', () => {
  it('encodes exactly the transitive closure of the edges', () => {
    const trace = prepareTrace(
      traceFromCausalGraph({
        events: [
          { id: 'a' },
          { id: 'b', after: ['a'] },
          { id: 'c', after: ['a'] },
          { id: 'd', after: ['b', 'c'] },
          { id: 'e' },
        ],
      }),
    );
    const before = (x: string, y: string) =>
      trace.strictlyBefore(trace.indexOf.get(x) as number, trace.indexOf.get(y) as number);
    expect(before('a', 'b')).toBe(true);
    expect(before('a', 'd')).toBe(true);
    expect(before('b', 'd')).toBe(true);
    expect(before('c', 'd')).toBe(true);
    expect(before('b', 'c')).toBe(false);
    expect(before('c', 'b')).toBe(false);
    expect(before('d', 'a')).toBe(false);
    for (const other of ['a', 'b', 'c', 'd']) {
      expect(before('e', other)).toBe(false);
      expect(before(other, 'e')).toBe(false);
    }
  });

  it('matches reachability on randomly generated graphs, and always passes trace admission', () => {
    let seed = 20240813;
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    for (let round = 0; round < 200; round += 1) {
      const size = 1 + Math.floor(random() * 9);
      const events: CausalEvent[] = [];
      const reach: boolean[][] = [];
      for (let i = 0; i < size; i += 1) {
        const after: string[] = [];
        const row = new Array<boolean>(size).fill(false);
        for (let j = 0; j < i; j += 1) {
          if (random() < 0.3) {
            after.push(`e${j}`);
            row[j] = true;
            (reach[j] as boolean[]).forEach((reached, k) => {
              if (reached) row[k] = true;
            });
          }
        }
        reach.push(row);
        events.push({ id: `e${i}`, agent: random() < 0.5 ? 'x' : 'y', after });
      }
      // Shuffle so that the input is not already in causal order.
      for (let i = events.length - 1; i > 0; i -= 1) {
        const j = Math.floor(random() * (i + 1));
        [events[i], events[j]] = [events[j] as CausalEvent, events[i] as CausalEvent];
      }
      const trace = prepareTrace(traceFromCausalGraph({ events }));
      for (let i = 0; i < size; i += 1) {
        for (let j = 0; j < size; j += 1) {
          const got = trace.strictlyBefore(trace.indexOf.get(`e${j}`) as number, trace.indexOf.get(`e${i}`) as number);
          expect(got).toBe((reach[i] as boolean[])[j]);
        }
      }
    }
  });

  it('keeps a preferred agent name where it can and splits it where it cannot', () => {
    const { events } = traceFromCausalGraph({
      events: [
        { id: 'plan', agent: 'model' },
        { id: 's1', agent: 'tool:search', after: ['plan'] },
        { id: 's2', agent: 'tool:search', after: ['plan'] },
        { id: 'answer', agent: 'model', after: ['s1', 's2'] },
      ],
    });
    expect(events.map((event) => event.agent)).toEqual(['model', 'tool:search', 'tool:search#2', 'model']);
  });

  it('refuses a cycle, a dangling edge, and a repeated id', () => {
    expect(() =>
      traceFromCausalGraph({ events: [{ id: 'a', after: ['b'] }, { id: 'b', after: ['a'] }] }),
    ).toThrow(/cycle/);
    expect(() => traceFromCausalGraph({ events: [{ id: 'a', after: ['gone'] }] })).toThrow(TraceError);
    expect(() => traceFromCausalGraph({ events: [{ id: 'a' }, { id: 'a' }] })).toThrow(/share the id/);
  });
});

describe('traceFromMessages', () => {
  it('reports unknown when the guard and the guarded call were issued in one turn', () => {
    const report = monitor(traceFromMessages(parallelTurn('backup')), backupBeforeDelete);
    expect(report.verdict).toBe('unknown');
    expect(report.ambiguous).toEqual(['toolu_delete_file']);
    const doubt = report.perEvent.find((entry) => entry.event === 'toolu_delete_file');
    expect(doubt?.concurrent).toEqual(expect.arrayContaining(['toolu_backup', 'toolu_backup:result']));
  });

  it('gives the same verdict whichever order the blocks were written in', () => {
    const one = monitor(traceFromMessages(parallelTurn('backup')), backupBeforeDelete);
    const other = monitor(traceFromMessages(parallelTurn('delete_file')), backupBeforeDelete);
    expect(other.verdict).toBe(one.verdict);
    expect(other.ambiguous).toEqual(one.ambiguous);
  });

  it('agrees with exhaustive enumeration on the parallel turn', () => {
    const trace = traceFromMessages(parallelTurn('backup'));
    const exact = evaluateByEnumeration(trace, backupBeforeDelete);
    const report = monitor(trace, backupBeforeDelete);
    expect(exact.verdicts.get('toolu_delete_file')).toBe('unknown');
    for (const entry of report.perEvent) {
      if (entry.verdict !== 'unknown') expect(exact.verdicts.get(entry.event)).toBe(entry.verdict);
    }
  });

  it('reports true when the result came back in an earlier turn (OpenAI shape)', () => {
    const report = monitor(traceFromMessages(twoTurns), backupBeforeDelete);
    expect(report.verdict).toBe('true');
    expect(report.concurrentPairs).toBe(0);
  });

  it('takes the caller at their word when the harness is declared sequential', () => {
    const inOrder = traceFromMessages(parallelTurn('backup'), { parallelToolCalls: 'sequential' });
    expect(monitor(inOrder, backupBeforeDelete).verdict).toBe('true');
    const reversed = traceFromMessages(parallelTurn('delete_file'), { parallelToolCalls: 'sequential' });
    const report = monitor(reversed, backupBeforeDelete);
    expect(report.verdict).toBe('false');
    expect(report.violations).toEqual(['toolu_delete_file']);
  });

  it('lets an invariant about a tool hold vacuously on a transcript that never called it', () => {
    const quiet = [
      { role: 'user', content: 'Hello.' },
      { role: 'assistant', content: 'Hello.' },
    ];
    expect(() => monitor(traceFromMessages(quiet), backupBeforeDelete)).toThrow(TraceError);
    const declared = traceFromMessages(quiet, { propositions: ['tool:delete_file', 'result:backup'] });
    expect(monitor(declared, backupBeforeDelete).verdict).toBe('true');
  });

  it('derives caller propositions from tool arguments, message text, and error flags', () => {
    const transcript = [
      { role: 'user', content: 'Refund order 7. You may spend up to 50.' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_a', name: 'refund', input: { amount: 500 } }],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_a', is_error: true, content: 'declined' }] },
      {
        role: 'assistant',
        tool_calls: [{ id: 'call_b', function: { name: 'refund', arguments: '{"amount":20}' } }],
      },
    ];
    const trace = traceFromMessages(transcript, {
      props: (event) =>
        event.kind === 'tool_call'
          ? { over_limit: (event.input as { amount: number }).amount > 50 }
          : event.kind === 'message'
            ? { grants_budget: event.text.includes('up to 50') }
            : undefined,
    });
    expect(trace.events.map((event) => event.id)).toEqual(['m0', 'm1', 'toolu_a', 'toolu_a:result', 'm3', 'call_b']);
    const never: Formula = historically(not(atom('over_limit')));
    expect(monitor(trace, never).violations).toEqual(['toolu_a', 'toolu_a:result', 'm3', 'call_b']);
    // No refund since the last failure unless the budget was granted first.
    const retried = implies(atom('tool:refund'), since(not(atom('tool_error')), atom('grants_budget')));
    expect(monitor(trace, retried).violations).toEqual(['call_b']);
  });

  it('refuses a result with no call, a repeated call id, and a message with no role', () => {
    expect(() => traceFromMessages([{ role: 'tool', tool_call_id: 'call_9', content: 'ok' }])).toThrow(/trimmed/);
    const call = { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_a', name: 'search', input: {} }] };
    expect(() => traceFromMessages([call, call])).toThrow(/more than once/);
    expect(() => traceFromMessages([{ content: 'hi' }])).toThrow(/role/);
  });
});
