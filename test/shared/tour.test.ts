import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  TourBodyInputSchema,
  TourBodySchema,
  TourSchema,
  homeIds,
  lastChangedStepIndex,
  progressHomeIds,
  tourBodyJsonSchema,
  type Flow,
  type Step,
  type TourBodyInput,
} from '../../src/shared/tour.js';

// Claude's raw output: no ids yet.
function fixture(): TourBodyInput {
  return JSON.parse(
    readFileSync(new URL('../fixtures/tour-body.json', import.meta.url), 'utf8'),
  ) as TourBodyInput;
}

// The fixture with ids as the builder will assign them.
function bodyWithIds() {
  const body = fixture();
  body.foundations.forEach((f, i) => (f.id = `f${i + 1}`));
  body.flows.forEach((flow, i) => {
    flow.id = `F${i + 1}`;
    flow.steps.forEach((s, j) => (s.id = `F${i + 1}.S${j + 1}`));
  });
  body.other.forEach((g, i) => g.items.forEach((item, j) => (item.id = `o${i + 1}.${j + 1}`)));
  return body;
}

const meta = {
  repo: 'acme/loans',
  pr: 7,
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  source: 'inferred',
  createdAt: '2026-10-28T12:00:00.000Z',
};

describe('TourBodyInputSchema', () => {
  it('parses a valid body', () => {
    expect(() => TourBodyInputSchema.parse(fixture())).not.toThrow();
  });

  it('rejects a step without why', () => {
    const body = fixture() as unknown as { flows: { steps: Record<string, unknown>[] }[] };
    delete body.flows[0]!.steps[0]!.why;
    expect(TourBodyInputSchema.safeParse(body).success).toBe(false);
  });

  it('a flow may have a why; a body without one still parses', () => {
    const body = fixture();
    expect(body.flows[0]!.why).toBeUndefined();
    body.flows[0]!.why = 'The repay path.';
    expect(TourBodyInputSchema.parse(body).flows[0]!.why).toBe('The repay path.');
  });

  it('rejects an unknown risk', () => {
    const body = fixture() as unknown as { flows: { steps: Record<string, unknown>[] }[] };
    body.flows[0]!.steps[0]!.risk = 'maybe';
    expect(TourBodyInputSchema.safeParse(body).success).toBe(false);
  });

  it('accepts a whole-file range', () => {
    const body = fixture();
    body.other[0]!.items[0]!.homes = [{ file: 'logo.png', whole: true }];
    const parsed = TourBodyInputSchema.parse(body);
    expect(parsed.other[0]!.items[0]!.homes).toEqual([{ file: 'logo.png', whole: true }]);
  });

  it('rejects a range that ends before it starts', () => {
    const body = fixture();
    body.foundations[0]!.homes = [{ file: 'a.sql', side: 'new', start: 5, end: 4 }];
    expect(TourBodyInputSchema.safeParse(body).success).toBe(false);
  });

  it('rejects line 0: lines are 1-based', () => {
    const body = fixture();
    body.foundations[0]!.homes = [{ file: 'a.sql', side: 'new', start: 0, end: 3 }];
    expect(TourBodyInputSchema.safeParse(body).success).toBe(false);
  });

  it('accepts a single-line range', () => {
    const body = fixture();
    body.foundations[0]!.homes = [{ file: 'a.sql', side: 'old', start: 3, end: 3 }];
    expect(TourBodyInputSchema.safeParse(body).success).toBe(true);
  });
});

describe('step from', () => {
  type Body = ReturnType<typeof fixture>;
  /** The fixture's flow with a third step, called by `from`. */
  function withThirdStep(from: unknown): Body {
    const body = fixture();
    const steps = body.flows[0]!.steps;
    steps.push({ ...steps[1]!, title: 'Third', from } as Step);
    return body;
  }
  function messages(body: unknown): string[] {
    const result = TourBodyInputSchema.safeParse(body);
    return result.success ? [] : result.error.issues.map((i) => i.message);
  }

  it('accepts a call from an earlier step, also not the one just before', () => {
    const body = withThirdStep({ step: 1, line: 30, how: 'service', via: 'loansClient.post' });
    expect(TourBodyInputSchema.parse(body).flows[0]!.steps[2]!.from).toEqual({
      step: 1,
      line: 30,
      how: 'service',
      via: 'loansClient.post',
    });
  });

  it('requires from on every step after the first', () => {
    const body = fixture();
    delete body.flows[0]!.steps[1]!.from;
    expect(messages(body)).toEqual([
      'step 2 needs "from": the earlier step of this flow that calls it',
    ]);
  });

  it('rejects from on the first step: the entry starts the flow', () => {
    const body = fixture();
    body.flows[0]!.steps[0]!.from = { step: 1, line: 12, how: 'call' };
    expect(messages(body)).toEqual(['the first step of a flow has no "from"']);
  });

  it('rejects from that points at this step or a later one', () => {
    expect(messages(withThirdStep({ step: 3, line: 6, how: 'call' }))).toEqual([
      'step 3 "from.step" must be an earlier step of this flow: 1 to 2',
    ]);
  });

  it('a stored tour may lack from: tours from before it was added still load', () => {
    const body = bodyWithIds();
    delete body.flows[0]!.steps[1]!.from;
    expect(TourBodySchema.safeParse(body).success).toBe(true);
  });
});

describe('TourBodySchema', () => {
  it('requires ids, unlike the input schema', () => {
    expect(TourBodySchema.safeParse(fixture()).success).toBe(false);
    expect(TourBodySchema.safeParse(bodyWithIds()).success).toBe(true);
  });
});

describe('TourSchema', () => {
  it('parses a body with meta, check and hashes', () => {
    const tour = { ...bodyWithIds(), ...meta, check: { problems: [] }, hashes: { f1: 'h1' } };
    expect(TourSchema.parse(tour)).toEqual(tour);
  });

  it('a stored tour keeps claudeCheck and the input schema drops it', () => {
    const claudeCheck = {
      ranAt: '2026-10-28T12:05:00.000Z',
      ms: 90000,
      problems: [
        {
          key: 'claude-1',
          level: 'risk',
          title: 'The fee is charged twice on retry.',
          why: 'Retry calls charge again without checking.',
          sources: ['Claude'],
          at: { kind: 'line', file: 'loans/repay.go', side: 'new', line: 45 },
        },
      ],
      dropped: 1,
    };
    const tour = {
      ...bodyWithIds(),
      ...meta,
      check: { problems: [] },
      hashes: { f1: 'h1' },
      claudeCheck,
    };
    expect(TourSchema.parse(tour).claudeCheck).toEqual(claudeCheck);
    const failed = { ...tour, claudeCheck: { ...claudeCheck, problems: [], error: 'Timed out.' } };
    expect(TourSchema.parse(failed).claudeCheck?.error).toBe('Timed out.');
    const badLevel = { ...claudeCheck, problems: [{ ...claudeCheck.problems[0], level: 'nit' }] };
    expect(TourSchema.safeParse({ ...tour, claudeCheck: badLevel }).success).toBe(false);
    expect(TourSchema.safeParse({ ...tour, claudeCheck: { ...claudeCheck, ms: -1 } }).success).toBe(
      false,
    );
    const input = TourBodyInputSchema.parse({ ...fixture(), claudeCheck });
    expect(input).not.toHaveProperty('claudeCheck');
  });

  it('rejects a tour without meta', () => {
    const tour = { ...bodyWithIds(), check: { problems: [] }, hashes: {} };
    expect(TourSchema.safeParse(tour).success).toBe(false);
  });
});

describe('tourBodyJsonSchema', () => {
  it('json schema has flows', () => {
    const schema = tourBodyJsonSchema() as { properties?: Record<string, unknown> };
    expect(schema.properties?.flows).toBeDefined();
  });
});

describe('homeIds', () => {
  it('homeIds lists all homes in order', () => {
    const tour = TourSchema.parse({
      ...bodyWithIds(),
      ...meta,
      check: { problems: [] },
      hashes: {},
    });
    expect(homeIds(tour)).toEqual(['f1', 'F1.S1', 'F1.S2', 'o1.1']);
  });
});

describe('progressHomeIds', () => {
  it('counts every flow step, also unchanged ones', () => {
    expect(progressHomeIds(TourBodySchema.parse(bodyWithIds()))).toEqual([
      'f1',
      'F1.S1',
      'F1.S2',
      'o1.1',
    ]);
  });

  it('leaves out foundations and other items without changed-line ranges', () => {
    const body = bodyWithIds();
    body.foundations[0]!.homes = [];
    body.other[0]!.items[0]!.homes = [];
    expect(progressHomeIds(TourBodySchema.parse(body))).toEqual(['F1.S1', 'F1.S2']);
  });
});

describe('lastChangedStepIndex', () => {
  function flowOf(...changed: boolean[]): Flow {
    const steps = changed.map((c, i): Step => ({
      id: `F1.S${i + 1}`,
      title: `step ${i + 1}`,
      file: 'a.ts',
      startLine: 1,
      endLine: 2,
      changed: c,
      why: 'w',
      risk: 'skim',
      sideEffects: [],
      tests: [],
      calls: [],
      homes: c ? [{ file: 'a.ts', side: 'new', start: 1, end: 2 }] : [],
    }));
    return { id: 'F1', title: 'Flow', entry: { kind: 'http', label: 'GET /' }, steps };
  }

  it('is the index of the last step with homes', () => {
    expect(lastChangedStepIndex(flowOf(true, false, true, false, false))).toBe(2);
  });

  it('is the last index when the last step is changed', () => {
    expect(lastChangedStepIndex(flowOf(false, true))).toBe(1);
  });

  it('is -1 when no step has homes', () => {
    expect(lastChangedStepIndex(flowOf(false, false))).toBe(-1);
    expect(lastChangedStepIndex(flowOf())).toBe(-1);
  });
});

describe('code-check fields', () => {
  const full = () => {
    const body = bodyWithIds();
    body.flows[0]!.steps[0]!.sideEffects[0]!.line = 20;
    return {
      ...body,
      ...meta,
      check: { problems: [] },
      hashes: {},
      analysis: {
        engine: 'go-types',
        engineVersion: '1',
        ms: 12,
        degraded: false,
        coverage: { functionSteps: 2, anchored: 2, links: 1, proven: 1, foundByCode: 0 },
        problems: [],
        review: { ran: true, ms: 5, changes: [{ step: 'F1.S1', what: 'x', reason: 'y' }] },
      },
    };
  };

  it('an old tour without the new fields parses and stays equal', () => {
    const tour = { ...bodyWithIds(), ...meta, check: { problems: [] }, hashes: {} };
    expect(TourSchema.parse(tour)).toEqual(tour);
  });

  it('a stored tour with every new field parses and keeps them', () => {
    const tour = full();
    const flow = tour.flows[0]!;
    const step = flow.steps[1]!;
    step.anchor = { name: 'outstandingBalance', startLine: 5, endLine: 20, source: 'symbol' };
    step.marks = [{ line: 7, kind: 'db-write', label: 'INSERT', source: 'both' }];
    step.callSites = [
      { line: 8, col: 3, endCol: 9, to: { file: 'a.go', line: 1 }, toStep: 'F1.S1' },
    ];
    flow.links = [
      {
        from: 'F1.S1',
        to: 'F1.S2',
        line: 18,
        how: 'call',
        via: ['w'],
        source: 'both',
        check: 'proven',
        note: 'n',
        reason: 'r',
      },
    ];
    expect(TourSchema.parse(tour)).toEqual(tour);
  });

  it("Claude's input accepts sideEffect.line and strips the stored-only fields", () => {
    const body = fixture();
    const flow = body.flows[0]!;
    const step = flow.steps[0]!;
    step.sideEffects[0]!.line = 20;
    step.anchor = { name: 'x', startLine: 1, endLine: 2, source: 'symbol' };
    step.marks = [];
    step.callSites = [];
    flow.links = [];
    const dirty = { ...body, analysis: { engine: 'none' } };
    const parsed = TourBodyInputSchema.parse(dirty);
    const out = parsed.flows[0]!.steps[0]!;
    expect(out.sideEffects[0]!.line).toBe(20);
    expect(out).not.toHaveProperty('anchor');
    expect(out).not.toHaveProperty('marks');
    expect(out).not.toHaveProperty('callSites');
    expect(parsed.flows[0]).not.toHaveProperty('links');
    expect(parsed).not.toHaveProperty('analysis');
  });
});
