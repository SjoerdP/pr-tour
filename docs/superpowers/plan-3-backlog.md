# Plan 3 backlog (from plan 2 reviews)

Small items found while building plan 2. None blocked the merge.

- Task 1: minor (deferred): commentTarget returns 'line' for reversed range (schema guards it)
- Task 1: minor (deferred): cross-hunk test also spans a gap; no adjacent-hunk fixture
- Task 1: minor (deferred): empty quote line renders "> " with trailing space
- Task 2: minor (deferred): draftOf fills ''/0 for null required columns instead of throwing StoreError
- Task 2: minor (deferred): addDraft returns spread of caller object, not re-read row
- Task 2: minor (deferred): no test that saveTour leaves drafts alone
- Task 3: minor (deferred): pagination silently truncates if hasNextPage && endCursor null (threads + comments)
- Task 3: minor (deferred): GraphqlError->PrNotFoundError branch untested
- Task 3: minor (deferred): store.draftCount in inbox outside StoreError guard (app.ts:87)
- Task 4: minor (deferred): mutate() duplicates ghGraphql call/parse; move to graphql.ts ghMutation
- Task 4: minor (deferred): local shortMessage repeats app.ts userMessage CommandError branch
- Task 4: minor (deferred): rollback failure logged with String(err), thin
- Task 4: minor (deferred): console.error spies restored after asserts (leak on failure); one unneeded spy
- Task 4: minor (deferred): user text "gh failed: gh: ..." doubled prefix
- Task 5: minor (deferred): resolve route doesn't check threadId belongs to PR (passed as -f, guarded)
- Task 5: minor (deferred): no DELETE-other-PR draft test; CRLF quote keeps \r
- Task 6: minor (deferred): a stale reload held by a caller after PR switch could still cancel the new load (nothing does today)
- Task 7: minor (deferred): styles.css orphaned "Narrow windows" comment (new block inserted between comment and @media)
- Task 7: minor (deferred): setBusy after unmount; caret placement untested; resolved-while-open stays open
- Task 8: minor (deferred): deleting the last draft in an unchanged area folds it shut again
- Task 9: minor (deferred): `sent` never cleared — hint stays hidden after a send until panel closes
- Task 9: minor (deferred): null-line fact-line test may pass vacuously
- Task 9: minor (deferred): no browser layout check of the review panel (100dvh calc; covers right 420px)
- Task 10: minor (deferred): web replace check only at request time; drafts added during a long build aren't asked about
- Task 10: minor (deferred): no route test "drafts but no tour → 202"
- Task 10: minor (deferred): confirm not focused/announced; Rebuild tour clickable during confirm
- Task 11: note (deferred): outdated threads have line null → file-level; plan 3 could query originalLine for context
- Task 11: minor (deferred): README Reviewing section a bit dense; architecture.md odd line wrap
- Final: parked — open new comment lost on rebuild (keyed by head) — Ruling: by design, lines may point at other code; notice could be added in plan 3
- Final: parked — Save on an edit opened before submit → 404 shown, text kept — Ruling: rare and visible
- Final: parked — composer memory entries not always removed — Ruling: bounded per page session
- Final: parked — safeHref rejects http CI targets (e.g. self-hosted Jenkins) — Ruling: https-only is the safe default; widen if the user needs it
- Browser check: "Go to it" from the review panel opens the right step but does not scroll to the thread's line.
- Browser check: the review panel covers the right part of the code.
- Browser check: the first click on a line number opens the composer at once, which moves the rows below, so a shift-click must aim at the moved row.
- Comment bodies show raw markdown (plain text by design, Ruling 9).

## Ideas: packaging and editors (brainstorm, 2026-10-29)

Not planned yet. What we found when we looked at each option.

| Option | Keeps all features? | Effort | Notes |
|---|---|---|---|
| Claude Code plugin that installs and starts pr-tour | Yes | About a day | Easiest to share. Teammates run `/plugin marketplace add SjoerdP/pr-tour` and `/plugin install pr-tour@pr-tour`. |
| VS Code / Cursor extension | Yes (level 1 or 2) | 1-2 days for a webview prototype, 1-2 weeks embedded | The only way to have the tour inside the editor. |
| Zed | No | - | Zed extensions are Rust compiled to WebAssembly, with no custom UI (no panels or webviews) yet. Do an "Open in Zed" button per step instead, about half a day. |
| Static page with memory | No | - | No live GitHub, no sending reviews, a snapshot that goes stale. Publishing it would put Tranched code on an outside service. |

They combine well: a plugin for install and sharing, plus "Open in editor" buttons.

### Plugin: what has to change

- Swap `better-sqlite3` for Node's built-in `node:sqlite`. Plugins install npm packages with `--ignore-scripts`, so the native module cannot set itself up. Test that existing databases still open.
- Plugins run no build step. Bundle the server into one JS file (no `node_modules`) and ship the built web UI in the plugin folder, made by an `npm run build:plugin` script.
- Contents: `skills/tour/` (no more copying the skill by hand), `bin/pr-tour`, the built UI, and a `/review <pr>` command that starts pr-tour and opens the PR.
- Keep data in `~/.pr-tour`, not in the plugin folder, so tours, seen marks and drafts survive updates and reinstalls.

### Plugin: still launching pr-tour without Claude

The app does not need Claude: the inbox, reading tours, drafts and sending reviews all work on their own. Only building a tour calls Claude (the "Build tour" button runs the `claude` CLI, or `/tour`).

The catch: a plugin's `bin/` is on the PATH only inside Claude Code's shell, and the plugin's install folder changes on every update, so a fixed link to it breaks. Options:

- Keep `~/.local/bin/pr-tour` pointing at the repo's `dist/cli.js` (works for whoever develops pr-tour).
- Add `pr-tour install-cli`: it writes a small launcher to `~/.local/bin` that always starts the newest installed plugin version (for teammates who only install the plugin).
- Publish to npm (`npm i -g pr-tour`): the most standard, but it is a public release.

### VS Code / Cursor levels

1. Webview: the extension starts the server and shows the current UI in a panel, plus "Open in editor" from a step.
2. Embedded: the server runs in the extension, and the one `fetch` wrapper in `src/web/api.ts` sends messages instead of HTTP. The outline becomes a sidebar tree. Needs files from the PR head (worktree or `git show`), since the workspace may be on another branch.
3. Native: real editor tabs, decorations for the step, VS Code's comments API, "Called from" as a CodeLens. This means rebuilding folds, owner labels, clickable calls and the composer on a more limited API.

Start with 1 to see if reviewing in the editor feels better, then move to 2.

## Follow-ups from code-checked tours (2026-10-30)

From the final review and the per-task reviews. Not blocking the merge.

- Go modules in a sub-folder or several modules (`go.work`): the typed check now only loads a `go.mod` at the repo root; other repos fall back to syntax mode.
- Vendored projects: `GOFLAGS=-mod=readonly` overrides `-mod=vendor`, so typed loading fails; use `-mod=vendor` when `vendor/modules.txt` exists (still offline).
- Bump `CHECKER_VERSION` to 2: `callSites` became optional and `functions` gained `problems`.
- A step whose `symbol` names a Go type still gives a "symbol not found" finding; treat type symbols as non-function steps.
- Syntax mode counts `handlers[i](x)` as a call named `handlers`; keep the unwrap for generic calls only.
- The 30 s limit kills the checker but not its `go list` children; kill the process group.
- After a pass C `order` change, `check.problems` still use the old step numbers.
- "register" means a code registration and, in pass C, also dependency injection; split the wording.
- The "next step →" marker can show outside the step's focus lines; limit it like the mark badges. Consider placing it right after the code instead of at the far right.
- Speed: Claude writing the tour takes about 92% of a build (about 11m40s of 12m45s on a real PR). Make it faster without losing quality.

## Follow-ups from the Claude time limit fix (2026-11-02)

From the benchmark runs for #8. Three runs per version, same PR head commit.

1. Done in #11: catch homes on the wrong side. In one run, Claude put many homes on the `old`
   side for lines that the PR adds, and the check found 107 problems. pr-tour now fixes these
   itself, without asking Claude again (`fixSides` in `src/server/check.ts`). On the stored
   benchmark tours, check problems went from 1-107 per tour to 0-2.
2. Change the benchmark method. With the same Claude input, check problems ranged from 2 to 107
   between runs. With three runs, the rule "at least as good as the worst baseline run" cannot
   tell this noise from a real change. Options: more runs per version, medians, or quality
   numbers that vary less (such as shares instead of counts).
3. Measure turning off the user's Claude Code hooks during builds
   (`--settings '{"disableAllHooks":true}'`). Hooks can add their own context to every build, so
   turning them off may make builds more predictable. It was left out of #8, because it changes
   what Claude sees and was not measured on its own.

## Ideas from using pr-tour (2026-11-05)

Planned order: step counts and numbers in the outline (done on `feat/outline-step-count`),
then "→ step N" badges in the code, then the flow map, then the demo tour below.

### "→ step N" badges in the code

- Every call into a tour step gets a small "→ step N" badge, right after the call (option A,
  chosen over a badge at the end of the line). The call that leads to the next step gets the
  stronger colour. This replaces the "next step →" marker at the far right of the line.
- A call that reaches a step through a helper also gets one: "→ step 3 (through helper)".
  Clicking it goes to the step, not to the helper.
- Badges come only from what the code check found (call sites and proven links), so the same
  tour always shows the same badges. A link only Claude claims gets no badge, or a weaker one.

### Demo tour with a step-through (after the flow map)

New users do not know what the outline and code marks mean: the filled dot (the step has
changes), the hollow dot (no changes, here to show the flow), step numbers, "Called from",
the "→ step N" badges, seen counts and the keys.

- Ship a made-up demo PR and tour inside pr-tour, in the style of the `acme/loans` test
  fixtures. It needs no GitHub and no Claude build, so it works offline right after install.
- A fixed demo can show every element on purpose. A real tour differs per build, so a
  walkthrough on the reader's first real PR cannot count on what it will contain.
- A short step-through on the demo points at each element in turn. It starts once, the first
  time pr-tour opens, and can be started again later.
- A "?" panel in every tour explains the same marks, so the help stays at hand.

### Later

- Make some choices configurable, like whether unchanged flow steps count in progress.
- Open question: the server could move from TypeScript to Go (the code checker is Go
  already). First decide what pr-tour should become and how it is shipped.

## Possible problems: import for other tools (wanted, after Claude's check)

Decided 2026-11-08: the import comes right after part 2 (Claude's check) of
`specs/2026-11-07-possible-problems-design.md`. It is the way for a Claude skill, a script or a
local linter to add warnings, since they do not post to GitHub. Two shapes to choose from when it
is planned: a new `pr-tour problems import` command (as in the spec), or an optional `problems`
list in the tour JSON that `pr-tour import` (and so the `/tour` skill) already takes. The warning
model and all screens already exist, so it is one small PR without screen work.

## Rebuilds after new commits (2026-11-10)

A rebuild makes a new tour from scratch: Claude does not see the old tour. Seen marks survive
only when a step keeps both its id and its code hash, and ids come from position (`assignIds`
in `src/server/build.ts`). Claude often orders the tour differently, so marks on unchanged code
are lost.

- **Small fix (wanted):** match seen marks on the step's code hash alone, not on id plus hash.
  A step whose code is unchanged keeps its mark wherever it moves; a step whose lines changed
  loses it, which is right. Fix the store comment that already claims matching by hash. Still
  open.
- **Done (2026-12-07):** "what changed since my last look" now has its own mode. After a
  rebuild, the **Only changes** switch shows only the steps that changed since your last
  review in pr-tour, and marks the new lines. See
  `docs/superpowers/specs/2026-12-07-since-last-review-design.md`. The seen-marks fix above is
  separate and still open.
- **Experiment (later, measure first):** give Claude the old tour as a hint ("keep this order
  where it still fits"), so flows stay recognisable and more marks survive. Compare 3 builds
  with and without the hint on the same commit; the hint can also lock in a wrong order.
- Not planned: patching only the changed parts of the old tour. It keeps the old tour's
  mistakes and makes quality harder to hold.

## Claude's check: prompt follow-ups (next, 2026-12-07)

Claude's check merged in #23. Its quality check (3 runs on the benchmark PR, each problem
judged against the code by two separate reviewers) found:

- No problem was wrong about the code.
- About half the problems repeat trade-offs that the PR's own docs and decision records
  already explain. The check does not read the docs the PR changes.
- The levels run one step too high: most "risk" problems should be "look".
- Coming back in several runs did not predict value. The most important problem came up in
  only one of three runs, so "keep only what repeats" would drop it.

To do, in one PR:

1. Tell the prompt to read the docs and decision records in the PR, and to leave out
   trade-offs the author already wrote down.
2. Sharpen the levels: "risk" only when realistic conditions make it go wrong; otherwise
   "look".
3. Measure before merging: 3 runs before and 3 after on the same benchmark tour. Two separate
   reviewers judge each problem as real, noise or wrong, and the user decides on the ones
   they disagree on. Merge only when noise drops and no real problem is lost.

Results stay outside this repo, with the benchmark.

## Since your last review: follow-ups

These can wait. They came from the final review of the feature.

- Store tests do not close their stores.
- The doc in `api.ts` does not say how homes without hunks are handled.
- A file that main renames while the PR deletes from it counts twice.
- `between.find` by `oldPath` may pick an added file. This only affects the undone hint.
- No tests yet for undone lines on a home with whole-file ranges, or for context-line mapping.
- A store error after a review was sent gives a 500.
- `/since` reads the PR head from GitHub each time, without a cache.
- `ReviewedBodySchema` does not check that the shas are 40 hex characters.
- The `/reviewed` 404 test should check the error text.
- The outline and the overview differ for a flow with no changes.
- The filtered branches in `homes.ts` are only tested through `TourView`.
- Going back to the place the tour opened on counts as not moved.
- An answer with no changed homes hides the `undoneElsewhere` note.
- The undone text is written twice, in `StepPane` and in `Overview`.
- Following a call into other code while the mode is on is not tested.
- An old `markReviewed` result can show "Saved" for a new tour.
- The "Saved" and "Sent" notices can show at the same time.
- Submit is not disabled during a save.
- The README does not say that the mode needs the tour to be on the PR head.
- The seen count in the top bar does not follow the mode.
- The switch has no key.
- Opening "N unchanged steps" does not show which steps changed.
- With the mode on, Approve lists every unseen home.
- No test runs `compareSince` on real git output.
