'use strict';

const { BrowserWindow, desktopCapturer, dialog, screen } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const MAX_FRAME = 1024 * 1024;
const KEYS = new Set(['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Delete', 'Home', 'End', 'PageUp', 'PageDown']);

function mapPoint(display, x, y, dipToScreenPoint = point => point) {
  if (!display || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) return undefined;
  const bounds = display.bounds;
  return dipToScreenPoint({ x: Math.round(bounds.x + x * Math.max(0, bounds.width - 1)), y: Math.round(bounds.y + y * Math.max(0, bounds.height - 1)) });
}

function validateInput(event, display, convert) {
  if (!event || typeof event !== 'object') return undefined;
  if (['move', 'down', 'up'].includes(event.type)) {
    const point = mapPoint(display, event.x, event.y, convert);
    if (!point) return undefined;
    if (event.type !== 'move' && ![1, 2, 3].includes(event.button)) return undefined;
    return { type: event.type, ...point, ...(event.type === 'move' ? {} : { button: event.button }) };
  }
  if (event.type === 'scroll' && Number.isInteger(event.delta) && event.delta !== 0 && Math.abs(event.delta) <= 5) return { type: 'scroll', delta: event.delta };
  if (event.type === 'key' && KEYS.has(event.key)) return { type: 'key', key: event.key };
  if (event.type === 'hotkey' && ['A', 'C', 'V', 'X', 'Z'].includes(event.key)) return { type: 'hotkey', key: event.key };
  if (event.type === 'text' && typeof event.text === 'string' && event.text.length > 0 && event.text.length <= 256 && !/[\x00-\x1f\x7f]/.test(event.text)) return { type: 'text', text: event.text };
  return undefined;
}

function createInputWorker(platform = process.platform) {
  if (!['win32', 'linux'].includes(platform)) throw new Error('Remote input is available on Windows and Linux X11.');
  if (platform === 'linux' && (process.env.XDG_SESSION_TYPE?.toLowerCase() === 'wayland' || (!process.env.XDG_SESSION_TYPE && process.env.WAYLAND_DISPLAY))) throw new Error('Remote input requires an X11 session. Wayland is not supported.');
  const script = fs.readFileSync(path.join(__dirname, platform === 'win32' ? 'screen-input-windows.ps1' : 'screen-input-linux.py'), 'utf8');
  const processName = platform === 'win32' ? 'powershell.exe' : 'python3';
  const args = platform === 'win32' ? ['-NoProfile', '-NonInteractive', '-Command', script] : ['-u', '-c', script];
  const child = spawn(processName, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let diagnostic = '';
  child.stderr.on('data', data => { diagnostic = (diagnostic + data.toString()).slice(-1000); });
  const ready = new Promise((resolve, reject) => {
    let settled = false;
    let output = '';
    const timer = setTimeout(() => finish(new Error('Remote input did not start.')), 15000);
    function finish(error) { if (settled) return; settled = true; clearTimeout(timer); if (error) reject(error); else resolve(); }
    child.stdout.on('data', data => { if (!settled) { output = (output + data.toString()).slice(-4096); if (output.includes('READY')) finish(); } });
    child.once('error', error => finish(error));
    child.once('exit', () => finish(new Error(diagnostic.trim() || 'Remote input stopped unexpectedly.')));
  });
  child.stdin.on('error', () => {});
  return { child, ready, send(event) { if (!child.killed && child.stdin.writable) { if (child.stdin.writableLength >= 16384) child.stdin.end(); else child.stdin.write(`${JSON.stringify(event)}\n`); } }, stop() { if (child.stdin.writable) child.stdin.end(); const timer = setTimeout(() => child.kill(), 1000); timer.unref(); } };
}

function createWaylandWorker(onFrame, onFailure) {
  const script = fs.readFileSync(path.join(__dirname, 'screen-wayland.py'), 'utf8');
  const child = spawn('python3', ['-u', '-c', script], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '', output = '', settled = false, stopping = false;
  child.stderr.on('data', data => { stderr = (stderr + data.toString()).slice(-1000); });
  child.stdin.on('error', () => {});
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('Screen permission request timed out.')), 125000);
    function finish(error, info) { if (settled) return; settled = true; clearTimeout(timer); if (error) reject(error); else resolve(info); }
    child.stdout.on('data', data => {
      output += data.toString();
      if (output.length > 2 * MAX_FRAME) { finish(new Error('Invalid screen capture response.')); child.kill(); return; }
      let end;
      while ((end = output.indexOf('\n')) >= 0) {
        const line = output.slice(0, end); output = output.slice(end + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.type === 'ready') finish(undefined, message);
        else if (message.type === 'frame' && typeof message.data === 'string') onFrame(message.data);
        else if (message.type === 'error') { const error = new Error(String(message.message || 'Wayland sharing failed.')); if (!settled) finish(error); else if (!stopping) onFailure(error); }
      }
    });
    child.once('error', error => { if (!settled) finish(error); else if (!stopping) onFailure(error); });
    child.once('exit', () => { if (!settled) finish(new Error(stderr.trim() || 'Wayland screen sharing stopped.')); else if (!stopping) onFailure(new Error(stderr.trim() || 'Wayland screen sharing stopped.')); });
  });
  return { child, ready, send(event) { if (!child.killed && child.stdin.writable && child.stdin.writableLength < 16384) child.stdin.write(`${JSON.stringify(event)}\n`); }, stop() { stopping = true; if (child.stdin.writable) child.stdin.end(); const timer = setTimeout(() => child.kill(), 1000); timer.unref(); } };
}

function createScreenShareController(hub) {
  let active;
  let pendingWorker;
  let generation = 0;
  async function stop(notify = true) {
    generation++;
    const old = active;
    active = undefined;
    pendingWorker?.stop();
    pendingWorker = undefined;
    if (!old) return;
    if (old.timer) clearTimeout(old.timer);
    old.worker?.stop();
    if (old.window && !old.window.isDestroyed()) old.window.destroy();
    if (notify) await hub.send('ScreenShareStopped', old.sessionId).catch(() => {});
  }
  async function start(sessionId) {
    await stop(false);
    const request = ++generation;
    let worker;
    try {
      if (process.platform === 'linux' && (process.env.XDG_SESSION_TYPE?.toLowerCase() === 'wayland' || (!process.env.XDG_SESSION_TYPE && process.env.WAYLAND_DISPLAY))) {
        let sending = false, announced = false, pendingFrame;
        const failure = error => { if (active?.worker === worker) { void hub.send('ScreenShareError', sessionId, error.message).catch(() => {}).finally(() => stop(false)); } };
        const flushFrame = () => {
          if (!announced || active?.worker !== worker || sending || !pendingFrame) return;
          const data = pendingFrame; pendingFrame = undefined;
          const bytes = Buffer.from(data, 'base64');
          if (!bytes.length || bytes.length > MAX_FRAME) return;
          sending = true;
          void hub.send('ScreenFrame', sessionId, new Uint8Array(bytes)).catch(failure).finally(() => { sending = false; flushFrame(); });
        };
        worker = createWaylandWorker(data => {
          pendingFrame = data;
          flushFrame();
        }, failure);
        pendingWorker = worker;
        const info = await worker.ready;
        if (pendingWorker === worker) pendingWorker = undefined;
        if (request !== generation) { worker.stop(); return; }
        if (!Number.isFinite(info.width) || !Number.isFinite(info.height) || info.width <= 0 || info.height <= 0) throw new Error('Invalid display dimensions.');
        const window = new BrowserWindow({ title: 'Remote Terminal — screen sharing', width: 390, height: 160, alwaysOnTop: true, webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } });
        const state = { sessionId, worker, window, wayland: true, display: { bounds: { x: 0, y: 0, width: info.width, height: info.height } }, lastInputAt: 0 };
        active = state;
        window.on('closed', () => { if (active === state) void stop(); });
        await window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<!doctype html><title>Screen sharing</title><body style="font:16px system-ui;background:#102030;color:white;padding:16px"><strong>Screen sharing is active</strong><p>Your paired phone can view and control this display.</p><button onclick="window.close()">Stop sharing</button></body>'));
        if (active !== state) return;
        await hub.send('ScreenShareStarted', sessionId, { name: 'Wayland display', width: info.width, height: info.height, platform: 'linux' });
        announced = true;
        flushFrame();
        return;
      }
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1280, height: 720 } });
      if (!sources.length) throw new Error('No display is available for screen sharing.');
      const choice = await dialog.showMessageBox({ type: 'question', title: 'Remote screen control', message: 'A paired phone wants to view and control this computer.', detail: 'Choose a display to share. Close the sharing window to stop access.', buttons: [...sources.map(source => source.name), 'Cancel'], defaultId: sources.length, cancelId: sources.length });
      if (request !== generation) return;
      if (choice.response >= sources.length) { await hub.send('ScreenShareError', sessionId, 'Screen sharing was declined.'); return; }
      const selected = sources[choice.response];
      const display = screen.getAllDisplays().find(item => String(item.id) === String(selected.display_id));
      if (!display) throw new Error('Could not map the selected display for remote input.');
      worker = createInputWorker();
      await worker.ready;
      if (request !== generation) { worker.stop(); return; }
      const window = new BrowserWindow({ title: 'Remote Terminal — screen sharing', width: 390, height: 160, alwaysOnTop: true, webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } });
      const state = { sessionId, displayId: String(display.id), sourceId: selected.id, worker, window, timer: undefined, sending: false, lastInputAt: 0 };
      active = state;
      worker.child.once('exit', () => { if (active === state) void hub.send('ScreenShareError', sessionId, 'Remote input stopped.').catch(() => {}).finally(() => stop(false)); });
      window.on('closed', () => { if (active === state) void stop(); });
      await window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<!doctype html><title>Screen sharing</title><body style="font:16px system-ui;background:#102030;color:white;padding:16px"><strong>Screen sharing is active</strong><p>Your paired phone can view and control this display.</p><button onclick="window.close()">Stop sharing</button></body>'));
      if (active !== state) return;
      await hub.send('ScreenShareStarted', sessionId, { name: selected.name, width: display.bounds.width, height: display.bounds.height, platform: process.platform });
      const tick = async () => {
        if (active !== state) return;
        try {
          const displays = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1280, height: 720 } });
          if (active !== state) return;
          const source = displays.find(item => item.id === state.sourceId);
          if (!source || source.thumbnail.isEmpty()) throw new Error('The shared display is no longer available.');
          const bytes = source.thumbnail.toJPEG(60);
          if (bytes.length > MAX_FRAME) throw new Error('Screen frame is too large.');
          if (!state.sending) {
            state.sending = true;
            await hub.send('ScreenFrame', sessionId, new Uint8Array(bytes));
            state.sending = false;
          }
          if (active === state) state.timer = setTimeout(tick, 400);
        } catch (error) {
          if (active !== state) return;
          await hub.send('ScreenShareError', sessionId, `Screen capture failed: ${error.message || error}`).catch(() => {});
          await stop(false);
        }
      };
      void tick();
    } catch (error) {
      worker?.stop();
      if (request === generation) { await stop(false); await hub.send('ScreenShareError', sessionId, String(error.message || error).slice(0, 300)).catch(() => {}); }
    }
  }
  hub.on('OnStartScreenShare', sessionId => { void start(sessionId); });
  hub.on('OnStopScreenShare', sessionId => { if (active?.sessionId === sessionId || !active) void stop(); });
  hub.on('OnScreenInput', (sessionId, event) => {
    const state = active;
    if (!state || state.sessionId !== sessionId) return;
    const display = state.wayland ? state.display : screen.getAllDisplays().find(item => String(item.id) === state.displayId);
    if (!display) { void hub.send('ScreenShareError', sessionId, 'The shared display was disconnected.').catch(() => {}).finally(() => stop(false)); return; }
    const input = validateInput(event, display, point => !state.wayland && typeof screen.dipToScreenPoint === 'function' ? screen.dipToScreenPoint(point) : point);
    if (!input) return;
    if (event.type === 'down' || event.type === 'up') {
      state.blockedButtons ||= new Set();
      if (event.type === 'up' && state.blockedButtons.delete(event.button)) return;
      // Check in Electron's logical display coordinates, before native input scaling.
      // This only blocks remote presses; local controls can always stop sharing.
      if (event.type === 'down' && state.window && !state.window.isDestroyed()) {
        const point = mapPoint(display, event.x, event.y);
        const bounds = state.window.getBounds();
        if (point && point.x >= bounds.x && point.x < bounds.x + bounds.width && point.y >= bounds.y && point.y < bounds.y + bounds.height) {
          state.blockedButtons.add(event.button);
          return;
        }
      }
    }
    if (input.type === 'move') { const now = Date.now(); if (now - state.lastInputAt < 25) return; state.lastInputAt = now; }
    if (['down', 'up'].includes(input.type)) { state.worker.send({ type: 'move', x: input.x, y: input.y }); state.worker.send({ type: input.type, button: input.button }); }
    else state.worker.send(input);
  });
  return { stop };
}
module.exports = { createScreenShareController, mapPoint, validateInput, createInputWorker };
