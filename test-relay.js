const assert = require("node:assert/strict");
const { once } = require("node:events");
const { test, before, after } = require("node:test");
const WebSocket = require("ws");
const { HubConnectionBuilder, HttpTransportType, LogLevel } = require("@microsoft/signalr");
const { MessagePackHubProtocol } = require("@microsoft/signalr-protocol-msgpack");

// Always exercise a private loopback server, regardless of deployment settings.
Object.assign(process.env, {
  HOST: "127.0.0.1", PORT: "0", HTTPS: "false", PUBLIC_SERVER_URL: "", SERVER_URL: "",
  AGENT_SECRET: "", ALLOWED_ORIGINS: "https://localhost",
  SESSION_TOKEN_LIFETIME_MINUTES: "60", AGENT_TOKEN_LIFETIME_MINUTES: "60"
});
const { startServer, generatePairingCode } = require("./server");
let server, base;
before(async () => {
  server = startServer();
  await once(server, "listening");
  base = "http://127.0.0.1:" + server.address().port;
});
after(() => {
  server.close();
  server.closeIdleConnections?.();
});

async function api(path, { body, token, status = 200, method = body ? "POST" : "GET" } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  const response = await fetch(base + "/api/" + path, {
    method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(5000)
  });
  assert.equal(response.status, status, method + " " + path);
  return response.json();
}

async function connect(t, name, token, direct = false) {
  const hub = new HubConnectionBuilder()
    .withUrl(base + "/" + name, {
      accessTokenFactory: () => token, transport: HttpTransportType.WebSockets, skipNegotiation: direct
    })
    .withHubProtocol(new MessagePackHubProtocol()).configureLogging(LogLevel.None).build();
  t.after(() => hub.stop());
  await hub.start();
  return hub;
}

function next(hub, event) {
  return new Promise(resolve => {
    function receive(...args) {
      hub.off(event, receive);
      resolve(args);
    }
    hub.on(event, receive);
  });
}

async function pair(t) {
  const { accessToken: agent } = await api("agent/bootstrap", { body: { deviceKey: "test-pc" } });
  const session = await api("session/generate", { body: {}, token: agent });
  const id = session.sessionId;
  const control = await connect(t, "agentHub", agent, true);
  const qr = await control.invoke("RegisterAgent", id, "Test PC", "linux");
  assert.equal(qr.pairingToken, session.pairingToken);
  const paired = await api("pairing/" + qr.pairingCode.toLowerCase() + "/scan", {
    body: { qrPairingToken: qr.pairingToken, deviceName: "Phone", platform: "android" }
  });
  assert.equal(paired.sessionId, id);
  return { id, agent, control, phone: paired.sessionToken, qr };
}

test("pairing code generation retries a collision", () => {
  let draws = 0;
  assert.equal(generatePairingCode(new Set(["000000"]), () => draws++ < 6 ? 0 : 1), "111111");
});

test("pairing needs no join password and channels enforce ownership", { timeout: 10000 }, async t => {
  const a = await pair(t);
  const b = await pair(t);
  const path = "session/" + a.id;
  const info = await api(path + "/status");
  for (const name of ["sessionToken", "pairingCode", "pairingToken", "qrPairingToken"]) {
    assert.equal(Object.hasOwn(info, name), false);
  }
  await api(path + "1/status", { status: 404 });
  await api(path + "/scan", { body: {} });
  await api(path + "/scan", { body: { qrPairingToken: b.qr.pairingToken }, status: 400 });
  await api(path + "/refresh-token", { body: {}, token: b.agent, status: 401 });
  await api(path, { method: "DELETE", token: b.phone, status: 401 });
  const phone = await connect(t, "terminalHub", b.phone);
  const pc = await connect(t, "terminalHub", b.agent, true);
  await assert.rejects(phone.invoke("ActivateSession", a.id), /Unauthorized session/);
  await assert.rejects(pc.invoke("BindAgentChannel", a.id), /Unauthorized session/);
  await assert.rejects(phone.invoke("BindAgentChannel", b.id), /Only the agent/);
  assert.equal((await api("session/" + b.id + "/alive")).isMobileConnected, false);
  await a.control.invoke("RegisterAgent", a.id, "PC", "linux", "legacy-agent-password");
  await api(path + "/scan", { body: { joinPassword: "legacy-password-is-ignored" } });
  await api(path + "/scan", { body: {} });
});

test("activation waits for the terminal and relays commands, output and program lists", { timeout: 10000 }, async t => {
  const { id, phone, agent, control } = await pair(t);
  const mobile = await connect(t, "terminalHub", phone);
  const activation = next(control, "SessionActivated");
  const ready = next(mobile, "AgentConnected");
  let done = false;
  const opening = mobile.invoke("ActivateSession", id, "Phone").then(() => { done = true; });
  assert.deepEqual((await activation).slice(0, 2), [id, "Phone"]);
  const files = await connect(t, "filesHub", agent, true);
  await files.invoke("BindAgentChannel", id);
  // A round trip on the same socket establishes ordering without timing sleeps.
  await mobile.invoke("HeartbeatMobile", id);
  assert.equal(done, false);
  const pc = await connect(t, "terminalHub", agent, true);
  await pc.invoke("BindAgentChannel", id);
  await opening;
  assert.deepEqual(await ready, ["Test PC", "linux"]);
  const command = next(pc, "OnCommand");
  await mobile.invoke("SendCommand", id, "test");
  assert.deepEqual(await command, [id, "test"]);
  const output = next(mobile, "ReceiveOutput");
  await pc.send("StreamOutput", id, "hello\r\n", null);
  assert.deepEqual(await output, ["hello\r\n", null]);
  const programs = next(pc, "OnListPrograms");
  await mobile.invoke("RequestProgramList", id, "req", 0, 50, false);
  assert.deepEqual(await programs, [id, "req", 0, 50, false]);
  const result = next(mobile, "ProgramListResult");
  await pc.invoke("ReportProgramList", id, "req", { items: [] });
  assert.deepEqual(await result, ["req", { items: [] }]);
  const startSharing = next(pc, "OnRequestSystemUsageSharing");
  await mobile.invoke("RequestSystemUsageSharing", id, true);
  assert.deepEqual(await startSharing, [id, true]);
  const startedSharing = next(mobile, "ReceiveSystemUsageSharing");
  await pc.invoke("ReportSystemUsageSharing", id, true);
  assert.deepEqual(await startedSharing, [true]);
  const stopSharing = next(pc, "OnRequestSystemUsageSharing");
  await mobile.invoke("RequestSystemUsageSharing", id, false);
  assert.deepEqual(await stopSharing, [id, false]);
  const stoppedSharing = next(mobile, "ReceiveSystemUsageSharing");
  await pc.invoke("ReportSystemUsageSharing", id, false);
  assert.deepEqual(await stoppedSharing, [false]);
  await assert.rejects(mobile.invoke("constructor", id), /Unknown hub method/);
});

test("files and clipboard are independent of terminal presence", { timeout: 10000 }, async t => {
  const { id, phone, agent, control } = await pair(t);
  const presence = [];
  const activations = [];
  control.on("MobilePresenceChanged", (...args) => presence.push(args));
  control.on("SessionActivated", sid => activations.push(sid));
  const pc = await connect(t, "terminalHub", agent, true);
  await pc.invoke("BindAgentChannel", id);
  const mobile = await connect(t, "terminalHub", phone);
  await mobile.invoke("ActivateSession", id, "Phone");
  const agentFiles = await connect(t, "filesHub", agent, true);
  const mobileFiles = await connect(t, "filesHub", phone);
  await agentFiles.invoke("BindAgentChannel", id);
  await mobileFiles.invoke("BindMobileChannel", id);
  const request = next(agentFiles, "OnListDirectory");
  await mobileFiles.invoke("RequestListDirectory", id, "req", "/");
  assert.deepEqual(await request, [id, "req", "/"]);
  const listing = next(mobileFiles, "DirectoryListResult");
  await agentFiles.invoke("ReportDirectoryListing", id, "req", { files: [] });
  assert.deepEqual(await listing, ["req", { files: [] }]);
  await assert.rejects(mobileFiles.invoke("SendInput", id, "x"), /Unknown hub method/);
  const download = next(agentFiles, "OnDownloadFile");
  await mobileFiles.invoke("RequestFileDownload", id, "file", "/example");
  assert.deepEqual(await download, [id, "file", "/example", 104857600, 524288]);
  const limitedDownload = next(agentFiles, "OnDownloadFile");
  await mobileFiles.invoke("RequestFileDownload", id, "small-file", "/example.txt", 1024, 4096);
  assert.deepEqual(await limitedDownload, [id, "small-file", "/example.txt", 1024, 4096]);
  const clampedDownload = next(agentFiles, "OnDownloadFile");
  await mobileFiles.invoke("RequestFileDownload", id, "clamped-file", "/large.bin", 200 * 1024 * 1024, 1024 * 1024);
  assert.deepEqual(await clampedDownload, [id, "clamped-file", "/large.bin", 100 * 1024 * 1024, 512 * 1024]);
  const minimumChunkDownload = next(agentFiles, "OnDownloadFile");
  await mobileFiles.invoke("RequestFileDownload", id, "min-chunk", "/small.bin", 512, 1);
  assert.deepEqual(await minimumChunkDownload, [id, "min-chunk", "/small.bin", 512, 1024]);
  const data = Buffer.alloc(512 * 1024, 0xab).toString("base64");
  for (const chunk of [["file", 0, data, false, null, 524289], ["file", 524288, "YQ==", true, null, 524289]]) {
    const received = next(mobileFiles, "ReceiveFileChunk");
    await agentFiles.invoke("StreamFileChunk", id, ...chunk);
    assert.deepEqual(await received, chunk);
  }
  await mobileFiles.invoke("LeaveSession", id);
  const agentClip = await connect(t, "clipboardHub", agent, true);
  const mobileClip = await connect(t, "clipboardHub", phone);
  await agentClip.invoke("BindAgentChannel", id);
  await mobileClip.invoke("BindMobileChannel", id);
  const clip = next(agentClip, "MobileClipboard");
  await mobileClip.invoke("SendMobileClipboard", id, "hello");
  assert.deepEqual(await clip, [id, "hello"]);
  const reply = next(mobileClip, "DesktopClipboard");
  await agentClip.invoke("SendDesktopClipboard", id, "world");
  assert.deepEqual(await reply, [id, "world"]);
  const running = next(control, "ShellCommandRunningChanged");
  await mobile.invoke("ReportShellCommandRunning", id, true);
  assert.deepEqual(await running, [id, true]);
  await mobile.invoke("LeaveSession", id, true);
  await control.invoke("HeartbeatAgent", id);
  assert.deepEqual(activations, [id]);
  assert.deepEqual(presence.map(args => [args[1], args[4]]), [[true, false], [false, true]]);
  assert.equal((await api("session/" + id + "/alive")).isMobileConnected, false);
  await assert.rejects(mobile.invoke("HeartbeatMobile", id), /not bound/);
  await assert.rejects(mobileClip.invoke("RequestDesktopClipboard", id), /not bound/);
});

test("replacement connections survive late closes and session shutdown is final", { timeout: 10000 }, async t => {
  const { id, phone, agent, control, qr } = await pair(t);
  const path = "session/" + id;
  const presence = [];
  control.on("MobilePresenceChanged", (_, present) => presence.push(present));
  const firstPC = await connect(t, "terminalHub", agent, true);
  await firstPC.invoke("BindAgentChannel", id);
  const firstPhone = await connect(t, "terminalHub", phone);
  await firstPhone.invoke("ActivateSession", id);
  const newPhone = await connect(t, "terminalHub", phone);
  const disconnected = [];
  newPhone.on("SessionDisconnected", sid => disconnected.push(sid));
  await newPhone.invoke("ActivateSession", id);
  await firstPhone.stop();
  const newPC = await connect(t, "terminalHub", agent, true);
  await newPC.invoke("BindAgentChannel", id);
  await firstPC.stop();
  const input = next(newPC, "OnInput");
  await newPhone.invoke("SendInput", id, "x");
  assert.deepEqual(await input, [id, "x"]);
  await control.invoke("HeartbeatAgent", id);
  assert.ok(!presence.includes(false));
  assert.deepEqual(disconnected, []);
  const ended = next(newPhone, "SessionDisconnected");
  await control.invoke("DisconnectSession", id);
  assert.deepEqual(await ended, [id]);
  await assert.rejects(newPhone.invoke("ActivateSession", id), /Unauthorized session/);
  await assert.rejects(newPC.invoke("BindAgentChannel", id), /Unauthorized session/);
  await api(path + "/scan", { body: { qrPairingToken: qr.pairingToken }, status: 403 });
  await api(path + "/refresh-token", { body: {}, token: agent, status: 403 });
  await api("mobile/session/" + id, { token: phone, status: 401 });
  for (const endpoint of ["/alive", "/status"]) {
    const status = await api(path + endpoint);
    assert.equal(status.alive, false);
    assert.equal(status.isAgentConnected, false);
    assert.equal(status.isMobileConnected, false);
  }
});

test("HTTP close cancels pending terminal activation", { timeout: 10000 }, async t => {
  const { id, phone, agent, control } = await pair(t);
  const mobile = await connect(t, "terminalHub", phone);
  const requested = next(control, "SessionActivated");
  const canceled = assert.rejects(mobile.invoke("ActivateSession", id), /Session closed/);
  await requested;
  await api("session/" + id, { token: agent, method: "DELETE" });
  await canceled;
  assert.equal((await api("session/" + id + "/status")).status, "closed");
});

test("direct WebSocket connections enforce roles, tokens and allowed origins", { timeout: 10000 }, async t => {
  const { phone } = await pair(t);
  for (const [path, token, origin, status] of [
    ["agentHub", phone, "https://localhost", 401],
    ["terminalHub", "", "https://localhost", 401],
    ["terminalHub", phone, "https://other.invalid", 403]
  ]) {
    const socket = new WebSocket(base.replace("http:", "ws:") + "/" + path, {
      origin, headers: { Authorization: "Bearer " + token }
    });
    t.after(() => socket.terminate());
    await assert.rejects(once(socket, "open"), new RegExp("Unexpected server response: " + status));
  }
});

test("an offline terminal times out and releases the phone slot", { timeout: 22000 }, async t => {
  const { phone, id } = await pair(t);
  const mobile = await connect(t, "terminalHub", phone);
  await assert.rejects(mobile.invoke("ActivateSession", id), /Desktop terminal did not connect/);
  const info = await api("session/" + id + "/status");
  assert.equal(info.isMobileOccupied, false);
  assert.equal(info.status, "agent-connected");
});

test('file uploads bridge Android chunks to the authenticated desktop pull', { timeout: 10000 }, async t => {
  const { id, phone, agent } = await pair(t);
  const other = await pair(t);
  const desktop = await connect(t, 'filesHub', agent, true);
  const mobile = await connect(t, 'filesHub', phone);
  await desktop.invoke('BindAgentChannel', id);
  await mobile.invoke('BindMobileChannel', id);
  const transfer = 'upload-test-1';
  const chunkUrl = `${base}/api/agent/sessions/${id}/files/uploads/${transfer}/chunk-bytes?timeoutMs=1000`;
  const request = next(desktop, 'OnBeginFileUpload');
  await mobile.invoke('BeginFileUpload', id, transfer, '/tmp/test.bin', 5);
  assert.deepEqual(await request, [id, transfer, '/tmp/test.bin', 5]);
  const denied = await fetch(chunkUrl, { headers: { Authorization: `Bearer ${other.agent}` } });
  assert.equal(denied.status, 401);
  const pending = fetch(chunkUrl, { headers: { Authorization: `Bearer ${agent}` } });
  await mobile.invoke('UploadFileChunk', id, transfer, 0, Buffer.from('hello').toString('base64'));
  const first = await pending;
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('X-Chunk-Offset'), '0');
  assert.equal(Buffer.from(await first.arrayBuffer()).toString(), 'hello');
  const complete = next(desktop, 'OnCompleteFileUpload');
  await mobile.invoke('RequestCompleteFileUpload', id, 'result-1', transfer);
  assert.deepEqual(await complete, [id, 'result-1', transfer]);
  const done = await fetch(chunkUrl, { headers: { Authorization: `Bearer ${agent}` } });
  assert.equal(done.status, 204);
  assert.equal(done.headers.get('X-Transfer-Done'), '1');
  const result = next(mobile, 'FileOperationResult');
  await desktop.invoke('ReportFileOperationResult', id, 'result-1', { success: true });
  assert.deepEqual(await result, ['result-1', { success: true }]);
  await mobile.invoke('BeginFileUpload', id, 'empty-file', '/tmp/empty', 0);
  await mobile.invoke('RequestCompleteFileUpload', id, 'empty-result', 'empty-file');
  const empty = await fetch(`${base}/api/agent/sessions/${id}/files/uploads/empty-file/chunk-bytes`, { headers: { Authorization: `Bearer ${agent}` } });
  assert.equal(empty.status, 204);
  assert.equal(empty.headers.get('X-Transfer-Done'), '1');
});

test('screen sharing requires a bound session and a desktop start', { timeout: 10000 }, async t => {
  const { id, phone, agent } = await pair(t);
  const desktop = await connect(t, 'screenHub', agent, true);
  const mobile = await connect(t, 'screenHub', phone);
  await desktop.invoke('BindAgentChannel', id);
  await mobile.invoke('BindMobileChannel', id);
  await assert.rejects(mobile.invoke('SendScreenInput', id, { type: 'key', key: 'Enter' }), /not active/);
  await assert.rejects(desktop.invoke('ScreenShareStarted', id, {}), /not requested/);
  const requested = next(desktop, 'OnStartScreenShare');
  await mobile.invoke('StartScreenShare', id);
  assert.deepEqual(await requested, [id]);
  const started = next(mobile, 'ScreenShareStarted');
  await desktop.invoke('ScreenShareStarted', id, { name: 'Display' });
  assert.equal((await started)[0].name, 'Display');
  const frame = next(mobile, 'ReceiveScreenFrame');
  await desktop.invoke('ScreenFrame', id, new Uint8Array([255, 216, 255]));
  assert.deepEqual(Array.from((await frame)[0]), [255, 216, 255]);
  const input = next(desktop, 'OnScreenInput');
  const event = { type: 'move', x: 0.5, y: 0.5 };
  await mobile.invoke('SendScreenInput', id, event);
  assert.deepEqual(await input, [id, event]);
  const stopped = next(desktop, 'OnStopScreenShare');
  await mobile.invoke('StopScreenShare', id);
  assert.deepEqual(await stopped, [id]);
  await assert.rejects(mobile.invoke('SendScreenInput', id, event), /not active/);
  await assert.rejects(desktop.invoke('ScreenFrame', id, new Uint8Array([1])), /not active/);
});

test('replacing a screen viewer stops sharing until the desktop approves again', { timeout: 10000 }, async t => {
  const { id, phone, agent } = await pair(t);
  const desktop = await connect(t, 'screenHub', agent, true);
  const first = await connect(t, 'screenHub', phone);
  await desktop.invoke('BindAgentChannel', id);
  await first.invoke('BindMobileChannel', id);
  await first.invoke('StartScreenShare', id);
  await desktop.invoke('ScreenShareStarted', id, { name: 'Display' });
  const second = await connect(t, 'screenHub', phone);
  const stopped = next(desktop, 'OnStopScreenShare');
  await second.invoke('BindMobileChannel', id);
  assert.deepEqual(await stopped, [id]);
  await assert.rejects(second.invoke('SendScreenInput', id, { type: 'key', key: 'Enter' }), /not active/);
  await assert.rejects(desktop.invoke('ScreenFrame', id, new Uint8Array([1])), /not active/);
});

test('screen controller sends frames and validated input through the relay', { timeout: 10000 }, async t => {
  const { EventEmitter } = require('node:events');
  const Module = require('node:module');
  const originalLoad = Module._load;
  const writes = [];
  let child;
  const input = new EventEmitter();
  input.writable = true; input.writableLength = 0;
  input.write = data => { writes.push(JSON.parse(data)); return true; };
  input.end = () => { input.writable = false; process.nextTick(() => child.emit('exit', 0)); };
  const fakeSpawn = { spawn: () => {
    child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = input;
    child.kill = () => {}; child.killed = false;
    process.nextTick(() => child.stdout.emit('data', Buffer.from('READY\n')));
    return child;
  } };
  const thumbnail = { isEmpty: () => false, toJPEG: () => Buffer.from([255, 216, 255]) };
  class Window extends EventEmitter { async loadURL() {} isDestroyed() { return false; } getBounds() { return { x: 10, y: 20, width: 20, height: 20 }; } destroy() { this.emit('closed'); } }
  const electron = {
    BrowserWindow: Window,
    desktopCapturer: { getSources: async () => [{ name: 'Display', id: 'screen:1', display_id: '1', thumbnail }] },
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    screen: { getAllDisplays: () => [{ id: 1, bounds: { x: 10, y: 20, width: 101, height: 81 } }], dipToScreenPoint: point => point }
  };
  Module._load = function (name, ...args) { if (name === 'electron') return electron; if (name === 'node:child_process') return fakeSpawn; return originalLoad.call(this, name, ...args); };
  let createScreenShareController;
  try { ({ createScreenShareController } = require('./screen-control-work/desktop/screen-share')); } finally { Module._load = originalLoad; }
  const previousSessionType = process.env.XDG_SESSION_TYPE;
  process.env.XDG_SESSION_TYPE = 'x11';
  t.after(() => { if (previousSessionType === undefined) delete process.env.XDG_SESSION_TYPE; else process.env.XDG_SESSION_TYPE = previousSessionType; });
  const { id, phone, agent } = await pair(t);
  const desktop = await connect(t, 'screenHub', agent, true);
  const mobile = await connect(t, 'screenHub', phone);
  const controller = createScreenShareController(desktop);
  t.after(() => controller.stop(false));
  await desktop.invoke('BindAgentChannel', id);
  await mobile.invoke('BindMobileChannel', id);
  const started = next(mobile, 'ScreenShareStarted');
  const frame = next(mobile, 'ReceiveScreenFrame');
  await mobile.invoke('StartScreenShare', id);
  assert.equal((await started)[0].name, 'Display');
  assert.deepEqual(Array.from((await frame)[0]), [255, 216, 255]);
  await mobile.invoke('SendScreenInput', id, { type: 'down', x: .5, y: .5, button: 1 });
  for (let i = 0; i < 20 && writes.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(writes, [{ type: 'move', x: 60, y: 60 }, { type: 'down', button: 1 }]);
  const stopped = next(mobile, 'ScreenShareStopped');
  await mobile.invoke('StopScreenShare', id);
  await stopped;
  assert.equal(input.writable, false);
});
