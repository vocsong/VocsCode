/** Renderer entry point: mounts the React tree. */
import React from 'react';
import { createRoot } from 'react-dom/client';
// Base stylesheet first so @layer ordering precedes every component-local feature sheet.
import './styles.css';
import { App } from './App';
import { ErrorBoundary } from './ErrorBoundary';
import { startDiagnostics } from './diag';
import { on } from './api';
import { playNotificationSound } from './notification-sounds';
import { installThemeStyles } from './theme';
import { connectBots } from './store/bots';
import { connectRoutines } from './store/routines';
// The minimalist Zen interface, keyed on <html data-ui> in @layer modes.
import './ui-zen.css';

// Before the first render, so a non-default theme never paints with the fallback palette.
installThemeStyles();
// Records renderer stalls in the main log, so a window that stops taking input says why.
startDiagnostics();
// One live desktop listener per window, independent of React mounts and transcript loads.
on('push:notificationSound', (sound) => { void playNotificationSound(sound); });
if (window.routines) {
  const disconnect = connectRoutines(window.routines);
  import.meta.hot?.dispose(disconnect);
}

const disconnectBots = connectBots();
import.meta.hot?.dispose(disconnectBots);

createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
