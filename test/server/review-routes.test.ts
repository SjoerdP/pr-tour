import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createApp } from '../../src/server/app.js';
import { finishTour, TourBuildError, type TourBuilder } from '../../src/server/build.js';
import type { ClaudeChecker } from '../../src/server/claude-check.js';
import { parseDiff } from '../../src/server/diff.js';
import { CommandError } from '../../src/server/exec.js';
import type { GitHub } from '../../src/server/github.js';
import { GraphqlError } from '../../src/server/graphql.js';
import { Jobs } from '../../src/server/jobs.js';
import type { RepoManager } from '../../src/server/repo.js';
import type { CheckRunNode, ProblemsGitHub } from '../../src/server/problems-github.js';
import { ReviewSubmitError, type ReviewGitHub } from '../../src/server/review-github.js';
import { Store } from '../../src/server/store.js';
import type { Job, PrSummary, ProblemsResponse } from '../../src/shared/api.js';
import { CLAUDE_SOURCE, type Problem } from '../../src/shared/problems.js';
import type { CiStatus, Draft, ReviewResponse, ReviewThread } from '../../src/shared/review.js';
import type { Tour } from '../../src/shared/tour.js';

const PORT = 4317;
const HOST = `localhost:${PORT}`;
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const OLD_HEAD = 'c'.repeat(40);
const URL_BASE = '/api/pr/acme/greet/7';

const fixture = (name: string) =>
  readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');

// modified.diff: greet.js deletes old 2-3 and adds new 2-4, in one hunk over new 1-7.
const DIFF = fixture('modified.diff');

/** The head (or base) file: line n reads `<side> line n`, 15 lines. */
function fileText(side: string): string {
  return Array.from({ length: 15 }, (_, i) => `${side} line ${i + 1}\n`).join('');
}

function greetTour(diff = DIFF, file = 'greet.js'): Tour {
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
          items: [{ file, title: 'Change', homes: [] }],
        },
      ],
    },
    {
      repo: 'acme/greet',
      pr: 7,
      baseSha: BASE,
      headSha: HEAD,
      source: 'inferred',
      createdAt: '2026-10-28T12:00:00.000Z',
    },
    parseDiff(diff),
  );
}

const CI: CiStatus = { state: 'failure', failing: { name: 'test', url: 'https://ci/1' } };

const THREAD: ReviewThread = {
  id: 'T1',
  path: 'greet.js',
  side: 'new',
  line: 2,
  startLine: null,
  outdated: false,
  resolved: false,
  bot: false,
  comments: [],
};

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

/** reviewState answers as for a PR by someone else, unless `viewerIsAuthor`. */
function reviewState(viewerIsAuthor = false) {
  fakes.review.reviewState.mockResolvedValue({
    prId: 'PR_7',
    viewerIsAuthor,
    threads: [THREAD],
    ci: CI,
  });
}

beforeEach(() => {
  fakes = {
    github: { inbox: vi.fn<GitHub['inbox']>(), pr: vi.fn<GitHub['pr']>() },
    repos: {
      fileAt: vi
        .fn<RepoManager['fileAt']>()
        .mockImplementation((_repo, sha) =>
          Promise.resolve(fileText(sha === HEAD ? 'new' : 'old')),
        ),
      diffText: vi.fn<RepoManager['diffText']>().mockResolvedValue(DIFF),
      diffHeads: vi.fn<RepoManager['diffHeads']>().mockResolvedValue(''),
    },
    builder: { build: vi.fn<TourBuilder['build']>() },
    review: {
      reviewState: vi.fn<ReviewGitHub['reviewState']>(),
      submitReview: vi
        .fn<ReviewGitHub['submitReview']>()
        .mockResolvedValue({ url: 'https://github.com/acme/greet/pull/7#review-1' }),
      setResolved: vi.fn<ReviewGitHub['setResolved']>().mockResolvedValue(undefined),
    },
    problems: {
      checkRuns: vi
        .fn<ProblemsGitHub['checkRuns']>()
        .mockResolvedValue({ runs: [], pending: false }),
    },
    checker: { run: vi.fn<ClaudeChecker['run']>().mockReturnValue(new Promise(() => {})) },
    store: new Store(':memory:'),
    jobs: new Jobs(),
  };
  reviewState();
  app = createApp({ ...fakes, port: PORT });
});

afterEach(() => {
  fakes.store.close();
  vi.restoreAllMocks();
});

function api(path: string, init: { method?: string; body?: unknown } = {}) {
  const method = init.method ?? 'GET';
  const headers: Record<string, string> = { Host: HOST };
  if (method !== 'GET') headers['X-PR-Tour'] = '1';
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  return app.request(`${URL_BASE}${path}`, {
    method,
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

function captureErrorLog() {
  return vi.spyOn(console, 'error').mockImplementation(() => {});
}

function addReply(body = 'reply', threadId = 'T1'): Draft {
  return fakes.store.addDraft('acme/greet', 7, { kind: 'reply', threadId, body });
}

describe('GET /review', () => {
  it('GET review returns threads, drafts, ci', async () => {
    fakes.store.saveTour(greetTour());
    const draft = addReply();

    const res = await api('/review');

    expect(res.status).toBe(200);
    expect(await json<ReviewResponse>(res)).toEqual({
      viewerIsAuthor: false,
      headSha: HEAD,
      threads: [THREAD],
      drafts: [draft],
      ci: CI,
    });
    expect(fakes.review.reviewState).toHaveBeenCalledWith('acme/greet', 7);
  });

  it('GET review without a tour has headSha null', async () => {
    const res = await api('/review');
    expect((await json<ReviewResponse>(res)).headSha).toBeNull();
  });

  it('a GraphQL failure is 502 with a short message', async () => {
    const log = captureErrorLog();
    fakes.review.reviewState.mockRejectedValue(new GraphqlError('Something went wrong'));

    const res = await api('/review');

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Something went wrong' });
    expect(log).toHaveBeenCalled();
  });

  it('a gh failure is 502 with the short message', async () => {
    captureErrorLog();
    fakes.review.reviewState.mockRejectedValue(
      new CommandError('gh', ['api', 'graphql', '-f', 'query=secret'], {
        stdout: '',
        stderr: 'HTTP 401: Bad credentials',
        code: 1,
      }),
    );

    const res = await api('/review');

    expect(res.status).toBe(502);
    const { error } = await json<{ error: string }>(res);
    expect(error).toContain('Bad credentials');
    expect(error).not.toContain('query=secret');
  });
});

describe('POST /drafts', () => {
  beforeEach(() => fakes.store.saveTour(greetTour()));

  it('POST draft computes placement, quote and headSha server-side', async () => {
    const res = await api('/drafts', {
      method: 'POST',
      body: {
        kind: 'comment',
        path: 'greet.js',
        side: 'new',
        startLine: 2,
        endLine: 4,
        headSha: HEAD,
        body: 'hi',
      },
    });

    expect(res.status).toBe(201);
    const draft = await json<Draft>(res);
    expect(draft).toMatchObject({
      kind: 'comment',
      path: 'greet.js',
      side: 'new',
      startLine: 2,
      endLine: 4,
      placement: 'line',
      quote: 'new line 2\nnew line 3\nnew line 4',
      headSha: HEAD,
      body: 'hi',
    });
    expect(fakes.store.drafts('acme/greet', 7)).toEqual([draft]);
    expect(fakes.repos.fileAt).toHaveBeenCalledWith('acme/greet', HEAD, 'greet.js');
  });

  it('a comment outside the hunks is file-level and quotes at most 10 lines', async () => {
    const res = await api('/drafts', {
      method: 'POST',
      body: {
        kind: 'comment',
        path: 'greet.js',
        side: 'new',
        startLine: 3,
        endLine: 14,
        headSha: HEAD,
        body: 'x',
      },
    });

    const draft = await json<Draft>(res);
    const quoted = Array.from({ length: 10 }, (_, i) => `new line ${i + 3}`).join('\n');
    expect(draft).toMatchObject({ placement: 'file', quote: `${quoted}\n…` });
  });

  it('an old-side comment reads the base file', async () => {
    const res = await api('/drafts', {
      method: 'POST',
      body: {
        kind: 'comment',
        path: 'greet.js',
        side: 'old',
        startLine: 2,
        endLine: 3,
        headSha: HEAD,
        body: 'x',
      },
    });

    expect(await json<Draft>(res)).toMatchObject({
      placement: 'line',
      side: 'old',
      quote: 'old line 2\nold line 3',
    });
    expect(fakes.repos.fileAt).toHaveBeenCalledWith('acme/greet', BASE, 'greet.js');
  });

  it('a comment on the old side of a renamed file reads the old path and keeps the new path', async () => {
    const diff = fixture('renamed.diff');
    const file = parseDiff(diff)[0]!;
    fakes.repos.diffText.mockResolvedValue(diff);
    fakes.store.saveTour(greetTour(diff, file.path));

    const res = await api('/drafts', {
      method: 'POST',
      body: {
        kind: 'comment',
        path: file.path,
        side: 'old',
        startLine: 1,
        endLine: 1,
        headSha: HEAD,
        body: 'x',
      },
    });

    expect(res.status).toBe(201);
    expect(await json<Draft>(res)).toMatchObject({ path: file.path });
    expect(fakes.repos.fileAt).toHaveBeenCalledWith('acme/greet', BASE, file.oldPath);
  });

  it.each([
    ['added.diff', 'old'],
    ['deleted.diff', 'new'],
  ])('a comment on the missing side of a file in %s is 400', async (name, side) => {
    const diff = fixture(name);
    const file = parseDiff(diff)[0]!;
    fakes.repos.diffText.mockResolvedValue(diff);
    fakes.store.saveTour(greetTour(diff, file.path));

    const res = await api('/drafts', {
      method: 'POST',
      body: {
        kind: 'comment',
        path: file.path,
        side,
        startLine: 1,
        endLine: 1,
        headSha: HEAD,
        body: 'x',
      },
    });

    expect(res.status).toBe(400);
    expect(fakes.store.draftCount('acme/greet', 7)).toBe(0);
  });

  it('a comment on a file not in the tour is 404', async () => {
    const res = await api('/drafts', {
      method: 'POST',
      body: {
        kind: 'comment',
        path: 'other.js',
        side: 'new',
        startLine: 1,
        endLine: 1,
        headSha: HEAD,
        body: 'x',
      },
    });
    expect(res.status).toBe(404);
  });

  it('a comment past the end of the file is 400', async () => {
    const res = await api('/drafts', {
      method: 'POST',
      body: {
        kind: 'comment',
        path: 'greet.js',
        side: 'new',
        startLine: 15,
        endLine: 16,
        headSha: HEAD,
        body: 'x',
      },
    });
    expect(res.status).toBe(400);
  });

  it('a comment without a tour is 404', async () => {
    fakes.store.close();
    fakes.store = new Store(':memory:');
    app = createApp({ ...fakes, port: PORT });

    const res = await api('/drafts', {
      method: 'POST',
      body: {
        kind: 'comment',
        path: 'greet.js',
        side: 'new',
        startLine: 2,
        endLine: 2,
        headSha: HEAD,
        body: 'x',
      },
    });
    expect(res.status).toBe(404);
  });

  it('a reply needs no tour and is stored as sent', async () => {
    const res = await api('/drafts', {
      method: 'POST',
      body: { kind: 'reply', threadId: 'T1', body: 'agreed' },
    });

    expect(res.status).toBe(201);
    expect(await json<Draft>(res)).toMatchObject({ kind: 'reply', threadId: 'T1', body: 'agreed' });
    expect(fakes.repos.diffText).not.toHaveBeenCalled();
  });

  it.each([
    { kind: 'reply', threadId: '', body: 'x' },
    { kind: 'reply', threadId: 'T1', body: '' },
    { kind: 'comment', path: 'greet.js', side: 'new', startLine: 3, endLine: 2, body: 'x' },
    { kind: 'other' },
  ])('an invalid draft %j is 400', async (body) => {
    const res = await api('/drafts', { method: 'POST', body });
    expect(res.status).toBe(400);
  });
});

describe('POST /drafts on a replaced tour', () => {
  beforeEach(() => fakes.store.saveTour(greetTour()));

  it('a comment made on another head than the stored tour is 409, nothing stored or read', async () => {
    const res = await api('/drafts', {
      method: 'POST',
      body: {
        kind: 'comment',
        path: 'greet.js',
        side: 'new',
        startLine: 2,
        endLine: 2,
        headSha: OLD_HEAD,
        body: 'x',
      },
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'The tour changed. Reload the page.' });
    expect(fakes.store.draftCount('acme/greet', 7)).toBe(0);
    expect(fakes.repos.diffText).not.toHaveBeenCalled();
    expect(fakes.review.reviewState).not.toHaveBeenCalled();
  });

  it('a comment without headSha is 400', async () => {
    const res = await api('/drafts', {
      method: 'POST',
      body: { kind: 'comment', path: 'greet.js', side: 'new', startLine: 2, endLine: 2, body: 'x' },
    });
    expect(res.status).toBe(400);
  });
});

describe('PATCH and DELETE /drafts/:id', () => {
  it('PATCH changes the body', async () => {
    const draft = addReply('old');

    const res = await api(`/drafts/${draft.id}`, { method: 'PATCH', body: { body: 'new' } });

    expect(res.status).toBe(200);
    expect(await json<Draft>(res)).toMatchObject({ id: draft.id, body: 'new' });
    expect(fakes.store.drafts('acme/greet', 7)[0]).toMatchObject({ body: 'new' });
  });

  it("PATCH of another PR's draft is 404", async () => {
    const other = fakes.store.addDraft('acme/greet', 8, {
      kind: 'reply',
      threadId: 'T',
      body: 'a',
    });

    const res = await api(`/drafts/${other.id}`, { method: 'PATCH', body: { body: 'new' } });

    expect(res.status).toBe(404);
    expect(fakes.store.drafts('acme/greet', 8)[0]).toMatchObject({ body: 'a' });
  });

  it('PATCH with an empty body is 400', async () => {
    const draft = addReply();
    const res = await api(`/drafts/${draft.id}`, { method: 'PATCH', body: { body: '' } });
    expect(res.status).toBe(400);
  });

  it("DELETE of another PR's draft leaves it", async () => {
    const other = fakes.store.addDraft('acme/greet', 8, {
      kind: 'reply',
      threadId: 'T',
      body: 'a',
    });

    const res = await api(`/drafts/${other.id}`, { method: 'DELETE' });

    expect(res.status).toBe(204);
    expect(fakes.store.drafts('acme/greet', 8)).toEqual([other]);
  });

  it('DELETE removes the draft', async () => {
    const draft = addReply();

    const res = await api(`/drafts/${draft.id}`, { method: 'DELETE' });

    expect(res.status).toBe(204);
    expect(fakes.store.draftCount('acme/greet', 7)).toBe(0);
  });

  it.each(['abc', '0', '1.5'])('a draft id %s is 400', async (id) => {
    const res = await api(`/drafts/${id}`, { method: 'DELETE' });
    expect(res.status).toBe(400);
  });
});

describe('POST /review/submit', () => {
  beforeEach(() => fakes.store.saveTour(greetTour()));

  it('submit own PR with APPROVE → 400', async () => {
    reviewState(true);
    addReply();

    const res = await api('/review/submit', {
      method: 'POST',
      body: { event: 'APPROVE', body: 'lgtm', headSha: HEAD },
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "You can't approve or request changes on your own PR.",
    });
    expect(fakes.review.submitReview).not.toHaveBeenCalled();
  });

  it('submit own PR with COMMENT is allowed', async () => {
    reviewState(true);

    const res = await api('/review/submit', {
      method: 'POST',
      body: { event: 'COMMENT', body: 'note', headSha: HEAD },
    });

    expect(res.status).toBe(200);
  });

  it('submit with nothing → 400', async () => {
    const res = await api('/review/submit', {
      method: 'POST',
      body: { event: 'COMMENT', body: '', headSha: HEAD },
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Nothing to send.' });
    expect(fakes.review.submitReview).not.toHaveBeenCalled();
  });

  it('an APPROVE with no body and no drafts is sent', async () => {
    const res = await api('/review/submit', {
      method: 'POST',
      body: { event: 'APPROVE', body: '', headSha: HEAD },
    });
    expect(res.status).toBe(200);
  });

  it('submit uses tour headSha and clears only submitted drafts', async () => {
    const sent = addReply('first');
    let late: Draft | undefined;
    fakes.review.submitReview.mockImplementation(() => {
      // A draft added while the review is being sent stays for the next review.
      late = addReply('late');
      return Promise.resolve({ url: 'https://github.com/acme/greet/pull/7#review-1' });
    });

    const res = await api('/review/submit', {
      method: 'POST',
      body: { event: 'REQUEST_CHANGES', body: 'please fix', headSha: HEAD },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      url: 'https://github.com/acme/greet/pull/7#review-1',
      sent: [sent.id],
    });
    expect(fakes.review.submitReview).toHaveBeenCalledWith({
      prId: 'PR_7',
      commitOid: HEAD,
      event: 'REQUEST_CHANGES',
      body: 'please fix',
      drafts: [sent],
    });
    expect(fakes.store.drafts('acme/greet', 7)).toEqual([late]);
  });

  it('a sent review saves a review point at the tour head', async () => {
    addReply();

    const res = await api('/review/submit', {
      method: 'POST',
      body: { event: 'COMMENT', body: '', headSha: HEAD },
    });

    expect(res.status).toBe(200);
    expect(fakes.store.reviewPoint('acme/greet', 7)).toMatchObject({
      kind: 'review',
      headSha: HEAD,
      baseSha: BASE,
    });
  });

  it('submit failure → 502 with failedDraftId, drafts kept', async () => {
    captureErrorLog();
    const draft = addReply();
    fakes.review.submitReview.mockRejectedValue(
      new ReviewSubmitError('Line is outside the diff', draft.id),
    );

    const res = await api('/review/submit', {
      method: 'POST',
      body: { event: 'COMMENT', body: '', headSha: HEAD },
    });

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: 'Line is outside the diff',
      failedDraftId: draft.id,
    });
    expect(fakes.store.drafts('acme/greet', 7)).toEqual([draft]);
    expect(fakes.store.reviewPoint('acme/greet', 7)).toBeNull();
  });

  it('a second submit while one is being sent is 409, and the lock is released after', async () => {
    addReply();
    let release!: () => void;
    fakes.review.submitReview.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ url: 'https://github.com/acme/greet/pull/7#review-1' });
        }),
    );
    const submit = () =>
      api('/review/submit', {
        method: 'POST',
        body: { event: 'COMMENT', body: 'x', headSha: HEAD },
      });

    const first = submit();
    await vi.waitFor(() => expect(fakes.review.submitReview).toHaveBeenCalledTimes(1));
    const second = await submit();
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: 'A review is already being sent.' });

    release();
    expect((await first).status).toBe(200);
    expect((await submit()).status).toBe(200);
    expect(fakes.review.submitReview).toHaveBeenCalledTimes(2);
  });

  it('the submit lock is released after a ReviewSubmitError', async () => {
    captureErrorLog();
    const draft = addReply();
    fakes.review.submitReview.mockRejectedValueOnce(new ReviewSubmitError('refused', draft.id));
    const submit = () =>
      api('/review/submit', {
        method: 'POST',
        body: { event: 'COMMENT', body: '', headSha: HEAD },
      });

    expect((await submit()).status).toBe(502);
    expect((await submit()).status).toBe(200);
  });

  it('a submit of the same PR spelled in another case is locked too', async () => {
    let release!: () => void;
    fakes.review.submitReview.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ url: 'u' });
        }),
    );
    const first = api('/review/submit', {
      method: 'POST',
      body: { event: 'COMMENT', body: 'x', headSha: HEAD },
    });
    await vi.waitFor(() => expect(fakes.review.submitReview).toHaveBeenCalledTimes(1));

    const second = await app.request('/api/pr/Acme/Greet/7/review/submit', {
      method: 'POST',
      headers: { Host: HOST, 'X-PR-Tour': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'COMMENT', body: 'x', headSha: HEAD }),
    });
    expect(second.status).toBe(409);
    release();
    await first;
  });

  it('a submit failing before GitHub is reached also releases the lock', async () => {
    captureErrorLog();
    fakes.review.reviewState.mockRejectedValueOnce(new GraphqlError('down'));
    const submit = () =>
      api('/review/submit', {
        method: 'POST',
        body: { event: 'COMMENT', body: 'x', headSha: HEAD },
      });

    expect((await submit()).status).toBe(502);
    expect((await submit()).status).toBe(200);
  });

  it('submit without a tour is 404', async () => {
    fakes.store.close();
    fakes.store = new Store(':memory:');
    app = createApp({ ...fakes, port: PORT });

    const res = await api('/review/submit', {
      method: 'POST',
      body: { event: 'COMMENT', body: 'x', headSha: HEAD },
    });

    expect(res.status).toBe(404);
  });

  it('submit with an unknown event is 400', async () => {
    const res = await api('/review/submit', {
      method: 'POST',
      body: { event: 'MERGE', body: 'x', headSha: HEAD },
    });
    expect(res.status).toBe(400);
  });

  it(`a draft made on an older head is submitted against the tour's head`, async () => {
    const draft = fakes.store.addDraft('acme/greet', 7, {
      kind: 'comment',
      path: 'greet.js',
      side: 'new',
      startLine: 2,
      endLine: 2,
      placement: 'line',
      quote: 'x',
      headSha: OLD_HEAD,
      body: 'b',
    });

    await api('/review/submit', {
      method: 'POST',
      body: { event: 'COMMENT', body: '', headSha: HEAD },
    });

    expect(fakes.review.submitReview).toHaveBeenCalledWith(
      expect.objectContaining({ commitOid: HEAD, drafts: [draft] }),
    );
  });
});

describe('POST /reviewed', () => {
  it('saves a review point at the tour head and base', async () => {
    fakes.store.saveTour(greetTour());

    const res = await api('/reviewed', { method: 'POST', body: { headSha: HEAD } });

    expect(res.status).toBe(204);
    expect(fakes.store.reviewPoint('acme/greet', 7)).toMatchObject({
      kind: 'review',
      headSha: HEAD,
      baseSha: BASE,
    });
  });

  it('a mark made on another head than the stored tour is 409 and saves nothing', async () => {
    fakes.store.saveTour(greetTour());

    const res = await api('/reviewed', { method: 'POST', body: { headSha: OLD_HEAD } });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'The tour changed. Reload the page.' });
    expect(fakes.store.reviewPoint('acme/greet', 7)).toBeNull();
  });

  it('without a tour is 404', async () => {
    const res = await api('/reviewed', { method: 'POST', body: { headSha: HEAD } });

    expect(res.status).toBe(404);
    expect(fakes.store.reviewPoint('acme/greet', 7)).toBeNull();
  });

  it('a body without headSha is 400', async () => {
    fakes.store.saveTour(greetTour());

    const res = await api('/reviewed', { method: 'POST', body: {} });

    expect(res.status).toBe(400);
  });
});

describe('POST /review/submit on a replaced tour', () => {
  beforeEach(() => fakes.store.saveTour(greetTour()));

  it('a submit made on another head than the stored tour is 409, before GitHub', async () => {
    const draft = addReply();

    const res = await api('/review/submit', {
      method: 'POST',
      body: { event: 'COMMENT', body: 'x', headSha: OLD_HEAD },
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'The tour changed. Reload the page.' });
    expect(fakes.review.reviewState).not.toHaveBeenCalled();
    expect(fakes.review.submitReview).not.toHaveBeenCalled();
    expect(fakes.store.drafts('acme/greet', 7)).toEqual([draft]);
  });

  it('a submit without headSha is 400', async () => {
    const res = await api('/review/submit', {
      method: 'POST',
      body: { event: 'COMMENT', body: 'x' },
    });
    expect(res.status).toBe(400);
    expect(fakes.review.submitReview).not.toHaveBeenCalled();
  });
});

describe('POST /threads/:threadId/resolve', () => {
  it('resolve', async () => {
    const res = await api('/threads/T1/resolve', { method: 'POST', body: { resolved: true } });

    expect(res.status).toBe(204);
    expect(fakes.review.setResolved).toHaveBeenCalledWith('T1', true);
  });

  it('unresolve', async () => {
    await api('/threads/T1/resolve', { method: 'POST', body: { resolved: false } });
    expect(fakes.review.setResolved).toHaveBeenCalledWith('T1', false);
  });

  it.each(['a'.repeat(101), 'T1.x', 'T%201'])('a thread id %s is 400', async (id) => {
    const res = await api(`/threads/${id}/resolve`, { method: 'POST', body: { resolved: true } });
    expect(res.status).toBe(400);
    expect(fakes.review.setResolved).not.toHaveBeenCalled();
  });

  it('a GitHub-style thread id is accepted', async () => {
    const res = await api('/threads/PRRT_kwDOA-b_12/resolve', {
      method: 'POST',
      body: { resolved: true },
    });
    expect(res.status).toBe(204);
  });

  it('a body without resolved is 400', async () => {
    const res = await api('/threads/T1/resolve', { method: 'POST', body: {} });
    expect(res.status).toBe(400);
    expect(fakes.review.setResolved).not.toHaveBeenCalled();
  });

  it('resolve without X-PR-Tour is rejected', async () => {
    const res = await app.request(`${URL_BASE}/threads/T1/resolve`, {
      method: 'POST',
      headers: { Host: HOST, 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolved: true }),
    });
    expect(res.status).toBe(403);
    expect(fakes.review.setResolved).not.toHaveBeenCalled();
  });
});

/** `acme/greet#7` as GitHub sees it now, with head `headSha`. */
function prSummary(headSha: string): PrSummary {
  return {
    repo: 'acme/greet',
    number: 7,
    title: 'Rename the greeting parts',
    author: 'alice',
    url: 'https://github.com/acme/greet/pull/7',
    additions: 3,
    deletions: 2,
    isDraft: false,
    updatedAt: '2026-10-28T12:00:00Z',
    baseSha: BASE,
    headSha,
    viewerIsAuthor: false,
  };
}

/** A lint run with a warning on line 3 of greet.js, which the PR added. */
const LINT_RUN: CheckRunNode = {
  name: 'lint',
  status: 'COMPLETED',
  conclusion: 'SUCCESS',
  detailsUrl: 'https://github.com/acme/greet/runs/1',
  summary: null,
  text: null,
  annotations: {
    nodes: [
      {
        path: 'greet.js',
        annotationLevel: 'WARNING',
        title: 'separator is never used',
        message: 'Remove it or use it.',
        location: { start: { line: 3 }, end: { line: 3 } },
      },
    ],
  },
};

describe('GET /problems', () => {
  beforeEach(() => {
    fakes.store.saveTour(greetTour());
    fakes.github.pr.mockResolvedValue(prSummary(HEAD));
  });

  it('GET problems returns CI problems for the tour head commit', async () => {
    // The PR moved on; CI is still read for the commit the tour was built from.
    fakes.github.pr.mockResolvedValue(prSummary(OLD_HEAD));
    fakes.problems.checkRuns.mockResolvedValue({ runs: [LINT_RUN], pending: false });
    fakes.store.setProblemMark('acme/greet', 7, 'PRRT_1', 'not');

    const res = await api('/problems');

    expect(res.status).toBe(200);
    expect(fakes.problems.checkRuns).toHaveBeenCalledWith('acme/greet', HEAD);
    expect(fakes.repos.diffText).toHaveBeenCalledWith('acme/greet', BASE, HEAD);
    expect(await json<ProblemsResponse>(res)).toEqual({
      problems: [
        {
          key: `ci|lint|greet.js|${createHash('sha1').update('  const separator = ": ";').digest('hex').slice(0, 16)}|separator is never used`,
          level: 'risk',
          title: 'separator is never used',
          why: 'Remove it or use it.',
          sources: ['lint'],
          at: { kind: 'line', file: 'greet.js', side: 'new', line: 3 },
          url: 'https://github.com/acme/greet/runs/1',
        },
      ],
      marks: { PRRT_1: 'not' },
      pending: false,
      outdated: true,
      error: null,
      claude: { enabled: false, state: 'not-run' },
    });
  });

  it('says when the tour is outdated', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const current = await json<ProblemsResponse>(await api('/problems'));
      expect(current.outdated).toBe(false);

      vi.advanceTimersByTime(61_000);
      fakes.github.pr.mockResolvedValue(prSummary(OLD_HEAD));
      const moved = await json<ProblemsResponse>(await api('/problems'));
      expect(moved.outdated).toBe(true);

      // Not knowing the PR's head is not a reason to fail.
      vi.advanceTimersByTime(61_000);
      captureErrorLog();
      fakes.github.pr.mockRejectedValue(new GraphqlError('Something went wrong'));
      const unknown = await api('/problems');
      expect(unknown.status).toBe(200);
      expect((await json<ProblemsResponse>(unknown)).outdated).toBe(false);

      // The failure is not cached: the next read tries again.
      fakes.github.pr.mockResolvedValue(prSummary(OLD_HEAD));
      expect((await json<ProblemsResponse>(await api('/problems'))).outdated).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caches the PR's head for 60 seconds", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await api('/problems');
      await api('/problems');
      expect(fakes.github.pr).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(61_000);
      await api('/problems');
      expect(fakes.github.pr).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a rebuilt tour is compared with the cached PR head at once', async () => {
    fakes.github.pr.mockResolvedValue(prSummary(OLD_HEAD));
    expect((await json<ProblemsResponse>(await api('/problems'))).outdated).toBe(true);

    // Rebuilt for the PR's head: no new GitHub read is needed to know it is current.
    fakes.store.saveTour({ ...greetTour(), headSha: OLD_HEAD });
    expect((await json<ProblemsResponse>(await api('/problems'))).outdated).toBe(false);
    expect(fakes.github.pr).toHaveBeenCalledTimes(1);
  });

  it('a GitHub failure is a note, not an error', async () => {
    captureErrorLog();
    fakes.problems.checkRuns.mockRejectedValue(new GraphqlError('Something went wrong'));

    const res = await api('/problems');

    expect(res.status).toBe(200);
    expect(await json<ProblemsResponse>(res)).toEqual({
      problems: [],
      marks: {},
      pending: false,
      outdated: false,
      error: 'Could not read CI results from GitHub: Something went wrong',
      claude: { enabled: false, state: 'not-run' },
    });

    // The failure is not cached: the next read tries again.
    fakes.problems.checkRuns.mockResolvedValue({ runs: [LINT_RUN], pending: false });
    const again = await json<ProblemsResponse>(await api('/problems'));
    expect(again.error).toBeNull();
    expect(again.problems).toHaveLength(1);
  });

  it('caches finished CI until restart and pending CI for 60 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      fakes.problems.checkRuns.mockResolvedValue({ runs: [], pending: true });
      expect((await json<ProblemsResponse>(await api('/problems'))).pending).toBe(true);
      await api('/problems');
      expect(fakes.problems.checkRuns).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(61_000);
      fakes.problems.checkRuns.mockResolvedValue({ runs: [LINT_RUN], pending: false });
      const done = await json<ProblemsResponse>(await api('/problems'));
      expect(done.pending).toBe(false);
      expect(done.problems).toHaveLength(1);
      expect(fakes.problems.checkRuns).toHaveBeenCalledTimes(2);

      vi.advanceTimersByTime(24 * 3600_000);
      await api('/problems');
      expect(fakes.problems.checkRuns).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a new tour for the same head places CI problems by the new tour', async () => {
    const failed: CheckRunNode = {
      ...LINT_RUN,
      name: 'test',
      conclusion: 'FAILURE',
      summary: 'FAIL TestGreet',
      annotations: { nodes: [] },
    };
    fakes.problems.checkRuns.mockResolvedValue({ runs: [failed], pending: false });
    const before = await json<ProblemsResponse>(await api('/problems'));
    expect(before.problems.map((p) => p.at)).toEqual([{ kind: 'pr' }]);

    // Rebuilt for the same head, now with a step whose test fails in CI.
    const tour = greetTour();
    fakes.store.saveTour({
      ...tour,
      flows: [
        {
          id: 'F1',
          title: 'Greet',
          entry: { kind: 'http', label: 'GET /greet' },
          steps: [
            {
              id: 'F1.S1',
              title: 'greet',
              file: 'greet.js',
              startLine: 1,
              endLine: 7,
              changed: true,
              why: 'Builds the greeting.',
              risk: 'skim',
              sideEffects: [],
              tests: [{ file: 'greet.test.js', name: 'TestGreet' }],
              calls: [],
              homes: [{ file: 'greet.js', side: 'new', start: 2, end: 4 }],
            },
          ],
        },
      ],
    });
    const after = await json<ProblemsResponse>(await api('/problems'));
    expect(after.problems.map((p) => p.at)).toEqual([{ kind: 'step', test: 'TestGreet' }]);
    // The check runs themselves came from the cache.
    expect(fakes.problems.checkRuns).toHaveBeenCalledTimes(1);
  });

  it('a failed diff read is its own note', async () => {
    captureErrorLog();
    fakes.repos.diffText.mockRejectedValue(new Error('git diff failed'));

    const res = await api('/problems');

    expect(res.status).toBe(200);
    const body = await json<ProblemsResponse>(res);
    expect(body.problems).toEqual([]);
    expect(body.error).toBe("Could not read the PR's diff: git diff failed");
  });

  it('GET problems without a tour is 404', async () => {
    fakes.store.close();
    fakes.store = new Store(':memory:');
    app = createApp({ ...fakes, port: PORT });

    const res = await api('/problems');

    expect(res.status).toBe(404);
    expect(fakes.problems.checkRuns).not.toHaveBeenCalled();
  });
});

const CLAUDE_PROBLEM: Problem = {
  key: 'claude|greet.js|0123456789abcdef|The name can be empty',
  level: 'bug',
  title: 'The name can be empty',
  why: 'An empty name greets nobody.',
  sources: [CLAUDE_SOURCE],
  at: { kind: 'line', file: 'greet.js', side: 'new', line: 2 },
};

describe('Claude check on /problems', () => {
  beforeEach(() => {
    fakes.github.pr.mockResolvedValue(prSummary(HEAD));
  });

  it('POST problems/claude starts one check job', async () => {
    fakes.store.saveTour(greetTour());

    const first = await api('/problems/claude', { method: 'POST' });
    const second = await api('/problems/claude', { method: 'POST' });

    expect(first.status).toBe(202);
    const { job } = await json<{ job: Job }>(first);
    expect(job.state).toBe('running');
    expect(second.status).toBe(202);
    expect(fakes.checker.run).toHaveBeenCalledTimes(1);
    expect(fakes.checker.run).toHaveBeenCalledWith(
      'acme/greet',
      7,
      expect.any(Function),
      expect.any(Function),
    );
    expect(fakes.jobs.get('acme/greet#7:check')?.state).toBe('running');
  });

  it('POST problems/claude without a tour is 404', async () => {
    const res = await api('/problems/claude', { method: 'POST' });

    expect(res.status).toBe(404);
    expect(fakes.checker.run).not.toHaveBeenCalled();
    expect(fakes.jobs.get('acme/greet#7:check')).toBeNull();
  });

  it('a check that throws is a failed job with a short message', async () => {
    captureErrorLog();
    fakes.store.saveTour(greetTour());
    fakes.checker.run.mockRejectedValue(new TourBuildError('No tour', 'details'));

    await api('/problems/claude', { method: 'POST' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const job = fakes.jobs.get('acme/greet#7:check');
    expect(job?.state).toBe('failed');
    expect(job?.error).toBe('No tour');
  });

  it('GET problems includes Claude problems and the check state', async () => {
    fakes.store.setRepoSettings('acme/greet', { claudeCheck: true });
    fakes.problems.checkRuns.mockResolvedValue({ runs: [LINT_RUN], pending: false });

    // Not run.
    fakes.store.saveTour(greetTour());
    const notRun = await json<ProblemsResponse>(await api('/problems'));
    expect(notRun.claude).toEqual({ enabled: true, state: 'not-run' });
    expect(notRun.problems.map((p) => p.sources)).toEqual([['lint']]);

    // Done: the stored problems come after the CI ones.
    fakes.store.saveTour({
      ...greetTour(),
      claudeCheck: {
        ranAt: '2026-11-08T10:00:00.000Z',
        ms: 61_000,
        problems: [CLAUDE_PROBLEM],
        dropped: 2,
      },
    });
    const done = await json<ProblemsResponse>(await api('/problems'));
    expect(done.claude).toEqual({
      enabled: true,
      state: 'done',
      ranAt: '2026-11-08T10:00:00.000Z',
      ms: 61_000,
      found: 1,
      dropped: 2,
    });
    expect(done.problems.map((p) => p.sources)).toEqual([['lint'], [CLAUDE_SOURCE]]);
    expect(done.problems[1]).toEqual(CLAUDE_PROBLEM);

    // Running: the job's state wins, and the stored result's numbers stay, as its problems
    // are still listed.
    await api('/problems/claude', { method: 'POST' });
    const running = await json<ProblemsResponse>(await api('/problems'));
    expect(running.claude).toEqual({
      enabled: true,
      state: 'running',
      startedAt: expect.any(String) as string,
      ranAt: '2026-11-08T10:00:00.000Z',
      ms: 61_000,
      found: 1,
      dropped: 2,
    });
    expect(running.problems.map((p) => p.sources)).toEqual([['lint'], [CLAUDE_SOURCE]]);

    // Failed.
    fakes.store.close();
    fakes.store = new Store(':memory:');
    fakes.jobs = new Jobs();
    app = createApp({ ...fakes, port: PORT });
    fakes.store.saveTour({
      ...greetTour(),
      claudeCheck: {
        ranAt: '2026-11-08T10:00:00.000Z',
        ms: 900_000,
        problems: [],
        dropped: 0,
        error: 'Claude took longer than 15 minutes',
      },
    });
    const failed = await json<ProblemsResponse>(await api('/problems'));
    expect(failed.claude).toEqual({
      enabled: false,
      state: 'failed',
      ranAt: '2026-11-08T10:00:00.000Z',
      ms: 900_000,
      found: 0,
      dropped: 0,
      error: 'Claude took longer than 15 minutes',
    });
  });

  it('a re-run after a failed check with no problems shows no numbers while it runs', async () => {
    fakes.store.saveTour({
      ...greetTour(),
      claudeCheck: {
        ranAt: '2026-11-08T10:00:00.000Z',
        ms: 900_000,
        problems: [],
        dropped: 0,
        error: 'Claude took longer than 15 minutes',
      },
    });
    await api('/problems/claude', { method: 'POST' });

    const running = await json<ProblemsResponse>(await api('/problems'));
    expect(running.claude).toEqual({
      enabled: false,
      state: 'running',
      startedAt: expect.any(String) as string,
    });
  });

  it('GET problems reports a check job that threw as failed, when it is newer', async () => {
    captureErrorLog();
    fakes.store.saveTour({
      ...greetTour(),
      claudeCheck: {
        ranAt: '2000-01-01T00:00:00.000Z',
        ms: 61_000,
        problems: [CLAUDE_PROBLEM],
        dropped: 0,
      },
    });
    fakes.checker.run.mockRejectedValue(new TourBuildError('No tour is stored', 'details'));

    await api('/problems/claude', { method: 'POST' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const body = await json<ProblemsResponse>(await api('/problems'));
    expect(body.claude).toMatchObject({ state: 'failed', error: 'No tour is stored' });
    // The earlier problems still show.
    expect(body.problems).toContainEqual(CLAUDE_PROBLEM);
  });

  it('GET problems ignores a job that threw before the tour was rebuilt', async () => {
    captureErrorLog();
    fakes.checker.run.mockRejectedValue(new TourBuildError('No tour is stored', 'details'));
    fakes.store.saveTour(greetTour());
    await api('/problems/claude', { method: 'POST' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    // A rebuild after the job: a new tour, with no check yet.
    fakes.store.saveTour({ ...greetTour(), createdAt: '2999-01-01T00:00:00.000Z' });

    const body = await json<ProblemsResponse>(await api('/problems'));
    expect(body.claude.state).toBe('not-run');
  });

  it('GET problems shows the stored check when it is newer than a job that threw', async () => {
    captureErrorLog();
    fakes.checker.run.mockRejectedValue(new TourBuildError('No tour is stored', 'details'));
    fakes.store.saveTour(greetTour());
    await api('/problems/claude', { method: 'POST' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    fakes.store.saveTour({
      ...greetTour(),
      claudeCheck: { ranAt: '2999-01-01T00:00:00.000Z', ms: 1, problems: [], dropped: 0 },
    });

    const body = await json<ProblemsResponse>(await api('/problems'));
    expect(body.claude.state).toBe('done');
  });

  it('GET problems says the check is off for the repo', async () => {
    fakes.store.saveTour(greetTour());

    const off = await json<ProblemsResponse>(await api('/problems'));
    expect(off.claude).toEqual({ enabled: false, state: 'not-run' });

    fakes.store.setRepoSettings('acme/greet', { claudeCheck: true });
    const on = await json<ProblemsResponse>(await api('/problems'));
    expect(on.claude.enabled).toBe(true);
  });

  it('a failed read of the repo settings counts as off', async () => {
    captureErrorLog();
    fakes.store.saveTour(greetTour());
    fakes.problems.checkRuns.mockResolvedValue({ runs: [LINT_RUN], pending: false });
    vi.spyOn(fakes.store, 'repoSettings').mockImplementation(() => {
      throw new Error('database is locked');
    });

    const res = await api('/problems');

    expect(res.status).toBe(200);
    const body = await json<ProblemsResponse>(res);
    expect(body.claude).toEqual({ enabled: false, state: 'not-run' });
    expect(body.problems).toHaveLength(1);
  });

  it('Claude problems still show when CI cannot be read', async () => {
    captureErrorLog();
    fakes.problems.checkRuns.mockRejectedValue(new GraphqlError('Something went wrong'));
    fakes.store.saveTour({
      ...greetTour(),
      claudeCheck: {
        ranAt: '2026-11-08T10:00:00.000Z',
        ms: 1,
        problems: [CLAUDE_PROBLEM],
        dropped: 0,
      },
    });

    const body = await json<ProblemsResponse>(await api('/problems'));
    expect(body.error).toContain('Could not read CI results');
    expect(body.problems).toEqual([CLAUDE_PROBLEM]);
  });
});

describe('POST /problems/marks', () => {
  it('POST marks stores and clears a mark', async () => {
    const key = 'ci|lint|greet.js|  const separator = ": ";|separator is never used';

    const set = await api('/problems/marks', { method: 'POST', body: { key, mark: 'real' } });
    expect(set.status).toBe(204);
    expect(fakes.store.problemMarks('acme/greet', 7)).toEqual({ [key]: 'real' });

    const cleared = await api('/problems/marks', { method: 'POST', body: { key, mark: null } });
    expect(cleared.status).toBe(204);
    expect(fakes.store.problemMarks('acme/greet', 7)).toEqual({});
  });

  it('POST marks takes a long key', async () => {
    const key = `ci|lint|greet.js|0123456789abcdef|${'t'.repeat(3900)}`;
    const res = await api('/problems/marks', { method: 'POST', body: { key, mark: 'real' } });
    expect(res.status).toBe(204);
    expect(fakes.store.problemMarks('acme/greet', 7)).toEqual({ [key]: 'real' });
  });

  it('POST marks rejects a bad body', async () => {
    for (const body of [
      { key: '', mark: 'real' },
      { key: 'k'.repeat(4001), mark: 'real' },
      { key: 'PRRT_1', mark: 'maybe' },
      { key: 'PRRT_1' },
    ]) {
      const res = await api('/problems/marks', { method: 'POST', body });
      expect(res.status).toBe(400);
    }
    expect(fakes.store.problemMarks('acme/greet', 7)).toEqual({});
  });
});
