import type { HomeSince } from '../shared/api.js';
import { homeIds, type Range, type Step, type Tour } from '../shared/tour.js';
import { contains } from './check.js';
import { lineChanges, type DiffLine, type FileDiff, type LineChange } from './diff.js';

/** A home with its ranges, and its step when it is a flow step. */
type Owner = { homes: Range[]; step?: Step };

/**
 * Which lines of the tour are new since a review point, per home id.
 * `oldPr` is the PR diff at the review point, `newPr` the tour's diff, and `between` the
 * diff from the point's head to the tour's head. A home owns exactly the changed lines
 * `contains` gives it, as for its hash. Pure: no git, no store.
 *
 * Known limits: an undone line is placed only by a step's line span or a `new`-side range,
 * never by a `whole` range. A file without hunks that the PR no longer changes is not
 * counted as undone: it has no lines.
 */
export function compareSince(
  tour: Tour,
  oldPr: FileDiff[],
  newPr: FileDiff[],
  between: FileDiff[],
): { homes: Record<string, HomeSince>; undoneElsewhere: number } {
  const owners = ownersInOrder(tour);
  const homes: Record<string, HomeSince> = {};
  const home = (id: string): HomeSince => (homes[id] ??= { files: {}, undone: 0 });
  let undoneElsewhere = 0;

  // New lines of the tour's diff. A `+` line is old only when `between` does not add it and
  // the PR added it at the review point too; a `-` line only when the PR deleted it then.
  // When a file now has more copies of a text than at the review point, which copy is new
  // is unknown, so every copy of it is new.
  const oldDeleted = deletedTexts(oldPr);
  const newDeleted = deletedTexts(newPr);
  const oldAdded = addedTextsAtHead(oldPr, between);
  for (const file of newPr) {
    const since = between.find((f) => f.path === file.path);
    const addedSince = since ? addedOrSlid(since) : new Set<number>();
    const maybeOld = countTexts(addedLines(file).filter((c) => !addedSince.has(c.line)));
    const wasAdded = oldAdded.get(file.path) ?? new Map<string, number>();
    for (const change of lineChanges([file])) {
      const isNew =
        change.kind === 'add'
          ? addedSince.has(change.line) ||
            (maybeOld.get(change.text) ?? 0) > (wasAdded.get(change.text) ?? 0)
          : change.kind === 'del'
            ? count(newDeleted, change.file, change.text) >
              count(oldDeleted, change.file, change.text)
            : since !== undefined;
      if (!isNew) continue;
      for (const [id, owner] of owners) {
        if (!owner.homes.some((r) => contains(r, change, file))) continue;
        const h = home(id);
        if (change.kind === 'file') continue;
        const lines = (h.files[file.path] ??= { added: [], deleted: [] });
        if (change.kind === 'add') lines.added.push(change.line);
        else lines.deleted.push(change.line);
      }
    }
  }

  // Added lines at the review point that the PR no longer adds: place each on its head line.
  for (const file of oldPr) {
    const since = between.find((f) => f.oldPath === file.path);
    const headPath = since?.path ?? file.path;
    const headFile = newPr.find((f) => f.path === headPath);
    const stillAdded = countTexts(headFile ? addedLines(headFile) : []);
    for (const change of addedLines(file)) {
      if (takeText(stillAdded, change.text)) continue;
      const line = headLine(change.line, since);
      const id = line === null ? undefined : homeAt(owners, headPath, line);
      if (id === undefined) undoneElsewhere++;
      else home(id).undone++;
    }
  }

  // Deleted lines at the review point that the PR no longer deletes have no head line.
  for (const change of lineChanges(oldPr)) {
    if (change.kind === 'del' && !take(newDeleted, change.file, change.text)) undoneElsewhere++;
  }

  for (const h of Object.values(homes)) {
    for (const lines of Object.values(h.files)) {
      lines.added = sortedUnique(lines.added);
      lines.deleted = sortedUnique(lines.deleted);
    }
  }
  return { homes, undoneElsewhere };
}

/** Every home id with its owner, in `homeIds` order. */
function ownersInOrder(tour: Tour): [string, Owner][] {
  const byId = new Map<string, Owner>();
  for (const f of tour.foundations) byId.set(f.id, { homes: f.homes });
  for (const s of tour.flows.flatMap((flow) => flow.steps))
    byId.set(s.id, { homes: s.homes, step: s });
  for (const i of tour.other.flatMap((g) => g.items)) byId.set(i.id, { homes: i.homes });
  return homeIds(tour).map((id) => [id, byId.get(id) ?? { homes: [] }]);
}

/**
 * The first home that holds head line `line` of `file`: a flow step by its `file` and
 * `startLine..endLine`, a foundation or other item by a `new`-side range.
 */
function homeAt(owners: [string, Owner][], file: string, line: number): string | undefined {
  const found = owners.find(([, o]) =>
    o.step
      ? o.step.file === file && o.step.startLine <= line && line <= o.step.endLine
      : o.homes.some(
          (r) =>
            !('whole' in r) &&
            r.side === 'new' &&
            r.file === file &&
            r.start <= line &&
            line <= r.end,
        ),
  );
  return found?.[0];
}

/**
 * Where line `line` of the review point's head is in the tour's head, by `between`'s diff
 * of the file. A line removed inside a hunk maps to the head line that follows it: the next
 * context or added line in the hunk, else the line just after the hunk. `null` when the file
 * is gone at the tour's head.
 */
function headLine(line: number, since: FileDiff | undefined): number | null {
  if (!since) return line;
  if (since.status === 'deleted') return null;
  let shift = 0;
  for (const h of since.hunks) {
    // A hunk without old lines inserts after `oldStart`, so that line itself stays put.
    if (h.oldLines === 0 ? line <= h.oldStart : line < h.oldStart) break;
    if (line < h.oldStart + h.oldLines) {
      const at = h.lines.findIndex((l) => l.kind !== 'add' && l.oldNo === line);
      const next = at < 0 ? undefined : h.lines.slice(at).find((l) => l.kind !== 'del');
      // With no new lines, `newStart` is the head line before the hunk.
      return next?.newNo ?? (h.newLines === 0 ? h.newStart + 1 : h.newStart + h.newLines);
    }
    shift += h.newLines - h.oldLines;
  }
  return line + shift;
}

/**
 * The head lines `file` adds, plus every place each run of added lines could slide to.
 * Git may line up repeated text (`}`, blank lines) differently in two diffs, so the same
 * change can show one line higher or lower. A run of head lines [a, b] slides up when line
 * a-1 has the text of line b, and down when line b+1 has the text of line a. Only lines
 * with the same text get marked this way, so this errs toward showing a line.
 */
function addedOrSlid(file: FileDiff): Set<number> {
  const out = new Set<number>();
  for (const h of file.hunks) {
    const text = new Map<number, string>();
    for (const l of h.lines)
      if (l.kind !== 'del' && l.newNo !== undefined) text.set(l.newNo, l.text);
    for (const [a, b] of addRuns(h.lines)) {
      for (let n = a; n <= b; n++) out.add(n);
      for (let lo = a, hi = b; text.has(lo - 1) && text.get(lo - 1) === text.get(hi); lo--, hi--) {
        out.add(lo - 1);
      }
      for (let lo = a, hi = b; text.has(hi + 1) && text.get(hi + 1) === text.get(lo); lo++, hi++) {
        out.add(hi + 1);
      }
    }
  }
  return out;
}

/** Runs of `add` lines next to each other in a hunk, as [first, last] head lines. */
function addRuns(lines: DiffLine[]): [number, number][] {
  const runs: [number, number][] = [];
  let run: [number, number] | undefined;
  for (const l of lines) {
    if (l.kind === 'add' && l.newNo !== undefined) {
      if (run) run[1] = l.newNo;
      else runs.push((run = [l.newNo, l.newNo]));
    } else {
      run = undefined;
    }
  }
  return runs;
}

function addedLines(file: FileDiff): LineChange[] {
  return lineChanges([file]).filter((c) => c.kind === 'add');
}

/** Deleted line texts with their counts, by old path. */
function deletedTexts(files: FileDiff[]): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  for (const change of lineChanges(files)) {
    if (change.kind !== 'del') continue;
    const counts = out.get(change.file) ?? new Map<string, number>();
    counts.set(change.text, (counts.get(change.text) ?? 0) + 1);
    out.set(change.file, counts);
  }
  return out;
}

/**
 * The texts the review point's PR adds, with their counts, by the tour's head path: a file
 * renamed between the two heads counts under its new path.
 */
function addedTextsAtHead(
  oldPr: FileDiff[],
  between: FileDiff[],
): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  for (const file of oldPr) {
    const headPath = between.find((f) => f.oldPath === file.path)?.path ?? file.path;
    const counts = out.get(headPath) ?? new Map<string, number>();
    for (const c of addedLines(file)) counts.set(c.text, (counts.get(c.text) ?? 0) + 1);
    out.set(headPath, counts);
  }
  return out;
}

/** How often `text` is in `file` in `byFile`. */
function count(byFile: Map<string, Map<string, number>>, file: string, text: string): number {
  return byFile.get(file)?.get(text) ?? 0;
}

function countTexts(changes: LineChange[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const c of changes) counts.set(c.text, (counts.get(c.text) ?? 0) + 1);
  return counts;
}

/** Use one `text` of `file` from `byFile`. False when none is left. */
function take(byFile: Map<string, Map<string, number>>, file: string, text: string): boolean {
  const counts = byFile.get(file);
  return counts !== undefined && takeText(counts, text);
}

/** Use one `text` from `counts`. False when none is left. */
function takeText(counts: Map<string, number>, text: string): boolean {
  const n = counts.get(text) ?? 0;
  if (n === 0) return false;
  counts.set(text, n - 1);
  return true;
}

function sortedUnique(lines: number[]): number[] {
  return [...new Set(lines)].sort((a, b) => a - b);
}
