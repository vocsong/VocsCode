/**
 * Pull requests in order (S14): what is saved of the queue, and what the window shows of it. The queue only says whose
 * turn it is. Whether a job may be merged is decided where it always was, in `src/main/bots/job-pr.ts`.
 */

/** Where a pull request goes. One merge at a time for each. */
export interface MergeTarget {
  /** `owner/name` in small letters: two folders of one repository share its queue. */
  repository: string;
  /** The branch. */
  target: string;
}

/** One exact commit that was asked to be merged. Its place is `at`, and it keeps that over restarts. A new commit or target is a new item. */
export interface MergeItem extends MergeTarget {
  v: 1;
  id: string;
  jobId: string;
  url: string;
  head: string;
  at: number;
  /** Since when it is being brought up to date with its target. For a while that keeps its turn. */
  prepares?: number;
  /** It waits for the user, who was asked. That never holds up another one. */
  held?: boolean;
  /** Why it has not gone yet. */
  why?: string;
}

/** One merge, saved before GitHub gets it. */
export interface MergeOperation extends MergeTarget {
  v: 1;
  id: string;
  action: 'merge';
  jobId: string;
  url: string;
  /** The commit that was cleared. GitHub refuses any other. */
  head: string;
  /**
   * `intent`: it may have gone out. `unclear`: it went out, and the answer was lost or was no yes. Nothing else goes to
   * that target before GitHub has said what became of these two. `landed` and `failed` are final.
   */
  state: 'intent' | 'unclear' | 'landed' | 'failed';
  /** What GitHub said, or why it didn't go. */
  detail?: string;
  /** It surely went out. */
  sent?: boolean;
  /** The commit GitHub made of it. Absent if GitHub didn't say. */
  landed?: string;
  at: number;
  settledAt?: number;
}

export interface MergeQueueView {
  on: boolean;
  /** Why nothing is merged by itself although it is on. */
  problem?: string;
  /** `place`: its turn among those that wait for the same target. None while it waits for the user. */
  waiting: { jobId: string; target: string; place?: number; why?: string }[];
}
