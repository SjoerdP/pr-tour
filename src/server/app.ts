import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { z } from 'zod';
import type {
  InboxPr,
  InboxResponse,
  InboxSummary,
  PrResponse,
  RepoSettings,
  SinceReview,
} from '../shared/api.js';
import { homeIds, type Tour } from '../shared/tour.js';
import {
  checkReplace,
  ReplaceNeedsConfirmError,
  TourBuildError,
  type TourBuilder,
} from './build.js';
import type { ClaudeChecker } from './claude-check.js';
import { findFileDiff, parseDiff } from './diff.js';
import { CommandError } from './exec.js';
import { InvalidRepoError, PrNotFoundError, type GitHub } from './github.js';
import { GraphqlError } from './graphql.js';
import { HttpError, jsonBody, optionalJsonBody, parse, prParams, repoParams } from './http.js';
import type { Jobs } from './jobs.js';
import type { ProblemsGitHub } from './problems-github.js';
import type { RepoManager } from './repo.js';
import type { ReviewGitHub } from './review-github.js';
import { registerReviewRoutes } from './review-routes.js';
import { compareSince } from './since.js';
import { StoreError, type Store } from './store.js';

export type AppDeps = {
  github: Pick<GitHub, 'inbox' | 'pr'>;
  repos: Pick<RepoManager, 'fileAt' | 'diffText' | 'diffHeads'>;
  store: Store;
  builder: Pick<TourBuilder, 'build'>;
  review: Pick<ReviewGitHub, 'reviewState' | 'submitReview' | 'setResolved'>;
  problems: Pick<ProblemsGitHub, 'checkRuns'>;
  /** Claude's check, run as its own job after a build or on request. */
  checker: Pick<ClaudeChecker, 'run'>;
  jobs: Jobs;
  /** The port the server listens on; the only one the `Host` header may name. */
  port: number;
  /** The built web app. Defaults to `dist/web`, next to this file's `dist/server`. */
  webDir?: string;
};

const INTERNAL_ERROR = 'Internal error; see the pr-tour server log.';

/** A path inside the repo: relative, no empty, `.` or `..` segments. */
const RepoPathSchema = z
  .string()
  .min(1)
  .refine((path) => path.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..'));

const FileQuerySchema = z.object({
  sha: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/),
  path: RepoPathSchema,
});

const DiffQuerySchema = z.object({ file: RepoPathSchema });

const SeenBodySchema = z.object({
  homeId: z.string().min(1).max(100),
  contentHash: z.string().regex(/^[0-9a-f]{40}$/),
});

/** `replace: true` confirms replacing a tour while the PR has unsent drafts. */
const BuildBodySchema = z.object({ replace: z.boolean().optional() });

const RepoSettingsSchema = z.object({ claudeCheck: z.boolean() });

/** Why the changes since the last review could not be shown, for the user. */
const SINCE_GONE = 'The commit of your last review is no longer available.';
const SINCE_FAILED = 'The changes since your last review could not be worked out.';

/** Full detail of an error, for the server log. */
function logDetail(err: unknown): string {
  if (err instanceof TourBuildError) return `${err.message}\n${err.details}`;
  if (err instanceof Error) return err.stack ?? err.message;
  return String(err);
}

/** A short message for the user, or `null` for an error they cannot act on. */
function userMessage(err: unknown): string | null {
  if (err instanceof CommandError) return err.shortMessage;
  if (
    err instanceof HttpError ||
    err instanceof GraphqlError ||
    err instanceof TourBuildError ||
    err instanceof PrNotFoundError ||
    err instanceof InvalidRepoError
  ) {
    return err.message;
  }
  return null;
}

function errorStatus(err: unknown): 400 | 403 | 404 | 409 | 500 | 502 {
  if (err instanceof HttpError) return err.status;
  if (err instanceof InvalidRepoError) return 400;
  if (err instanceof PrNotFoundError) return 404;
  if (err instanceof CommandError || err instanceof GraphqlError) return 502;
  return 500;
}

/**
 * The local HTTP API and the web app. Only this machine's browser, through
 * `127.0.0.1:<port>` or `localhost:<port>`, may use it.
 */
export function createApp(deps: AppDeps): Hono {
  const { github, repos, store, builder, review, problems, checker, jobs, port } = deps;
  const app = new Hono();

  /**
   * Check job keys a finished build asked for while that check ran. The running check drops
   * its result because the tour changed under it, so one more check runs when it ends.
   */
  const waitingChecks = new Set<string>();

  /**
   * Worked-out `ready` and `failed` answers of the since route, per
   * `repo#pr@tourHead@pointHead@pointAt`. Both commits are fixed, so the answer never changes.
   */
  const sinceCache = new Map<string, SinceReview>();

  /**
   * Start Claude's check of `repo#pr` as the job `<key>:check`; one job at a time. While one
   * runs, `queue: true` (a finished build: a new tour) makes one more check start when it ends;
   * `queue: false` (a request from the page) leaves the running check as the answer. The
   * checker stores a failed check on the tour, so the job fails only when it could not run or
   * store its result. Returns whether a check started now.
   */
  function startCheck(
    repo: string,
    pr: number,
    key: string,
    { queue }: { queue: boolean },
  ): boolean {
    const checkKey = `${key}:check`;
    const started = jobs.start(
      checkKey,
      async (log, progress) => {
        try {
          await checker.run(repo, pr, log, progress);
        } catch (err) {
          console.error(`Claude's check of ${key} failed:\n${logDetail(err)}`);
          throw new Error(userMessage(err) ?? INTERNAL_ERROR, { cause: err });
        }
      },
      () => {
        if (waitingChecks.delete(checkKey)) startCheck(repo, pr, key, { queue: false });
      },
    );
    if (!started && queue) waitingChecks.add(checkKey);
    return started;
  }

  /** The repo's switch for Claude's check; off when the settings cannot be read. */
  function claudeCheckOn(repo: string): boolean {
    try {
      return store.repoSettings(repo).claudeCheck;
    } catch (err) {
      console.error(`Reading the settings of ${repo} failed:\n${logDetail(err)}`);
      return false;
    }
  }

  /** The stored tour; a tour that no longer reads is logged and treated as missing, so it can be rebuilt. */
  function readTour(repo: string, pr: number): Tour | null {
    try {
      return store.getTour(repo, pr);
    } catch (err) {
      if (!(err instanceof StoreError)) throw err;
      console.error(logDetail(err));
      return null;
    }
  }

  function requireTour(repo: string, pr: number): Tour {
    const tour = readTour(repo, pr);
    if (!tour) throw new HttpError(404, `No tour for ${repo}#${pr}`);
    return tour;
  }

  function inboxPr(pr: InboxSummary): InboxPr {
    const drafts = store.draftCount(pr.repo, pr.number);
    try {
      return { ...pr, ...store.progress(pr.repo, pr.number), drafts };
    } catch (err) {
      // One unreadable tour must not hide the whole inbox; show it as missing.
      if (!(err instanceof StoreError)) throw err;
      console.error(logDetail(err));
      return { ...pr, tour: { exists: false }, seenCount: 0, drafts };
    }
  }

  // Guard: other web pages in the user's browser can send requests here too.
  // - DNS rebinding: a hostile name that resolves to 127.0.0.1 still sends its own
  //   name as `Host`, so only our exact host and port are accepted.
  // - Cross-site writes: a page cannot set a custom header without a CORS preflight,
  //   which this server never approves, so every write must carry `X-PR-Tour: 1`.
  //   As a second line, a write that names another origin (`Origin`) or says it comes
  //   from another site (`Sec-Fetch-Site`) is refused too.
  //
  // Every response, refusals included, also forbids framing, so no page can show the
  // app in an iframe and trick the user into clicking it (clickjacking).
  app.use('*', async (c, next) => {
    c.header('X-Frame-Options', 'DENY');
    c.header('Content-Security-Policy', "frame-ancestors 'none'");
    const host = c.req.header('host');
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      return c.json({ error: 'Forbidden host' }, 403);
    }
    if (c.req.method !== 'GET') {
      if (c.req.header('x-pr-tour') !== '1') {
        return c.json({ error: 'Missing X-PR-Tour header' }, 403);
      }
      const origin = c.req.header('origin');
      if (origin !== undefined && origin !== `http://${host}`) {
        return c.json({ error: 'Forbidden origin' }, 403);
      }
      const site = c.req.header('sec-fetch-site');
      if (site !== undefined && site !== 'same-origin' && site !== 'none') {
        return c.json({ error: 'Forbidden cross-site request' }, 403);
      }
    }
    await next();
  });

  app.get('/api/health', (c) => c.json({ ok: true }));

  app.get('/api/inbox', async (c) => {
    const inbox = await github.inbox();
    const body: InboxResponse = {
      reviewRequested: inbox.reviewRequested.map(inboxPr),
      mine: inbox.mine.map(inboxPr),
    };
    return c.json(body);
  });

  app.get('/api/pr/:owner/:name/:pr', async (c) => {
    const { repo, pr, key } = prParams(c);
    const summary = await github.pr(repo, pr);
    const tour = readTour(repo, pr);
    const body: PrResponse = {
      pr: summary,
      tour,
      seen: store.seen(repo, pr),
      outdated: tour !== null && tour.headSha !== summary.headSha,
      job: jobs.get(key),
    };
    return c.json(body);
  });

  app.post('/api/pr/:owner/:name/:pr/tour', async (c) => {
    const { repo, pr, key } = prParams(c);
    const { replace = false } = await optionalJsonBody(c, BuildBodySchema, 'build request');
    // Ask before the job starts, so nothing runs until the user confirms.
    try {
      checkReplace(store, repo, pr, replace);
    } catch (err) {
      if (!(err instanceof ReplaceNeedsConfirmError)) throw err;
      return c.json({ error: err.message, drafts: err.drafts }, 409);
    }
    jobs.start(key, async (log, progress) => {
      try {
        await builder.build(repo, pr, log, progress);
      } catch (err) {
        console.error(`Building the tour of ${key} failed:\n${logDetail(err)}`);
        throw new Error(userMessage(err) ?? INTERNAL_ERROR, { cause: err });
      }
      // Its own job: the build is done, and the check's result is a note, never a failed build.
      // A running check (even one started by hand) drops its result as the tour changed, so
      // one more check follows it.
      if (claudeCheckOn(repo) || jobs.get(`${key}:check`)?.state === 'running') {
        log(
          startCheck(repo, pr, key, { queue: true })
            ? "Starting Claude's check for possible problems"
            : "Claude's check will start when the running one ends",
        );
      }
    });
    return c.json({ job: jobs.get(key) }, 202);
  });

  app.get('/api/pr/:owner/:name/:pr/file', async (c) => {
    const { repo, pr } = prParams(c);
    const { sha, path } = parse(FileQuerySchema, c.req.query(), 'file query');
    const tour = requireTour(repo, pr);
    // Only the commits of this PR's tour, not any object in the repo cache.
    if (sha !== tour.baseSha && sha !== tour.headSha) {
      throw new HttpError(400, 'sha must be the base or head commit of the tour');
    }
    return c.json({ text: await repos.fileAt(repo, sha, path) });
  });

  app.get('/api/pr/:owner/:name/:pr/diff', async (c) => {
    const { repo, pr } = prParams(c);
    const { file } = parse(DiffQuerySchema, c.req.query(), 'diff query');
    const tour = requireTour(repo, pr);
    const files = parseDiff(await repos.diffText(repo, tour.baseSha, tour.headSha));
    const diff = findFileDiff(files, file);
    if (!diff) throw new HttpError(404, `${file} is not changed in this tour`);
    return c.json(diff);
  });

  app.get('/api/pr/:owner/:name/:pr/since', async (c) => {
    const { repo, pr, key } = prParams(c);
    const tour = requireTour(repo, pr);
    const point = store.reviewPoint(repo, pr);
    const none: SinceReview = { state: 'none' };
    if (!point || point.headSha === tour.headSha) return c.json(none);
    // An outdated tour is not what the user will review next, so there is nothing to compare.
    const { headSha } = await github.pr(repo, pr);
    if (headSha !== tour.headSha) return c.json(none);

    // A rebuild on the same head is a new tour with other homes, so the key holds its build.
    const cacheKey = `${key}@${tour.headSha}@${tour.createdAt}@${point.headSha}@${point.at}`;
    let answer = sinceCache.get(cacheKey);
    if (!answer) {
      try {
        const [oldPr, newPr, between] = await Promise.all([
          repos.diffText(repo, point.baseSha, point.headSha),
          repos.diffText(repo, tour.baseSha, tour.headSha),
          repos.diffHeads(repo, point.headSha, tour.headSha),
        ]);
        const { homes, undoneElsewhere } = compareSince(
          tour,
          parseDiff(oldPr),
          parseDiff(newPr),
          parseDiff(between),
        );
        answer = { state: 'ready', from: point, homes, undoneElsewhere };
      } catch (err) {
        console.error(`Comparing ${key} with the last review failed:\n${logDetail(err)}`);
        const reason = err instanceof CommandError ? SINCE_GONE : SINCE_FAILED;
        answer = { state: 'failed', from: point, reason };
      }
      sinceCache.set(cacheKey, answer);
    }
    return c.json(answer);
  });

  app.post('/api/pr/:owner/:name/:pr/seen', async (c) => {
    const { repo, pr } = prParams(c);
    const { homeId, contentHash } = await jsonBody(c, SeenBodySchema, 'seen mark');
    if (!homeIds(requireTour(repo, pr)).includes(homeId)) {
      throw new HttpError(400, `${homeId} is not a step of this tour`);
    }
    store.markSeen(repo, pr, homeId, contentHash);
    return c.body(null, 204);
  });

  app.get('/api/repo/:owner/:name/settings', (c) => {
    const body: RepoSettings = store.repoSettings(repoParams(c));
    return c.json(body);
  });

  app.put('/api/repo/:owner/:name/settings', async (c) => {
    const repo = repoParams(c);
    const settings = await jsonBody(c, RepoSettingsSchema, 'repo settings');
    store.setRepoSettings(repo, settings);
    return c.body(null, 204);
  });

  registerReviewRoutes(app, {
    review,
    problems,
    github,
    store,
    repos,
    readTour,
    requireTour,
    startCheck: (repo, pr, key) => {
      startCheck(repo, pr, key, { queue: false });
    },
    claudeCheckOn,
    checkJob: (key) => jobs.get(`${key}:check`),
  });

  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404));

  const webDir = deps.webDir ?? fileURLToPath(new URL('../web/', import.meta.url));
  if (existsSync(webDir)) {
    app.use('*', serveStatic({ root: webDir }));
    // Client-side routes (`/pr/...`) get the app shell.
    app.get('*', serveStatic({ path: join(webDir, 'index.html') }));
  } else {
    app.get('*', (c) => c.text('The pr-tour web app is not built. Run `npm run build`.', 404));
  }

  app.onError((err, c) => {
    const status = errorStatus(err);
    const message = userMessage(err);
    if (status >= 500) console.error(logDetail(err));
    return c.json({ error: message ?? INTERNAL_ERROR }, status);
  });

  return app;
}
