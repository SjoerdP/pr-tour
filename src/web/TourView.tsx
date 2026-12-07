import { useEffect, useMemo, useRef, useState } from 'react';
import type { HomeSince } from '../shared/api.js';
import type { PlacedProblem } from '../shared/problems.js';
import { getRepoSettings, setRepoSettings } from './api.js';
import { BuildStatus } from './BuildStatus.js';
import type { Reveal, RevealPlace } from './code-lines.js';
import { ComposerMemory, ComposerMemoryContext } from './composer-memory.js';
import { errorText } from './errors.js';
import {
  flowStepAt,
  homesInOrder,
  nextFlowStart,
  openingPlace,
  previousFlowStart,
} from './homes.js';
import { MapWithPeek, type PeekState } from './MapWithPeek.js';
import { Outline } from './Outline.js';
import { Overview } from './Overview.js';
import type { VisitAt } from './PossibleProblems.js';
import { ProblemsContext } from './ProblemsContext.js';
import { codeTarget, StepPane } from './StepPane.js';
import { TopBar } from './TopBar.js';
import { useAboutPanel } from './useAboutPanel.js';
import { withKey } from './shortcuts.js';
import { useKeys } from './useKeys.js';
import { useProblems } from './useProblems.js';
import { useReview } from './useReview.js';
import { useSeenMarks } from './useSeenMarks.js';
import { useSinceReview } from './useSinceReview.js';
import { useTourBuild } from './useTourBuild.js';

const NO_MARKS: Record<string, string> = {};

/** A step shown from the map panel or the overview, and the way back there. */
type Visit = {
  /** What the back button reopens. */
  back: 'map' | 'overview';
  /** The home the tour was on before the first visit: going back returns there. */
  place: string;
  /** The peek that was open, opened again on the way back. */
  peek: PeekState | null;
  /** For the map: the flow it showed. */
  mapFlowId: string | null;
};

/** The review screen of one PR: build its tour, then read it home by home. */
export function TourView({ repo, pr }: { repo: string; pr: number }) {
  const { load, build, startBuild, confirmReplace, cancelReplace } = useTourBuild(repo, pr);
  const data = load.status === 'ready' ? load.data : null;
  const tour = data?.tour ?? null;
  const {
    isSeen,
    markLeft,
    error: seenError,
  } = useSeenMarks(repo, pr, tour, data?.seen ?? NO_MARKS);
  // What changed since the last review; with "Only changes" on, j/k and the outline skip the rest.
  const since = useSinceReview(repo, pr, tour);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [jump, setJump] = useState<{ file: string; line: number } | null>(null);
  // The flow map over the step pane: shown only while the current home is a step.
  const [mapOpen, setMapOpen] = useState(false);
  const mapPanel = useRef<HTMLElement>(null);
  const mapButton = useRef<HTMLButtonElement>(null);
  // The map panel's flow when it is not the current step's: after Back to a map of another flow.
  const [mapFlowId, setMapFlowId] = useState<string | null>(null);
  // The overview of the PR, shown in place of the step pane.
  const [overviewOpen, setOverviewOpen] = useState(false);
  // The one peek open in the map panel or on the overview: a look, never a move.
  const [peek, setPeek] = useState<PeekState | null>(null);
  // A step shown from the map or the overview ("Open in tour"), with the way back: `place` is
  // the home the tour was on before the first visit, `back` and `peek` what to reopen.
  const [visit, setVisit] = useState<Visit | null>(null);
  // Set when a visit starts: focus goes to the visited step (see the effect below).
  const paneFocus = useRef(false);
  const overviewPanel = useRef<HTMLElement>(null);
  const stepPane = useRef<HTMLElement>(null);
  // Set when the reader opens or leaves the overview: focus follows (see the effect below).
  // A new tour that opens or closes it moves no focus.
  const overviewFocus = useRef(false);
  // The outline's order is the reading order: j/k walk the same list.
  const homes = useMemo(() => (tour ? homesInOrder(tour) : []), [tour]);
  const ids = useMemo(() => homes.map((h) => h.id), [homes]);
  // A new tour (first load, or a rebuild: new head or new build) closes the map, as its
  // flows may have changed, and opens where the reader left off: the overview when they have
  // not started, else the first home not seen. Taken once per tour: marks made while reading
  // do not move the reader.
  const tourKey = tour ? `${tour.headSha} ${tour.createdAt}` : null;
  const [shownTourKey, setShownTourKey] = useState<string | null>(null);
  // Where the tour opened, to tell whether the reader has moved since.
  const [opening, setOpening] = useState<{ homeId: string | null; overview: boolean } | null>(null);
  if (shownTourKey !== tourKey) {
    setShownTourKey(tourKey);
    setMapOpen(false);
    setMapFlowId(null);
    setPeek(null);
    setVisit(null);
    setOpening(null);
    if (tour) {
      const place = openingPlace(homes, isSeen);
      setOverviewOpen(place.overview);
      setCurrentId(place.homeId);
      setOpening({ homeId: place.homeId, overview: place.overview });
    }
  }
  // The answer on what changed comes after the tour opened. With "Only changes" on, the tour
  // moves to the first changed home: once per tour, and only if the reader has not moved yet.
  const [sinceMovedKey, setSinceMovedKey] = useState<string | null>(null);
  if (since.on && tourKey !== null && sinceMovedKey !== tourKey) {
    setSinceMovedKey(tourKey);
    const first = homes.find((h) => since.changed(h.id));
    const unmoved =
      opening !== null &&
      currentId === opening.homeId &&
      overviewOpen === opening.overview &&
      visit === null &&
      jump === null;
    if (first && unmoved) {
      setOverviewOpen(false);
      setCurrentId(first.id);
    }
  }
  // Where the code view scrolls to after a jump from the review panel (null: its own start).
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const revealSeq = useRef(0);
  const about = useAboutPanel(repo, pr, tour !== null);
  // Moving through the tour leaves the review panel open; the top bar opens and closes it.
  const [reviewChoice, setReviewChoice] = useState(false);
  const reviewOpen = tour !== null && reviewChoice;
  // One review for the PR, shared by everything that shows or adds comments.
  const review = useReview(repo, pr);
  // The tour's possible problems, shared by every view that shows them.
  const problems = useProblems(repo, pr, tour, review.threads);
  // "Go to the line" in a pin's popup. The outline's pins and the review panel's "Go to it"
  // move the tour there; the pins in the map panel and on the overview visit it, with the way
  // back. Read through a ref, so the values below change only when the problems do.
  const problemMove = useRef<(p: PlacedProblem, from: 'move' | 'main') => void>(() => {});
  const moveProblems = useMemo(
    () => ({ ...problems, onGoTo: (p: PlacedProblem) => problemMove.current(p, 'move') }),
    [problems],
  );
  const mainProblems = useMemo(
    () => ({ ...problems, onGoTo: (p: PlacedProblem) => problemMove.current(p, 'main') }),
    [problems],
  );
  // What the reviewer is writing, kept across moves through this PR's tour.
  const memory = useMemo(() => new ComposerMemory(`${repo}#${pr}`), [repo, pr]);
  // A rebuild swaps in a tour on another head: load the review again for it.
  const head = tour?.headSha ?? null;
  const shownHead = useRef(head);
  const { reload } = review;
  useEffect(() => {
    const before = shownHead.current;
    shownHead.current = head;
    if (before !== null && head !== null && before !== head) void reload();
  }, [head, reload]);

  // After a rebuild the old id may be gone; fall back to the first home.
  const current = currentId !== null && ids.includes(currentId) ? currentId : (ids[0] ?? null);

  /** Closes the map panel and its peek. */
  function hideMap() {
    setMapOpen(false);
    setMapFlowId(null);
    setPeek(null);
  }

  /**
   * Moving past a home marks it seen; opening one does not. Either way the overview closes.
   * Leaving the overview marks nothing: the reader was not reading the home the tour is on.
   * A move to another home ends a visit: the visited step is the reader's place now.
   */
  function goTo(homeId: string | undefined) {
    if (homeId === undefined) return;
    setOverviewOpen(false);
    setPeek(null);
    if (current === null || homeId === current) return;
    if (!overviewOpen) markLeft(current);
    setCurrentId(homeId);
    setVisit(null);
    setJump(null);
    setReveal(null);
    about.setOpen(false);
    hideMap();
  }

  /** Brings a place into view in the code (null: nothing in particular). */
  function show(at: RevealPlace | 'focus' | null) {
    // The map and the overview would hide the code being shown.
    hideMap();
    setOverviewOpen(false);
    revealSeq.current += 1;
    setReveal(at === null ? null : { at, seq: revealSeq.current });
  }

  /**
   * Shows a file of the PR at a line, from the current home: a possible problem on a line no
   * home holds. The overview and the map close, as for a jump from the review panel.
   */
  function showLine(file: string, line: number) {
    closeOverview();
    setJump({ file, line });
    show({ path: file, side: 'new', line });
  }

  /** Follows a traced call, or goes back from one: no place to bring into view. */
  function follow(to: { file: string; line: number } | null) {
    setJump(to);
    setReveal(null);
  }

  /**
   * Follows a call from the step's code. A call into another step of the same flow goes to
   * that step, so the outline moves along; any other call is a look from this step.
   */
  function followCall(file: string, line: number, toStep?: string | null) {
    const home = homes.find((h) => h.id === current);
    // A call site of the code check names its step (null: it has none, so only a look).
    const step =
      home?.kind !== 'step'
        ? undefined
        : toStep === undefined
          ? flowStepAt(home.flow, file, line)
          : home.flow.steps.find((s) => s.id === toStep);
    if (step && step.id !== current) goTo(step.id);
    else follow({ file, line });
  }

  /**
   * Opens a home from elsewhere (the review panel), showing `at` there, else its start; on
   * the current one, back to its code.
   */
  function openHome(homeId: string, at?: RevealPlace) {
    if (homeId === current) setJump(null);
    else goTo(homeId);
    show(at ?? 'focus');
  }

  const currentHome = homes.find((h) => h.id === current);
  const flowById = (id: string | null) =>
    id === null ? undefined : tour?.flows.find((f) => f.id === id);
  const mapFlow = flowById(mapFlowId) ?? (currentHome?.kind === 'step' ? currentHome.flow : null);
  // The overview takes the place of the step pane, so the map is never open over it.
  const mapShown = mapOpen && mapFlow !== null && !overviewOpen;
  // The peek on screen: the one in the shown map panel or on the shown overview.
  const peekShown = peek !== null && (mapShown || overviewOpen) ? peek : null;
  // The map is a dialog: focus goes into it when it opens.
  useEffect(() => {
    if (mapShown) mapPanel.current?.focus();
  }, [mapShown]);

  // A visit shows the visited step: focus goes to it, so Tab goes on from there.
  useEffect(() => {
    if (!paneFocus.current) return;
    paneFocus.current = false;
    stepPane.current?.focus();
  }, [visit]);

  /**
   * Opens the map without a peek; during a visit from this same map, with the peek the visit
   * keeps, so it is the same peek, not a fresh one.
   */
  function openMap() {
    const again = visit?.back === 'map' && mapFlow?.id === visit.mapFlowId;
    setPeek(again ? visit.peek : null);
    setMapOpen(true);
  }

  /** Closes the map by Esc or Close, and puts focus back on the Flow map button. */
  function closeMap() {
    hideMap();
    (mapButton.current ?? stepPane.current)?.focus();
  }

  /**
   * Opens or closes the overview; opening it closes the map. During a visit from the overview
   * it opens with the peek the visit keeps.
   */
  function toggleOverview() {
    if (!overviewOpen) hideMap();
    setPeek(!overviewOpen && visit?.back === 'overview' ? visit.peek : null);
    overviewFocus.current = true;
    setOverviewOpen(!overviewOpen);
  }

  /** The reader leaves the overview (if it is open): focus goes to the step. */
  function closeOverview() {
    if (overviewOpen) {
      overviewFocus.current = true;
      setPeek(null);
    }
    setOverviewOpen(false);
  }

  /**
   * "Open in tour" from the map panel or the overview: shows that home without marking
   * anything, and keeps the way back. A visit during a visit keeps the first place. `at`
   * shows a line there (a possible problem's), as the review panel's jumps do.
   */
  function visitHome(homeId: string, back: Visit['back'], at?: VisitAt) {
    const place = visit?.place ?? current;
    if (place === null) return;
    setVisit({
      back,
      place,
      peek: peekShown,
      mapFlowId: back === 'map' && mapFlow ? mapFlow.id : null,
    });
    setCurrentId(homeId);
    setJump(null);
    // A peek of a calling line opens the step at that line, as the arrow used to.
    const home = homes.find((h) => h.id === homeId);
    if (at && home) {
      // A line in the home's own file shows in its code; one in another file is a jump there.
      if (codeTarget(home).file !== at.file) setJump(at);
      revealSeq.current += 1;
      setReveal({ at: { path: at.file, side: 'new', line: at.line }, seq: revealSeq.current });
    } else if (peekShown?.stepId === homeId && peekShown.line !== null && home?.kind === 'step') {
      revealSeq.current += 1;
      setReveal({
        at: { path: home.step.file, side: 'new', line: peekShown.line },
        seq: revealSeq.current,
      });
    } else {
      setReveal(null);
    }
    about.setOpen(false);
    setMapOpen(false);
    setMapFlowId(null);
    setOverviewOpen(false);
    setPeek(null);
    paneFocus.current = true;
  }

  /**
   * Opens a problem's home at its line. From the map panel or the overview it is a visit; from
   * the outline or the review panel (or with neither open) a move. A problem on a line no
   * home holds shows its file at the line.
   */
  function goToProblem(p: PlacedProblem, from: 'move' | 'main') {
    const at = p.at.kind === 'line' ? p.at : null;
    if (p.homeId === null) {
      if (at?.side === 'new') showLine(at.file, at.line);
      return;
    }
    if (from === 'main' && (mapShown || overviewOpen)) {
      const line = at?.side === 'new' ? { file: at.file, line: at.line } : undefined;
      visitHome(p.homeId, mapShown ? 'map' : 'overview', line);
      return;
    }
    closeOverview();
    openHome(p.homeId, at ? { path: at.file, side: at.side, line: at.line } : undefined);
  }
  useEffect(() => {
    problemMove.current = goToProblem;
  });

  /** Ends a visit where it began: the old place, the map or overview, the same peek. */
  function goBack() {
    if (!visit) return;
    setCurrentId(visit.place);
    setJump(null);
    setReveal(null);
    setPeek(visit.peek);
    if (visit.back === 'map') {
      setMapFlowId(visit.mapFlowId);
      setMapOpen(true);
    } else {
      overviewFocus.current = true;
      setOverviewOpen(true);
    }
    setVisit(null);
  }

  /**
   * Opens, moves or closes the peek. A peek that closes with focus in it hands focus to the
   * map panel or the overview around it, so the keys and Tab go on from there. Focus anywhere
   * else (a card's "Hide the map", a box in the map) stays where it is.
   */
  function changePeek(next: PeekState | null) {
    if (next === null && peekShown) {
      const region = mapShown ? mapPanel.current : overviewPanel.current;
      // The peek's part of the map: it goes away with the peek, "← Map" included.
      const going = document.activeElement?.closest('.map-peek-peek');
      if (going && region?.contains(going)) region.focus();
    }
    setPeek(next);
  }

  /** Moves the open peek along its flow's steps; at the ends it stays. */
  function movePeek(by: 1 | -1) {
    if (!peekShown) return;
    const steps = flowById(peekShown.flowId)?.steps ?? [];
    const to = steps[steps.findIndex((s) => s.id === peekShown.stepId) + by];
    if (to) setPeek({ flowId: peekShown.flowId, stepId: to.id, line: null });
  }

  /** j / k on the map panel without a peek: a peek of the step the tour is on. */
  function peekCurrent() {
    if (!mapFlow) return;
    const step = mapFlow.steps.find((s) => s.id === current) ?? mapFlow.steps[0];
    if (step) setPeek({ flowId: mapFlow.id, stepId: step.id, line: null });
  }

  // Focus goes into the overview when the reader opens it, and to the step when they leave
  // it, so Tab goes on from there. Only on a change the reader made, never on a re-render.
  useEffect(() => {
    if (!overviewFocus.current) return;
    overviewFocus.current = false;
    (overviewOpen ? overviewPanel : stepPane).current?.focus();
  }, [overviewOpen]);

  // Started: the reader has seen a home of this tour (the same rule as the opening place).
  const started = homes.some((h) => isSeen(h.id));

  // j / k go to the next or previous changed home (every home with "Only changes" off).
  const index = current === null ? -1 : ids.indexOf(current);
  const previousId = index > 0 ? ids.slice(0, index).findLast(since.changed) : undefined;
  const nextId = index === -1 ? undefined : ids.slice(index + 1).find(since.changed);
  // [ / ] go to the previous or next flow; with "Only changes" on, one with changes.
  const previousFlowId =
    current === null ? undefined : previousFlowStart(homes, current, since.changed);
  const nextFlowId = current === null ? undefined : nextFlowStart(homes, current, since.changed);

  function nextStep() {
    if (nextId !== undefined) goTo(nextId);
    // On the last home there is nowhere to go; j still says "done with this one".
    else if (current !== null) markLeft(current);
    about.setOpen(false);
  }

  // Keys and the step pane's buttons do the same moves; undefined means nowhere to go.
  const nav = {
    previousStep: previousId === undefined ? undefined : () => goTo(previousId),
    nextStep,
    previousFlow: previousFlowId === undefined ? undefined : () => goTo(previousFlowId),
    nextFlow: nextFlowId === undefined ? undefined : () => goTo(nextFlowId),
  };

  useKeys({
    // The map panel and the overview never move the tour: with a peek, j and k move the peek;
    // on the map without one, they peek at the step the tour is on; on the overview without
    // one, they show the home the tour is on.
    j: () =>
      peekShown
        ? movePeek(1)
        : mapShown
          ? peekCurrent()
          : overviewOpen
            ? closeOverview()
            : nextStep(),
    k: () =>
      peekShown
        ? movePeek(-1)
        : mapShown
          ? peekCurrent()
          : overviewOpen
            ? closeOverview()
            : nav.previousStep?.(),
    // At the ends of the tour there is no flow to open; on the overview the key still closes it.
    '[': () => {
      closeOverview();
      nav.previousFlow?.();
    },
    ']': () => {
      closeOverview();
      nav.nextFlow?.();
    },
    ...(tour !== null ? { o: toggleOverview } : {}),
    ...(mapFlow !== null && !overviewOpen ? { m: () => (mapShown ? closeMap() : openMap()) } : {}),
    // Esc closes a peek first, then the map; then it goes back from a followed call to the
    // step's own code; then it closes the overview; then it ends a visit. A call followed
    // before the overview opened is hidden under it, so it waits until the overview is closed.
    ...(peekShown
      ? { Escape: () => changePeek(null) }
      : mapShown
        ? { Escape: closeMap }
        : jump && !overviewOpen
          ? { Escape: () => follow(null) }
          : overviewOpen
            ? { Escape: closeOverview }
            : visit
              ? { Escape: goBack }
              : {}),
  });

  /** What is new in a home since the last review: only with "Only changes" on, for a changed home. */
  function sinceOf(homeId: string): HomeSince | undefined {
    const answer = since.since;
    if (!since.on || answer?.state !== 'ready' || !Object.hasOwn(answer.homes, homeId)) return;
    return answer.homes[homeId];
  }
  const currentSince = current === null ? undefined : sinceOf(current);
  // What every peek needs that is not about the step. Marking a step seen moves nothing.
  const peekProps = { repo, pr, review, isSeen, onMarkSeen: markLeft, sinceOf };
  // The map panel on screen, or the one a visit goes back to (hidden meanwhile).
  const panelFlow = mapShown
    ? mapFlow
    : visit?.back === 'map'
      ? (flowById(visit.mapFlowId) ?? null)
      : null;

  if (load.status === 'loading') {
    return (
      <main className="page">
        <p className="muted">Loading the pull request…</p>
      </main>
    );
  }
  if (load.status === 'error') {
    return (
      <main className="page">
        <p>
          <a href="/">← Inbox</a>
        </p>
        <p className="error" role="alert">
          Could not load {repo}#{pr}: {load.message}
        </p>
      </main>
    );
  }

  const { pr: summary, outdated } = load.data;
  const notices = (tour && outdated) || build.state !== 'idle' || !tour || seenError;

  return (
    <ComposerMemoryContext.Provider value={memory}>
      <ProblemsContext.Provider value={mainProblems}>
        {/* An open review panel takes a column on wide windows: see .review-open in the CSS. */}
        <div className={reviewOpen ? 'tour-app review-open' : 'tour-app'}>
          {/* The review panel's "Go to it" moves the tour, as it does for unseen items. */}
          <ProblemsContext.Provider value={moveProblems}>
            <TopBar
              pr={summary}
              tour={tour}
              isSeen={isSeen}
              since={since.since}
              onlyChanges={since.on}
              onOnlyChanges={since.setOn}
              overviewOpen={tour !== null && overviewOpen}
              onOverview={toggleOverview}
              aboutOpen={about.open}
              onAboutChange={about.setOpen}
              reviewOpen={reviewOpen}
              onReviewChange={setReviewChoice}
              review={review}
              // A review sent or a review point saved moves the point: ask what changed again.
              onReviewed={since.reload}
              onOpenHome={openHome}
              onJump={(file, line, at) => {
                setJump({ file, line });
                show(at ?? null);
              }}
            />
          </ProblemsContext.Provider>

          {notices && (
            <div className="notices">
              {tour && outdated && (
                <div className="banner">
                  <span>New commits since this tour was built</span>
                  <button
                    type="button"
                    onClick={startBuild}
                    // While the replace confirm shows, its own Rebuild is the way on.
                    disabled={
                      build.state === 'starting' ||
                      build.state === 'running' ||
                      build.state === 'confirm'
                    }
                  >
                    Rebuild tour
                  </button>
                  <ClaudeCheckSwitch repo={repo} />
                </div>
              )}
              {tour ? (
                build.state !== 'idle' && (
                  <BuildStatus
                    build={build}
                    onRetry={startBuild}
                    onConfirm={confirmReplace}
                    onCancel={cancelReplace}
                  />
                )
              ) : (
                <section className="build-panel">
                  <p>There is no tour for this pull request yet.</p>
                  {build.state === 'idle' ? (
                    <div className="build-start">
                      <button type="button" className="primary" onClick={startBuild}>
                        Build tour
                      </button>
                      <ClaudeCheckSwitch repo={repo} />
                    </div>
                  ) : (
                    <BuildStatus
                      build={build}
                      onRetry={startBuild}
                      onConfirm={confirmReplace}
                      onCancel={cancelReplace}
                    />
                  )}
                </section>
              )}
              {seenError && (
                <p className="error seen-error" role="status">
                  {seenError}
                </p>
              )}
            </div>
          )}

          {tour && current !== null && currentHome && (
            <div className="tour-body">
              <ProblemsContext.Provider value={moveProblems}>
                <Outline
                  tour={tour}
                  currentId={current}
                  isSeen={isSeen}
                  changed={since.changed}
                  onSelect={(homeId) => {
                    closeOverview();
                    goTo(homeId);
                  }}
                  previousFlow={nav.previousFlow}
                  nextFlow={nav.nextFlow}
                />
              </ProblemsContext.Provider>
              <main className="tour-main">
                {/* Kept, hidden, during a visit from it: it comes back as it was. */}
                {(overviewOpen || visit?.back === 'overview') && (
                  <Overview
                    regionRef={overviewPanel}
                    hidden={!overviewOpen}
                    tour={tour}
                    title={summary.title}
                    started={started}
                    {...(since.on && { changed: since.changed })}
                    undoneElsewhere={
                      since.on && since.since?.state === 'ready' ? since.since.undoneElsewhere : 0
                    }
                    currentId={started ? current : null}
                    onStart={closeOverview}
                    peek={overviewOpen ? peek : (visit?.peek ?? null)}
                    onPeek={changePeek}
                    peekProps={{ ...peekProps, tour, keys: overviewOpen && peekShown !== null }}
                    onVisit={(homeId, at) => visitHome(homeId, 'overview', at)}
                    onShowLine={showLine}
                  />
                )}
                {!overviewOpen && (
                  <StepPane
                    repo={repo}
                    pr={pr}
                    tour={tour}
                    home={currentHome}
                    jump={jump}
                    reveal={reveal}
                    onJump={followCall}
                    onShowLine={(file, line) => follow({ file, line })}
                    onRevealLine={(file, line) =>
                      openHome(currentHome.id, { path: file, side: 'new', line })
                    }
                    onBack={() => follow(null)}
                    onOpenHome={goTo}
                    onOpenMap={openMap}
                    mapButtonRef={mapButton}
                    paneRef={stepPane}
                    nav={nav}
                    review={review}
                    // The map covers the step: n / p / f are the peek's then.
                    codeKeys={!mapShown}
                    {...(currentSince && { since: currentSince })}
                    {...(visit && {
                      back: {
                        label: visit.back === 'map' ? 'Back to the map' : 'Back to the overview',
                        go: goBack,
                        // The same order as the Esc key above: a followed call goes first.
                        byEsc: !peekShown && !mapShown && !jump,
                      },
                    })}
                  />
                )}
                {/* Kept, hidden, during a visit from it: it comes back as it was. */}
                {panelFlow && (
                  <section
                    className="flow-map-panel"
                    role="dialog"
                    aria-modal="true"
                    tabIndex={-1}
                    ref={mapPanel}
                    aria-label={`Flow map: ${panelFlow.title}`}
                    hidden={!mapShown}
                  >
                    <div className="flow-map-panel-head">
                      <h2 className="flow-map-panel-title">Flow map: {panelFlow.title}</h2>
                      <button type="button" onClick={closeMap} title={withKey('Close', 'Esc')}>
                        Close
                      </button>
                    </div>
                    <MapWithPeek
                      place="panel"
                      flow={panelFlow}
                      currentId={mapShown ? current : (visit?.place ?? current)}
                      peek={mapShown ? peek : (visit?.peek ?? null)}
                      peekProps={{
                        ...peekProps,
                        tour,
                        keys: mapShown && peekShown !== null,
                        onOpenInTour: (stepId) => visitHome(stepId, 'map'),
                      }}
                      onPeek={changePeek}
                      shown={mapShown}
                    />
                  </section>
                )}
              </main>
            </div>
          )}
        </div>
      </ProblemsContext.Provider>
    </ComposerMemoryContext.Provider>
  );
}

/**
 * The repo's switch for Claude's check, next to Build tour and Rebuild tour: when it is on, a
 * finished build also asks Claude to look for possible problems. A change shows at once and is
 * saved in the background; when saving fails, it is taken back and a line says why.
 */
function ClaudeCheckSwitch({ repo }: { repo: string }) {
  const [read, setRead] = useState<{ repo: string; on: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Each save gets a number: only the latest save's result counts.
  const saves = useRef(0);

  useEffect(() => {
    let live = true;
    getRepoSettings(repo).then(
      (settings) => {
        if (live) setRead({ repo, on: settings.claudeCheck });
      },
      (err: unknown) => {
        if (!live) return;
        // Off, as by default; a change can still be saved.
        setRead({ repo, on: false });
        setError(`Could not read the setting: ${errorText(err)}`);
      },
    );
    return () => {
      live = false;
    };
  }, [repo]);

  const on = read !== null && read.repo === repo && read.on;

  function change(next: boolean) {
    const save = ++saves.current;
    setRead({ repo, on: next });
    setError(null);
    setRepoSettings(repo, { claudeCheck: next }).catch((err: unknown) => {
      // A newer change was made meanwhile: it decides, not this older save.
      if (save !== saves.current) return;
      setRead((now) => (now?.repo === repo ? { repo, on: !next } : now));
      setError(`Could not save the setting: ${errorText(err)}`);
    });
  }

  return (
    <span className="claude-switch">
      <label>
        <input
          type="checkbox"
          checked={on}
          disabled={read?.repo !== repo}
          onChange={(event) => change(event.target.checked)}
        />{' '}
        Also look for possible problems (takes a few minutes more)
      </label>
      {error !== null && (
        <span className="error claude-switch-error" role="status">
          {error}
        </span>
      )}
    </span>
  );
}
