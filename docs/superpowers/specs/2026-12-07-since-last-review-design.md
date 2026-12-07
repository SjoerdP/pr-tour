# Since your last review

## Why

A PR often comes back after you reviewed it: the author fixed your comments or added work.
Today you rebuild the tour and read it all again, because nothing tells you what is new. You
want to review only what changed since your last review, and see those changes clearly.

## What it is

A "since your last review" mode in the tour. It shows only the steps with new changes, and in
those steps it marks the lines that are new. The tour's explanations, flows and keys stay the
same.

## Goals

- After a rebuild, you can go through only the steps that changed since your last review.
- Inside such a step, you see at a glance which lines are new since that review.
- It works after a force-push or a rebase onto a newer `main`: changes that came from `main`
  are not shown as the author's new work.

## Non-goals

- No change to how tours are built. Claude does not see the old tour.
- No new GitHub writes. We only read your reviews.
- Not a commit-by-commit view.
- Not the seen-marks fix from the backlog (match marks on code hash alone). That is a separate
  small PR.

## Anti-goals

- Hiding a change you have not reviewed. If we are not sure a line is old, we show it as new.
- Showing changes from `main` after a rebase as if the author made them.

## The starting point ("since when")

1. **Your last submitted review on GitHub.** The latest review by you on this PR that is a
   real review: approved, changes requested, or commented with a body or at least one new
   thread. A review that only holds replies to existing threads does not count. On GitHub a
   reply is also a review on the newest commit, so counting it would move the starting point
   past code you did not read. Its commit is the starting point.
2. **Fallback: the commit of your previous tour.** If you never submitted a review, the head
   commit of the tour that the rebuild replaced.
3. **On your own PR**, your reviews do not count (they are mostly replies). Only the fallback
   applies.
4. **The mode is not offered** when there is no starting point, when it equals the tour's head,
   or when the tour is outdated (the PR has newer commits than the tour; the page already says
   to rebuild). It is also not offered when the starting commit comes after the tour's head
   (`git merge-base --is-ancestor <tour head> <start>`): you reviewed newer code than this tour.
   A starting commit on lost history (after a force-push) is fine: the method below compares
   the PR's changes, not commit order.

Pending (not submitted) reviews do not count.

## How "new" is decided

All work happens on the server, after the tour is built or when the PR page loads.

- The old PR diff: from `merge-base(current base, oldHead)` to the old head. GitHub does not
  give the base at review time, so this is only wrong if the PR's base branch was changed. The new PR diff: the tour's own diff.
- An added line in the new PR diff (`+`) is **new** when it is not an unchanged part of the PR
  between old head and new head. Concretely: run `git diff oldHead newHead -- <file>` and take
  the head lines it adds or changes. A `+` line of the new PR diff that is also in that set is
  new. A `+` line not in that set was already in the PR at the old head: old.
- This handles rebases: lines that `main` brought in are not `+` lines of the PR diff, so they
  are never marked.
- A deleted line in the new PR diff (`-`) is **new** when the old PR diff did not delete the same
  text in the same file. Match by text, counting duplicates.
- Lines the PR changed at the old head but no longer changes (the author undid something) are
  not in the tour. We map each such line's old-head position into the new head with
  `git diff oldHead newHead`, and pick the step whose `file` and `startLine..endLine` contain
  it. That step shows a short note: "3 lines from your last review are no longer changed."
  Lines that map to no step (or have no head position, like a deleted line that came back) go
  in one note on the overview.
- If anything fails (a commit is missing, git errors), every changed line counts as new and a
  short note says why. We never hide lines on a guess.

A step is **changed since your review** when at least one of its lines is new. The "other"
groups and foundations count the same way as flow steps.

## What you see

- **Top bar:** "Since your last review (Dec 3): 4 of 12 steps changed" with an on/off switch.
  When the starting point is a previous tour, it says "Since your last tour" instead.
- **Mode on (default when it is offered):**
  - The outline shows only changed steps. Unchanged steps fold into one line per flow, like
    "3 unchanged steps", which you can open.
  - Next/previous step and the progress count go through changed steps only.
  - In a changed step, new lines get a clear marker in the gutter and a stronger background.
    Lines that were already in your review stay as they are now but dimmed.
  - The overview opens on the first changed step.
- **Mode off:** the tour as today.
- Seen marks work as today in both modes.

```
 Since your last review (Dec 3) · 4 of 12 steps changed   [● only changes]

 Repay flow
   2  Validate amount            ● new lines
      3 unchanged steps ▸
   6  Write repayment            ● new lines
```

## Data

- **Reviewed commit:** read from GitHub with the PR's reviews by the viewer (GraphQL
  `reviews(author: <viewer>)`, last one, `commit { oid }` and `submittedAt`). Fetched with the
  review state that the PR page already loads.
- **Previous tour head:** saved in the tour JSON as an optional `previousHeadSha` when a tour
  replaces one on another head. A rebuild on the same head copies the old value forward, so a
  retry does not lose it. No database migration. (`feat/claude-check` adds schema 4, so a
  migration here would clash with it.)
- **Old commits:** the bare repo keeps every commit a tour was built on (`KEEP_REFS` in `src/server/repo.ts`). A
  reviewed commit without a tour is fetched by SHA. If GitHub no longer has it (force-push and
  gc), we fall back as described in "How new is decided".
- The result is a per-home list of new head lines and new deleted lines, sent with the tour.
  It is computed again when the starting point changes (you submit a new review).

## Approaches considered

- **A. Only changed steps, no line marks.** Simple. But you still read whole steps to find the
  one new line. Does not give "easy to review specific changes".
- **B. Changed steps plus marked new lines (chosen).** Keeps the tour's explanations and shows
  exactly what is new. More work: matching lines between two versions of the PR.
- **C. A separate plain diff screen.** Quick and needs no rebuild, but has no explanations or
  flows.

The user asked for my pick. B fits "easy to review specific changes" best and reuses the tour.
The user said they usually submit a review after a tour, so the last review is the main
starting point.

## My calls (open to change)

- The mode is on by default when it is offered.
- Reviews that only hold thread replies do not count.
- On your own PR, only the previous tour counts as a starting point.
- No mode when the tour is outdated or your review is newer than the tour.
- Undone lines go to the step that now holds their position, else the overview.
- Undone changes are a note, not shown lines.
- When unsure, a line counts as new.

## Left to the builder

- The exact marker style, within the existing styles.
- Whether the line sets are computed at build time and stored in the tour, or on page load and
  cached.
- Keys for the switch, following `shortcuts.ts`.

## Testing

- Unit tests for the line matching: plain new commits, a rebase onto newer `main`, a
  force-push, undone changes, duplicate deleted lines, a missing commit.
- Use the made-up `acme/loans` repay flow for fixtures. No data from real PRs.
- Check on screen with a scratch `PR_TOUR_HOME` and port 4398.
