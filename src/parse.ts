/**
 * Formulas as text.
 *
 * A formula built with the constructors cannot be put in a config file or
 * passed on a command line. This reads the same notation `formatFormula`
 * writes, so anything a report prints can be pasted back in, and additionally
 * accepts `implies(a, b)` and atoms without quotes where the name is plain
 * enough not to need them: `implies(tool:delete_file, once(result:backup))`.
 */

import {
  and,
  atom,
  FALSE,
  FormulaError,
  historically,
  implies,
  not,
  once,
  or,
  prev,
  since,
  TRUE,
  type Formula,
} from './formula.js';

const UNARY: Readonly<Record<string, (operand: Formula) => Formula>> = { not, prev, once, historically };
const BINARY: Readonly<Record<string, (left: Formula, right: Formula) => Formula>> = { and, or, implies, since };

export function parseFormula(text: string): Formula {
  if (typeof text !== 'string') {
    throw new FormulaError(
      'parseFormula needs a string. Pass the formula as text, for example \'implies(tool_call, once(approved))\'.',
    );
  }
  let at = 0;

  const fail = (problem: string): never => {
    throw new FormulaError(
      `Cannot read the formula ${JSON.stringify(text)}: ${problem} at position ${at}. The notation is the one reports print: operators are not, prev, once, historically (one argument) and and, or, implies, since (two arguments), written as name(argument, ...), and a proposition is a bare name or a double quoted string.`,
    );
  };
  const skip = () => {
    while (at < text.length && /\s/.test(text[at] as string)) at += 1;
  };
  const expect = (symbol: string) => {
    skip();
    if (text[at] !== symbol) fail(`expected "${symbol}"`);
    at += 1;
  };

  const expression = (): Formula => {
    skip();
    if (text[at] === '"') {
      const quoted = /^"(?:[^"\\]|\\.)*"/.exec(text.slice(at));
      if (quoted === null) return fail('the quoted name is never closed');
      at += quoted[0].length;
      let name: unknown;
      try {
        name = JSON.parse(quoted[0]);
      } catch {
        return fail('the quoted name is not a valid JSON string');
      }
      return atom(name as string);
    }
    const word = /^[^\s(),"]+/.exec(text.slice(at));
    if (word === null) return fail(at >= text.length ? 'the formula ends early' : `unexpected "${text[at]}"`);
    const name = word[0];
    at += name.length;
    skip();
    if (text[at] !== '(') {
      if (name === 'true') return TRUE;
      if (name === 'false') return FALSE;
      return atom(name);
    }
    const unary = Object.hasOwn(UNARY, name) ? UNARY[name] : undefined;
    const binary = Object.hasOwn(BINARY, name) ? BINARY[name] : undefined;
    if (unary === undefined && binary === undefined) at -= name.length;
    if (unary === undefined && binary === undefined) return fail(`"${name}" is not an operator`);
    expect('(');
    const first = expression();
    if (unary !== undefined) {
      expect(')');
      return unary(first);
    }
    expect(',');
    const second = expression();
    expect(')');
    return (binary as (left: Formula, right: Formula) => Formula)(first, second);
  };

  const formula = expression();
  skip();
  if (at < text.length) fail(`unexpected "${text[at]}" after the end of the formula`);
  return formula;
}
