# Since Your Last Review Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After a rebuild, let the reader go through only the steps that changed since their last review in pr-tour, with the new lines marked.

**Architecture:** pr-tour saves a review point (tour head and base) when a review is submitted or "Done reviewing" is pressed, and a fallback point when a tour replaces one on another head. A pure server module compares the PR's diff at that point with the tour's diff and returns, per home, the new lines. The web adds a switch that narrows the outline and j/k to changed homes and marks the new lines in the code view.

**Tech Stack:** TypeScript, Hono server, better-sqlite3, React, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-07-since-last-review-design.md`

## Global Constraints

- The repo is public: fixtures use the made-up `acme/loans` repay flow. No real PR data anywhere.
- Never hide a line on a guess: when the comparison fails, the mode is not applied and a note says why.
- No GitHub reads or writes are added. Only pr-tour's own review points count.
- Migrations are append-only: the new table is migration 5 (`MIGRATIONS[4]`); never edit an old one.
- UI copy is plain English: short sentences, common words.
- Before the PR: `npm run check` passes; `npm run build` passes.
- Commits: short, single-line conventional commit messages, no Co-Authored-By line.

## Review Focus

- A PR with a review point but the tour rebuilt on the same head: mode is not offered (start equals tour head).
- A PR rebased onto a newer `main`: lines `main` brought in are never marked new (test in Task 3).
- A step whose lines are all unchanged but whose file got new lines elsewhere: the step is not changed (test in Task 3).
- A renamed file since the review: lines that only moved with the rename are not new (test in Task 3).
- Submitting a review on a tour that is outdated still saves the point at the tour's head, not the PR's head (test in Task 4).

---

### Task 1: Review points in the store

**Files:**
- Modify: `src/server/store.ts` (migration, `saveTour`, new methods)
- Modify: `src/shared/api.ts` (type `ReviewPoint`)
- Test: `test/server/store.test.ts`

**Interfaces:**
- Produces (in `src/shared/api.ts`):
  ```ts
  export type ReviewPoint = {
    kind: 'review' | 'tour';
    headSha: string;
    baseSha: string;
    /** ISO time. */
    at: string;
  };
  ```
- Produces (on `Store`):
  - `saveReviewPoint(repo: string, pr: number, point: { headSha: string; baseSha: string }): void` saves kind `review` with the current time.
  - `reviewPoint(repo: string, pr: number): ReviewPoint | null`: the `review` row if any, else the `tour` row, else null.
  - `saveTour(tour)` additionally: inside one transaction, read the stored tour's `headSha`/`baseSha` from the `tours` row; when a stored tour exists and its head differs from the new tour's head, upsert a `tour` point with the old head and base.

- [ ] **Step 1: Write failing tests** in `test/server/store.test.ts` (`describe('review points')`):
  - `reviewPoint` is null for a PR without points.
  - after `saveReviewPoint(repo, 7, { headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40) })`, `reviewPoint` returns `{ kind: 'review', headSha: 'a'…, baseSha: 'b'…, at: <ISO string> }`.
  - a second `saveReviewPoint` replaces the first (one row; latest head).
  - `saveTour` on head H1, then `saveTour` on head H2: `reviewPoint` is `{ kind: 'tour', headSha: H1, baseSha: <H1 tour's baseSha> }`.
  - `saveTour` on H1, then again on H1 (a retry): no `tour` point is written; and with an existing `tour` point from an earlier replace, it stays.
  - with both a `tour` and a `review` point, `reviewPoint` returns the `review` one.
  - repo key is case-insensitive (`Acme/Loans` and `acme/loans` share points).
  - opening a database at schema 4 migrates it to 5 and keeps its tours.
- [ ] **Step 2:** Run `npx vitest run test/server/store.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3:** Append the migration:
  ```sql
  CREATE TABLE review_points (
    repo TEXT NOT NULL,
    pr INTEGER NOT NULL,
    kind TEXT NOT NULL,
    head_sha TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (repo, pr, kind)
  );
  ```
  Then the methods above. Update the class comment to mention review points.
- [ ] **Step 4:** Run the store tests. Expected: PASS.
- [ ] **Step 5:** Commit: `feat: keep review points per PR`

### Task 2: Diff between two heads

**Files:**
- Modify: `src/server/repo.ts`
- Test: `test/server/repo.test.ts`

**Interfaces:**
- Produces: `RepoManager.diffHeads(repo: string, fromSha: string, toSha: string): Promise<string>`. A plain two-dot `git diff` (`fromSha toSha`, not `...`) with the same `PLAIN_DIFF` options and `-M` as `diffText`. Both SHAs go through `checkSha`.

- [ ] **Step 1: Write a failing test** next to the existing `diffText` tests, with the same fixture-repo helper: commit A changes `repay.go`, commit B on top changes one more line; `diffHeads(repo, A, B)` returns a diff with only that line. Also test that a bad SHA throws like `diffText` does.
- [ ] **Step 2:** Run `npx vitest run test/server/repo.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement it next to `diffText`.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit: `feat: diff two PR heads`

### Task 3: Compare a tour with the review point

**Files:**
- Create: `src/server/since.ts`
- Modify: `src/shared/api.ts` (types)
- Test: `test/server/since.test.ts`

**Interfaces:**
- Consumes: `FileDiff` (`src/shared/diff.ts`), `Tour` and `homesInOrder`-equivalent order of home ids (`homeIds` from `src/shared/tour.js`, as `build.ts` uses), `contains`/`lineChanges` as `build.ts`'s `hashHomes` uses them, so a home owns exactly the lines its hash covers.
- Produces (in `src/shared/api.ts`):
  ```ts
  /** The lines of one home that are new since the review point. */
  export type HomeSince = {
    /** Head line numbers of added lines that are new. */
    added: number[];
    /** Base line numbers of deleted lines that are new. */
    deleted: number[];
    /** Lines changed at the review point that this PR no longer changes, placed on this home. */
    undone: number;
  };
  export type SinceReview =
    | { state: 'none' } // no point, point equals the tour head, or the tour is outdated
    | {
        state: 'ready';
        from: ReviewPoint;
        /** Only homes with at least one new line or undone line, by id. */
        homes: Record<string, HomeSince>;
        /** Undone lines that belong to no home. */
        undoneElsewhere: number;
      }
    | { state: 'failed'; from: ReviewPoint; reason: string };
  ```
- Produces (in `src/server/since.ts`):
  `compareSince(tour: Tour, oldPr: FileDiff[], newPr: FileDiff[], between: FileDiff[]): { homes: Record<string, HomeSince>; undoneElsewhere: number }`
  - `oldPr`: the PR diff at the review point (`diffText(point.baseSha, point.headSha)`).
  - `newPr`: the tour's diff (`diffText(tour.baseSha, tour.headSha)`).
  - `between`: `diffHeads(point.headSha, tour.headSha)`.

Rules (from the spec):
- An added line of `newPr` at head line N in file F is new when `between`'s diff of F (matched by new path) has an `add` line at new line N. A file not in `between` has no new added lines.
- A deleted line of `newPr` in file F (old path) with text T is new when the `del` lines of `oldPr` for the same old path have no unused T left. Match in file order, each old line used once.
- Undone added lines: per file, the multiset of `oldPr` added texts minus the `newPr` added texts. Map each leftover's old-head line through `between` to a head line: count line shifts from `between`'s hunks before it; a line removed inside a hunk maps to that hunk's `newStart`. Give it to the first home (in `homeIds` order) that is a flow step with that `file` and `startLine..endLine` containing the line, or a foundation/other item with a `new`-side range containing it. Otherwise it counts in `undoneElsewhere`.
- Undone deleted lines (the `oldPr` del multiset minus the `newPr` one) always count in `undoneElsewhere`.
- A file without hunks (binary, pure rename, mode-only) in `newPr`: when the file appears in `between`, list its home with `{ added: [], deleted: [], undone: 0 }`. The web treats every listed home as changed.

- [ ] **Step 1: Write failing tests** in `test/server/since.test.ts`. Build `FileDiff`s with the existing `parseDiff` from small diff strings (see `test/fixtures/*.diff` for the format) and a minimal stored tour for `acme/loans` with steps over `loans/repay.go`. Cases, each asserting the exact `homes` and `undoneElsewhere`:
  - `new commit adds one line in a step`: `homes['F1.S2'] = { added: [42], deleted: [], undone: 0 }`; other steps absent.
  - `step unchanged while its file changed elsewhere`: the step is absent.
  - `rebase onto newer main`: `between` also adds lines outside the PR; those lines are not `+` lines of `newPr`; only the author's line is new.
  - `renamed file since the review, content same`: no home listed.
  - `new file since the review`: every added line of that file is new.
  - `deleted line new since the review` and `duplicate deleted texts`: two `return nil` deletions in `oldPr`, three in `newPr` → exactly one is new.
  - `undone line inside a step`: the step gets `undone: 1`.
  - `undone line outside every step` and `undone deleted line`: `undoneElsewhere` counts them.
  - `binary file changed since the review`: its home is listed with empty arrays.
- [ ] **Step 2:** Run `npx vitest run test/server/since.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement `compareSince` in `src/server/since.ts`. Keep it pure: no git, no store.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit: `feat: compare a tour with the last review point`

### Task 4: Server routes

**Files:**
- Modify: `src/server/app.ts` (GET since)
- Modify: `src/server/review-routes.ts` (save point on submit; POST reviewed)
- Test: `test/server/app.test.ts`, `test/server/review-routes.test.ts`

**Interfaces:**
- Consumes: Task 1 `saveReviewPoint`/`reviewPoint`, Task 2 `diffHeads`, Task 3 `compareSince` and `SinceReview`.
- Produces:
  - `GET /api/pr/:owner/:name/:pr/since` → `SinceReview`. Needs a stored tour (`requireTour`). Returns `{ state: 'none' }` when there is no point, when `point.headSha === tour.headSha`, or when the PR's head (from `github.pr`, as the PR route reads it) differs from the tour's head. Otherwise runs the three diffs and `compareSince`. Any error from git (missing commit, bad output) returns `{ state: 'failed', from, reason }` with a short reason ("The commit of your last review is no longer available."); log the detail with `console.error`. Cache the `ready`/`failed` answer in memory per `repo#pr@tourHead@pointHead@pointAt`.
  - `POST /api/pr/:owner/:name/:pr/reviewed` with body `{ headSha: string }`: `requireTour`, `requireSameHead`, then `saveReviewPoint(repo, pr, { headSha: tour.headSha, baseSha: tour.baseSha })`; returns 204. Needs the usual `X-PR-Tour` write guard (already global).
  - `POST .../review/submit`: after a successful GitHub submit and `clearDrafts`, `saveReviewPoint` with the tour's head and base.

- [ ] **Step 1: Write failing tests**, using the existing fakes in those test files:
  - since: `none` without a point; `none` when point head equals tour head; `none` when the PR head moved past the tour; `ready` with the fake repo returning three small diffs (assert `homes` passes through); `failed` with a readable `reason` when `diffHeads` rejects.
  - reviewed: 204 and `store.reviewPoint` is `{ kind: 'review', headSha: tour.headSha, baseSha: tour.baseSha }`; 409 when `headSha` is not the tour's head; 404-style error without a tour (whatever `requireTour` gives today).
  - submit: a successful submit saves the point at `tour.headSha`; a failed submit (502) saves none.
- [ ] **Step 2:** Run `npx vitest run test/server/app.test.ts test/server/review-routes.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3:** Implement. Add `diffHeads` to the `repos` dependency type wherever it is a `Pick<RepoManager, …>`.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit: `feat: serve changes since the last review and save review points`

### Task 5: The mode in the tour (switch, outline, keys, overview)

**Files:**
- Create: `src/web/useSinceReview.ts`
- Modify: `src/web/api.ts`, `src/web/TourView.tsx`, `src/web/TopBar.tsx`, `src/web/Outline.tsx`, `src/web/Overview.tsx`, `src/web/styles.css`
- Test: `test/web/tourview.test.tsx`, `test/web/api.test.ts`

**Interfaces:**
- Consumes: `SinceReview` (Task 3), routes (Task 4).
- Produces:
  - `api.ts`: `getSince(repo, pr): Promise<SinceReview>`, `markReviewed(repo, pr, headSha): Promise<void>`.
  - `useSinceReview(repo: string, pr: number, tour: Tour | null): { since: SinceReview | null; on: boolean; setOn: (on: boolean) => void; changed: (homeId: string) => boolean; reload: () => void }`. Loads on tour change (key `headSha createdAt`). `on` starts true each time a `ready` answer arrives. `changed` is true for every home when the mode is off or not `ready`.

Behaviour:
- Top bar, when `state === 'ready'`: "Since your last review (Dec 3) · 4 of 12 steps changed" (or "Since your last tour" for `kind: 'tour'`), the date short, with a switch labelled "Only changes". Counts use `progressHomeIds`. When `failed`: "Could not compare with your last review. Showing the full tour." with the reason as the title text.
- Mode on: `ids` in `TourView` (the j/k list) is filtered by `changed`. The outline hides unchanged items; each flow shows one button "N unchanged steps" that reveals them for that flow (local state). Section progress counts changed homes only.
- The opening place on a new tour: with a `ready` answer and the mode on, open on the first changed home instead of `openingPlace`. If the answer arrives after the tour opened and the reader has not moved yet, move once; never move after the reader has.
- Overview: list only changed homes when the mode is on; show "N lines from your last review are no longer changed." when `undoneElsewhere > 0`.

- [ ] **Step 1: Write failing tests** in `test/web/tourview.test.tsx` (fake `getSince` like the existing api fakes): top bar text for a `ready` answer with 2 of 5 changed; j walks only the 2 changed homes; turning the switch off walks all 5; the outline shows "3 unchanged steps" and clicking it shows them; the tour opens on the first changed home; a `failed` answer shows the note and walks all homes; `state: 'none'` shows no switch. In `test/web/api.test.ts`: `getSince` and `markReviewed` call the right paths with the right method and body.
- [ ] **Step 2:** Run `npx vitest run test/web/tourview.test.tsx test/web/api.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. Add a key for the switch only if `shortcuts.ts` has a free, fitting one; list it there.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit: `feat: show only the steps that changed since your last review`

### Task 6: New lines in the code view, and the undone note

**Files:**
- Modify: `src/web/CodeView.tsx`, `src/web/StepPane.tsx`, `src/web/styles.css`
- Test: `test/web/codeview.test.tsx`

**Interfaces:**
- Consumes: `HomeSince` for the current home, passed from `TourView` as an optional prop `since?: HomeSince` (undefined when the mode is off or the home is not listed).

Behaviour:
- With `since` set: an `add` row whose `newNo` is in `since.added`, or a `del` row whose `oldNo` is in `since.deleted`, gets class `code-new-since` (gutter marker plus stronger background). Other `add`/`del` rows of this home get `code-old-since` (dimmed). Context rows stay as they are.
- `StepPane` shows "N lines from your last review are no longer changed." when `since.undone > 0`.

- [ ] **Step 1: Write failing tests**: rows 42 (`add`) and old 17 (`del`) get `code-new-since`, other changed rows get `code-old-since`; without `since` neither class appears; the undone note text with `undone: 3`, and no note with 0.
- [ ] **Step 2:** Run the test file. Expected: FAIL.
- [ ] **Step 3:** Implement; reuse the row class string at `CodeView.tsx` around `code-row code-${row.kind}`.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit: `feat: mark the lines that are new since your last review`

### Task 7: "Done reviewing"

**Files:**
- Modify: `src/web/ReviewPanel.tsx`, `src/web/TourView.tsx` (reload since after submit or done)
- Test: `test/web/review-panel.test.tsx`

**Interfaces:**
- Consumes: `markReviewed` (Task 5), `useSinceReview().reload`.

Behaviour:
- A "Done reviewing" button next to the submit button. It calls `markReviewed(repo, pr, tour.headSha)`, then shows "Saved. Next time, pr-tour shows what changed after this point." It posts nothing to GitHub. Disabled while the tour is outdated (same rule as submit).
- After a successful submit or Done reviewing, `TourView` calls `reload()` on the since hook.

- [ ] **Step 1: Write failing tests**: clicking Done reviewing calls `markReviewed` with the tour head and shows the saved text; it does not call `submitReview`; a failed call shows the error like other review errors.
- [ ] **Step 2:** Run the test file. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit: `feat: add Done reviewing to save a review point without posting`

### Task 8: Check on screen and docs

**Files:**
- Modify: `README.md` (a short paragraph), `docs/superpowers/plan-3-backlog.md` (note that "what changed since my last look" now has its own mode; the seen-marks hash fix stays open)

- [ ] **Step 1:** Run `npm run check` and `npm run build`. Expected: both pass.
- [ ] **Step 2:** Start a separate pr-tour: `PR_TOUR_HOME=<scratch dir> PR_TOUR_PORT=4398 PR_TOUR_NO_OPEN=1 node dist/cli.js`. Never `~/.pr-tour`.
- [ ] **Step 3:** On a test PR the user picks: build a tour, press Done reviewing, push a commit, rebuild. Check: the top bar count, j/k only on changed steps, new lines marked, the switch off shows everything. Screenshot for the user; results stay outside this repo.
- [ ] **Step 4:** Write the README paragraph and the backlog note.
- [ ] **Step 5:** Commit: `docs: explain reviewing only changes since your last review`
