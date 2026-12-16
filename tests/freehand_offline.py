"""Run with python3 -I tests/freehand_offline.py after installing the managed runtime.
Uses an isolated FreeHand profile and a scripted loopback Responses endpoint. No provider calls.
"""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import select
import subprocess
import sys
import tempfile
import threading

BRIDGE = Path(__file__).resolve().parents[1] / 'resources/freehand/bridge.py'


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        assert self.path == '/models'
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(b'{"data":[{"id":"fixture"}]}')

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        assert body['model'] == 'fixture'
        number = len(self.server.calls)
        self.server.calls.append(body)
        command = self.server.steps.pop(0)
        if command == 'fail':
            self.send_response(500)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(b'{"error":{"message":"scripted failure"}}')
            return
        if command:
            item = dict(type='function_call', name='bash', id=f'fc_{number}', call_id=f'call_{number}',
                        arguments=json.dumps({'command': command}))
        else:
            item = dict(type='message', role='assistant', id=f'msg_{number}', status='completed',
                        content=[dict(type='output_text', text='completed', annotations=[])])
        response = dict(id=f'resp_{number}', model='fixture', status='completed', output=[],
                        usage=dict(input_tokens=100, output_tokens=10, input_tokens_details=dict(cached_tokens=40),
                                   output_tokens_details=dict(reasoning_tokens=4)))
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        events = [dict(type='response.created', response={**response, 'status': 'in_progress'}),
                  dict(type='response.output_item.added', output_index=0, item={**item, 'status': 'in_progress'})]
        if not command:
            events.append(dict(type='response.output_text.delta', output_index=0, delta='completed'))
        events.extend([dict(type='response.output_item.done', output_index=0, item=item),
                       dict(type='response.completed', response=response)])
        for event in events:
            self.wfile.write(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode())


def exchange(proc, method, params, decision=None, fails=False):
    def send(**msg):
        proc.stdin.write((json.dumps(dict(jsonrpc='2.0', **msg)) + '\n').encode())
    send(id=1, method=method, params=params)
    updates = []
    while True:
        assert select.select([proc.stdout], [], [], 15)[0], 'ACP timeout'
        line = proc.stdout.readline()
        assert line, 'Unexpected EOF'
        msg = json.loads(line)
        if msg.get('method') == 'session/request_permission':
            assert decision
            command = msg['params']['toolCall']['rawInput']['command']
            assert command == decision[0], command
            if decision[1] == 'cancel':
                send(method='session/cancel', params={'sessionId': params['sessionId']})
            send(id=msg['id'], result={'outcome': {'outcome': 'selected', 'optionId': decision[1]}})
            decision = None
        elif msg.get('method') == '_vocs/mcp':
            payload = msg['params']
            assert payload['sessionId'] == params['sessionId'] and payload['name'] == 'fixture'
            assert payload['method'] == 'call' and payload['tool'] == 'echo' and payload['arguments'] == {}
            send(id=msg['id'], result={'ok': True, 'result': {'content': [{'type': 'text', 'text': 'reply-from-host'}]}})
        elif msg.get('method') == 'session/update':
            updates.append(msg['params']['update'])
        else:
            assert msg['id'] == 1 and decision is None and ('error' if fails else 'result') in msg, msg
            return msg['error' if fails else 'result'], updates


def assert_usage(result, updates, calls, spent):
    """Each priced scripted call: 100 input (40 cached), 10 output (4 reasoning) at $0.164. spent=None: unpriced."""
    if calls is None:
        assert 'usage' not in result, result
    else:
        assert result.get('usage') == dict(inputTokens=60 * calls, cachedReadTokens=40 * calls, cachedWriteTokens=0,
                                           outputTokens=10 * calls, thoughtTokens=4 * calls, totalTokens=110 * calls), result
    meter = [u for u in updates if u['sessionUpdate'] == 'usage_update']
    assert len(meter) == 1 and meter[0]['size'] == 1000 and meter[0]['used'] > 0, meter
    if spent is None:
        assert 'cost' not in meter[0], meter
    else:
        assert meter[0]['cost']['currency'] == 'USD' and abs(meter[0]['cost']['amount'] - spent) < 1e-9, meter


def run(home, server):
    project = home / 'project with spaces'
    project.mkdir()
    config = dict(provider='openai-responses', model='fixture', api_key_env='OFFLINE_TEST_KEY',
                  api_base=f'http://127.0.0.1:{server.server_port}', session_titles='off', context_window=1000,
                  request_max_retries=0, stream_max_retries=0, retry_budget_s=0)
    (home / 'config.json').write_text(json.dumps(config))
    # What `freehand models --sync` caches; FreeHand reads it on every response to price unknown models.
    prices = home / 'models.json'
    priced = json.dumps(dict(models=dict(fixture=dict(pricing=dict(input=0.001, cached_input=0.0001, output=0.01)))))
    prices.write_text(priced)
    env = dict(HOME=os.environ['HOME'], FREEHAND_HOME=str(home), PATH='/usr/bin:/bin', OFFLINE_TEST_KEY='test')
    for root, name in [(home / 'skills', 'personal'), (project / '.agents/skills', 'untrusted')]:
        skill = root / name / 'SKILL.md'
        skill.parent.mkdir(parents=True)
        skill.write_text(f'---\nname: {name}\ndescription: fixture\n---\nprivate skill body')
    params = {'cwd': str(project), 'mcpServers': [{'name': 'fixture', 'command': '/usr/bin/false', 'args': [], 'env': []}]}
    catalog = subprocess.check_output([sys.executable, '-I', str(BRIDGE), 'models'], env=env)
    model = next(m for m in json.loads(catalog) if m['id'] == 'fixture')
    assert model.get('supportedEfforts') == ['low', 'medium', 'high', 'xhigh', 'max'], model
    print('model effort catalog: OK')
    for reload in (False, True):
        with subprocess.Popen([sys.executable, '-I', str(BRIDGE), 'acp', 'openai-responses', 'fixture'],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env, bufsize=0) as proc:
            try:
                hello, _ = exchange(proc, 'initialize', {'protocolVersion': 1})
                assert hello['agentInfo']['name'] == 'vocs-freehand-gated-v1'
                if not reload:
                    result, init = exchange(proc, 'session/new', params)
                    names = [c['name'] for u in init for c in u.get('availableCommands', [])]
                    assert 'personal' in names and 'untrusted' not in names
                    params['sessionId'] = result['sessionId']
                else:
                    before = len(server.calls)
                    result, replay = exchange(proc, 'session/load', params)
                    assert [u['sessionUpdate'] for u in replay] == ['available_commands_update'] and len(server.calls) == before
                option, = result.get('configOptions', [])
                assert option['id'] == 'reasoning_effort' and option['category'] == 'thought_level'
                assert [o['value'] for o in option['options']] == model['supportedEfforts']
                choice = 'xhigh' if reload else 'low'
                setting = dict(sessionId=params['sessionId'], configId=option['id'], value=choice)
                changed, _ = exchange(proc, 'session/set_config_option', setting)
                assert changed['configOptions'][0]['currentValue'] == choice
                assert json.loads((home / 'config.json').read_text()) == config
                prompt = {'sessionId': params['sessionId'], 'prompt': [{'type': 'text', 'text': 'test'}]}
                if reload:
                    server.steps = [None]
                    result, updates = exchange(proc, 'session/prompt', prompt)
                    assert result['stopReason'] == 'end_turn' and len(server.calls) == before + 1
                    assert sum(u['sessionUpdate'] == 'agent_message_chunk' for u in updates) == 1
                    assert server.calls[-1]['reasoning']['effort'] == choice
                    print('exact load, no replay, continue: OK')
                    # A new bridge process reports spend from its own start, never the session's history.
                    assert_usage(result, updates, 1, 0.164)
                    print('usage after load counts this process only: OK')
                    continue
                server.steps = [None]
                result, updates = exchange(proc, 'session/prompt', {**prompt, 'prompt': [
                    {'type': 'text', 'text': 'instructions'}, {'type': 'text', 'text': '/personal apple'}]})
                assert server.calls[-1]['reasoning']['effort'] == choice
                print('session-only reasoning effort: OK')
                assert_usage(result, updates, 1, 0.164)
                print('turn usage and session spend: OK')
                body = json.dumps(server.calls[-1])
                assert 'Use the `personal` skill' in body and 'apple' in body and 'private skill body' not in body
                print('skill expansion, arguments and trust: OK')
                python = Path(env['HOME']) / '.local/share/vocs-code/freehand/0.1.5/current/bin/python'
                command = f"'{python}' -m freehand mcp call fixture echo '{{}}'"
                server.steps = [command, None]
                result, updates = exchange(proc, 'session/prompt', prompt, (command, 'allow'))
                assert 'reply-from-host' in json.dumps(server.calls[-1])
                print('lazy MCP via host: OK')
                assert_usage(result, updates, 2, 3 * 0.164)
                print('multi-request turn usage and cumulative spend: OK')
                # Unpriced: tokens but no spend (unknown is not zero). FreeHand's cost_known stays False from here on.
                prices.unlink()
                server.steps = [None]
                result, updates = exchange(proc, 'session/prompt', prompt)
                assert_usage(result, updates, 1, None)
                print('unpriced turn reports tokens without spend: OK')
                # A failed turn reports its own spend and tokens; the next turn reports only its own.
                prices.write_text(priced)
                server.steps = ['printf ok', 'fail']
                error, updates = exchange(proc, 'session/prompt', prompt, ('printf ok', 'allow'), fails=True)
                assert error['code'] == -32603, error
                assert_usage(error['data'], updates, 1, 4 * 0.164)
                server.steps = [None]
                result, updates = exchange(proc, 'session/prompt', prompt)
                assert_usage(result, updates, 1, 5 * 0.164)
                print('failed turn usage, and spend after unpriced history: OK')
                for choice in ('deny', 'allow', 'cancel'):
                    command = f'printf done > {choice}'
                    server.steps = [command, None]
                    result, updates = exchange(proc, 'session/prompt', prompt, (command, choice))
                    assert result['stopReason'] == ('cancelled' if choice == 'cancel' else 'end_turn')
                    assert (project / choice).exists() == (choice == 'allow')
                    assert any(u['sessionUpdate'] == 'tool_call' for u in updates)
                    print(choice, 'OK')
            finally:
                proc.stdin.close()
                proc.wait(timeout=12)
                assert proc.returncode == 0
                assert json.loads((home / 'config.json').read_text()) == config
                print('FreeHand defaults unchanged after shutdown: OK')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as folder, ThreadingHTTPServer(('127.0.0.1', 0), Provider) as fake:
        fake.calls = []
        threading.Thread(target=fake.serve_forever, daemon=True).start()
        try:
            run(Path(folder), fake)
        finally:
            fake.shutdown()
