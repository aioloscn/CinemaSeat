const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cinemaDesktop', Object.freeze({
  isElectron: true,
  platform: process.platform,
  isSmokeTest: process.argv.includes('--cinema-smoke-test'),
  isPersistenceTest: process.argv.includes('--cinema-persistence-test'),
  getBilibiliLoginStatus: () => ipcRenderer.invoke('cinema-bilibili:login-status'),
  openBilibiliLogin: () => ipcRenderer.invoke('cinema-bilibili:open-login'),
  setBilibiliQuality: (qn) => ipcRenderer.invoke('cinema-bilibili:set-quality', Number(qn)),
  loadPlaybackState: () => ipcRenderer.invoke('cinema-playback:load'),
  savePlaybackState: (state) => ipcRenderer.send('cinema-playback:save', state),
  flushPlaybackState: (state) => ipcRenderer.send('cinema-playback:flush', state),
  signalVideoReady: () => ipcRenderer.send('cinema:video-ready'),
  signalNativeScreenLighting: () => ipcRenderer.send('cinema:screen-light-native'),
  requestScreenLightingFallback: () => ipcRenderer.send('cinema:screen-light-fallback'),
  publishSnapshot: (snapshot) => ipcRenderer.send('cinema:snapshot-publish', snapshot),
  getSnapshotStatus: () => ipcRenderer.invoke('cinema:snapshot-status'),
  syncAudience: () => ipcRenderer.invoke('cinema:audience-sync'),
  getLearningStatus: () => ipcRenderer.invoke('cinema:learning-status'),
  submitLearningAudio: (payload) => ipcRenderer.send('cinema:learning-audio', payload),
  resetLearningAudio: (payload) => ipcRenderer.send('cinema:learning-reset', payload),
  onAudienceEvent: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('cinema:audience-event', handler);
    return () => ipcRenderer.removeListener('cinema:audience-event', handler);
  },
  onScreenLightFrame: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('cinema:screen-light', handler);
    return () => ipcRenderer.removeListener('cinema:screen-light', handler);
  },
  onPlayerKey: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, key) => callback(String(key || ''));
    ipcRenderer.on('cinema:player-key', handler);
    return () => ipcRenderer.removeListener('cinema:player-key', handler);
  },
  onLearningStatus: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('cinema:learning-status', handler);
    return () => ipcRenderer.removeListener('cinema:learning-status', handler);
  },
  onLearningCue: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('cinema:learning-cue', handler);
    return () => ipcRenderer.removeListener('cinema:learning-cue', handler);
  },
  onBilibiliInvalidVideo: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('cinema:bilibili-invalid-video', handler);
    return () => ipcRenderer.removeListener('cinema:bilibili-invalid-video', handler);
  },
  onToggleCurtain: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = () => callback();
    ipcRenderer.on('cinema:toggle-curtain', handler);
    return () => ipcRenderer.removeListener('cinema:toggle-curtain', handler);
  },
  onVideosConfigChanged: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('cinema:videos-config-changed', handler);
    return () => ipcRenderer.removeListener('cinema:videos-config-changed', handler);
  },
}));
