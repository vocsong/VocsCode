"""Vocs Code's private FreeHand entry point. Only install may create a runtime."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import uuid

VERSION = '0.1.5'
WHEEL = ('https://files.pythonhosted.org/packages/af/ef/b74253794f3bf2f53669781fa1a58f9163f712dc0c68f12b74ae65b4e984/'
         'freehand_ai-0.1.5-py3-none-any.whl#sha256=11a1023f73d8fad74734b9d394146d7d37f535961f4dca448632d537637ca06a')
data_home = Path(os.environ.get('XDG_DATA_HOME', ''))
ROOT = (data_home if data_home.is_absolute() else Path.home() / '.local/share') / 'vocs-code/freehand' / VERSION
PYTHON = ROOT / 'current/bin/python'


def install():
    import venv
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    # Venv entry points embed absolute paths. Publish a complete install atomically;
    # never overwrite the interpreter of a session that's still running.
    dest = Path(tempfile.mkdtemp(dir=ROOT))
    link = ROOT / uuid.uuid4().hex
    try:
        venv.EnvBuilder(with_pip=True).create(dest)
        python = str(dest / 'bin/python')
        subprocess.run([python, '-I', '-m', 'pip', '--isolated', 'install', '--disable-pip-version-check',
                        '--only-binary=:all:', WHEEL], check=True, stdin=subprocess.DEVNULL)
        subprocess.run([python, '-I', '-c', 'from freehand import acp, hooks, ui, __version__; '
                        'assert __version__ == "0.1.5" and callable(acp.Server.open)'], check=True)
        link.symlink_to(dest)
        link.replace(ROOT / 'current')
    except BaseException:
        link.unlink(missing_ok=True)
        shutil.rmtree(dest, ignore_errors=True)
        raise


def login():
    from freehand import cli
    print('FreeHand: ChatGPT uses your subscription. Anthropic and OpenAI API keys are billed separately.')
    choice = input('Provider [chatgpt / anthropic / openai / other FreeHand login name]: ').strip().lower() or 'chatgpt'
    if not choice.replace('-', '').isalnum():
        raise SystemExit('Invalid provider')
    raise SystemExit(cli.main(['login'] + ([] if choice == 'chatgpt' else [choice])))


def inspect_runtime(action):
    from freehand import connections, session, ui
    session.read_settings()  # malformed settings must not silently select another provider
    cfg = session.new_config(Path.home(), interactive=True)
    credential = connections.credential(cfg)
    if action == 'probe':
        print(json.dumps({'version': VERSION, 'authenticated': credential['ready'], 'source': credential['source']}))
        return
    if not credential['ready']:
        raise SystemExit('Connect FreeHand before listing models.')
    models = ui.offered_models(cfg)
    cache = session.models_cache().get('models') or {}
    print(json.dumps([{'id': name, 'provider': cfg['provider'], 'displayName': name,
                       'supportedEfforts': session.model_efforts(cfg, name),
                       'isDefault': name == cfg.get('model'), 'contextWindow': session.context_window(name, cache=cache)}
                      for name in models if isinstance(name, str) and name]))


def main():
    os.umask(0o077)
    action = sys.argv[1]
    if action == 'install':
        install()
        return
    if action != 'managed':
        executable = str(PYTHON.parent.resolve(strict=True) / 'python')
        os.execv(executable, [executable, '-I', str(Path(__file__).resolve()), 'managed', *sys.argv[1:]])
    from freehand import __version__, acp
    if __version__ != VERSION or not callable(acp.Server.open):
        raise SystemExit('Incompatible FreeHand runtime')
    action = sys.argv[2]
    if action == 'login':
        login()
    elif action in ('probe', 'models'):
        inspect_runtime(action)
    elif action == 'acp':
        sys.dont_write_bytecode = True
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from vocs_acp import serve
        serve(*sys.argv[3:])
    else:
        raise SystemExit('Invalid FreeHand action')


if __name__ == '__main__':
    main()
