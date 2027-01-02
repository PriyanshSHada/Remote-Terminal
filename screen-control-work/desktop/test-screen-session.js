'use strict';
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const originalLoad = Module._load;
const events = [];
const handlers = new Map();
const sentInput = [];
let worker;
const input = new EventEmitter();
input.writable = true;
input.writableLength = 0;
input.write = data => { sentInput.push(JSON.parse(data)); return true; };
input.end = () => { input.writable = false; process.nextTick(() => worker.emit('exit', 0)); };
const childProcess = { spawn: () => {
  worker = new EventEmitter(); worker.stdout = new EventEmitter(); worker.stderr = new EventEmitter(); worker.stdin = input;
  worker.kill = () => {}; worker.killed = false;
  process.nextTick(() => worker.stdout.emit('data', Buffer.from('READY\n')));
  return worker;
} };
const thumbnail = { isEmpty: () => false, toJPEG: () => Buffer.from([255, 216, 255]) };
class Window extends EventEmitter {
  constructor() { super(); this.destroyed = false; }
  async loadURL() { }
  isDestroyed() { return this.destroyed; }
  getBounds() { return { x: 10, y: 20, width: 20, height: 20 }; }
  destroy() { this.destroyed = true; this.emit('closed'); }
}
const electron = {
  BrowserWindow: Window,
  desktopCapturer: { getSources: async () => [{ name: 'Display', id: 'screen:1', display_id: '1', thumbnail }] },
  dialog: { showMessageBox: async () => ({ response: 0 }) },
  screen: { getAllDisplays: () => [{ id: 1, bounds: { x: 10, y: 20, width: 101, height: 81 } }], dipToScreenPoint: point => point }
};
Module._load = function (request, ...args) {
  if (request === 'electron') return electron;
  if (request === 'node:child_process') return childProcess;
  return originalLoad.call(this, request, ...args);
};
const { createScreenShareController } = require('./screen-share');
Module._load = originalLoad;
process.env.XDG_SESSION_TYPE = 'x11';
const hub = { on(name, handler) { handlers.set(name, handler); }, async send(...args) { events.push(args); } };
(async () => {
  const controller = createScreenShareController(hub);
  handlers.get('OnScreenInput')('session-1', { type: 'move', x: .5, y: .5 });
  assert.equal(sentInput.length, 0);
  handlers.get('OnStartScreenShare')('session-1');
  for (let i = 0; i < 20 && !events.some(event => event[0] === 'ScreenShareStarted'); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(events.some(event => event[0] === 'ScreenShareStarted'));
  handlers.get('OnScreenInput')('session-1', { type: 'down', x: .1, y: .1, button: 1 });
  handlers.get('OnScreenInput')('session-1', { type: 'up', x: .1, y: .1, button: 1 });
  assert.equal(sentInput.length, 0, 'remote input cannot close the sharing indicator');
  handlers.get('OnScreenInput')('wrong-session', { type: 'move', x: .5, y: .5 });
  assert.equal(sentInput.length, 0);
  handlers.get('OnScreenInput')('session-1', { type: 'down', x: .5, y: .5, button: 1 });
  assert.deepEqual(sentInput, [{ type: 'move', x: 60, y: 60 }, { type: 'down', button: 1 }]);
  await controller.stop();
  const count = sentInput.length;
  handlers.get('OnScreenInput')('session-1', { type: 'key', key: 'Enter' });
  assert.equal(sentInput.length, count);
  assert.ok(events.some(event => event[0] === 'ScreenShareStopped'));
  console.log('Screen session lifecycle checks passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
