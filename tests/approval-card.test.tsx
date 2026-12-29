/** @vitest-environment jsdom */
/** The approval card answers with the harness's real option ids, carries question answers and
 *  edited input, and degrades honestly when the transport refuses the answer. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DEFAULT_DICTATION } from '../src/shared/dictation';
import type { AppSettings, ApprovalDecision, ApprovalRequest, SessionMeta, TranscriptItem } from '../src/shared/types';

const { recording, startRecording } = vi.hoisted(() => {
  const recording = { stop: vi.fn(async (): Promise<Uint8Array | null> => new Uint8Array([82, 73, 70, 70, 1, 2, 3])), cancel: vi.fn(), level: () => 0.5 };
  return { recording, startRecording: vi.fn(async () => recording) };
});
vi.mock('../src/renderer/src/dictation', async (original) => ({ ...(await original<typeof import('../src/renderer/src/dictation')>()), startRecording }));

import { ApprovalCard } from '../src/renderer/src/components/Transcript';
import { useStore } from '../src/renderer/src/store';

const invoke = vi.fn(async (channel: string, _req?: unknown): Promise<unknown> => {
  if (channel === 'dictation:transcribe') return { text: 'canary rollout', engine: 'cloud', ms: 10 };
  return undefined;
});
const can = vi.fn((_channel: string) => true);

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async (channel: string) => (channel === 'dictation:transcribe' ? { text: 'canary rollout', engine: 'cloud', ms: 10 } : undefined));
  can.mockReset();
  can.mockReturnValue(true);
  startRecording.mockReset();
  startRecording.mockResolvedValue(recording);
  recording.stop.mockReset();
  recording.stop.mockResolvedValue(new Uint8Array([82, 73, 70, 70, 1, 2, 3]));
  recording.cancel.mockReset();
  (window as unknown as { harness: unknown }).harness = { platform: 'win32', invoke, on: () => () => undefined, can };
  useStore.setState({
    toasts: [],
    settings: {
      providers: [{ id: 'openrouter', kind: 'openrouter', name: 'OpenRouter', hasApiKey: true, models: [], enabled: true }],
      dictation: { ...DEFAULT_DICTATION, engine: 'cloud' }
    } as unknown as AppSettings
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const request: ApprovalRequest = {
  id: 'ap1', sessionId: 's1', harness: 'acp', kind: 'permission', title: 'Run a command',
  command: 'rm -rf build', cwd: '/repo',
  options: [
    { id: 'acp-allow-once', label: 'Allow once', kind: 'allow' },
    { id: 'acp-deny', label: 'Deny', kind: 'deny' }
  ],
  createdAt: 1
};

const item = (request: ApprovalRequest, decision?: ApprovalDecision): Extract<TranscriptItem, { kind: 'approval' }> =>
  ({ id: 'ap1', kind: 'approval', ts: 1, request, decision });

it('renders a historical cross-session request without offering to answer it', () => {
  render(<ApprovalCard item={item(request)} sessionId="s_other" />);
  expect(screen.getByText('Run a command')).toBeTruthy();
  expect(screen.getByText('Historical request')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
});

it('sends the harness option id with the question answers and the edited command', () => {
  const req: ApprovalRequest = {
    ...request,
    input: { command: 'rm -rf build' },
    questions: [{ id: 'q1', question: 'Which environment?', options: [{ label: 'staging' }, { label: 'production' }] }]
  };
  const { container } = render(<ApprovalCard item={item(req)} sessionId="s1" />);
  fireEvent.click(screen.getByRole('button', { name: 'staging' }));
  fireEvent.change(container.querySelector('.approval-cmd')!, { target: { value: 'rm -rf dist' } });
  fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));

  expect(invoke).toHaveBeenCalledWith('approvals:respond', {
    sessionId: 's1',
    requestId: 'ap1',
    decision: {
      optionId: 'acp-allow-once',
      note: undefined,
      answers: { q1: 'staging' },
      updatedInput: { command: 'rm -rf dist' }
    }
  });
});

it('unselects a chosen option when it is clicked again, and sends no answer for that question', () => {
  const req: ApprovalRequest = {
    ...request,
    questions: [{ id: 'q1', question: 'Which environment?', options: [{ label: 'staging' }, { label: 'production' }] }]
  };
  render(<ApprovalCard item={item(req)} sessionId="s1" />);
  const staging = screen.getByRole('button', { name: 'staging' });
  fireEvent.click(staging);
  expect(staging.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(staging);
  expect(staging.getAttribute('aria-pressed')).toBe('false');
  expect(staging.className).not.toContain('active');
  fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));

  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith('approvals:respond', expect.objectContaining({
    decision: expect.objectContaining({ optionId: 'acp-allow-once', answers: {} })
  }));
});

it('switches to another option without keeping the previous one', () => {
  const req: ApprovalRequest = {
    ...request,
    questions: [{ id: 'q1', question: 'Which environment?', options: [{ label: 'staging' }, { label: 'production' }] }]
  };
  render(<ApprovalCard item={item(req)} sessionId="s1" />);
  fireEvent.click(screen.getByRole('button', { name: 'staging' }));
  fireEvent.click(screen.getByRole('button', { name: 'production' }));
  fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
  expect(invoke).toHaveBeenCalledWith('approvals:respond', expect.objectContaining({
    decision: expect.objectContaining({ answers: { q1: 'production' } })
  }));
});

it('labels a decided card by the option the harness chose, not a hardcoded allow', () => {
  render(<ApprovalCard item={item(request, { optionId: 'acp-deny' })} sessionId="s1" />);
  expect(screen.getByText('Deny')).toBeTruthy();
  expect(screen.getByText('rm -rf build')).toBeTruthy();
});

it('does not present stale selected answers as accepted on a skipped question', () => {
  const req: ApprovalRequest = { ...request, kind: 'question', questions: [{ id: 'q1', question: 'Where?', options: [{ label: 'production', description: 'Ship publicly.' }] }] };
  render(<ApprovalCard item={item(req, { optionId: 'acp-deny', answers: { q1: 'production' }, note: 'Wait for review.' })} sessionId="s1" />);
  expect(screen.queryByText('production', { exact: true })).toBeNull();
  expect(screen.queryByText('Ship publicly.', { exact: true })).toBeNull();
  expect(screen.getByText('No answer provided')).toBeTruthy();
  expect(screen.getByText('Wait for review.')).toBeTruthy();
});

it('tells the user to decide on the computer when the answer would be refused', () => {
  can.mockImplementation((channel: string) => channel !== 'approvals:respond');
  render(<ApprovalCard item={item(request)} sessionId="s1" />);
  expect(screen.getByText('Decide on your computer')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Deny' })).toBeNull();
});

it('reports a failed answer as an error toast', async () => {
  invoke.mockRejectedValueOnce(new Error('not paired'));
  render(<ApprovalCard item={item(request)} sessionId="s1" />);
  fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
  await waitFor(() => expect(useStore.getState().toasts.some((t) => t.kind === 'error' && t.text.includes('not paired'))).toBe(true));
});

const question: ApprovalRequest = {
  id: 'question1', sessionId: 's1', harness: 'pi', kind: 'question', title: 'Deployment',
  questions: [{
    id: 'environment', question: 'Which environment?', allowOther: true,
    options: [
      { label: 'staging', description: 'Test safely before shipping to customers.' },
      { label: 'production', description: 'Ship directly to all customers.' }
    ]
  }],
  options: [{ id: 'answer', label: 'Answer', kind: 'allow' }, { id: 'skip', label: 'Skip', kind: 'deny' }],
  createdAt: 1
};

const contextLabel = 'Additional context (optional)';

function expectQuestionDecision(optionId: string, answers: Record<string, string>, note: string) {
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith('approvals:respond', {
    sessionId: 's1', requestId: 'question1', decision: { optionId, answers, note }
  });
}

describe('structured questions', () => {
  it('shows option details upfront, with a label-only button name and linked description', () => {
    render(<ApprovalCard item={item(question)} sessionId="s1" />);
    for (const option of question.questions![0]!.options!) {
      const button = screen.getByRole('button', { name: option.label });
      const description = within(button).getByText(option.description!);
      expect(description.hidden).toBe(false);
      expect(button.getAttribute('aria-describedby')).toBe(description.id);
      expect(description.id).not.toBe('');
      expect(button.getAttribute('title')).toBeNull();
      expect((button as HTMLButtonElement).disabled).toBe(false);
      button.focus();
      expect(document.activeElement).toBe(button);
    }
  });

  it('submits the chosen option together with optional card-level context before the actions', () => {
    const { container } = render(<ApprovalCard item={item(question)} sessionId="s1" />);
    const staging = screen.getByRole('button', { name: 'staging' });
    fireEvent.click(staging);
    const context = screen.getByRole('textbox', { name: contextLabel });
    fireEvent.change(context, { target: { value: '  Use the release branch.  ' } });
    expect(staging.getAttribute('aria-pressed')).toBe('true');
    expect(context.compareDocumentPosition(container.querySelector('.approval-actions')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
    expectQuestionDecision('answer', { environment: 'staging' }, 'Use the release branch.');
  });

  it('keeps a typed alternative separate from the additional context', () => {
    render(<ApprovalCard item={item(question)} sessionId="s1" />);
    fireEvent.click(screen.getByRole('button', { name: 'staging' }));
    fireEvent.change(screen.getByRole('textbox', { name: /Type an answer/ }), { target: { value: 'preview' } });
    fireEvent.change(screen.getByRole('textbox', { name: contextLabel }), { target: { value: 'For the design review only.' } });
    expect(screen.getByRole('button', { name: 'staging' }).getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
    expectQuestionDecision('answer', { environment: 'preview' }, 'For the design review only.');
  });

  it('clears a typed alternative when a listed option is selected', () => {
    render(<ApprovalCard item={item(question)} sessionId="s1" />);
    const alternative = screen.getByRole('textbox', { name: /Type an answer/ }) as HTMLInputElement;
    fireEvent.change(alternative, { target: { value: 'preview' } });
    fireEvent.click(screen.getByRole('button', { name: 'production' }));
    expect(alternative.value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
    expect(invoke).toHaveBeenCalledWith('approvals:respond', expect.objectContaining({
      decision: { optionId: 'answer', answers: { environment: 'production' }, note: undefined }
    }));
  });

  it('submits context when the question is skipped', () => {
    render(<ApprovalCard item={item(question)} sessionId="s1" />);
    fireEvent.change(screen.getByRole('textbox', { name: contextLabel }), { target: { value: 'Wait for release approval.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    expectQuestionDecision('skip', {}, 'Wait for release approval.');
  });

  it('does not offer context on a raw extension dialog that cannot carry it', () => {
    render(<ApprovalCard item={item({ ...question, supportsQuestionComment: false })} sessionId="s1" />);
    expect(screen.queryByRole('textbox', { name: contextLabel })).toBeNull();
    expect(screen.queryByPlaceholderText(/note for the agent/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'staging' }));
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
    expect(invoke).toHaveBeenCalledWith('approvals:respond', expect.objectContaining({
      decision: { optionId: 'answer', answers: { environment: 'staging' }, note: undefined }
    }));
  });

  it('renders the persisted answer and its details, not a stale local selection or every option', () => {
    const { rerender } = render(<ApprovalCard item={item(question)} sessionId="s1" />);
    fireEvent.click(screen.getByRole('button', { name: 'staging' }));
    fireEvent.change(screen.getByRole('textbox', { name: contextLabel }), { target: { value: 'Unsaved draft' } });
    rerender(<ApprovalCard item={item(question, { optionId: 'answer', answers: { environment: 'production' }, note: 'Saved release context' })} sessionId="s1" />);
    expect(screen.getByText('production')).toBeTruthy();
    expect(screen.getByText('Ship directly to all customers.')).toBeTruthy();
    expect(screen.getByText('Additional context')).toBeTruthy();
    expect(screen.getByText('Saved release context')).toBeTruthy();
    expect(screen.queryByText('staging')).toBeNull();
    expect(screen.queryByText('Unsaved draft')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('renders persisted typed answers and their context on answered cards', () => {
    render(<ApprovalCard item={item(question, { optionId: 'answer', answers: { environment: 'preview' }, note: 'Preview only; do not deploy publicly.' })} sessionId="s1" />);
    expect(screen.getByText('Answer').className).toContain('badge-green');
    expect(screen.getByText('preview')).toBeTruthy();
    expect(screen.getByText('Preview only; do not deploy publicly.')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('requires a nonblank answer or context before answering a structured question', () => {
    render(<ApprovalCard item={item(question)} sessionId="s1" />);
    const answer = screen.getByRole('button', { name: 'Answer' }) as HTMLButtonElement;
    expect(answer.disabled).toBe(true);
    fireEvent.change(screen.getByRole('textbox', { name: 'Type an answer' }), { target: { value: '   ' } });
    fireEvent.change(screen.getByRole('textbox', { name: contextLabel }), { target: { value: '   ' } });
    expect(answer.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'staging' }));
    expect(answer.disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'staging' }));
    expect(answer.disabled).toBe(true);
    fireEvent.change(screen.getByRole('textbox', { name: contextLabel }), { target: { value: 'I need advice before choosing.' } });
    expect(answer.disabled).toBe(false);
    expect((screen.getByRole('button', { name: 'Skip' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('validates the combined encoded response before submitting and retains a draft that is too long', async () => {
    render(<ApprovalCard item={item({ ...question, maxQuestionResponseLength: 100 })} sessionId="s1" />);
    fireEvent.click(screen.getByRole('button', { name: 'staging' }));
    const context = screen.getByRole('textbox', { name: contextLabel }) as HTMLTextAreaElement;
    fireEvent.change(context, { target: { value: '"'.repeat(60) } });
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
    expect(invoke).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('100-character response limit');
    expect(context.value).toBe('"'.repeat(60));
    expect(context.disabled).toBe(false);
    fireEvent.change(context, { target: { value: 'After review.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    expect(invoke).toHaveBeenCalledWith('approvals:respond', expect.objectContaining({ decision: expect.objectContaining({ answers: { environment: 'staging' }, note: 'After review.' }) }));
  });

  it('never reveals a persisted secret answer or its matching option details', () => {
    const secret = { ...question, questions: [{ ...question.questions![0]!, secret: true }] };
    const { container } = render(<ApprovalCard item={item(secret, { optionId: 'answer', answers: { environment: 'staging' } })} sessionId="s1" />);
    expect(screen.getByText('Answer hidden')).toBeTruthy();
    expect(container.innerHTML).not.toContain('staging');
    expect(container.innerHTML).not.toContain('Test safely');
  });

  it('masks a typed secret while editing', () => {
    render(<ApprovalCard item={item({ ...question, questions: [{ id: 'token', question: 'Access token?', secret: true }] })} sessionId="s1" />);
    expect(screen.getByLabelText(/Type an answer/).getAttribute('type')).toBe('password');
  });

  it('disables all editable fields for a client without response capability', () => {
    can.mockImplementation((channel: string) => channel !== 'approvals:respond');
    render(<ApprovalCard item={item({ ...question, command: 'deploy staging', input: { command: 'deploy staging' } })} sessionId="s1" />);
    expect((screen.getByRole('button', { name: 'staging' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('textbox', { name: /Type an answer/ }) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('textbox', { name: contextLabel }) as HTMLTextAreaElement).disabled).toBe(true);
    expect((screen.getByRole('textbox', { name: 'Command' }) as HTMLTextAreaElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Answer' })).toBeNull();
    expect(screen.getByText('Decide on your computer')).toBeTruthy();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('locks all editing and prevents duplicate submissions until the saved decision arrives', async () => {
    let resolve!: () => void;
    invoke.mockImplementationOnce(() => new Promise<void>((done) => { resolve = done; }));
    render(<ApprovalCard item={item({ ...question, command: 'deploy staging' })} sessionId="s1" />);
    fireEvent.click(screen.getByRole('button', { name: 'staging' }));
    fireEvent.change(screen.getByRole('textbox', { name: contextLabel }), { target: { value: 'Ship carefully.' } });
    const answer = screen.getByRole('button', { name: 'Answer' }) as HTMLButtonElement;
    fireEvent.click(answer);
    fireEvent.click(answer);
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    for (const control of [...screen.getAllByRole('button'), ...screen.getAllByRole('textbox')]) {
      expect((control as HTMLButtonElement | HTMLInputElement).disabled).toBe(true);
    }
    expect(screen.getByRole('status').textContent).toContain('Sending');
    expectQuestionDecision('answer', { environment: 'staging' }, 'Ship carefully.');
    await act(async () => resolve());
    expect(answer.disabled).toBe(true);
    fireEvent.click(answer);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it.each(['staging', 'preview'])('preserves the %s answer, context and edited command on IPC failure and allows one retry', async (value) => {
    invoke.mockRejectedValueOnce(new Error('connection lost'));
    render(<ApprovalCard item={item({ ...question, command: 'deploy staging', input: { command: 'deploy staging' } })} sessionId="s1" />);
    if (value === 'staging') fireEvent.click(screen.getByRole('button', { name: 'staging' }));
    else fireEvent.change(screen.getByRole('textbox', { name: /Type an answer/ }), { target: { value } });
    const context = screen.getByRole('textbox', { name: contextLabel }) as HTMLTextAreaElement;
    const command = screen.getByRole('textbox', { name: 'Command' }) as HTMLTextAreaElement;
    fireEvent.change(context, { target: { value: 'Keep the canary small.' } });
    fireEvent.change(command, { target: { value: 'deploy staging --canary' } });
    const answer = screen.getByRole('button', { name: 'Answer' }) as HTMLButtonElement;
    fireEvent.click(answer);
    await waitFor(() => expect(useStore.getState().toasts.some((t) => t.kind === 'error' && t.text.includes('connection lost'))).toBe(true));
    expect(answer.disabled).toBe(false);
    expect(context.value).toBe('Keep the canary small.');
    expect(command.value).toBe('deploy staging --canary');
    expect(screen.getByRole('button', { name: 'staging' }).getAttribute('aria-pressed')).toBe(value === 'staging' ? 'true' : 'false');
    expect((screen.getByRole('textbox', { name: /Type an answer/ }) as HTMLInputElement).value).toBe(value === 'preview' ? 'preview' : '');
    fireEvent.click(answer);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith('approvals:respond', {
      sessionId: 's1', requestId: 'question1', decision: {
        optionId: 'answer', answers: { environment: value }, note: 'Keep the canary small.',
        updatedInput: { command: 'deploy staging --canary' }
      }
    });
  });

  const multiQuestion: ApprovalRequest = {
    id: 'question-multi', sessionId: 's1', harness: 'antigravity', kind: 'question', title: 'Antigravity has 2 questions',
    questions: [
      {
        id: 'q1', question: 'Pick a color', allowOther: true,
        options: [{ label: 'Red' }, { label: 'Blue' }]
      },
      {
        id: 'q2', question: 'Pick fruits', allowOther: true, multiSelect: true,
        options: [
          { label: 'Apple', description: 'Crisp and sweet' },
          { label: 'Banana', description: 'Soft and rich' }
        ]
      }
    ],
    options: [{ id: 'allow', label: 'Answer', kind: 'allow' }, { id: 'deny', label: 'Skip', kind: 'deny' }],
    createdAt: 1
  };

  it('toggles multiple options independently on a multi-select question and keeps typed answers alongside them', () => {
    render(<ApprovalCard item={item(multiQuestion)} sessionId="s1" />);
    const answer = screen.getByRole('button', { name: 'Answer' }) as HTMLButtonElement;
    expect(answer.disabled).toBe(true);
    expect(screen.getByText('Select one or more')).toBeTruthy();

    const apple = screen.getByRole('button', { name: 'Apple' });
    const banana = screen.getByRole('button', { name: 'Banana' });
    fireEvent.click(apple);
    expect(answer.disabled).toBe(false);
    expect(apple.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(banana);
    expect(apple.getAttribute('aria-pressed')).toBe('true');
    expect(banana.getAttribute('aria-pressed')).toBe('true');

    // Typing a custom answer on a multi-select question keeps the chosen checkboxes selected.
    const group2 = screen.getByRole('group', { name: 'Pick fruits' });
    const otherInput = within(group2).getByRole('textbox', { name: 'Type an answer' }) as HTMLInputElement;
    fireEvent.change(otherInput, { target: { value: 'Mango' } });
    expect(apple.getAttribute('aria-pressed')).toBe('true');
    expect(banana.getAttribute('aria-pressed')).toBe('true');

    // Clicking a selected option unselects just that option without clearing the other or typed text.
    fireEvent.click(banana);
    expect(apple.getAttribute('aria-pressed')).toBe('true');
    expect(banana.getAttribute('aria-pressed')).toBe('false');
    expect(otherInput.value).toBe('Mango');

    fireEvent.click(screen.getByRole('button', { name: 'Blue' }));
    fireEvent.click(answer);
    expect(invoke).toHaveBeenCalledWith('approvals:respond', {
      sessionId: 's1',
      requestId: 'question-multi',
      decision: {
        optionId: 'allow',
        note: undefined,
        answers: { q1: 'Blue', q2: 'Mango' },
        multiAnswers: { q2: ['Apple'] }
      }
    });
  });

  it('renders all saved multi-select options and typed custom answers on a decided card, and hides stale selections on Skip', () => {
    const { rerender } = render(
      <ApprovalCard
        item={item(multiQuestion, { optionId: 'allow', answers: { q1: 'Blue', q2: 'Mango' }, multiAnswers: { q2: ['Apple', 'Banana'] } })}
        sessionId="s1"
      />
    );
    expect(screen.getByText('Blue')).toBeTruthy();
    expect(screen.getByText('Apple')).toBeTruthy();
    expect(screen.getByText('Crisp and sweet')).toBeTruthy();
    expect(screen.getByText('Banana')).toBeTruthy();
    expect(screen.getByText('Soft and rich')).toBeTruthy();
    expect(screen.getByText('Mango')).toBeTruthy();
    expect(screen.queryByText('Red')).toBeNull();

    rerender(
      <ApprovalCard
        item={item(multiQuestion, { optionId: 'deny', answers: { q1: 'Blue' }, multiAnswers: { q2: ['Apple'] } })}
        sessionId="s1"
      />
    );
    expect(screen.queryByText('Apple')).toBeNull();
    expect(screen.queryByText('Blue')).toBeNull();
    expect(screen.getAllByText('No answer provided')).toHaveLength(2);
  });
});

describe('answering with images', () => {
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const bytes = Uint8Array.from(atob(PNG), (c) => c.charCodeAt(0));
  const picture = (name = 'shot.png', type = 'image/png') => new File([bytes], name, { type });
  const sent = (name = 'shot.png') => ({ name, mimeType: 'image/png', data: PNG });
  const withImages: ApprovalRequest = { ...question, acceptsImages: true };
  const drag = (files: File[]) => ({ dataTransfer: { types: ['Files'], files, items: [], dropEffect: 'none' } });
  const answer = () => screen.getByRole('button', { name: 'Answer' }) as HTMLButtonElement;
  const thumbs = () => document.querySelectorAll('.approval-images .attachment img').length;
  const session = (extra: object = {}) => ({ id: 's1', title: 's1', cwd: '/repo', status: 'awaiting', harnessRef: {}, usage: {}, config: { harness: 'pi', projectRoot: '/repo', permissionMode: 'ask', model: { provider: 'local', model: 'm' } }, ...extra }) as unknown as SessionMeta;
  beforeEach(() => useStore.setState({ sessions: [session()], models: { s1: [{ id: 'm', provider: 'local', displayName: 'M', supportsImages: true }] } } as never));

  it.each(['Type an answer', contextLabel])('takes an image pasted into "%s" and answers with it alone', async (box) => {
    render(<ApprovalCard item={item(withImages)} sessionId="s1" />);
    expect(answer().disabled).toBe(true);
    expect(screen.getByText(/attach an image to continue/)).toBeTruthy();
    // fireEvent returns false once the paste was taken over.
    expect(fireEvent.paste(screen.getByRole('textbox', { name: box }), { clipboardData: { files: [picture()], getData: () => '' } })).toBe(false);
    await waitFor(() => expect(thumbs()).toBe(1));
    expect(answer().disabled).toBe(false);
    expect(screen.queryByText(/to continue\./)).toBeNull();
    fireEvent.click(answer());
    expect(invoke).toHaveBeenCalledWith('approvals:respond', { sessionId: 's1', requestId: 'question1', decision: { optionId: 'answer', note: undefined, answers: {}, images: [sent()] } });
  });

  it('leaves pasted text to the browser', () => {
    render(<ApprovalCard item={item(withImages)} sessionId="s1" />);
    expect(fireEvent.paste(screen.getByRole('textbox', { name: 'Type an answer' }), { clipboardData: { files: [], getData: () => 'staging' } })).toBe(true);
    expect(thumbs()).toBe(0);
    // Word and Excel put a picture of the copied text beside it.
    const office: Record<string, string> = { 'text/plain': 'staging', 'text/html': '<b>staging</b>' };
    expect(fireEvent.paste(screen.getByRole('textbox', { name: 'Type an answer' }), { clipboardData: { files: [picture()], getData: (type: string) => office[type] ?? '' } })).toBe(true);
    expect(thumbs()).toBe(0);
  });

  it('takes dropped and picked images, and removes one again', async () => {
    const { container } = render(<ApprovalCard item={item(withImages)} sessionId="s1" />);
    const card = container.querySelector('.approval')!;
    fireEvent.dragOver(card, drag([picture()]));
    expect(card.className).toContain('image-over');
    fireEvent.drop(card, drag([picture('dropped.png')]));
    expect(card.className).not.toContain('image-over');
    await waitFor(() => expect(thumbs()).toBe(1));
    fireEvent.change(screen.getByLabelText('Attach images to this answer'), { target: { files: [picture('picked.png')] } });
    await waitFor(() => expect(thumbs()).toBe(2));
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[0]!);
    fireEvent.click(answer());
    expect(invoke).toHaveBeenCalledWith('approvals:respond', expect.objectContaining({ decision: expect.objectContaining({ images: [sent('picked.png')] }) }));
  });

  it('waits for a picture that is still being read instead of answering without it', async () => {
    let finish!: () => void;
    const slow = picture();
    slow.arrayBuffer = () => new Promise((resolve) => { finish = () => resolve(bytes.buffer as ArrayBuffer); });
    render(<ApprovalCard item={item(withImages)} sessionId="s1" />);
    fireEvent.click(screen.getByRole('button', { name: 'staging' }));
    fireEvent.paste(screen.getByRole('textbox', { name: contextLabel }), { clipboardData: { files: [slow], getData: () => '' } });
    expect(answer().disabled).toBe(true);
    await act(async () => finish());
    await waitFor(() => expect(answer().disabled).toBe(false));
    expect(thumbs()).toBe(1);
  });

  it('refuses other files and an eleventh image, and says so', async () => {
    render(<ApprovalCard item={item(withImages)} sessionId="s1" />);
    const box = screen.getByRole('textbox', { name: contextLabel });
    fireEvent.paste(box, { clipboardData: { files: [picture('a.svg', 'image/svg+xml'), picture('notes.txt', 'text/plain')], getData: () => '' } });
    fireEvent.paste(box, { clipboardData: { files: Array.from({ length: 11 }, (_, i) => picture(`${i}.png`)), getData: () => '' } });
    await waitFor(() => expect(thumbs()).toBe(10));
    const said = useStore.getState().toasts.map((toast) => toast.text).join('\n');
    expect(said).toContain('a.svg was not attached');
    expect(said).toContain('notes.txt was not attached');
    expect(said).toContain('at most 10 images');
  });

  it('keeps the text and the images when sending fails, for one retry', async () => {
    render(<ApprovalCard item={item(withImages)} sessionId="s1" />);
    const box = screen.getByRole('textbox', { name: contextLabel }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'The footer is cut off.' } });
    fireEvent.paste(box, { clipboardData: { files: [picture()], getData: () => '' } });
    await waitFor(() => expect(thumbs()).toBe(1));
    invoke.mockRejectedValueOnce(new Error('disk full'));
    fireEvent.click(answer());
    expect((screen.getByRole('button', { name: 'Remove' }) as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(useStore.getState().toasts.some((toast) => toast.text.includes('disk full'))).toBe(true));
    expect(box.value).toBe('The footer is cut off.');
    expect(thumbs()).toBe(1);
    fireEvent.click(answer());
    const calls = invoke.mock.calls.filter(([channel]) => channel === 'approvals:respond');
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
  });

  it('sends no images when the question is skipped', async () => {
    render(<ApprovalCard item={item(withImages)} sessionId="s1" />);
    fireEvent.paste(screen.getByRole('textbox', { name: contextLabel }), { clipboardData: { files: [picture()], getData: () => '' } });
    await waitFor(() => expect(thumbs()).toBe(1));
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    expect(invoke).toHaveBeenCalledWith('approvals:respond', { sessionId: 's1', requestId: 'question1', decision: { optionId: 'skip', note: undefined, answers: {} } });
  });

  it.each([
    ['an adapter that cannot deliver them', question],
    ['a secret question', { ...withImages, questions: [{ id: 'token', question: 'Token?', secret: true }] }],
    ['a permission request', { ...request, acceptsImages: true }],
  ] as const)('offers no images on %s', (_name, req) => {
    render(<ApprovalCard item={item(req as ApprovalRequest)} sessionId="s1" />);
    expect(screen.queryByRole('button', { name: 'Attach image' })).toBeNull();
    fireEvent.paste(screen.getAllByRole('textbox').at(-1)!, { clipboardData: { files: [picture()], getData: () => '' } });
    expect(document.querySelector('.approval-images')).toBeNull();
  });

  it('offers no images to a client that may not answer', () => {
    can.mockImplementation((channel: string) => channel !== 'approvals:respond');
    const { container } = render(<ApprovalCard item={item(withImages)} sessionId="s1" />);
    expect(screen.queryByRole('button', { name: 'Attach image' })).toBeNull();
    // Not cancelled, so it stays with whatever is behind the card.
    expect(fireEvent.drop(container.querySelector('.approval')!, drag([picture()]))).toBe(true);
  });

  it('says when the chosen model is listed as text-only, as the composer does', async () => {
    useStore.setState({ models: { s1: [{ id: 'm', provider: 'local', displayName: 'M', supportsImages: false }] } } as never);
    render(<ApprovalCard item={item(withImages)} sessionId="s1" />);
    expect(screen.queryByText(/is listed as text-only/)).toBeNull();
    fireEvent.paste(screen.getByRole('textbox', { name: contextLabel }), { clipboardData: { files: [picture()], getData: () => '' } });
    await screen.findByText(/is listed as text-only/);
    fireEvent.click(screen.getByRole('button', { name: 'It does accept images' }));
    expect(invoke).toHaveBeenCalledWith('models:setOverride', { provider: 'local', model: 'm', supportsImages: true });
  });

  it('shows the saved images on the answered card and opens them in the viewer', async () => {
    const path = '/data/sessions/s1/attachments/7c9e6679-7425-40de-944b-e07fc1f90ae7-image.png';
    invoke.mockImplementation(async (channel: string) => channel === 'fs:readImageExternal' ? { mimeType: 'image/png', data: PNG, size: bytes.length, tooLarge: false } : undefined);
    const expand = vi.fn();
    render(<ApprovalCard item={item(withImages, { optionId: 'answer', answers: {}, images: [{ name: 'shot.png', mimeType: 'image/png', path }] })} sessionId="s1" onImageExpand={expand} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Preview shot.png' }));
    expect(invoke).toHaveBeenCalledWith('fs:readImageExternal', { path });
    expect(expand).toHaveBeenCalledWith([expect.objectContaining({ name: 'shot.png' })], 0);
    expect(screen.getByText('Attached image')).toBeTruthy();
    expect(screen.queryByText('No answer provided')).toBeNull();
  });

  it('names a saved image that is gone, and one this client may not read', async () => {
    const saved = item(withImages, { optionId: 'answer', answers: {}, images: [{ name: 'shot.png', mimeType: 'image/png', path: '/data/x-image.png' }] });
    invoke.mockRejectedValue(new Error('ENOENT'));
    render(<ApprovalCard item={saved} sessionId="s1" />);
    await screen.findByText(/shot\.png · no longer available/);
    cleanup();
    can.mockImplementation((channel: string) => channel !== 'fs:readImageExternal');
    render(<ApprovalCard item={saved} sessionId="s1" />);
    expect(screen.getByText('shot.png')).toBeTruthy();
  });
});

it.each(['Allow once', 'Deny'])('keeps permission notes honestly deny-only when choosing %s', (action) => {
  render(<ApprovalCard item={item(request)} sessionId="s1" />);
  expect(screen.queryByRole('textbox', { name: contextLabel })).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: 'Note for the agent (sent with Deny only)' }), { target: { value: 'Do not delete the cache.' } });
  fireEvent.click(screen.getByRole('button', { name: action }));
  expect(invoke).toHaveBeenCalledWith('approvals:respond', expect.objectContaining({
    decision: { optionId: action === 'Deny' ? 'acp-deny' : 'acp-allow-once', note: action === 'Deny' ? 'Do not delete the cache.' : undefined }
  }));
});

describe('question voice dictation', () => {
  it('dictates into Type an answer, replaces a clicked single-select option cleanly, and submits without auto-sending', async () => {
    render(<ApprovalCard item={item(question)} sessionId="s1" />);
    const staging = screen.getByRole('button', { name: 'staging' });
    fireEvent.click(staging);
    expect(staging.getAttribute('aria-pressed')).toBe('true');

    const answerMic = screen.getByTestId('question-dictation-environment') as HTMLButtonElement;
    const noteMic = screen.getByTestId('question-note-dictation') as HTMLButtonElement;
    expect(answerMic.getAttribute('data-engine')).toBe('cloud');
    expect(within(answerMic).getByTestId('dictation-mode-label').textContent).toBe('Cloud');

    fireEvent.click(answerMic);
    await waitFor(() => expect(answerMic.getAttribute('aria-pressed')).toBe('true'));
    // Only one field on the card can record at a time.
    expect(noteMic.disabled).toBe(true);

    fireEvent.click(answerMic);
    const input = screen.getByRole('textbox', { name: 'Type an answer' }) as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe('canary rollout'));
    expect(staging.getAttribute('aria-pressed')).toBe('false');
    expect(noteMic.disabled).toBe(false);
    expect(invoke).toHaveBeenCalledWith('dictation:transcribe', { audio: btoa('RIFF\x01\x02\x03') });
    expect(invoke).not.toHaveBeenCalledWith('approvals:respond', expect.anything());

    fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
    expect(invoke).toHaveBeenCalledWith('approvals:respond', {
      sessionId: 's1',
      requestId: 'question1',
      decision: { optionId: 'answer', answers: { environment: 'canary rollout' }, note: undefined }
    });
  });

  it('dictates into Additional context via Ctrl+Shift+Space and supports discarding a recording', async () => {
    useStore.setState({
      settings: {
        providers: [],
        dictation: { ...DEFAULT_DICTATION, engine: 'local' }
      } as unknown as AppSettings
    });
    render(<ApprovalCard item={item(question)} sessionId="s1" />);
    const context = screen.getByRole('textbox', { name: contextLabel }) as HTMLTextAreaElement;
    const noteMic = screen.getByTestId('question-note-dictation') as HTMLButtonElement;
    expect(noteMic.getAttribute('data-engine')).toBe('local');
    expect(within(noteMic).getByTestId('dictation-mode-label').textContent).toBe('Local');

    fireEvent.change(context, { target: { value: 'Ship with' } });
    context.setSelectionRange(9, 9);

    // Start via keyboard shortcut, then discard cleanly without transcribing.
    fireEvent.keyDown(context, { code: 'Space', key: ' ', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(noteMic.getAttribute('aria-pressed')).toBe('true'));
    fireEvent.click(screen.getByTestId('dictation-cancel'));
    expect(recording.cancel).toHaveBeenCalledTimes(1);
    expect(noteMic.getAttribute('aria-pressed')).toBe('false');
    expect(invoke).not.toHaveBeenCalledWith('dictation:transcribe', expect.anything());
    expect(context.value).toBe('Ship with');

    // Record again and complete transcription into the caret position.
    fireEvent.keyDown(context, { code: 'Space', key: ' ', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(noteMic.getAttribute('aria-pressed')).toBe('true'));
    fireEvent.keyDown(context, { code: 'Space', key: ' ', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(context.value).toBe('Ship with canary rollout'));
  });

  it('cancels an active recording when the card is submitted and hides dictation on secrets or incapable clients', async () => {
    const secretQuestion: ApprovalRequest = {
      ...question,
      questions: [{ id: 'token', question: 'Access token?', secret: true }]
    };
    render(<ApprovalCard item={item(secretQuestion)} sessionId="s1" />);
    expect(screen.queryByTestId('question-dictation-token')).toBeNull();
    expect(screen.getByTestId('question-note-dictation')).toBeTruthy();

    // Start recording in Additional context, then Skip — the open mic must cancel immediately.
    const noteMic = screen.getByTestId('question-note-dictation');
    fireEvent.click(noteMic);
    await waitFor(() => expect(noteMic.getAttribute('aria-pressed')).toBe('true'));
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    await waitFor(() => expect(recording.cancel).toHaveBeenCalledTimes(1));

    // When dictation is unavailable (e.g. remote web client), no mic pills appear.
    cleanup();
    can.mockImplementation((channel: string) => channel !== 'dictation:transcribe');
    render(<ApprovalCard item={item(question)} sessionId="s1" />);
    expect(screen.queryByTestId('question-dictation-environment')).toBeNull();
    expect(screen.queryByTestId('question-note-dictation')).toBeNull();
  });
});
