/** @vitest-environment jsdom */
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolCard } from '../src/renderer/src/components/transcript/ToolCards';
import type { TranscriptItem } from '../src/shared/types';

type ToolItem = Extract<TranscriptItem, { kind: 'tool' }>;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as unknown as { harness?: unknown }).harness;
});

describe('ToolCard lazy blob hydration', () => {
  it('hydrates externalized tool output on expand and copies the full blob', async () => {
    const user = userEvent.setup();
    const hash = 'a'.repeat(64);
    const fullOutput = 'FULL_OUTPUT_BEGIN\nmiddle payload\nFULL_OUTPUT_END';
    const invokeMock = vi.fn(async (channel: string, req: unknown) => {
      if (channel === 'sessions:readToolOutputBlob') {
        expect(req).toEqual({ sessionId: 'sess_1', hash });
        return { content: fullOutput, bytes: Buffer.byteLength(fullOutput, 'utf8') };
      }
      throw new Error(`Unexpected IPC channel: ${channel}`);
    });
    (window as unknown as { harness: unknown }).harness = {
      invoke: invokeMock,
      on: () => () => undefined,
      platform: 'win32'
    };
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    });

    const item: ToolItem = {
      id: 'tool_1',
      kind: 'tool',
      ts: 1_700_000_000_000,
      name: 'Bash',
      hint: 'execute',
      summary: 'npm test',
      status: 'done',
      output: 'TRUNCATED_PREVIEW',
      outputBlob: { hash, bytes: 320 * 1024, previewBytes: 17 }
    };

    render(<ToolCard item={item} sessionId="sess_1" />);
    // Collapsed by default: no blob IPC call until expanded.
    expect(invokeMock).not.toHaveBeenCalled();

    // Expanding lazily loads the full blob over IPC.
    await user.click(screen.getByRole('button'));
    await waitFor(() => {
      expect(screen.getByText(/FULL_OUTPUT_BEGIN/)).toBeTruthy();
      expect(screen.getByText(/FULL_OUTPUT_END/)).toBeTruthy();
    });
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('tool-blob-bar').textContent).toContain('Full output loaded');

    // Copy full output copies the hydrated full output.
    await user.click(screen.getByRole('button', { name: 'Copy full output' }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(fullOutput);
    });
  });
});
