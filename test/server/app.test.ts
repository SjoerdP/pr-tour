import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createApp, type AppDeps } from '../../src/server/app.js';
import { TourBuildError, finishTour, type TourBuilder } from '../../src/server/build.js';
import type { ClaudeChecker } from '../../src/server/claude-check.js';
import { parseDiff } from '../../src/server/diff.js';
import { CommandError } from '../../src/server/exec.js';
import {
  PrNotFoundError,
  type GitHub,
  type InboxSummary,
  type PrSummary,
} from '../../src/server/github.js';
import { Jobs } from '../../src/server/jobs.js';
import { compareSince } from '../../src/server/since.js';
import type { ProblemsGitHub } from '../../src/server/problems-github.js';
import type { RepoManager } from '../../src/server/repo.js';
import type { ReviewGitHub } from '../../src/server/review-github.js';
import { Store, StoreError } from '../../src/server/store.js';
import type { InboxResponse, Job, PrResponse, SinceReview } from '../../src/shared/api.js';
import type { FileDiff } from '../../src/shared/diff.js';
import type { CiStatus } from '../../src/shared/review.js';
import type { Tour } from '../../src/shared/tour.js';

const PORT = 4317;
const HOST = `localhost:${PORT}`;
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const NEWER_HEAD = 'c'.repeat(40);

// modified.diff: greet.js deletes old 2-3 and adds new 2-4.
const DIFF = readFileSync(new URL('../fixtures/modified.diff', import.meta.url), 'utf8');

function summary(repo: string, number: number, extra: Partial<PrSummary> = {}): PrSummary {
  return {
    repo,
    number,
    title: `PR ${number}`,
    author: 'alice',
    url: `https://github.com/${repo}/pull/${number}`,
    additions: 3,
    deletions: 2,
    isDraft: false,
    updatedAt: '2026-10-28T12:00:00Z',
    baseSha: BASE,
    headSha: HEAD,
    viewerIsAuthor: false,
    ...extra,
  };
}

const NO_CI: CiStatus = { state: 'none', failing: null };

/** A PR as `GitHub.inbox` lists it. */
function inboxSummary(repo: string, number: number, extra: Partial<InboxSummary> = {}) {
  return { ...summary(repo, number), ci: NO_CI, ...extra };
}

/** A checked tour of modified.diff for `acme/greet#7` at `headSha`. */
function greetTour(headSha = HEAD): Tour {
  return finishTour(
    {
      summary: 'Renames the greeting parts.',
      foundations: [],
      flows: [],
      other: [
        {
          kind: 'refactor',
          title: 'Refactor',
          summary: 'Renames.',
          items: [
            {
              file: 'greet.js',
              title: 'Rename',
              homes: [
                { file: 'greet.js', side: 'old', start: 2, end: 3 },
                { file: 'greet.js', side: 'new', start: 2, end: 4 },
              ],
            },
          ],
        },
      ],
    },
    {
      repo: 'acme/greet',
      pr: 7,
      baseSha: BASE,
      headSha,
      source: 'inferred',
      createdAt: '2026-10-28T12:00:00.000Z',
    },
    parseDiff(DIFF),
  );
}

type Fakes = {
  github: { inbox: Mock<GitHub['inbox']>; pr: Mock<GitHub['pr']> };
  repos: {
    fileAt: Mock<RepoManager['fileAt']>;
    diffText: Mock<RepoManager['diffText']>;
    diffHeads: Mock<RepoManager['diffHeads']>;
  };
  builder: { build: Mock<TourBuilder['build']> };
  review: {
    reviewState: Mock<ReviewGitHub['reviewState']>;
    submitReview: Mock<ReviewGitHub['submitReview']>;
    setResolved: Mock<ReviewGitHub['setResolved']>;
  };
  problems: { checkRuns: Mock<ProblemsGitHub['checkRuns']> };
  checker: { run: Mock<ClaudeChecker['run']> };
  store: Store;
  jobs: Jobs;
};

let fakes: Fakes;
let app: ReturnType<typeof createApp>;

function makeApp(extra: Partial<AppDeps> = {}) {
  return createApp({ ...fakes, port: PORT, ...extra });
}

beforeEach(() => {
  fakes = {
    github: {
      inbox: vi.fn<GitHub['inbox']>().mockResolvedValue({ reviewRequested: [], mine: [] }),
      pr: vi.fn<GitHub['pr']>().mockResolvedValue(summary('acme/greet', 7)),
    },
    repos: {
      fileAt: vi.fn<RepoManager['fileAt']>().mockResolvedValue('file text\n'),
      diffText: vi.fn<RepoManager['diffText']>().mockResolvedValue(DIFF),
      diffHeads: vi.fn<RepoManager['diffHeads']>().mockResolvedValue(''),
    },
    builder: { build: vi.fn<TourBuilder['build']>().mockResolvedValue(greetTour()) },
    review: {
      reviewState: vi.fn<ReviewGitHub['reviewState']>(),
      submitReview: vi.fn<ReviewGitHub['submitReview']>(),
      setResolved: vi.fn<ReviewGitHub['setResolved']>(),
    },
    problems: { checkRuns: vi.fn<ProblemsGitHub['checkRuns']>() },
    checker: { run: vi.fn<ClaudeChecker['run']>().mockReturnValue(new Promise(() => {})) },
    store: new Store(':memory:'),
    jobs: new Jobs(),
  };
  app = makeApp();
});

afterEach(() => {
  fakes.store.close();
  vi.restoreAllMocks();
});

/** A request as the web app sends it: right Host, and the X-PR-Tour header on writes. */
function api(path: string, init: { method?: string; body?: unknown } = {}) {
  const method = init.method ?? 'GET';
  const headers: Record<string, string> = { Host: HOST };
  if (method !== 'GET') headers['X-PR-Tour'] = '1';
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  return app.request(path, {
    method,
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

/** Let the build job's promise settle. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Silence and capture the server's error log for a test that expects one. */
function captureErrorLog() {
  return vi.spyOn(console, 'error').mockImplementation(() => {});
}

describe('guard', () => {
  it('health ok', async () => {
    const res = await api('/api/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('127.0.0.1 with the port is accepted', async () => {
    const res = await app.request('/api/health', { headers: { Host: `127.0.0.1:${PORT}` } });
    expect(res.status).toBe(200);
  });

  it('bad Host is rejected', async () => {
    const res = await app.request('/api/health', { headers: { Host: `evil.example:${PORT}` } });
    expect(res.status).toBe(403);
  });

  it.each([
    'localhost',
    `localhost:${PORT + 1}`,
    `localhost:${PORT}.evil.example`,
    `LOCALHOST:${PORT}`,
    `localhost.:${PORT}`,
  ])('Host %s (no port, other port, rebinding name, other spelling) is rejected', async (host) => {
    const res = await app.request('/api/health', { headers: { Host: host } });
    expect(res.status).toBe(403);
  });

  it('a write to 127.0.0.1 with the header is accepted', async () => {
    fakes.store.saveTour(greetTour());

    const res = await app.request('/api/pr/acme/greet/7/seen', {
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${PORT}`,
        'X-PR-Tour': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ homeId: 'o1.1', contentHash: 'd'.repeat(40) }),
    });

    expect(res.status).toBe(204);
  });

  it('a CORS preflight is refused and allows nothing', async () => {
    const res = await app.request('/api/pr/acme/greet/7/tour', {
      method: 'OPTIONS',
      headers: {
        Host: HOST,
        Origin: 'https://evil.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'x-pr-tour',
      },
    });

    expect(res.status).toBe(403);
    const allow = [...res.headers.keys()].filter((h) => h.startsWith('access-control-allow-'));
    expect(allow).toEqual([]);
  });

  it.each([
    ['an API response', HOST],
    ['a refused request', `evil.example:${PORT}`],
  ])('%s cannot be framed', async (_, host) => {
    const res = await app.request('/api/health', { headers: { Host: host } });

    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
    expect(res.headers.get('Content-Security-Policy')).toBe("frame-ancestors 'none'");
  });

  it('request without a Host is rejected', async () => {
    const res = await app.request('/api/health');
    expect(res.status).toBe(403);
  });

  it('POST without X-PR-Tour header is rejected', async () => {
    const res = await app.request('/api/pr/acme/greet/7/tour', {
      method: 'POST',
      headers: { Host: HOST },
    });
    expect(res.status).toBe(403);
    expect(fakes.builder.build).not.toHaveBeenCalled();
  });

  /** POST a seen mark of the stored tour with the web app's headers plus `extra`. */
  function seenPost(extra: Record<string, string>) {
    fakes.store.saveTour(greetTour());
    return app.request('/api/pr/acme/greet/7/seen', {
      method: 'POST',
      headers: { Host: HOST, 'X-PR-Tour': '1', 'Content-Type': 'application/json', ...extra },
      body: JSON.stringify({ homeId: 'o1.1', contentHash: 'd'.repeat(40) }),
    });
  }

  it.each(['https://evil.example', `http://127.0.0.1:${PORT}`, `https://${HOST}`, 'null'])(
    'cross-origin POST (Origin %s) is rejected',
    async (origin) => {
      const res = await seenPost({ Origin: origin });
      expect(res.status).toBe(403);
      expect(fakes.store.seen('acme/greet', 7)).toEqual({});
    },
  );

  it.each(['cross-site', 'same-site'])('Sec-Fetch-Site %s POST is rejected', async (site) => {
    const res = await seenPost({ 'Sec-Fetch-Site': site });
    expect(res.status).toBe(403);
  });

  it.each(['same-origin', 'none'])(
    'same-origin POST with header is OK (Sec-Fetch-Site %s)',
    async (site) => {
      const res = await seenPost({ Origin: `http://${HOST}`, 'Sec-Fetch-Site': site });
      expect(res.status).toBe(204);
    },
  );

  it('a GET with a foreign Origin is still served', async () => {
    const res = await app.request('/api/health', {
      headers: { Host: HOST, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
    });
    expect(res.status).toBe(200);
  });

  it('POST with X-PR-Tour other than 1 is rejected', async () => {
    const res = await app.request('/api/pr/acme/greet/7/tour', {
      method: 'POST',
      headers: { Host: HOST, 'X-PR-Tour': 'yes' },
    });
    expect(res.status).toBe(403);
  });
});

describe('GET /api/inbox', () => {
  it('inbox includes tour status and seen count', async () => {
    fakes.github.inbox.mockResolvedValue({
      reviewRequested: [inboxSummary('acme/greet', 7)],
      mine: [inboxSummary('acme/other', 3)],
    });
    const tour = greetTour();
    fakes.store.saveTour(tour);
    fakes.store.markSeen('acme/greet', 7, 'o1.1', tour.hashes['o1.1']!);

    const body = await json<InboxResponse>(await api('/api/inbox'));

    expect(body.reviewRequested).toEqual([
      {
        ...inboxSummary('acme/greet', 7),
        tour: { exists: true, source: 'inferred', headSha: HEAD, homes: 1, flows: 0 },
        seenCount: 1,
        drafts: 0,
      },
    ]);
    expect(body.mine).toEqual([
      { ...inboxSummary('acme/other', 3), tour: { exists: false }, seenCount: 0, drafts: 0 },
    ]);
  });

  it('inbox includes ci and the draft count', async () => {
    const ci: CiStatus = { state: 'failure', failing: { name: 'test', url: 'https://ci/1' } };
    fakes.github.inbox.mockResolvedValue({
      reviewRequested: [inboxSummary('acme/greet', 7, { ci })],
      mine: [],
    });
    fakes.store.addDraft('acme/greet', 7, { kind: 'reply', threadId: 'T1', body: 'ok' });

    const body = await json<InboxResponse>(await api('/api/inbox'));

    expect(body.reviewRequested[0]).toMatchObject({ ci, drafts: 1 });
  });

  it('inbox shows a corrupt stored tour as missing instead of failing', async () => {
    const log = captureErrorLog();
    fakes.github.inbox.mockResolvedValue({
      reviewRequested: [inboxSummary('acme/greet', 7), inboxSummary('acme/other', 3)],
      mine: [],
    });
    fakes.store.saveTour(greetTour());
    const real = fakes.store.getTour.bind(fakes.store);
    vi.spyOn(fakes.store, 'getTour').mockImplementation((repo, pr) => {
      if (pr === 3) throw new StoreError('Stored tour for acme/other#3 is invalid');
      return real(repo, pr);
    });

    const res = await api('/api/inbox');

    expect(res.status).toBe(200);
    const body = await json<InboxResponse>(res);
    expect(body.reviewRequested.map((pr) => pr.tour.exists)).toEqual([true, false]);
    expect(log).toHaveBeenCalled();
  });

  it('inbox counts a corrupt stored tour as 0 seen instead of failing', async () => {
    const log = captureErrorLog();
    fakes.github.inbox.mockResolvedValue({
      reviewRequested: [inboxSummary('acme/other', 3)],
      mine: [],
    });
    vi.spyOn(fakes.store, 'getTour').mockImplementation(() => {
      throw new StoreError('Stored tour for acme/other#3 is invalid');
    });

    const res = await api('/api/inbox');

    expect(res.status).toBe(200);
    const body = await json<InboxResponse>(res);
    expect(body.reviewRequested[0]).toMatchObject({ tour: { exists: false }, seenCount: 0 });
    expect(log).toHaveBeenCalled();
  });

  it('gh failure is 502 with a short message, not the command', async () => {
    const log = captureErrorLog();
    fakes.github.inbox.mockRejectedValue(
      new CommandError('gh', ['api', 'graphql', '-f', 'query=query { search ... }'], {
        stdout: '',
        stderr: 'gh: To get started with GitHub CLI, please run:  gh auth login\nmore help',
        code: 4,
      }),
    );

    const res = await api('/api/inbox');

    expect(res.status).toBe(502);
    const { error } = await json<{ error: string }>(res);
    expect(error).toContain('gh auth login');
    expect(error).not.toContain('query');
    expect(error).not.toContain('more help');
    expect(log).toHaveBeenCalled();
  });

  it('unexpected error is 500 with a generic message', async () => {
    captureErrorLog();
    fakes.github.inbox.mockRejectedValue(new TypeError('cannot read x of undefined'));

    const res = await api('/api/inbox');

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal error; see the pr-tour server log.' });
  });
});

describe('GET /api/pr/:owner/:name/:pr', () => {
  it('pr reports outdated when head moved', async () => {
    const tour = greetTour(HEAD);
    fakes.store.saveTour(tour);
    fakes.github.pr.mockResolvedValue(summary('acme/greet', 7, { headSha: NEWER_HEAD }));

    const body = await json<PrResponse>(await api('/api/pr/acme/greet/7'));

    expect(body.outdated).toBe(true);
    expect(body.tour).toEqual(tour);
    expect(fakes.github.pr).toHaveBeenCalledWith('acme/greet', 7);
  });

  it('pr is not outdated when the tour is at the head', async () => {
    fakes.store.saveTour(greetTour(HEAD));
    fakes.store.markSeen('acme/greet', 7, 'o1.1', 'h1');

    const body = await json<PrResponse>(await api('/api/pr/acme/greet/7'));

    expect(body).toMatchObject({ outdated: false, seen: { 'o1.1': 'h1' }, job: null });
  });

  it('pr finds the tour whatever the case of owner and name', async () => {
    fakes.store.saveTour(greetTour());

    const body = await json<PrResponse>(await api('/api/pr/Acme/GREET/7'));

    expect(body.tour?.headSha).toBe(HEAD);
    expect(fakes.github.pr).toHaveBeenCalledWith('acme/greet', 7);
  });

  it('pr without a tour has tour null and is not outdated', async () => {
    const body = await json<PrResponse>(await api('/api/pr/acme/greet/7'));

    expect(body).toEqual({
      pr: summary('acme/greet', 7),
      tour: null,
      seen: {},
      outdated: false,
      job: null,
    });
  });

  it('pr with a corrupt stored tour has tour null', async () => {
    captureErrorLog();
    vi.spyOn(fakes.store, 'getTour').mockImplementation(() => {
      throw new StoreError('Stored tour for acme/greet#7 is invalid');
    });

    const res = await api('/api/pr/acme/greet/7');

    expect(res.status).toBe(200);
    expect((await json<PrResponse>(res)).tour).toBeNull();
  });

  it('unknown PR is 404', async () => {
    fakes.github.pr.mockRejectedValue(new PrNotFoundError('acme/greet', 999));

    const res = await api('/api/pr/acme/greet/999');

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'pull request acme/greet#999 not found' });
  });

  it.each([
    ['owner of dots', '/api/pr/.../greet/7'],
    ['owner with an encoded slash', '/api/pr/ac%2Fme/greet/7'],
    ['owner with a space', '/api/pr/ac%20me/greet/7'],
    ['name with an encoded ..', '/api/pr/acme/%2E%2E%2Fx/7'],
    ['pr not a number', '/api/pr/acme/greet/abc'],
    ['pr zero', '/api/pr/acme/greet/0'],
    ['pr with a sign', '/api/pr/acme/greet/-7'],
    ['pr over 32 bits', '/api/pr/acme/greet/2147483648'],
  ])('bad params (%s) are 400', async (_, path) => {
    const res = await api(path);

    expect(res.status).toBe(400);
    expect(fakes.github.pr).not.toHaveBeenCalled();
  });
});

describe('POST /api/pr/:owner/:name/:pr/tour', () => {
  it('POST tour starts one job', async () => {
    fakes.builder.build.mockReturnValue(new Promise<Tour>(() => {}));

    const first = await api('/api/pr/acme/greet/7/tour', { method: 'POST' });
    const second = await api('/api/pr/acme/greet/7/tour', { method: 'POST' });

    expect(first.status).toBe(202);
    const { job } = await json<{ job: Job }>(first);
    expect({ state: job.state, log: job.log }).toEqual({ state: 'running', log: [] });
    expect(typeof job.startedAt).toBe('string');
    expect(second.status).toBe(202);
    expect(fakes.builder.build).toHaveBeenCalledTimes(1);
    expect(fakes.builder.build).toHaveBeenCalledWith(
      'acme/greet',
      7,
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('POST tour with drafts → 409 with count', async () => {
    fakes.store.saveTour(greetTour());
    fakes.store.addDraft('acme/greet', 7, { kind: 'reply', threadId: 'T1', body: 'a' });
    fakes.store.addDraft('acme/greet', 7, { kind: 'reply', threadId: 'T2', body: 'b' });

    const res = await api('/api/pr/acme/greet/7/tour', { method: 'POST' });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error:
        'This PR has 2 unsent drafts. Run again with --replace to replace the tour. The drafts are kept; drafts made on an older version will be sent as file-level comments.',
      drafts: 2,
    });
    expect(fakes.builder.build).not.toHaveBeenCalled();
    expect(fakes.jobs.get('acme/greet#7')).toBeNull();
  });

  it('POST tour with drafts and replace: false → 409', async () => {
    fakes.store.saveTour(greetTour());
    fakes.store.addDraft('acme/greet', 7, { kind: 'reply', threadId: 'T1', body: 'a' });

    const res = await api('/api/pr/acme/greet/7/tour', {
      method: 'POST',
      body: { replace: false },
    });

    expect(res.status).toBe(409);
    expect(fakes.builder.build).not.toHaveBeenCalled();
  });

  it('POST tour with replace: true → 202', async () => {
    fakes.builder.build.mockReturnValue(new Promise<Tour>(() => {}));
    fakes.store.saveTour(greetTour());
    fakes.store.addDraft('acme/greet', 7, { kind: 'reply', threadId: 'T1', body: 'a' });

    const res = await api('/api/pr/acme/greet/7/tour', { method: 'POST', body: { replace: true } });

    expect(res.status).toBe(202);
    expect(fakes.builder.build).toHaveBeenCalledTimes(1);
    expect(fakes.store.draftCount('acme/greet', 7)).toBe(1);
  });

  it('POST tour without drafts replaces silently', async () => {
    fakes.builder.build.mockReturnValue(new Promise<Tour>(() => {}));
    fakes.store.saveTour(greetTour());

    const res = await api('/api/pr/acme/greet/7/tour', { method: 'POST' });

    expect(res.status).toBe(202);
  });

  it('POST tour with a body that is not an object of booleans is 400', async () => {
    const res = await api('/api/pr/acme/greet/7/tour', {
      method: 'POST',
      body: { replace: 'yes' },
    });

    expect(res.status).toBe(400);
    expect(fakes.builder.build).not.toHaveBeenCalled();
  });

  it('the same PR spelled in another case is the same job', async () => {
    fakes.builder.build.mockReturnValue(new Promise<Tour>(() => {}));

    await api('/api/pr/Acme/Greet/7/tour', { method: 'POST' });
    await api('/api/pr/acme/greet/7/tour', { method: 'POST' });

    expect(fakes.builder.build).toHaveBeenCalledTimes(1);
    expect(fakes.builder.build).toHaveBeenCalledWith(
      'acme/greet',
      7,
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('jobs of different PRs run side by side', async () => {
    fakes.builder.build.mockReturnValue(new Promise<Tour>(() => {}));

    await api('/api/pr/acme/greet/7/tour', { method: 'POST' });
    await api('/api/pr/acme/greet/8/tour', { method: 'POST' });

    expect(fakes.builder.build).toHaveBeenCalledTimes(2);
  });

  it('build log lines show on the job', async () => {
    fakes.builder.build.mockImplementation((_repo, _pr, onLog) => {
      onLog?.('Fetching acme/greet#7');
      return new Promise<Tour>(() => {});
    });

    await api('/api/pr/acme/greet/7/tour', { method: 'POST' });
    const body = await json<PrResponse>(await api('/api/pr/acme/greet/7'));

    expect({ state: body.job?.state, log: body.job?.log }).toEqual({
      state: 'running',
      log: ['Fetching acme/greet#7'],
    });
    expect(typeof body.job?.startedAt).toBe('string');
  });

  it('a finished build starts the check when the repo switch is on', async () => {
    fakes.store.setRepoSettings('acme/greet', { claudeCheck: true });

    await api('/api/pr/acme/greet/7/tour', { method: 'POST' });
    await flush();

    expect(fakes.jobs.get('acme/greet#7')?.state).toBe('done');
    expect(fakes.checker.run).toHaveBeenCalledTimes(1);
    expect(fakes.checker.run).toHaveBeenCalledWith(
      'acme/greet',
      7,
      expect.any(Function),
      expect.any(Function),
    );
    expect(fakes.jobs.get('acme/greet#7:check')?.state).toBe('running');
  });

  it('a failed build starts no check', async () => {
    captureErrorLog();
    fakes.store.setRepoSettings('acme/greet', { claudeCheck: true });
    fakes.builder.build.mockRejectedValue(new TourBuildError('bad json', 'raw output excerpt'));

    await api('/api/pr/acme/greet/7/tour', { method: 'POST' });
    await flush();

    expect(fakes.jobs.get('acme/greet#7')?.state).toBe('failed');
    expect(fakes.checker.run).not.toHaveBeenCalled();
    expect(fakes.jobs.get('acme/greet#7:check')).toBeNull();
  });

  it('the switch off starts no check', async () => {
    await api('/api/pr/acme/greet/7/tour', { method: 'POST' });
    await flush();

    expect(fakes.jobs.get('acme/greet#7')?.state).toBe('done');
    expect(fakes.checker.run).not.toHaveBeenCalled();
    expect(fakes.jobs.get('acme/greet#7:check')).toBeNull();
  });

  it('a build that finishes while a check runs starts one more check after it', async () => {
    fakes.store.setRepoSettings('acme/greet', { claudeCheck: true });
    let endCheck = () => {};
    fakes.checker.run.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          endCheck = () => resolve({ ranAt: '', ms: 0, problems: [], dropped: 0 });
        }),
    );

    await api('/api/pr/acme/greet/7/tour', { method: 'POST' });
    await flush();
    expect(fakes.checker.run).toHaveBeenCalledTimes(1);

    // A rebuild while the first check runs: its check waits, it does not run alongside.
    await api('/api/pr/acme/greet/7/tour', { method: 'POST' });
    await flush();
    expect(fakes.checker.run).toHaveBeenCalledTimes(1);

    endCheck();
    await flush();
    expect(fakes.checker.run).toHaveBeenCalledTimes(2);
    expect(fakes.jobs.get('acme/greet#7:check')?.state).toBe('running');
  });

  it('a rebuild while a manual check runs starts one more check, even with the switch off', async () => {
    fakes.store.saveTour(greetTour());
    let endCheck = () => {};
    fakes.checker.run.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          endCheck = () => resolve({ ranAt: '', ms: 0, problems: [], dropped: 0 });
        }),
    );

    await api('/api/pr/acme/greet/7/problems/claude', { method: 'POST' });
    await api('/api/pr/acme/greet/7/tour', { method: 'POST' });
    await flush();
    expect(fakes.checker.run).toHaveBeenCalledTimes(1);
    expect(fakes.jobs.get('acme/greet#7')?.log).toContain(
      "Claude's check will start when the running one ends",
    );

    // The running check drops its result, as the tour changed: one more check runs for it.
    endCheck();
    await flush();
    await flush();
    expect(fakes.checker.run).toHaveBeenCalledTimes(2);
  });

  it('the build log says when it starts the check', async () => {
    fakes.store.setRepoSettings('acme/greet', { claudeCheck: true });

    await api('/api/pr/acme/greet/7/tour', { method: 'POST' });
    await flush();

    const log = fakes.jobs.get('acme/greet#7')?.log ?? [];
    expect(log).toContain("Starting Claude's check for possible problems");
    expect(log).not.toContain("Claude's check will start when the running one ends");
  });

  it('several requests while a check runs start only one more check', async () => {
    fakes.store.saveTour(greetTour());
    fakes.store.setRepoSettings('acme/greet', { claudeCheck: true });
    let failCheck = () => {};
    fakes.checker.run.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failCheck = () => reject(new Error('boom'));
        }),
    );
    captureErrorLog();

    await api('/api/pr/acme/greet/7/problems/claude', { method: 'POST' });
    await api('/api/pr/acme/greet/7/problems/claude', { method: 'POST' });
    await api('/api/pr/acme/greet/7/tour', { method: 'POST' });
    await flush();
    expect(fakes.checker.run).toHaveBeenCalledTimes(1);

    // The follow-up also starts when the running check fails.
    failCheck();
    await flush();
    await flush();
    expect(fakes.checker.run).toHaveBeenCalledTimes(2);
  });

  it('a POST while a check runs starts no more checks', async () => {
    fakes.store.saveTour(greetTour());
    let endCheck = () => {};
    fakes.checker.run.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          endCheck = () => resolve({ ranAt: '', ms: 0, problems: [], dropped: 0 });
        }),
    );

    await api('/api/pr/acme/greet/7/problems/claude', { method: 'POST' });
    const second = await api('/api/pr/acme/greet/7/problems/claude', { method: 'POST' });
    expect(second.status).toBe(202);
    expect((await json<{ job: Job }>(second)).job.state).toBe('running');

    endCheck();
    await flush();
    await flush();
    expect(fakes.checker.run).toHaveBeenCalledTimes(1);
    expect(fakes.jobs.get('acme/greet#7:check')?.state).toBe('done');
  });

  it('failed job shows error', async () => {
    captureErrorLog();
    fakes.builder.build.mockRejectedValue(new TourBuildError('bad json', 'raw output excerpt'));

    await api('/api/pr/acme/greet/7/tour', { method: 'POST' });
    await flush();
    const body = await json<PrResponse>(await api('/api/pr/acme/greet/7'));

    expect(body.job?.state).toBe('failed');
    expect(body.job?.error).toContain('bad json');
    expect(body.job?.error).not.toContain('raw output excerpt');
  });

  it('failed job from a git failure shows a short message', async () => {
    captureErrorLog();
    fakes.builder.build.mockRejectedValue(
      new CommandError('git', ['-c', 'core.quotepath=off', 'fetch', 'origin'], {
        stdout: '',
        stderr: 'fatal: could not read from remote repository\n\nPlease make sure...',
        code: 128,
      }),
    );

    await api('/api/pr/acme/greet/7/tour', { method: 'POST' });
    await flush();
    const body = await json<PrResponse>(await api('/api/pr/acme/greet/7'));

    expect(body.job?.error).toBe('git failed: fatal: could not read from remote repository');
  });
});

describe('GET /api/pr/:owner/:name/:pr/file', () => {
  beforeEach(() => fakes.store.saveTour(greetTour()));

  it.each([
    ['head', HEAD],
    ['base', BASE],
  ])('file at the tour %s sha', async (_, sha) => {
    const res = await api(`/api/pr/acme/greet/7/file?sha=${sha}&path=src/greet.js`);

    expect(await res.json()).toEqual({ text: 'file text\n' });
    expect(fakes.repos.fileAt).toHaveBeenCalledWith('acme/greet', sha, 'src/greet.js');
  });

  it('missing file is text null', async () => {
    fakes.repos.fileAt.mockResolvedValue(null);

    const res = await api(`/api/pr/acme/greet/7/file?sha=${HEAD}&path=gone.js`);

    expect(await res.json()).toEqual({ text: null });
  });

  it('a sha that is not the tour base or head is 400', async () => {
    const res = await api(`/api/pr/acme/greet/7/file?sha=${NEWER_HEAD}&path=greet.js`);

    expect(res.status).toBe(400);
    expect(fakes.repos.fileAt).not.toHaveBeenCalled();
  });

  it.each(['../secret', 'src/../../secret', '/etc/passwd', '', 'src//a.js'])(
    'path %j is 400',
    async (path) => {
      const res = await api(
        `/api/pr/acme/greet/7/file?sha=${HEAD}&path=${encodeURIComponent(path)}`,
      );

      expect(res.status).toBe(400);
      expect(fakes.repos.fileAt).not.toHaveBeenCalled();
    },
  );

  it('file of a PR without a tour is 404', async () => {
    const res = await api(`/api/pr/acme/greet/8/file?sha=${HEAD}&path=greet.js`);

    expect(res.status).toBe(404);
  });
});

describe('GET /api/pr/:owner/:name/:pr/diff', () => {
  beforeEach(() => fakes.store.saveTour(greetTour()));

  it('diff of one file at the tour base and head', async () => {
    const res = await api('/api/pr/acme/greet/7/diff?file=greet.js');

    const file = await json<FileDiff>(res);
    expect(file).toEqual(parseDiff(DIFF).find((f) => f.path === 'greet.js'));
    expect(fakes.repos.diffText).toHaveBeenCalledWith('acme/greet', BASE, HEAD);
  });

  it('a file not in the diff is 404', async () => {
    const res = await api('/api/pr/acme/greet/7/diff?file=other.js');

    expect(res.status).toBe(404);
  });

  it('missing file param is 400', async () => {
    const res = await api('/api/pr/acme/greet/7/diff');

    expect(res.status).toBe(400);
  });
});

describe('GET /api/pr/:owner/:name/:pr/since', () => {
  /** The head of the last review: a push before the tour's head. */
  const POINT_HEAD = 'd'.repeat(40);

  beforeEach(() => fakes.store.saveTour(greetTour()));

  /** At the review point the PR changed nothing yet, so all of the tour's diff is new. */
  function reviewedBefore() {
    fakes.store.saveReviewPoint('acme/greet', 7, { headSha: POINT_HEAD, baseSha: BASE });
    fakes.repos.diffText.mockImplementation((_repo, _base, head) =>
      Promise.resolve(head === POINT_HEAD ? '' : DIFF),
    );
    fakes.repos.diffHeads.mockResolvedValue(DIFF);
  }

  const since = async () => json<SinceReview>(await api('/api/pr/acme/greet/7/since'));

  it('is none without a review point', async () => {
    expect(await since()).toEqual({ state: 'none' });
    expect(fakes.repos.diffHeads).not.toHaveBeenCalled();
  });

  it('is none when the review point is the tour head', async () => {
    fakes.store.saveReviewPoint('acme/greet', 7, { headSha: HEAD, baseSha: BASE });

    expect(await since()).toEqual({ state: 'none' });
    expect(fakes.repos.diffHeads).not.toHaveBeenCalled();
  });

  it('is none when the PR head moved past the tour', async () => {
    reviewedBefore();
    fakes.github.pr.mockResolvedValue(summary('acme/greet', 7, { headSha: NEWER_HEAD }));

    expect(await since()).toEqual({ state: 'none' });
    expect(fakes.github.pr).toHaveBeenCalledWith('acme/greet', 7);
    expect(fakes.repos.diffHeads).not.toHaveBeenCalled();
  });

  it('is ready with the new lines per home', async () => {
    reviewedBefore();
    const point = fakes.store.reviewPoint('acme/greet', 7);
    const want = compareSince(greetTour(), [], parseDiff(DIFF), parseDiff(DIFF));
    expect(Object.keys(want.homes).length).toBeGreaterThan(0);

    expect(await since()).toEqual({
      state: 'ready',
      from: point,
      homes: want.homes,
      undoneElsewhere: want.undoneElsewhere,
    });
    expect(fakes.repos.diffText).toHaveBeenCalledWith('acme/greet', BASE, POINT_HEAD);
    expect(fakes.repos.diffText).toHaveBeenCalledWith('acme/greet', BASE, HEAD);
    expect(fakes.repos.diffHeads).toHaveBeenCalledWith('acme/greet', POINT_HEAD, HEAD);
  });

  it('keeps a ready answer for the same tour and point', async () => {
    reviewedBefore();

    const first = await since();
    const second = await since();

    expect(second).toEqual(first);
    expect(fakes.repos.diffHeads).toHaveBeenCalledTimes(1);
  });

  it('answers anew for a rebuilt tour on the same head', async () => {
    reviewedBefore();
    const first = await since();
    // A rebuild on the same head: a new tour whose home holds only the deleted lines.
    const rebuilt = greetTour();
    rebuilt.createdAt = '2026-10-29T12:00:00.000Z';
    rebuilt.other[0]!.items[0]!.homes = [{ file: 'greet.js', side: 'old', start: 2, end: 3 }];
    fakes.store.saveTour(rebuilt);
    const want = compareSince(rebuilt, [], parseDiff(DIFF), parseDiff(DIFF));
    expect(want.homes).not.toEqual(first.state === 'ready' && first.homes);

    expect(await since()).toEqual({
      state: 'ready',
      from: fakes.store.reviewPoint('acme/greet', 7),
      homes: want.homes,
      undoneElsewhere: want.undoneElsewhere,
    });
  });

  it('is failed with a short reason when git cannot find the review commit', async () => {
    const log = captureErrorLog();
    reviewedBefore();
    fakes.repos.diffHeads.mockRejectedValue(
      new CommandError('git', ['diff', POINT_HEAD, HEAD], {
        code: 128,
        stdout: '',
        stderr: `fatal: bad object ${POINT_HEAD}\n`,
      }),
    );

    expect(await since()).toEqual({
      state: 'failed',
      from: fakes.store.reviewPoint('acme/greet', 7),
      reason: 'The commit of your last review is no longer available.',
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('bad object'));
  });

  it('without a tour is 404', async () => {
    fakes.store.close();
    fakes.store = new Store(':memory:');
    app = makeApp();

    const res = await api('/api/pr/acme/greet/7/since');

    expect(res.status).toBe(404);
  });
});

describe('POST /api/pr/:owner/:name/:pr/seen', () => {
  beforeEach(() => fakes.store.saveTour(greetTour()));

  it('seen stores the mark', async () => {
    const hash = 'd'.repeat(40);

    const res = await api('/api/pr/acme/greet/7/seen', {
      method: 'POST',
      body: { homeId: 'o1.1', contentHash: hash },
    });

    expect(res.status).toBe(204);
    expect(fakes.store.seen('acme/greet', 7)).toEqual({ 'o1.1': hash });
  });

  it('seen of a home that is not in the tour is 400', async () => {
    const res = await api('/api/pr/acme/greet/7/seen', {
      method: 'POST',
      body: { homeId: 'F9.S9', contentHash: 'd'.repeat(40) },
    });

    expect(res.status).toBe(400);
    expect(fakes.store.seenCount('acme/greet', 7)).toBe(0);
  });

  it('seen of a PR without a tour is 404', async () => {
    const res = await api('/api/pr/acme/greet/8/seen', {
      method: 'POST',
      body: { homeId: 'o1.1', contentHash: 'd'.repeat(40) },
    });

    expect(res.status).toBe(404);
    expect(fakes.store.seenCount('acme/greet', 8)).toBe(0);
  });

  it.each([
    ['missing contentHash', { homeId: 'o1.1' }],
    ['empty homeId', { homeId: '', contentHash: 'd'.repeat(40) }],
    ['contentHash not a sha1', { homeId: 'o1.1', contentHash: 'nope' }],
  ])('seen with %s is 400', async (_, body) => {
    const res = await api('/api/pr/acme/greet/7/seen', { method: 'POST', body });

    expect(res.status).toBe(400);
    expect(fakes.store.seenCount('acme/greet', 7)).toBe(0);
  });

  it('seen with a body that is not JSON is 400', async () => {
    const res = await app.request('/api/pr/acme/greet/7/seen', {
      method: 'POST',
      headers: { Host: HOST, 'X-PR-Tour': '1', 'Content-Type': 'application/json' },
      body: '{not json',
    });

    expect(res.status).toBe(400);
  });
});

describe('/api/repo/:owner/:name/settings', () => {
  it('GET and PUT repo settings', async () => {
    const before = await api('/api/repo/acme/loans/settings');
    expect(before.status).toBe(200);
    expect(await json(before)).toEqual({ claudeCheck: false });

    const put = await api('/api/repo/Acme/Loans/settings', {
      method: 'PUT',
      body: { claudeCheck: true },
    });
    expect(put.status).toBe(204);
    expect(fakes.store.repoSettings('acme/loans')).toEqual({ claudeCheck: true });

    const after = await api('/api/repo/acme/loans/settings');
    expect(await json(after)).toEqual({ claudeCheck: true });
  });

  it('PUT rejects a bad body', async () => {
    for (const body of [{}, { claudeCheck: 'yes' }, { claudeCheck: 1 }, null]) {
      const res = await api('/api/repo/acme/loans/settings', { method: 'PUT', body });
      expect(res.status).toBe(400);
    }
    const notJson = await app.request('/api/repo/acme/loans/settings', {
      method: 'PUT',
      headers: { Host: HOST, 'X-PR-Tour': '1', 'Content-Type': 'application/json' },
      body: '{not json',
    });
    expect(notJson.status).toBe(400);
    expect(fakes.store.repoSettings('acme/loans')).toEqual({ claudeCheck: false });
  });

  it('PUT without the X-PR-Tour header is refused', async () => {
    const res = await app.request('/api/repo/acme/loans/settings', {
      method: 'PUT',
      headers: { Host: HOST, 'Content-Type': 'application/json' },
      body: JSON.stringify({ claudeCheck: true }),
    });
    expect(res.status).toBe(403);
    expect(fakes.store.repoSettings('acme/loans')).toEqual({ claudeCheck: false });
  });

  it('a bad repo name in the URL is 400', async () => {
    expect((await api('/api/repo/acme/.../settings')).status).toBe(400);
    expect((await api('/api/repo/acme/bad%20name/settings')).status).toBe(400);
  });
});

describe('web app', () => {
  let webDir: string;

  beforeEach(() => {
    webDir = mkdtempSync(join(tmpdir(), 'pr-tour-web-'));
    mkdirSync(join(webDir, 'assets'));
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>pr-tour</title>');
    writeFileSync(join(webDir, 'assets', 'app.js'), 'console.log("app")');
    app = makeApp({ webDir });
  });

  afterEach(() => rmSync(webDir, { recursive: true, force: true }));

  it('serves built files', async () => {
    const res = await api('/assets/app.js');

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('console.log("app")');
  });

  it('serves index.html for app routes', async () => {
    const res = await api('/pr/acme/greet/7');

    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<title>pr-tour</title>');
  });

  it('unknown /api route is a JSON 404, not the app', async () => {
    const res = await api('/api/nope');

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('the app cannot be framed', async () => {
    const res = await api('/');

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
    expect(res.headers.get('Content-Security-Policy')).toBe("frame-ancestors 'none'");
  });

  it('web files are guarded too', async () => {
    const res = await app.request('/', { headers: { Host: `evil.example:${PORT}` } });

    expect(res.status).toBe(403);
  });
});
