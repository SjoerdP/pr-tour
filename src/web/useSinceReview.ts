import { useCallback, useEffect, useState } from 'react';
import type { SinceReview } from '../shared/api.js';
import type { Tour } from '../shared/tour.js';
import { getSince } from './api.js';

/**
 * What changed in the tour since the user's last review, and the "Only changes" switch.
 *
 * The answer is asked for once per tour (a new head or a new build) and again on `reload`;
 * never on a timer, as the server reads GitHub each time. A request that fails counts as
 * no answer: the full tour, no switch. `since` is null until an answer for this tour arrives.
 *
 * `on` is true when the mode applies: a `ready` answer with at least one changed home, and the
 * switch on. Each `ready` answer sets the switch again: on for a review point, off for a point
 * from an earlier tour. `changed` is true for every home unless the mode applies.
 */
export function useSinceReview(
  repo: string,
  pr: number,
  tour: Tour | null,
): {
  since: SinceReview | null;
  on: boolean;
  setOn: (on: boolean) => void;
  changed: (homeId: string) => boolean;
  reload: () => void;
} {
  const key = tour ? `${repo}#${pr} ${tour.headSha} ${tour.createdAt}` : null;
  const [answer, setAnswer] = useState<{ key: string; since: SinceReview | null } | null>(null);
  const [choice, setOn] = useState(true);
  // Bumped by `reload`: asks again for the same tour.
  const [loads, setLoads] = useState(0);

  useEffect(() => {
    if (key === null) return;
    let live = true;
    getSince(repo, pr).then(
      (since) => {
        if (!live) return;
        setAnswer({ key, since });
        // Against an earlier tour, not a review, the user picks the mode: it starts off.
        if (since.state === 'ready') setOn(since.from.kind === 'review');
      },
      () => {
        if (live) setAnswer({ key, since: null });
      },
    );
    return () => {
      live = false;
    };
  }, [repo, pr, key, loads]);

  // An answer for another tour does not count.
  const since = answer !== null && answer.key === key ? answer.since : null;
  // A `ready` answer with no changed home (a rebase only, say) offers no mode.
  const homes =
    since?.state === 'ready' && Object.keys(since.homes).length > 0 ? since.homes : null;
  const on = homes !== null && choice;
  const changed = useCallback(
    (homeId: string) => !on || homes === null || Object.hasOwn(homes, homeId),
    [on, homes],
  );
  const reload = useCallback(() => setLoads((n) => n + 1), []);

  return { since, on, setOn, changed, reload };
}
