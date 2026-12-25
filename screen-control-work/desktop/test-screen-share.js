"use strict";
const assert = require("node:assert/strict");
const Module = require("node:module");
const originalLoad = Module._load;
const calls = [];
const handlers = new Map();
const electron = {
  BrowserWindow: class { constructor() { throw new Error("Capture must not start after denial"); } },
  desktopCapturer: {},
  dialog: { showMessageBox: async () => ({ response: 0 }) },
  ipcMain: { removeListener() {}, on() {} },
  session: {}
};
Module._load = function (request, ...args) {
  return request === "electron" ? electron : originalLoad.call(this, request, ...args);
};
const { createScreenShareController } = require("./screen-share");
Module._load = originalLoad;
const hub = { on(name, handler) { handlers.set(name, handler); }, async send(...args) { calls.push(args); } };
(async () => {
  const controller = createScreenShareController(hub);
  await handlers.get("OnStartScreenShare")("session-1");
  assert.deepEqual(calls, [["ScreenShareError", "session-1", "Screen sharing was declined."]]);
  await controller.stop();
  console.log("Screen share approval check passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
