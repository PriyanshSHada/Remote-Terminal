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
 * - SignalR hubs on /agentHub, /terminalHub, /clipboardHub, /filesHub, /screenHub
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
const { v4: uuidv4 } = require("uuid");
const { MessagePackHubProtocol } = require("@microsoft/signalr-protocol-msgpack");

// Diagnostic process handlers to surface crashes in container logs
process.on("uncaughtException", (err) => {
  try {
    console.error("uncaughtException:", err && (err.stack || err));
  } catch (e) {
    console.error("uncaughtException (unable to stringify):", e);
  }
  // do not exit immediately; allow platform to collect logs
});

process.on("unhandledRejection", (reason) => {
  try {
    console.error("unhandledRejection:", reason && (reason.stack || reason));
  } catch (e) {
    console.error("unhandledRejection (unable to stringify):", e);
  }
});

process.on("SIGTERM", () => {
  console.error("Received SIGTERM - exiting");
  process.exit(0);
});

process.on("SIGINT", () => {
  console.error("Received SIGINT - exiting");
  process.exit(0);
});

// ==================== CONFIG ====================
const USE_HTTPS = process.env.HTTPS === "true";
// Managed platforms (including Northflank) normally provide PORT.  Use 8080
// when they do not so the container and its declared port stay in sync.
const PORT = parseInt(process.env.PORT || (USE_HTTPS ? "443" : "8080"), 10);
const HOST = process.env.HOST || "0.0.0.0";
const PUBLIC_SERVER_URL = normalizeOptionalUrl(process.env.PUBLIC_SERVER_URL || process.env.SERVER_URL || "");
const AGENT_SECRET = process.env.AGENT_SECRET || null;
const JOIN_PASSWORD = process.env.JOIN_PASSWORD || null;
const TRUST_PROXY = process.env.TRUST_PROXY !== "false";
const SESSION_TOKEN_LIFETIME_MINUTES = parseInt(process.env.SESSION_TOKEN_LIFETIME_MINUTES || "1440", 10);
const AGENT_TOKEN_LIFETIME_MINUTES = parseInt(process.env.AGENT_TOKEN_LIFETIME_MINUTES || "1440", 10);
const ALLOWED_ORIGINS = parseOrigins(process.env.ALLOWED_ORIGINS || process.env.CORS_ORIGIN || "*");

// ==================== SIGNALR ====================
const hubProtocol = new MessagePackHubProtocol();
const RECORD_SEPARATOR = String.fromCharCode(0x1e);

// ==================== STATE ====================
const sessions = new Map(); // sessionId -> Session
const agents = new Map(); // agentId -> Agent
const agentTokens = new Map(); // token -> { agentId, expiresAt }
const mobileTokens = new Map(); // token -> { sessionId, expiresAt }
const negotiatedConnections = new Map(); // connectionId -> { hubPath, expiresAt }
const activeConnections = new Map(); // ws -> Connection
const pendingRelays = new Map(); // forwardedInvocationId -> { sourceWs, sourceInvocationId }

// ==================== MODELS ====================
class Session {
  constructor(sessionId) {
    const now = nowIso();
    this.sessionId = sessionId;
    this.pairingCode = generatePairingCode();
    const token = generateToken();
    this.pairingToken = token;
    this.qrPairingToken = token;
    this.joinPasswordHash = JOIN_PASSWORD ? hashText(JOIN_PASSWORD) : null;
    this.status = "pending";
    this.hostname = null;
    this.os = null;
    this.mobileDeviceName = null;
    this.mobilePlatform = null;
    this.mobileClientIp = null;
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
      // Screen frames flow from agent to mobile; mouse and keyboard events
      // flow from mobile to agent. Keeping this separate from terminal traffic
      // prevents a large frame from delaying interactive terminal input.
      screenHub: { agent: null, mobile: null }
    };
  }
}

class Agent {
  constructor(agentId, deviceKey, credential) {
    this.agentId = agentId;
    this.deviceKey = deviceKey;
    this.credential = credential;
    this.sessions = new Set();
  }
}

// ==================== HELPERS ====================
function nowIso() {
  return new Date().toISOString();
}

function generatePairingCode() {
  return Math.random().toString(36).slice(2, 8).toUpperCase();
}

function generateSessionId() {
  return String(Math.floor(100000000 + Math.random() * 900000000));
}

function generateToken() {
  return crypto.randomBytes(32).toString("hex");
}

function hashText(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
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
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const forwardedHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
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

function verifyPassword(session, password) {
  if (!session.joinPasswordHash && !JOIN_PASSWORD) return true;
  const required = session.joinPasswordHash || (JOIN_PASSWORD ? hashText(JOIN_PASSWORD) : null);
  if (!required) return true;
  if (!password) return false;
  return hashText(password) === required;
}

function findSession(idOrCode) {
  if (!idOrCode) return null;
  const raw = String(idOrCode).trim();
  if (sessions.has(raw)) return sessions.get(raw);

  const digits = raw.replace(/\D/g, "");
  if (digits.length >= 6) {
    for (const s of sessions.values()) {
      const sDigits = String(s.sessionId).replace(/\D/g, "");
      if (sDigits === digits || sDigits.slice(0, 9) === digits.slice(0, 9)) {
        return s;
      }
    }
  }

  const upper = raw.toUpperCase();
  for (const s of sessions.values()) {
    if (String(s.pairingCode || "").toUpperCase() === upper) {
      return s;
    }
  }

  return null;
}

function getOrCreateSession(sessionId) {
  const existing = findSession(sessionId);
  if (existing) return existing;
  const created = new Session(sessionId);
  sessions.set(sessionId, created);
  return created;
}

function refreshSessionState(session) {
  const hasAgent = Boolean(session.hubs.agentHub.agent || session.hubs.terminalHub.agent || session.hubs.clipboardHub.agent || session.hubs.filesHub.agent || session.hubs.screenHub.agent);
  const hasMobile = Boolean(session.hubs.terminalHub.mobile || session.hubs.clipboardHub.mobile || session.hubs.filesHub.mobile || session.hubs.screenHub.mobile);
  session.agentConnected = hasAgent;
  session.mobileConnected = hasMobile;
  if (!hasAgent && !hasMobile && session.status !== "closed" && session.status !== "expired") {
    session.status = "pending";
  } else if (hasAgent && hasMobile) {
    session.status = "active";
  } else if (hasAgent) {
    session.status = "agent-connected";
  } else if (hasMobile) {
    session.status = "scanned";
  }
  session.lastActiveAt = nowIso();
}

function setHubConnection(session, hubPath, role, conn) {
  // Remove / prefix if present for hub lookup
  const hubKey = hubPath.startsWith("/") ? hubPath.slice(1) : hubPath;
  if (!session || !session.hubs[hubKey]) return;
  const hub = session.hubs[hubKey];
  hub[role] = conn;
  conn.sessionId = session.sessionId;
  conn.boundHubPath = hubPath;
  conn.role = role;
  if (process.env.DEBUG_PEER_LOOKUP === "1") {
    console.log(`setHubConnection: hubPath=${hubPath}, hubKey=${hubKey}, role=${role}, conn=${connectionLabel(conn)}`);
  }
  refreshSessionState(session);
}

function clearHubConnection(session, hubPath, role, conn) {
  // A connection may close before its first bind invocation.
  if (!session || typeof hubPath !== "string") return;
  // Remove / prefix if present for hub lookup
  const hubKey = hubPath.startsWith("/") ? hubPath.slice(1) : hubPath;
  if (!session.hubs[hubKey]) return;
  const hub = session.hubs[hubKey];
  if (hub[role] === conn) hub[role] = null;
  refreshSessionState(session);
}

function getPeerConnection(session, hubPath, role) {
  if (!session) {
    if (process.env.DEBUG_PEER_LOOKUP === "1") console.log(`getPeerConnection: session is null`);
    return null;
  }
  const peerRole = role === "agent" ? "mobile" : "agent";
  
  // Remove / prefix if present for hub lookup
  const hubKey = hubPath.startsWith("/") ? hubPath.slice(1) : hubPath;
  
  if (process.env.DEBUG_PEER_LOOKUP === "1") {
    console.log(`getPeerConnection: hubPath=${hubPath}, hubKey=${hubKey}, role=${role}, peerRole=${peerRole}`);
    console.log(`  session.hubs keys: ${Object.keys(session.hubs).join(", ")}`);
    console.log(`  session.hubs.agentHub.agent: ${session.hubs.agentHub.agent ? connectionLabel(session.hubs.agentHub.agent) : "null"}`);
    console.log(`  session.hubs.terminalHub: agent=${session.hubs.terminalHub.agent ? connectionLabel(session.hubs.terminalHub.agent) : "null"}, mobile=${session.hubs.terminalHub.mobile ? connectionLabel(session.hubs.terminalHub.mobile) : "null"}`);
    console.log(`  session.hubs.clipboardHub: agent=${session.hubs.clipboardHub.agent ? connectionLabel(session.hubs.clipboardHub.agent) : "null"}, mobile=${session.hubs.clipboardHub.mobile ? connectionLabel(session.hubs.clipboardHub.mobile) : "null"}`);
    console.log(`  session.hubs.filesHub: agent=${session.hubs.filesHub.agent ? connectionLabel(session.hubs.filesHub.agent) : "null"}, mobile=${session.hubs.filesHub.mobile ? connectionLabel(session.hubs.filesHub.mobile) : "null"}`);
  }
  
  // Check the same hub first (most common case)
  if (session.hubs[hubKey]) {
    const sameHubPeer = session.hubs[hubKey][peerRole];
    if (sameHubPeer) {
      if (process.env.DEBUG_PEER_LOOKUP === "1") console.log(`  -> Found in same hub: ${connectionLabel(sameHubPeer)}`);
      return sameHubPeer;
    }
    if (process.env.DEBUG_PEER_LOOKUP === "1") console.log(`  -> No peer in same hub: ${hubKey}.${peerRole} is ${sameHubPeer ? 'connection' : 'null'}`);
  } else {
    if (process.env.DEBUG_PEER_LOOKUP === "1") console.log(`  -> Hub not found: ${hubKey}`);
  }
  
  // If not found in same hub, check all other hubs for the peer
  // This handles cases where mobile connects via clipboardHub/filesHub
  // but relay is happening through terminalHub
  const allHubs = ["terminalHub", "clipboardHub", "filesHub", "screenHub", "agentHub"];
  for (const h of allHubs) {
    if (h !== hubKey && session.hubs[h] && session.hubs[h][peerRole]) {
      if (process.env.DEBUG_PEER_LOOKUP === "1") console.log(`  -> Found in hub ${h}: ${connectionLabel(session.hubs[h][peerRole])}`);
      return session.hubs[h][peerRole];
    }
    if (process.env.DEBUG_PEER_LOOKUP === "1") {
      const exists = session.hubs[h] ? "exists" : "missing";
      const peer = session.hubs[h] ? session.hubs[h][peerRole] : null;
      console.log(`  -> Skipping hub ${h} (${exists}): ${peerRole}=${peer ? 'connection' : 'null'}`);
    }
  }
  
  if (process.env.DEBUG_PEER_LOOKUP === "1") console.log(`  -> No peer found`);
  return null;
}

function connectionLabel(conn) {
  return `${conn.hubPath}:${conn.role}:${conn.connectionId}`;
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
  const completion = { type: 3, invocationId };
  if (error !== undefined && error !== null) completion.error = String(error);
  else if (result !== undefined) completion.result = result;
  sendMessage(ws, completion);
}

function sendInvocation(ws, target, args = [], invocationId) {
  const message = {
    type: 1,
    target,
    arguments: Array.isArray(args) ? args : [args]
  };
  if (invocationId !== undefined && invocationId !== null) message.invocationId = String(invocationId);
  sendMessage(ws, message);
}

function sendClose(ws, error, allowReconnect = false) {
  const message = { type: 7 };
  if (error) message.error = String(error);
  if (allowReconnect) message.allowReconnect = true;
  sendMessage(ws, message);
}

function allocInvocationId() {
  return `${Date.now()}-${++allocInvocationId.seed}`;
}
allocInvocationId.seed = 0;

function extractSessionIdFromMessage(conn, msg) {
  if (msg?.arguments && msg.arguments.length > 0 && typeof msg.arguments[0] === "string") {
    if (process.env.DEBUG_PEER_LOOKUP === "1") {
      console.log(`extractSessionIdFromMessage: got sessionId=${msg.arguments[0]} from message arguments`);
    }
    return msg.arguments[0];
  }
  if (process.env.DEBUG_PEER_LOOKUP === "1") {
    console.log(`extractSessionIdFromMessage: using conn.sessionId=${conn.sessionId}`);
  }
  // If conn.sessionId is null but conn.agentId is set, try to find a session from the agent's sessions
  if (!conn.sessionId && conn.agentId) {
    const agent = agents.get(conn.agentId);
    if (agent && agent.sessions.size > 0) {
      const sessionId = Array.from(agent.sessions)[0];
      if (process.env.DEBUG_PEER_LOOKUP === "1") {
        console.log(`extractSessionIdFromMessage: agent ${conn.agentId} has sessions, using first: ${sessionId}`);
      }
      return sessionId;
    }
    if (process.env.DEBUG_PEER_LOOKUP === "1") {
      console.log(`extractSessionIdFromMessage: agent ${conn.agentId} has no sessions`);
    }
  }
  return conn.sessionId || null;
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

function connectionInfoFromToken(req, hubPath) {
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

function hubPathFromUrl(urlString) {
  try {
    const url = new URL(urlString, "http://localhost");
    const path = url.pathname.replace(/\/+$/, "");
    if (path === "/agentHub") return "/agentHub";
    if (path === "/terminalHub") return "/terminalHub";
    if (path === "/clipboardHub") return "/clipboardHub";
    if (path === "/filesHub") return "/filesHub";
    if (path === "/screenHub") return "/screenHub";
    return null;
  } catch {
    return null;
  }
}

function isRelayHub(hubPath) {
  return hubPath === "/terminalHub" || hubPath === "/clipboardHub" || hubPath === "/filesHub" || hubPath === "/screenHub";
}

function sessionView(session, baseUrl) {
  const agentServerUrl = baseUrl;
  const requiresJoinPassword = Boolean(session.joinPasswordHash || JOIN_PASSWORD);
  return {
    sessionId: session.sessionId,
    agentServerUrl,
    serverUrl: agentServerUrl,
    hostname: session.hostname,
    os: session.os,
    status: session.status,
    requiresJoinPassword,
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
  const agentConn = session.hubs.terminalHub.agent || session.hubs.agentHub.agent;
  if (agentConn && session.mobileConnected) {
    sendInvocation(agentConn.ws, "SessionActivated", [session.sessionId, session.mobileDeviceName, session.mobilePlatform]);
  }
}

function notifyAgentConnected(session) {
  // Check all mobile hubs (terminal, clipboard, files)
  const mobileConn = session.hubs.terminalHub.mobile || 
                     session.hubs.clipboardHub.mobile || 
                     session.hubs.filesHub.mobile ||
                     session.hubs.screenHub.mobile;
  if (mobileConn && session.agentConnected) {
    sendInvocation(mobileConn.ws, "AgentConnected", [session.hostname, session.os]);
  }
}

function notifyMobilePresence(session, present) {
  const agentConn = session.hubs.terminalHub.agent || session.hubs.agentHub.agent;
  if (agentConn) {
    sendInvocation(agentConn.ws, "MobilePresenceChanged", [
      session.sessionId,
      present,
      session.mobileDeviceName,
      session.mobilePlatform,
      false
    ]);
  }
}

function notifySessionDisconnected(session) {
  const mobileConn = session.hubs.terminalHub.mobile;
  if (mobileConn) {
    sendInvocation(mobileConn.ws, "SessionDisconnected", [session.sessionId]);
  }
}

function relayInvocation(sourceConn, message, session, hubPath) {
  // DEBUG: Log when relay invocation is called
  if (process.env.DEBUG_PEER_LOOKUP === "1") {
    console.log(`relayInvocation: hubPath=${hubPath}, sourceRole=${sourceConn.role}, source=${connectionLabel(sourceConn)}`);
    console.log(`  sourceConn.hubPath=${sourceConn.hubPath}, sourceConn.boundHubPath=${sourceConn.boundHubPath}`);
    console.log(`  session.sessionId=${session?.sessionId}, session.status=${session?.status}`);
    console.log(`  session.mobileConnected=${session?.mobileConnected}, session.agentConnected=${session?.agentConnected}`);
  }
  // Hub methods and client callbacks have different names and signatures in
  // the Remote Terminal protocol. Never send a terminal request to agentHub:
  // that connection does not implement terminal, file, or clipboard methods.
  const hub = session.hubs[hubPath.slice(1)];
  const peerConn = hub && hub[sourceConn.role === "mobile" ? "agent" : "mobile"];
  const invocationId = message.invocationId;
  const shouldExpectCompletion = invocationId !== undefined && invocationId !== null;

  if (!peerConn) {
    if (process.env.DEBUG_PEER_LOOKUP === "1") {
      console.log(`relayInvocation: peerConn is null! session status: mobile=${session.mobileConnected}, agent=${session.agentConnected}`);
      console.log(`  session.hubs: terminal=${!!session.hubs.terminalHub.mobile || !!session.hubs.terminalHub.agent}, clipboard=${!!session.hubs.clipboardHub.mobile || !!session.hubs.clipboardHub.agent}, files=${!!session.hubs.filesHub.mobile || !!session.hubs.filesHub.agent}, agentHub=${!!session.hubs.agentHub.agent}`);
    }
    if (shouldExpectCompletion) {
      sendCompletion(sourceConn.ws, invocationId, undefined, "Peer is not connected");
    }
    return;
  }

  const mobileMethods = {
    SendCommand: "OnCommand", SendInput: "OnInput", ResizeTerminal: "OnResize",
    ConfigureWindowsShell: "ConfigureWindowsShell",
    RequestSystemUsage: "OnRequestSystemUsage", RequestSystemUsageSharing: "OnRequestSystemUsageSharing",
    RequestTerminalScrollback: "OnRequestTerminalScrollback", RequestTerminalDefaultPath: "OnRequestTerminalDefaultPath",
    RequestProgramList: "OnListPrograms", RequestStartProgram: "OnStartProgram", RequestStopProgram: "OnStopProgram",
    RequestListDirectory: "OnListDirectory", RequestFileDownload: "OnDownloadFile",
    BeginFileUpload: "OnBeginFileUpload", UploadFileChunk: "OnUploadFileChunk",
    RequestCompleteFileUpload: "OnCompleteFileUpload", RequestDeleteRemoteFiles: "OnDeleteRemoteFiles",
    SendMobileClipboard: "MobileClipboard", RequestDesktopClipboard: "OnRequestDesktopClipboard",
    StartScreenShare: "OnStartScreenShare", StopScreenShare: "OnStopScreenShare",
    SendMouseEvent: "OnMouseEvent", SendKeyboardEvent: "OnKeyboardEvent",
    SetScreenQuality: "OnSetScreenQuality"
  };
  const agentMethods = {
    StreamOutput: "ReceiveOutput", ReportSystemUsage: "ReceiveSystemUsage",
    ReportSystemUsageSharing: "ReceiveSystemUsageSharing", ReportProgramList: "ProgramListResult",
    ReportProgramAction: "ProgramActionResult", ReportDirectoryListing: "DirectoryListResult",
    ReportFileOperationResult: "FileOperationResult", SendDesktopClipboard: "DesktopClipboard",
    ScreenShareStarted: "ScreenShareStarted", ScreenShareStopped: "ScreenShareStopped",
    ScreenShareError: "ScreenShareError", ScreenMetrics: "ScreenMetrics",
    ScreenFrame: "ReceiveScreenFrame"
  };
  const target = (sourceConn.role === "mobile" ? mobileMethods : agentMethods)[message.target];
  if (!target) {
    if (shouldExpectCompletion) sendCompletion(sourceConn.ws, invocationId, undefined, `Unknown hub method '${message.target}'`);
    return;
  }
  const args = message.arguments || [];
  // Desktop callbacks expect the session ID; phone callbacks already belong
  // to a session and expect only the remaining values.
  sendInvocation(peerConn.ws, target, sourceConn.role === "agent" ? args.slice(1) : args);
  if (shouldExpectCompletion) sendCompletion(sourceConn.ws, invocationId, null);
}

function handleRelayCompletion(message, sourceConn) {
  const pending = pendingRelays.get(message.invocationId);
  if (!pending) return false;
  pendingRelays.delete(message.invocationId);
  const sourceConnection = activeConnections.get(pending.sourceWs);
  if (sourceConnection?.pendingRelayIds) {
    sourceConnection.pendingRelayIds.delete(message.invocationId);
  }
  const completion = { type: 3, invocationId: pending.sourceInvocationId };
  if (message.error !== undefined && message.error !== null) completion.error = message.error;
  else if (message.result !== undefined) completion.result = message.result;
  sendMessage(pending.sourceWs, completion);
  return true;
}

function setSessionFromMessage(session, conn, hubPath, role, message) {
  if (session) {
    setHubConnection(session, hubPath, role, conn);
    session.lastActiveAt = nowIso();
    if (role === "mobile") {
      session.mobileClientIp = conn.remoteAddress;
    }
  }
  return session;
}

function handleAgentHubInvocation(conn, message) {
  const method = message.target;
  const invocationId = message.invocationId;
  const sessionId = extractSessionIdFromMessage(conn, message);
  const session = sessionId ? sessions.get(sessionId) : null;
  if (!session || session.agentId !== conn.agentId || session.status === "closed") {
    if (invocationId != null) sendCompletion(conn.ws, invocationId, undefined, "Unauthorized session");
    return;
  }
  if (session) {
    setHubConnection(session, "/agentHub", "agent", conn);
  }

  switch (method) {
    case "RegisterAgent": {
      const [sid, hostname, platform, joinPassword] = message.arguments || [];
      const regSession = session;
      const suppliedJoinPassword = typeof joinPassword === "string" ? joinPassword.trim() : "";
      if (suppliedJoinPassword) {
        regSession.joinPasswordHash = hashText(suppliedJoinPassword);
      } else if (joinPassword === "") {
        regSession.joinPasswordHash = null;
      }
      if (!verifyPassword(regSession, suppliedJoinPassword)) {
        sendCompletion(conn.ws, invocationId, undefined, "Invalid join password");
        return;
      }

      regSession.hostname = hostname || regSession.hostname || null;
      regSession.os = platform || regSession.os || null;
      regSession.agentId = conn.agentId || regSession.agentId;
      setHubConnection(regSession, "/agentHub", "agent", conn);
      const agent = conn.agentId ? agents.get(conn.agentId) : null;
      if (agent) agent.sessions.add(regSession.sessionId);
      refreshSessionState(regSession);
      sendCompletion(conn.ws, invocationId, {
        pairingCode: regSession.pairingCode,
        pairingToken: regSession.pairingToken,
        qrPairingToken: regSession.qrPairingToken,
        sessionId: regSession.sessionId
      });
      notifyAgentConnected(regSession);
      return;
    }

    case "HeartbeatAgent": {
      if (session) {
        session.lastAgentHeartbeatAt = nowIso();
        refreshSessionState(session);
      }
      sendCompletion(conn.ws, invocationId, null);
      return;
    }

    case "DisconnectSession":
    case "LeaveSession": {
      if (session) {
        session.status = "closed";
        clearHubConnection(session, "/agentHub", "agent", conn);
        clearHubConnection(session, "/terminalHub", "agent", conn);
        clearHubConnection(session, "/clipboardHub", "agent", conn);
        clearHubConnection(session, "/filesHub", "agent", conn);
        clearHubConnection(session, "/screenHub", "agent", conn);
        notifySessionDisconnected(session);
      }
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

  if (session.status === "closed" || (conn.role === "mobile"
    ? mobileTokens.get(conn.token)?.sessionId !== session.sessionId
    : session.agentId !== conn.agentId)) {
    completeLocally("Unauthorized session");
    return;
  }

  setHubConnection(session, hubPath, conn.role, conn);

  if (process.env.DEBUG_PEER_LOOKUP === "1") {
    console.log(`handleRelayHubInvocation: method=${method}, hubPath=${hubPath}, role=${conn.role}, sessionId=${sessionId}`);
    console.log(`  session.hubs before relay: terminal=${!!session.hubs.terminalHub.mobile || !!session.hubs.terminalHub.agent}, clipboard=${!!session.hubs.clipboardHub.mobile || !!session.hubs.clipboardHub.agent}, files=${!!session.hubs.filesHub.mobile || !!session.hubs.filesHub.agent}, agentHub=${!!session.hubs.agentHub.agent}`);
  }

  if (conn.role === "mobile") {
    session.mobileDeviceName = session.mobileDeviceName || null;
    session.mobilePlatform = session.mobilePlatform || null;
    session.lastMobileHeartbeatAt = nowIso();
  }

  switch (method) {
    case "BindAgentChannel": {
      if (conn.role !== "agent") {
        completeLocally("Only the agent can bind this channel");
        return;
      }
      refreshSessionState(session);
      notifyAgentConnected(session);
      completeLocally();
      return;
    }

    case "ActivateSession":
    case "BindMobileChannel": {
      if (conn.role !== "mobile") {
        completeLocally("Only the mobile client can activate this session");
        return;
      }
      session.mobileDeviceName = message.arguments?.[1] ?? session.mobileDeviceName;
      session.mobilePlatform = message.arguments?.[2] ?? session.mobilePlatform;
      session.mobileClientIp = conn.remoteAddress;
      refreshSessionState(session);
      notifySessionActivated(session);
      notifyAgentConnected(session);
      notifyMobilePresence(session, true);
      completeLocally();
      return;
    }

    case "HeartbeatMobile": {
      if (conn.role !== "mobile") {
        completeLocally("Only the mobile client can send this heartbeat");
        return;
      }
      session.lastMobileHeartbeatAt = nowIso();
      refreshSessionState(session);
      completeLocally();
      return;
    }

    case "DisconnectSession":
    case "LeaveSession": {
      if (conn.role === "mobile") {
        clearHubConnection(session, hubPath, "mobile", conn);
        notifyMobilePresence(session, false);
      }
      if (conn.role === "agent") {
        clearHubConnection(session, hubPath, "agent", conn);
        notifySessionDisconnected(session);
      }
      refreshSessionState(session);
      completeLocally();
      return;
    }

    case "ReportShellCommandRunning": {
      session.lastActiveAt = nowIso();
      completeLocally();
      return;
    }

    default:
      break;
  }

  relayInvocation(conn, message, session, hubPath);
}

function handleInvocation(conn, message) {
  if (conn.hubPath === "/agentHub") {
    return handleAgentHubInvocation(conn, message);
  }
  if (isRelayHub(conn.hubPath)) {
    return handleRelayHubInvocation(conn, message, conn.hubPath);
  }
}

function handleHubMessage(conn, message) {
  switch (message.type) {
    case 1:
      return handleInvocation(conn, message);
    case 2:
    case 3:
      return handleRelayCompletion(message, conn);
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
  negotiatedConnections.delete(conn.connectionId);
  if (conn.pendingRelayIds) {
    for (const forwardedId of conn.pendingRelayIds) {
      pendingRelays.delete(forwardedId);
    }
  }

  if (!conn.sessionId) return;
  const session = sessions.get(conn.sessionId);
  if (!session) return;

  clearHubConnection(session, conn.boundHubPath, conn.role, conn);

  if (conn.boundHubPath === "/terminalHub" && conn.role === "agent") {
    notifySessionDisconnected(session);
  }
  if (conn.boundHubPath === "/terminalHub" && conn.role === "mobile") {
    notifyMobilePresence(session, false);
  }

  refreshSessionState(session);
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

  const agentId = uuidv4();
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
  const session = getOrCreateSession(sessionId);
  const agent = agents.get(agentId);
  if (agent) agent.sessions.add(sessionId);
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

  session.status = "closed";
  session.lastActiveAt = nowIso();
  notifySessionDisconnected(session);
  clearHubConnection(session, "/terminalHub", "agent", session.hubs.terminalHub.agent);
  clearHubConnection(session, "/terminalHub", "mobile", session.hubs.terminalHub.mobile);
  clearHubConnection(session, "/clipboardHub", "agent", session.hubs.clipboardHub.agent);
  clearHubConnection(session, "/clipboardHub", "mobile", session.hubs.clipboardHub.mobile);
  clearHubConnection(session, "/filesHub", "agent", session.hubs.filesHub.agent);
  clearHubConnection(session, "/filesHub", "mobile", session.hubs.filesHub.mobile);
  clearHubConnection(session, "/screenHub", "agent", session.hubs.screenHub.agent);
  clearHubConnection(session, "/screenHub", "mobile", session.hubs.screenHub.mobile);
  clearHubConnection(session, "/agentHub", "agent", session.hubs.agentHub.agent);
  refreshSessionState(session);

  return res.json({ ok: true });
});

// Session status
app.get("/api/session/:sessionId/status", (req, res) => {
  const session = findSession(req.params.sessionId);
  if (!session) return res.status(404).json({ error: "Session not found" });
  return res.json({
    ...sessionView(session, getPublicUrl(req)),
    alive: true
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
    alive: true,
    isAgentConnected: Boolean(session.agentConnected),
    isMobileConnected: Boolean(session.mobileConnected),
    mobileDeviceInfo: session.mobileDeviceName,
    mobileClientIp: session.mobileClientIp,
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

  const token = createMobileToken(session.sessionId);
  session.sessionToken = token.token;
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
  const { deviceName, platform, joinPassword, qrPairingToken } = req.body || {};
  if (session.status === "closed" || session.status === "expired") {
    return res.status(403).json({ error: "Session is closed" });
  }
  
  // QR pairing with valid qrPairingToken bypasses password check.
  // Desktop puts pairingToken into the QR code; mobile sends it as qrPairingToken.
  const hasValidQrToken = Boolean(
    qrPairingToken && (
      (session.qrPairingToken && qrPairingToken === session.qrPairingToken) ||
      (session.pairingToken && qrPairingToken === session.pairingToken)
    )
  );

  if (qrPairingToken && !hasValidQrToken) {
    return res.status(400).json({ error: "Invalid pairing token" });
  }

  if (!hasValidQrToken) {
    const passwordRequired = Boolean(session.joinPasswordHash || JOIN_PASSWORD);
    if (!passwordRequired || !verifyPassword(session, joinPassword)) {
      return res.status(403).json({ error: "Invalid join password" });
    }
  }

  const token = createMobileToken(session.sessionId);
  session.sessionToken = token.token;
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
  if (!sessionId || (sessionId !== session.sessionId && sessionId !== req.params.sessionId)) {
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

for (const hubPath of ["/agentHub", "/terminalHub", "/clipboardHub", "/filesHub", "/screenHub"]) {
  app.post(`${hubPath}/negotiate`, (req, res) => {
    const tokenInfo = connectionInfoFromToken(req, hubPath);
    if (process.env.DEBUG_PEER_LOOKUP === "1") {
      console.log(`Negotiate: hubPath=${hubPath}, tokenKind=${tokenInfo.kind}, sessionId=${tokenInfo.sessionId}`);
    }
    if (tokenInfo.kind !== "agent" && tokenInfo.kind !== "mobile") {
      if (process.env.DEBUG_PEER_LOOKUP === "1") {
        console.log(`Negotiate rejected: invalid token kind ${tokenInfo.kind}`);
      }
      return res.status(401).json({ error: "Unauthorized" });
    }
    const connectionId = uuidv4();
    negotiatedConnections.set(connectionId, {
      hubPath,
      expiresAt: Date.now() + 5 * 60 * 1000
    });
    if (process.env.DEBUG_PEER_LOOKUP === "1") {
      console.log(`Negotiate success: connectionId=${connectionId}, hubPath=${hubPath}`);
    }
    return res.json(negotiatePayload(connectionId));
  });
}

// ==================== WEBSOCKET / SIGNALR ====================
function createWebSocketServer() {
  return new WebSocketServer({ noServer: true, maxPayload: 100 * 1024 * 1024 });
}

function isHubPath(pathname) {
  return ["/agentHub", "/terminalHub", "/clipboardHub", "/filesHub", "/screenHub"].includes(pathname);
}

function setupWebSocket(server) {
  const wss = createWebSocketServer();

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const hubPath = url.pathname.replace(/\/+$/, "");
    if (process.env.DEBUG_PEER_LOOKUP === "1") {
      console.log(`WebSocket upgrade: hubPath=${hubPath}, isHubPath=${isHubPath(hubPath)}`);
    }
    if (!isHubPath(hubPath)) {
      if (process.env.DEBUG_PEER_LOOKUP === "1") {
        console.log(`WebSocket upgrade rejected: hubPath=${hubPath} is not a valid hub path`);
      }
      socket.destroy();
      return;
    }

    const connectionId = String(url.searchParams.get("id") || uuidv4());
    if (process.env.DEBUG_PEER_LOOKUP === "1") {
      console.log(`WebSocket negotiate: connectionId=${connectionId}, hubPath=${hubPath}`);
    }
    negotiatedConnections.set(connectionId, {
      hubPath,
      expiresAt: Date.now() + 5 * 60 * 1000
    });

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req, { hubPath, connectionId });
    });
  });

  wss.on("connection", (ws, req, upgradeInfo) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const hubPath = upgradeInfo?.hubPath || url.pathname.replace(/\/+$/, "");
    const connectionId = upgradeInfo?.connectionId || String(url.searchParams.get("id") || uuidv4());
    const tokenInfo = connectionInfoFromToken(req, hubPath);
    const conn = {
      ws,
      hubPath,
      connectionId,
      role: tokenInfo.kind === "mobile" ? "mobile" : "agent",
      tokenKind: tokenInfo.kind,
      token: tokenInfo.token,
      sessionId: tokenInfo.sessionId || null,
      agentId: tokenInfo.agentId || null,
      boundHubPath: null,
      handshakeDone: false,
      remoteAddress: req.socket.remoteAddress,
      pendingRelayIds: new Set()
    };

    // Do not permit a client to bypass SignalR negotiation by opening a hub
    // directly without its bearer/access_token.  Apart from being unsafe, it
    // makes an anonymous connection look like an agent and produces confusing
    // pairing failures.
    if (tokenInfo.kind !== "agent" && tokenInfo.kind !== "mobile") {
      sendClose(ws, "Unauthorized");
      ws.close();
      return;
    }

    if (hubPath === "/agentHub" && conn.role !== "agent") {
      sendClose(ws, "Unauthorized");
      ws.close();
      return;
    }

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

    ws.on("close", () => {
      cleanupConnection(conn);
      activeConnections.delete(ws);
    });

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

  server.listen(PORT, HOST, () => {
    const protocol = USE_HTTPS ? "https" : "http";
    console.log(`Remote Terminal self-hosted server running at ${protocol}://${HOST}:${PORT}`);
    console.log(`Health check: ${protocol}://${HOST}:${PORT}/health`);
    console.log(`Hub endpoints: ${protocol}://${HOST}:${PORT}/agentHub, /terminalHub, /clipboardHub, /filesHub, /screenHub`);
    if (PUBLIC_SERVER_URL) console.log(`Public server URL: ${PUBLIC_SERVER_URL}`);
    if (AGENT_SECRET) console.log("Agent secret: enabled");
    if (JOIN_PASSWORD) console.log("Join password: enabled");
  });

  return server;
}

setInterval(() => {
  const now = Date.now();

  for (const [token, record] of agentTokens.entries()) {
    if (record.expiresAt < now) agentTokens.delete(token);
  }
  for (const [token, record] of mobileTokens.entries()) {
    if (record.expiresAt < now) mobileTokens.delete(token);
  }
  for (const [connectionId, record] of negotiatedConnections.entries()) {
    if (record.expiresAt < now) negotiatedConnections.delete(connectionId);
  }
  for (const [sessionId, session] of sessions.entries()) {
    if (!session.agentConnected && !session.mobileConnected && now - new Date(session.createdAt).getTime() > 24 * 60 * 60 * 1000) {
      sessions.delete(sessionId);
    }
  }
}, 60 * 60 * 1000);

startServer();
