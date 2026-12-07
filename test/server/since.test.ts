import { describe, expect, it } from 'vitest';
import { parseDiff, type FileDiff } from '../../src/server/diff.js';
import { compareSince } from '../../src/server/since.js';
import type { Foundation, OtherItem, Range, Step, Tour } from '../../src/shared/tour.js';

const REPAY = 'loans/repay.go';

/** One hunk; the counts come from the lines (' ' context, '+' added, '-' deleted). */
function hunk(oldStart: number, newStart: number, lines: string[]): string {
  const oldLines = lines.filter((l) => !l.startsWith('+')).length;
  const newLines = lines.filter((l) => !l.startsWith('-')).length;
  return [`@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`, ...lines].join('\n');
}

/** A changed file with the given hunks. */
function changed(path: string, ...hunks: string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    ...hunks,
  ].join('\n');
}

/** A new file with the given lines. */
function added(path: string, lines: string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    'new file mode 100644',
    'index 0000000..2222222',
    '--- /dev/null',
    `+++ b/${path}`,
    hunk(
      0,
      1,
      lines.map((l) => `+${l}`),
    ),
  ].join('\n');
}

function diff(...files: string[]): FileDiff[] {
  return files.length === 0 ? [] : parseDiff(files.join('\n') + '\n');
}

const lines = (file: string, side: 'new' | 'old', start: number, end: number): Range => ({
  file,
  side,
  start,
  end,
});

function step(id: string, startLine: number, endLine: number): Step {
  return {
    id,
    title: id,
    file: REPAY,
    startLine,
    endLine,
    changed: true,
    why: 'w',
    risk: 'skim',
    sideEffects: [],
    tests: [],
    calls: [],
    homes: [lines(REPAY, 'new', startLine, endLine), lines(REPAY, 'old', startLine, endLine)],
  };
}

function tour(
  parts: { foundations?: Foundation[]; items?: OtherItem[]; steps?: Step[] } = {},
): Tour {
  return {
    repo: 'acme/loans',
    pr: 7,
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    source: 'inferred',
    createdAt: '2026-12-07T12:00:00.000Z',
    summary: 'Repay a loan.',
    foundations: parts.foundations ?? [],
    flows: [
      {
        id: 'F1',
        title: 'Repay',
        entry: { kind: 'http', label: 'POST /repay' },
        steps: parts.steps ?? [step('F1.S1', 1, 20), step('F1.S2', 30, 50)],
      },
    ],
    other: [{ kind: 'refactor', title: 'Other', summary: 's', items: parts.items ?? [] }],
    check: { problems: [] },
    hashes: {},
  };
}

function item(id: string, homes: Range[]): OtherItem {
  return { id, file: homes[0]!.file, title: id, homes };
}

describe('compareSince', () => {
  it('new commit adds one line in a step', () => {
    const oldPr = diff(changed(REPAY, hunk(40, 40, [' l40', '+a := 1', ' l41'])));
    const newPr = diff(changed(REPAY, hunk(40, 40, [' l40', '+a := 1', '+b := 2', ' l41'])));
    const between = diff(changed(REPAY, hunk(41, 41, [' a := 1', '+b := 2', ' l41'])));
    expect(compareSince(tour(), oldPr, newPr, between)).toEqual({
      homes: { 'F1.S2': { files: { [REPAY]: { added: [42], deleted: [] } }, undone: 0 } },
      undoneElsewhere: 0,
    });
  });

  it('new line that git lines up differently in the two diffs', () => {
    // The tour's diff adds `if y {` and the `}` after it (43-44). `between` adds the same
    // block one line higher (42-43), over the repeated `}`. Both are the same change.
    const oldPr = diff(changed(REPAY, hunk(40, 40, [' l40', '+if x {', '+}', ' l41'])));
    const newPr = diff(
      changed(REPAY, hunk(40, 40, [' l40', '+if x {', '+}', '+if y {', '+}', ' l41'])),
    );
    const between = diff(changed(REPAY, hunk(41, 41, [' if x {', '+}', '+if y {', ' }', ' l41'])));
    expect(compareSince(tour(), oldPr, newPr, between)).toEqual({
      homes: { 'F1.S2': { files: { [REPAY]: { added: [42, 43, 44], deleted: [] } }, undone: 0 } },
      undoneElsewhere: 0,
    });
  });

  it('a neighbour with other text is not marked', () => {
    // `b := 2` sits between two `}` lines; it cannot slide over them.
    const oldPr = diff(changed(REPAY, hunk(40, 40, [' l40', '+}', '+}', ' l41'])));
    const newPr = diff(changed(REPAY, hunk(40, 40, [' l40', '+}', '+b := 2', '+}', ' l41'])));
    const between = diff(changed(REPAY, hunk(41, 41, [' }', '+b := 2', ' }', ' l41'])));
    expect(compareSince(tour(), oldPr, newPr, between)).toEqual({
      homes: { 'F1.S2': { files: { [REPAY]: { added: [42], deleted: [] } }, undone: 0 } },
      undoneElsewhere: 0,
    });
  });

  it('step unchanged while its file changed elsewhere', () => {
    const oldPr = diff(changed(REPAY, hunk(40, 40, [' l40', '+a := 1', ' l41'])));
    const newPr = diff(
      changed(
        REPAY,
        hunk(9, 9, [' l9', '+n := 0', ' l10']),
        hunk(40, 41, [' l40', '+a := 1', ' l41']),
      ),
    );
    const between = diff(changed(REPAY, hunk(9, 9, [' l9', '+n := 0', ' l10'])));
    expect(compareSince(tour(), oldPr, newPr, between)).toEqual({
      homes: { 'F1.S1': { files: { [REPAY]: { added: [10], deleted: [] } }, undone: 0 } },
      undoneElsewhere: 0,
    });
  });

  it('rebase onto newer main', () => {
    const oldPr = diff(changed(REPAY, hunk(40, 40, [' l40', '+a := 1', ' l41'])));
    // The new base has main's `m := 0` at line 6, so the PR's lines sit one lower.
    const newPr = diff(changed(REPAY, hunk(41, 41, [' l40', '+a := 1', '+b := 2', ' l41'])));
    const between = diff(
      changed(
        REPAY,
        hunk(5, 5, [' l5', '+m := 0', ' l6']),
        hunk(41, 42, [' a := 1', '+b := 2', ' l41']),
      ),
    );
    expect(compareSince(tour(), oldPr, newPr, between)).toEqual({
      homes: { 'F1.S2': { files: { [REPAY]: { added: [43], deleted: [] } }, undone: 0 } },
      undoneElsewhere: 0,
    });
  });

  it('renamed file since the review, content same', () => {
    const fee = ['package loans', 'func Fee() int {', '}'];
    const oldPr = diff(added('loans/fee.go', fee));
    const newPr = diff(added('loans/fees.go', fee));
    const between = parseDiff(
      [
        'diff --git a/loans/fee.go b/loans/fees.go',
        'similarity index 100%',
        'rename from loans/fee.go',
        'rename to loans/fees.go',
        '',
      ].join('\n'),
    );
    const t = tour({ items: [item('O1.I1', [lines('loans/fees.go', 'new', 1, 3)])] });
    expect(compareSince(t, oldPr, newPr, between)).toEqual({ homes: {}, undoneElsewhere: 0 });
  });

  it('new file since the review', () => {
    const fee = ['package loans', 'func Fee() int {', '}'];
    const oldPr = diff(changed(REPAY, hunk(40, 40, [' l40', '+a := 1', ' l41'])));
    const newPr = diff(
      added('loans/fee.go', fee),
      changed(REPAY, hunk(40, 40, [' l40', '+a := 1', ' l41'])),
    );
    const between = diff(added('loans/fee.go', fee));
    const t = tour({ items: [item('O1.I1', [lines('loans/fee.go', 'new', 1, 3)])] });
    expect(compareSince(t, oldPr, newPr, between)).toEqual({
      homes: {
        'O1.I1': { files: { 'loans/fee.go': { added: [1, 2, 3], deleted: [] } }, undone: 0 },
      },
      undoneElsewhere: 0,
    });
  });

  it('deleted line new since the review', () => {
    const oldPr = diff(changed(REPAY, hunk(40, 40, [' l40', '+a := 1', ' l41'])));
    const newPr = diff(
      changed(REPAY, hunk(40, 40, [' l40', '+a := 1', ' l41', ' l42', '-return err', ' l44'])),
    );
    const between = diff(changed(REPAY, hunk(43, 43, [' l42', '-return err', ' l44'])));
    expect(compareSince(tour(), oldPr, newPr, between)).toEqual({
      homes: { 'F1.S2': { files: { [REPAY]: { added: [], deleted: [43] } }, undone: 0 } },
      undoneElsewhere: 0,
    });
  });

  it('duplicate deleted texts', () => {
    const oldPr = diff(
      changed(
        REPAY,
        hunk(31, 31, [' l31', '-return nil', ' l33']),
        hunk(35, 34, [' l35', '-return nil', ' l37']),
      ),
    );
    const newPr = diff(
      changed(
        REPAY,
        hunk(31, 31, [' l31', '-return nil', ' l33']),
        hunk(35, 34, [' l35', '-return nil', ' l37']),
        hunk(43, 41, [' l43', '-return nil', ' l45']),
      ),
    );
    const between = diff(changed(REPAY, hunk(41, 41, [' l43', '-return nil', ' l45'])));
    // A third copy is deleted now; which one is new is unknown, so all three are new.
    expect(compareSince(tour(), oldPr, newPr, between)).toEqual({
      homes: {
        'F1.S2': { files: { [REPAY]: { added: [], deleted: [32, 36, 44] } }, undone: 0 },
      },
      undoneElsewhere: 0,
    });
  });

  it('a deleted text the PR now deletes more often marks every copy new', () => {
    // The review saw `check()` deleted at old line 40 (S2). The PR now also deletes a
    // `check()` at old line 5 (S1). Which copy is the new one is unknown, so both are new.
    const oldPr = diff(changed(REPAY, hunk(39, 39, [' l39', '-check()', ' l41'])));
    const newPr = diff(
      changed(
        REPAY,
        hunk(4, 4, [' l4', '-check()', ' l6']),
        hunk(39, 38, [' l39', '-check()', ' l41']),
      ),
    );
    const between = diff(changed(REPAY, hunk(4, 4, [' l4', '-check()', ' l6'])));
    expect(compareSince(tour(), oldPr, newPr, between)).toEqual({
      homes: {
        'F1.S1': { files: { [REPAY]: { added: [], deleted: [5] } }, undone: 0 },
        'F1.S2': { files: { [REPAY]: { added: [], deleted: [40] } }, undone: 0 },
      },
      undoneElsewhere: 0,
    });
  });

  it('an added line the PR did not add at the review is new, even when the heads agree', () => {
    // The base moved: the PR now adds `kept()`, which it did not add before, while both heads
    // hold it. `between` is empty, so only the old PR's added lines can tell.
    const oldPr = diff(changed(REPAY, hunk(4, 4, [' l4', '+old()', ' l5'])));
    const newPr = diff(
      changed(
        REPAY,
        hunk(4, 4, [' l4', '+old()', ' l5']),
        hunk(39, 40, [' l39', '+kept()', ' l40']),
      ),
    );
    expect(compareSince(tour(), oldPr, newPr, [])).toEqual({
      homes: { 'F1.S2': { files: { [REPAY]: { added: [41], deleted: [] } }, undone: 0 } },
      undoneElsewhere: 0,
    });
  });

  it('an added text the PR now adds more often than at the review marks every copy new', () => {
    const oldPr = diff(changed(REPAY, hunk(4, 4, [' l4', '+log()', ' l5'])));
    const newPr = diff(
      changed(
        REPAY,
        hunk(4, 4, [' l4', '+log()', ' l5']),
        hunk(39, 40, [' l39', '+log()', ' l40']),
      ),
    );
    expect(compareSince(tour(), oldPr, newPr, [])).toEqual({
      homes: {
        'F1.S1': { files: { [REPAY]: { added: [5], deleted: [] } }, undone: 0 },
        'F1.S2': { files: { [REPAY]: { added: [41], deleted: [] } }, undone: 0 },
      },
      undoneElsewhere: 0,
    });
  });

  it('undone line inside a step', () => {
    // `c` was the step's last line (50). A removed line maps to the head line after it: 50.
    const oldPr = diff(changed(REPAY, hunk(49, 49, [' l49', '+c := 3', ' l50'])));
    const newPr: FileDiff[] = [];
    const between = diff(changed(REPAY, hunk(49, 49, [' l49', '-c := 3', ' l50'])));
    expect(compareSince(tour(), oldPr, newPr, between)).toEqual({
      homes: { 'F1.S2': { files: {}, undone: 1 } },
      undoneElsewhere: 0,
    });
  });

  it('undone line at the top edge of a step lands on that step', () => {
    // The 3 context lines above `c` belong to S1; `c` was S2's first line.
    const t = tour({ steps: [step('F1.S1', 1, 29), step('F1.S2', 30, 50)] });
    const oldPr = diff(changed(REPAY, hunk(29, 30, ['+c := 3'])));
    const between = diff(
      changed(REPAY, hunk(27, 27, [' l27', ' l28', ' l29', '-c := 3', ' l30', ' l31', ' l32'])),
    );
    expect(compareSince(t, oldPr, [], between)).toEqual({
      homes: { 'F1.S2': { files: {}, undone: 1 } },
      undoneElsewhere: 0,
    });
    // With no line after it in the hunk, it lands on the line just after the hunk.
    const atEnd = diff(changed(REPAY, hunk(27, 27, [' l27', ' l28', ' l29', '-c := 3'])));
    expect(compareSince(t, oldPr, [], atEnd)).toEqual({
      homes: { 'F1.S2': { files: {}, undone: 1 } },
      undoneElsewhere: 0,
    });
  });

  it('a home with ranges in two files keeps the lines per file', () => {
    const fee = ['package loans', 'func Fee() int {', '}'];
    const oldPr = diff(changed(REPAY, hunk(40, 40, [' l40', '+a := 1', ' l41'])));
    const newPr = diff(
      added('loans/fee.go', fee),
      changed(REPAY, hunk(40, 40, [' l40', '+a := 1', '+b := 2', ' l41', '-return err', ' l43'])),
    );
    const between = diff(
      added('loans/fee.go', fee),
      changed(REPAY, hunk(41, 41, [' a := 1', '+b := 2', ' l41', '-return err', ' l43'])),
    );
    const t = tour({
      steps: [],
      foundations: [
        {
          id: 'D1',
          kind: 'model',
          title: 'Fees',
          file: 'loans/fee.go',
          why: 'w',
          risk: 'skim',
          homes: [
            lines('loans/fee.go', 'new', 1, 3),
            lines(REPAY, 'new', 40, 45),
            lines(REPAY, 'old', 40, 45),
          ],
        },
      ],
    });
    expect(compareSince(t, oldPr, newPr, between)).toEqual({
      homes: {
        D1: {
          files: {
            'loans/fee.go': { added: [1, 2, 3], deleted: [] },
            [REPAY]: { added: [42], deleted: [42] },
          },
          undone: 0,
        },
      },
      undoneElsewhere: 0,
    });
  });

  it('undone line outside every step', () => {
    const oldPr = diff(changed(REPAY, hunk(80, 80, [' l80', '+c := 3', ' l81'])));
    const newPr: FileDiff[] = [];
    const between = diff(changed(REPAY, hunk(80, 80, [' l80', '-c := 3', ' l81'])));
    expect(compareSince(tour(), oldPr, newPr, between)).toEqual({
      homes: {},
      undoneElsewhere: 1,
    });
  });

  it('undone deleted line', () => {
    const oldPr = diff(changed(REPAY, hunk(44, 44, [' l44', '-return nil', ' l46'])));
    const newPr: FileDiff[] = [];
    const between = diff(changed(REPAY, hunk(44, 44, [' l44', '+return nil', ' l46'])));
    // The line that came back is no `+` line of the PR, so it is not new either.
    expect(compareSince(tour(), oldPr, newPr, between)).toEqual({
      homes: {},
      undoneElsewhere: 1,
    });
  });

  it('undone lines map through earlier changes to their head line', () => {
    // Main took `c` and `d`, so the PR no longer adds them. The PR now adds two lines at the
    // top and one after `c`, which moves `c` from line 61 to 63 and `d` from 62 to 65.
    const oldPr = diff(changed(REPAY, hunk(60, 61, ['+c := 3', '+d := 4'])));
    const now = changed(REPAY, hunk(0, 1, ['+n1', '+n2']), hunk(61, 64, ['+e := 5']));
    const t = tour({ items: [item('O1.I1', [lines(REPAY, 'new', 62, 63)])] });
    expect(compareSince(t, oldPr, diff(now), diff(now))).toEqual({
      homes: {
        'F1.S1': { files: { [REPAY]: { added: [1, 2], deleted: [] } }, undone: 0 },
        'O1.I1': { files: {}, undone: 1 },
      },
      undoneElsewhere: 1,
    });
  });

  it('undone line in a file deleted since the review has no head line', () => {
    const oldPr = diff(added('loans/fee.go', ['package loans']));
    const between = parseDiff(
      [
        'diff --git a/loans/fee.go b/loans/fee.go',
        'deleted file mode 100644',
        'index 2222222..0000000',
        '--- a/loans/fee.go',
        '+++ /dev/null',
        '@@ -1,1 +0,0 @@',
        '-package loans',
        '',
      ].join('\n'),
    );
    const t = tour({ items: [item('O1.I1', [lines('loans/fee.go', 'new', 1, 1)])] });
    expect(compareSince(t, oldPr, [], between)).toEqual({ homes: {}, undoneElsewhere: 1 });
  });

  it('binary file changed since the review', () => {
    const binary = [
      'diff --git a/logo.png b/logo.png',
      'index d186a24..b38c3c7 100644',
      'Binary files a/logo.png and b/logo.png differ',
      '',
    ].join('\n');
    const t = tour({ items: [item('O1.I1', [{ file: 'logo.png', whole: true }])] });
    expect(compareSince(t, parseDiff(binary), parseDiff(binary), parseDiff(binary))).toEqual({
      homes: { 'O1.I1': { files: {}, undone: 0 } },
      undoneElsewhere: 0,
    });
    // Not changed since the review: not listed.
    expect(compareSince(t, parseDiff(binary), parseDiff(binary), [])).toEqual({
      homes: {},
      undoneElsewhere: 0,
    });
  });
});
