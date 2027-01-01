/**
 * Plays one order of events against the real review code and checks the rules after every step. fast-check's scheduler
 * picks what comes next; a saved order picks the same again by name. Time passes only when it is its turn.
 */
import { countAgain, headOf, ROOT, use } from './outside';
import { App, builderId, jobId, stage, type Asked } from './app';
import { Broken, Rules } from './rules';
import type fc from 'fast-check';
import { vi } from 'vitest';
import type { ReviewService } from '../../../src/main/review/service';

/**
 * What can happen from outside. `hand over`: the builder calls its commit ready. `crash`: the app is gone from one moment
 * to the next. `close`: the user closes it. Both start it again. `report again`: the harness says twice that a reviewer is done.
 */
export const EVENTS = ['hand over', 'review', 'commit', 'stop review', 'stop all', 'allow', 'pause', 'go on', 'crash', 'close', 'report again'] as const;
export interface Happening { what: (typeof EVENTS)[number]; job: number; /** So many steps after the one before it. */ after: number }
export interface Scene { jobs: number; plan: readonly Happening[] }
/** `change`: what is broken on purpose, to see that it is noticed. */
export type Change = (reviews: ReviewService) => void;
export interface Played {
  /** Each step by name. */
  order: string[];
  asked: Asked[];
  /** How many reviews gave an answer. */
  answered: number;
  /** The rule that did not hold. */
  broken?: string;
  /** It was still going when its steps ran out. */
  cut: boolean;
}
/** As much of fast-check's scheduler as is needed here. */
export type Picker = Pick<fc.Scheduler, 'count' | 'waitOne'> & { schedule(task: Promise<void>, label: string): Promise<void> };

const MOST_STEPS = 1_500;
/** So many steps in which only time passed: nothing more comes. */
const AT_REST = 12;

/** Picks what was picked then. If the code does something else by now, it takes what waits longest, and `strayed` counts that. */
export function inOrder(order: readonly string[]): Picker & { strayed(): number } {
  const waiting: { label: string; go(): void }[] = [];
  let at = 0;
  let strayed = 0;
  return {
    strayed: () => strayed + Math.max(0, order.length - at),
    count: () => waiting.length,
    schedule: (_task, label) => new Promise<void>((resolve) => { waiting.push({ label, go: resolve }); }),
    waitOne: async () => {
      const wanted = order[at++];
      const found = waiting.findIndex(({ label }) => label === wanted);
      if (found < 0) strayed++;
      waiting.splice(Math.max(found, 0), 1)[0]?.go();
    }
  };
}

/** Lets everything run that waits for nothing but other code. */
const settled = () => new Promise<void>((resolve) => { setImmediate(resolve); });

export async function play(picker: Picker, { jobs, plan }: Scene, change?: Change): Promise<Played> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: Date.UTC(2027, 0, 1) });
  countAgain();
  const world = stage(jobs);
  use(world);
  const order: string[] = [];
  const counted = new Map<string, number>();
  /** Numbered, so that each step has a name of its own. */
  const turn = (label: string): Promise<void> => {
    const count = (counted.get(label) ?? 0) + 1;
    counted.set(label, count);
    const name = `${label} (${count})`;
    return picker.schedule(Promise.resolve(), name).then(() => { order.push(name); });
  };
  let app = new App(world, change);
  const rules = new Rules(world, () => app);
  world.onAsked = (one) => rules.asked(one);
  let cut = false;
  const result = (broken?: string): Played => ({ order, asked: world.asked, answered: rules.answered, cut, ...(broken ? { broken } : {}) });
  const again = (how: 'crash' | 'close') => {
    vi.clearAllTimers();
    rules.gone(how);
    app = new App(world, change);
    app.start().catch((error: unknown) => { rules.fail(`The app did not start: ${String(error)}`); });
  };
  /** The user looks at what a review would do, and clicks a moment later if it can begin. */
  const review = async (shown: App, job: number) => {
    const { head = '', agreement, held } = await shown.reviews.quote(jobId(job));
    if (held) return;
    await turn(`happens: click on Review${jobs > 1 ? ` ${job}` : ''}`);
    if (shown === app && app.ready) rules.did('review', job, app.reviews.request(jobId(job), { head, agreement, repair: true }));
  };
  const happen = ({ what, job }: Happening) => {
    if (what === 'crash') { app.end(); again(what); }
    else if (what === 'close') void app.close().then(() => { again(what); });
    else if (what === 'commit') { world.branches[job]!.commits++; app.committed(job); }
    else if (what === 'report again') app.again();
    else if (what === 'review') void review(app, job).catch((error: unknown) => { rules.fail(`The dialog did not open: ${String(error)}`); });
    else rules.did(what, job, ask(app, what, job));
  };
  try {
    await app.start();
    // The user has switched automatic reviews and repairs on.
    const { agreement } = await app.reviews.autoQuote('project', ROOT);
    await app.reviews.setAuto({ scope: 'project', key: ROOT, mode: 'repair', agreement });
    world.turn = turn;

    let [next, waited, quiet, ticking, offered] = [0, 0, 0, false, false];
    for (let step = 0; ; step++) {
      await settled();
      rules.check();
      if (step >= MOST_STEPS) { cut = true; break; }
      const event = plan[next];
      const rest = picker.count() === (ticking ? 1 : 0);
      quiet = rest ? quiet + 1 : 0;
      if (!event && quiet > AT_REST) break;
      // The window is not there while the app starts or closes. Only the power can go then. Once all is quiet there is nothing to wait for.
      if (event && !offered && (waited >= event.after || quiet > AT_REST) && (app.ready || event.what === 'crash')) {
        offered = true;
        void turn(`happens: ${event.what}${jobs > 1 ? ` ${event.job}` : ''}`).then(() => { [next, waited, offered] = [next + 1, 0, false]; happen(event); });
      }
      if (!ticking && vi.getTimerCount()) {
        ticking = true;
        void turn('time passes').then(() => { ticking = false; vi.advanceTimersToNextTimer(); });
      }
      waited++;
      if (picker.count()) await picker.waitOne();
    }
    if (!cut) rules.atRest();
    return result();
  } catch (error) {
    if (error instanceof Broken) return result(error.message);
    throw error;
  } finally {
    world.app.dead = true;
    use(undefined);
    vi.clearAllTimers();
    vi.useRealTimers();
  }
}

/** What the click, or the builder's tool, does. */
function ask(app: App, what: Exclude<Happening['what'], 'crash' | 'close' | 'commit' | 'report again' | 'review'>, job: number): Promise<unknown> {
  const { reviews } = app;
  const id = jobId(job);
  switch (what) {
    case 'hand over': return reviews.handOver(builderId(job), headOf(job));
    case 'stop review': return reviews.stopByUser(id);
    case 'pause': return reviews.pause(id);
    case 'go on': return reviews.goOnByUser(id);
    case 'stop all': return app.stopAll();
    case 'allow': return app.allow();
  }
}
