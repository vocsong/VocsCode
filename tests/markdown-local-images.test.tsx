/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { Transcript } from '../src/renderer/src/components/Transcript';
import { useStore } from '../src/renderer/src/store';
import { renderMarkdown } from '../src/renderer/src/markdown';
import { singlePaneLayout } from '../src/renderer/src/panes';
import type { SessionMeta, TranscriptItem } from '../src/shared/types';
import type { WorkspaceImage } from '../src/shared/image-files';

const invoke = vi.fn();
const image: WorkspaceImage = { mimeType: 'image/png', data: 'aGVsbG8=', size: 5, tooLarge: false };
const session = (id = 'worktree', cwd = 'G:/project/.vocs-code/worktrees/fast mode') => ({
  id, cwd, title: id, status: 'idle', config: { harness: 'native' }, harnessRef: {}, usage: {}
}) as unknown as SessionMeta;
const answer = (text: string, streaming = false): TranscriptItem => ({ id: 'answer', kind: 'assistant', phase: 'final', ts: 1, text, streaming });
function mount(text: string, scope = session(), streaming = false, strict = false) {
  useStore.setState({ sessions: [session('other', 'G:/project'), scope], transcripts: { [scope.id]: [answer(text, streaming)] }, loaded: { [scope.id]: true }, searchJump: null });
  return render(strict ? <StrictMode><Transcript session={scope} /></StrictMode> : <Transcript session={scope} />);
}
function update(text: string, scope = session(), streaming = false) {
  act(() => useStore.setState({ transcripts: { [scope.id]: [answer(text, streaming)] } }));
}
const reads = () => invoke.mock.calls.filter(([channel]) => channel === 'fs:readImage');

beforeEach(() => {
  invoke.mockReset().mockResolvedValue(image);
  Object.defineProperty(window, 'harness', { configurable: true, value: { platform: 'win32', invoke, on: () => () => undefined } });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useStore.setState({ sessions: [], transcripts: {}, loaded: {}, searchJump: null });
});

describe('assistant workspace markdown images', () => {
  it('backs off missing external previews across transcript remounts but retries after expiry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const text = '![Lost](G:/external/lost.png)';
    invoke.mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    const first = mount(text);
    await screen.findByText(/Lost \(image unavailable\)/);
    first.unmount();
    vi.advanceTimersByTime(15_000);
    mount(text);
    await screen.findByText(/Lost \(image unavailable\)/);
    expect(invoke).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(46_000);
    update(`${text}\n\nMore text`);
    await screen.findByAltText('Lost');
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('lets a new message request a restored external image immediately', async () => {
    const text = '![Restored](G:/external/restored.png)';
    invoke.mockRejectedValueOnce(new Error('ENOENT'));
    mount(text);
    await screen.findByText(/Restored \(image unavailable\)/);
    act(() => useStore.setState({ transcripts: { worktree: [{ ...answer(text), id: 'next' }] } }));
    await screen.findByAltText('Restored');
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('keeps sanitized HTML inert and ordinary markdown policy unchanged', () => {
    const md = '![New Session](tests/artifacts/fast-mode-new-session.png)';
    const html = renderMarkdown(md, { fileLinks: true });
    expect(html).toContain('data-local-image="tests/artifacts/fast-mode-new-session.png"');
    expect(html).not.toContain('<img');
    expect(html).toContain('New Session');
    expect(renderMarkdown(md)).not.toContain('data-local-image');
    expect(renderMarkdown('![remote](https://example.com/a.png)')).toContain('src="https://example.com/a.png"');
    expect(renderMarkdown('<img src="file:///private/shot.png">')).not.toContain('src=');
  });

  it.each([
    ['tests/artifacts/fast-mode-new-session.png', 'tests/artifacts/fast-mode-new-session.png', session()],
    ['<tests/artifacts/New Session.png>', 'tests/artifacts/New Session.png', session()],
    ['tests/artifacts/New%20Session.png', 'tests/artifacts/New Session.png', session()],
    ['<G:/project/.vocs-code/worktrees/fast mode/tests/artifacts/New Session.png>', 'tests/artifacts/New Session.png', session()],
    ['G:%5Cproject%5C.vocs-code%5Cworktrees%5Cfast%20mode%5Cshot.png', 'shot.png', session()],
    ['</srv/worktree/fast mode/shot.png>', 'shot.png', session('posix', '/srv/worktree/fast mode')],
    ['/tests/shot.png', 'tests/shot.png', session()]
  ])('reads %s only in its exact session workspace', async (href, path, scope) => {
    const { container } = mount(`![New Session](${href})`, scope);
    await waitFor(() => expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,aGVsbG8='));
    expect(reads()).toEqual([['fs:readImage', { sessionId: scope.id, path }]]);
    expect(container.querySelector('img')?.alt).toBe('New Session');
    expect(container.querySelector('img')?.style.maxWidth).toBe('100%');
    expect(container.querySelector('img')?.style.height).toBe('auto');
    // The parser cache contains only the inert placeholder, never session data.
    expect(renderMarkdown(`![New Session](${href})`, { fileLinks: true })).not.toContain('base64');
  });

  it('opens the clicked image in the full preview and navigates only available images in message order', async () => {
    invoke.mockResolvedValueOnce(null).mockResolvedValueOnce(image).mockResolvedValueOnce({ ...image, data: 'bmV3' });
    mount('![Missing](missing.png)\n\n![First](one.png)\n\n![Second](two.png)');
    const preview = await screen.findByRole('button', { name: 'Preview Second' });
    expect(screen.queryByRole('button', { name: 'Preview Missing' })).toBeNull();
    fireEvent.click(within(preview).getByRole('img'));
    const dialog = screen.getByRole('dialog', { name: 'Image preview' });
    expect(within(dialog).getByRole('img').getAttribute('src')).toBe('data:image/png;base64,bmV3');
    expect(within(dialog).getByText('Second (2/2)')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('img'));
    expect(screen.getByRole('dialog')).toBe(dialog);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Previous image' }));
    expect(within(dialog).getByRole('img').getAttribute('src')).toBe('data:image/png;base64,aGVsbG8=');
    expect(within(dialog).getByText('First (1/2)')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(within(dialog).getByText('Second (2/2)')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Preview First' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close image preview' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(preview);
    fireEvent.click(screen.getByRole('dialog'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(reads()).toHaveLength(3);
  });

  it.each(['{Enter}', ' '])('previews a linked image with %s without opening its enclosing link', async (key) => {
    const user = userEvent.setup();
    // The session is on screen, so activating the enclosing link would open the file drawer.
    useStore.setState({ fileReveal: null, layout: singlePaneLayout('worktree') });
    mount('<a data-file="notes.md" role="link" tabindex="0">![Linked screenshot](shot.png)</a>');
    const preview = await screen.findByRole('button', { name: 'Preview Linked screenshot' });
    preview.focus();
    await user.keyboard(key);
    expect(screen.getByRole('dialog', { name: 'Image preview' })).toBeTruthy();
    const close = screen.getByRole('button', { name: 'Close image preview' });
    expect(document.activeElement).toBe(close);
    for (const name of ['Zoom out', 'Reset zoom', 'Zoom in']) {
      await user.tab();
      expect(document.activeElement).toBe(screen.getByRole('button', { name }));
    }
    await user.tab();
    expect(document.activeElement).toBe(close);
    expect(useStore.getState().fileReveal).toBeNull();
    expect(useStore.getState().layout.filePreview).toBeUndefined();
    expect(invoke.mock.calls.every(([channel]) => channel === 'fs:readImage')).toBe(true);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(preview);
    await user.click(preview);
    expect(screen.getByRole('dialog', { name: 'Image preview' })).toBeTruthy();
    expect(useStore.getState().fileReveal).toBeNull();
    expect(useStore.getState().layout.filePreview).toBeUndefined();
    expect(reads()).toHaveLength(1);
  });

  it('previews the current streamed image after HTML replacement without rereading it', async () => {
    mount('![Old caption](shot.png)', session(), true);
    await screen.findByRole('button', { name: 'Preview Old caption' });
    update('![New caption](./shot.png)\n\nThe final answer.');
    fireEvent.click(await screen.findByRole('button', { name: 'Preview New caption' }));
    const dialog = screen.getByRole('dialog', { name: 'Image preview' });
    expect(within(dialog).getByRole('img', { name: 'New caption' }).getAttribute('src')).toBe('data:image/png;base64,aGVsbG8=');
    expect(within(dialog).queryByRole('button', { name: 'Next image' })).toBeNull();
    expect(reads()).toHaveLength(1);
  });

  it('keeps the gallery scoped to the clicked message rather than the whole transcript', async () => {
    const { container } = mount('![First message](one.png)');
    await screen.findByRole('button', { name: 'Preview First message' });
    act(() => useStore.setState((state) => ({ transcripts: { worktree: [...state.transcripts.worktree!, { ...answer('![Other message](two.png)'), id: 'other-answer' }] } })));
    await screen.findByRole('button', { name: 'Preview Other message' });
    fireEvent.click(screen.getByRole('button', { name: 'Preview First message' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('img', { name: 'First message' })).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Next image' })).toBeNull();
    expect(container.querySelectorAll('.md img')).toHaveLength(2);
    expect(reads()).toHaveLength(2);
  });

  it('restores keyboard focus to a replaced screenshot trigger when streaming continues during preview', async () => {
    const user = userEvent.setup();
    mount('![Old caption](shot.png)', session(), true);
    await user.click(await screen.findByRole('button', { name: 'Preview Old caption' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    update('![New caption](./shot.png)\n\nMore streamed text.');
    const replacement = await screen.findByRole('button', { name: 'Preview New caption' });
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(replacement);
    expect(reads()).toHaveLength(1);
  });

  it('denies non-images, traversal, URLs and custom schemes before IPC', async () => {
    const hrefs = ['notes.txt', '../secret.png', 'shots/%2e%2e/secret.png', '//server/share/a.png', 'file://server/share/a.png', 'file:////server/share/a.png', 'https://example.com/a.png', 'data:image/png;base64,aGVsbG8=', 'custom:shot.png', 'bad%ZZ.png', 'shot.png?query', 'shot%00.png'];
    const { container } = mount(hrefs.map((href, i) => `![denied ${i}](${href})`).join('\n\n'));
    await act(async () => {});
    expect(reads()).toHaveLength(0);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('denied 0');
    expect(container.textContent).toContain('unavailable');
  });

  it.each([
    // The built-in prompt teaches this form for files, so agents use it for pictures too.
    ['file:///G:/project/.vocs-code/worktrees/fast%20mode/scratch/shots/compare_titles.png', 'scratch/shots/compare_titles.png', session()],
    ['file://localhost/G:/project/.vocs-code/worktrees/fast%20mode/shot.png', 'shot.png', session()],
    ['file:///srv/worktree/fast%20mode/shot.png', 'shot.png', session('posix', '/srv/worktree/fast mode')],
    // CommonMark does not take a target with spaces, and drops the backslash in `\\.vocs-code`.
    ['G:/project/.vocs-code/worktrees/fast mode/shot one.png', 'shot one.png', session()],
    ['G:\\project\\.vocs-code\\worktrees\\fast mode\\_shots\\a.png', '_shots/a.png', session()],
    ['shots/title screen.png', 'shots/title screen.png', session()],
    ['shots/title screen (2).png', 'shots/title screen (2).png', session()],
    // An escaped underscore is still Markdown, not a folder separator.
    ['shots/a\\_b.png', 'shots/a_b.png', session()],
    ['G:/project/.vocs-code/worktrees/fast%20mode/a\\_b.png', 'a_b.png', session()],
    ['G:/project/.vocs-code/worktrees/fast%20mode/shots\\\\a\\_1.png', 'shots/a_1.png', session()],
    ['G:/project/other\\_shots\\shot.png', null, session()]
  ])('shows the picture for the link form agents write: %s', async (href, path, scope) => {
    const { container } = mount(`![Titles](${href})`, scope);
    await waitFor(() => expect(container.querySelector('img')?.alt).toBe('Titles'));
    if (path === null) expect(invoke.mock.calls).toEqual([['fs:readImageExternal', { path: href }]]);
    else expect(reads()).toEqual([['fs:readImage', { sessionId: scope.id, path }]]);
  });

  it('reads a file: picture outside the session through the external channel', async () => {
    const { container } = mount('![Outside](file:///G:/elsewhere/a.png)');
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    expect(invoke.mock.calls).toEqual([['fs:readImageExternal', { path: 'G:/elsewhere/a.png' }]]);
  });

  it('puts pictures on adjacent lines side by side with captions, and leaves separate ones alone', async () => {
    const { container } = mount('![Night](one.png)\n![Sunrise](two.png)\n\n![Alone](three.png)\n\nText with ![Inline](four.png) and ![Other](five.png)');
    await waitFor(() => expect(container.querySelectorAll('.md img')).toHaveLength(5));
    expect(container.querySelectorAll('.md-gallery')).toHaveLength(1);
    expect(container.querySelectorAll('.md-gallery img')).toHaveLength(2);
    expect([...container.querySelectorAll('.md-image-caption')].map((el) => el.textContent)).toEqual(['Night', 'Sunrise']);
    fireEvent.click(screen.getByRole('button', { name: 'Preview Sunrise' }));
    expect(within(screen.getByRole('dialog')).getByText('Sunrise (2/5)')).toBeTruthy();
  });

  it('keeps a line of prose above a grid, and leaves pictures inside a sentence alone', async () => {
    const { container } = mount('Before and after:\n![Before](one.png)\n![After](two.png)\n\nCompare ![Left](three.png) ![Right](four.png)');
    await waitFor(() => expect(container.querySelectorAll('.md img')).toHaveLength(4));
    expect(container.querySelectorAll('.md-gallery')).toHaveLength(1);
    expect(container.querySelector('.md-gallery')?.previousElementSibling?.textContent?.trim()).toBe('Before and after:');
  });

  it.each([
    [null, 'the file is missing', false],
    [{ ...image, tooLarge: true, data: '', size: 20_000_001 }, 'over 20 MB', true],
    [{ ...image, data: 'A'.repeat(5_600_000), size: 4_200_000 }, 'too large to show here', true]
  ])('says why a picture is not shown and links one that is only too large', async (response, reason, link) => {
    invoke.mockResolvedValue(response);
    const { container } = mount('![Sheet](sheet.png)');
    await waitFor(() => expect(container.textContent).toContain(reason));
    expect(container.querySelector('[data-file="sheet.png"]')?.textContent).toBe(link ? 'Open' : undefined);
  });

  it('reads a picture outside the session folder through the external channel only', async () => {
    invoke.mockImplementation(async (channel: string) => channel === 'fs:readImageExternal' ? image : null);
    const { container } = mount('![outside](G:/project/private.png)');
    await act(async () => {});
    expect(invoke.mock.calls).toEqual([['fs:readImageExternal', { path: 'G:/project/private.png' }]]);
    expect(reads()).toHaveLength(0);
    expect(container.querySelector('img')).not.toBeNull();
  });

  it.each([
    null,
    { ...image, tooLarge: true, data: '', size: 20_000_001 },
    { ...image, mimeType: 'text/html' },
    { ...image, data: 'not base64!' },
    { ...image, data: 'A'.repeat(5_600_000), size: 4_200_000 }
  ])('shows a visible unavailable fallback for missing, capped or invalid responses', async (response) => {
    invoke.mockResolvedValue(response);
    const { container } = mount('![Unavailable screenshot](shot.png)');
    await waitFor(() => expect(container.textContent).toContain('Unavailable screenshot (image unavailable)'));
    expect(reads()).toHaveLength(1);
    expect(container.querySelector('img')).toBeNull();
    update('![Unavailable screenshot](shot.png)\n\nMore text');
    await act(async () => {});
    expect(reads()).toHaveLength(1);
  });

  it('falls back visibly on a rejected read or failed image decode', async () => {
    invoke.mockRejectedValueOnce(new Error('missing'));
    const { container } = mount('![Missing](missing.png)\n\n![Invalid pixels](shot.png)');
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    fireEvent.error(container.querySelector('img')!);
    expect(container.textContent).toContain('Missing (image unavailable)');
    expect(container.textContent).toContain('Invalid pixels (image unavailable)');
    expect(container.querySelector('img')).toBeNull();
  });

  it('deduplicates pending and completed reads through streaming HTML replacements', async () => {
    let resolve!: (value: WorkspaceImage) => void;
    invoke.mockImplementation(() => new Promise<WorkspaceImage>((done) => { resolve = done; }));
    const { container } = mount('![First](shot.png)\n\n![Again](./shot.png)', session(), true);
    await waitFor(() => expect(reads()).toHaveLength(1));
    update('![Newest](shot.png)\n\nStreaming done');
    await act(async () => { resolve(image); });
    expect(container.querySelectorAll('img')).toHaveLength(1);
    expect(container.querySelector('img')?.alt).toBe('Newest');
    update('![Final](shot.png)\n\nMore');
    await waitFor(() => expect(container.querySelector('img')?.alt).toBe('Final'));
    expect(reads()).toHaveLength(1);
  });

  it('ignores late results after HTML replacement and unmount', async () => {
    let resolve!: (value: WorkspaceImage) => void;
    invoke.mockImplementation(() => new Promise<WorkspaceImage>((done) => { resolve = done; }));
    const view = mount('![Old](old.png)');
    await waitFor(() => expect(reads()).toHaveLength(1));
    const oldPlaceholder = view.container.querySelector('[data-local-image]')!;
    update('No image now');
    await act(async () => { resolve(image); });
    expect(oldPlaceholder.querySelector('img')).toBeNull();
    expect(view.container.querySelector('img')).toBeNull();
    update('![Unmount](unmount.png)');
    await waitFor(() => expect(reads()).toHaveLength(2));
    const removed = view.container.querySelector('[data-local-image]')!;
    view.unmount();
    await act(async () => { resolve(image); });
    expect(removed.querySelector('img')).toBeNull();
  });

  it('does not reuse or display images from another session with identical HTML', async () => {
    let resolveOld!: (value: WorkspaceImage) => void;
    invoke.mockImplementationOnce(() => new Promise<WorkspaceImage>((done) => { resolveOld = done; })).mockResolvedValue({ ...image, data: 'bmV3' });
    const view = mount('![Scoped](shot.png)');
    await waitFor(() => expect(reads()).toHaveLength(1));
    const next = session('next', '/work/next');
    act(() => useStore.setState({ sessions: [next], transcripts: { next: [answer('![Scoped](shot.png)')] }, loaded: { next: true } }));
    view.rerender(<Transcript session={next} />);
    await waitFor(() => expect(view.container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,bmV3'));
    await act(async () => { resolveOld(image); });
    expect(view.container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,bmV3');
    expect(reads()).toEqual([['fs:readImage', { sessionId: 'worktree', path: 'shot.png' }], ['fs:readImage', { sessionId: 'next', path: 'shot.png' }]]);
  });

  it('accepts a valid one-megabyte response without recursive base64 validation', async () => {
    const data = 'A'.repeat(1_398_100) + 'AA==';
    invoke.mockResolvedValue({ ...image, data, size: 1_048_576 });
    const { container } = mount('![Large screenshot](large.png)');
    await waitFor(() => expect(container.querySelector('img')?.getAttribute('src')?.length).toBe(data.length + 'data:image/png;base64,'.length));
    expect(reads()).toHaveLength(1);
  });

  it('bounds retained image data as well as request count', async () => {
    const data = 'A'.repeat(2_796_200) + 'AAA=';
    invoke.mockResolvedValue({ ...image, data, size: 2_097_152 });
    const { container } = mount('![First](one.png)\n\n![Second](two.png)\n\n![Third](three.png)');
    await waitFor(() => expect(reads()).toHaveLength(3));
    await act(async () => {});
    expect(container.querySelectorAll('img')).toHaveLength(2);
    expect(container.textContent).toContain('Third (image unavailable)');
    update('![Third](three.png)\n\nNew prefix');
    await act(async () => {});
    expect(reads()).toHaveLength(3);
    expect(container.querySelector('img')).toBeNull();
  });

  it('does not duplicate reads when React replays mount effects', async () => {
    const { container } = mount('![Screenshot](shot.png)', session(), false, true);
    await waitFor(() => expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,aGVsbG8='));
    expect(reads()).toHaveLength(1);
  });

  it('bounds automatic reads per message across growing streaming prefixes', async () => {
    const md = Array.from({ length: 12 }, (_, i) => `![Image ${i}](shot${i}.png)`).join('\n\n');
    const { container } = mount(md);
    await waitFor(() => expect(container.querySelectorAll('img')).toHaveLength(8));
    expect(reads()).toHaveLength(8);
    update(`${md}\n\n![More](more.png)`);
    await act(async () => {});
    expect(reads()).toHaveLength(8);
    expect(container.textContent).toContain('More (image unavailable)');
  });
});
