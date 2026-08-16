/**
 * The past time fragment of linear temporal logic.
 *
 * Only past operators are provided. A past time formula evaluated at an event
 * is a statement about what has already been recorded, so it can be given a
 * verdict while the system is still running. A future operator cannot, and
 * offering one would invite callers to read a "not yet violated" answer as
 * "will never be violated".
 */

export class FormulaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FormulaError';
  }
}

export type Formula =
  | { readonly kind: 'constant'; readonly value: boolean }
  | { readonly kind: 'atom'; readonly name: string }
  | { readonly kind: 'not'; readonly operand: Formula }
  | { readonly kind: 'and'; readonly left: Formula; readonly right: Formula }
  | { readonly kind: 'or'; readonly left: Formula; readonly right: Formula }
  | { readonly kind: 'prev'; readonly operand: Formula }
  | { readonly kind: 'once'; readonly operand: Formula }
  | { readonly kind: 'historically'; readonly operand: Formula }
  | { readonly kind: 'since'; readonly held: Formula; readonly trigger: Formula };

export const TRUE: Formula = { kind: 'constant', value: true };
export const FALSE: Formula = { kind: 'constant', value: false };

/** Atomic proposition, true at exactly the events whose `props` set it to true. */
export function atom(name: string): Formula {
  if (typeof name !== 'string' || name.length === 0) {
    throw new FormulaError(
      'An atomic proposition needs a non empty string name. The name is the key the monitor looks up in each event\'s props, so an empty or non string name could never match anything and would make the whole formula silently false. Pass the proposition name you recorded on the events.',
    );
  }
  return { kind: 'atom', name };
}

export function not(operand: Formula): Formula {
  return { kind: 'not', operand: checkOperand(operand, 'not') };
}

export function and(left: Formula, right: Formula): Formula {
  return { kind: 'and', left: checkOperand(left, 'and'), right: checkOperand(right, 'and') };
}

export function or(left: Formula, right: Formula): Formula {
  return { kind: 'or', left: checkOperand(left, 'or'), right: checkOperand(right, 'or') };
}

export function implies(antecedent: Formula, consequent: Formula): Formula {
  return or(not(antecedent), consequent);
}

/** Held at the immediately preceding position. Written Y in the literature. */
export function prev(operand: Formula): Formula {
  return { kind: 'prev', operand: checkOperand(operand, 'prev') };
}

/** Held at some position at or before now. Written P in the literature. */
export function once(operand: Formula): Formula {
  return { kind: 'once', operand: checkOperand(operand, 'once') };
}

/** Held at every position at or before now. Written H in the literature. */
export function historically(operand: Formula): Formula {
  return { kind: 'historically', operand: checkOperand(operand, 'historically') };
}

/**
 * `since(held, trigger)` is true at position n when some position i at or before
 * n satisfies `trigger` and every position strictly between i and n, n included,
 * satisfies `held`. The trigger position itself is not required to satisfy
 * `held`, which is the standard strict reading and the one that makes
 * `since(safe, reset)` mean what a reader expects.
 */
export function since(held: Formula, trigger: Formula): Formula {
  return {
    kind: 'since',
    held: checkOperand(held, 'since'),
    trigger: checkOperand(trigger, 'since'),
  };
}

function checkOperand(operand: Formula, operator: string): Formula {
  if (operand === null || typeof operand !== 'object' || typeof operand.kind !== 'string') {
    throw new FormulaError(
      `The "${operator}" operator was given something that is not a formula. Formulas are built only by the exported constructors (atom, not, and, or, prev, once, historically, since) so that every node is checked as it is created. Wrap the value in a constructor, or check that a formula loaded from configuration was parsed before it was used.`,
    );
  }
  return operand;
}

/**
 * Canonical text form. Doubles as the memo key for shared subformulas, so it
 * has to be injective over distinct formulas: every operator is fully
 * parenthesised rather than relying on precedence.
 */
export function formatFormula(formula: Formula): string {
  switch (formula.kind) {
    case 'constant':
      return formula.value ? 'true' : 'false';
    case 'atom':
      return JSON.stringify(formula.name);
    case 'not':
      return `not(${formatFormula(formula.operand)})`;
    case 'and':
      return `and(${formatFormula(formula.left)}, ${formatFormula(formula.right)})`;
    case 'or':
      return `or(${formatFormula(formula.left)}, ${formatFormula(formula.right)})`;
    case 'prev':
      return `prev(${formatFormula(formula.operand)})`;
    case 'once':
      return `once(${formatFormula(formula.operand)})`;
    case 'historically':
      return `historically(${formatFormula(formula.operand)})`;
    case 'since':
      return `since(${formatFormula(formula.held)}, ${formatFormula(formula.trigger)})`;
  }
}

export function childrenOf(formula: Formula): readonly Formula[] {
  switch (formula.kind) {
    case 'constant':
    case 'atom':
      return [];
    case 'not':
    case 'prev':
    case 'once':
    case 'historically':
      return [formula.operand];
    case 'and':
    case 'or':
      return [formula.left, formula.right];
    case 'since':
      return [formula.held, formula.trigger];
  }
}

export function collectAtoms(formula: Formula): Set<string> {
  const names = new Set<string>();
  const walk = (node: Formula): void => {
    if (node.kind === 'atom') names.add(node.name);
    for (const child of childrenOf(node)) walk(child);
  };
  walk(formula);
  return names;
}

/**
 * Every distinct subformula, children strictly before parents, deduplicated by
 * canonical text. The order lets both evaluators fill a table in one pass, and
 * the deduplication means a formula that mentions the same subterm twice is
 * evaluated once rather than exponentially often on deeply shared structure.
 */
export function subformulas(formula: Formula): readonly Formula[] {
  const seen = new Set<string>();
  const ordered: Formula[] = [];
  const walk = (node: Formula): void => {
    const key = formatFormula(node);
    if (seen.has(key)) return;
    for (const child of childrenOf(node)) walk(child);
    seen.add(key);
    ordered.push(node);
  };
  walk(formula);
  return ordered;
}
