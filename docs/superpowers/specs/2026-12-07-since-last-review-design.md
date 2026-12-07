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
- No new GitHub writes, and no new GitHub reads.
- Not a commit-by-commit view.
- Not the seen-marks fix from the backlog (match marks on code hash alone). That is a separate
  small PR.

## Anti-goals

- Hiding a change you have not reviewed. If we are not sure a line is old, we show it as new.
- Showing changes from `main` after a rebase as if the author made them.

## The starting point ("since when")

pr-tour remembers your reviews itself. It does not read GitHub's review list: GitHub cannot
tell a review that a bot posted in your name from one you wrote, and a reply to a thread is
also a review there.

1. **Your last review in pr-tour.** pr-tour saves a review point (the PR's head and base
   commit) when you:
   - submit a review from pr-tour, of any kind. This includes your own PRs, where pr-tour
     already lets you submit a comment review;
   - press **Done reviewing**. This saves the point without posting anything to GitHub. It is
     for when you read a PR (often your own) and have nothing to say.

   Replies sent from a thread are not reviews and save nothing.
2. **Fallback: your previous tour.** If there is no review point, the head and base of the tour
   that the last rebuild replaced.
3. **The mode is not offered** when there is no starting point, when it equals the tour's head,
   or when the tour is outdated (the PR has newer commits than the tour; the page already says
   to rebuild). A starting commit on lost history (after a force-push) is fine: the method below
   compares the PR's changes, not commit order.

The trade-off: only reviews done in pr-tour on this machine count. A review on github.com does
not move the starting point. The user reviews in pr-tour, so this is fine.

## How "new" is decided

All work happens on the server, after the tour is built or when the PR page loads.

- The old PR diff: `diffText(oldBase, oldHead)`, with the base and head saved in the review
  point. The new PR diff: the tour's own diff.
- An added line in the new PR diff (`+`) is **new** when `git diff oldHead newHead -- <file>`
  adds or changes it. A `+` line outside that set is **old** only when the old PR diff also
  added it: same text, in the same head file (a file renamed between the two heads counts under
  its new path). Being in both heads is not enough: after a base change or a rebase, a line can
  sit in both heads while the old PR did not add it.
- This handles rebases: lines that `main` brought in are not `+` lines of the PR diff, so they
  are never marked.
- A deleted line in the new PR diff (`-`) is **new** when the old PR diff did not delete that
  text in that file.
- Matching by text counts copies per file. Which copy of a repeated text is new is unknown. So
  when the new PR diff adds (or deletes) a text in a file more often than the old PR diff did,
  every copy of that text in that file is new.
- Lines the PR changed at the old head but no longer changes (the author undid something) are
  not in the tour. We map each such line's old-head position into the new head with
  `git diff oldHead newHead`, and pick the step whose `file` and `startLine..endLine` contain
  it. That step shows a short note: "3 lines from your last review are no longer changed."
  Lines that map to no step (or have no head position, like a deleted line that came back) go
  in one note on the overview.
- If anything fails (a commit is missing, git errors), the mode is not applied: you see the
  full tour, and a short note says why. We never hide lines on a guess.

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

- **Review points:** a new table (schema 5), one row per `(repo, pr, kind)`, where `kind` is
  `review` (submitted or Done reviewing) or `tour` (the head of a replaced tour). Each row holds
  the head and base commit and the time. A new point of the same kind replaces the old one.
  `review` wins over `tour`.
- A `tour` point is saved when a new tour replaces one on another head. A rebuild on the same
  head leaves it alone, so a retry does not lose it.
- **Old commits:** the bare repo keeps every commit a tour was built on (`KEEP_REFS` in
  `src/server/repo.ts`). A review point is always a tour's head and base, so its commits are
  kept too and survive a force-push. If a commit is still missing, every line counts as new (see above).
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
starting point. A first version read reviews from GitHub. The user pointed out that bots
sometimes review in their name, and that they review their own PRs. So pr-tour now keeps its
own review points.

## My calls (open to change)

- The mode is on by default when it is offered and the starting point is your last review.
  When it is your previous tour, the switch is offered but starts off: you did not review that
  tour, so the full tour is the safe start.
- A "Done reviewing" button, next to the review submit, for reading without posting.
- No mode when the tour is outdated.
- Undone lines go to the step that now holds their position, else the overview.
- Undone changes are a note, not shown lines.
- When unsure, a line counts as new.

## Left to the builder

- The exact marker style, within the existing styles.
- Whether the line sets are computed at build time and stored in the tour, or on page load and
  cached.
- Keys for the switch, following `shortcuts.ts`.
- Where the review panel shows that Done reviewing was saved.

## Testing

- Unit tests for the line matching: plain new commits, a rebase onto newer `main`, a
  force-push, undone changes, duplicate deleted lines, a missing commit.
- Store tests for review points: saving, replacing, `review` over `tour`, the schema 5 migration.
- Use the made-up `acme/loans` repay flow for fixtures. No data from real PRs.
- Check on screen with a scratch `PR_TOUR_HOME` and port 4398.
