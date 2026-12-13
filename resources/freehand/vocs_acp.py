"""Add synchronous Bash authorization to FreeHand 0.1.5's asynchronous ACP server."""
import json
import os
from pathlib import Path
import queue
import subprocess
import time
import uuid

from freehand import acp, session


class VocsServer(acp.Server):
    def __init__(self, write, overrides=None):
        self.loading = False
        self.grants = {}
        self.gate = None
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
                    response.put(msg.get('jsonrpc') == '2.0' and 'error' not in msg and
                                 msg.get('result') == {'outcome': {'outcome': 'selected', 'optionId': 'allow'}})
            return
        super().receive(raw)

    def authorize(self, conv, command):
        if not conv.active or conv.cancelled or not conv.tool:
            return 'No active command'
        key = uuid.uuid4().hex
        response = self.grants[key] = queue.SimpleQueue()
        try:
            self.write({'jsonrpc': '2.0', 'id': key, 'method': 'session/request_permission', 'params': {
                'sessionId': conv.ctl.dir.name,
                'toolCall': {'toolCallId': conv.tool, 'title': 'Run Bash command?', 'kind': 'execute',
                             'rawInput': {'command': command}},
                'options': [{'optionId': 'allow', 'kind': 'allow_once', 'name': 'Allow once'},
                            {'optionId': 'deny', 'kind': 'reject_once', 'name': 'Deny'}]}})
            end = time.monotonic() + 300
            while conv.active and not conv.cancelled and time.monotonic() < end:
                try:
                    accepted = response.get(timeout=0.1)
                    return None if accepted and conv.active and not conv.cancelled else 'Command declined'
                except queue.Empty:
                    continue
            return 'Approval cancelled or timed out'
        finally:
            self.grants.pop(key, None)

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
        agent = conv.ctl.agent
        previous = agent.pre_bash_hook
        if not callable(previous):
            raise ValueError('Missing FreeHand hook')

        def gate(command):
            return self.authorize(conv, command) or previous(command) or ('Cancelled' if conv.cancelled else None)

        self.gate = agent.pre_bash_hook = gate
        return result

    def dispatch(self, method, params, rid):
        if method == 'session/prompt':
            conv = self.sessions.get(params.get('sessionId'))
            if not conv or not self.gate or conv.ctl.agent.pre_bash_hook is not self.gate:
                raise acp.RpcError(-32000, 'FreeHand approval bridge is unavailable.')
        result = super().dispatch(method, params, rid)
        if method == 'initialize':
            result['agentInfo']['name'] = 'vocs-freehand-gated-v1'
        return result


def serve(provider='', model=''):
    session.read_settings()
    overrides = {'model': model} if model else {}
    cfg = session.new_config(Path.home(), interactive=True, overrides=overrides)
    if provider and cfg['provider'] != provider:
        raise SystemExit('FreeHand provider has changed; refresh models.')
    # Keep the upstream bounded reader, cancellation handling and broker cleanup.
    acp.Server = VocsServer
    raise SystemExit(acp.run(overrides))
