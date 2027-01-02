'use strict';
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const originalLoad = Module._load;
const handlers = new Map(), sent = [], inputs = [];
let child;
class Window extends EventEmitter {
  async loadURL() {}
  isDestroyed() { return false; }
  getBounds() { return { x: 0, y: 0, width: 390, height: 160 }; }
  destroy() { this.emit('closed'); }
}
Module._load = function (request, ...args) {
  if (request === 'electron') return { BrowserWindow: Window, screen: {} };
  if (request === 'node:child_process') return { spawn() {
    child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = new EventEmitter();
    child.stdin.writable = true; child.stdin.writableLength = 0; child.stdin.write = line => inputs.push(JSON.parse(line)); child.stdin.end = () => { child.stdin.writable = false; }; child.kill = () => {};
    process.nextTick(() => child.stdout.emit('data', Buffer.from('{"type":"frame","data":"/9j/"}\n{"type":"ready","width":1920,"height":1080}\n')));
    return child;
  } };
  return originalLoad.call(this, request, ...args);
};
const { createScreenShareController } = require('./screen-share');
Module._load = originalLoad;
process.env.XDG_SESSION_TYPE = 'wayland';
const hub = { on(name, handler) { handlers.set(name, handler); }, async send(...args) { sent.push(args); } };
(async () => {
  const controller = createScreenShareController(hub);
  handlers.get('OnStartScreenShare')('session-1');
  for (let i = 0; i < 50 && !sent.some(e => e[0] === 'ScreenShareStarted'); i++) await new Promise(r => setTimeout(r, 5));
  assert.ok(sent.some(e => e[0] === 'ScreenShareStarted'));
  // The initial frame may arrive before sharing is announced. It must not be lost.
  await new Promise(r => setTimeout(r, 5));
  assert.ok(sent.some(e => e[0] === 'ScreenFrame' && Buffer.from(e[2]).equals(Buffer.from([255,216,255]))));
  handlers.get('OnScreenInput')('session-1', { type: 'down', x: .5, y: .5, button: 1 });
  assert.deepEqual(inputs, [{ type: 'move', x: 960, y: 540 }, { type: 'down', button: 1 }]);
  await controller.stop();
  assert.equal(child.stdin.writable, false);
  assert.ok(sent.some(e => e[0] === 'ScreenShareStopped'));
  console.log('Wayland screen session lifecycle checks passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
