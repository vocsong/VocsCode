"""Add synchronous Bash authorization to FreeHand 0.1.5's asynchronous ACP server."""
import json
import os
from pathlib import Path
import queue
import subprocess
import threading
import time
import uuid

from freehand import acp, session, usercommands

# FreeHand totals these in Agent.meta from each provider response but its ACP server never sends them.
COUNTERS = ('input_tokens', 'cached_tokens', 'cache_write_tokens', 'output_tokens', 'reasoning_tokens', 'cost_usd')


def counters(conv):
    meta = conv.ctl.agent.meta
    return {k: meta.get(k) or 0 for k in COUNTERS}


class HostSlot:
    """Keep FreeHand's session socket and lease, but route tools over the private ACP pipe."""
    def __init__(self, server, conv, name):
        self.server, self.conv, self.name = server, conv, name
        self.active = False
        self.lock = threading.Lock()

    def stop(self):
        self.active = False

    def request(self, msg, allowed):
        if not self.lock.acquire(blocking=False):
            raise ValueError('Server busy')
        try:
            self.active = True
            tool_id = self.conv.tool
            def current():
                return self.active and allowed() and self.conv.active and not self.conv.cancelled and tool_id and self.conv.tool == tool_id
            params = {k: msg[k] for k in ('method', 'tool', 'arguments') if k in msg}
            params.update(name=self.name, toolCallId=tool_id, sessionId=self.conv.ctl.dir.name)
            result = self.server.request('_vocs/mcp', params, current, min(120, float(msg.get('timeout', 120))))
            if not isinstance(result, dict) or result.get('ok') is not True:
                raise ValueError('Host request refused')
            return result['result']
        finally:
            self.stop()
            self.lock.release()


class VocsServer(acp.Server):
    def __init__(self, write, overrides=None):
        self.loading = False
        self.grants = {}
        self.gate = None
        self.turn = None      # (request id, conversation) of the running prompt
        self.reported = None  # Agent.meta counters already reported to Vocs
        self.spent = 0.0      # this process's spend; Vocs declares a new epoch for every bridge it starts
        super().__init__(lambda msg: None if self.loading and msg.get('method') == 'session/update' else write(msg), overrides)

    def receive(self, raw):
        # FreeHand's server otherwise only accepts client requests, not responses.
        try:
            msg = json.loads(raw)
        except (ValueError, UnicodeError):
            return super().receive(raw)
        if isinstance(msg, dict) and 'method' not in msg:
            key = msg.get('id')
            if isinstance(key, str):
                response = self.grants.pop(key, None)
                if response is not None:
                    response.put(msg.get('result') if msg.get('jsonrpc') == '2.0' and 'error' not in msg else None)
            return
        super().receive(raw)

    def request(self, method, params, current, timeout):
        if not current():
            return None
        key = uuid.uuid4().hex
        response = self.grants[key] = queue.SimpleQueue()
        try:
            self.write({'jsonrpc': '2.0', 'id': key, 'method': method, 'params': params})
            end = time.monotonic() + timeout
            while current() and time.monotonic() < end:
                try:
                    result = response.get(timeout=0.1)
                    return result if current() and time.monotonic() < end else None
                except queue.Empty:
                    continue
        finally:
            self.grants.pop(key, None)

    def authorize(self, conv, command):
        params = {'sessionId': conv.ctl.dir.name,
                  'toolCall': {'toolCallId': conv.tool, 'title': 'Run Bash command?', 'kind': 'execute',
                               'rawInput': {'command': command}},
                  'options': [{'optionId': 'allow', 'kind': 'allow_once', 'name': 'Allow once'},
                              {'optionId': 'deny', 'kind': 'reject_once', 'name': 'Deny'}]}
        reply = self.request('session/request_permission', params, lambda: conv.active and not conv.cancelled and conv.tool, 300)
        if reply != {'outcome': {'outcome': 'selected', 'optionId': 'allow'}}:
            return 'Command declined or cancelled'

    def open(self, params, *, load):
        if self.sessions:
            raise ValueError('Only one session per bridge')
        cwd = params['cwd']
        if not cwd.startswith('/'):
            cwd = subprocess.check_output(['/usr/bin/wslpath', '-u', cwd], text=True).rstrip('\n')
        if not Path(cwd).is_absolute():
            raise ValueError('Expected absolute directory')
        os.chdir(cwd)
        # Vocs already holds the transcript. FreeHand replays it synchronously during load.
        self.loading = load
        try:
            result = super().open({**params, 'cwd': cwd}, load=load)
        finally:
            self.loading = False
        conv = self.sessions[params['sessionId'] if load else result['sessionId']]
        # Loading restored the session's lifetime counters; Vocs already holds those.
        self.reported = counters(conv)
        agent = conv.ctl.agent
        previous = agent.pre_bash_hook
        if not callable(previous):
            raise ValueError('Missing FreeHand hook')

        def gate(command):
            return self.authorize(conv, command) or previous(command) or ('Cancelled' if conv.cancelled else None)

        self.gate = agent.pre_bash_hook = gate
        for name in conv.broker.slots:
            conv.broker.slots[name] = HostSlot(self, conv, name)
        self.project = bool(agent.cfg.get('project_instructions')) and session.trust(Path(cwd)) is True
        commands = usercommands.available(Path(cwd), project=self.project)
        conv.update(sessionUpdate='available_commands_update', availableCommands=[
            {'name': c['name'], 'description': c['description'], 'input': {'hint': 'arguments'}} for c in commands])
        self.efforts = session.model_efforts(agent.cfg)
        self.effort = agent.cfg.get('reasoning_effort')
        result['configOptions'] = self.config_options()
        return result

    def config_options(self):
        if not self.efforts:
            return []
        return [dict(id='reasoning_effort', name='Reasoning effort', category='thought_level', type='select',
                     currentValue=self.effort, options=[dict(value=v, name=v) for v in self.efforts])]

    def dispatch(self, method, params, rid):
        if method == 'session/set_config_option':
            if (acp.string(params, 'sessionId') not in self.sessions or params.get('configId') != 'reasoning_effort'
                    or params.get('value') not in self.efforts):
                raise acp.RpcError(-32602, 'Invalid FreeHand session or effort.')
            self.effort = params['value']
            return {'configOptions': self.config_options()}
        if method == 'session/prompt':
            conv = self.sessions.get(params.get('sessionId'))
            if not conv or not self.gate or conv.ctl.agent.pre_bash_hook is not self.gate:
                raise acp.RpcError(-32000, 'FreeHand approval bridge is unavailable.')
            # Vocs persists and restores this choice. Controller.configure would also
            # change the user's FreeHand defaults. Never change an in-flight turn.
            if self.efforts and not conv.active:
                conv.ctl.agent.cfg['reasoning_effort'] = self.effort
            blocks = [b for b in params['prompt'] if b.get('type') == 'text']
            if blocks and blocks[-1]['text'].startswith('/'):
                cwd = conv.ctl.cwd
                trusted = self.project and session.trust(cwd) is True
                text = blocks[-1]['text']
                blocks[-1]['text'] = usercommands.expand(cwd, text, project=trusted) or text
            if not conv.active:
                # Set before dispatching: a fast turn can finish before dispatch returns.
                self.turn = (rid, conv)
        result = super().dispatch(method, params, rid)
        if method == 'initialize':
            result['agentInfo']['name'] = 'vocs-freehand-gated-v1'
        return result

    def finish(self, rid, reply):
        turn = self.turn
        if turn is not None and turn[0] == rid:
            self.turn = None
            reply = self.account(turn[1], reply)
        super().finish(rid, reply)

    def account(self, conv, reply):
        """Send the context and spend meter, then the turn's tokens on its response (as ACP Usage)."""
        after, agent = counters(conv), conv.ctl.agent
        d = {k: max(after[k] - self.reported[k], 0) for k in COUNTERS}
        if not any(d.values()):
            return reply
        meter = dict(sessionUpdate='usage_update', used=agent.meta.get('last_context_tokens') or 0,
                     size=agent.cfg.get('context_window') or 0)
        # Only a priced response adds to cost_usd. FreeHand's cost_known flag stays False for good after
        # one unpriced response, so judge this turn by its own spend. Unknown spend is omitted, not zero.
        if d['cost_usd'] > 0:
            self.spent = round(self.spent + d['cost_usd'], 6)
            meter['cost'] = dict(amount=self.spent, currency='USD')
        conv.update(**meter)
        self.reported = after
        # FreeHand counts cache reads and writes inside input_tokens; Vocs wants them apart.
        cached, written, out = d['cached_tokens'], d['cache_write_tokens'], d['output_tokens']
        fresh = max(d['input_tokens'] - cached - written, 0)
        usage = dict(inputTokens=fresh, cachedReadTokens=cached, cachedWriteTokens=written, outputTokens=out,
                     thoughtTokens=d['reasoning_tokens'], totalTokens=fresh + cached + written + out)
        if 'result' in reply:
            return {**reply, 'result': {**reply['result'], 'usage': usage}}
        # A failed turn spent tokens too. ACP errors have no usage field, so they go in the error's data.
        data = reply['error'].get('data')
        return {**reply, 'error': {**reply['error'], 'data': {**(data if isinstance(data, dict) else {}), 'usage': usage}}}


def serve(provider='', model=''):
    session.read_settings()
    overrides = {'model': model} if model else {}
    cfg = session.new_config(Path.home(), interactive=True, overrides=overrides)
    if provider and cfg['provider'] != provider:
        raise SystemExit('FreeHand provider has changed; refresh models.')
    # Keep the upstream bounded reader, cancellation handling and broker cleanup.
    acp.Server = VocsServer
    raise SystemExit(acp.run(overrides))
