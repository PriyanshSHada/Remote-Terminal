'use strict';
const assert = require('node:assert/strict');
const Module = require('node:module');
const originalLoad = Module._load;
const calls = [];
const handlers = new Map();
const electron = {
  BrowserWindow: class { constructor() { throw new Error('Capture must not start after denial'); } },
  desktopCapturer: { getSources: async () => [{ name: 'Display', id: 'screen:1', display_id: '1' }] },
  dialog: { showMessageBox: async () => ({ response: 1 }) },
  screen: {}
};
Module._load = function (request, ...args) { return request === 'electron' ? electron : originalLoad.call(this, request, ...args); };
const { createScreenShareController, mapPoint, validateInput } = require('./screen-share');
Module._load = originalLoad;
const previousSessionType = process.env.XDG_SESSION_TYPE;
process.env.XDG_SESSION_TYPE = 'x11';
const display = { bounds: { x: -100, y: 20, width: 101, height: 81 } };
assert.deepEqual(mapPoint(display, 0, 0), { x: -100, y: 20 });
assert.deepEqual(mapPoint(display, 1, 1), { x: 0, y: 100 });
assert.equal(mapPoint(display, -1, 0), undefined);
assert.equal(mapPoint(display, NaN, 0), undefined);
assert.equal(validateInput({ type: 'text', text: 'x\ncommand' }, display), undefined);
assert.equal(validateInput({ type: 'key', key: 'Unknown' }, display), undefined);
assert.equal(validateInput({ type: 'hotkey', key: 'Q' }, display), undefined);
assert.deepEqual(validateInput({ type: 'hotkey', key: 'C' }, display), { type: 'hotkey', key: 'C' });
const hub = { on(name, handler) { handlers.set(name, handler); }, async send(...args) { calls.push(args); } };
(async () => {
  const controller = createScreenShareController(hub);
  handlers.get('OnStartScreenShare')('session-1');
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [['ScreenShareError', 'session-1', 'Screen sharing was declined.']]);
  await controller.stop();
  if (previousSessionType === undefined) delete process.env.XDG_SESSION_TYPE; else process.env.XDG_SESSION_TYPE = previousSessionType;
  console.log('Screen permission and input validation checks passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
