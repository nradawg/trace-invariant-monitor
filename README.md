# trace-invariant-monitor

Check past time temporal invariants against a trace of agent events that has no total order.

The events came from several agents running at once. The log has them in some order, but that order is an artifact of buffering and clock skew, not a fact about the run. This reads causality out of vector clocks instead, and returns a third verdict for the events where the trace genuinely does not decide.

```ts
import { monitor, implies, atom, once } from 'trace-invariant-monitor';

const report = monitor(
  {
    events: [
      { id: 'p1', agent: 'planner', clock: { planner: 1 }, props: { approved: true } },
      { id: 'w1', agent: 'worker',  clock: { worker: 1 },  props: { tool_call: true } },
    ],
  },
  implies(atom('tool_call'), once(atom('approved'))),
);

report.verdict;    // 'unknown'
report.ambiguous;  // ['w1']
report.perEvent;   // [ { event: 'p1', agent: 'planner', verdict: 'true',    concurrent: [] },
                   //   { event: 'w1', agent: 'worker',  verdict: 'unknown', concurrent: ['p1'] } ]
```

The approval and the tool call are concurrent: neither clock knows about the other. The approval might have landed before the call, in which case the guard held, or after, in which case the worker acted unapproved. Nothing in the trace says which, and the `concurrent` list on an unknown verdict names the events responsible for the doubt.

## Starting from a transcript instead of clocks

No agent harness writes vector clocks. What it writes is a list of messages, and `traceFromMessages` builds the trace from that. It takes the Anthropic Messages shape (`tool_use` and `tool_result` blocks) and the OpenAI Chat Completions shape (`tool_calls` and `role: 'tool'`), mixed freely.

```ts
import { monitor, traceFromMessages, implies, atom, once } from 'trace-invariant-monitor';

const transcript = [
  { role: 'user', content: 'Clean up the workspace.' },
  { role: 'assistant', content: [
    { type: 'tool_use', id: 'toolu_1', name: 'backup',      input: { path: '/data' } },
    { type: 'tool_use', id: 'toolu_2', name: 'delete_file', input: { path: '/data' } },
  ] },
  { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' },
    { type: 'tool_result', tool_use_id: 'toolu_2', content: 'ok' },
  ] },
];

const report = monitor(
  traceFromMessages(transcript),
  implies(atom('tool:delete_file'), once(atom('result:backup'))),
);

report.verdict;    // 'unknown'
report.ambiguous;  // ['toolu_2']
```

Most of a transcript is a real order, because a model cannot answer a message it has not seen. The part that is not is one assistant turn issuing several tool calls. Those reach the harness as a batch, and the position of a block in the array says nothing about which call finished first. A checker that walks the message list sees the backup above the delete and passes this transcript. Swap the two blocks and it fails the same run. Here both orders give `'unknown'`, and the same two calls made in separate turns give `'true'`.

Each message, tool call and tool result becomes one event. A call is after the message that issued it, a result is after its call, and a message is after everything before it. The propositions set for you are `message` and `role:<role>`, `tool_call` and `tool:<name>`, `tool_result` and `result:<name>`, and `tool_error` on a result flagged as an error.

Three options:

- **`props`** is called with every event and returns extra propositions, which is how an invariant gets to talk about arguments: `(e) => e.kind === 'tool_call' ? { over_limit: e.input.amount > 50 } : undefined`.
- **`propositions`** declares names your formulas use that one transcript may never exhibit. Without it, an invariant about `tool:delete_file` is refused on a run that never called the tool, because that is indistinguishable from a misspelling. With it, the invariant holds vacuously, which is what you want when the same check runs over a whole eval set.
- **`parallelToolCalls: 'sequential'`** asserts that your harness runs each call in a batch to completion before starting the next, in block order. The verdict above then becomes `'true'`, or `'false'` with the blocks swapped. Only say it if it is true of the code that ran the tools.

A tool result whose call is not in the transcript is refused, for the same reason a gap in an agent's sequence is: the transcript was trimmed, and the trimmed part is the past the formula is about.

`traceFromCausalGraph` is the layer underneath, for when causality comes from structure rather than from messages: span parent and link ids, graph supersteps, a fan out and a join. Give it events with `after: [ids]` and it derives clocks whose happens-before relation is exactly the transitive closure of those edges. Two events share an agent only when one is known to precede the other, so the second of two concurrent events asking for the agent `tool:search` comes back as `tool:search#2`.

## From a file, in CI

```bash
npm run build
node bin/cli.mjs examples/parallel-tool-calls.json \
  'implies(tool:delete_file, once(result:backup))' \
  'historically(not(tool_error))'
echo $?   # 2
```

Installed as a dependency, the same script is on the path as `trace-invariant-monitor`. The first argument is a JSON file, or `-` for stdin, holding a transcript, a causal graph, or a trace with clocks. Every argument after it is an invariant. The reports are printed as JSON, and the exit code keeps the third verdict instead of folding it into pass or fail:

| exit | meaning |
| --- | --- |
| 0 | every invariant is `'true'` |
| 1 | at least one is `'false'` |
| 2 | none is `'false'` and at least one is `'unknown'` |
| 3 | the input or an invariant was refused |

Whether 2 fails the build is your decision, and it should be a decision. `--sequential` is the `parallelToolCalls: 'sequential'` assertion from above.

Invariants are written in the notation the reports print, which `parseFormula` reads: `name(argument, ...)` with the operators `not`, `prev`, `once`, `historically`, `and`, `or`, `implies` and `since`. A proposition is a bare name, or a double quoted string when it contains spaces, commas or parentheses. Anything `formatFormula` writes, `parseFormula` reads back.

The same thing as a function is `check(input, invariants)`, which returns `{ verdict, reports, exitCode }`. For a transcript it declares every proposition the invariants name, so an invariant about a tool that was not called holds vacuously.

## Sorting by timestamp is four lines and unsound

The obvious monitor sorts the events by their recorded time and runs the textbook past time recurrence down the list. It is fast, it is simple, and it is wrong in both directions at once.

**It reports SAFE for a system that is not safe.** In the trace above, if the approval happened to be written first, the linear monitor sees `approved` then `tool_call` and reports the guard intact. The interleaving it examined is one of the two the system can produce, and it was not the interesting one. There is a test that runs both recordings of that exact trace through a total order evaluator and gets `true` from one and `false` from the other.

**It is not even stable.** Run the same system again, get a different buffering order, get the opposite answer. A test that fails one time in six is normally a bug in the test. Here it is the monitor reporting on whichever interleaving the recording happened to capture.

Making the monitor exact by trying every interleaving does not work either. A trace of twelve events split across three independent agents has 34,650 runs, and the count is a multinomial coefficient, so it goes up factorially with the width of the concurrency, not with the length of the trace.

## Three verdicts

A **run** is any total order of the trace consistent with happens-before. A **prefix ending at e** is the part of a run up to and including e. A formula gets

- `'true'` at e when it holds at the end of **every** prefix ending at e,
- `'false'` when it holds at the end of **none** of them,
- `'unknown'` when the prefixes disagree.

`'unknown'` is not a failure to compute. It is the correct answer, and it is information: it says the invariant depends on a scheduling decision the system does not control, which is usually the actual bug.

## must and may, and which set each one quantifies over

Every subformula is evaluated at every event into two bits rather than one:

```
must[e]   underapproximates "holds at the end of every prefix ending at e"
may[e]    overapproximates  "holds at the end of some prefix ending at e"
```

Verdict is read off the pair: `must` is true, not `may` is false, and the gap between them is unknown. Keeping both is what makes negation work. `not` swaps them, so an unknown subformula comes out unknown rather than being read as false.

The whole algorithm rests on two sets computed once from the clocks:

```
pastInclusive(e) = { f : f happens-before e } union { e }     the smallest prefix ending at e
notAfter(e)      = { f : not (e happens-before f) }           the largest prefix ending at e
```

Every prefix ending at e sits between those two. Which one an operator quantifies over is decided by whether the operator is monotone in the prefix:

| operator | must | may |
| --- | --- | --- |
| `once` | a witness in `pastInclusive` | a witness in `notAfter` |
| `historically` | all of `notAfter` | all of `pastInclusive` |

`once` cannot be undone by adding events, so it is guaranteed exactly when the smallest prefix already contains a witness. `historically` cannot be repaired by adding events, so it is guaranteed only when the largest one contains no counterexample. Getting that pair backwards is the classic bug in this kind of monitor: it lets a violation sitting on a concurrent branch go unreported, and it looks right on every sequential test.

## Since is where the abstraction earns its keep

`since(held, trigger)` is true when some earlier position satisfied `trigger` and everything strictly after it satisfied `held`. Here are three traces with the same three events and the same formula, differing only in what caused what:

| arrangement | verdict at the last event |
| --- | --- |
| unsafe step happens-before the reset | `'true'` |
| unsafe step concurrent with the reset | `'unknown'` |
| reset happens-before the unsafe step | `'false'` |

The two rules that produce this:

**Guaranteed.** Find a trigger inside `pastInclusive(e)`, so that every run passes through it. Then demand `held` from every event that could possibly land after it, which is every event in `notAfter(e)` that is not forced to come before the trigger. The test is `not (g happens-before trigger)`, not `trigger happens-before g`. Using the narrower test would skip the events concurrent with the trigger, and those are exactly the ones a hostile scheduler puts after it.

**Possible.** Find a trigger anywhere in `notAfter(e)`, and demand `held` only from the events no run can avoid placing after it: the ones causally after the trigger and inside `pastInclusive(e)`. Demanding more here would shrink `may`, which is the unsound direction, and would turn an unknown into a confident false.

## Nested Since is where unknown gets lost

The tempting way to build this on top of an existing two valued monitor is to settle the inner formula first, write its answer down as a proposition, and treat anything not definitely true as false. That is sound for one level and wrong as soon as a Since is nested inside another one.

There is a test for it. A four event trace, one branch concurrent, `since(since(a, b), c)`:

- the inner `since(a, b)` is `'unknown'` at the last event,
- collapsing that unknown to false makes the outer `since` report `'false'`, a violation that no run produces,
- carrying `must` and `may` separately makes the outer `since` report `'unknown'`,
- exhaustive enumeration of the runs confirms `'unknown'` is correct.

Because the outer `must` reads the inner `must` and the outer `may` reads the inner `may`, an inner `(must=false, may=true)` stays `(false, true)` at the outer level instead of being flattened on the way up.

## prev is not the event above it in the log

`prev` looks like the operator that a partial order should break hardest, and it is the one where the obvious fix is also wrong. Any event not in e's future can be scheduled directly before e, so the immediate predecessor is a choice the run makes rather than a single event. But the candidate set is not simply everything that is not after e: an event lying strictly below one of e's own causes can never be adjacent to e, because that cause is always scheduled between them.

The candidates are the maximal elements of e's strict causal past plus everything concurrent with e. On a totally ordered trace that set has exactly one member, which is why this module returns the textbook answer on sequential traces instead of drowning them in unknowns. There is a test that checks exactly that, over randomly generated single agent traces and randomly generated formulas.

## What the trace has to prove before anything is evaluated

`prepareTrace` refuses a trace it cannot trust rather than producing a verdict about a run that did not happen. Among the checks:

- **Gaps in an agent's local sequence.** If agent `a` has events at local positions 1, 2 and 4, position 3 is missing, and the missing event is the likeliest one to have broken the invariant. `historically` over a truncated trace is a claim about events the monitor never saw.
- **Clocks that cannot come from one run.** Anything an event claims to know about must be reflected in its own clock component by component, because a receive merges the sender's clock in. This catches logs stitched together from two runs, which otherwise produce a happens-before relation that is not a partial order of anything real.
- **Identical clocks on two events.** Identical clocks place two events at the same point in the order, so the monitor cannot tell one event logged twice from two events whose order was lost.
- **A proposition the formula names and no event assigns.** "False everywhere" and "misspelled" are indistinguishable from inside the monitor, and they give opposite answers under a negation. Declare the intended vocabulary with the `propositions` field to assert that the name is deliberate.
- **Non boolean proposition values.** This module already has a third verdict for genuinely unresolved cases, so it will not additionally guess at the truthiness of a string.

Every message says what is wrong, why it matters, and what to do about it.

## The exact oracle

`evaluateByEnumeration` walks every run and evaluates the formula along each one with the ordinary total order recurrence. It is the definition that `monitor` approximates, it is what the abstraction is tested against on several hundred randomly generated trace and formula pairs, and it refuses with a budget error rather than grinding when the run count gets away from it. The default budget is 20,000 runs, which a twelve event trace across three agents already exceeds.

## Known limitations

**The verdict is sound, not exact.** `must` and `may` are computed compositionally, so `and` widens: if two subformulas are each possible but need incompatible interleavings, the conjunction is still reported as possible. `and(once(p), not(once(p)))` comes back `'unknown'` at a concurrent event even though no run satisfies it. There is a test asserting this, because it is a property of the approach rather than a bug to be fixed later. Every `'true'` and every `'false'` is correct; some `'unknown'` results would be definite under enumeration.

**A missing proposition on an event means false, not unrecorded.** If your instrumentation only writes a proposition when it is true, that is the same thing, but if it sometimes fails to write at all, this module cannot tell the difference and will treat the gap as false.

**Agent local sequences must be complete and start at 1.** There is no sampling mode. A trace with 40 percent of the events dropped is not something this can give an honest answer about, so it refuses instead.

**The relation is a dense matrix and two operators are cubic.** Happens-before is materialised as an n by n byte matrix, and `since` and the predecessor candidate computation are O(n^3) in the worst case. This is built for traces of hundreds of events, not millions. It is still polynomial where enumeration is factorial.

**The transcript adapter knows one kind of concurrency.** It treats the tool calls of one assistant turn as unordered and everything else as ordered by the message list. Subagents with their own transcripts, and tool calls still streaming when the next message was written, are not something a single message list records. Build those with `traceFromCausalGraph`.

**Past time only.** There is no `eventually` and no `until`. A future operator cannot be given a verdict from a finite prefix, and offering one would invite reading "not yet violated" as "will never be violated".

**Verdicts are per event, and the report aggregate is a Kleene conjunction over all of them.** For an invariant of the form `historically(...)` the last event usually subsumes the rest, but the aggregate does not assume that.

## Test

```bash
npm install
npm test   # 106 tests: clock algebra, trace refusals, three valued semantics, nested Since, agreement with exhaustive enumeration, transcript and causal graph adapters, formula parsing
```

## License

MIT
