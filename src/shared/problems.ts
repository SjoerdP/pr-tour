// Possible problems: warnings from CI, review bots and Claude's check, placed on the tour's homes.

import type { Level, Problem, ProblemAt } from './problem-schema.js';
import { homeIds, type Range, type Tour } from './tour.js';

export {
  LevelSchema,
  ProblemAtSchema,
  ProblemSchema,
  type Level,
  type Problem,
  type ProblemAt,
} from './problem-schema.js';

export const LEVEL_LABEL: Record<Level, string> = {
  bug: 'Likely bug',
  risk: 'Risk',
  look: 'Worth a look',
};

export const LEVEL_ORDER: Level[] = ['bug', 'risk', 'look'];

/** What one source said about a problem that merged into another: its own title and reason. */
export type MergedText = { sources: string[]; title: string; why?: string };

/**
 * A problem as the web app shows it. After a merge, `merged` keeps the title and reason of each
 * problem that folded into it, so each source's own text stays one click away. Never stored.
 */
export type ShownProblem = Problem & { merged?: MergedText[] };

/** A problem with the home (foundation, step or other item) it belongs to, if any. */
export type PlacedProblem = ShownProblem & { homeId: string | null };

type Home = { id: string; homes: Range[] };

/** Every home with its ranges: steps first, then foundations, then other items. */
function homesInPlaceOrder(tour: Tour): Home[] {
  return [
    ...tour.flows.flatMap((flow) => flow.steps),
    ...tour.foundations,
    ...tour.other.flatMap((g) => g.items),
  ];
}

function rangeHolds(r: Range, file: string, side: 'new' | 'old', line: number): boolean {
  return !('whole' in r) && r.file === file && r.side === side && r.start <= line && line <= r.end;
}

function placeOne(tour: Tour, at: ProblemAt): string | null {
  const steps = tour.flows.flatMap((flow) => flow.steps);
  switch (at.kind) {
    case 'line': {
      const step =
        at.side === 'new'
          ? steps.find((s) => s.file === at.file && s.startLine <= at.line && at.line <= s.endLine)
          : undefined;
      if (step) return step.id;
      const home = homesInPlaceOrder(tour).find((h) =>
        h.homes.some((r) => rangeHolds(r, at.file, at.side, at.line)),
      );
      return home?.id ?? null;
    }
    case 'step':
      return steps.find((s) => s.tests.some((t) => t.name === at.test))?.id ?? null;
    case 'file':
      return (
        homesInPlaceOrder(tour).find((h) => h.homes.some((r) => r.file === at.file))?.id ?? null
      );
    case 'pr':
      return null;
  }
}

/** Puts each problem on the home it is about; `homeId: null` when no home holds it. */
export function placeProblems(tour: Tour, problems: ShownProblem[]): PlacedProblem[] {
  return problems.map((p) => ({ ...p, homeId: placeOne(tour, p.at) }));
}

const MERGE_DISTANCE = 2;

function worse(a: Level, b: Level): Level {
  return LEVEL_ORDER.indexOf(a) <= LEVEL_ORDER.indexOf(b) ? a : b;
}

/** The source name Claude's check gives its problems. */
export const CLAUDE_SOURCE = 'Claude';

/** Who gives the text when problems merge: a bot thread, then Claude, then the rest. */
function rank(p: Problem): number {
  if (p.threadId !== undefined) return 0;
  if (p.sources.includes(CLAUDE_SOURCE)) return 1;
  return 2;
}

/**
 * Folds line problems that say the same thing into one. Two line problems on the same file
 * and side, at most 2 lines apart, merge when one is a bot thread or from Claude: free text
 * that can match what a linter says. The thread, else the Claude problem, keeps its key,
 * title, text and place; it takes the worst level and every source. Two problems from
 * neither never merge (two linter lines are two findings), and two threads or two Claude
 * problems stay two: each shows as itself. Claude problems fold into a thread first, then
 * the rest fold into the nearest thread or Claude problem that did not merge (a thread on a
 * tie), so a problem never joins one more than 2 lines away. Each problem that folds in
 * leaves its own sources, title and reason in `merged`.
 */
export function mergeProblems(problems: Problem[]): ShownProblem[] {
  const absorbed = new Set<Problem>();
  const merged = new Map<Problem, ShownProblem>();
  const lines = problems.filter((p) => p.at.kind === 'line');
  const nearest = (p: Problem, targets: Problem[]): Problem | undefined => {
    if (p.at.kind !== 'line') return undefined;
    const at = p.at;
    let best: Problem | undefined;
    let bestDistance = Infinity;
    for (const t of targets) {
      if (t.at.kind !== 'line' || t.at.file !== at.file || t.at.side !== at.side) continue;
      const distance = Math.abs(t.at.line - at.line);
      if (distance > MERGE_DISTANCE) continue;
      if (distance < bestDistance || (distance === bestDistance && best && rank(t) < rank(best))) {
        best = t;
        bestDistance = distance;
      }
    }
    return best;
  };
  const fold = (p: Problem, target: Problem) => {
    const now: ShownProblem = merged.get(target) ?? target;
    merged.set(target, {
      ...now,
      level: worse(now.level, p.level),
      sources: [...new Set([...now.sources, ...p.sources])],
      merged: [
        ...(now.merged ?? []),
        { sources: p.sources, title: p.title, ...(p.why !== undefined && { why: p.why }) },
      ],
    });
    absorbed.add(p);
  };
  const threads = lines.filter((p) => rank(p) === 0);
  const claude = lines.filter((p) => rank(p) === 1);
  for (const p of claude) {
    const t = nearest(p, threads);
    if (t) fold(p, t);
  }
  for (const p of lines.filter((q) => rank(q) === 2)) {
    const t = nearest(p, [...threads, ...claude.filter((c) => !absorbed.has(c))]);
    if (t) fold(p, t);
  }
  return problems.filter((p) => !absorbed.has(p)).map((p) => merged.get(p) ?? p);
}

/** Worst level first, then PR-wide problems, then tour order (unplaced last), then line. */
export function sortProblems(tour: Tour, placed: PlacedProblem[]): PlacedProblem[] {
  const order = new Map(homeIds(tour).map((id, i) => [id, i]));
  const rank = (p: PlacedProblem): [number, number, number, number] => [
    LEVEL_ORDER.indexOf(p.level),
    p.at.kind === 'pr' ? 0 : 1,
    p.homeId === null ? Infinity : (order.get(p.homeId) ?? Infinity),
    p.at.kind === 'line' ? p.at.line : 0,
  ];
  const ranked = placed.map((p) => ({ p, r: rank(p) }));
  ranked.sort(({ r: a }, { r: b }) => a[0] - b[0] || a[1] - b[1] || cmp(a[2], b[2]) || a[3] - b[3]);
  return ranked.map(({ p }) => p);
}

/** Compares numbers that may be Infinity (Infinity - Infinity is NaN). */
function cmp(a: number, b: number): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

/**
 * Review bots pr-tour knows by name. Any other bot still counts: it shows its login (without
 * `[bot]`) and its comments are `look`. To add a bot, add one row: its login, the name people
 * know it by, and the labels in its comments that mean a higher level (the first match wins).
 */
const BOTS: { login: string; name: string; levels: { match: string | RegExp; level: Level }[] }[] =
  [
    // CodeRabbit marks its comments `_⚠️ Potential issue_` or `_🛠️ Refactor suggestion_`.
    {
      login: 'coderabbitai',
      name: 'CodeRabbit',
      levels: [{ match: 'Potential issue', level: 'risk' }],
    },
    // Copilot's review comments carry no level.
    { login: 'copilot-pull-request-reviewer', name: 'Copilot', levels: [] },
  ];

function bareLogin(login: string): string {
  return login.replace(/\[bot\]$/, '');
}

/** The name a bot is shown by: `coderabbitai[bot]` → `CodeRabbit`; an unknown bot shows its login. */
export function botName(login: string): string {
  const bare = bareLogin(login);
  return BOTS.find((b) => b.login === bare)?.name ?? bare;
}

/** The level of a bot's comment, from that bot's own labels; `look` when none matches. */
export function botLevel(login: string, body: string): Level {
  const bot = BOTS.find((b) => b.login === bareLogin(login));
  const row = bot?.levels.find(({ match }) =>
    typeof match === 'string' ? body.includes(match) : match.test(body),
  );
  return row?.level ?? 'look';
}

/** A line of only emoji, `*` and `_` (and spaces). */
const DECORATION_ONLY = /^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\uFE0F|\u200D|[*_\s])*$/u;
/** A short italic label such as `_⚠️ Potential issue_` or `_🟠 Major_`. */
const ITALIC_LABEL = /^_[^_]{1,30}_$/u;

/**
 * A label line bots put above the actual comment: only italic labels and emoji, maybe split
 * by `|`, as in CodeRabbit's `_⚠️ Potential issue_ | _🟠 Major_`.
 */
function isLabelLine(line: string): boolean {
  return line
    .split('|')
    .map((part) => part.trim())
    .every((part) => ITALIC_LABEL.test(part) || DECORATION_ONLY.test(part));
}
/** `**x**`, `__x__`, `*x*`, `_x_` or `` `x` `` around words, not inside them (snake_case stays). */
const MARKDOWN_AROUND = /(?<![\w*_`])(\*\*|__|\*|_|`)(?=\S)(.+?)(?<=\S)\1(?![\w*_`])/gu;
const TITLE_MAX = 100;

/** A short title for a bot comment: its first line that says something, without markdown. */
export function botTitle(body: string): string {
  const line = body
    .split('\n')
    .map((l) => l.trim())
    .find((l) => !isLabelLine(l));
  if (line === undefined) return '';
  let title = line;
  for (let prev = ''; prev !== title;) {
    prev = title;
    title = title.replace(MARKDOWN_AROUND, '$2');
  }
  return title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1).trimEnd()}…` : title;
}

/** Whether a GitHub login is a bot's, by its `[bot]` suffix. */
export function isBotLogin(login: string): boolean {
  return login.endsWith('[bot]');
}
