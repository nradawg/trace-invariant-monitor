#!/usr/bin/env node
// Usage: trace-invariant-monitor [--sequential] <trace.json | -> <invariant> [<invariant> ...]
// Prints the reports as JSON. Exits 0 when every invariant is true, 1 when
// any is false, 2 when none is false and any is unknown, 3 when the input or
// an invariant is refused.
import { readFileSync } from 'node:fs';
import { check } from '../dist/index.js';

const args = process.argv.slice(2);
const sequential = args.includes('--sequential');
const [file, ...invariants] = args.filter((arg) => arg !== '--sequential');

if (file === undefined || invariants.length === 0 || args.includes('--help')) {
  console.error(
    'usage: trace-invariant-monitor [--sequential] <trace.json | -> <invariant> [<invariant> ...]\n' +
      "  e.g. trace-invariant-monitor transcript.json 'implies(tool:delete_file, once(result:backup))'\n" +
      '  exit: 0 all true, 1 any false, 2 any unknown, 3 refused',
  );
  process.exit(3);
}

try {
  const input = JSON.parse(readFileSync(file === '-' ? 0 : file, 'utf8'));
  const result = check(input, invariants, sequential ? { parallelToolCalls: 'sequential' } : {});
  console.log(JSON.stringify({ verdict: result.verdict, reports: result.reports }, null, 2));
  process.exitCode = result.exitCode;
} catch (error) {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  process.exitCode = 3;
}
