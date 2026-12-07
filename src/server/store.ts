import Database from 'better-sqlite3';
import type { ProblemMark, RepoSettings, ReviewPoint, TourStatus } from '../shared/api.js';
import type { DiffSide, Draft, StoredNewDraft } from '../shared/review.js';
import { progressHomeIds, TourSchema, type Tour } from '../shared/tour.js';

export type { TourStatus } from '../shared/api.js';

/**
 * Schema migrations. `MIGRATIONS[n]` takes the database from version `n` to
 * `n + 1`; the version is kept in `PRAGMA user_version`. To change the
 * tables, append a step; never edit an old one.
 */
const MIGRATIONS = [
  `CREATE TABLE tours (
     repo TEXT NOT NULL,
     pr INTEGER NOT NULL,
     head_sha TEXT NOT NULL,
     source TEXT NOT NULL,
     json TEXT NOT NULL,
     created_at TEXT NOT NULL,
     PRIMARY KEY (repo, pr)
   );
   CREATE TABLE seen (
     repo TEXT NOT NULL,
     pr INTEGER NOT NULL,
     home_id TEXT NOT NULL,
     content_hash TEXT NOT NULL,
     seen_at TEXT NOT NULL,
     PRIMARY KEY (repo, pr, home_id)
   );`,
  `CREATE TABLE drafts (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     repo TEXT NOT NULL,
     pr INTEGER NOT NULL,
     kind TEXT NOT NULL,
     path TEXT,
     side TEXT,
     start_line INTEGER,
     end_line INTEGER,
     placement TEXT,
     quote TEXT,
     head_sha TEXT,
     thread_id TEXT,
     body TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
   CREATE INDEX drafts_pr ON drafts(repo, pr);`,
  `CREATE TABLE problem_marks (
     repo TEXT NOT NULL,
     pr INTEGER NOT NULL,
     key TEXT NOT NULL,
     mark TEXT NOT NULL,
     marked_at TEXT NOT NULL,
     PRIMARY KEY (repo, pr, key)
   );`,
  `CREATE TABLE repo_settings (
     repo TEXT PRIMARY KEY,
     claude_check INTEGER NOT NULL DEFAULT 0
   );`,
  `CREATE TABLE review_points (
     repo TEXT NOT NULL,
     pr INTEGER NOT NULL,
     kind TEXT NOT NULL,
     head_sha TEXT NOT NULL,
     base_sha TEXT NOT NULL,
     at TEXT NOT NULL,
     PRIMARY KEY (repo, pr, kind)
   );`,
];

const SCHEMA_VERSION = MIGRATIONS.length;

/** Rows are keyed by the lowercased repo: GitHub repo names ignore case. */
function repoKey(repo: string): string {
  return repo.toLowerCase();
}

type DraftRow = {
  id: number;
  kind: string;
  path: string | null;
  side: string | null;
  start_line: number | null;
  end_line: number | null;
  placement: string | null;
  quote: string | null;
  head_sha: string | null;
  thread_id: string | null;
  body: string;
  created_at: string;
};

function draftOf(row: DraftRow): Draft {
  if (row.kind === 'reply') {
    return {
      id: row.id,
      kind: 'reply',
      threadId: row.thread_id ?? '',
      body: row.body,
      createdAt: row.created_at,
    };
  }
  return {
    id: row.id,
    kind: 'comment',
    path: row.path ?? '',
    side: row.side as DiffSide,
    startLine: row.start_line ?? 0,
    endLine: row.end_line ?? 0,
    placement: row.placement as 'line' | 'file',
    quote: row.quote ?? '',
    headSha: row.head_sha ?? '',
    body: row.body,
    createdAt: row.created_at,
  };
}

function statusOf(tour: Tour | null): TourStatus {
  if (!tour) return { exists: false };
  return {
    exists: true,
    source: tour.source,
    headSha: tour.headSha,
    homes: progressHomeIds(tour).length,
    flows: tour.flows.length,
  };
}

/** The `baseSha` of a stored tour's JSON, or null when the JSON is not a readable tour. */
function oldBaseSha(json: string): string | null {
  try {
    const { baseSha } = JSON.parse(json) as { baseSha?: unknown };
    return typeof baseSha === 'string' ? baseSha : null;
  } catch {
    return null;
  }
}

export class StoreError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StoreError';
  }
}

/**
 * Tours, per-home seen marks, review drafts and review points, in SQLite. One
 * tour per `(repo, pr)`; saving a new tour leaves the seen marks and drafts
 * alone so seen marks can be matched to the new tour by content hash. Drafts
 * are local only until the review is submitted. Review points mark the head the
 * user last reviewed: one `review` point and one `tour` point per PR.
 */
export class Store {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    try {
      this.db.pragma('journal_mode = WAL');
      this.migrate();
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  /**
   * Store `tour`, replacing any earlier tour of the same PR. When the earlier
   * tour is on another head, its head and base become the PR's `tour` point; a
   * tour on the same head (a retry or recheck) leaves the points alone.
   */
  saveTour(tour: Tour): void {
    const key = repoKey(tour.repo);
    this.db.transaction(() => {
      const old = this.db
        .prepare(`SELECT head_sha, json FROM tours WHERE repo = ? AND pr = ?`)
        .get(key, tour.pr) as { head_sha: string; json: string } | undefined;
      if (old && old.head_sha !== tour.headSha) {
        const baseSha = oldBaseSha(old.json);
        if (baseSha) this.upsertPoint(key, tour.pr, 'tour', old.head_sha, baseSha);
      }
      this.db
        .prepare(
          `INSERT OR REPLACE INTO tours (repo, pr, head_sha, source, json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(key, tour.pr, tour.headSha, tour.source, JSON.stringify(tour), tour.createdAt);
    })();
  }

  getTour(repo: string, pr: number): Tour | null {
    const row = this.db
      .prepare(`SELECT json FROM tours WHERE repo = ? AND pr = ?`)
      .get(repoKey(repo), pr) as { json: string } | undefined;
    if (!row) return null;
    try {
      return TourSchema.parse(JSON.parse(row.json));
    } catch (err) {
      throw new StoreError(`Stored tour for ${repo}#${pr} is invalid`, { cause: err });
    }
  }

  tourStatus(repo: string, pr: number): TourStatus {
    return statusOf(this.getTour(repo, pr));
  }

  /** The tour's status and seen count for the inbox, from one read of the tour. */
  progress(repo: string, pr: number): { tour: TourStatus; seenCount: number } {
    const tour = this.getTour(repo, pr);
    return { tour: statusOf(tour), seenCount: this.countSeen(repo, pr, tour) };
  }

  /** Mark a home as seen at `contentHash`; marking again keeps the latest hash. */
  markSeen(repo: string, pr: number, homeId: string, contentHash: string): void {
    this.db
      .prepare(
        `INSERT INTO seen (repo, pr, home_id, content_hash, seen_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (repo, pr, home_id)
         DO UPDATE SET content_hash = excluded.content_hash, seen_at = excluded.seen_at`,
      )
      .run(repoKey(repo), pr, homeId, contentHash, new Date().toISOString());
  }

  /** `homeId → contentHash` of every seen home of the PR. */
  seen(repo: string, pr: number): Record<string, string> {
    const rows = this.db
      .prepare(`SELECT home_id, content_hash FROM seen WHERE repo = ? AND pr = ?`)
      .all(repoKey(repo), pr) as { home_id: string; content_hash: string }[];
    return Object.fromEntries(rows.map((r) => [r.home_id, r.content_hash]));
  }

  /**
   * How many of the stored tour's counted homes (see `progressHomeIds`) are seen at their
   * current content hash (0 without a tour), matching what the outline shows. Marks on homes
   * no longer in the tour, or with an old hash, do not count.
   */
  seenCount(repo: string, pr: number): number {
    return this.countSeen(repo, pr, this.getTour(repo, pr));
  }

  private countSeen(repo: string, pr: number, tour: Tour | null): number {
    if (!tour) return 0;
    const seen = this.seen(repo, pr);
    return progressHomeIds(tour).filter(
      (id) => tour.hashes[id] !== undefined && seen[id] === tour.hashes[id],
    ).length;
  }

  /** Save the point the user reviewed the PR at, now; it replaces the earlier `review` point. */
  saveReviewPoint(repo: string, pr: number, point: { headSha: string; baseSha: string }): void {
    this.upsertPoint(repoKey(repo), pr, 'review', point.headSha, point.baseSha);
  }

  /** The PR's `review` point if it has one, else its `tour` point, else null. */
  reviewPoint(repo: string, pr: number): ReviewPoint | null {
    const row = this.db
      .prepare(
        `SELECT kind, head_sha, base_sha, at FROM review_points WHERE repo = ? AND pr = ?
         ORDER BY CASE kind WHEN 'review' THEN 0 ELSE 1 END LIMIT 1`,
      )
      .get(repoKey(repo), pr) as
      { kind: ReviewPoint['kind']; head_sha: string; base_sha: string; at: string } | undefined;
    if (!row) return null;
    return { kind: row.kind, headSha: row.head_sha, baseSha: row.base_sha, at: row.at };
  }

  private upsertPoint(
    key: string,
    pr: number,
    kind: ReviewPoint['kind'],
    headSha: string,
    baseSha: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO review_points (repo, pr, kind, head_sha, base_sha, at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo, pr, kind) DO UPDATE SET
           head_sha = excluded.head_sha, base_sha = excluded.base_sha, at = excluded.at`,
      )
      .run(key, pr, kind, headSha, baseSha, new Date().toISOString());
  }

  /** Mark a possible problem (by its key) as real or not; `null` removes the mark. */
  setProblemMark(repo: string, pr: number, key: string, mark: ProblemMark | null): void {
    if (mark === null) {
      this.db
        .prepare(`DELETE FROM problem_marks WHERE repo = ? AND pr = ? AND key = ?`)
        .run(repoKey(repo), pr, key);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO problem_marks (repo, pr, key, mark, marked_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (repo, pr, key)
         DO UPDATE SET mark = excluded.mark, marked_at = excluded.marked_at`,
      )
      .run(repoKey(repo), pr, key, mark, new Date().toISOString());
  }

  /** `key → mark` of every marked possible problem of the PR. */
  problemMarks(repo: string, pr: number): Record<string, ProblemMark> {
    const rows = this.db
      .prepare(`SELECT key, mark FROM problem_marks WHERE repo = ? AND pr = ?`)
      .all(repoKey(repo), pr) as { key: string; mark: ProblemMark }[];
    return Object.fromEntries(rows.map((r) => [r.key, r.mark]));
  }

  /** The repo's settings; a repo never set has the defaults (everything off). */
  repoSettings(repo: string): RepoSettings {
    const row = this.db
      .prepare(`SELECT claude_check FROM repo_settings WHERE repo = ?`)
      .get(repoKey(repo)) as { claude_check: number } | undefined;
    return { claudeCheck: row?.claude_check === 1 };
  }

  setRepoSettings(repo: string, settings: RepoSettings): void {
    this.db
      .prepare(
        `INSERT INTO repo_settings (repo, claude_check) VALUES (?, ?)
         ON CONFLICT (repo) DO UPDATE SET claude_check = excluded.claude_check`,
      )
      .run(repoKey(repo), settings.claudeCheck ? 1 : 0);
  }

  /** Save a new draft for the PR and return it with its id and creation time. */
  addDraft(repo: string, pr: number, draft: StoredNewDraft): Draft {
    const createdAt = new Date().toISOString();
    const c = draft.kind === 'comment' ? draft : null;
    const result = this.db
      .prepare(
        `INSERT INTO drafts (repo, pr, kind, path, side, start_line, end_line, placement, quote,
           head_sha, thread_id, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        repoKey(repo),
        pr,
        draft.kind,
        c?.path ?? null,
        c?.side ?? null,
        c?.startLine ?? null,
        c?.endLine ?? null,
        c?.placement ?? null,
        c?.quote ?? null,
        c?.headSha ?? null,
        draft.kind === 'reply' ? draft.threadId : null,
        draft.body,
        createdAt,
      );
    return { ...draft, id: Number(result.lastInsertRowid), createdAt };
  }

  /** Change a draft's body. Throws `StoreError` when the PR has no draft with that id. */
  updateDraft(repo: string, pr: number, id: number, body: string): Draft {
    const row = this.db
      .prepare(`UPDATE drafts SET body = ? WHERE id = ? AND repo = ? AND pr = ? RETURNING *`)
      .get(body, id, repoKey(repo), pr) as DraftRow | undefined;
    if (!row) throw new StoreError(`No draft ${id} on ${repo}#${pr}`);
    return draftOf(row);
  }

  /** Remove a draft of the PR; does nothing when it is not there. */
  deleteDraft(repo: string, pr: number, id: number): void {
    this.db
      .prepare(`DELETE FROM drafts WHERE id = ? AND repo = ? AND pr = ?`)
      .run(id, repoKey(repo), pr);
  }

  /** The PR's drafts, oldest first. */
  drafts(repo: string, pr: number): Draft[] {
    const rows = this.db
      .prepare(`SELECT * FROM drafts WHERE repo = ? AND pr = ? ORDER BY id`)
      .all(repoKey(repo), pr) as DraftRow[];
    return rows.map(draftOf);
  }

  draftCount(repo: string, pr: number): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM drafts WHERE repo = ? AND pr = ?`)
      .get(repoKey(repo), pr) as { n: number };
    return row.n;
  }

  /** Remove the given drafts of the PR (the ones a submitted review sent). */
  clearDrafts(repo: string, pr: number, ids: number[]): void {
    const remove = this.db.prepare(`DELETE FROM drafts WHERE id = ? AND repo = ? AND pr = ?`);
    const key = repoKey(repo);
    this.db.transaction(() => {
      for (const id of ids) remove.run(id, key, pr);
    })();
  }

  private migrate(): void {
    const version = this.db.pragma('user_version', { simple: true }) as number;
    if (version > SCHEMA_VERSION) {
      throw new StoreError(
        `Database schema version ${version} is newer than this pr-tour supports (${SCHEMA_VERSION})`,
      );
    }
    this.db.transaction(() => {
      for (const step of MIGRATIONS.slice(version)) this.db.exec(step);
      this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
    })();
  }
}
