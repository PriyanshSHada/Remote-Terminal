#!/usr/bin/env node
/**
 * Self-hosted Remote Terminal relay server.
 *
 * This version is aligned with the Android app's current SignalR endpoints:
 * - /api/pairing/:pairingCode/scan
 * - /api/session/:sessionId/scan
 * - /api/session/:sessionId/status
 * - /api/session/:sessionId/refresh-token
 * - /api/session/:sessionId/alive
 * - SignalR hubs on /agentHub, /terminalHub, /clipboardHub, /filesHub
 *
 * The mobile app uses SignalR MessagePack, so we reuse the official protocol
 * implementation instead of trying to hand-roll the binary codec.
 */

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const https = require("https");
const express = require("express");
const cors = require("cors");
const { URL } = require("url");
const { WebSocketServer } = require("ws");
const { MessagePackHubProtocol } = require("@microsoft/signalr-protocol-msgpack");
const { createUploadRelay } = require("./upload-relay");

// ==================== CONFIG ====================
const USE_HTTPS = process.env.HTTPS === "true";
// Managed platforms (including Northflank) normally provide PORT.  Use 8080
// when they do not so the container and its declared port stay in sync.
const PORT = parseInt(process.env.PORT || (USE_HTTPS ? "443" : "8080"), 10);
const HOST = process.env.HOST || "0.0.0.0";
const PUBLIC_SERVER_URL = normalizeOptionalUrl(process.env.PUBLIC_SERVER_URL || process.env.SERVER_URL || "");
const AGENT_SECRET = process.env.AGENT_SECRET || null;
const TRUST_PROXY = process.env.TRUST_PROXY !== "false";
const SESSION_TOKEN_LIFETIME_MINUTES = parseInt(process.env.SESSION_TOKEN_LIFETIME_MINUTES || "1440", 10);
const AGENT_TOKEN_LIFETIME_MINUTES = parseInt(process.env.AGENT_TOKEN_LIFETIME_MINUTES || "1440", 10);
const ALLOWED_ORIGINS = parseOrigins(process.env.ALLOWED_ORIGINS || process.env.CORS_ORIGIN || "*");

// ==================== SIGNALR ====================
const hubProtocol = new MessagePackHubProtocol();
const RECORD_SEPARATOR = String.fromCharCode(0x1e);

// ==================== STATE ====================
const sessions = new Map(); // sessionId -> Session
const pairingCodes = new Map(); // pairingCode -> Session
const agents = new Map(); // agentId -> Agent
const agentTokens = new Map(); // token -> { agentId, expiresAt }
const mobileTokens = new Map(); // token -> { sessionId, expiresAt }
const activeConnections = new Map(); // ws -> Connection
const uploadRelay = createUploadRelay();

// ==================== MODELS ====================
class Session {
  constructor(sessionId) {
    const now = nowIso();
    this.sessionId = sessionId;
    this.pairingCode = generatePairingCode(pairingCodes);
    const token = generateToken();
    this.pairingToken = token;
    this.qrPairingToken = token;
    this.status = "pending";
    this.hostname = null;
    this.os = null;
    this.mobileDeviceName = null;
    this.mobilePlatform = null;
    this.mobileClientIp = null;
    this.screenPending = false;
    this.screenActive = false;
    this.agentId = null;
    this.createdAt = now;
    this.lastActiveAt = now;
    this.lastAgentHeartbeatAt = null;
    this.lastMobileHeartbeatAt = null;
    this.hubs = {
      agentHub: { agent: null },
      terminalHub: { agent: null, mobile: null },
      clipboardHub: { agent: null, mobile: null },
      filesHub: { agent: null, mobile: null },
      screenHub: { agent: null, mobile: null }
    };
  }
}

class Agent {
  constructor(agentId, deviceKey, credential) {
    this.agentId = agentId;
    this.deviceKey = deviceKey;
    this.credential = credential;
  }
}

// ==================== HELPERS ====================
function nowIso() {
  return new Date().toISOString();
}

function generatePairingCode(existing, randomInt = crypto.randomInt) {
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let code;
  do {
    code = Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join("");
  } while (existing.has(code));
  return code;
}

function generateSessionId() {
  return String(crypto.randomInt(100000000, 1000000000));
}

function generateToken() {
  return crypto.randomBytes(32).toString("hex");
}

function normalizeOptionalUrl(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return "";
  return trimmed.replace(/\/+$/, "");
}

function parseOrigins(value) {
  const raw = String(value || "").trim();
  if (!raw) return ["*"];
  if (raw === "*") return ["*"];
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function corsOriginAllowed(origin) {
  if (!origin) return true;
  if (ALLOWED_ORIGINS.includes("*")) return true;
  return ALLOWED_ORIGINS.some((allowed) => {
    try {
      return new URL(allowed).origin === new URL(origin).origin;
    } catch {
      return allowed === origin;
    }
  });
}

function getPublicUrl(req) {
  if (PUBLIC_SERVER_URL) return PUBLIC_SERVER_URL;
  // Proxies may append a comma-separated forwarding chain.  The first value
  // is the public-facing request scheme/host.
  const forwardedProto = TRUST_PROXY && String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const forwardedHost = TRUST_PROXY && String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
  const protocol = forwardedProto || (USE_HTTPS ? "https" : "http");
  const host = forwardedHost || req.headers.host || `${HOST}:${PORT}`;
  return `${protocol}://${host}`.replace(/\/+$/, "");
}

function getRequestToken(req) {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith("Bearer ")) return auth.slice(7).trim();
  // WebSocket upgrades receive a Node HTTP request, not an Express request,
  // so req.query is absent there. SignalR clients can send the token in the URL.
  const queryToken = req.query?.access_token || new URL(req.url || "/", "http://localhost").searchParams.get("access_token");
  if (typeof queryToken === "string" && queryToken.trim()) return queryToken.trim();
  return null;
}

function getAuthAgentId(req) {
  const token = getRequestToken(req);
  if (!token) return null;
  const record = agentTokens.get(token);
  if (!record || record.expiresAt < Date.now()) return null;
  return record.agentId;
}

function getAuthSessionId(req) {
  const token = getRequestToken(req);
  if (!token) return null;
  const record = mobileTokens.get(token);
  if (!record || record.expiresAt < Date.now()) return null;
  return record.sessionId;
}

function createAgentToken(agentId, sessionId) {
  const token = generateToken();
  const expiresAt = Date.now() + AGENT_TOKEN_LIFETIME_MINUTES * 60 * 1000;
  const record = { agentId, expiresAt };
  if (sessionId) record.sessionId = sessionId;
  agentTokens.set(token, record);
  return { token, expiresAt: new Date(expiresAt).toISOString() };
}

function createMobileToken(sessionId) {
  const token = generateToken();
  const expiresAt = Date.now() + SESSION_TOKEN_LIFETIME_MINUTES * 60 * 1000;
  mobileTokens.set(token, { sessionId, expiresAt });
  return { token, expiresAt: new Date(expiresAt).toISOString() };
}

function findSession(idOrCode) {
  if (!idOrCode) return null;
  const raw = String(idOrCode).trim();
  if (sessions.has(raw)) return sessions.get(raw);

  // Accept the grouped ID displayed by the desktop, never an ID prefix.
  const digits = raw.replace(/[\s-]/g, "");
  if (/^\d{9}$/.test(digits)) return sessions.get(digits);
  return pairingCodes.get(raw.toUpperCase());
}

function isSessionOpen(session) {
  return session.status !== "closed" && session.status !== "expired";
}

function refreshSessionState(session) {
  const hasAgent = Boolean(session.hubs.agentHub.agent || session.hubs.terminalHub.agent);
  // Auxiliary sockets can outlive the phone's terminal when it leaves.
  const hasMobile = Boolean(session.hubs.terminalHub.mobile);
  session.agentConnected = hasAgent;
  session.mobileConnected = hasMobile;
  // Closing a session must be permanent even while its hubs are cleared one
  // at a time; otherwise a remaining connection can reactivate the session.
  if (!isSessionOpen(session)) {
    session.lastActiveAt = nowIso();
    return;
  }
  if (!hasAgent && !hasMobile) {
    session.status = "pending";
  } else if (session.hubs.terminalHub.agent && hasMobile) {
    session.status = "active";
  } else if (hasMobile) {
    session.status = "scanned";
  } else {
    session.status = "agent-connected";
  }
  session.lastActiveAt = nowIso();
}

// A reconnect can finish before the old socket closes. Only the current
// owner of a channel may change its presence or forward messages.
function setHubConnection(session, conn) {
  const hub = session.hubs[conn.hubPath.slice(1)];
  if (hub[conn.role] === conn) return;
  if (conn.boundHubPath) detachChannel(conn);
  const previous = hub[conn.role];
  if (previous) {
    if (conn.hubPath === '/screenHub') {
      session.screenPending = false;
      session.screenActive = false;
      const peer = hub[conn.role === 'mobile' ? 'agent' : 'mobile'];
      if (peer?.ws.readyState === 1) sendInvocation(peer.ws, conn.role === 'mobile' ? 'OnStopScreenShare' : 'ScreenShareStopped', conn.role === 'mobile' ? [session.sessionId] : []);
    }
    previous.boundHubPath = null;
    previous.replaced = true;
    finishActivation(previous, "Connection replaced");
    sendClose(previous.ws, "Connection replaced");
    previous.ws.close();
  }
  hub[conn.role] = conn;
  conn.sessionId = session.sessionId;
  conn.boundHubPath = conn.hubPath;
  refreshSessionState(session);
}

function detachChannel(conn, keepShellsAlive = false) {
  const session = sessions.get(conn.sessionId);
  if (!session || !conn.boundHubPath) return;
  const hub = session.hubs[conn.boundHubPath.slice(1)];
  if (hub[conn.role] !== conn) return;
  hub[conn.role] = null;
  conn.boundHubPath = null;
  if (conn.hubPath === "/screenHub") {
    session.screenPending = false;
    session.screenActive = false;
    const peer = hub[conn.role === "mobile" ? "agent" : "mobile"];
    if (peer?.ws.readyState === 1) sendInvocation(peer.ws, conn.role === "mobile" ? "OnStopScreenShare" : "ScreenShareStopped", conn.role === "mobile" ? [session.sessionId] : []);
  }
  finishActivation(conn, "Connection closed");
  refreshSessionState(session);
  if (conn.hubPath !== "/terminalHub") return;
  const screenConn = session.hubs.screenHub[conn.role];
  if (screenConn) detachChannel(screenConn);
  if (conn.role === "mobile") notifyMobilePresence(session, false, keepShellsAlive);
  else notifySessionDisconnected(session);
}

function closeSession(session) {
  uploadRelay.removeSession(session.sessionId);
  session.status = "closed";
  notifySessionDisconnected(session);
  for (const hub of Object.values(session.hubs)) {
    for (const [role, conn] of Object.entries(hub)) {
      if (!conn) continue;
      finishActivation(conn, "Session closed");
      conn.boundHubPath = null;
      hub[role] = null;
    }
  }
  for (const [token, record] of mobileTokens) {
    if (record.sessionId === session.sessionId) mobileTokens.delete(token);
  }
  refreshSessionState(session);
}

function encodeMessage(message) {
  return Buffer.from(hubProtocol.writeMessage(message));
}

function sendMessage(ws, message) {
  if (ws.readyState === 1) {
    ws.send(encodeMessage(message));
  }
}

function sendCompletion(ws, invocationId, result, error) {
  if (invocationId == null) return;
  const completion = { type: 3, invocationId };
  if (error !== undefined && error !== null) completion.error = String(error);
  else if (result !== undefined) completion.result = result;
  sendMessage(ws, completion);
}

function sendInvocation(ws, target, args) {
  sendMessage(ws, { type: 1, target, arguments: args });
}

function sendClose(ws, error, allowReconnect = false) {
  const message = { type: 7 };
  if (error) message.error = String(error);
  if (allowReconnect) message.allowReconnect = true;
  sendMessage(ws, message);
}

function extractSessionIdFromMessage(conn, msg) {
  const id = msg.arguments?.[0];
  return typeof id === "string" ? id : conn.sessionId;
}

function decodeWsMessage(data) {
  if (typeof data === "string") return { type: "text", text: data };
  if (Buffer.isBuffer(data)) return { type: "binary", buffer: data };
  if (data instanceof ArrayBuffer) return { type: "binary", buffer: Buffer.from(data) };
  if (ArrayBuffer.isView(data)) return { type: "binary", buffer: Buffer.from(data.buffer, data.byteOffset, data.byteLength) };
  return { type: "unknown", value: data };
}

function arrayBufferFromBuffer(buffer) {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

function parseHubMessages(buffer) {
  try {
    return hubProtocol.parseMessages(arrayBufferFromBuffer(buffer));
  } catch (error) {
    console.error("Failed to parse SignalR hub message:", error?.message || error);
    return [];
  }
}

function parseHandshake(text) {
  const normalized = text.replace(/\r?\n/g, "");
  const idx = normalized.indexOf(RECORD_SEPARATOR);
  if (idx === -1) return { done: false };
  const payload = normalized.slice(0, idx).trim();
  const remaining = normalized.slice(idx + 1);
  if (!payload) return { done: true, request: null, remaining };
  try {
    return { done: true, request: JSON.parse(payload), remaining };
  } catch (error) {
    return { done: true, request: null, error: error.message, remaining };
  }
}

function negotiatePayload(connectionId) {
  return {
    connectionId,
    connectionToken: connectionId,
    negotiateVersion: 1,
    availableTransports: [
      { transport: "WebSockets", transferFormats: ["Text", "Binary"] }
    ]
  };
}

function connectionInfoFromToken(req) {
  const token = getRequestToken(req);
  if (!token) return { kind: "anonymous", token: null, sessionId: null };
  const agentRecord = agentTokens.get(token);
  if (agentRecord && agentRecord.expiresAt >= Date.now()) {
    return { kind: "agent", token, sessionId: agentRecord.sessionId || null, agentId: agentRecord.agentId };
  }
  const mobileRecord = mobileTokens.get(token);
  if (mobileRecord && mobileRecord.expiresAt >= Date.now()) {
    return { kind: "mobile", token, sessionId: mobileRecord.sessionId };
  }
  return { kind: "invalid", token, sessionId: null };
}

function sessionView(session, baseUrl) {
  const agentServerUrl = baseUrl;
  return {
    sessionId: session.sessionId,
    agentServerUrl,
    serverUrl: agentServerUrl,
    hostname: session.hostname,
    os: session.os,
    status: session.status,
    isAgentConnected: Boolean(session.agentConnected),
    isMobileConnected: Boolean(session.mobileConnected),
    isMobileOccupied: Boolean(session.mobileConnected),
    mobileDeviceName: session.mobileDeviceName,
    mobilePlatform: session.mobilePlatform,
    createdAt: session.createdAt,
    lastActiveAt: session.lastActiveAt
  };
}

function authSessionFromRequest(req, sessionId) {
  const token = getRequestToken(req);
  if (!token) return false;
  const agentRecord = agentTokens.get(token);
  if (agentRecord && agentRecord.expiresAt >= Date.now()) {
    return sessions.get(sessionId)?.agentId === agentRecord.agentId;
  }
  const mobileRecord = mobileTokens.get(token);
  if (mobileRecord && mobileRecord.expiresAt >= Date.now()) {
    return mobileRecord.sessionId === sessionId;
  }
  return false;
}

function notifySessionActivated(session) {
  const agent = session.hubs.agentHub.agent;
  if (agent && session.hubs.terminalHub.mobile) {
    sendInvocation(agent.ws, "SessionActivated", [session.sessionId, session.mobileDeviceName, session.mobileClientIp]);
  }
}

function notifyMobilePresence(session, present, keepShellsAlive = false) {
  const agent = session.hubs.agentHub.agent;
  if (agent) {
    sendInvocation(agent.ws, "MobilePresenceChanged", [
      session.sessionId, present, session.mobileDeviceName, session.mobileClientIp, keepShellsAlive
    ]);
  }
}

// The phone sends input as soon as ActivateSession completes. The desktop
// opens its terminal socket asynchronously after receiving SessionActivated.
function finishActivation(conn, error) {
  const pending = conn.activation;
  if (!pending) return;
  clearTimeout(pending.timer);
  conn.activation = null;
  sendCompletion(conn.ws, pending.id, error ? undefined : null, error);
}

function terminalReady(session) {
  const { agent, mobile } = session.hubs.terminalHub;
  if (!mobile || agent?.ws.readyState !== 1) return false;
  sendInvocation(mobile.ws, "AgentConnected", [session.hostname, session.os]);
  finishActivation(mobile);
  return true;
}

function notifySessionDisconnected(session) {
  const mobileConn = session.hubs.terminalHub.mobile;
  if (mobileConn) {
    sendInvocation(mobileConn.ws, "SessionDisconnected", [session.sessionId]);
  }
}

// Keep callbacks scoped to the hub on which the actual client listens.
const relayMethods = {
  terminalHub: {
    mobile: {
      SendCommand: "OnCommand", SendInput: "OnInput", ResizeTerminal: "OnResize",
      ConfigureWindowsShell: "ConfigureWindowsShell",
      RequestSystemUsage: "OnRequestSystemUsage", RequestSystemUsageSharing: "OnRequestSystemUsageSharing",
      RequestTerminalScrollback: "OnRequestTerminalScrollback", RequestTerminalDefaultPath: "OnRequestTerminalDefaultPath",
      RequestProgramList: "OnListPrograms", RequestStartProgram: "OnStartProgram", RequestStopProgram: "OnStopProgram"
    },
    agent: {
      StreamOutput: "ReceiveOutput", ReportSystemUsage: "ReceiveSystemUsage",
      ReportSystemUsageSharing: "ReceiveSystemUsageSharing", ReportProgramList: "ProgramListResult",
      ReportProgramAction: "ProgramActionResult"
    }
  },
  filesHub: {
    mobile: {
      RequestListDirectory: "OnListDirectory", RequestFileDownload: "OnDownloadFile",
      BeginFileUpload: "OnBeginFileUpload", UploadFileChunk: "OnUploadFileChunk",
      RequestCompleteFileUpload: "OnCompleteFileUpload", RequestDeleteRemoteFiles: "OnDeleteRemoteFiles"
    },
    agent: {
      ReportDirectoryListing: "DirectoryListResult", ReportFileOperationResult: "FileOperationResult",
      StreamFileChunk: "ReceiveFileChunk"
    }
  },
  clipboardHub: {
    mobile: { SendMobileClipboard: "MobileClipboard", RequestDesktopClipboard: "OnRequestDesktopClipboard" },
    agent: { SendDesktopClipboard: "DesktopClipboard" }
  },
  screenHub: {
    mobile: { StartScreenShare: "OnStartScreenShare", StopScreenShare: "OnStopScreenShare", SendScreenInput: "OnScreenInput" },
    agent: { ScreenShareStarted: "ScreenShareStarted", ScreenFrame: "ReceiveScreenFrame", ScreenShareStopped: "ScreenShareStopped", ScreenShareError: "ScreenShareError" }
  }
};

const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const DOWNLOAD_CHUNK_BYTES = 512 * 1024;

function validScreenInput(event) {
  if (!event || typeof event !== 'object') return false;
  if (['move', 'down', 'up'].includes(event.type)) return Number.isFinite(event.x) && Number.isFinite(event.y) && event.x >= 0 && event.x <= 1 && event.y >= 0 && event.y <= 1 && (event.type === 'move' || [1, 2, 3].includes(event.button));
  if (event.type === 'scroll') return Number.isInteger(event.delta) && event.delta !== 0 && Math.abs(event.delta) <= 5;
  if (event.type === 'key') return ['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Delete', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key);
  if (event.type === 'hotkey') return ['A', 'C', 'V', 'X', 'Z'].includes(event.key);
  return event.type === 'text' && typeof event.text === 'string' && event.text.length > 0 && event.text.length <= 256 && !/[\x00-\x1f\x7f]/.test(event.text);
}

function relayInvocation(conn, message, session, hubPath) {
  const key = hubPath.slice(1);
  const { invocationId, target: method, arguments: args } = message;
  const target = relayMethods[key][conn.role][method];
  if (typeof target !== "string") {
    return sendCompletion(conn.ws, invocationId, undefined, `Unknown hub method '${method}'`);
  }
  const peer = session.hubs[key][conn.role === "mobile" ? "agent" : "mobile"];
  if (peer?.ws.readyState !== 1) {
    return sendCompletion(conn.ws, invocationId, undefined, "Peer is not connected");
  }
  if (key === 'screenHub') {
    if (method === 'StartScreenShare') { session.screenPending = true; session.screenActive = false; }
    else if (method === 'StopScreenShare' || method === 'ScreenShareStopped' || method === 'ScreenShareError') { session.screenPending = false; session.screenActive = false; }
    else if (method === 'ScreenShareStarted') {
      if (!session.screenPending) return sendCompletion(conn.ws, invocationId, undefined, 'Screen sharing was not requested');
      session.screenPending = false; session.screenActive = true;
    } else if ((method === 'ScreenFrame' || method === 'SendScreenInput') && !session.screenActive) return sendCompletion(conn.ws, invocationId, undefined, 'Screen sharing is not active');
  }
  if (key === "screenHub" && method === "ScreenFrame") {
    const frame = args[1];
    if (!(frame instanceof Uint8Array) || !frame.byteLength || frame.byteLength > 1024 * 1024) return sendCompletion(conn.ws, invocationId, undefined, "Invalid screen frame");
    if (peer.ws.bufferedAmount > 2 * 1024 * 1024) return sendCompletion(conn.ws, invocationId, null);
  }
  if (key === 'screenHub' && method === 'SendScreenInput' && !validScreenInput(args[1])) return sendCompletion(conn.ws, invocationId, undefined, 'Invalid screen input');

  if (key === "filesHub" && conn.role === "mobile") {
    try {
      if (method === "BeginFileUpload") uploadRelay.begin(session.sessionId, args[1], args[3]);
      if (method === "UploadFileChunk") uploadRelay.chunk(session.sessionId, args[1], args[2], args[3]);
      if (method === "RequestCompleteFileUpload") uploadRelay.finish(session.sessionId, args[2]);
    } catch (error) {
      return sendCompletion(conn.ws, invocationId, undefined, error.message);
    }
  }

  // The Android clipboard validates the session ID. Other Android callbacks
  // expect just the payload. The agent expects the ID on every callback.
  let payload = conn.role === "agent" && key !== "clipboardHub" ? args.slice(1) : args;
  if (method === "RequestFileDownload") {
    // Let clients request tighter limits while preserving the server's maximums.
    const requestedMaxBytes = Number(args[3]);
    const requestedChunkBytes = Number(args[4]);
    const maxBytes = Number.isSafeInteger(requestedMaxBytes) && requestedMaxBytes > 0
      ? Math.min(requestedMaxBytes, MAX_DOWNLOAD_BYTES)
      : MAX_DOWNLOAD_BYTES;
    const chunkBytes = Number.isSafeInteger(requestedChunkBytes) && requestedChunkBytes > 0
      ? Math.max(1024, Math.min(requestedChunkBytes, DOWNLOAD_CHUNK_BYTES))
      : DOWNLOAD_CHUNK_BYTES;
    payload = [session.sessionId, args[1], args[2], maxBytes, chunkBytes];
  }
  sendInvocation(peer.ws, target, payload);
  sendCompletion(conn.ws, invocationId, null);
}

function handleAgentHubInvocation(conn, message) {
  const method = message.target;
  const invocationId = message.invocationId;
  const sessionId = extractSessionIdFromMessage(conn, message);
  const session = sessionId ? sessions.get(sessionId) : null;
  if (!session || session.agentId !== conn.agentId || !isSessionOpen(session)) {
    sendCompletion(conn.ws, invocationId, undefined, "Unauthorized session");
    return;
  }

  switch (method) {
    case "RegisterAgent": {
      const [, hostname, platform] = message.arguments || [];
      session.hostname = hostname || session.hostname;
      session.os = platform || session.os;
      setHubConnection(session, conn);
      sendCompletion(conn.ws, invocationId, {
        pairingCode: session.pairingCode,
        pairingToken: session.pairingToken,
        qrPairingToken: session.qrPairingToken,
        sessionId: session.sessionId
      });
      if (session.hubs.terminalHub.mobile?.activation) notifySessionActivated(session);
      return;
    }

    case "HeartbeatAgent": {
      // An automatically reconnected agent may resume with a heartbeat.
      if (!session.hubs.agentHub.agent) {
        setHubConnection(session, conn);
        if (session.hubs.terminalHub.mobile?.activation) notifySessionActivated(session);
      }
      session.lastAgentHeartbeatAt = nowIso();
      refreshSessionState(session);
      sendCompletion(conn.ws, invocationId, null);
      return;
    }

    case "DisconnectSession":
    case "LeaveSession": {
      closeSession(session);
      sendCompletion(conn.ws, invocationId, null);
      return;
    }

    default: {
      if (invocationId !== undefined && invocationId !== null) {
        // These agent-hub methods are mostly one-way. Complete immediately.
        sendCompletion(conn.ws, invocationId, null);
      }
      return;
    }
  }
}

function handleRelayHubInvocation(conn, message, hubPath) {
  const sessionId = extractSessionIdFromMessage(conn, message);
  if (process.env.DEBUG_PEER_LOOKUP === "1") {
    console.log(`handleRelayHubInvocation: sessionId=${sessionId}, hubPath=${hubPath}, role=${conn.role}, method=${message?.target}`);
  }
  const session = sessionId ? sessions.get(sessionId) : null;
  const invocationId = message.invocationId;
  const method = message.target;
  const completeLocally = (error) => {
    if (invocationId === undefined || invocationId === null) return;
    if (error) sendCompletion(conn.ws, invocationId, undefined, error);
    else sendCompletion(conn.ws, invocationId, null);
  };

  if (!session) {
    if (invocationId !== undefined && invocationId !== null) {
      sendCompletion(conn.ws, invocationId, undefined, "Session not found");
    }
    return;
  }

  if (!isSessionOpen(session) || (conn.role === "mobile"
    ? mobileTokens.get(conn.token)?.sessionId !== session.sessionId
    : session.agentId !== conn.agentId)) {
    return completeLocally("Unauthorized session");
  }

  const hub = session.hubs[hubPath.slice(1)];
  const terminal = hubPath === "/terminalHub";
  if (method === "BindAgentChannel") {
    if (conn.role !== "agent") return completeLocally("Only the agent can bind this channel");
    const changed = hub.agent !== conn;
    setHubConnection(session, conn);
    completeLocally();
    if (terminal && changed) terminalReady(session);
    return;
  }

  if (method === "ActivateSession" || method === "BindMobileChannel") {
    if (conn.role !== "mobile") return completeLocally("Only the mobile client can activate this session");
    if (!terminal && method === "ActivateSession") return completeLocally("Activate on the terminal channel");
    if (conn.activation) return completeLocally("Activation already in progress");
    const changed = hub.mobile !== conn;
    setHubConnection(session, conn);
    if (!terminal) return completeLocally();

    session.mobileDeviceName = message.arguments?.[1] ?? session.mobileDeviceName;
    session.mobileClientIp ||= conn.remoteAddress;
    session.lastMobileHeartbeatAt = nowIso();
    if (changed || !hub.agent) notifySessionActivated(session);
    if (changed) notifyMobilePresence(session, true);
    if (terminalReady(session) || invocationId == null) return completeLocally();

    // Stay below the Android client's 25 second activation timeout.
    conn.activation = {
      id: invocationId,
      timer: setTimeout(() => {
        finishActivation(conn, "Desktop terminal did not connect. Check the agent and reconnect.");
        detachChannel(conn);
      }, 15000)
    };
    return;
  }

  if (hub[conn.role] !== conn) return completeLocally("Channel is not bound");
  session.lastActiveAt = nowIso();
  if (conn.role === "mobile") session.lastMobileHeartbeatAt = session.lastActiveAt;

  switch (method) {
    case "HeartbeatMobile":
      return completeLocally(conn.role === "mobile" ? undefined : "Only the mobile client can send this heartbeat");
    case "DisconnectSession":
    case "LeaveSession":
      if (terminal && conn.role === "mobile") {
        for (const channel of [session.hubs.clipboardHub, session.hubs.filesHub, session.hubs.screenHub]) {
          if (channel.mobile) detachChannel(channel.mobile);
        }
      }
      detachChannel(conn, method === "LeaveSession" && message.arguments?.[1] === true);
      return completeLocally();
    case "ReportShellCommandRunning": {
      const agent = session.hubs.agentHub.agent;
      if (!terminal || conn.role !== "mobile" || typeof message.arguments?.[1] !== "boolean") {
        return completeLocally("Invalid shell status");
      }
      if (agent) sendInvocation(agent.ws, "ShellCommandRunningChanged", [sessionId, message.arguments[1]]);
      return completeLocally();
    }
  }

  if (message.arguments?.[0] !== session.sessionId) return completeLocally("Session ID required");
  relayInvocation(conn, message, session, hubPath);
}

function handleInvocation(conn, message) {
  if (conn.hubPath === "/agentHub") {
    return handleAgentHubInvocation(conn, message);
  }
  return handleRelayHubInvocation(conn, message, conn.hubPath);
}

function handleHubMessage(conn, message) {
  if (conn.replaced || conn.ws.readyState !== 1) return;
  switch (message.type) {
    case 1:
      return handleInvocation(conn, message);
    case 6:
      // Client ping. No response needed.
      return;
    case 7:
      conn.ws.close();
      return;
    case 8:
    case 9:
      return;
    default:
      return;
  }
}

function cleanupConnection(conn) {
  activeConnections.delete(conn.ws);
  detachChannel(conn);
}

// ==================== EXPRESS APP ====================
const app = express();
app.set("trust proxy", TRUST_PROXY);
app.use(
  cors({
    origin(origin, callback) {
      if (corsOriginAllowed(origin)) return callback(null, true);
      return callback(new Error("Origin not allowed by CORS policy"));
    },
    credentials: true
  })
);
app.use(express.json({ limit: "50mb" }));
app.use(express.raw({ type: "application/octet-stream", limit: "100mb" }));

app.get("/api/agent/sessions/:sessionId/files/uploads/:transferId/chunk-bytes", (req, res) => {
  const session = findSession(req.params.sessionId);
  const agentId = getAuthAgentId(req);
  if (!agentId || !session || !isSessionOpen(session) || session.agentId !== agentId) return res.status(401).end();
  uploadRelay.pull(req, res);
});

// Health endpoints
app.get("/health", (req, res) => res.json({ status: "healthy" }));
app.get("/health/live", (req, res) => res.json({ status: "live" }));
app.get("/health/ready", (req, res) => res.json({ status: "ready" }));

// Compatibility probe
app.get("/swagger/v1/swagger.json", (req, res) => res.json({}));

// Agent bootstrap
app.post("/api/agent/bootstrap", (req, res) => {
  const secret = req.headers["x-agent-secret"];
  if (AGENT_SECRET && secret !== AGENT_SECRET) {
    return res.status(401).json({ error: "Invalid agent secret" });
  }

  const { deviceKey } = req.body || {};
  if (!deviceKey) {
    return res.status(400).json({ error: "deviceKey required" });
  }

  const agentId = crypto.randomUUID();
  const credential = generateToken();
  const agent = new Agent(agentId, deviceKey, credential);
  agents.set(agentId, agent);

  const token = createAgentToken(agentId);
  return res.json({
    agentId,
    agentCredential: credential,
    accessToken: token.token,
    expiresAt: token.expiresAt
  });
});

// Agent token refresh
app.post("/api/agent/token", (req, res) => {
  const { agentId, agentCredential, deviceKey } = req.body || {};
  const agent = agents.get(agentId);
  if (!agent || agent.credential !== agentCredential || agent.deviceKey !== deviceKey) {
    return res.status(401).json({ error: "Invalid credentials" });
  }

  agent.credential = generateToken();
  const token = createAgentToken(agentId);
  return res.json({
    agentId,
    agentCredential: agent.credential,
    accessToken: token.token,
    expiresAt: token.expiresAt
  });
});

// Session generation
app.post("/api/session/generate", (req, res) => {
  const agentId = getAuthAgentId(req);
  if (!agentId) return res.status(401).json({ error: "Unauthorized" });

  let sessionId = generateSessionId();
  while (sessions.has(sessionId)) {
    sessionId = generateSessionId();
  }
  const session = new Session(sessionId);
  sessions.set(sessionId, session);
  pairingCodes.set(session.pairingCode, session);
  session.agentId = agentId;
  session.status = "pending";
  session.lastActiveAt = nowIso();

  return res.json({
    sessionId,
    pairingCode: session.pairingCode,
    pairingToken: session.pairingToken,
    qrPairingToken: session.qrPairingToken,
    agentServerUrl: getPublicUrl(req)
  });
});

// Desktop disconnect / close session
app.delete("/api/session/:sessionId", (req, res) => {
  const session = findSession(req.params.sessionId);
  if (!session) return res.status(404).json({ error: "Session not found" });

  if (!authSessionFromRequest(req, session.sessionId)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  closeSession(session);
  return res.json({ ok: true });
});

// Session status
app.get("/api/session/:sessionId/status", (req, res) => {
  const session = findSession(req.params.sessionId);
  if (!session) return res.status(404).json({ error: "Session not found" });
  return res.json({
    ...sessionView(session, getPublicUrl(req)),
    alive: isSessionOpen(session)
  });
});

app.get("/api/session/:sessionId", (req, res) => {
  const session = findSession(req.params.sessionId);
  if (!session) return res.status(404).json({ error: "Session not found" });
  return res.json(sessionView(session, getPublicUrl(req)));
});

app.get("/api/session/:sessionId/alive", (req, res) => {
  const session = findSession(req.params.sessionId);
  if (!session) return res.status(404).json({ error: "Session not found" });
  return res.json({
    alive: isSessionOpen(session),
    isAgentConnected: Boolean(session.agentConnected),
    isMobileConnected: Boolean(session.mobileConnected),
    mobileDeviceInfo: session.mobileDeviceName,
    mobileClientIp: getAuthAgentId(req) === session.agentId ? session.mobileClientIp : null,
    hostname: session.hostname,
    os: session.os
  });
});

app.post("/api/session/:sessionId/refresh-token", (req, res) => {
  const session = findSession(req.params.sessionId);
  if (!session) return res.status(404).json({ error: "Session not found" });
  if (!authSessionFromRequest(req, session.sessionId)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  if (!isSessionOpen(session)) {
    return res.status(403).json({ error: "Session is closed" });
  }

  const token = createMobileToken(session.sessionId);
  session.lastActiveAt = nowIso();
  return res.json({
    sessionId: session.sessionId,
    sessionToken: token.token,
    accessToken: token.token,
    expiresAt: token.expiresAt,
    agentServerUrl: getPublicUrl(req),
    serverUrl: getPublicUrl(req)
  });
});

function handleMobileScan(req, res, session) {
  const { deviceName, platform, qrPairingToken } = req.body || {};
  if (!isSessionOpen(session)) {
    return res.status(403).json({ error: "Session is closed" });
  }
  
  const hasValidQrToken = Boolean(
    qrPairingToken && (
      (session.qrPairingToken && qrPairingToken === session.qrPairingToken) ||
      (session.pairingToken && qrPairingToken === session.pairingToken)
    )
  );

  if (qrPairingToken && !hasValidQrToken) {
    return res.status(400).json({ error: "Invalid pairing token" });
  }

  const token = createMobileToken(session.sessionId);
  session.mobileDeviceName = deviceName || session.mobileDeviceName || null;
  session.mobilePlatform = platform || session.mobilePlatform || null;
  session.mobileClientIp = req.ip;
  session.lastActiveAt = nowIso();

  return res.json({
    sessionId: session.sessionId,
    sessionToken: token.token,
    accessToken: token.token,
    expiresAt: token.expiresAt,
    hostname: session.hostname,
    os: session.os,
    agentServerUrl: getPublicUrl(req),
    serverUrl: getPublicUrl(req)
  });
}

app.post("/api/pairing/:pairingCode/scan", (req, res) => {
  const session = findSession(req.params.pairingCode);
  if (!session) return res.status(404).json({ error: "Invalid pairing code" });
  return handleMobileScan(req, res, session);
});

app.post("/api/session/:sessionId/scan", (req, res) => {
  const session = findSession(req.params.sessionId);
  if (!session) return res.status(404).json({ error: "Session not found" });
  return handleMobileScan(req, res, session);
});

// Old compatibility route
app.post("/api/mobile/pair", (req, res) => {
  const { pairingCode } = req.body || {};
  if (!pairingCode) return res.status(400).json({ error: "pairingCode required" });
  const session = findSession(pairingCode);
  if (!session) return res.status(404).json({ error: "Invalid pairing code" });
  return handleMobileScan(req, res, session);
});

app.get("/api/mobile/session/:sessionId", (req, res) => {
  const sessionId = getAuthSessionId(req);
  const session = findSession(req.params.sessionId);
  if (!session) return res.status(404).json({ error: "Session not found" });
  if (sessionId !== session.sessionId) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  return res.json({
    sessionId: session.sessionId,
    agentConnected: Boolean(session.agentConnected),
    mobileConnected: Boolean(session.mobileConnected),
    hostname: session.hostname,
    os: session.os
  });
});

const hubPaths = new Set(["/agentHub", "/terminalHub", "/clipboardHub", "/filesHub", "/screenHub"]);

function authorizedHubClient(req, hubPath) {
  const auth = connectionInfoFromToken(req);
  if (auth.kind === "agent" || (auth.kind === "mobile" && hubPath !== "/agentHub")) return auth;
  return null;
}

for (const hubPath of hubPaths) {
  app.post(`${hubPath}/negotiate`, (req, res) => {
    if (!authorizedHubClient(req, hubPath)) return res.status(401).json({ error: "Unauthorized" });
    return res.json(negotiatePayload(crypto.randomUUID()));
  });
}

// ==================== WEBSOCKET / SIGNALR ====================
function setupWebSocket(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 100 * 1024 * 1024 });

  server.on("upgrade", (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, "http://localhost");
    } catch {
      return socket.destroy();
    }
    const hubPath = url.pathname.replace(/\/+$/, "");
    if (!hubPaths.has(hubPath)) return socket.destroy();
    // The agent skips negotiation. Apply the same policy on direct upgrades.
    if (!corsOriginAllowed(req.headers.origin)) {
      return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    }
    const tokenInfo = authorizedHubClient(req, hubPath);
    if (!tokenInfo) return socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    const connectionId = url.searchParams.get("id") || crypto.randomUUID();
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req, { hubPath, connectionId, tokenInfo });
    });
  });

  wss.on("connection", (ws, req, { hubPath, connectionId, tokenInfo }) => {
    const conn = {
      ws,
      hubPath,
      connectionId,
      role: tokenInfo.kind,
      token: tokenInfo.token,
      sessionId: tokenInfo.sessionId || null,
      agentId: tokenInfo.agentId || null,
      boundHubPath: null,
      handshakeDone: false,
      remoteAddress: req.socket.remoteAddress
    };

    activeConnections.set(ws, conn);

    if (process.env.DEBUG_PEER_LOOKUP === "1") {
      console.log(`WebSocket connection: connectionId=${connectionId}, hubPath=${hubPath}, role=${conn.role}, sessionId=${conn.sessionId}, agentId=${conn.agentId}`);
    }

    ws.on("message", (data) => {
      const decoded = decodeWsMessage(data);
      if (!conn.handshakeDone) {
        const handshakeText = decoded.type === "text"
          ? decoded.text
          : decoded.type === "binary"
            ? decoded.buffer.toString("utf8")
            : null;
        if (handshakeText === null) {
          sendClose(ws, "Invalid SignalR handshake");
          ws.close();
          return;
        }

        const handshake = parseHandshake(handshakeText);
        if (handshake.error) {
          ws.send(JSON.stringify({ error: handshake.error }) + RECORD_SEPARATOR);
          ws.close();
          return;
        }

        if (!handshake.done || !handshake.request || handshake.request.protocol !== "messagepack") {
          ws.send(JSON.stringify({ error: "Unsupported hub protocol" }) + RECORD_SEPARATOR);
          ws.close();
          return;
        }

        conn.handshakeDone = true;
        ws.send("{}" + RECORD_SEPARATOR);

        const tail = String(handshake.remaining || "").trim();
        if (tail) {
          const tailBuf = Buffer.from(tail, "utf8");
          for (const message of parseHubMessages(tailBuf)) {
            handleHubMessage(conn, message);
          }
        }
        return;
      }

      if (decoded.type !== "binary") return;
      for (const message of parseHubMessages(decoded.buffer)) {
        handleHubMessage(conn, message);
      }
    });

    ws.on("close", () => cleanupConnection(conn));

    ws.on("error", (error) => {
      console.error("WebSocket error:", error?.message || error);
    });
  });

  // SignalR clients expect server traffic within their server timeout even
  // when the terminal is idle. WebSocket-level pings alone are not sufficient.
  const pingTimer = setInterval(() => {
    for (const [ws, conn] of activeConnections) {
      if (conn.handshakeDone && ws.readyState === 1) sendMessage(ws, { type: 6 });
    }
  }, 15000);
  server.on("close", () => clearInterval(pingTimer));

  return wss;
}

// ==================== STARTUP / CLEANUP ====================
function startServer() {
  let server;
  if (USE_HTTPS) {
    const keyFile = process.env.SSL_KEY_FILE;
    const certFile = process.env.SSL_CERT_FILE;
    if (!keyFile || !certFile) {
      console.error("HTTPS enabled but SSL_KEY_FILE/SSL_CERT_FILE not set");
      process.exit(1);
    }
    server = https.createServer({
      key: fs.readFileSync(keyFile),
      cert: fs.readFileSync(certFile)
    }, app);
  } else {
    server = http.createServer(app);
  }

  setupWebSocket(server);
  const cleanup = setInterval(() => { cleanupExpiredState(); uploadRelay.cleanup(); }, 60 * 1000);
  server.on("close", () => clearInterval(cleanup));

  server.listen(PORT, HOST, () => {
    const protocol = USE_HTTPS ? "https" : "http";
    const base = `${protocol}://${HOST}:${server.address().port}`;
    console.log(`Remote Terminal self-hosted server running at ${base}`);
    console.log(`Health check: ${base}/health`);
    console.log(`Hub endpoints: ${base}/agentHub, /terminalHub, /clipboardHub, /filesHub`);
    if (PUBLIC_SERVER_URL) console.log(`Public server URL: ${PUBLIC_SERVER_URL}`);
    if (AGENT_SECRET) console.log("Agent secret: enabled");
  });

  return server;
}

function cleanupExpiredState() {
  const now = Date.now();

  for (const [token, record] of agentTokens.entries()) {
    if (record.expiresAt < now) agentTokens.delete(token);
  }
  for (const [token, record] of mobileTokens.entries()) {
    if (record.expiresAt < now) mobileTokens.delete(token);
  }
  for (const [sessionId, session] of sessions.entries()) {
    if (!session.agentConnected && !session.mobileConnected && now - Date.parse(session.lastActiveAt) > 24 * 60 * 60 * 1000) {
      pairingCodes.delete(session.pairingCode);
      sessions.delete(sessionId);
    }
  }
}

if (require.main === module) startServer();
module.exports = { startServer, generatePairingCode };
