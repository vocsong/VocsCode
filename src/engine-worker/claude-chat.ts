import { spawn } from 'node:child_process';
import { query, type Query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { HarnessAdapter } from '../main/harness/types';
import { allowsSubscriptionObservation } from '../main/harness/claude-subscription';
import { AsyncQueue, shortId, withTimeout } from '../main/util/async';
import type { SessionEvent } from '../shared/types';
import { probeRoutes } from './doctor';

interface ChatOptions {
  binary: string;
  profile: string;
  model: string;
  cwd: string;
  emit(event: SessionEvent): void;
}
const unavailable = () => new Error('Claude text-only subscription unavailable');

// This adapter deliberately does not inherit the desktop plugin, provider, MCP or tool defaults.
export class ClaudeChat implements HarnessAdapter {
  readonly id = 'claude';
  busy = false;
  private readonly input = new AsyncQueue<SDKUserMessage>();
  private active?: Query;
  private session?: string;
  private stopping = false;
  private env?: NodeJS.ProcessEnv;
  constructor(private readonly options: ChatOptions) {}

  private async verify(q: Query) {
    const account = await withTimeout(q.accountInfo(), 8000, 'Claude account');
    if (q !== this.active || account.apiProvider !== 'firstParty' || !account.subscriptionType?.trim() ||
        (account.apiKeySource !== undefined && account.apiKeySource !== 'none')) throw unavailable();
  }

  async start() {
    const { binary, cwd, model, profile } = this.options;
    if (this.active || !allowsSubscriptionObservation(process.env) || !/^[a-z0-9][a-z0-9.-]*$/i.test(model)) throw unavailable();
    const env: NodeJS.ProcessEnv = { CLAUDE_CONFIG_DIR: profile };
    for (const name of ['SystemRoot','WINDIR','PATH','HOME','USERPROFILE','LOCALAPPDATA','APPDATA','TEMP','TMP','TMPDIR','LANG']) {
      if (process.env[name]) env[name] = process.env[name];
    }
    this.env = env;
    await this.checkLogin();
    const q = query({prompt:this.input,options:{
      pathToClaudeCodeExecutable:binary, cwd, env, model, tools:[], settingSources:[], plugins:[],
      strictMcpConfig:true, mcpServers:{}, persistSession:false, permissionMode:'dontAsk',
      settings:{ disableAllHooks:true, disableBundledSkills:true, disableSkillShellExecution:true, fastMode:false },
      canUseTool:async () => ({behavior:'deny',message:'Text only'}),
      spawnClaudeCodeProcess: launch => {
        // Bind the checked executable and environment to the actual child. Never fall
        // back to an SDK-selected binary, an npm shell shim or inherited settings.
        const script = binary.endsWith('.js');
        const args = launch.args;
        const tools = args.indexOf('--tools');
        if ((script ? args[0] !== binary : launch.command !== binary) || tools < 0 || args[tools + 1] !== '' ||
            !args.includes('--strict-mcp-config') || !args.includes('--setting-sources=') ||
            !allowsSubscriptionObservation(launch.env)) throw unavailable();
        return spawn(script ? process.execPath : binary, args, {cwd, env, windowsHide:true, stdio:'pipe', signal:launch.signal});
      },
    }});
    this.active = q;
    try { await this.verify(q); } catch { await this.dispose(); throw unavailable(); }
    void this.consume(q);
  }

  private async checkLogin() {
    const { cwd, binary } = this.options;
    if (!this.env) throw unavailable();
    const [probe] = await probeRoutes({v:1,type:'doctor',cwd,routes:[{route:'claude-code',binary}]}, this.env);
    if (probe?.status !== 'route_verified' || probe.auth !== 'subscription') throw unavailable();
  }

  async send({text}: {text:string}) {
    const q = this.active;
    if (!q || this.busy || !text.trim() || text.trimStart().startsWith('/')) throw unavailable();
    // accountInfo is the launch snapshot, not a fresh login check after an idle period.
    if (this.session) await this.checkLogin();
    await this.verify(q);
    if (this.busy || this.stopping || q !== this.active) throw unavailable();
    this.busy = true;
    this.options.emit({type:'status',status:'running'});
    this.input.push({type:'user',session_id:this.session ?? '',parent_tool_use_id:null,
      message:{role:'user',content:[{type:'text',text}]}});
  }

  private async consume(q: Query) {
    try {
      for await (const msg of q) {
        if (this.active !== q) return;
        if (msg.type === 'system' && msg.subtype === 'init') {
          if (!msg.session_id || (this.session && msg.session_id !== this.session) || msg.tools.length ||
              msg.mcp_servers.length || msg.apiKeySource !== 'none') throw unavailable();
          this.session = msg.session_id;
        } else if (msg.type === 'result') {
          if (!this.busy || !this.session || msg.session_id !== this.session) throw unavailable();
          const ok = msg.subtype === 'success' && msg.is_error === false && typeof msg.result === 'string' && !this.stopping;
          if (ok) this.options.emit({type:'item.upsert',item:{kind:'assistant',id:shortId('assistant_'),ts:Date.now(),text:msg.result}});
          this.busy = false;
          this.options.emit({type:'item.upsert',item:{kind:'turn',id:shortId('turn_'),ts:Date.now(),status:this.stopping ? 'interrupted' : ok ? 'completed' : 'failed'}});
          this.options.emit({type:'status',status:'idle'});
        } else if (msg.type === 'assistant' && msg.message.content.some(block => block.type === 'tool_use')) {
          throw unavailable();
        }
      }
    } catch {
      // Never send provider diagnostics, settings or account data to the journal.
      if (this.active !== q) return;
    }
    if (this.active === q) {
      this.options.emit({type:'status',status:'error'});
      await this.dispose();
    }
  }
  async interrupt() { this.stopping = true; await this.active?.interrupt(); }
  async dispose() {
    const q = this.active;
    this.active = undefined;
    this.input.close();
    q?.close();
  }
  async setModel(): Promise<void> { throw unavailable(); }
  async setEffort(): Promise<void> { throw unavailable(); }
  async setPermissionMode(): Promise<void> { throw unavailable(); }
}
