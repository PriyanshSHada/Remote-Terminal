const assert = require("node:assert/strict");
const { once } = require("node:events");
const { test, before, after } = require("node:test");
const WebSocket = require("ws");
const { HubConnectionBuilder, HttpTransportType, LogLevel } = require("@microsoft/signalr");
const { MessagePackHubProtocol } = require("@microsoft/signalr-protocol-msgpack");

// Always exercise a private loopback server, regardless of deployment settings.
Object.assign(process.env, {
  HOST: "127.0.0.1", PORT: "0", HTTPS: "false", PUBLIC_SERVER_URL: "", SERVER_URL: "",
  AGENT_SECRET: "", JOIN_PASSWORD: "", ALLOWED_ORIGINS: "https://localhost",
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
  const qr = await control.invoke("RegisterAgent", id, "Test PC", "linux", "");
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

test("pairing requires credentials and channels enforce ownership", { timeout: 10000 }, async t => {
  const a = await pair(t);
  const b = await pair(t);
  const path = "session/" + a.id;
  const info = await api(path + "/status");
  for (const name of ["sessionToken", "pairingCode", "pairingToken", "qrPairingToken"]) {
    assert.equal(Object.hasOwn(info, name), false);
  }
  await api(path + "1/status", { status: 404 });
  await api(path + "/scan", { body: {}, status: 403 });
  await api(path + "/scan", { body: { qrPairingToken: b.qr.pairingToken }, status: 400 });
  await api(path + "/refresh-token", { body: {}, token: b.agent, status: 401 });
  await api(path, { method: "DELETE", token: b.phone, status: 401 });
  const phone = await connect(t, "terminalHub", b.phone);
  const pc = await connect(t, "terminalHub", b.agent, true);
  await assert.rejects(phone.invoke("ActivateSession", a.id), /Unauthorized session/);
  await assert.rejects(pc.invoke("BindAgentChannel", a.id), /Unauthorized session/);
  await assert.rejects(phone.invoke("BindAgentChannel", b.id), /Only the agent/);
  assert.equal((await api("session/" + b.id + "/alive")).isMobileConnected, false);
  await a.control.invoke("RegisterAgent", a.id, "PC", "linux", "test-password");
  await api(path + "/scan", { body: { joinPassword: "wrong" }, status: 403 });
  await api(path + "/scan", { body: { joinPassword: "test-password" } });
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
