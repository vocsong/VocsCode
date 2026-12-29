/** Question tool and host RPC boundary, including absence and cancellation. */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQuestionTool, parseQuestionInput, parseQuestionPayload, QUESTION_MARKER, type QuestionPayload } from '../resources/pi/question-tool';
import { PiAdapter } from '../src/main/harness/pi';
import type { ApprovalDecision, SessionMeta } from '../src/shared/types';
import { makeTestHarnessContext } from './support/harness-context';
import { samplePng } from './support/sample-image';

const input = { question: 'Which environment?', options: [{ label: 'staging', description: 'Preview the release.' }, { label: 'production', description: 'Update the public service.' }] };
const payload: QuestionPayload = { ...input, header: 'Deployment', version: 1, nonce: 'question-runtime', toolCallId: 'tool-question' };

beforeEach(() => {
  vi.stubEnv('VOCS_CODE_PI_NONCE', 'question-runtime');
});
afterEach(() => vi.unstubAllEnvs());

function host(decision: ApprovalDecision = { optionId: 'allow', answers: { answer: 'staging' }, note: 'Wait for Friday.' }) {
  const requestApproval = vi.fn(async () => decision);
  const log = vi.fn();
  const ctx = makeTestHarnessContext({ session: () => ({ cwd: '/repo', usage: {} }) as SessionMeta, requestApproval, log, emit: vi.fn() });
  const adapter = new PiAdapter(ctx);
  const access = adapter as unknown as { handleUiRequest(request: object): Promise<void>; extensionNonce: string; write(message: object): void };
  access.extensionNonce = 'question-runtime';
  const write = vi.fn(); access.write = write;
  const ask = (data: unknown = payload) => access.handleUiRequest({ id: 'dialog1', method: 'select', title: QUESTION_MARKER + JSON.stringify(data), options: ['staging', 'production'] });
  return { ask, access, write, requestApproval, log };
}

describe('Pi structured question host bridge', () => {
  it('preserves option descriptions and returns selection plus comment without changing the selection', async () => {
    const h = host(); await h.ask();
    expect(h.requestApproval).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      kind: 'question', toolName: 'ask_user', toolItemId: 'tool-question',
      questions: [{ id: 'answer', header: 'Deployment', question: input.question, options: input.options, allowOther: true }],
    }));
    expect(h.write).toHaveBeenCalledTimes(1);
    const reply = h.write.mock.calls[0][0] as { type: string; id: string; value: string };
    expect(reply).toMatchObject({ type: 'extension_ui_response', id: 'dialog1' });
    expect(JSON.parse(reply.value)).toEqual({ cancelled: false, answer: 'staging', comment: 'Wait for Friday.' });
  });

  it('returns only cancellation and context for Skip, never stale selected answers', async () => {
    const h = host({ optionId: 'deny', answers: { answer: 'production' }, note: 'Do not deploy yet.' }); await h.ask();
    expect(JSON.parse(h.write.mock.calls[0][0].value)).toEqual({ cancelled: true, comment: 'Do not deploy yet.' });
  });

  it('offers images, and passes on only the names of the kept files', async () => {
    const file = '7c9e6679-7425-40de-944b-e07fc1f90ae7-image.png';
    const h = host({ optionId: 'allow', images: [{ name: 'my shot.png', mimeType: 'image/png', path: path.join('/data', 'attachments', file) }] }); await h.ask();
    expect(h.requestApproval).toHaveBeenCalledWith(expect.objectContaining({ acceptsImages: true }));
    expect(JSON.parse(h.write.mock.calls[0][0].value)).toEqual({ cancelled: false, images: [file] });
  });

  it.each([{ ...payload, nonce: 'old-runtime' }, { ...payload, version: 2 }, { ...payload, options: [{ label: '' }] }])('rejects invalid/stale request metadata before asking', async (bad) => {
    const h = host(); await h.ask(bad);
    expect(h.requestApproval).not.toHaveBeenCalled();
    expect(h.write).toHaveBeenCalledExactlyOnceWith({ type: 'extension_ui_response', id: 'dialog1', cancelled: true });
  });

  it('returns cancellation if the pending host approval is interrupted', async () => {
    const h = host(); h.requestApproval.mockRejectedValueOnce(new Error('Session stopped'));
    await h.ask();
    expect(h.write).toHaveBeenCalledExactlyOnceWith({ type: 'extension_ui_response', id: 'dialog1', cancelled: true });
  });

  it('keeps raw extension selects exact and does not advertise unsupported comments', async () => {
    const h = host({ optionId: 'allow', answers: { choice: 'staging' }, note: 'not part of scalar choice' });
    await h.access.handleUiRequest({ id: 'raw', method: 'select', title: 'Choose', options: ['staging'] });
    expect(h.requestApproval).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ supportsQuestionComment: false }));
    expect(h.write).toHaveBeenCalledExactlyOnceWith({ type: 'extension_ui_response', id: 'raw', value: 'staging' });
  });
});

describe('Pi question tool', () => {
  it('uses RPC-compatible UI and returns selected answer and context as separate model-facing fields', async () => {
    const select = vi.fn(async (_title: string) => JSON.stringify({ cancelled: false, answer: 'staging', comment: 'After review.' }));
    const result = await createQuestionTool().execute('tool-question', input, undefined, undefined, { hasUI: true, ui: { select } });
    expect(select).toHaveBeenCalledTimes(1);
    expect(parseQuestionPayload(select.mock.calls[0][0].slice(QUESTION_MARKER.length), 'question-runtime')).toMatchObject({ question: input.question, options: input.options });
    expect(result.details).toEqual({ question: input.question, cancelled: false, answer: 'staging', comment: 'After review.' });
    expect(JSON.parse(result.content[0].text)).toEqual(result.details);
  });

  describe('with images', () => {
    const name = '7c9e6679-7425-40de-944b-e07fc1f90ae7-image.png';
    const png = samplePng();
    let folder: string;
    beforeEach(async () => {
      folder = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-question-images-'));
      vi.stubEnv('VOCS_CODE_ATTACHMENTS_DIR', folder);
      await fs.writeFile(path.join(folder, name), png);
    });
    afterEach(() => fs.rm(folder, { recursive: true, force: true }));
    const answer = (reply: object, prepare?: Parameters<typeof createQuestionTool>[0]) =>
      createQuestionTool(prepare).execute('q', input, undefined, undefined, { hasUI: true, ui: { select: async () => JSON.stringify(reply) } });

    it('returns an image-only answer as image content, with no image data or path in the text', async () => {
      const result = await answer({ cancelled: false, images: [name] });
      expect(result.content).toEqual([{ type: 'text', text: expect.stringContaining('"attachedImages": 1') }, { type: 'image', mimeType: 'image/png', data: png.toString('base64') }]);
      expect(result.details).toEqual({ question: input.question, cancelled: false, attachedImages: 1 });
      expect(JSON.stringify(result.content[0])).not.toContain(name);
    });

    it('uses Pi’s resized copy, and the original when resizing fails', async () => {
      const resized = await answer({ cancelled: false, images: [name] }, async () => ({ data: 'c21hbGw=', mimeType: 'image/jpeg' }));
      expect(resized.content[1]).toEqual({ type: 'image', data: 'c21hbGw=', mimeType: 'image/jpeg' });
      const failed = await answer({ cancelled: false, images: [name] }, async () => { throw new Error('no worker'); });
      expect(failed.content[1]).toMatchObject({ data: png.toString('base64') });
    });

    it.each([['../secret.png'], ['/etc/hosts'], [`../attachments/${name}`], ['notes.txt'], [`${name}/../x`], [4], 'text', Array(11).fill(name)].map((images) => ({ images })))('refuses anything but the app’s own file names: $images', async ({ images }) => {
      await expect(answer({ cancelled: false, answer: 'staging', images })).rejects.toThrow(/invalid question images/);
    });

    it('keeps the answer and says so when an image cannot be read', async () => {
      const gone = name.replace('7c9e', '0000');
      const link = name.replace('7c9e', '1111');
      await fs.symlink(path.join(folder, name), path.join(folder, link)).catch(() => undefined);
      const result = await answer({ cancelled: false, answer: 'staging', images: [gone, link, name] });
      expect(result.content.filter((part) => part.type === 'image')).toHaveLength(1);
      expect(result.content[0]).toMatchObject({ text: expect.stringMatching(/"answer": "staging"[\s\S]*2 attached image\(s\) could not be read/) });
    });

    it('reads no image for a skipped question', async () => {
      const result = await answer({ cancelled: true, images: [name] });
      expect(result.content).toHaveLength(1);
      expect(result.details).toEqual({ question: input.question, cancelled: true });
    });
  });

  it('never invents an answer for a cancelled dialog', async () => {
    const result = await createQuestionTool().execute('q', input, undefined, undefined, { hasUI: true, ui: { select: async () => undefined } });
    expect(result.details).toEqual({ question: input.question, cancelled: true });
    expect(result.content[0].text).toContain('Do not infer a choice');
  });

  it('refuses to ask when UI is absent or an abort has already happened', async () => {
    const select = vi.fn(); const ctx = { hasUI: true, ui: { select } };
    await expect(createQuestionTool().execute('q', input, undefined, undefined, { hasUI: false })).rejects.toThrow(/UI is unavailable/);
    await expect(createQuestionTool().execute('q', input, AbortSignal.abort(), undefined, ctx)).rejects.toThrow(/interrupted/);
    expect(select).not.toHaveBeenCalled();
  });

  it.each(['not json', '{}', '{"cancelled":false}', '{"cancelled":false,"answer":4}'])('rejects malformed app reply %j rather than treating it as an answer', async (reply) => {
    await expect(createQuestionTool().execute('q', input, undefined, undefined, { hasUI: true, ui: { select: async () => reply } })).rejects.toThrow();
  });

  it('does not accept a custom choice when typed alternatives are disabled', async () => {
    await expect(createQuestionTool().execute('q', { ...input, allowOther: false }, undefined, undefined, { hasUI: true, ui: { select: async () => JSON.stringify({ cancelled: false, answer: 'elsewhere' }) } })).rejects.toThrow(/outside the offered options/);
  });

  it.each([{ question: '' }, { ...input, options: [{ label: 'same' }, { label: 'same' }] }, { question: 'x', allowOther: false }, { ...input, options: Array(13).fill({ label: 'a' }) }])('bounds and validates tool input %j', (bad) => {
    expect(() => parseQuestionInput(bad)).toThrow();
  });
});
