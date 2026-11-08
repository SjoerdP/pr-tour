import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ClaudeCheckStatus, ProblemMark, ProblemsResponse } from '../shared/api.js';
import {
  botLevel,
  botName,
  botTitle,
  mergeProblems,
  placeProblems,
  sortProblems,
  type Problem,
} from '../shared/problems.js';
import type { ReviewThread } from '../shared/review.js';
import type { Tour } from '../shared/tour.js';
import { getProblems, setProblemMark, startClaudeCheck } from './api.js';
import { errorText } from './errors.js';
import type { ProblemsValue } from './ProblemsContext.js';

/** How often CI results are read again while CI runs. */
const PENDING_POLL_MS = 60_000;

/** How often the problems are read again while Claude's check runs. */
const CLAUDE_POLL_MS = 10_000;

/**
 * The numbers of the last result, kept while the check runs again, as its problems are still
 * listed. The server does the same; a failed check with no problems has nothing to keep.
 */
function kept(claude: ClaudeCheckStatus): Partial<ClaudeCheckStatus> {
  const { ranAt, ms, found, dropped } = claude;
  const keep = ranAt !== undefined && (claude.state === 'done' || (found ?? 0) > 0);
  if (!keep) return {};
  return {
    ranAt,
    ...(ms !== undefined && { ms }),
    ...(found !== undefined && { found }),
    ...(dropped !== undefined && { dropped }),
  };
}

/** An open bot thread as a possible problem; resolved and outdated threads are none. */
function botProblem(thread: ReviewThread): Problem | null {
  const first = thread.comments[0];
  if (!thread.bot || thread.resolved || thread.outdated || !first) return null;
  const source = botName(first.author);
  return {
    key: `bot|${thread.id}`,
    level: botLevel(first.author, first.body),
    title: botTitle(first.body) || `Comment by ${source}`,
    sources: [source],
    at:
      thread.side !== null && thread.line !== null
        ? { kind: 'line', file: thread.path, side: thread.side, line: thread.line }
        : { kind: 'file', file: thread.path },
    url: first.url,
    threadId: thread.id,
  };
}

/**
 * The tour's possible problems: CI's, read from the server for the tour's head commit, and
 * the open review threads of bots. Read again every minute while CI runs, and every 10 s
 * while Claude's check runs.
 *
 * `startClaude` starts Claude's check: it shows as running at once, and the problems are read
 * again as soon as the server has started it.
 *
 * `setMark` shows the mark at once and saves it in the background. If saving fails the
 * mark is taken back and `error` says so, next to the marks of problem `errorKey`.
 */
export function useProblems(
  repo: string,
  pr: number,
  tour: Tour | null,
  threads: ReviewThread[],
): ProblemsValue {
  // A rebuild is a new tour: its CI results are read again.
  const tourKey = tour ? `${tour.headSha} ${tour.createdAt}` : null;
  const [read, setRead] = useState<{
    key: string;
    answer: ProblemsResponse | null;
    failed: string | null;
    /** After a failed read: the check's state from the last good read of this tour. */
    claude?: ProblemsResponse['claude'] | null;
  } | null>(null);
  const [round, setRound] = useState(0);
  // Marks set here that the server may not have sent back yet; null: taken away.
  const [local, setLocal] = useState<Record<string, ProblemMark | null>>({});
  const [failure, setFailure] = useState<{ key: string; text: string } | null>(null);
  // Claude's check was started here, at `startedAt`: until a read sent after the start (round
  // `round` or later) comes back, it shows as running.
  const [starting, setStarting] = useState<{
    key: string;
    round: number;
    startedAt: string;
  } | null>(null);
  const roundNow = useRef(round);
  useEffect(() => {
    roundNow.current = round;
  }, [round]);
  const [startFailure, setStartFailure] = useState<{ key: string; text: string } | null>(null);

  useEffect(() => {
    if (tourKey === null) return;
    let live = true;
    getProblems(repo, pr).then(
      (answer) => {
        if (!live) return;
        setRead({ key: tourKey, answer, failed: null });
        // A read sent after the start: the server's own state of the check takes over.
        setStarting((s) => (s !== null && round >= s.round ? null : s));
      },
      (err: unknown) => {
        if (!live) return;
        // One failed read does not lose the check: its last known state stays, and so does
        // the 10 s poll while it runs.
        setRead((prev) => ({
          key: tourKey,
          answer: null,
          failed: errorText(err),
          claude: prev?.key === tourKey ? (prev.answer?.claude ?? prev.claude ?? null) : null,
        }));
        setStarting((s) => (s !== null && round >= s.round ? null : s));
      },
    );
    return () => {
      live = false;
    };
  }, [repo, pr, tourKey, round]);

  const current = read !== null && read.key === tourKey ? read : null;
  const answer = current?.answer ?? null;
  const pending = answer?.pending ?? false;

  const serverClaude = answer?.claude ?? current?.claude ?? null;
  const claudeRunning = serverClaude?.state === 'running';
  useEffect(() => {
    if (!pending && !claudeRunning) return;
    const timer = setTimeout(
      () => setRound((r) => r + 1),
      claudeRunning ? CLAUDE_POLL_MS : PENDING_POLL_MS,
    );
    return () => clearTimeout(timer);
    // Each read sets the next timer, even when it answered the same as the one before.
  }, [pending, claudeRunning, read]);

  const startClaude = useCallback(() => {
    if (tourKey === null) return;
    const key = tourKey;
    setStartFailure(null);
    // No read counts until the server has started the check.
    setStarting({ key, round: Infinity, startedAt: new Date().toISOString() });
    startClaudeCheck(repo, pr).then(
      () => {
        const next = roundNow.current + 1;
        setStarting((s) => (s?.key === key ? { ...s, round: next } : s));
        setRound(next);
      },
      (err: unknown) => {
        setStarting(null);
        setStartFailure({ key, text: `Could not start Claude's check: ${errorText(err)}` });
      },
    );
  }, [repo, pr, tourKey]);

  const problems = useMemo(() => {
    if (!tour) return [];
    const bot = threads.map(botProblem).filter((p): p is Problem => p !== null);
    const ci = answer?.problems ?? [];
    return sortProblems(tour, placeProblems(tour, mergeProblems([...ci, ...bot])));
  }, [tour, threads, answer]);

  const markOf = useCallback(
    (key: string): ProblemMark | undefined =>
      key in local ? (local[key] ?? undefined) : answer?.marks[key],
    [local, answer],
  );

  const setMark = useCallback(
    (key: string, mark: ProblemMark | null) => {
      const before = markOf(key) ?? null;
      setLocal((prev) => ({ ...prev, [key]: mark }));
      setProblemMark(repo, pr, key, mark).then(
        () => setFailure(null),
        (err: unknown) => {
          setLocal((prev) => ({ ...prev, [key]: before }));
          setFailure({ key, text: `Could not save the mark: ${errorText(err)}` });
        },
      );
    },
    [repo, pr, markOf],
  );

  const loading = tourKey !== null && current === null;
  const outdated = answer?.outdated ?? false;
  const note =
    current?.failed != null
      ? `Could not read possible problems: ${current.failed}`
      : (answer?.error ?? null);
  const error = failure?.text ?? null;
  const errorKey = failure?.key ?? null;
  const startedAt = starting !== null && starting.key === tourKey ? starting.startedAt : null;
  const claude = useMemo(
    () =>
      serverClaude !== null && startedAt !== null && serverClaude.state !== 'running'
        ? {
            enabled: serverClaude.enabled,
            state: 'running' as const,
            startedAt,
            ...kept(serverClaude),
          }
        : serverClaude,
    [serverClaude, startedAt],
  );
  const claudeError =
    startFailure !== null && startFailure.key === tourKey ? startFailure.text : null;
  // One value while nothing changed, so the views that read it do not render again.
  return useMemo(
    () => ({
      problems,
      markOf,
      setMark,
      loading,
      pending,
      outdated,
      note,
      error,
      errorKey,
      claude,
      startClaude,
      claudeError,
    }),
    [
      problems,
      markOf,
      setMark,
      loading,
      pending,
      outdated,
      note,
      error,
      errorKey,
      claude,
      startClaude,
      claudeError,
    ],
  );
}
