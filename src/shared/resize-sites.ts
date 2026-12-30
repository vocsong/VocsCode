/** Fixed vocabulary on both sides of IPC. No DOM labels, selector strings or callback source. */
export const resizeSites = [
  'header', 'fastMode', 'lightbox', 'modelMenu', 'sessionPanes', 'vesta', 'transcriptViewport',
  'transcriptRows', 'chart', 'botJobs', 'promptCompletion', 'memory', 'terminal', 'visualFrame', 'visualBlock'
] as const;
export type ResizeSite = typeof resizeSites[number];
