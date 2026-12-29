/** @vitest-environment jsdom */
/** Pictures an agent opens or writes reach the reader without the agent having to link them. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Transcript } from '../src/renderer/src/components/Transcript';
import { toolImages } from '../src/renderer/src/components/transcript/ToolImages';
import type { ToolItem } from '../src/renderer/src/components/transcript/grouping';
import { useStore } from '../src/renderer/src/store';
import type { SessionMeta, TranscriptItem } from '../src/shared/types';
import type { WorkspaceImage } from '../src/shared/image-files';

const CWD = 'G:/Vocs Game Dev/Great Sage/.vocs-code/worktrees/title';
const WIN_CWD = CWD.replace(/\//g, '\\');
const invoke = vi.fn();
const picture = (data = 'aGVsbG8=', modifiedAt = 500): WorkspaceImage => ({ mimeType: 'image/png', data, size: 5, tooLarge: false, modifiedAt });
const session = { id: 'game', cwd: CWD, title: 'game', status: 'idle', config: { harness: 'native' }, harnessRef: {}, usage: {} } as unknown as SessionMeta;
const read = (id: string, path: string, extra: Partial<ToolItem> = {}): ToolItem => ({ id, kind: 'tool', ts: 1000, name: 'Read', hint: 'read', input: { file_path: path }, status: 'done', ...extra });
function mount(items: TranscriptItem[]) {
  useStore.setState({ sessions: [session], transcripts: { game: items }, loaded: { game: true }, searchJump: null });
  return render(<Transcript session={session} />);
}
const strip = () => screen.queryByRole('group', { name: 'Images from these steps' });

beforeEach(() => {
  invoke.mockReset().mockResolvedValue(picture());
  Object.defineProperty(window, 'harness', { configurable: true, value: { platform: 'win32', invoke, on: () => () => undefined } });
});
afterEach(() => {
  cleanup();
  useStore.setState({ sessions: [], transcripts: {}, loaded: {}, searchJump: null });
});

describe('pictures an agent opened', () => {
  it('shows a thumbnail while the steps stay collapsed', async () => {
    mount([read('r1', `${WIN_CWD}\\scratch\\shots\\compare titles.png`)]);
    expect(await screen.findByRole('button', { name: 'Preview compare titles.png' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Worked/ }).getAttribute('aria-expanded')).toBe('false');
    expect(invoke.mock.calls).toEqual([['fs:readImage', { sessionId: 'game', path: 'scratch/shots/compare titles.png' }]]);
  });

  it('opens the original files in the viewer, in strip order', async () => {
    invoke.mockImplementation(async (_channel: string, { path }: { path: string }) => picture(path === 'b.png' ? 'bmV3' : 'aGVsbG8='));
    mount([read('r1', 'a.png'), read('r2', 'b.png')]);
    const thumb = await screen.findByRole('button', { name: 'Preview b.png' });
    invoke.mockImplementation(async (_channel: string, { path }: { path: string }) => picture(path === 'b.png' ? 'ZnVsbA==' : 'aGVsbG8='));
    fireEvent.click(thumb);
    const dialog = await screen.findByRole('dialog', { name: 'Image preview' });
    await waitFor(() => expect(within(dialog).getByRole('img').getAttribute('src')).toBe('data:image/png;base64,ZnVsbA=='));
    expect(within(dialog).getByText('b.png (2/2)')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(within(dialog).getByText('a.png (1/2)')).toBeTruthy();
  });

  it('says when the file on disk is newer than the step that opened it', async () => {
    invoke.mockResolvedValue(picture('aGVsbG8=', 60_000));
    mount([read('r1', 'protos.png')]);
    expect(await screen.findByText('protos.png · newer version')).toBeTruthy();
  });

  it('reads a picture again when the agent opens it again after changing it', async () => {
    mount([read('r1', 'protos.png')]);
    await screen.findByRole('button', { name: 'Preview protos.png' });
    invoke.mockResolvedValue(picture('bmV3'));
    act(() => useStore.setState({ transcripts: { game: [read('r1', 'protos.png'), read('r2', 'protos.png', { ts: 9000 })] } }));
    await waitFor(() => expect(within(strip()!).getByRole('img').getAttribute('src')).toBe('data:image/png;base64,bmV3'));
    expect(within(strip()!).getAllByRole('button')).toHaveLength(1);
  });

  it('shows the newest six and counts the rest without reading them', async () => {
    mount(Array.from({ length: 8 }, (_, i) => read(`r${i}`, `sprite${i}.png`)));
    await waitFor(() => expect(within(strip()!).getAllByRole('button')).toHaveLength(6));
    expect(screen.getByText('+2 earlier')).toBeTruthy();
    expect(invoke.mock.calls.map(([, input]) => (input as { path: string }).path)).toEqual(['sprite2.png', 'sprite3.png', 'sprite4.png', 'sprite5.png', 'sprite6.png', 'sprite7.png']);
  });

  it('adds nothing for text files, running or failed steps, deleted pictures and unsafe paths', async () => {
    mount([
      read('r1', 'notes.md'),
      read('r2', 'pending.png', { status: 'running' }),
      read('r3', 'failed.png', { status: 'error' }),
      read('r4', '//server/share/a.png'),
      read('r5', 'https://example.com/a.png'),
      read('r6', '../escape.png'),
      { id: 'e1', kind: 'tool', ts: 1, name: 'Edit', hint: 'edit', status: 'done', changes: [{ path: 'old.svg', kind: 'delete' }] }
    ]);
    await act(async () => {});
    expect(strip()).toBeNull();
    expect(invoke.mock.calls.filter(([channel]) => String(channel).startsWith('fs:readImage'))).toEqual([]);
  });

  it('treats every spelling of one file as one picture', () => {
    const images = toolImages([read('r1', 'shots/a.png'), read('r2', `${WIN_CWD}\\Shots\\A.png`), read('r3', 'b.png')], CWD);
    expect(images.map((image) => image.target.path)).toEqual(['Shots/A.png', 'b.png']);
    expect(toolImages([read('r1', 'a.png'), read('r2', 'A.png')], '/work')).toHaveLength(2);
  });

  it('skips a missing external thumbnail on remount but retries a new tool read immediately', async () => {
    const path = 'G:/external/late.png';
    const first = read('r1', path);
    invoke.mockRejectedValueOnce(new Error('ENOENT: no such file or directory'));
    const view = mount([first]);
    await waitFor(() => expect(strip()?.querySelector('.tool-image')).toBeNull());
    view.unmount();
    mount([first]);
    await waitFor(() => expect(strip()?.querySelector('.tool-image')).toBeNull());
    expect(invoke.mock.calls).toEqual([['fs:readImageExternal', { path }]]);
    act(() => useStore.setState({ transcripts: { game: [first, read('r2', path, { ts: 9000 })] } }));
    expect(await screen.findByRole('button', { name: 'Preview late.png' })).toBeTruthy();
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('shows a picture that was missing once the agent opens it successfully', async () => {
    invoke.mockResolvedValue(null);
    mount([read('r1', 'late.png')]);
    await waitFor(() => expect(strip()?.querySelector('.tool-image')).toBeNull());
    invoke.mockResolvedValue(picture());
    act(() => useStore.setState({ transcripts: { game: [read('r1', 'late.png'), read('r2', 'late.png', { ts: 9000 })] } }));
    expect(await screen.findByRole('button', { name: 'Preview late.png' })).toBeTruthy();
  });

  it('refreshes the thumbnail when a click finds the file has changed', async () => {
    mount([read('r1', 'live.png')]);
    const thumb = await screen.findByRole('button', { name: 'Preview live.png' });
    invoke.mockResolvedValue(picture('bmV3', 60_000));
    fireEvent.click(thumb);
    await screen.findByRole('dialog', { name: 'Image preview' });
    expect(await screen.findByText('live.png · newer version')).toBeTruthy();
    expect(strip()!.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,bmV3');
  });

  it('opens at once on the small copy while the original is still being read', async () => {
    mount([read('r1', 'slow.png')]);
    const thumb = await screen.findByRole('button', { name: 'Preview slow.png' });
    let finish!: (value: WorkspaceImage) => void;
    invoke.mockImplementation(() => new Promise<WorkspaceImage>((done) => { finish = done; }));
    fireEvent.click(thumb);
    const dialog = screen.getByRole('dialog', { name: 'Image preview' });
    expect(within(dialog).getByRole('img').getAttribute('src')).toBe('data:image/png;base64,aGVsbG8=');
    await act(async () => { finish(picture('bmV3')); });
    expect(within(dialog).getByRole('img').getAttribute('src')).toBe('data:image/png;base64,bmV3');
  });

  it('stays closed when the original arrives after the reader dismissed the viewer', async () => {
    mount([read('r1', 'slow.png')]);
    const thumb = await screen.findByRole('button', { name: 'Preview slow.png' });
    let finish!: (value: WorkspaceImage) => void;
    invoke.mockImplementation(() => new Promise<WorkspaceImage>((done) => { finish = done; }));
    fireEvent.click(thumb);
    fireEvent.keyDown(window, { key: 'Escape' });
    await act(async () => { finish(picture('bmV3')); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('closes the viewer with its session, so a late original never covers the next one', async () => {
    const view = mount([read('r1', 'slow.png')]);
    const thumb = await screen.findByRole('button', { name: 'Preview slow.png' });
    let finish!: (value: WorkspaceImage) => void;
    invoke.mockImplementation(() => new Promise<WorkspaceImage>((done) => { finish = done; }));
    fireEvent.click(thumb);
    const other = { ...session, id: 'other' };
    act(() => useStore.setState({ sessions: [session, other], transcripts: { game: [read('r1', 'slow.png')], other: [] }, loaded: { game: true, other: true } }));
    view.rerender(<Transcript session={other} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => { finish(picture('bmV3')); });
    expect(screen.queryByRole('dialog')).toBeNull();
    view.rerender(<Transcript session={session} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([
    ['shows it once it is read', picture('bmV3')],
    ['says so when it turns out to be missing', null]
  ])('steps to a picture that was still loading when the viewer opened, and %s', async (_name, late) => {
    const waiting: ((value: WorkspaceImage | null) => void)[] = [];
    invoke.mockImplementation((_channel: string, { path }: { path: string }) => path === 'b.png' ? new Promise((done) => { waiting.push(done); }) : Promise.resolve(picture()));
    mount([read('r1', 'a.png'), read('r2', 'b.png')]);
    fireEvent.click(await screen.findByRole('button', { name: 'Preview a.png' }));
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    const dialog = screen.getByRole('dialog', { name: 'Image preview' });
    expect(within(dialog).getByText('b.png (2/2)')).toBeTruthy();
    await act(async () => { for (const done of waiting) done(late); });
    if (late) expect(within(dialog).getByRole('img').getAttribute('src')).toBe('data:image/png;base64,bmV3');
    else expect(within(dialog).getByRole('status').textContent).toContain('missing');
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(within(dialog).getByRole('img').getAttribute('src')).toBe('data:image/png;base64,aGVsbG8=');
  });

  it('never opens a fork\'s viewer on a copy cached from its source session', async () => {
    const steps = [read('r1', 'a.png'), read('r2', 'b.png')];
    const view = mount(steps);
    await waitFor(() => expect(strip()?.querySelectorAll('img')).toHaveLength(2));
    invoke.mockImplementation((_channel: string, { path }: { path: string }) => path === 'a.png' ? new Promise(() => undefined) : Promise.resolve(picture('bmV3')));
    const fork = { ...session, id: 'fork' };
    act(() => useStore.setState({ sessions: [fork], transcripts: { fork: steps.map((step) => ({ ...step })) }, loaded: { fork: true } }));
    view.rerender(<Transcript session={fork} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Preview b.png' }));
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    const dialog = screen.getByRole('dialog', { name: 'Image preview' });
    // Still loading, so it can be stepped to, but it shows nothing of the other session.
    expect(within(dialog).getByText('a.png (1/2)')).toBeTruthy();
    expect(within(dialog).getByRole('img').getAttribute('src')).toMatch(/^data:image\/gif/);
  });

  it('shows the other session\'s own picture when a fork reuses the same step id', async () => {
    const view = mount([read('r1', 'shot.png')]);
    await screen.findByRole('button', { name: 'Preview shot.png' });
    invoke.mockResolvedValue(picture('bmV3'));
    const fork = { ...session, id: 'fork' };
    act(() => useStore.setState({ sessions: [fork], transcripts: { fork: [read('r1', 'shot.png')] }, loaded: { fork: true } }));
    view.rerender(<Transcript session={fork} />);
    await waitFor(() => expect(strip()?.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,bmV3'));
    expect(invoke).toHaveBeenLastCalledWith('fs:readImage', { sessionId: 'fork', path: 'shot.png' });
  });

  it('drops the thumbnail of a file that can no longer be read', async () => {
    invoke.mockResolvedValue(null);
    mount([read('r1', 'gone.png')]);
    await waitFor(() => expect(strip()?.querySelector('.tool-image')).toBeNull());
  });
});

describe('which pictures a step names', () => {
  it.each<[string, Partial<ToolItem>]>([
    ['Claude', { input: { file_path: 'a.png' } }],
    ['Pi, Cursor and native', { input: { path: 'a.png' } }],
    ['a summary only', { input: undefined, summary: 'a.png' }],
    ['Codex', { input: { path: 'a.png' }, imagePaths: ['a.png'] }],
    ['a generated image', { hint: 'other', input: undefined, imagePaths: ['a.png'] }],
    ['a written SVG', { hint: 'edit', input: {}, changes: [{ path: 'a.svg', kind: 'add' }] }]
  ])('finds the picture reported by %s', (_name, extra) => {
    expect(toolImages([read('r', 'ignored', extra)], CWD).map((image) => image.target.path)).toEqual([extra.changes?.[0]?.path ?? 'a.png']);
  });
});
