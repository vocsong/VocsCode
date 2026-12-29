import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { isolatedEnv } from './e2e-ui';
import { MainWindowController, type MainWindowOptions } from '../src/main/window';

vi.mock('electron', () => ({
  app: { isPackaged: false },
  nativeTheme: { shouldUseDarkColors: false },
  screen: { getAllDisplays: () => [{ bounds: { x: 0, y: 0 } }, { bounds: { x: -1920, y: 0 } }] },
  BrowserWindow: class extends EventEmitter {
    constructor(readonly options: Electron.BrowserWindowConstructorOptions) { super(); }
    webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn(), openDevTools: vi.fn() });
    loadFile = vi.fn();
    setAppDetails = vi.fn();
    getBounds = () => ({ width: 1440, height: 900 });
    setPosition = vi.fn();
    setSkipTaskbar = vi.fn();
    setIgnoreMouseEvents = vi.fn();
    isMinimized = () => false;
    show = vi.fn();
    showInactive = vi.fn();
    focus = vi.fn();
  }
}));

const platform = process.platform;
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform });
  vi.unstubAllEnvs();
});

function launch(os: NodeJS.Platform, quiet: boolean) {
  Object.defineProperty(process, 'platform', { value: os });
  const controller = new MainWindowController({
    appRoot: '.', identity: {}, settings: { get: () => ({}) }, e2eQuiet: quiet,
    log: vi.fn(), watchRenderer: vi.fn()
  } as unknown as MainWindowOptions);
  controller.open();
  const win = controller.getWindow()! as Electron.BrowserWindow & { options: Electron.BrowserWindowConstructorOptions };
  win.emit('ready-to-show');
  controller.focus(); // second-instance
  return win;
}

it('never orders a quiet Mac window onto the desktop or focuses it on a second launch', () => {
  const win = launch('darwin', true);
  expect(win.showInactive).not.toHaveBeenCalled();
  expect(win.show).not.toHaveBeenCalled();
  expect(win.focus).not.toHaveBeenCalled();
  expect(win.options).toMatchObject({ show: false, focusable: false, webPreferences: { backgroundThrottling: false } });
  expect(win.setIgnoreMouseEvents).toHaveBeenCalledWith(true);
});

it.each(['win32', 'linux'] as const)('keeps the inactive parking path on %s', (os) => {
  const win = launch(os, true);
  expect(win.setPosition).toHaveBeenCalledWith(-3460, 50);
  expect(win.setSkipTaskbar).toHaveBeenCalledWith(true);
  expect(win.showInactive).toHaveBeenCalledOnce();
  expect(win.show).not.toHaveBeenCalled();
});

it('keeps ordinary Mac launches visible and second launches focusable', () => {
  const win = launch('darwin', false);
  expect(win.show).toHaveBeenCalledOnce();
  expect(win.focus).toHaveBeenCalledOnce();
  expect(win.options.focusable).not.toBe(false);
  expect(win.setIgnoreMouseEvents).not.toHaveBeenCalled();
});

it('does not inherit a dev renderer that opens detached DevTools', () => {
  vi.stubEnv('ELECTRON_RENDERER_URL', 'http://localhost:5173');
  expect(isolatedEnv('profile').ELECTRON_RENDERER_URL).toBeUndefined();
});
