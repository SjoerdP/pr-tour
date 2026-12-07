import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { PlacedProblem } from '../../src/shared/problems.js';
import type { Draft, ReviewThread, ThreadComment } from '../../src/shared/review.js';
import { Thread } from '../../src/web/Thread.js';
import { line, problem, WithProblems } from './problems-fake.js';

// One review thread from GitHub, with its pending reply drafts.

const NOW = new Date('2026-10-28T12:00:00Z');

function comment(id: string, overrides: Partial<ThreadComment> = {}): ThreadComment {
  return {
    id,
    author: 'alice',
    body: `Body of ${id}`,
    createdAt: '2026-10-28T09:00:00Z',
    url: `https://github.com/acme/loans/pull/42#discussion_${id}`,
    ...overrides,
  };
}

function thread(overrides: Partial<ReviewThread> = {}): ReviewThread {
  return {
    id: 'T1',
    path: 'src/loan.ts',
    side: 'new',
    line: 12,
    startLine: null,
    outdated: false,
    resolved: false,
    bot: false,
    comments: [comment('c1'), comment('c2', { author: 'bob', createdAt: '2026-10-28T11:58:00Z' })],
    ...overrides,
  };
}

function reply(id: number, body: string, threadId = 'T1'): Draft {
  return { id, kind: 'reply', threadId, body, createdAt: '2026-10-28T11:00:00Z' };
}

type Options = Partial<Parameters<typeof Thread>[0]>;

function renderThread(options: Options = {}, problems: PlacedProblem[] = []) {
  const props = {
    thread: thread(),
    drafts: [] as Draft[],
    viewerIsAuthor: false,
    onReply: vi.fn(() => Promise.resolve()),
    onEditDraft: vi.fn(() => Promise.resolve()),
    onDeleteDraft: vi.fn(() => Promise.resolve()),
    onResolve: vi.fn(() => Promise.resolve()),
    now: NOW,
    ...options,
  };
  render(
    <WithProblems value={{ problems }}>
      <Thread {...props} />
    </WithProblems>,
  );
  return props;
}

describe('Thread: comments', () => {
  it('shows each comment with author, relative time and a GitHub link', () => {
    renderThread();
    const items = screen.getAllByRole('article');
    expect(items).toHaveLength(2);
    expect(within(items[0]!).getByText('alice')).toBeTruthy();
    expect(within(items[0]!).getByText('3h ago')).toBeTruthy();
    expect(within(items[1]!).getByText('bob')).toBeTruthy();
    expect(within(items[1]!).getByText('2m ago')).toBeTruthy();
    const link = within(items[0]!).getByRole('link', { name: 'view on GitHub' });
    expect(link.getAttribute('href')).toBe('https://github.com/acme/loans/pull/42#discussion_c1');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noreferrer');
  });

  it('shows the body as plain text, line breaks kept, markup not parsed', () => {
    const body = 'First line\nSecond <b>bold</b> [link](https://evil.example)';
    renderThread({ thread: thread({ comments: [comment('c1', { body })] }) });
    const text = screen.getByText(/First line/);
    expect(text.textContent).toBe(body);
    expect(document.querySelector('b')).toBeNull();
    expect(screen.queryByRole('link', { name: 'link' })).toBeNull();
  });

  it('shows a suggestion block as code labeled "Suggested change"', () => {
    const body = 'Try this:\n```suggestion\nconst a = 1;\nconst b = 2;\n```\nThanks';
    renderThread({ thread: thread({ comments: [comment('c1', { body })] }) });
    const figure = screen.getByRole('figure', { name: 'Suggested change' });
    expect(
      within(figure)
        .getByText(/const a = 1;/)
        .closest('pre'),
    ).toBeTruthy();
    expect(figure.querySelector('code')!.textContent).toBe('const a = 1;\nconst b = 2;');
    expect(screen.getByText('Try this:')).toBeTruthy();
    expect(screen.getByText('Thanks')).toBeTruthy();
  });

  it('a comment URL that is not https is plain text, not a link', () => {
    renderThread({
      thread: thread({ comments: [comment('c1', { url: 'javascript:alert(1)' })] }),
    });
    const item = screen.getByRole('article');
    expect(within(item).queryByRole('link')).toBeNull();
    expect(within(item).getByText('view on GitHub')).toBeTruthy();
    expect(item.innerHTML).not.toContain('javascript:');
  });

  it('labels an outdated thread', () => {
    renderThread({ thread: thread({ outdated: true }) });
    expect(screen.getByText('Outdated')).toBeTruthy();
  });
});

describe('Thread: resolved', () => {
  it('is collapsed to one line and expands on click', () => {
    renderThread({ thread: thread({ resolved: true }) });
    const toggle = screen.getByRole('button', { name: 'Resolved · 2 comments' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryAllByRole('article')).toHaveLength(0);

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getAllByRole('article')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Unresolve' })).toBeTruthy();
  });

  it('says "1 comment" for one comment', () => {
    renderThread({ thread: thread({ resolved: true, comments: [comment('c1')] }) });
    expect(screen.getByRole('button', { name: 'Resolved · 1 comment' })).toBeTruthy();
  });

  it('Unresolve calls onResolve(false)', () => {
    const { onResolve } = renderThread({ thread: thread({ resolved: true }) });
    fireEvent.click(screen.getByRole('button', { name: /Resolved ·/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Unresolve' }));
    expect(onResolve).toHaveBeenCalledWith(false);
  });
});

describe('Thread: resolving collapses it', () => {
  it('a thread resolved while open collapses once the resolve succeeds', async () => {
    const props = {
      drafts: [] as Draft[],
      viewerIsAuthor: false,
      onReply: vi.fn(),
      onEditDraft: vi.fn(),
      onDeleteDraft: vi.fn(),
      onResolve: vi.fn(() => Promise.resolve()),
      now: NOW,
    };
    const { rerender } = render(<Thread {...props} thread={thread()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }));
    await vi.waitFor(() => expect(props.onResolve).toHaveBeenCalledWith(true));
    // The review hook marks the thread resolved once GitHub has answered.
    rerender(<Thread {...props} thread={thread({ resolved: true })} />);

    await vi.waitFor(() =>
      expect(screen.getByRole('button', { name: /Resolved ·/ }).getAttribute('aria-expanded')).toBe(
        'false',
      ),
    );
    expect(screen.queryAllByRole('article')).toHaveLength(0);
  });

  it('a failed resolve leaves it open', async () => {
    renderThread({ onResolve: vi.fn(() => Promise.reject(new Error('No access'))) });
    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }));
    await screen.findByRole('alert');
    expect(screen.getAllByRole('article')).toHaveLength(2);
  });
});

describe('Thread: actions', () => {
  it('Resolve calls onResolve(true)', () => {
    const { onResolve } = renderThread();
    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }));
    expect(onResolve).toHaveBeenCalledWith(true);
  });

  it('the author of the PR can reply and resolve too', () => {
    renderThread({ viewerIsAuthor: true });
    expect(screen.getByRole('button', { name: 'Reply' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Resolve' })).toBeTruthy();
  });

  it('a failed resolve shows a short error', async () => {
    renderThread({ onResolve: vi.fn(() => Promise.reject(new Error('No access'))) });
    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }));
    expect((await screen.findByRole('alert')).textContent).toContain('No access');
  });

  it('Reply opens a composer; submitting calls onReply and closes it', async () => {
    const { onReply } = renderThread();
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }));
    const textarea = screen.getByRole('textbox');
    fireEvent.change(textarea, { target: { value: 'Agreed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add reply' }));
    expect(onReply).toHaveBeenCalledWith('Agreed');
    await vi.waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  });

  it('a failed reply keeps the composer and the text', async () => {
    renderThread({ onReply: vi.fn(() => Promise.reject(new Error('Offline'))) });
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }));
    const textarea = screen.getByRole<HTMLTextAreaElement>('textbox');
    fireEvent.change(textarea, { target: { value: 'Agreed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add reply' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Offline');
    expect(textarea.value).toBe('Agreed');
  });

  it('cancelling the reply composer closes it', () => {
    renderThread();
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }));
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});

describe('Thread: pending reply drafts', () => {
  it('shows only this thread\'s reply drafts, labeled "Pending"', () => {
    renderThread({ drafts: [reply(1, 'My pending reply'), reply(2, 'Other thread', 'T2')] });
    const pending = screen.getByText('My pending reply').closest('.draft-card') as HTMLElement;
    expect(within(pending).getByText('Pending')).toBeTruthy();
    expect(screen.queryByText('Other thread')).toBeNull();
  });

  it('Edit opens a composer with the draft text and saves via onEditDraft', async () => {
    const { onEditDraft } = renderThread({ drafts: [reply(7, 'Old text')] });
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const textarea = screen.getByRole<HTMLTextAreaElement>('textbox');
    expect(textarea.value).toBe('Old text');
    fireEvent.change(textarea, { target: { value: 'New text' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onEditDraft).toHaveBeenCalledWith(7, 'New text');
    await vi.waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  });

  it('Delete calls onDeleteDraft; a failure shows a short error', async () => {
    const onDeleteDraft = vi.fn(() => Promise.reject(new Error('Gone wrong')));
    renderThread({ drafts: [reply(7, 'Old text')], onDeleteDraft });
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(onDeleteDraft).toHaveBeenCalledWith(7);
    expect((await screen.findByRole('alert')).textContent).toContain('Gone wrong');
    expect(screen.getByText('Old text')).toBeTruthy();
  });
});

describe('Thread: a bot thread that is a possible problem', () => {
  const botProblem = problem('T1', 'bug', line('src/loan.ts', 12), 'F1.S1', {
    threadId: 'T1',
    sources: ['CodeRabbit', 'golangci-lint'],
  });

  it('a bot thread shows its level and the mark buttons, and no second card', () => {
    renderThread({ thread: thread({ bot: true }) }, [botProblem]);
    const section = screen.getByRole('region', { name: 'Thread on src/loan.ts' });
    const head = section.querySelector('.thread-head') as HTMLElement;
    expect(within(head).getByText('Likely bug')).toBeTruthy();
    expect(within(head).getByText('CodeRabbit')).toBeTruthy();
    expect(within(head).getByText('golangci-lint')).toBeTruthy();
    const real = within(head).getByRole('button', { name: 'Real problem' });
    const not = within(head).getByRole('button', { name: 'Not a problem' });
    expect(real.getAttribute('aria-pressed')).toBe('false');
    expect(not.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(real);
    expect(real.getAttribute('aria-pressed')).toBe('true');
    // No problem card next to the thread.
    expect(document.querySelector('.problem-card')).toBeNull();
    // The comments stay.
    expect(screen.getAllByRole('article')).toHaveLength(2);
  });

  it('a bot thread that took in a Claude problem keeps what Claude said one click away', () => {
    const merged = {
      ...botProblem,
      merged: [{ sources: ['Claude'], title: 'Retry charges again.', why: 'No check on retry.' }],
    };
    renderThread({ thread: thread({ bot: true }) }, [merged]);
    const toggle = screen.getByText('What Claude said');
    const details = toggle.closest('details')!;
    expect(details.open).toBe(false);
    fireEvent.click(toggle);
    expect(details.open).toBe(true);
    expect(within(details).getByText('Retry charges again.')).toBeTruthy();
    expect(within(details).getByText('No check on retry.')).toBeTruthy();
  });

  it('read-only: the level and sources, but no mark buttons', () => {
    renderThread({ thread: thread({ bot: true }), readOnly: true }, [botProblem]);
    expect(screen.getByText('Likely bug')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Real problem' })).toBeNull();
  });

  it('a thread that is no problem has no level', () => {
    renderThread({}, [{ ...botProblem, threadId: 'T2' }]);
    expect(screen.queryByText('Likely bug')).toBeNull();
    expect(document.querySelector('.thread-head')).toBeNull();
  });

  it('marked "Not a problem", it folds to one line; a click opens it', () => {
    renderThread({ thread: thread({ bot: true }) }, [botProblem]);
    fireEvent.click(screen.getByRole('button', { name: 'Not a problem' }));
    const folded = screen.getByRole('button', { name: `Not a problem · ${botProblem.title}` });
    expect(screen.queryAllByRole('article')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull();

    fireEvent.click(folded);
    expect(screen.getAllByRole('article')).toHaveLength(2);
    const not = screen.getByRole('button', { name: 'Not a problem' });
    expect(not.getAttribute('aria-pressed')).toBe('true');
    // Taking the mark away keeps it open; marking it again folds it again.
    fireEvent.click(not);
    fireEvent.click(screen.getByRole('button', { name: 'Not a problem' }));
    expect(
      screen.getByRole('button', { name: `Not a problem · ${botProblem.title}` }),
    ).toBeTruthy();
  });
});
