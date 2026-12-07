import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { PlacedProblem } from '../shared/problems.js';
import { isOlderDraft, type Draft, type ReviewEvent, type ReviewThread } from '../shared/review.js';
import type { Tour } from '../shared/tour.js';
import { markReviewed } from './api.js';
import type { RevealPlace } from './code-lines.js';
import { errorText } from './errors.js';
import { homeAt, homeFile, homeTitle, unseenForReview } from './homes.js';
import { LevelChip } from './ProblemCard.js';
import { useProblemsContext } from './ProblemsContext.js';
import { safeHref } from './safe-href.js';
import { OLDER_DRAFT_NOTICE } from './Thread.js';
import type { ReviewState } from './useReview.js';

/** What the reviewer typed and picked; kept by the caller so closing the panel keeps it. */
export type ReviewDraftText = { event: ReviewEvent; body: string };

type Props = {
  review: ReviewState;
  text: ReviewDraftText;
  onTextChange: (text: ReviewDraftText) => void;
  tour: Tour;
  isSeen: (homeId: string) => boolean;
  /**
   * Opens a home of the tour. `at` is the place to bring into view there; without it, the
   * start of the home.
   */
  onOpenHome: (homeId: string, at?: RevealPlace) => void;
  /** Opens a file at a line, for places no home owns (the code view's jump). */
  onJump: (file: string, line: number, at?: RevealPlace) => void;
  onClose: () => void;
  /** After a review is sent or a review point is saved: what changed since then is new. */
  onReviewed?: () => void;
};

const EVENTS: Array<{ event: ReviewEvent; label: string }> = [
  { event: 'COMMENT', label: 'Comment' },
  { event: 'APPROVE', label: 'Approve' },
  { event: 'REQUEST_CHANGES', label: 'Request changes' },
];

const OWN_PR_REASON = "You can't approve your own PR on GitHub.";

const SAVED_TEXT = 'Saved. Next time, pr-tour shows what changed after this point.';

/** A place in the code: what the panel shows and where a click goes. */
type Place = { path: string; side: 'new' | 'old' | null; start: number; end: number };

/** A thread without a line (or a side) is file-level: it has no line to open. */
function threadPlace(thread: ReviewThread): Place {
  if (thread.line === null || thread.side === null) {
    return { path: thread.path, side: null, start: 1, end: 1 };
  }
  const end = thread.line;
  return { path: thread.path, side: thread.side, start: thread.startLine ?? end, end };
}

function lines(start: number, end: number): string {
  return start === end ? `${start}` : `${start}–${end}`;
}

/** "src/a.ts:5", "src/a.ts:2–4", "src/a.ts:5 (old)", or just the path for a file-level place. */
function placeText(place: Place): string {
  if (place.side === null) return place.path;
  const old = place.side === 'old' ? ' (old)' : '';
  return `${place.path}:${lines(place.start, place.end)}${old}`;
}

/** The first line of `text`, cut to a short preview. */
function preview(text: string): string {
  const first = text.split('\n').find((l) => l.trim() !== '') ?? '';
  return first.length > 80 ? `${first.slice(0, 79)}…` : first;
}

/** "3 possible problems are not marked", "1 possible problem is not marked". */
function unmarkedText(n: number): string {
  return n === 1 ? '1 possible problem is not marked' : `${n} possible problems are not marked`;
}

/** "You marked 1 as a real problem", "You marked 2 as real problems". */
function realText(n: number): string {
  return n === 1 ? 'You marked 1 as a real problem' : `You marked ${n} as real problems`;
}

/**
 * A problem has a place to go to: its home, or a line of the PR on the head side when no
 * home holds it.
 */
function canGoTo(problem: PlacedProblem): boolean {
  return problem.homeId !== null || (problem.at.kind === 'line' && problem.at.side === 'new');
}

/**
 * One possible problem in the approve reminder: its level, its title and "Go to it". A
 * PR-wide problem has no place to go: its title links to its page (a CI run) instead.
 */
function ProblemRow({
  problem,
  onGoTo,
}: {
  problem: PlacedProblem;
  onGoTo?: (problem: PlacedProblem) => void;
}): ReactNode {
  const href = problem.at.kind === 'pr' && problem.url !== undefined ? safeHref(problem.url) : null;
  return (
    <li>
      <LevelChip level={problem.level} />{' '}
      {href ? (
        <a href={href} target="_blank" rel="noreferrer">
          {problem.title}
        </a>
      ) : (
        problem.title
      )}
      {onGoTo && canGoTo(problem) && (
        <>
          {' '}
          <button type="button" className="link-button" onClick={() => onGoTo(problem)}>
            Go to it
          </button>
        </>
      )}
    </li>
  );
}

/**
 * The review: pending drafts and unresolved threads (each opens its place), a summary, the
 * event, and Submit. Approving with possible problems that are not marked, problems marked
 * real, or unseen items first lists them. Nothing reaches GitHub before Submit. "Done
 * reviewing" saves a review point without posting anything.
 */
export function ReviewPanel({
  review,
  text,
  onTextChange,
  tour,
  isSeen,
  onOpenHome,
  onJump,
  onClose,
  onReviewed,
}: Props) {
  const reasonId = useId();
  const groupName = useId();
  const { event, body } = text;
  const heading = useRef<HTMLHeadingElement>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // "Done reviewing": saving, saved (until the panel closes or the tour changes), or failed.
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const tourKey = `${tour.headSha} ${tour.createdAt}`;
  const [savedFor, setSavedFor] = useState(tourKey);
  if (savedFor !== tourKey) {
    setSavedFor(tourKey);
    setSaved(false);
    setSaveError(null);
  }

  const own = review.viewerIsAuthor;
  // On their own PR the author can only comment, whatever was picked before.
  const chosen: ReviewEvent = own ? 'COMMENT' : event;
  const approving = chosen === 'APPROVE';
  const unseen = approving ? unseenForReview(tour, isSeen) : [];
  // Worst first, as the context keeps them. "Not a problem" ones are left out.
  const { problems, markOf, onGoTo } = useProblemsContext();
  const unmarked = approving ? problems.filter((p) => markOf(p.key) === undefined) : [];
  const real = approving ? problems.filter((p) => markOf(p.key) === 'real') : [];
  const remind = unseen.length > 0 || unmarked.length > 0 || real.length > 0;
  const { drafts, submitError } = review;
  // "Review sent" is about the last review: a new draft starts the next one.
  const [draftCount, setDraftCount] = useState(drafts.length);
  if (drafts.length !== draftCount) {
    setDraftCount(drafts.length);
    if (drafts.length > draftCount) setSent(null);
  }
  const unresolved = review.threads.filter((t) => !t.resolved);
  // GitHub needs a body to request changes, and a body or a comment for a comment review.
  const blank = body.trim() === '';
  const missing =
    chosen === 'REQUEST_CHANGES' && blank
      ? 'Request changes needs a summary.'
      : chosen === 'COMMENT' && blank && drafts.length === 0
        ? 'Write a summary or add a comment first.'
        : null;

  // Opening the panel takes focus there, so Tab and Esc work in it right away.
  useEffect(() => {
    heading.current?.focus();
  }, []);

  /**
   * Opens the home that owns the place and shows its file, else the file at the line. A
   * file-level place is owned only by a whole-file home; without one it opens at the top.
   * The code view then scrolls to the line, or to the comments on the file when the item is
   * shown there (`inFileBlock`: an outdated thread, a draft made on an older version).
   */
  function go(place: Place, inFileBlock = false) {
    const at: RevealPlace =
      inFileBlock || place.side === null
        ? { path: place.path, side: null, line: null }
        : { path: place.path, side: place.side, line: place.end };
    const home = homeAt(tour, place.path, place.side, place.start, place.end);
    if (home && homeFile(home) === place.path) onOpenHome(home.id, at);
    else onJump(place.path, place.side === null ? 1 : place.end, at);
  }

  function draftPlace(draft: Draft): { text: string; place: Place | null; inFileBlock: boolean } {
    if (draft.kind === 'comment') {
      const place = {
        path: draft.path,
        side: draft.side,
        start: draft.startLine,
        end: draft.endLine,
      };
      return { text: placeText(place), place, inFileBlock: isOlderDraft(draft, tour.headSha) };
    }
    const thread = review.threads.find((t) => t.id === draft.threadId);
    return thread
      ? {
          text: `reply in ${thread.path}`,
          place: threadPlace(thread),
          inFileBlock: thread.outdated,
        }
      : { text: 'reply', place: null, inFileBlock: false };
  }

  async function remove(id: number) {
    setDeleteError(null);
    try {
      await review.remove(id);
    } catch (err) {
      setDeleteError(errorText(err));
    }
  }

  async function submit() {
    // The review is of the tour shown here; the server refuses it if the tour has changed.
    const result = await review.submit(chosen, body, tour.headSha);
    if (result) {
      setSent(result.url);
      setSaved(false);
      onTextChange({ event: 'COMMENT', body: '' });
      onReviewed?.();
    }
  }

  /** Saves a review point at the tour's head. Nothing goes to GitHub. */
  async function done() {
    setSaving(true);
    setSaved(false);
    setSaveError(null);
    try {
      await markReviewed(tour.repo, tour.pr, tour.headSha);
      setSaved(true);
      onReviewed?.();
    } catch (err) {
      setSaveError(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="review-panel" aria-label="Review">
      <div className="review-panel-head">
        <h2 ref={heading} tabIndex={-1}>
          Review
        </h2>
        <button type="button" className="link-button" onClick={onClose}>
          Close
        </button>
      </div>

      {review.state === 'loading' && <p className="muted">Loading comments…</p>}
      {review.state === 'error' && (
        <p className="error" role="alert">
          Could not load comments: {review.error}
        </p>
      )}
      {review.state === 'ready' && review.error !== undefined && (
        <p className="muted refresh-note" title={review.error}>
          Couldn't refresh comments
        </p>
      )}

      {sent !== null && (
        <p className="review-sent" role="status">
          Review sent.{' '}
          <a href={sent} target="_blank" rel="noreferrer" onClick={onClose}>
            View it on GitHub
          </a>
        </p>
      )}

      <h3 className="review-panel-title">Pending comments</h3>
      {drafts.length === 0 ? (
        <p className="muted">No pending comments.</p>
      ) : (
        <ul className="review-list" aria-label="Pending comments">
          {drafts.map((draft) => {
            const { text, place, inFileBlock } = draftPlace(draft);
            // By the tour shown, like the code view places drafts: the review may still know
            // the head from before a rebuild.
            const older = isOlderDraft(draft, tour.headSha);
            const failed = submitError?.failedDraftId === draft.id;
            return (
              <li key={draft.id} className={failed ? 'failed' : undefined}>
                <div className="review-item-head">
                  {place ? (
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => go(place, inFileBlock)}
                    >
                      {text}
                    </button>
                  ) : (
                    <span>{text}</span>
                  )}
                  {older && <span className="older-label">older version</span>}
                  {failed && <span className="failed-label">Not sent</span>}
                  <button
                    type="button"
                    className="link-button review-delete"
                    aria-label={`Delete draft on ${text}`}
                    // A draft deleted while the review is sent would still be sent.
                    disabled={review.submitting}
                    onClick={() => void remove(draft.id)}
                  >
                    Delete
                  </button>
                </div>
                <p className="review-preview">{preview(draft.body)}</p>
                {older && <p className="older-notice">{OLDER_DRAFT_NOTICE}</p>}
              </li>
            );
          })}
        </ul>
      )}
      {deleteError !== null && (
        <p className="error" role="alert">
          Could not delete the draft: {deleteError}
        </p>
      )}

      {unresolved.length > 0 && (
        <>
          <h3 className="review-panel-title">Unresolved threads</h3>
          <ul className="review-list" aria-label="Unresolved threads">
            {unresolved.map((thread) => {
              const place = threadPlace(thread);
              const first = thread.comments[0];
              return (
                <li key={thread.id}>
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => go(place, thread.outdated)}
                  >
                    {placeText(place)}
                  </button>
                  {first && (
                    <p className="review-preview">
                      {first.author}: {preview(first.body)}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}

      <label className="review-summary-label" htmlFor={`${groupName}-summary`}>
        Summary
      </label>
      <textarea
        id={`${groupName}-summary`}
        className="review-summary"
        value={body}
        onChange={(e) => {
          // A new summary starts the next review: "Review sent" was about the last one.
          setSent(null);
          onTextChange({ event, body: e.target.value });
        }}
      />

      <fieldset
        className="review-events"
        role="radiogroup"
        aria-label="Review event"
        aria-describedby={own ? reasonId : undefined}
      >
        {EVENTS.map(({ event: value, label }) => (
          <label key={value}>
            <input
              type="radio"
              name={groupName}
              value={value}
              checked={chosen === value}
              disabled={own && value !== 'COMMENT'}
              onChange={() => onTextChange({ event: value, body })}
            />
            {label}
          </label>
        ))}
        {own && (
          <p id={reasonId} className="muted">
            {OWN_PR_REASON}
          </p>
        )}
      </fieldset>

      {unmarked.length > 0 && (
        <section className="approve-reminder" aria-label="Possible problems not marked">
          <p>{unmarkedText(unmarked.length)}</p>
          <ul className="approve-problems">
            {unmarked.map((p) => (
              <ProblemRow key={p.key} problem={p} onGoTo={onGoTo} />
            ))}
          </ul>
        </section>
      )}

      {real.length > 0 && (
        <section className="approve-reminder" aria-label="Problems you marked real">
          <p>{realText(real.length)}</p>
          <ul className="approve-problems">
            {real.map((p) => (
              <ProblemRow key={p.key} problem={p} onGoTo={onGoTo} />
            ))}
          </ul>
        </section>
      )}

      {unseen.length > 0 && (
        <section className="approve-reminder" aria-label="Not seen yet">
          <p>
            You haven't seen {unseen.length} {unseen.length === 1 ? 'item' : 'items'}
          </p>
          <ul>
            {unseen.map((home) => (
              <li key={home.id}>
                {homeTitle(home)}{' '}
                <button type="button" className="link-button" onClick={() => onOpenHome(home.id)}>
                  Go to it
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {submitError && (
        <p className="error" role="alert">
          {submitError.message}
        </p>
      )}
      {saveError !== null && (
        <p className="error" role="alert">
          Could not save the review point: {saveError}
        </p>
      )}
      {saved && (
        <p className="review-sent" role="status">
          {SAVED_TEXT}
        </p>
      )}
      <div className="review-actions">
        <button
          type="button"
          className="primary"
          disabled={review.submitting || missing !== null}
          onClick={() => void submit()}
        >
          {remind ? 'Approve anyway' : 'Submit review'}
        </button>
        <button
          type="button"
          // Same rule as submit, less the summary: a review point needs none.
          disabled={review.submitting || saving}
          onClick={() => void done()}
        >
          Done reviewing
        </button>
        {missing !== null && sent === null && <span className="muted">{missing}</span>}
      </div>
    </section>
  );
}
