// HTTP wire types: what the server's /api returns and the web renders.

import type { Problem } from './problems.js';
import type { CiStatus } from './review.js';
import type { Tour } from './tour.js';

/** One pull request as listed in the inbox and shown above a tour. */
export type PrSummary = {
  /** `owner/name`. */
  repo: string;
  number: number;
  title: string;
  author: string;
  url: string;
  additions: number;
  deletions: number;
  isDraft: boolean;
  /** ISO 8601 timestamp. */
  updatedAt: string;
  baseSha: string;
  headSha: string;
  /** The user wrote this PR (GitHub does not let authors approve or request changes). */
  viewerIsAuthor: boolean;
};

/** A PR as the inbox lists it: its summary and the CI status of its head. */
export type InboxSummary = PrSummary & { ci: CiStatus };

/** The user's open PRs: those waiting for their review and their own. */
export type Inbox = { reviewRequested: InboxSummary[]; mine: InboxSummary[] };

/** Whether a PR has a stored tour, and its size if so. */
export type TourStatus = {
  exists: boolean;
  source?: 'author' | 'inferred';
  headSha?: string;
  /** Number of homes progress counts: every flow step, plus foundations and other items with changed lines. */
  homes?: number;
  flows?: number;
};

/** A tour build running in the server. `log` holds its last 50 lines. */
export type Job = {
  state: 'running' | 'done' | 'failed';
  /** Short, readable reason when `state` is `failed`. */
  error?: string;
  log: string[];
  /** What the build is doing right now, such as how many files Claude has read. */
  progress?: string;
  /** When the job started and, once it is done or failed, when it ended (ISO times). */
  startedAt?: string;
  endedAt?: string;
};

/**
 * An inbox PR with its CI status, its tour status, how many of its homes the user has
 * seen, and how many review drafts the user has on it.
 */
export type InboxPr = InboxSummary & { tour: TourStatus; seenCount: number; drafts: number };

export type InboxResponse = { reviewRequested: InboxPr[]; mine: InboxPr[] };

export type PrResponse = {
  pr: PrSummary;
  tour: Tour | null;
  /** `homeId → contentHash` of every seen home. */
  seen: Record<string, string>;
  /** The PR has commits the stored tour was not built from. */
  outdated: boolean;
  /** The PR's latest build job, if one ran since the server started. */
  job: Job | null;
};

/** Settings kept per repo in the local database. */
export type RepoSettings = {
  /** After a tour build, also ask Claude to look for possible problems. Off by default. */
  claudeCheck: boolean;
};

/**
 * A point the user reviewed a PR at. `review` is saved when they submit a review in pr-tour;
 * `tour` is the head of the tour that a tour on a newer head replaced.
 */
export type ReviewPoint = {
  kind: 'review' | 'tour';
  headSha: string;
  baseSha: string;
  /** ISO time. */
  at: string;
};

/** The lines of one home that are new since the review point. */
export type HomeSince = {
  /** By head path (`FileDiff.path`): the head lines of new added lines and the base lines of new deleted lines. */
  files: Record<string, { added: number[]; deleted: number[] }>;
  /** Lines changed at the review point that this PR no longer changes, placed on this home. */
  undone: number;
};

export type SinceReview =
  | { state: 'none' } // no point, point equals the tour head, or the tour is outdated
  | {
      state: 'ready';
      from: ReviewPoint;
      /** Only homes with at least one new line or undone line, by id. */
      homes: Record<string, HomeSince>;
      /** Undone lines that belong to no home. */
      undoneElsewhere: number;
    }
  | { state: 'failed'; from: ReviewPoint; reason: string };

/** What the user said about a possible problem: it is real, or it is not. */
export type ProblemMark = 'real' | 'not';

/**
 * Claude's check of a tour. `state` is `running` while a check job runs. Otherwise it comes
 * from the result stored on the tour: `failed` when the stored check has an error, `done` when
 * it has none, and `not-run` when nothing is stored.
 */
export type ClaudeCheckStatus = {
  /** The repo's switch: a finished build also starts the check. */
  enabled: boolean;
  state: 'not-run' | 'running' | 'done' | 'failed';
  /** When the running check started (ISO time). */
  startedAt?: string;
  /** From the stored result: when it ran (ISO time) and how long it took. */
  ranAt?: string;
  ms?: number;
  /** How many problems Claude found and how many were dropped as not in this PR. */
  found?: number;
  dropped?: number;
  /** Why the stored check failed. */
  error?: string;
};

/**
 * Possible problems for the tour's head commit, from CI and from Claude's stored check, and
 * the user's marks on them.
 */
export type ProblemsResponse = {
  /** CI's problems, then Claude's. */
  problems: Problem[];
  /** `key → mark` of every marked problem. */
  marks: Record<string, ProblemMark>;
  /** CI is still running on the tour's head commit. */
  pending: boolean;
  /** The PR has commits the tour was not built from; their CI results are not shown. */
  outdated: boolean;
  /** Why CI could not be read, or null. */
  error: string | null;
  /** Claude's check: the repo's switch and the state of the check. */
  claude: ClaudeCheckStatus;
};
