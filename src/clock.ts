/**
 * Vector clocks and the happens-before relation they encode.
 *
 * Everything downstream reads causality out of these comparisons rather than out
 * of a timestamp, because a timestamp imposes a total order that the underlying
 * system never had.
 */

export type VectorClock = Readonly<Record<string, number>>;

/**
 * How two vector clocks relate. `concurrent` is the case that a wall clock
 * silently destroys: neither event could have influenced the other, and any
 * order between them is an artifact of which run happened to be recorded.
 */
export type ClockRelation = 'before' | 'after' | 'concurrent' | 'equal';

export function compareClocks(a: VectorClock, b: VectorClock): ClockRelation {
  let someLess = false;
  let someGreater = false;

  for (const key of Object.keys(a)) {
    const av = a[key] ?? 0;
    const bv = b[key] ?? 0;
    if (av < bv) someLess = true;
    else if (av > bv) someGreater = true;
    if (someLess && someGreater) return 'concurrent';
  }

  // A component present in b and missing from a reads as zero on the a side.
  // Skipping this second pass would call {x:1} and {x:1,y:1} equal, which would
  // then let two genuinely ordered events look like duplicates.
  for (const key of Object.keys(b)) {
    if (Object.prototype.hasOwnProperty.call(a, key)) continue;
    if ((b[key] ?? 0) > 0) someLess = true;
    if (someLess && someGreater) return 'concurrent';
  }

  if (someLess) return 'before';
  if (someGreater) return 'after';
  return 'equal';
}

export function happensBefore(a: VectorClock, b: VectorClock): boolean {
  return compareClocks(a, b) === 'before';
}

/** True when every component of `subject` is matched or exceeded by `observer`. */
export function dominates(observer: VectorClock, subject: VectorClock): boolean {
  const relation = compareClocks(subject, observer);
  return relation === 'before' || relation === 'equal';
}

/**
 * A stable rendering used in error messages and as a duplicate detection key.
 * Zero components are dropped so that an explicitly recorded zero and an omitted
 * component do not look like different clocks when they mean the same thing.
 */
export function formatClock(clock: VectorClock): string {
  const parts: string[] = [];
  for (const key of Object.keys(clock).sort()) {
    const value = clock[key] ?? 0;
    if (value > 0) parts.push(`${key}=${value}`);
  }
  return parts.length === 0 ? '(zero)' : parts.join(', ');
}
