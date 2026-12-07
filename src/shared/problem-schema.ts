import { z } from 'zod';

// The shape of a possible problem. It lives apart from problems.ts so that tour.ts can store
// problems (Claude's check) without an import cycle: problems.ts imports tour.ts.

/** How bad a possible problem is, worst first. */
export const LevelSchema = z.enum(['bug', 'risk', 'look']);

/** What a problem is about: a line, a step (a failing test), a whole file, or the whole PR. */
export const ProblemAtSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('line'),
    file: z.string(),
    side: z.enum(['new', 'old']),
    line: z.number().int().min(1),
  }),
  z.object({ kind: z.literal('step'), test: z.string() }),
  z.object({ kind: z.literal('file'), file: z.string() }),
  z.object({ kind: z.literal('pr') }),
]);

export const ProblemSchema = z.object({
  /** Stable identity, used for marks. A bot thread's problem keeps the thread's key. */
  key: z.string(),
  level: LevelSchema,
  title: z.string(),
  why: z.string().optional(),
  /** Who reported it, e.g. `CodeRabbit`, `golangci-lint`, `Claude`. */
  sources: z.array(z.string()),
  at: ProblemAtSchema,
  url: z.string().optional(),
  /** Set when the problem is a bot's review thread. */
  threadId: z.string().optional(),
});

export type Level = z.infer<typeof LevelSchema>;
export type ProblemAt = z.infer<typeof ProblemAtSchema>;
export type Problem = z.infer<typeof ProblemSchema>;
