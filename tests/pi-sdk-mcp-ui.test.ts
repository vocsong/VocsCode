import { expect, test, vi } from 'vitest';
import { withSdkMcpUi } from '../resources/pi/sdk-mcp-ui.mjs';

function fixture() {
  const ctx = { ui: { input: vi.fn(), editor: vi.fn(), notify: vi.fn(), select: vi.fn() } };
  type Context = typeof ctx;
  const on = vi.fn<(event: string, callback: (event: object, context: Context) => unknown) => void>();
  const registerCommand = vi.fn<(name: string, command: { handler: (args: string, context: Context) => unknown }) => void>();
  return { ctx, on, registerCommand, api: { on, registerCommand } };
}

test('cancels native MCP text input before asking the host', async () => {
  const { ctx, on, api } = fixture();
  withSdkMcpUi((pi: typeof api) => pi.on('session_start', async (_event, { ui }) => [
    await ui.input('Enter a value'), await ui.editor('Edit a value'),
  ]))(api);
  expect(await on.mock.calls[0]?.[1]({}, ctx)).toEqual([undefined, undefined]);
  expect(ctx.ui.input).not.toHaveBeenCalled();
  expect(ctx.ui.editor).not.toHaveBeenCalled();
  expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining('`/mcp login <server>`'), 'info');
});

test('routes native MCP sign-in to standalone Pi without invoking the embedded handler', async () => {
  const { ctx, registerCommand, api } = fixture();
  const handler = vi.fn();
  withSdkMcpUi((pi: typeof api) => pi.registerCommand('mcp', { handler }))(api);
  await registerCommand.mock.calls[0]?.[1].handler(' login   example ', ctx);
  expect(handler).not.toHaveBeenCalled();
  expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining('`/mcp login <server>`'), 'info');
});

test('replaces native MCP diagnostics before they reach the shared host UI', async () => {
  const { ctx, on, registerCommand, api } = fixture();
  const factory = (pi: typeof api) => {
    pi.on('session_start', async (_event, context) => {
      await Promise.resolve();
      context.ui.notify('Example connection diagnostic', 'warning');
    });
    pi.registerCommand('mcp', { handler: (args, { ui }) => {
      ui.notify('Example command diagnostic', args ? 'error' : 'info');
      if (args) return ui.select('MCP server', ['example']);
    } });
  };
  withSdkMcpUi(factory)(api);
  await on.mock.calls[0]?.[1]({}, ctx);
  await registerCommand.mock.calls[0]?.[1].handler('', ctx);
  await registerCommand.mock.calls[0]?.[1].handler('reconnect example', ctx);
  const details = 'Open interactive Pi from your selected Pi SDK installation. Use the same Pi profile and session working directory, and load any extensions that register the server. Run `/mcp` there for details. After fixing the issue, run `/mcp reconnect <server>` here.';
  expect(ctx.ui.notify.mock.calls).toEqual([
    [`MCP servers need attention. ${details}`, 'warning'],
    [`MCP status details are not shown here. ${details}`, 'info'],
    [`MCP command needs attention. ${details}`, 'error'],
  ]);
  expect(ctx.ui.select).toHaveBeenCalledWith('MCP server', ['example']);
  // Wrapping the native callbacks does not change the shared UI for other extensions.
  ctx.ui.notify('ordinary extension notice', 'info');
  expect(ctx.ui.notify).toHaveBeenLastCalledWith('ordinary extension notice', 'info');
});
