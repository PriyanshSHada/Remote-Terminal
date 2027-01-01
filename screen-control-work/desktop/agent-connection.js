"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.AgentConnection = void 0;
const signalr_1 = require("@microsoft/signalr");
const signalr_protocol_msgpack_1 = require("@microsoft/signalr-protocol-msgpack");
const hub_payload_1 = require("./hub-payload");
const hub_paths_1 = require("./hub-paths");
const node_os_1 = require("node:os");
const network_speed_1 = require("../network/network-speed");
const { createScreenShareController } = require("./screen-share");
const backend_fetch_1 = require("../network/backend-fetch");
class AgentConnection {
    static DefaultRequestTimeoutMs = 12_000;
    static HeartbeatIntervalActiveMs = 10_000;
    /** Tray/waiting: one hub + infrequent heartbeat (presence lease is minutes on the server). */
    static HeartbeatIntervalIdleMs = 45_000;
    static HubRecoveryDebounceMs = 2_000;
    config;
    getDeviceKey;
    options;
    agentHub;
    terminalHub;
    clipboardHub;
    filesHub;
    screenHub;
    screenShare;
    screenHubStarting = false;
    agentAccessToken = "";
    agentTokenExpiresAt = 0;
    heartbeatTimer = null;
    heartbeatSessionId = null;
    hubRecoveryTimer = null;
    hubRecoveryInFlight = false;
    heartbeatFailStreak = 0;
    fullReconnectTimer = null;
    /** Bumped on intentional hub recycle so stale onclose handlers do not trigger reconnect. */
    hubEpoch = 0;
    /** Serializes bootstrap/token refresh when multiple hubs negotiate in parallel. */
    authenticationFlight = null;
    /** Serializes PTY output hub invokes so fast streams do not stack unbounded in flight. */
    /**
     * SignalR invokes handlers without waiting on async work; without this, upload chunks can run in parallel
     * and corrupt the file. Completion must also wait until all chunk writes have finished.
     */
    uploadChunkQueues = new Map();
    /** HTTP upload: desktop must finish preparing the temp file before complete can run. */
    httpUploadBeginByTransfer = new Map();
    /** Terminal/clipboard/files hubs — only while a phone session is active. */
    sessionHubsActive = false;
    /** Serializes mobile-presence start/stop callbacks so SignalR is never stopped mid-start. */
    sessionHubLifecycle = Promise.resolve();
    constructor(options) {
        this.config = options.config;
        this.getDeviceKey = options.getDeviceKey;
        this.options = options;
        this.agentHub = this.createHub(hub_paths_1.HUB_PATHS.agent);
        this.terminalHub = this.createHub(hub_paths_1.HUB_PATHS.terminal);
        this.clipboardHub = this.createHub(hub_paths_1.HUB_PATHS.clipboard);
        this.filesHub = this.createHub(hub_paths_1.HUB_PATHS.files);
        this.attachHandlers();
    }
    createHub(path) {
        const connection = new signalr_1.HubConnectionBuilder()
            .withUrl(`${this.config.backendUrl}${path}`, {
            accessTokenFactory: async () => {
                await this.ensureAuthenticated();
                return this.agentAccessToken;
            },
            skipNegotiation: true,
            transport: signalr_1.HttpTransportType.WebSockets
        })
            .withHubProtocol(new signalr_protocol_msgpack_1.MessagePackHubProtocol())
            .withAutomaticReconnect([0, 2_000, 5_000, 10_000, 30_000, 60_000, 120_000])
            .configureLogging(signalr_1.LogLevel.Information)
            .build();
        connection.keepAliveIntervalInMilliseconds = 10_000;
        connection.serverTimeoutInMilliseconds = 35_000;
        return connection;
    }
    attachHandlers() {
        this.agentHub.on("SessionActivated", (sessionId, deviceInfo, mobileClientIp) => {
            void Promise.resolve(this.options.onSessionActivated(sessionId, deviceInfo, mobileClientIp ?? null)).catch((error) => {
                console.error("SessionActivated handler failed", error);
            });
        });
        this.agentHub.on("SessionDisconnected", (sessionId) => {
            void Promise.resolve(this.options.onSessionDisconnected(sessionId)).catch((error) => {
                console.error("SessionDisconnected handler failed", error);
            });
        });
        this.agentHub.on("MobilePresenceChanged", (sessionId, connected, deviceInfo, _mobileClientIp, keepShellsAlive) => {
            void Promise.resolve(this.options.onMobilePresenceChanged?.(sessionId, connected, deviceInfo, keepShellsAlive)).catch((error) => {
                console.error("MobilePresenceChanged handler failed", error);
            });
        });
        this.agentHub.on("ShellCommandRunningChanged", (sessionId, running) => {
            void Promise.resolve(this.options.onShellCommandRunningChanged?.(sessionId, running)).catch((error) => {
                console.error("ShellCommandRunningChanged handler failed", error);
            });
        });
        this.agentHub.on("QRExpired", (sessionId) => {
            void Promise.resolve(this.options.onQrExpired(sessionId)).catch((error) => {
                console.error("QRExpired handler failed", error);
            });
        });
        this.terminalHub.on("OnCommand", (sessionId, command) => {
            network_speed_1.networkMonitor.trackReceived(command ? Buffer.byteLength(command) : 0);
            void Promise.resolve(this.options.onCommand(sessionId, command)).catch((error) => {
                console.error("OnCommand handler failed", error);
            });
        });
        this.terminalHub.on("OnInput", (sessionId, data) => {
            network_speed_1.networkMonitor.trackReceived(data ? Buffer.byteLength(data) : 0);
            void Promise.resolve(this.options.onInput?.(sessionId, data)).catch((error) => {
                console.error("OnInput handler failed", error);
            });
        });
        this.terminalHub.on("OnResize", (sessionId, cols, rows) => {
            this.options.onResize(sessionId, cols, rows);
        });
        this.terminalHub.on("ConfigureWindowsShell", (sessionId, shellKind) => {
            void Promise.resolve(this.options.onConfigureWindowsShell?.(sessionId, shellKind)).catch((error) => {
                console.error("ConfigureWindowsShell handler failed", error);
            });
        });
        this.terminalHub.on("OnRequestSystemUsage", (sessionId) => {
            void Promise.resolve(this.options.onRequestSystemUsage?.(sessionId)).catch((error) => {
                console.error("OnRequestSystemUsage handler failed", error);
            });
        });
        this.terminalHub.on("OnRequestSystemUsageSharing", (sessionId) => {
            void Promise.resolve(this.options.onRequestSystemUsageSharing?.(sessionId)).catch((error) => {
                console.error("OnRequestSystemUsageSharing handler failed", error);
            });
        });
        this.terminalHub.on("OnRequestTerminalDefaultPath", (sessionId) => {
            void Promise.resolve(this.options.onRequestTerminalDefaultPath?.(sessionId)).catch((error) => {
                console.error("OnRequestTerminalDefaultPath handler failed", error);
            });
        });
        this.terminalHub.on("OnRequestTerminalScrollback", (sessionId) => {
            void Promise.resolve(this.options.onRequestTerminalScrollback?.(sessionId)).catch((error) => {
                console.error("OnRequestTerminalScrollback handler failed", error);
            });
        });
        this.terminalHub.on("OnListPrograms", (sessionId, requestId, skip, take, forceRescan) => {
            void Promise.resolve(this.options.onListPrograms?.(sessionId, requestId, skip, take, forceRescan === true)).catch((error) => {
                console.error("OnListPrograms handler failed", error);
            });
        });
        this.terminalHub.on("OnStartProgram", (sessionId, requestId, programId) => {
            void Promise.resolve(this.options.onStartProgram?.(sessionId, requestId, programId)).catch((error) => {
                console.error("OnStartProgram handler failed", error);
            });
        });
        this.terminalHub.on("OnStopProgram", (sessionId, requestId, programId) => {
            void Promise.resolve(this.options.onStopProgram?.(sessionId, requestId, programId)).catch((error) => {
                console.error("OnStopProgram handler failed", error);
            });
        });
        this.clipboardHub.on("MobileClipboard", (sessionId, text) => {
            void Promise.resolve(this.options.onMobileClipboard?.(sessionId, text)).catch((error) => {
                console.error("MobileClipboard handler failed", error);
            });
        });
        this.clipboardHub.on("OnRequestDesktopClipboard", (sessionId) => {
            void Promise.resolve(this.options.onRequestDesktopClipboard?.(sessionId)).catch((error) => {
                console.error("OnRequestDesktopClipboard handler failed", error);
            });
        });
        const listDirHandler = (sessionId, requestId, path) => {
            void Promise.resolve(this.options.onListDirectory?.(sessionId, requestId, path)).catch((error) => {
                console.error("OnListDirectory handler failed", error);
            });
        };
        this.filesHub.on("OnListDirectory", listDirHandler);
        this.filesHub.on("onListDirectory", listDirHandler);
        const downloadHandler = (sessionId, transferId, path, maxBytes, chunkBytes) => {
            void Promise.resolve(this.options.onDownloadFile?.(sessionId, transferId, path, maxBytes, chunkBytes)).catch((error) => {
                console.error("OnDownloadFile handler failed", error);
            });
        };
        this.filesHub.on("OnDownloadFile", downloadHandler);
        this.filesHub.on("onDownloadFile", downloadHandler);
        const httpDownloadHandler = (sessionId, transferId, path, maxBytes, chunkBytes) => {
            void Promise.resolve(this.options.onHttpDownloadFile?.(sessionId, transferId, path, maxBytes, chunkBytes)).catch((error) => {
                console.error("OnHttpDownloadFile handler failed", error);
            });
        };
        this.filesHub.on("OnHttpDownloadFile", httpDownloadHandler);
        this.filesHub.on("onHttpDownloadFile", httpDownloadHandler);
        this.filesHub.on("OnBeginFileUpload", (sessionId, transferId, path, totalSize) => {
            const beginWork = Promise.resolve(this.options.onBeginFileUpload?.(sessionId, transferId, path, totalSize)).catch((error) => {
                console.error("OnBeginFileUpload handler failed", error);
            });
            this.httpUploadBeginByTransfer.set(transferId, beginWork);
            void beginWork.finally(() => {
                if (this.httpUploadBeginByTransfer.get(transferId) === beginWork) {
                    this.httpUploadBeginByTransfer.delete(transferId);
                }
            });
        });
        this.filesHub.on("OnUploadFileChunk", (sessionId, transferId, offset, data) => {
            void Promise.resolve(this.options.onUploadFileChunk?.(sessionId, transferId, offset, data)).catch((error) => {
                console.error("OnUploadFileChunk handler failed", error);
            });
        });
        this.filesHub.on("OnCompleteFileUpload", (sessionId, requestId, transferId) => {
            void (async () => {
                const beginWork = this.httpUploadBeginByTransfer.get(transferId);
                if (beginWork) {
                    await Promise.race([
                        beginWork,
                        new Promise((resolve) => setTimeout(resolve, 30_000))
                    ]);
                }
                await Promise.resolve(this.options.onCompleteFileUpload?.(sessionId, requestId, transferId));
            })().catch(async (error) => {
                console.error("OnCompleteFileUpload handler failed", error);
                try {
                    await this.reportFileOperationResult(sessionId, requestId, {
                        success: false,
                        errorMessage: error instanceof Error ? error.message : "Upload finalize failed on the desktop."
                    });
                }
                catch (reportError) {
                    console.error("reportFileOperationResult failed after OnComplete error", reportError);
                }
            });
        });
        this.filesHub.on("OnDeleteRemoteFiles", (sessionId, requestId, paths) => {
            void Promise.resolve(this.options.onDeleteRemoteFiles?.(sessionId, requestId, paths ?? [])).catch((error) => {
                console.error("OnDeleteRemoteFiles handler failed", error);
            });
        });
        const epoch = this.hubEpoch;
        for (const hub of [this.agentHub, this.terminalHub, this.clipboardHub, this.filesHub]) {
            hub.onreconnecting(() => {
                if (hub === this.agentHub) {
                    this.pauseAgentHeartbeat();
                    this.options.onConnectionStateChanged(false);
                }
                return Promise.resolve();
            });
            hub.onreconnected(() => {
                if (this.isAgentHubConnected()) {
                    this.options.onConnectionStateChanged(true);
                }
                this.scheduleHubRecovery();
                return Promise.resolve();
            });
            hub.onclose(() => {
                if (epoch !== this.hubEpoch) {
                    return Promise.resolve();
                }
                if (hub === this.agentHub) {
                    this.stopAgentHeartbeat();
                    this.options.onConnectionStateChanged(false);
                    this.scheduleFullReconnectAfterClose();
                }
                else {
                    this.scheduleHubRecovery();
                }
                return Promise.resolve();
            });
        }
    }
    /** True when the primary agent registration hub is connected. */
    isAgentHubConnected() {
        return this.agentHub.state === signalr_1.HubConnectionState.Connected;
    }
    /** True when every agent hub socket is in the Connected state. */
    areHubsConnected() {
        return this.allHubs().every((hub) => hub.state === signalr_1.HubConnectionState.Connected);
    }
    isSessionHubsActive() {
        return this.sessionHubsActive;
    }
    /**
     * Re-binds terminal/clipboard/files after a transient drop without treating it as a full outage.
     */
    async ensureAuxiliaryHubsReady() {
        if (!this.sessionHubsActive ||
            !this.isAgentHubConnected() ||
            this.areHubsConnected() ||
            !this.heartbeatSessionId) {
            return;
        }
        await this.recoverHubsAfterReconnect();
    }
    scheduleFullReconnectAfterClose() {
        if (this.fullReconnectTimer) {
            clearTimeout(this.fullReconnectTimer);
        }
        this.fullReconnectTimer = setTimeout(() => {
            this.fullReconnectTimer = null;
            if (this.areHubsConnected()) {
                return;
            }
            void this.reconnect().catch((error) => {
                console.error("Full hub reconnect after onclose failed", error);
            });
        }, 3_000);
    }
    scheduleHubRecovery() {
        if (this.hubRecoveryTimer) {
            clearTimeout(this.hubRecoveryTimer);
        }
        this.hubRecoveryTimer = setTimeout(() => {
            this.hubRecoveryTimer = null;
            void this.recoverHubsAfterReconnect().catch((error) => {
                console.error("Hub recovery after reconnect failed", error);
            });
        }, AgentConnection.HubRecoveryDebounceMs);
    }
    async recoverHubsAfterReconnect() {
        if (this.hubRecoveryInFlight || !this.heartbeatSessionId) {
            return;
        }
        this.hubRecoveryInFlight = true;
        try {
            await this.ensureAuthenticated();
            await this.startAllHubs();
            const sessionId = this.heartbeatSessionId;
            await Promise.all([
                this.terminalHub.invoke("BindAgentChannel", sessionId),
                this.clipboardHub.invoke("BindAgentChannel", sessionId),
                this.filesHub.invoke("BindAgentChannel", sessionId)
            ]);
            void this.startScreenHub(sessionId);
            this.startAgentHeartbeat(sessionId);
            await Promise.resolve(this.options.onHubReconnected?.());
        }
        finally {
            this.hubRecoveryInFlight = false;
        }
    }
    allHubs() {
        return [this.agentHub, this.terminalHub, this.clipboardHub, this.filesHub];
    }
    async startAllHubs() {
        await Promise.all(this.allHubs().map((hub) => this.startHubIfNeeded(hub)));
    }
    async stopAllHubs() {
        await this.stopScreenHub();
        await Promise.all(this.allHubs().map((hub) => hub.stop().catch(() => undefined)));
    }
    async startHubIfNeeded(hub) {
        if (hub.state === signalr_1.HubConnectionState.Connected) {
            return;
        }
        if (hub.state === signalr_1.HubConnectionState.Connecting || hub.state === signalr_1.HubConnectionState.Reconnecting) {
            return;
        }
        await hub.start();
    }
    recreateHubs() {
        this.agentHub = this.createHub(hub_paths_1.HUB_PATHS.agent);
        this.terminalHub = this.createHub(hub_paths_1.HUB_PATHS.terminal);
        this.clipboardHub = this.createHub(hub_paths_1.HUB_PATHS.clipboard);
        this.filesHub = this.createHub(hub_paths_1.HUB_PATHS.files);
        this.attachHandlers();
    }
    cancelPendingRecovery() {
        if (this.fullReconnectTimer) {
            clearTimeout(this.fullReconnectTimer);
            this.fullReconnectTimer = null;
        }
        if (this.hubRecoveryTimer) {
            clearTimeout(this.hubRecoveryTimer);
            this.hubRecoveryTimer = null;
        }
    }
    enqueueSerializedUploadWork(transferId, run) {
        const prev = this.uploadChunkQueues.get(transferId) ?? Promise.resolve();
        const next = prev.then(run).catch((error) => {
            console.error("Serialized upload step failed", error);
        });
        this.uploadChunkQueues.set(transferId, next);
        void next.finally(() => {
            if (this.uploadChunkQueues.get(transferId) === next) {
                this.uploadChunkQueues.delete(transferId);
            }
        });
    }
    /**
     * Lightweight reachability check for the API (no auth). Used for connectivity recovery.
     * Prefer `/health/live` (process up) over `/health` (may return 503 when Redis/Postgres checks fail).
     */
    async probeHealth(timeoutMs = 5_000) {
        const base = this.config.backendUrl.replace(/\/$/, "");
        const paths = ["/health/live", "/health", "/health/ready"];
        for (const path of paths) {
            try {
                const response = await this.fetchWithTimeout(`${base}${path}`, { method: "GET" }, timeoutMs);
                if (response.ok) {
                    return true;
                }
            }
            catch {
                // try next endpoint
            }
        }
        try {
            const response = await this.fetchWithTimeout(`${base}/swagger/v1/swagger.json`, {
                method: "GET"
            }, timeoutMs);
            return response.ok;
        }
        catch {
            return false;
        }
    }
    async connect(options) {
        await this.ensureAuthenticated();
        if (options?.requireAllHubs) {
            if (!this.areHubsConnected()) {
                await this.startAllHubs();
                await this.waitUntilAllHubsConnected();
            }
        }
        else if (!this.isAgentHubConnected()) {
            await this.startHubIfNeeded(this.agentHub);
        }
        this.options.onConnectionStateChanged(this.isAgentHubConnected());
    }
    /** Starts terminal/clipboard/files hubs when a phone connects. */
    async activateSessionHubs(sessionId) {
        const activation = this.sessionHubLifecycle.then(async () => {
            if (this.sessionHubsActive && this.heartbeatSessionId === sessionId && this.areHubsConnected()) {
                return;
            }
            await this.connect({ requireAllHubs: true });
            await this.bindSessionHubs(sessionId);
            this.sessionHubsActive = true;
            void this.startScreenHub(sessionId);
            this.startAgentHeartbeat(sessionId);
        });
        this.sessionHubLifecycle = activation.catch(() => undefined);
        await activation;
    }
    /** Drops auxiliary hubs when the phone disconnects (keeps agent hub for tray/QR). */
    async deactivateSessionHubs() {
        const deactivation = this.sessionHubLifecycle.then(async () => {
            this.sessionHubsActive = false;
            await this.stopScreenHub();
            await Promise.all([
                this.terminalHub.stop().catch(() => undefined),
                this.clipboardHub.stop().catch(() => undefined),
                this.filesHub.stop().catch(() => undefined)
            ]);
        });
        this.sessionHubLifecycle = deactivation.catch(() => undefined);
        await deactivation;
    }
    async bindSessionHubs(sessionId) {
        await Promise.all([
            this.terminalHub.invoke("BindAgentChannel", sessionId),
            this.clipboardHub.invoke("BindAgentChannel", sessionId),
            this.filesHub.invoke("BindAgentChannel", sessionId)
        ]);
    }
    async startScreenHub(sessionId) {
        if (this.screenHubStarting || !this.sessionHubsActive || this.screenHub?.state === signalr_1.HubConnectionState.Connected) return;
        this.screenHubStarting = true;
        try {
            await this.stopScreenHub();
            if (!this.sessionHubsActive) return;
            const hub = this.createHub('/screenHub');
            const controller = createScreenShareController(hub);
            this.screenHub = hub;
            this.screenShare = controller;
            hub.onreconnecting(() => { void controller.stop(false); });
            hub.onclose(() => { void controller.stop(false); });
            hub.onreconnected(() => { void hub.invoke('BindAgentChannel', sessionId).catch(console.error); });
            try {
                await hub.start();
                if (this.screenHub !== hub || !this.sessionHubsActive) { await hub.stop(); return; }
                await hub.invoke('BindAgentChannel', sessionId);
            } catch (error) {
                console.error('Screen channel unavailable', error);
                if (this.screenHub === hub) await this.stopScreenHub();
            }
        } finally {
            this.screenHubStarting = false;
        }
    }
    async stopScreenHub() {
        const hub = this.screenHub;
        const controller = this.screenShare;
        this.screenHub = undefined;
        this.screenShare = undefined;
        await controller?.stop(false);
        await hub?.stop().catch(() => undefined);
    }
    async waitUntilAllHubsConnected(timeoutMs = 30_000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (this.areHubsConnected()) {
                return;
            }
            const hubs = this.allHubs();
            const anyStarting = hubs.some((hub) => hub.state === signalr_1.HubConnectionState.Connecting || hub.state === signalr_1.HubConnectionState.Reconnecting);
            if (!anyStarting) {
                await this.startAllHubs();
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error("Unable to establish a connection to the service (handshake timed out).");
    }
    /** Clears cached agent JWT so the next connect/bootstrap uses the current config.backendUrl. */
    clearAgentAuthentication() {
        this.agentAccessToken = "";
        this.agentTokenExpiresAt = 0;
        this.options.clearStoredAgentCredentials();
    }
    async reconnect() {
        this.cancelPendingRecovery();
        this.hubEpoch++;
        this.stopAgentHeartbeat();
        const sessionId = this.heartbeatSessionId;
        const needAllHubs = this.sessionHubsActive;
        await this.stopAllHubs();
        this.recreateHubs();
        if (needAllHubs && sessionId) {
            await this.connect({ requireAllHubs: true });
            await this.bindSessionHubs(sessionId);
            void this.startScreenHub(sessionId);
            this.startAgentHeartbeat(sessionId);
        }
        else {
            this.sessionHubsActive = false;
            await this.connect({ requireAllHubs: false });
            if (sessionId) {
                this.startAgentHeartbeat(sessionId);
            }
        }
    }
    async createSession() {
        const response = await this.authorizedFetch(`${this.config.backendUrl}/api/session/generate`, {
            method: "POST"
        });
        if (!response.ok) {
            throw new Error(`Failed to create session: ${response.status}`);
        }
        return response.json();
    }
    async sendDesktopClipboard(sessionId, text) {
        await this.connect({ requireAllHubs: true });
        await this.clipboardHub.invoke("SendDesktopClipboard", sessionId, text);
    }
    async registerAgent(sessionId) {
        await this.connect({ requireAllHubs: false });
        const maxAttempts = 3;
        let lastError;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            try {
                const raw = await this.agentHub.invoke("RegisterAgent", sessionId, (0, node_os_1.hostname)(), (0, node_os_1.platform)());
                const response = (0, hub_payload_1.normalizeRegisterAgentResponse)(raw);
                if (!response.pairingCode) {
                    throw new Error("RegisterAgent returned an empty pairing code.");
                }
                this.sessionHubsActive = false;
                this.startAgentHeartbeat(sessionId);
                return response;
            }
            catch (error) {
                lastError = error;
                if (attempt < maxAttempts - 1 && isRetryableRegisterAgentError(error)) {
                    await delay(400 * (attempt + 1));
                    continue;
                }
                throw error;
            }
        }
        throw lastError ?? new Error("RegisterAgent failed.");
    }
    getHubConnection() {
        return this.filesHub;
    }
    getTerminalHubConnection() {
        return this.terminalHub;
    }
    getBackendUrl() {
        return this.config.backendUrl;
    }
    async agentFetch(url, init, timeoutMs = AgentConnection.DefaultRequestTimeoutMs, retryOnAuthFailure = true) {
        await this.ensureAuthenticated();
        const headers = new Headers(init?.headers);
        headers.set("Authorization", `Bearer ${this.agentAccessToken}`);
        if (!headers.has("Content-Type") && init?.body && !(init.body instanceof FormData)) {
            headers.set("Content-Type", "application/octet-stream");
        }
        const response = await this.fetchWithTimeout(url, {
            ...init,
            headers
        }, timeoutMs);
        if (response.status === 401 && retryOnAuthFailure) {
            this.agentAccessToken = "";
            this.agentTokenExpiresAt = 0;
            await this.forceReauthenticate();
            return this.agentFetch(url, init, timeoutMs, false);
        }
        return response;
    }
    async reportDirectoryListing(sessionId, requestId, result) {
        // MessagePack hub keys are camelCase (see FileListResultDto on the API).
        const payload = {
            path: result.path,
            entries: (result.entries ?? []).map((entry) => {
                const row = entry;
                return {
                    name: row["name"] ?? row["Name"] ?? "",
                    path: row["path"] ?? row["Path"] ?? "",
                    isDirectory: row["isDirectory"] ?? row["IsDirectory"] ?? false,
                    size: row["size"] ?? row["Size"] ?? 0,
                    modifiedUtcMs: row["modifiedUtcMs"] ?? row["ModifiedUtcMs"] ?? 0
                };
            }),
            errorMessage: result.errorMessage ?? null
        };
        await this.filesHub.invoke("ReportDirectoryListing", sessionId, requestId, payload);
    }
    async reportFileOperationResult(sessionId, requestId, result) {
        await this.filesHub.invoke("ReportFileOperationResult", sessionId, requestId, result);
    }
    async sendSystemUsage(sessionId, payload) {
        if (this.terminalHub.state !== signalr_1.HubConnectionState.Connected) {
            return;
        }
        await this.terminalHub.invoke("ReportSystemUsage", sessionId, payload.cpuPercent, payload.ramPercent, payload.diskPercent, payload.downBytesPerSecond, payload.upBytesPerSecond);
    }
    async sendSystemUsageSharing(sessionId, enabled) {
        if (this.terminalHub.state !== signalr_1.HubConnectionState.Connected) {
            return;
        }
        await this.terminalHub.invoke("ReportSystemUsageSharing", sessionId, enabled);
    }
    async sendTerminalDefaultPath(sessionId, path) {
        if (this.terminalHub.state !== signalr_1.HubConnectionState.Connected) {
            return;
        }
        await this.terminalHub.invoke("ReportTerminalDefaultPath", sessionId, path ?? "");
    }
    async reportCommandBlocked(sessionId, matchedRule) {
        if (this.terminalHub.state !== signalr_1.HubConnectionState.Connected) {
            return;
        }
        try {
            await this.terminalHub.invoke("ReportCommandBlocked", sessionId, matchedRule ?? "");
        }
        catch (error) {
            console.error("ReportCommandBlocked invoke failed", error);
        }
    }
    async reportProgramList(sessionId, requestId, result) {
        if (this.terminalHub.state !== signalr_1.HubConnectionState.Connected) {
            return;
        }
        await this.terminalHub.invoke("ReportProgramList", sessionId, requestId, {
            programs: result.programs.map((program) => ({
                id: program.id,
                name: program.name,
                running: program.running,
                launchable: program.launchable
            })),
            totalCount: result.totalCount,
            skip: result.skip,
            take: result.take,
            scanComplete: result.scanComplete,
            errorMessage: result.errorMessage ?? null
        });
    }
    async reportProgramAction(sessionId, requestId, result) {
        if (this.terminalHub.state !== signalr_1.HubConnectionState.Connected) {
            console.error("reportProgramAction skipped: terminal hub is not connected");
            return;
        }
        try {
            await this.terminalHub.invoke("ReportProgramAction", sessionId, requestId, {
                success: result.success,
                running: result.running,
                errorMessage: result.errorMessage ?? null
            });
        }
        catch (error) {
            console.error("ReportProgramAction invoke failed", error);
        }
    }
    /**
     * Fire-and-forget over the websocket: ordering is preserved by the transport and
     * there is no per-chunk server round-trip, so CMD and PowerShell TUIs can stream
     * in parallel at full speed instead of serializing behind one invoke chain.
     */
    async streamOutput(sessionId, chunk, shellKind) {
        if (!this.sessionHubsActive || this.terminalHub.state !== signalr_1.HubConnectionState.Connected) {
            return;
        }
        network_speed_1.networkMonitor.trackSent(chunk ? Buffer.byteLength(chunk) : 0);
        try {
            await this.terminalHub.send("StreamOutput", sessionId, chunk, shellKind ?? null);
        }
        catch (error) {
            console.error("streamOutput failed", error);
        }
    }
    async disconnectSession(sessionId) {
        if (this.heartbeatSessionId === sessionId) {
            this.stopAgentHeartbeat();
        }
        if (this.agentHub.state !== signalr_1.HubConnectionState.Connected) {
            return;
        }
        await this.agentHub.invoke("DisconnectSession", sessionId);
    }
    /** Stops heartbeat and all hub sockets so the API clears presence for web watchers. */
    async shutdownAllHubs() {
        this.cancelPendingRecovery();
        this.stopAgentHeartbeat();
        this.sessionHubsActive = false;
        this.hubEpoch++;
        await this.stopAllHubs();
        this.options.onConnectionStateChanged(false);
    }
    async getAliveStatus(sessionId) {
        const response = await this.authorizedFetch(`${this.config.backendUrl}/api/session/${sessionId}/alive`, {
            method: "GET"
        });
        if (!response.ok) {
            return null;
        }
        return response.json();
    }
    async isAlive(sessionId) {
        const payload = await this.getAliveStatus(sessionId);
        return payload?.alive === true;
    }
    async authorizedFetch(url, init, retryOnAuthFailure = true) {
        await this.ensureAuthenticated();
        const headers = new Headers(init?.headers);
        headers.set("Authorization", `Bearer ${this.agentAccessToken}`);
        if (!headers.has("Content-Type") && init?.body) {
            headers.set("Content-Type", "application/json");
        }
        const response = await this.fetchWithTimeout(url, {
            ...init,
            headers
        }, AgentConnection.DefaultRequestTimeoutMs);
        if (response.status === 401 && retryOnAuthFailure) {
            this.agentAccessToken = "";
            this.agentTokenExpiresAt = 0;
            await this.forceReauthenticate();
            return this.authorizedFetch(url, init, false);
        }
        return response;
    }
    async fetchWithTimeout(url, init, timeoutMs) {
        const bodySize = this.estimateBodySize(init?.body);
        if (bodySize > 0)
            network_speed_1.networkMonitor.trackSent(bodySize);
        const response = await (0, backend_fetch_1.backendFetchWithTimeout)(url, init, timeoutMs);
        const cl = response.headers.get("content-length");
        if (cl) {
            network_speed_1.networkMonitor.trackReceived(parseInt(cl, 10));
        }
        return response;
    }
    estimateBodySize(body) {
        if (!body)
            return 0;
        if (typeof body === "string")
            return Buffer.byteLength(body);
        if (body instanceof Blob)
            return body.size;
        if (body instanceof ArrayBuffer)
            return body.byteLength;
        if (body instanceof Uint8Array || body instanceof Int8Array)
            return body.byteLength;
        if (body instanceof DataView)
            return body.byteLength;
        if (Array.isArray(body))
            return body.length;
        if (body instanceof URLSearchParams)
            return body.toString().length;
        if (body instanceof FormData)
            return 0;
        return 0;
    }
    async ensureAuthenticated() {
        const now = Date.now();
        if (this.agentAccessToken && now < this.agentTokenExpiresAt - 60_000) {
            return;
        }
        if (this.authenticationFlight) {
            await this.authenticationFlight;
            return;
        }
        const flight = this.runAuthentication();
        this.authenticationFlight = flight;
        try {
            await flight;
        }
        finally {
            if (this.authenticationFlight === flight) {
                this.authenticationFlight = null;
            }
        }
    }
    async runAuthentication() {
        const stored = this.options.getStoredAgentCredentials();
        if (stored) {
            const issued = await this.requestAgentToken(stored).catch(() => null);
            if (issued) {
                this.applyAgentTokenResponse(stored.agentId, issued);
                return;
            }
        }
        await this.forceReauthenticate();
    }
    async forceReauthenticate() {
        const bootstrapped = await this.bootstrapAgent();
        this.applyAgentTokenResponse(bootstrapped.agentId, bootstrapped);
    }
    async requestAgentToken(credentials) {
        const response = await this.fetchWithTimeout(`${this.config.backendUrl}/api/agent/token`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                agentId: credentials.agentId,
                agentCredential: credentials.agentCredential,
                deviceKey: this.getDeviceKey()
            })
        }, AgentConnection.DefaultRequestTimeoutMs);
        if (response.status === 401) {
            this.options.clearStoredAgentCredentials();
            return null;
        }
        if (!response.ok) {
            throw new Error(`Failed to issue agent token: ${response.status}`);
        }
        return response.json();
    }
    resolveBootstrapSecret() {
        const fromEnv = process.env.REMOTE_TERMINAL_AGENT_SECRET?.trim();
        if (fromEnv) {
            return fromEnv;
        }
        const legacy = process.env.TERMINAL_BRIDGE_AGENT_SECRET?.trim();
        return legacy || undefined;
    }
    async bootstrapAgent() {
        const headers = {
            "Content-Type": "application/json"
        };
        const bootstrapSecret = this.resolveBootstrapSecret();
        if (bootstrapSecret) {
            headers["X-Agent-Secret"] = bootstrapSecret;
        }
        const response = await this.fetchWithTimeout(`${this.config.backendUrl}/api/agent/bootstrap`, {
            method: "POST",
            headers,
            body: JSON.stringify({
                deviceKey: this.getDeviceKey()
            })
        }, AgentConnection.DefaultRequestTimeoutMs);
        if (!response.ok) {
            throw new Error(`Failed to bootstrap agent: ${response.status}`);
        }
        return response.json();
    }
    applyAgentTokenResponse(agentId, payload) {
        const rotatedCredential = payload.agentCredential?.trim();
        if (rotatedCredential) {
            this.options.saveAgentCredentials(agentId, rotatedCredential);
        }
        this.agentAccessToken = payload.accessToken;
        this.agentTokenExpiresAt = Date.parse(payload.expiresAt);
    }
    startAgentHeartbeat(sessionId) {
        this.pauseAgentHeartbeat();
        this.heartbeatSessionId = sessionId;
        this.heartbeatTimer = setInterval(() => {
            if (this.agentHub.state !== signalr_1.HubConnectionState.Connected || !this.heartbeatSessionId) {
                return;
            }
            const sessionId = this.heartbeatSessionId;
            void (async () => {
                try {
                    await this.ensureAuthenticated();
                    await this.agentHub.invoke("HeartbeatAgent", sessionId);
                    this.heartbeatFailStreak = 0;
                }
                catch (error) {
                    this.heartbeatFailStreak++;
                    console.warn("HeartbeatAgent failed", error);
                    if (this.heartbeatFailStreak >= 2) {
                        this.options.onConnectionStateChanged(false);
                    }
                }
            })();
        }, this.heartbeatIntervalMs());
    }
    heartbeatIntervalMs() {
        return this.sessionHubsActive
            ? AgentConnection.HeartbeatIntervalActiveMs
            : AgentConnection.HeartbeatIntervalIdleMs;
    }
    pauseAgentHeartbeat() {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
    }
    stopAgentHeartbeat() {
        this.pauseAgentHeartbeat();
        this.heartbeatSessionId = null;
    }
}
exports.AgentConnection = AgentConnection;
function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
function isRetryableRegisterAgentError(error) {
    const message = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
    return (/agent registration failed due to a server error/.test(message) ||
        /agent registration failed/.test(message) ||
        /unexpected error occurred invoking 'registeragent'/.test(message));
}
