import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HomeSince } from '../../src/shared/api.js';
import type { FileDiff } from '../../src/shared/diff.js';
import type { CallSite, FlowLink, Tour } from '../../src/shared/tour.js';
import * as api from '../../src/web/api.js';
import { CodeView } from '../../src/web/CodeView.js';
import { homesInOrder } from '../../src/web/homes.js';
import { Peek } from '../../src/web/Peek.js';
import { StepPane } from '../../src/web/StepPane.js';
import { fakeReview } from './review-fake.js';

vi.mock('../../src/web/api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getFile: vi.fn(),
  getDiff: vi.fn(),
}));

/** Paths passed to highlight(), in order. */
const highlighted = vi.hoisted((): string[] => []);

// Shiki is not what these tests are about: one plain token per line.
vi.mock('../../src/web/highlight.js', () => ({
  highlight: (text: string, path: string) => {
    highlighted.push(path);
    return Promise.resolve(text.split('\n').map((line) => [{ content: line }]));
  },
}));

const getFile = vi.mocked(api.getFile);
const getDiff = vi.mocked(api.getDiff);

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

function lines(n: number, change: Record<number, string> = {}): string {
  return Array.from({ length: n }, (_, i) => change[i + 1] ?? `line ${i + 1}`).join('\n') + '\n';
}

/** A hunk replacing line `at` (1-based) of a file, with no context lines. */
function replaceHunk(at: number, oldText: string, newText: string) {
  return {
    oldStart: at,
    oldLines: 1,
    newStart: at,
    newLines: 1,
    lines: [
      { kind: 'del' as const, oldNo: at, text: oldText },
      { kind: 'add' as const, newNo: at, text: newText },
    ],
  };
}

function makeTour(overrides: Partial<Tour> = {}): Tour {
  return {
    repo: 'acme/loans',
    pr: 42,
    baseSha: BASE,
    headSha: HEAD,
    source: 'author',
    createdAt: '2026-10-27T12:00:00Z',
    summary: 'Adds early repayment of loans.',
    foundations: [],
    flows: [
      {
        id: 'F1',
        title: 'Repay a loan',
        entry: { kind: 'http', label: 'POST /loans/{id}/repay' },
        steps: [
          {
            id: 'F1.S1',
            title: 'Record the repayment',
            file: 'src/repay.ts',
            startLine: 5,
            endLine: 5,
            changed: true,
            why: 'Stores it.',
            risk: 'skim',
            sideEffects: [],
            tests: [],
            calls: [],
            homes: [{ file: 'src/repay.ts', side: 'new', start: 5, end: 5 }],
          },
        ],
      },
    ],
    other: [],
    check: { problems: [] },
    hashes: {},
    ...overrides,
  };
}

/** Serves `files` (keyed `sha:path`) and `diff` through the mocked api. */
function serve(diff: FileDiff, files: Record<string, string>) {
  getDiff.mockResolvedValue(diff);
  getFile.mockImplementation((_repo, _pr, sha, path) =>
    Promise.resolve({ text: files[`${sha}:${path}`] ?? null }),
  );
}

function modified(path: string, hunks: FileDiff['hunks']): FileDiff {
  return { path, oldPath: path, status: 'modified', binary: false, hunks };
}

type Props = Parameters<typeof CodeView>[0];

function renderView(props: Partial<Props> = {}) {
  const onJump = vi.fn();
  const onOpenHome = vi.fn();
  render(
    <CodeView
      repo="acme/loans"
      pr={42}
      tour={makeTour()}
      file="src/repay.ts"
      focus={{ start: 5, end: 5 }}
      homeId="F1.S1"
      onJump={onJump}
      onOpenHome={onOpenHome}
      review={fakeReview()}
      {...props}
    />,
  );
  return { onJump, onOpenHome };
}

beforeEach(() => {
  vi.resetAllMocks();
  highlighted.length = 0;
});

describe('CodeView', () => {
  it('folds unchanged code and opens a fold on click', async () => {
    serve(modified('src/repay.ts', [replaceHunk(20, 'old twenty', 'new twenty')]), {
      [`${HEAD}:src/repay.ts`]: lines(30, { 20: 'new twenty' }),
      [`${BASE}:src/repay.ts`]: lines(30, { 20: 'old twenty' }),
    });
    renderView({ focus: { start: 20, end: 20 } });

    expect(await screen.findByText('new twenty')).toBeTruthy();
    expect(screen.getByText('old twenty')).toBeTruthy();
    // Three lines of context stay open around the change; lines 1-16 are folded.
    expect(screen.getByText('line 17')).toBeTruthy();
    expect(screen.queryByText('line 5')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '⋯ 16 unchanged lines ⋯' }));
    expect(screen.getByText('line 5')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '⋯ 16 unchanged lines ⋯' })).toBeNull();
  });

  it('keeps the focus range open even when it is unchanged', async () => {
    serve(modified('src/repay.ts', [replaceHunk(20, 'old twenty', 'new twenty')]), {
      [`${HEAD}:src/repay.ts`]: lines(30, { 20: 'new twenty' }),
      [`${BASE}:src/repay.ts`]: lines(30, { 20: 'old twenty' }),
    });
    renderView({ focus: { start: 5, end: 6 } });

    expect(await screen.findByText('line 5')).toBeTruthy();
    expect(screen.getByText('line 6')).toBeTruthy();
    expect(screen.queryByText('line 10')).toBeNull();
  });

  it('frames the focus range: marks its first and last rows', async () => {
    serve(modified('src/repay.ts', [replaceHunk(20, 'old twenty', 'new twenty')]), {
      [`${HEAD}:src/repay.ts`]: lines(30, { 20: 'new twenty' }),
      [`${BASE}:src/repay.ts`]: lines(30, { 20: 'old twenty' }),
    });
    // Lines 17-19 are the context above the change, which stays outside the focus.
    renderView({ focus: { start: 17, end: 19 } });

    const row = async (text: string) => (await screen.findByText(text)).closest('.code-row')!;
    expect((await row('line 17')).className).toContain('code-focus code-focus-first');
    expect((await row('line 18')).className).not.toMatch(/code-focus-(first|last)/);
    expect((await row('line 19')).className).toContain('code-focus code-focus-last');
    expect((await row('old twenty')).className).not.toContain('code-focus');
  });

  it('n moves to the next change and updates the counter', async () => {
    serve(
      modified('src/repay.ts', [
        replaceHunk(5, 'old five', 'new five'),
        replaceHunk(25, 'old twenty-five', 'new twenty-five'),
      ]),
      {
        [`${HEAD}:src/repay.ts`]: lines(30, { 5: 'new five', 25: 'new twenty-five' }),
        [`${BASE}:src/repay.ts`]: lines(30, { 5: 'old five', 25: 'old twenty-five' }),
      },
    );
    renderView();

    expect(await screen.findByText('change 1 of 2')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'n' });
    expect(screen.getByText('change 2 of 2')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'n' });
    expect(screen.getByText('change 2 of 2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Previous change' }));
    expect(screen.getByText('change 1 of 2')).toBeTruthy();
  });

  it('the toolbar buttons name their keys in their tooltips', async () => {
    serve(modified('src/repay.ts', [replaceHunk(5, 'old five', 'new five')]), {
      [`${HEAD}:src/repay.ts`]: lines(10, { 5: 'new five' }),
      [`${BASE}:src/repay.ts`]: lines(10, { 5: 'old five' }),
    });
    renderView();

    await screen.findByText('change 1 of 1');
    const titles = ['Previous change', 'Next change', 'Whole file'].map(
      (name) => screen.getByRole('button', { name }).title,
    );
    expect(titles).toEqual(['Previous change (p)', 'Next change (n)', 'Whole file (f)']);
    expect(screen.getByRole('button', { name: 'Previous change' }).textContent).toBe('↑');
    expect(screen.getByRole('button', { name: 'Next change' }).textContent).toBe('↓');
  });

  it('f shows the whole file', async () => {
    serve(modified('src/repay.ts', [replaceHunk(20, 'old twenty', 'new twenty')]), {
      [`${HEAD}:src/repay.ts`]: lines(30, { 20: 'new twenty' }),
      [`${BASE}:src/repay.ts`]: lines(30, { 20: 'old twenty' }),
    });
    renderView({ focus: { start: 20, end: 20 } });
    await screen.findByText('new twenty');

    fireEvent.keyDown(window, { key: 'f' });
    expect(screen.getByText('line 1')).toBeTruthy();
    expect(screen.getByText('line 30')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /unchanged lines/ })).toBeNull();

    fireEvent.keyDown(window, { key: 'f' });
    expect(screen.queryByText('line 1')).toBeNull();
  });

  it('read-only shows no comment buttons on line numbers', async () => {
    serve(modified('src/repay.ts', [replaceHunk(5, 'old five', 'new five')]), {
      [`${HEAD}:src/repay.ts`]: lines(10, { 5: 'new five' }),
      [`${BASE}:src/repay.ts`]: lines(10, { 5: 'old five' }),
    });
    renderView({ readOnly: true });

    expect(await screen.findByText('new five')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Comment on line/ })).toBeNull();
  });

  it('keys off: n does not move to the next change', async () => {
    serve(
      modified('src/repay.ts', [
        replaceHunk(5, 'old five', 'new five'),
        replaceHunk(25, 'old twenty-five', 'new twenty-five'),
      ]),
      {
        [`${HEAD}:src/repay.ts`]: lines(30, { 5: 'new five', 25: 'new twenty-five' }),
        [`${BASE}:src/repay.ts`]: lines(30, { 5: 'old five', 25: 'old twenty-five' }),
      },
    );
    renderView({ keys: false });

    expect(await screen.findByText('change 1 of 2')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'n' });
    expect(screen.getByText('change 1 of 2')).toBeTruthy();
  });

  it('labels a change that belongs to another item', async () => {
    serve(
      modified('src/repay.ts', [
        replaceHunk(5, 'old five', 'new five'),
        replaceHunk(25, 'old twenty-five', 'new twenty-five'),
      ]),
      {
        [`${HEAD}:src/repay.ts`]: lines(30, { 5: 'new five', 25: 'new twenty-five' }),
        [`${BASE}:src/repay.ts`]: lines(30, { 5: 'old five', 25: 'old twenty-five' }),
      },
    );
    const tour = makeTour({
      other: [
        {
          kind: 'refactor',
          title: 'Refactors',
          summary: 'Small cleanups.',
          items: [
            {
              id: 'o1.1',
              file: 'src/repay.ts',
              title: 'Rename the helper',
              homes: [
                { file: 'src/repay.ts', side: 'new', start: 25, end: 25 },
                { file: 'src/repay.ts', side: 'old', start: 25, end: 25 },
              ],
            },
          ],
        },
      ],
    });
    const { onOpenHome } = renderView({ tour });

    await screen.findByText('new twenty-five');
    // One label for the run of changed rows, none on this step's own change.
    const labels = screen.getAllByRole('button', { name: 'belongs to Rename the helper' });
    expect(labels).toHaveLength(1);
    fireEvent.click(labels[0]!);
    expect(onOpenHome).toHaveBeenCalledWith('o1.1');
  });

  it('matches deleted lines of a renamed file by the old path', async () => {
    serve(
      {
        path: 'src/new.ts',
        oldPath: 'src/old.ts',
        status: 'renamed',
        binary: false,
        hunks: [replaceHunk(5, 'old five', 'new five')],
      },
      {
        [`${HEAD}:src/new.ts`]: lines(10, { 5: 'new five' }),
        [`${BASE}:src/old.ts`]: lines(10, { 5: 'old five' }),
      },
    );
    const tour = makeTour({
      other: [
        {
          kind: 'refactor',
          title: 'Refactors',
          summary: 'Small cleanups.',
          items: [
            {
              id: 'o1.1',
              file: 'src/new.ts',
              title: 'Old code removed',
              homes: [{ file: 'src/old.ts', side: 'old', start: 5, end: 5 }],
            },
            {
              id: 'o1.2',
              file: 'src/new.ts',
              title: 'New code added',
              homes: [{ file: 'src/new.ts', side: 'new', start: 5, end: 5 }],
            },
          ],
        },
      ],
    });
    renderView({ tour, file: 'src/new.ts', homeId: 'F1.S1' });

    expect(await screen.findByText('old five')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'belongs to Old code removed' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'belongs to New code added' })).toBeTruthy();
  });

  it('clicking a traced call calls onJump with its file and line', async () => {
    serve(modified('src/repay.ts', [replaceHunk(5, 'old five', '  chargeFee(loan);')]), {
      [`${HEAD}:src/repay.ts`]: lines(10, { 5: '  chargeFee(loan);', 8: 'chargeFee(other);' }),
      [`${BASE}:src/repay.ts`]: lines(10, { 5: 'old five', 8: 'chargeFee(other);' }),
    });
    const tour = makeTour();
    tour.flows[0]!.steps[0]!.calls = [{ symbol: 'chargeFee', file: 'src/fees.ts', line: 12 }];
    const { onJump } = renderView({ tour });

    const call = await screen.findByRole('button', { name: 'chargeFee' });
    // Only the call inside the step's lines is traced; line 8 is outside them.
    expect(screen.getAllByRole('button', { name: 'chargeFee' })).toHaveLength(1);
    fireEvent.click(call);
    expect(onJump).toHaveBeenCalledWith('src/fees.ts', 12);
  });

  it('shows a badge for a mark, faded when only the tour claims it', async () => {
    const text = '  save(x);';
    serve(modified('src/repay.ts', [replaceHunk(5, 'old five', text)]), {
      [`${HEAD}:src/repay.ts`]: lines(10, { 5: text }),
      [`${BASE}:src/repay.ts`]: lines(10, { 5: 'old five' }),
    });
    const tour = makeTour();
    tour.flows[0]!.steps[0]!.marks = [
      { line: 5, kind: 'db-write', label: 'insert loan', source: 'both' },
      { line: 5, kind: 'async', source: 'claude' },
    ];
    renderView({ tour });
    const db = await screen.findByText('DB write');
    expect(db.title).toBe('insert loan');
    expect(db.className).not.toContain('mark-claude');
    const go = screen.getByText('goroutine');
    expect(go.className).toContain('mark-claude');
    expect(go.title).toBe('goroutine (not found in the code)');
  });

  it('with call sites, only the exact columns are clickable', async () => {
    const text = '  chargeFee(chargeFee(x));';
    serve(modified('src/repay.ts', [replaceHunk(5, 'old five', text)]), {
      [`${HEAD}:src/repay.ts`]: lines(10, { 5: text }),
      [`${BASE}:src/repay.ts`]: lines(10, { 5: 'old five' }),
    });
    const tour = makeTour();
    const step = tour.flows[0]!.steps[0]!;
    step.calls = [{ symbol: 'chargeFee', file: 'src/fees.ts', line: 12 }];
    // Only the inner call was resolved: 0-based 12..21, so Go columns 13 and 22.
    step.callSites = [{ line: 5, col: 13, endCol: 22, to: { file: 'src/fees.ts', line: 12 } }];
    const { onJump } = renderView({ tour });

    const call = await screen.findByRole('button', { name: 'chargeFee' });
    expect(screen.getAllByRole('button', { name: 'chargeFee' })).toHaveLength(1);
    expect(call.title).toBe('Show the called function');
    fireEvent.click(call);
    expect(onJump).toHaveBeenCalledWith('src/fees.ts', 12, null);
  });

  it('with an empty list of call sites (checked, no calls), no call is clickable', async () => {
    const text = '  chargeFee(x);';
    serve(modified('src/repay.ts', [replaceHunk(5, 'old five', text)]), {
      [`${HEAD}:src/repay.ts`]: lines(10, { 5: text }),
      [`${BASE}:src/repay.ts`]: lines(10, { 5: 'old five' }),
    });
    const tour = makeTour();
    const step = tour.flows[0]!.steps[0]!;
    step.calls = [{ symbol: 'chargeFee', file: 'src/fees.ts', line: 12 }];
    step.callSites = [];
    renderView({ tour });
    expect(await screen.findByText(text.trim(), { exact: false })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chargeFee' })).toBeNull();
  });

  it('without call sites (not checked), calls are matched by name', async () => {
    const text = '  chargeFee(x);';
    serve(modified('src/repay.ts', [replaceHunk(5, 'old five', text)]), {
      [`${HEAD}:src/repay.ts`]: lines(10, { 5: text }),
      [`${BASE}:src/repay.ts`]: lines(10, { 5: 'old five' }),
    });
    const tour = makeTour();
    const step = tour.flows[0]!.steps[0]!;
    step.calls = [{ symbol: 'chargeFee', file: 'src/fees.ts', line: 12 }];
    step.marks = [];
    delete step.callSites;
    renderView({ tour });
    expect(await screen.findByRole('button', { name: 'chargeFee' })).toBeTruthy();
  });

  it('places a button by Go byte columns, past non-ASCII text, and drops a wrong column', async () => {
    // "é" is two bytes: ping starts at string index 27 but byte 28, so Go columns 29 and 33.
    const text = '\tr.Handle("/é", func() { h.ping() })';
    expect(text.indexOf('ping')).toBe(27);
    serve(modified('src/repay.ts', [replaceHunk(5, 'old five', text)]), {
      [`${HEAD}:src/repay.ts`]: lines(10, { 5: text }),
      [`${BASE}:src/repay.ts`]: lines(10, { 5: 'old five' }),
    });
    const tour = makeTour();
    tour.flows[0]!.steps[0]!.callSites = [
      { line: 5, col: 29, endCol: 33, to: { file: 'src/p.ts', line: 1 } },
      // Not on an identifier: dropped.
      { line: 5, col: 2, endCol: 5, to: { file: 'src/q.ts', line: 1 } },
    ];
    renderView({ tour });
    const call = await screen.findByRole('button', { name: 'ping' });
    expect(screen.getAllByRole('button', { name: /^(ping|r\.)/ })).toHaveLength(1);
    expect(call.textContent).toBe('ping');
    expect(call.parentElement!.textContent).toBe(text);
    expect(call.previousSibling!.textContent).toBe('\tr.Handle("/é", func() { h.');
  });

  it('matches the checker example: h.ping at Go columns 31 to 35', async () => {
    const text = '\tr.Handle("/ping", func() { h.ping() })';
    serve(modified('src/repay.ts', [replaceHunk(5, 'old five', text)]), {
      [`${HEAD}:src/repay.ts`]: lines(10, { 5: text }),
      [`${BASE}:src/repay.ts`]: lines(10, { 5: 'old five' }),
    });
    const tour = makeTour();
    tour.flows[0]!.steps[0]!.callSites = [
      { line: 5, col: 31, endCol: 35, to: { file: 'src/p.ts', line: 1 } },
    ];
    renderView({ tour });
    expect((await screen.findByRole('button', { name: 'ping' })).textContent).toBe('ping');
  });

  it('names the target of a call site: its step number, or its function', async () => {
    const text = '  a(); b();';
    serve(modified('src/repay.ts', [replaceHunk(5, 'old five', text)]), {
      [`${HEAD}:src/repay.ts`]: lines(10, { 5: text }),
      [`${BASE}:src/repay.ts`]: lines(10, { 5: 'old five' }),
    });
    const tour = makeTour();
    const flow = tour.flows[0]!;
    const first = flow.steps[0]!;
    const second = { ...first, id: 'F1.S2', title: 'Second', file: 'src/other.ts' };
    flow.steps.push(second);
    tour.flows.push({
      ...flow,
      id: 'F2',
      steps: [
        {
          ...first,
          id: 'F2.S1',
          title: 'Place',
          anchor: { name: 'OrderService.place', startLine: 1, endLine: 2, source: 'symbol' },
        },
      ],
    });
    first.callSites = [
      { line: 5, col: 3, endCol: 4, to: { file: 'src/other.ts', line: 1 }, toStep: 'F1.S2' },
      { line: 5, col: 8, endCol: 9, to: { file: 'src/o.ts', line: 1 }, toStep: 'F2.S1' },
    ];
    const { onJump } = renderView({ tour });

    const a = await screen.findByRole('button', { name: 'a' });
    expect(a.title).toBe('Go to step 2');
    expect(screen.getByRole('button', { name: 'b' }).title).toBe('Show OrderService.place');
    fireEvent.click(a);
    expect(onJump).toHaveBeenCalledWith('src/other.ts', 1, 'F1.S2');
  });

  it('shows an unchanged file (a followed call) with the line in view', async () => {
    getDiff.mockRejectedValue(new api.ApiError(404, 'src/fees.ts is not changed in this tour'));
    getFile.mockResolvedValue({ text: lines(40) });
    renderView({ file: 'src/fees.ts', focus: { start: 12, end: 12 } });

    expect(await screen.findByText('line 12')).toBeTruthy();
    expect(screen.queryByText('line 30')).toBeNull();
    expect(screen.getByText('no changes in this file')).toBeTruthy();
  });

  it('highlights the code, unless asked to show it plain', async () => {
    const diff = modified('src/repay.ts', [replaceHunk(5, 'old', 'new')]);
    serve(diff, {
      [`${BASE}:src/repay.ts`]: lines(6, { 5: 'old' }),
      [`${HEAD}:src/repay.ts`]: lines(6, { 5: 'new' }),
    });

    renderView();
    await screen.findByText('new');
    await vi.waitFor(() => expect(highlighted).toContain('src/repay.ts'));
    cleanup();
    highlighted.length = 0;

    renderView({ plain: true });
    await screen.findByText('new');
    expect(highlighted).toEqual([]);
  });

  it('an added file has no old line-number column', async () => {
    getDiff.mockResolvedValue({
      path: 'src/new.ts',
      oldPath: 'src/new.ts',
      status: 'added',
      binary: false,
      hunks: [
        {
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 2,
          lines: [
            { kind: 'add', newNo: 1, text: 'first' },
            { kind: 'add', newNo: 2, text: 'second' },
          ],
        },
      ],
    });
    getFile.mockImplementation((_repo, _pr, sha) =>
      Promise.resolve({ text: sha === HEAD ? 'first\nsecond\n' : null }),
    );
    renderView({ file: 'src/new.ts', focus: { start: 1, end: 2 } });

    const row = (await screen.findByText('first')).closest('.code-row')!;
    expect(row.querySelectorAll('.code-no')).toHaveLength(1);
    expect(row.querySelector('.code-no')!.textContent).toBe('1');
  });

  it('a changed file keeps both line-number columns', async () => {
    serve(modified('src/repay.ts', [replaceHunk(5, 'old five', 'new five')]), {
      [`${HEAD}:src/repay.ts`]: lines(10, { 5: 'new five' }),
      [`${BASE}:src/repay.ts`]: lines(10, { 5: 'old five' }),
    });
    renderView();

    const row = (await screen.findByText('new five')).closest('.code-row')!;
    expect(row.querySelectorAll('.code-no')).toHaveLength(2);
  });

  it('binary file shows a placeholder', async () => {
    getDiff.mockResolvedValue({
      path: 'img/logo.png',
      oldPath: 'img/logo.png',
      status: 'modified',
      binary: true,
      hunks: [],
    });
    renderView({ file: 'img/logo.png', focus: null });

    expect(await screen.findByText('Binary file changed')).toBeTruthy();
    expect(getFile).not.toHaveBeenCalled();
  });

  it('shows a load error', async () => {
    getDiff.mockRejectedValue(new api.ApiError(500, 'git failed'));
    renderView();
    expect((await screen.findByRole('alert')).textContent).toContain('git failed');
  });
});

describe('the "→ step N" badges', () => {
  /** Step 1 is lines 5 to 8; line 5 is changed, lines 6 and 7 call on. */
  function serveStep() {
    serve(modified('src/repay.ts', [replaceHunk(5, 'old five', 'new five')]), {
      [`${HEAD}:src/repay.ts`]: lines(10, {
        5: 'new five',
        6: '  chargeFee(loan, amount("x)")); // fee',
        7: '  notify(loan);',
        8: '  router.post("/repay", handler)',
      }),
      [`${BASE}:src/repay.ts`]: lines(10, { 5: 'old five' }),
    });
  }

  function link(to: string, line: number, extra: Partial<FlowLink> = {}): FlowLink {
    return { from: 'F1.S1', to, line, how: 'call', source: 'both', check: 'proven', ...extra };
  }

  /** Steps 1 (lines 5 to 8), 2 "Charge the fee" and 3 "Send the receipt". */
  function tourWith(links: FlowLink[] | undefined, sites: CallSite[] = []): Tour {
    const tour = makeTour();
    const flow = tour.flows[0]!;
    const first = { ...flow.steps[0]!, endLine: 8, callSites: sites };
    flow.steps = [
      first,
      { ...first, id: 'F1.S2', title: 'Charge the fee', file: 'src/fees.ts', startLine: 3 },
      { ...first, id: 'F1.S3', title: 'Send the receipt', file: 'src/mail.ts', startLine: 9 },
    ];
    if (links) flow.links = links;
    return tour;
  }

  /** The call to chargeFee on line 6, which the code check traced to step 2. */
  const feeSite: CallSite = {
    line: 6,
    col: 3,
    endCol: 12,
    to: { file: 'src/fees.ts', line: 3 },
    toStep: 'F1.S2',
  };
  /** The call to notify on line 7: a helper, no step. */
  const notifySite: CallSite = {
    line: 7,
    col: 3,
    endCol: 9,
    to: { file: 'src/notify.ts', line: 1 },
  };

  async function show(tour: Tour, nextStep = true) {
    serveStep();
    const onNextStep = vi.fn();
    const { onJump } = renderView({
      tour,
      focus: { start: 5, end: 8 },
      ...(nextStep && { onNextStep }),
    });
    await screen.findByText('new five');
    return { onNextStep, onJump };
  }

  const badge = (name: RegExp) => screen.queryByRole('button', { name });
  const rowOf = (el: HTMLElement) => el.closest('.code-row')!.textContent;

  it('sits right after the call into the next step; a click goes there', async () => {
    const { onNextStep } = await show(tourWith([link('F1.S2', 6)], [feeSite]));
    const button = badge(/step 2/)!;
    // After the closing parenthesis, past the ")" inside the string.
    expect(rowOf(button)).toContain('chargeFee(loan, amount("x)"))→ step 2; // fee');
    expect(button.className).toContain('step-badge-next');
    expect(button.title).toBe('Next step 2: Charge the fee');
    fireEvent.click(button);
    expect(onNextStep).toHaveBeenCalledTimes(1);
  });

  it('a call through a helper gets a badge for the step it reaches', async () => {
    const { onJump } = await show(
      tourWith([link('F1.S3', 7, { via: ['Mailer.notify'] })], [notifySite]),
    );
    const button = badge(/step 3/)!;
    expect(rowOf(button)).toContain('notify(loan)→ step 3 via helper;');
    expect(button.className).not.toContain('step-badge-next');
    expect(button.title).toBe('Go to step 3: Send the receipt, through Mailer.notify');
    fireEvent.click(button);
    expect(onJump).toHaveBeenCalledWith('src/mail.ts', 9, 'F1.S3');
  });

  it('a call site that names a step needs no link', async () => {
    await show(tourWith(undefined, [feeSite]));
    expect(badge(/step 2/)).toBeTruthy();
  });

  it('goes at the end of the code when no traced call on the line leads there', async () => {
    await show(tourWith([link('F1.S2', 8, { how: 'register' })]));
    expect(rowOf(badge(/step 2/)!)).toContain('router.post("/repay", handler)→ step 2');
  });

  it('no badge for an unchecked or not-found link', async () => {
    await show(tourWith([link('F1.S2', 6, { source: 'claude', check: 'unchecked' })]));
    expect(badge(/step 2/)).toBeNull();
    cleanup();
    await show(tourWith([link('F1.S2', 6, { source: 'claude', check: 'not-found' })]));
    expect(badge(/step 2/)).toBeNull();
  });

  it('no badge for an old tour without links or call sites', async () => {
    await show(tourWith(undefined));
    expect(screen.queryByRole('button', { name: /→ step/ })).toBeNull();
  });

  it("no badge in a quick look, which is not the step's own code", async () => {
    await show(tourWith([link('F1.S2', 6)], [feeSite]), false);
    expect(badge(/step 2/)).toBeNull();
  });
});

describe('new since the last review', () => {
  /**
   * Three changes in one file: lines 17 and 42 belong to the step, line 5 to no home. Since
   * the last review only old line 17 and new line 42 are new.
   */
  function serveThree() {
    serve(
      modified('src/repay.ts', [
        replaceHunk(5, 'old five', 'new five'),
        replaceHunk(17, 'old seventeen', 'new seventeen'),
        replaceHunk(42, 'old forty-two', 'new forty-two'),
      ]),
      {
        [`${HEAD}:src/repay.ts`]: lines(50, {
          5: 'new five',
          17: 'new seventeen',
          42: 'new forty-two',
        }),
        [`${BASE}:src/repay.ts`]: lines(50, {
          5: 'old five',
          17: 'old seventeen',
          42: 'old forty-two',
        }),
      },
    );
    const tour = makeTour();
    tour.flows[0]!.steps[0] = {
      ...tour.flows[0]!.steps[0]!,
      startLine: 17,
      endLine: 42,
      homes: [
        { file: 'src/repay.ts', side: 'new', start: 17, end: 42 },
        { file: 'src/repay.ts', side: 'old', start: 17, end: 42 },
      ],
    };
    return tour;
  }

  function rowOf(text: string): HTMLElement {
    return screen.getByText(text).closest<HTMLElement>('.code-row')!;
  }

  const SINCE = { files: { 'src/repay.ts': { added: [42], deleted: [17] } }, undone: 0 };

  it('marks new rows of the home, dims its other changed rows, and leaves the rest', async () => {
    renderView({ tour: serveThree(), focus: { start: 17, end: 42 }, since: SINCE });
    await screen.findByText('new forty-two');

    expect(rowOf('new forty-two').classList).toContain('code-new-since');
    expect(rowOf('old seventeen').classList).toContain('code-new-since');
    expect(rowOf('new seventeen').classList).toContain('code-old-since');
    expect(rowOf('old forty-two').classList).toContain('code-old-since');
    // A change of no home, and context rows, get neither.
    for (const text of ['new five', 'old five', 'line 18']) {
      expect(rowOf(text).classList).not.toContain('code-new-since');
      expect(rowOf(text).classList).not.toContain('code-old-since');
    }
  });

  it('a home listed without lines of this file: all its changed rows are dimmed', async () => {
    renderView({
      tour: serveThree(),
      focus: { start: 17, end: 42 },
      since: { files: {}, undone: 0 },
    });
    await screen.findByText('new forty-two');
    expect(rowOf('new forty-two').classList).toContain('code-old-since');
    expect(document.querySelector('.code-new-since')).toBeNull();
  });

  it('marks a new row of the home shown, also when an earlier home holds it too', async () => {
    const tour = serveThree();
    // A second flow whose step holds the same lines: the first flow's step is the row's owner.
    const shared = { ...tour.flows[0]!.steps[0]!, id: 'F2.S1', title: 'Repay early' };
    tour.flows.push({ ...tour.flows[0]!, id: 'F2', title: 'Repay early', steps: [shared] });
    renderView({ tour, homeId: 'F2.S1', focus: { start: 17, end: 42 }, since: SINCE });
    await screen.findByText('new forty-two');

    expect(rowOf('new forty-two').classList).toContain('code-new-since');
    expect(rowOf('old seventeen').classList).toContain('code-new-since');
    expect(rowOf('new seventeen').classList).toContain('code-old-since');
    expect(rowOf('new five').classList).not.toContain('code-old-since');
  });

  it('a whole-file range holds every changed row of the file', async () => {
    const tour = serveThree();
    tour.flows[0]!.steps[0]!.homes = [{ file: 'src/repay.ts', whole: true }];
    renderView({ tour, focus: { start: 17, end: 42 }, since: SINCE });
    await screen.findByText('new forty-two');

    expect(rowOf('new forty-two').classList).toContain('code-new-since');
    expect(rowOf('new five').classList).toContain('code-old-since');
  });

  it('a peek marks the new rows of its step', async () => {
    const tour = serveThree();
    render(
      <Peek
        repo="acme/loans"
        pr={42}
        tour={tour}
        flow={tour.flows[0]!}
        stepId="F1.S1"
        line={null}
        seen={false}
        keys={false}
        review={fakeReview()}
        onMove={vi.fn()}
        onMarkSeen={vi.fn()}
        onOpenInTour={vi.fn()}
        onClose={vi.fn()}
        sinceOf={(id) => (id === 'F1.S1' ? SINCE : undefined)}
      />,
    );
    await screen.findByText('new forty-two');
    expect(rowOf('new forty-two').classList).toContain('code-new-since');
    expect(rowOf('new seventeen').classList).toContain('code-old-since');
  });

  it('without since, no row is marked', async () => {
    renderView({ tour: serveThree(), focus: { start: 17, end: 42 } });
    await screen.findByText('new forty-two');
    expect(document.querySelector('.code-new-since, .code-old-since')).toBeNull();
  });
});

describe('the undone note', () => {
  function renderStep(since?: HomeSince) {
    serve(modified('src/repay.ts', [replaceHunk(5, 'old five', 'new five')]), {
      [`${HEAD}:src/repay.ts`]: lines(10, { 5: 'new five' }),
      [`${BASE}:src/repay.ts`]: lines(10, { 5: 'old five' }),
    });
    const tour = makeTour();
    const home = homesInOrder(tour).find((h) => h.id === 'F1.S1')!;
    render(
      <StepPane
        repo="acme/loans"
        pr={42}
        tour={tour}
        home={home}
        jump={null}
        reveal={null}
        onJump={vi.fn()}
        onShowLine={vi.fn()}
        onRevealLine={vi.fn()}
        onBack={vi.fn()}
        onOpenHome={vi.fn()}
        onOpenMap={vi.fn()}
        nav={{
          previousStep: undefined,
          nextStep: vi.fn(),
          previousFlow: undefined,
          nextFlow: undefined,
        }}
        review={fakeReview()}
        {...(since && { since })}
      />,
    );
  }

  it('says how many lines from the last review are no longer changed', async () => {
    renderStep({ files: {}, undone: 3 });
    expect(screen.getByText('3 lines from your last review are no longer changed.')).toBeTruthy();
    await screen.findByText('new five');
  });

  it('says it for one line', async () => {
    renderStep({ files: {}, undone: 1 });
    expect(screen.getByText('1 line from your last review is no longer changed.')).toBeTruthy();
    await screen.findByText('new five');
  });

  it('no note with nothing undone, or without since', async () => {
    renderStep({ files: {}, undone: 0 });
    expect(screen.queryByText(/no longer changed/)).toBeNull();
    await screen.findByText('new five');
    cleanup();
    renderStep();
    expect(screen.queryByText(/no longer changed/)).toBeNull();
    await screen.findByText('new five');
  });
});
