/**
 * Which change breaks a batch (S16). Nothing runs here: from what was tried so far, `decide` says what comes next. The
 * same tries give the same answer, so a closed app goes on where it was, and a change can leave in between.
 *
 * It looks for the shortest start of the batch that fails, which takes `ceil(log2 N)` tries and names the last change
 * needed for it. That one alone, or with the others found the same way, is the smallest set that fails.
 *
 * Nobody is blamed on one look: the set failed twice, and without any one of them it passed twice. For a single change
 * that means the target itself passed twice. Anything seen to both pass and fail ends the search without a name.
 */

export interface Member { id: string; /** The changes it is built on. They stay together. */ needs?: readonly string[] | undefined }

/** Some of the batch on the target, and each run of it. No members: the target itself. */
export interface Tried {
  members: readonly string[];
  /** Per run, the checks that failed. None: it passed. */
  runs: ReadonlyArray<readonly string[]>;
  /** These can't be put together without the others, so nobody can say how they would do. */
  impossible?: boolean;
}

export interface Broken {
  /** In the batch's order. */
  members: string[];
  /** The one that breaks it, if it is one. Without it, they only fail together. */
  culprit?: string;
  checks: string[];
}
export type Decision =
  | { do: 'run'; members: string[] }
  | { do: 'land' }
  | { do: 'found'; broken: Broken }
  /** These checks both passed and failed on one commit, so they say nothing about a change. */
  | { do: 'unstable'; checks: string[] }
  /** It fails without any of the changes. */
  | { do: 'target'; checks: string[] }
  /** Too many runs. `members` is the smallest set known to fail. */
  | { do: 'undecided'; members: string[] };

/** A look at a set that was tried at least so many times. */
interface Ask { members: string[]; times: 1 | 2 }

const sameSet = (one: readonly string[], other: readonly string[]): boolean => one.length === other.length && one.every((id) => other.includes(id));
export const triedOf = <T extends Pick<Tried, 'members'>>(tried: readonly T[], members: readonly string[]): T | undefined => tried.find((entry) => sameSet(entry.members, members));
const fails = ({ runs }: Tried): boolean => Boolean(runs[0]?.length);

/** With everything these are built on, as far as it is in the batch. */
export function withNeeds(order: readonly Member[], ids: readonly string[]): string[] {
  const all = new Set(ids);
  // A set also visits what is added while it is walked.
  for (const id of all) for (const need of order.find((member) => member.id === id)?.needs ?? []) if (order.some((member) => member.id === need)) all.add(need);
  return order.filter(({ id }) => all.has(id)).map(({ id }) => id);
}

/** With everything that is built on these. */
export function withDependents(order: readonly Member[], ids: readonly string[]): string[] {
  return order.filter(({ id }) => ids.includes(id) || withNeeds(order, [id]).some((need) => ids.includes(need))).map(({ id }) => id);
}

/** From a batch that fails on a target that passes to the smallest set that fails. */
function* search(order: readonly Member[]): Generator<Ask, Broken, Tried> {
  let inside: string[] = [];
  let before = order.map(({ id }) => id);
  // `inside` with all of `before` fails. Each round finds one more that has to be in it.
  while (before.length) {
    if (inside.length && fails(yield { members: inside, times: 1 })) break;
    let passes = 0;
    let breaks = before.length;
    while (breaks - passes > 1) {
      const half = (passes + breaks) >> 1;
      if (fails(yield { members: withNeeds(order, [...inside, ...before.slice(0, half)]), times: 1 })) breaks = half;
      else passes = half;
    }
    inside = withNeeds(order, [...inside, ...before.slice(passes, breaks)]);
    before = before.slice(0, passes).filter((id) => !inside.includes(id));
  }
  for (;;) {
    const set = inside;
    const { runs } = yield { members: set, times: 2 };
    // One that others in it are built on can't be taken out alone.
    const last = set.filter((id) => sameSet(withDependents(order, [id]).filter((other) => set.includes(other)), [id]));
    let smaller: string[] | undefined;
    let known = true;
    for (const id of last) {
      const rest = set.filter((other) => other !== id);
      const without = yield { members: rest, times: 2 };
      if (fails(without)) { smaller = rest; break; }
      known &&= !without.impossible;
    }
    if (smaller) { inside = smaller; continue; }
    const [only, ...others] = last;
    return { members: set, checks: [...runs[0] ?? []], ...(only && !others.length && known ? { culprit: only } : {}) };
  }
}

export function decide(order: readonly Member[], tried: readonly Tried[], limit: number): Decision {
  const unstable = tried.flatMap(({ runs }) => runs.flat().filter((check) => runs.some((run) => !run.includes(check))));
  if (unstable.length) return { do: 'unstable', checks: [...new Set(unstable)] };
  const all = order.map(({ id }) => id);
  const missing = ({ members, times }: Ask): Decision | undefined => {
    const known = triedOf(tried, members);
    if (known && (known.impossible || known.runs.length >= times)) return undefined;
    if (tried.reduce((sum, { runs }) => sum + runs.length, 0) < limit) return { do: 'run', members };
    const failed = tried.filter((entry) => fails(entry) && entry.members.every((id) => all.includes(id)));
    return { do: 'undecided', members: [...failed.reduce<readonly string[]>((best, { members: these }) => these.length < best.length ? these : best, all)] };
  };

  const first = missing({ members: all, times: 1 });
  if (first) return first;
  const whole = triedOf(tried, all);
  if (whole && !whole.impossible && !fails(whole)) return { do: 'land' };
  // Once more, and the target without any of them, before anything is split.
  const again = missing({ members: all, times: 2 }) ?? missing({ members: [], times: 1 });
  if (again) return again;
  const target = triedOf(tried, []);
  if (target && fails(target)) return missing({ members: [], times: 2 }) ?? { do: 'target', checks: [...target.runs[0] ?? []] };

  const steps = search(order);
  let step = steps.next();
  while (!step.done) {
    const next = missing(step.value);
    const known = triedOf(tried, step.value.members);
    if (next || !known) return next ?? { do: 'run', members: step.value.members };
    step = steps.next(known);
  }
  return { do: 'found', broken: step.value };
}
