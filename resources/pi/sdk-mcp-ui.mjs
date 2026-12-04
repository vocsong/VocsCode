const STANDALONE = 'Open interactive Pi from your selected Pi SDK installation. Use the same Pi profile and session working directory, and load any extensions that register the server.';
const SIGN_IN = `${STANDALONE} Run \`/mcp login <server>\` there, then \`/mcp reconnect <server>\` here.`;
const DETAILS = `${STANDALONE} Run \`/mcp\` there for details. After fixing the issue, run \`/mcp reconnect <server>\` here.`;
const CONNECTING = 'MCP servers are still connecting; their tools become available once connected.';

function withMcpContext(ctx, action) {
  // Keep Pi's lazy/stale-context checks intact rather than eagerly copying getters.
  return Object.create(ctx, { ui: { get() {
    const ui = ctx.ui;
    const cancelText = async () => { ui.notify(SIGN_IN, 'info'); };
    return {
      select: (...args) => ui.select(...args),
      input: cancelText,
      editor: cancelText,
      notify(message, kind = 'info') {
        // Never interpolate upstream diagnostics, even on informational status paths.
        const problem = kind === 'warning' || kind === 'error';
        const status = action === '' ? `MCP status details are not shown here. ${DETAILS}`
          : problem ? `${action === undefined ? 'MCP servers need attention.' : 'MCP command needs attention.'} ${DETAILS}`
          : action === 'logout' ? `MCP sign-out request finished. ${DETAILS}`
          : action === 'reconnect' ? `MCP reconnect request finished. ${DETAILS}`
          : message === CONNECTING ? CONNECTING : `MCP status changed. ${DETAILS}`;
        ui.notify(status, kind);
      },
    };
  } } });
}

// Scope this to the pinned native factory. Other extensions share the RPC UI, but
// not these callbacks; their questions, approvals and control frames stay untouched.
export function withSdkMcpUi(factory) {
  return (pi) => factory(Object.create(pi, {
    on: { value: (event, handler) => pi.on(event, (payload, ctx) => handler(payload, withMcpContext(ctx))) },
    registerCommand: { value: (name, command) => pi.registerCommand(name, {
      ...command,
      handler(args, ctx) {
        const [action = ''] = args.trim().split(/\s+/);
        // Don't start embedded sign-in (including its browser fallback). Pi owns
        // callback entry and credential storage in its standalone CLI.
        if (name === 'mcp' && action === 'login') {
          ctx.ui.notify(SIGN_IN, 'info');
          return;
        }
        return command.handler(args, withMcpContext(ctx, action));
      },
    }) },
  }));
}
