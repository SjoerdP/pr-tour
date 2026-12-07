import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import type { ClaudeCheckStatus, PrSummary, SinceReview } from '../shared/api.js';
import { progressHomeIds, type Analysis, type Tour } from '../shared/tour.js';
import type { RevealPlace } from './code-lines.js';
import { durationText } from './duration.js';
import { inKeepOpenArea, keepsReviewOpen } from './keep-review-open.js';
import { useProblemsContext } from './ProblemsContext.js';
import { isReviewColumn } from './review-column.js';
import { ReviewPanel, type ReviewDraftText } from './ReviewPanel.js';
import { safeHref } from './safe-href.js';
import { withKey } from './shortcuts.js';
import type { ReviewState } from './useReview.js';

const EMPTY_REVIEW_TEXT: ReviewDraftText = { event: 'COMMENT', body: '' };

type Props = {
  pr: PrSummary;
  tour: Tour | null;
  isSeen: (homeId: string) => boolean;
  /** What changed since the last review (null: no answer yet, or the request failed). */
  since: SinceReview | null;
  /** The "Only changes" switch, shown with a `ready` answer. */
  onlyChanges: boolean;
  onOnlyChanges: (on: boolean) => void;
  /** The PR overview is shown in place of the step. */
  overviewOpen: boolean;
  /** Opens or closes the overview. */
  onOverview: () => void;
  /** "About this PR" is shown. */
  aboutOpen: boolean;
  onAboutChange: (open: boolean) => void;
  /**
   * The Review panel is shown. The tour screen keeps this, as it gives the panel a column
   * on wide windows.
   */
  reviewOpen: boolean;
  onReviewChange: (open: boolean) => void;
  /** The PR's review, done in the Review panel. */
  review: ReviewState;
  /** Opens a home, or a file at a line: where the Review panel's items jump to. */
  onOpenHome: (homeId: string, at?: RevealPlace) => void;
  onJump: (file: string, line: number, at?: RevealPlace) => void;
  /** After a review is sent or a review point is saved in the Review panel. */
  onReviewed?: () => void;
};

/**
 * One line above the tour: back to the inbox, the PR, a short status, a GitHub link (new
 * tab), "Overview", which opens and closes the PR overview, "About this PR", which shows
 * the tour summary and check problems, and "Review", which opens the review panel. A click
 * outside a panel closes it (not the review panel when it has a column).
 */
export function TopBar({
  pr,
  tour,
  isSeen,
  since,
  onlyChanges,
  onOnlyChanges,
  overviewOpen,
  onOverview,
  aboutOpen,
  onAboutChange,
  reviewOpen: reviewChoice,
  onReviewChange: setReviewOpen,
  review,
  onOpenHome,
  onJump,
  onReviewed,
}: Props) {
  const panelId = useId();
  const reviewPanelId = useId();
  const open = tour !== null && aboutOpen;
  const panel = useRef<HTMLElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  // Moving through the tour does not close the review panel: it lives here, not in the step.
  const reviewOpen = tour !== null && reviewChoice;
  const reviewBox = useRef<HTMLDivElement>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  // The summary and event outlive the panel: closing it must not lose what was typed.
  // Kept per PR, so another PR in the same view starts empty.
  const prKey = `${pr.repo}#${pr.number}`;
  const [storedText, setStoredText] = useState<{ key: string; text: ReviewDraftText } | null>(null);
  const reviewText = storedText?.key === prKey ? storedText.text : EMPTY_REVIEW_TEXT;
  const setReviewText = (text: ReviewDraftText) => setStoredText({ key: prKey, text });

  useEffect(() => {
    if (!reviewOpen) return;
    // Over the code (narrow window): clicks on navigation (outline, step bar, this bar) keep
    // it open; others close it. As a column (wide window) it covers nothing, so no outside
    // click closes it: closing would move the code under a press (a drag over line numbers).
    function onMouseDown(event: MouseEvent) {
      if (isReviewColumn()) return;
      const target = event.target as Node | null;
      if (reviewBox.current?.contains(target) || reviewButton.current?.contains(target)) return;
      if (inKeepOpenArea(target)) return;
      setReviewOpen(false);
    }
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [reviewOpen, setReviewOpen]);

  /** Esc inside the panel closes it and puts focus back on the Review button. */
  function onReviewKeyDown(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    // The tour's own Esc (back from a jump) must not run as well.
    event.stopPropagation();
    closeReview();
  }

  function closeReview() {
    setReviewOpen(false);
    reviewButton.current?.focus();
  }

  function toggleReview() {
    if (!reviewOpen) onAboutChange(false);
    setReviewOpen(!reviewOpen);
  }

  useEffect(() => {
    if (!open) return;
    function onMouseDown(event: MouseEvent) {
      const target = event.target as Node | null;
      if (panel.current?.contains(target) || button.current?.contains(target)) return;
      onAboutChange(false);
    }
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [open, onAboutChange]);

  const { claude } = useProblemsContext();
  const claudeLine = claudeCheckText(claude);
  const problems = tour?.check.problems ?? [];
  const drafts = review.drafts.length;
  const githubHref = safeHref(pr.url);

  return (
    <header className="topbar" {...keepsReviewOpen}>
      <a className="button-link" href="/">
        ← Inbox
      </a>
      <h1 className="topbar-title" title={`${pr.repo}#${pr.number} ${pr.title}`}>
        <span className="pr-number">
          {pr.repo}#{pr.number}
        </span>{' '}
        <a href={pr.url}>{pr.title}</a>
      </h1>
      {tour && <p className="topbar-meta">{status(tour, isSeen)}</p>}
      {tour && since && (
        <SinceLine tour={tour} since={since} on={onlyChanges} onChange={onOnlyChanges} />
      )}
      {githubHref !== null && (
        <a
          className="button-link"
          href={githubHref}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Open on GitHub"
          title="Open on GitHub (new tab)"
        >
          GitHub ↗
        </a>
      )}
      {tour && (
        <button
          type="button"
          className="overview-button"
          aria-pressed={overviewOpen}
          title={withKey('Overview', 'o')}
          onClick={onOverview}
        >
          Overview
        </button>
      )}
      {tour && (
        <button
          type="button"
          className="about-button"
          ref={button}
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={() => onAboutChange(!open)}
        >
          About this PR
          {problems.length > 0 && (
            <>
              <span className="alert-dot" aria-hidden="true" />
              <span className="sr-only"> ({problemsText(problems.length)})</span>
            </>
          )}
        </button>
      )}
      {tour && (
        <button
          type="button"
          className={drafts > 0 ? 'primary review-button' : 'review-button'}
          ref={reviewButton}
          aria-expanded={reviewOpen}
          aria-controls={reviewOpen ? reviewPanelId : undefined}
          onClick={toggleReview}
        >
          {drafts > 0 ? `Review · ${drafts}` : 'Review'}
        </button>
      )}
      {tour && reviewOpen && (
        <div
          ref={reviewBox}
          id={reviewPanelId}
          className="review-panel-box"
          onKeyDown={onReviewKeyDown}
        >
          <ReviewPanel
            review={review}
            text={reviewText}
            onTextChange={setReviewText}
            tour={tour}
            isSeen={isSeen}
            onOpenHome={onOpenHome}
            onJump={onJump}
            onClose={closeReview}
            {...(onReviewed && { onReviewed })}
          />
        </div>
      )}
      {tour && open && (
        <section ref={panel} id={panelId} className="about-panel" aria-label="About this PR">
          <p className="about-summary">{tour.summary}</p>
          {tour.buildMs !== undefined && (
            <p className="about-built muted">Built in {durationText(tour.buildMs)}.</p>
          )}
          {claudeLine !== null && <p className="about-claude muted">{claudeLine}</p>}
          <TourMap tour={tour} onOpenHome={onOpenHome} />
          {problems.length > 0 && (
            <div className="check-problems">
              <h2>{problemsText(problems.length)}</h2>
              <ul>
                {problems.map((problem, i) => (
                  <li key={i}>{problem}</li>
                ))}
              </ul>
            </div>
          )}
          <SideFixes fixes={tour.check.fixes ?? []} />
          {tour.analysis && <CodeCheck analysis={tour.analysis} />}
          <button type="button" className="link-button" onClick={() => onAboutChange(false)}>
            Close
          </button>
        </section>
      )}
    </header>
  );
}

/**
 * "How the tour is built": each flow with its why, a click goes to its first step. Left out
 * when no flow has a why (tours from before flows had one).
 */
function TourMap({ tour, onOpenHome }: { tour: Tour; onOpenHome: (homeId: string) => void }) {
  const titleId = useId();
  if (!tour.flows.some((flow) => flow.why !== undefined)) return null;
  return (
    <section className="tour-map" aria-labelledby={titleId}>
      <h2 id={titleId}>How the tour is built</h2>
      <ol>
        {tour.flows.map((flow, i) => {
          const first = flow.steps[0];
          return (
            <li key={flow.id}>
              {first ? (
                <button
                  type="button"
                  className="link-button tour-map-flow"
                  onClick={() => onOpenHome(first.id)}
                >
                  {i + 1} {flow.title}
                </button>
              ) : (
                <span className="tour-map-flow">
                  {i + 1} {flow.title}
                </span>
              )}
              {flow.why !== undefined && <p>{flow.why}</p>}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** The line ranges pr-tour moved to the other side of the diff or removed: one line, the list folded. */
function SideFixes({ fixes }: { fixes: string[] }) {
  if (fixes.length === 0) return null;
  const ranges = fixes.length === 1 ? '1 line range' : `${fixes.length} line ranges`;
  const what = `pr-tour fixed ${ranges} that pointed at the wrong lines: the wrong side of the diff (old instead of new, or the other way around), or lines that did not change.`;
  return (
    <div className="side-fixes">
      <p>{what}</p>
      <details>
        <summary>Show which</summary>
        <ul>
          {fixes.map((fix, i) => (
            <li key={i}>{fix}</li>
          ))}
        </ul>
      </details>
    </div>
  );
}

/**
 * One line on Claude's check once it ran: how many possible problems it found, in how long,
 * and how many it dropped as not in this PR; or why it failed. While it runs again, the last
 * result stays, as its problems are still listed. Null before it ran.
 */
function claudeCheckText(claude: ClaudeCheckStatus | null): string | null {
  if (claude?.state === 'failed')
    return `Claude's check failed: ${claude.error ?? 'no reason given'}`;
  const rerun = claude?.state === 'running' && claude.ranAt !== undefined;
  if (claude?.state !== 'done' && !rerun) return null;
  const found = claude.found ?? 0;
  const took = claude.ms !== undefined ? ` in ${durationText(claude.ms)}` : '';
  const dropped = claude.dropped ?? 0;
  const droppedText =
    dropped > 0 ? ` ${dropped} ${dropped === 1 ? 'was' : 'were'} dropped: not in this PR.` : '';
  return `Claude's check found ${found} possible ${found === 1 ? 'problem' : 'problems'}${took}.${droppedText}`;
}

function problemsText(n: number): string {
  return `${n} ${n === 1 ? 'check problem' : 'check problems'}`;
}

function status(tour: Tour, isSeen: (homeId: string) => boolean): string {
  const flows = tour.flows.length;
  const ids = progressHomeIds(tour);
  const seen = ids.filter(isSeen).length;
  const source = tour.source === 'author' ? 'notes by the author' : 'notes inferred by Claude';
  return `${flows} ${flows === 1 ? 'flow' : 'flows'} · ${seen} / ${ids.length} seen · ${source}`;
}

/**
 * The changes since the last review: how many steps changed, with the "Only changes" switch;
 * a note that nothing changed; or a note that the comparison failed, with the reason on hover.
 * Nothing without a review point.
 */
function SinceLine({
  tour,
  since,
  on,
  onChange,
}: {
  tour: Tour;
  since: SinceReview;
  on: boolean;
  onChange: (on: boolean) => void;
}) {
  if (since.state === 'none') return null;
  if (since.state === 'failed') {
    return (
      <p className="topbar-since muted" title={since.reason}>
        Could not compare with your last review. Showing the full tour.
      </p>
    );
  }
  const last = since.from.kind === 'tour' ? 'your last tour' : 'your last review';
  if (Object.keys(since.homes).length === 0) {
    return <p className="topbar-since">{`No steps changed since ${last}.`}</p>;
  }
  const ids = progressHomeIds(tour);
  const changed = ids.filter((id) => Object.hasOwn(since.homes, id)).length;
  const what = `Since ${last}`;
  return (
    <p className="topbar-since">
      <span>
        {`${what} (${shortDate(since.from.at)}) · ${changed} of ${ids.length} steps changed`}
      </span>
      <label className="since-switch">
        <input
          type="checkbox"
          role="switch"
          checked={on}
          onChange={(event) => onChange(event.target.checked)}
        />{' '}
        Only changes
      </label>
    </p>
  );
}

/** A day as "Dec 3". */
function shortDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** What the code check found, under the check problems in About. */
function CodeCheck({ analysis }: { analysis: Analysis }) {
  const { coverage, engine, problems, review } = analysis;
  const changes = review?.changes ?? [];
  const reviewProblems = review?.problems ?? [];
  // No engine ran: one line says why, and there are no numbers to show.
  const notRun = engine === 'none';
  const why = problems[0];
  const listed = [
    ...new Set([...(notRun ? problems.slice(1) : problems), ...reviewProblems]),
  ].filter((problem) => !(notRun && problem === why));
  return (
    <div className="code-check">
      <h2>Code check</h2>
      {notRun ? (
        <p>The code check did not run{why !== undefined ? `: ${why}` : '.'}</p>
      ) : (
        <p>
          {coverage.anchored} of {coverage.functionSteps} steps on their function, {coverage.proven}{' '}
          of {coverage.links} links proven
        </p>
      )}
      {engine === 'go-syntax' && (
        <p>The project did not load with types: links are matched by name.</p>
      )}
      {listed.length > 0 && (
        <ul>
          {listed.map((problem, i) => (
            <li key={i}>{problem}</li>
          ))}
        </ul>
      )}
      {changes.length > 0 && (
        <ul className="code-check-changes">
          {changes.map((change, i) => (
            <li key={i}>
              {change.what} — {change.reason}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
