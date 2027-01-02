import './styles.css';
import './logo.css';
import logoUrl from './assets/remote-terminal-icon.png';
import faviconUrl from './assets/favicon.ico';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { CapacitorBarcodeScanner, CapacitorBarcodeScannerTypeHint } from '@capacitor/barcode-scanner';
import { Clipboard } from '@capacitor/clipboard';
import { Keyboard } from '@capacitor/keyboard';
import { HubConnection, HubConnectionBuilder, HubConnectionState, HttpTransportType, LogLevel } from '@microsoft/signalr';
import { MessagePackHubProtocol } from '@microsoft/signalr-protocol-msgpack';
import { runCodingAgent, type AgentMessage, type ApiProtocol, type CompleteChat, type ToolDefinition } from './ai-agent';
import { TerminalOutputSanitizer } from './terminal-output';
import { formatRate, parseSystemSample, type SystemSample } from './system-usage';
import { runVoiceTurns } from './voice-turns';
import { speechText } from './speech-text';
import { buildCompletionCommand, findCommandCompletion, hasDesktopCommandBlock } from './agent-command';
import { ScreenControl } from './screen-control';

type Status = 'online' | 'offline' | 'connecting';
type Tab = 'terminal' | 'files' | 'tools' | 'agent' | 'session' | 'screen';
type UtilityTab = 'clipboard' | 'system' | 'programs';
type Session = {
  id: string;
  name: string;
  host: string;
  os: string;
  status: Status;
  serverUrl?: string;
  workspacePath?: string;
  connectionError?: string;
};
type Store = {
  deviceName: string;
  serverUrl: string;
  aiProtocol: ApiProtocol;
  aiBaseUrl: string;
  aiModel: string;
  aiDataConsent?: boolean;
  autoAgentActions?: boolean;
  voiceLanguage?: string;
  sessions: Session[];
  activeSessionId?: string;
};
type DirectoryEntry = { name: string; path: string; isDirectory: boolean; size: number };
type DirectoryListing = { path: string; entries?: DirectoryEntry[]; errorMessage?: string };
type FileOperationResult = { success?: boolean; errorMessage?: string };
type PairingPayload = { pairingCode: string; serverUrl?: string; pairingToken?: string; hostname?: string; os?: string; sessionIdInput?: boolean };
type PairingResponse = { sessionId?: string; sessionToken: string; hostname?: string; os?: string; serverUrl?: string; sessionWatch?: string };
type ChatEntry = { role: 'user' | 'assistant' | 'status'; text: string };
type AiProviderPlugin = {
  storeApiKey(options: { apiKey: string }): Promise<void>;
  hasApiKey(): Promise<{ configured: boolean }>;
  clearApiKey(): Promise<void>;
  storeSessionPairingToken(options: { sessionId: string; pairingToken: string }): Promise<void>;
  getSessionPairingToken(options: { sessionId: string }): Promise<{ pairingToken?: string }>;
  clearSessionPairingToken(options: { sessionId: string }): Promise<void>;
  completeChat: CompleteChat;
};
type PendingAction =
  | {
      kind: 'command';
      command: string;
      reason: string;
      resolve: (result: string) => void;
    }
  | {
      kind: 'file';
      path: string;
      summary: string;
      oldContent: string;
      newContent: string;
      resolve: (result: string) => void;
    };
type RunningCommand = { command: string; output: string; resolve: (result: string) => void; marker?: string; timer?: number };
type NormalizedPath = { prefix: string; segments: string[]; windows: boolean };
type PendingResult<T> = { resolve: (value: T) => void; reject: (error: Error) => void; timer: number };
type PendingDownload = {
  resolve: (bytes: Uint8Array) => void;
  reject: (error: Error) => void;
  timer: number;
  chunks: Map<number, Uint8Array>;
  maxBytes: number;
  timeoutMs: number;
  totalSize?: number;
};
type RemoteDownloadsPlugin = {
  saveBase64(options: { filename: string; data: string }): Promise<{ uri: string; savedFileName: string }>;
};
type VoiceConversationPlugin = {
  startBackgroundSession(): Promise<void>;
  stopBackgroundSession(): Promise<void>;
  listen(options?: { continuous?: boolean; interruptSpeech?: boolean; language?: string }): Promise<{ text: string }>;
  cancelListening(): Promise<void>;
  speak(options: { text: string }): Promise<{ completed: boolean; interrupted?: boolean }>;
  stopSpeaking(): Promise<void>;
  canInterruptByVoice(): Promise<{ available: boolean; headphones?: boolean }>;
};

const DEFAULT_BACKEND_URL = 'https://p01--render-backend--xqlzxs8pdyk7.code.run';
const DEFAULT_AI_URL = 'https://api.openai.com/v1';
const AI_BASE_URL_EXAMPLES: Record<ApiProtocol, string> = {
  openai: DEFAULT_AI_URL,
  anthropic: 'https://api.anthropic.com'
};
const STORAGE_KEY = 'remote-terminal.rebuild';
const MAX_AGENT_FILE_BYTES = 1024 * 1024;
const MAX_AGENT_TEXT_BYTES = 256 * 1024;
const MAX_WORKSPACE_SEARCH_RESULTS = 25;
const MAX_COMMAND_CHARS = 2000;
const MAX_REMOTE_TRANSFER_BYTES = 20 * 1024 * 1024;
const aiProvider = registerPlugin<AiProviderPlugin>('AiProvider');
const remoteDownloads = registerPlugin<RemoteDownloadsPlugin>('RemoteDownloads');
const voiceConversation = registerPlugin<VoiceConversationPlugin>('VoiceConversation');

// Keep the navigation from covering the editor when Android opens its keyboard.
if (Capacitor.isNativePlatform()) {
  void Keyboard.addListener('keyboardWillShow', () => document.body.classList.add('keyboard-open'));
  void Keyboard.addListener('keyboardWillHide', () => document.body.classList.remove('keyboard-open'));
}

function loadStore(): Store {
  const fallback: Store = {
    deviceName: 'My Android phone',
    serverUrl: DEFAULT_BACKEND_URL,
    aiProtocol: 'openai',
    aiBaseUrl: DEFAULT_AI_URL,
    aiModel: 'gpt-4.1-mini',
    aiDataConsent: true,
    autoAgentActions: true,
    sessions: []
  };
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') as Partial<Store>;
    let removedLegacyPasswords = false;
    const sessions = Array.isArray(saved.sessions) ? saved.sessions.map(session => {
      const safeSession = { ...session } as Session & { password?: string };
      if (session && typeof session === 'object' && Object.prototype.hasOwnProperty.call(session, 'password')) {
        removedLegacyPasswords = true;
      }
      delete safeSession.password;
      return safeSession;
    }) : [];
    const loaded: Store = {
      ...fallback,
      ...saved,
      aiProtocol: saved.aiProtocol === 'anthropic' ? 'anthropic' : 'openai',
      sessions,
      activeSessionId: typeof saved.activeSessionId === 'string' ? saved.activeSessionId : undefined
    };
    if (removedLegacyPasswords) {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(loaded));
      } catch (error) {
        console.error('Unable to remove legacy join passwords from saved sessions', error);
      }
    }
    return loaded;
  } catch (error) {
    console.error('Unable to load saved app settings', error);
    return fallback;
  }
}

let store = loadStore();
store.serverUrl ||= DEFAULT_BACKEND_URL;
store.aiProtocol ||= 'openai';
store.aiBaseUrl ||= DEFAULT_AI_URL;
store.aiModel ||= 'gpt-4.1-mini';
const hashSessionId = location.hash.slice(1);
let active = store.activeSessionId && store.sessions.some(session => session.id === store.activeSessionId)
  ? store.activeSessionId
  : store.sessions.some(session => session.id === hashSessionId) ? hashSessionId : store.sessions[0]?.id || '';
let tab: Tab = 'terminal';
let utilityTab: UtilityTab = 'clipboard';
let output = 'Remote Terminal ready.';
let terminalOutputSanitizer = new TerminalOutputSanitizer();
let terminalFollowOutput = true;
let pairingStatus = '';
let apiTestStatus = '';
let apiTestRunning = false;
let terminalHub: HubConnection | undefined;
let filesHub: HubConnection | undefined;
let clipboardHub: HubConnection | undefined;
let sessionToken = '';
let aiKeyConfigured = false;
let nativeAiAvailable = false;
let agentRunning = false;
let agentGeneration = 0;
const interruptedVoiceTasks = new Map<number, 'timeout' | 'disconnected' | 'blocked'>();
let agentProgressText = '';
let agentStartedAt = 0;
let agentElapsedTimer: number | undefined;
let pendingAction: PendingAction | undefined;
let runningCommand: RunningCommand | undefined;
let browsePath = '';
let browseEntries: DirectoryEntry[] | undefined;
let browseError = '';
let browseLoading = false;
let browseRequestGeneration = 0;
let filePreviewPath = '';
let filePreviewContent = '';
let filePreviewError = '';
let filePreviewLoading = false;
let aiConversation: ChatEntry[] = [];
const aiConversationBySession = new Map<string, ChatEntry[]>();
let agentDraft = '';
let agentConsent = store.aiDataConsent !== false;
let agentScreenEnabled = false;
let voiceListening = false;
let voiceReplies = false;
let voiceStatus = '';
let voiceGeneration = 0;
let voiceMode = false;
let voiceModeGeneration = 0;
let voiceSpeaking = false;
let voiceInterruptRequested = false;
let requestSequence = 0;
const pendingListings = new Map<string, PendingResult<DirectoryListing>>();
const pendingFileResults = new Map<string, PendingResult<FileOperationResult>>();
const pendingDownloads = new Map<string, PendingDownload>();
let clipboardText = '';
let clipboardStatus = '';
let clipboardRequestGeneration = 0;
let systemUsage: unknown;
let systemUsageReceivedAt = 0;
let activeSystemUsageRequestId = '';
let systemUsageSharing: boolean | undefined;
let systemSharingCheckGeneration = 0;
let systemMonitoring = true;
let systemHistory: SystemSample[] = [];
let systemUsageStatus = '';
let programItems: unknown[] | undefined;
let programStatus = '';
let programFilter = '';
let activeProgramRequestId = '';
let activeProgramActionRequestId = '';
let activeProgramAction: { action: 'start' | 'stop'; target: string } | undefined;
let knownRunningProcesses = new Map<string, string>();
let knownRunningPrograms = new Set<string>();
let fileTransferStatus = '';

const app = document.querySelector<HTMLDivElement>('#app');
if (!app) throw new Error('App root element #app was not found.');
const screenControl = new ScreenControl(() => { if ((tab === 'screen' || tab === 'agent') && current()) render(); });
const favicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]') ?? document.head.appendChild(document.createElement('link'));
favicon.rel = 'icon';
favicon.href = faviconUrl;

const save = () => localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
if (active && store.activeSessionId !== active) {
  store.activeSessionId = active;
  save();
}
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[char]!));
const current = () => store.sessions.find(session => session.id === active);
const pill = (status: Status) => `<span class="status ${status}"><i></i>${status}</span>`;
const head = (body: string, variant: 'home-shell' | 'session-shell') => `<main class="app-shell ${variant}"><header class="topbar"><button class="brand" data-a="home"><img src="${logoUrl}" alt=""><span>Remote Terminal</span></button><button class="avatar" data-a="settings" aria-label="Settings">⚙</button></header>${body}<dialog id="dialog"></dialog></main>`;
const tabIcon = (name: Tab) => {
  const paths: Record<Tab, string> = {
    terminal: '<rect x="3.5" y="4.5" width="17" height="15" rx="3"/><path d="m7.5 9 3 3-3 3m6 1h3.5"/>',
    agent: '<path d="m12 3 1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2L12 3Z"/><path d="m19 14 1 2.5 2.5 1-2.5 1L19 21l-1-2.5-2.5-1 2.5-1L19 14Z"/>',
    files: '<path d="M3.5 7.5h6l2 2h9v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-10Z"/><path d="M3.5 7.5v-1a2 2 0 0 1 2-2h4l2 2h5"/>',
    tools: '<path d="M14.5 6.5a4.5 4.5 0 0 0-5.8 5.8l-5.1 5.1a2.1 2.1 0 0 0 3 3l5.1-5.1a4.5 4.5 0 0 0 5.8-5.8l-2.7 2.7-3-3 2.7-2.7Z"/>',
    screen: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/>',
    session: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/>'
  };
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name]}</svg>`;
};
const nextRequestId = () => `ai-${Date.now()}-${++requestSequence}`;

function homePage(): string {
  return head(`<section class="hero"><p class="eyebrow">REMOTE ACCESS</p><h1>Your desktops</h1><p>Pick up where you left off. Connect to a desktop or pair a new one in seconds.</p></section>
    <section class="panel pair-panel" aria-labelledby="pair-heading"><div class="pair-copy"><p class="eyebrow">NEW CONNECTION</p><h2 id="pair-heading">Pair a desktop</h2><p>Scan its QR code, paste a pairing code, or enter a session ID.</p></div><div class="button-row" aria-label="Pairing options"><button class="primary" data-a="scan-qr">Scan QR</button><button class="secondary" data-a="pair" data-mode="code">Paste code</button><button class="secondary" data-a="pair" data-mode="session">Enter ID</button></div></section>
    <div role="status" aria-live="polite">${pairingStatus ? `<p class="${pairingStatus.startsWith('Pairing failed:') || pairingStatus.startsWith('QR scan failed:') ? 'error' : 'hint'} pairing-status">${escapeHtml(pairingStatus)}</p>` : ''}</div>
    <section class="list-head"><div><p class="eyebrow">YOUR DEVICES</p><h2>Saved sessions</h2></div><span class="session-count">${store.sessions.length} ${store.sessions.length === 1 ? 'desktop' : 'desktops'}</span></section>
    <section class="session-list">${store.sessions.map(session => `<article class="session-card"><div class="session-main"><div class="desktop-icon" aria-hidden="true">▣</div><div><h3>${escapeHtml(session.name)}</h3><p>${escapeHtml(session.host)} · ${escapeHtml(session.os)}</p>${pill(session.status)}</div></div><div class="session-actions"><button class="secondary" data-a="remove" data-id="${escapeHtml(session.id)}">Remove</button><button class="primary" data-a="open" data-id="${escapeHtml(session.id)}">Connect</button></div></article>`).join('') || '<div class="empty-state"><span aria-hidden="true">▣</span><strong>No desktops paired yet</strong><p>Pair a desktop above and it will be ready here next time.</p></div>'}</section>`, 'home-shell');
}

function terminalPage(session: Session): string {
  return `<section class="terminal-panel">
    <div class="terminal-toolbar"><div><p class="eyebrow">REMOTE SHELL</p><div class="terminal-toolbar-status">${pill(session.status)}<span>${session.status === 'online' ? 'Output streams live' : session.status === 'connecting' ? 'Connecting to desktop…' : 'Connect to a desktop to run commands'}</span></div></div><button class="text-button" data-a="clear" aria-label="Clear terminal output">Clear</button></div>
    <div class="terminal-window"><div class="terminal-window-bar" data-state="${session.status}"><span><i></i><i></i><i></i> Session output</span><span>${session.status === 'online' ? 'LIVE' : session.status.toUpperCase()}</span></div>
      <pre id="terminal-output" tabindex="0" aria-label="Terminal output">${escapeHtml(output)}</pre>
      <button class="terminal-jump" data-a="terminal-bottom" ${terminalFollowOutput ? 'hidden' : ''}>↓ &nbsp; Jump to latest output</button>
    </div>
    <section class="terminal-shortcuts"><div class="terminal-shortcuts-heading"><strong>Keyboard shortcuts</strong><span>Send keys to the remote shell</span></div>
      <div class="quick-keys" role="group" aria-label="Terminal keyboard shortcuts">${['Ctrl+C', 'Ctrl+Z', 'Tab', '↑', '↓', 'Esc'].map(key => `<button type="button" data-a="key" data-key="${key}" aria-label="${key === '↑' ? 'Arrow up' : key === '↓' ? 'Arrow down' : key}" ${session.status !== 'online' ? 'disabled' : ''}>${key}</button>`).join('')}</div>
    </section>
    <form id="command-form" class="command-form"><span class="prompt" aria-hidden="true">$</span><input id="command" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" enterkeyhint="send" ${session.status !== 'online' ? 'disabled' : ''} placeholder="${session.status === 'online' ? 'Type a command…' : 'Desktop is offline'}" aria-label="Command to run on desktop"><button class="primary" aria-label="Send command" ${session.status !== 'online' ? 'disabled' : ''}>Send</button></form>
  </section>`;
}

function browseView(): string {
  if (browseEntries === undefined) return '';
  return `<section class="browse-panel"><div class="terminal-title"><h3>Choose desktop workspace</h3><button class="text-button" data-a="browse-root">Browse from start</button></div>
    <p class="hint">${escapeHtml(browsePath || 'Select a folder below.')}</p>
    ${browseError ? `<p class="error">${escapeHtml(browseError)}</p>` : ''}
    <div class="browse-list">${browseLoading ? '<p class="hint">Loading folders…</p>' : browseEntries.map(entry => `<button class="browse-entry" data-a="${entry.isDirectory ? 'browse-folder' : 'browse-file'}" data-path="${escapeHtml(entry.path)}"><span>${entry.isDirectory ? '📁' : '📄'} ${escapeHtml(entry.name)}</span><small>${entry.isDirectory ? 'Folder' : formatBytes(entry.size)}</small></button>`).join('') || '<p class="empty">No items in this folder.</p>'}</div>
    ${browsePath ? '<button class="secondary" data-a="use-workspace">Use this folder</button>' : ''}</section>`;
}

function isRemoteRoot(path: string): boolean {
  return !path || normalizeAbsolutePath(path).segments.length === 0;
}

function filesExplorerView(): string {
  const filesReady = Boolean(filesHub && filesHub.state === HubConnectionState.Connected && current()?.status === 'online');
  const entries = browseEntries?.slice().sort((a, b) =>
    Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  ) || [];
  return `<section class="files-explorer panel">
    <div class="files-toolbar"><div><p class="eyebrow">REMOTE FILES</p><h2>Browse desktop</h2></div>
      <div class="files-toolbar-actions"><button class="secondary" data-a="browse-up" ${!filesReady || !browsePath || isRemoteRoot(browsePath) || browseLoading ? 'disabled' : ''}>Up one level</button><button class="secondary" data-a="browse-refresh" ${!filesReady || browseEntries === undefined || browseLoading ? 'disabled' : ''}>Refresh</button></div>
    </div>
    <form id="remote-path-form" class="remote-path-form"><label for="remote-path">Folder path</label><div class="remote-path-row"><input id="remote-path" value="${escapeHtml(browsePath)}" placeholder="Browse from desktop root" ${!filesReady ? 'disabled' : ''}><button class="primary" ${!filesReady ? 'disabled' : ''}>Go</button></div></form>
    <form id="remote-upload-form" class="remote-upload-form"><div class="remote-upload-heading"><div><strong>Upload to this folder</strong><span>${browsePath ? `Up to ${formatBytes(MAX_REMOTE_TRANSFER_BYTES)}` : 'Open a folder to upload files'}</span></div></div><div class="remote-upload-row"><input id="remote-upload-file" type="file" aria-label="Choose a file to upload" ${!filesReady || browseEntries === undefined || !browsePath ? 'disabled' : ''}><button class="secondary" ${!filesReady || browseEntries === undefined || !browsePath ? 'disabled' : ''}>Upload file</button></div></form>
    ${fileTransferStatus ? `<p class="${fileTransferStatus.startsWith('File transfer error:') ? 'error' : 'hint'}">${escapeHtml(fileTransferStatus)}</p>` : ''}
    ${browseError && browseEntries === undefined ? `<p class="error file-error">${escapeHtml(browseError)}</p>` : ''}
    ${browseLoading
      ? '<div class="files-empty"><span class="agent-spinner" aria-hidden="true"></span><h3>Loading folder…</h3><p>Waiting for the desktop file service.</p></div>'
      : browseEntries === undefined
      ? `<div class="files-empty"><span aria-hidden="true">▤</span><h3>Browse your desktop files</h3><p>Open the desktop root or enter an absolute folder path.</p><button class="primary" data-a="browse-root" ${!filesReady ? 'disabled' : ''}>Load desktop files</button></div>`
      : browseError
        ? `<div class="files-empty"><h3>Could not load this folder</h3><p>${escapeHtml(browseError)}</p><button class="secondary" data-a="browse-refresh" ${!filesReady ? 'disabled' : ''}>Try again</button></div>`
      : `<div class="files-current-path"><span>Current folder</span><code>${escapeHtml(browsePath || 'Desktop root')}</code></div>
        <div class="remote-file-list" role="list">${entries.map(entry => `<div class="remote-file-row" role="listitem"><button class="remote-file-entry" data-a="${entry.isDirectory ? 'browse-folder' : 'browse-file'}" data-path="${escapeHtml(entry.path)}">
          <span class="remote-file-icon ${entry.isDirectory ? 'folder' : 'file'}" aria-hidden="true">${entry.isDirectory ? '▰' : '▤'}</span><span class="remote-file-name">${escapeHtml(entry.name)}</span><small>${entry.isDirectory ? 'Folder' : formatBytes(entry.size)}</small><span class="remote-file-chevron" aria-hidden="true">${entry.isDirectory ? '›' : ''}</span>
        </button>${entry.isDirectory ? '' : `<button class="file-download-button" data-a="download-file" data-path="${escapeHtml(entry.path)}" aria-label="Download ${escapeHtml(entry.name)}" ${entry.size > MAX_REMOTE_TRANSFER_BYTES ? 'disabled title="File is too large for mobile transfer"' : ''}>Download</button>`}</div>`).join('') || '<p class="files-empty">This folder is empty.</p>'}</div>
        ${browsePath ? '<button class="secondary use-workspace-button" data-a="use-workspace">Use this folder for AI tasks</button>' : ''}`}
    ${filePreviewPath ? `<section class="file-preview"><div class="file-preview-header"><div><p class="eyebrow">FILE PREVIEW</p><h3>${escapeHtml(filePreviewPath.split(/[\\\\/]/).pop() || filePreviewPath)}</h3><code>${escapeHtml(filePreviewPath)}</code></div><button class="text-button" data-a="close-file-preview" aria-label="Close preview">Close</button></div>
      ${filePreviewLoading ? '<p class="hint">Loading file…</p>' : filePreviewError ? `<p class="error">${escapeHtml(filePreviewError)}</p>` : `<pre class="file-preview-content">${escapeHtml(filePreviewContent)}</pre>`}
    </section>` : ''}
  </section>`;
}

function pendingActionView(): string {
  if (!pendingAction) return '';
  if (pendingAction.kind === 'command') {
    return `<section class="approval-card"><p class="eyebrow">COMMAND APPROVAL REQUIRED</p><h3>${escapeHtml(pendingAction.reason)}</h3><pre>${escapeHtml(pendingAction.command)}</pre><div class="actions"><button class="primary" data-a="approve">Run this command</button><button class="secondary" data-a="reject">Reject</button></div></section>`;
  }
  return `<section class="approval-card"><p class="eyebrow">FILE CHANGE APPROVAL REQUIRED</p><h3>${escapeHtml(pendingAction.summary)}</h3><p><code>${escapeHtml(pendingAction.path)}</code></p><pre class="diff">${escapeHtml(makeDiff(pendingAction.path, pendingAction.oldContent, pendingAction.newContent))}</pre><div class="actions"><button class="primary" data-a="approve">Apply this change</button><button class="secondary" data-a="reject">Reject</button></div></section>`;
}

function runningCommandView(): string {
  if (!runningCommand) return '';
  return `<section class="approval-card"><p class="eyebrow">COMMAND RUNNING</p><pre>${escapeHtml(runningCommand.command)}</pre><p class="hint">${runningCommand.marker ? 'The agent will continue when this command finishes.' : 'Watch the Terminal tab. When the command finishes, return its captured output to the agent.'}</p><pre class="command-output">${escapeHtml(runningCommand.output || 'Waiting for terminal output…')}</pre><div class="actions">${runningCommand.marker ? '' : '<button class="primary" data-a="command-done">Return output to agent</button>'}<button class="danger" data-a="interrupt-agent-command">Interrupt</button></div></section>`;
}

function agentProgressView(): string {
  if (!agentRunning) return '';
  return `<section class="panel agent-live" role="status" aria-live="polite"><span class="agent-spinner" aria-hidden="true"></span><div class="agent-live-copy"><strong>Agent is working</strong><p id="agent-live-message">${escapeHtml(agentProgressText || 'Preparing the request…')}</p><small>Waiting for the provider can take a little while. Errors will appear in the activity below.</small></div><span id="agent-live-elapsed">0:00</span></section>`;
}

function agentConversationView(): string {
  return `<section class="panel agent-activity"><div class="agent-activity-heading"><div><p class="eyebrow">CONVERSATION</p><h3>Chat</h3></div><div>${aiConversation.length ? `<span>${aiConversation.length} updates</span><button type="button" class="text-button" data-a="clear-agent-context" ${agentRunning ? 'disabled' : ''}>Clear</button>` : ''}</div></div><div class="agent-transcript" id="agent-transcript" aria-live="polite">${aiConversation.map((entry, index) => {
    const errorClass = entry.role === 'status' && /^(Agent stopped with an error:|Tool failed:)/.test(entry.text) ? ' error' : '';
    return `<article class="chat-entry ${entry.role}${errorClass}"><div class="chat-entry-heading"><strong>${entry.role === 'user' ? 'You' : entry.role === 'assistant' ? 'Jack' : 'Status'}</strong>${entry.role === 'assistant' && Capacitor.isNativePlatform() ? `<button type="button" class="chat-speak" data-a="speak-message" data-index="${index}" aria-label="Read Jack's message aloud" ${voiceMode ? 'disabled' : ''}>Listen</button>` : ''}</div><p>${escapeHtml(entry.text)}</p></article>`;
  }).join('') || '<div class="agent-empty"><span aria-hidden="true">✦</span><strong>Start a conversation</strong><p>Type or speak a message. Your conversation stays here while the app is open.</p></div>'}</div></section>`;
}

function agentPage(session: Session): string {
  const workspace = session.workspacePath || '';
  const apiStatus = !nativeAiAvailable ? 'Open the Android app to set up AI'
    : aiKeyConfigured ? 'API key saved securely' : 'API key needed';
  const providerName = store.aiProtocol === 'anthropic' ? 'Anthropic Messages' : 'OpenAI-compatible';
  return `<section class="agent-intro"><div class="agent-intro-heading"><div><p class="eyebrow">AI AGENT</p><h2>Chat with Jack</h2></div>${pill(session.status)}</div><p>Ask a question or work on your desktop.</p></section>
    ${agentProgressView()}${pendingActionView()}${runningCommandView()}${agentConversationView()}
    <form id="agent-form" class="panel agent-form"><div class="agent-task-heading"><p class="eyebrow">YOUR MESSAGE</p><h3>Send a message</h3></div>
      <div class="agent-task-workspace"><span>Workspace</span><code>${escapeHtml(workspace || 'Not selected')}</code><button type="button" class="text-button" data-a="browse-root">Choose</button></div>
      <label class="agent-task-label"><span class="visually-hidden">Your message</span><textarea id="agent-task" rows="3" maxlength="5000" placeholder="Ask a question or describe a task…">${escapeHtml(agentDraft)}</textarea></label>
      <div class="voice-conversation"><button type="button" class="${voiceMode ? 'danger' : 'primary'} voice-conversation-button" data-a="voice-mode" ${!Capacitor.isNativePlatform() || (!voiceMode && agentRunning) ? 'disabled' : ''}>${voiceMode ? '■ Stop voice conversation' : '🎙 Start voice conversation'}</button>${voiceMode && voiceSpeaking ? '<button type="button" class="secondary voice-conversation-button" data-a="voice-interrupt">Interrupt and speak</button>' : ''}<p>Jack listens again after each reply. Use headphones to interrupt by speaking, or use the interrupt button on speaker.</p></div>
      <label class="voice-language">Voice language<select id="voice-language" ${voiceMode || voiceListening ? 'disabled' : ''}><option value="" ${!store.voiceLanguage ? 'selected' : ''}>Device default</option><option value="hi-IN" ${store.voiceLanguage === 'hi-IN' ? 'selected' : ''}>हिन्दी (Hindi)</option><option value="en-IN" ${store.voiceLanguage === 'en-IN' ? 'selected' : ''}>English (India)</option></select></label>
      <button type="button" class="secondary agent-auto-toggle" data-a="agent-auto" aria-pressed="${store.autoAgentActions !== false}" ${agentRunning ? 'disabled' : ''}>${store.autoAgentActions !== false ? 'Automatic desktop actions on' : 'Desktop actions require approval'}</button><p class="voice-hint">${store.autoAgentActions !== false ? 'The agent can run commands and change workspace files without asking each time. Use Stop task to interrupt.' : 'The agent will ask before running commands or changing files.'}</p>
      <div class="voice-controls"><button type="button" class="secondary voice-mic ${voiceListening && !voiceMode ? 'listening' : ''}" data-a="voice-listen" ${!Capacitor.isNativePlatform() || agentRunning || voiceMode ? 'disabled' : ''}>${voiceListening && !voiceMode ? '■ Stop listening' : '🎙 Dictate'}</button><button type="button" class="secondary voice-toggle" data-a="voice-replies" aria-pressed="${voiceReplies}" ${!Capacitor.isNativePlatform() || voiceMode ? 'disabled' : ''}>${voiceReplies ? '🔊 Replies on' : '🔇 Replies off'}</button><button type="button" class="text-button" data-a="voice-stop-speech" ${!Capacitor.isNativePlatform() || voiceMode ? 'disabled' : ''}>Stop audio</button></div>
      <p class="voice-hint" role="status">${escapeHtml(voiceStatus || (Capacitor.isNativePlatform() ? 'Dictate lets you review text first. Your device’s speech service may use the internet.' : 'Voice conversation is available in the Android app.'))}</p>
      <label class="consent"><input id="ai-screen-consent" type="checkbox" ${agentScreenEnabled ? 'checked' : ''} ${agentRunning ? 'disabled' : ''}><span><strong>Allow AI to view and control the shared screen</strong><small>${escapeHtml(screenControl.agentStatus())}. Start sharing in the Screen tab and approve on the PC. Screenshots will be sent to ${escapeHtml(providerName)} when this is enabled. Screen actions require automatic desktop actions.</small></span></label>
      <label class="consent"><input id="ai-data-consent" type="checkbox" ${agentConsent ? 'checked' : ''} ${voiceMode ? 'disabled' : ''}><span><strong>Allow messages and project context to be sent to the AI provider</strong><small>Your messages, selected files, and command output may be shared with ${escapeHtml(providerName)}.</small></span></label>
      <div class="agent-submit-row"><button class="primary agent-submit" ${agentRunning || voiceListening || voiceMode ? 'disabled' : ''}>${agentRunning ? 'Agent working…' : 'Send message'}</button><button type="button" class="secondary" data-a="stop-agent" ${agentRunning ? '' : 'disabled'}>Stop task</button></div>
    </form>
    <section class="panel agent-provider">
      <div class="agent-provider-info"><span class="agent-provider-mark ${aiKeyConfigured && nativeAiAvailable ? 'ready' : ''}" aria-hidden="true">${aiKeyConfigured && nativeAiAvailable ? '✓' : 'AI'}</span><div><strong>${escapeHtml(providerName)}</strong><p>${escapeHtml(apiStatus)}</p><small>${escapeHtml(store.aiModel || 'No model selected')}</small></div></div>
      <div class="agent-provider-actions"><button type="button" class="secondary" data-a="settings">Configure</button><button type="button" class="secondary" data-a="test-ai" ${!nativeAiAvailable || !aiKeyConfigured || apiTestRunning ? 'disabled' : ''}>${apiTestRunning ? 'Testing…' : 'Test API'}</button></div>
      ${apiTestStatus ? `<p class="agent-api-result ${apiTestStatus.startsWith('Connection successful') ? 'success' : apiTestStatus.startsWith('Testing') ? 'pending' : 'error'}">${escapeHtml(apiTestStatus)}</p>` : ''}
      <details class="agent-help"><summary>Provider setup &amp; data privacy</summary><p>Use OpenAI-compatible Chat Completions or Anthropic Messages. For Bedrock Mantle choose OpenAI-compatible and use <code>https://bedrock-mantle.us-east-1.api.aws/v1</code>. For Anthropic use <code>https://api.anthropic.com</code>.</p><p>Your API key is encrypted on this Android device. Your task, selected project files, and terminal output are sent directly to your configured provider. Commands and file writes follow the automatic desktop actions setting above.</p></details>
    </section>
    <section class="panel agent-workspace"><div class="agent-workspace-heading"><div><p class="eyebrow">PROJECT WORKSPACE</p><strong>${workspace ? 'Agent can access this folder' : 'Choose a project folder'}</strong></div><button type="button" class="secondary" data-a="browse-root">Browse folders</button></div>
      <code class="agent-workspace-path">${escapeHtml(workspace || 'No workspace selected')}</code>
      <details class="agent-path-entry"><summary>Enter a folder path manually</summary><label>Absolute desktop path<input id="workspace-path" value="${escapeHtml(workspace)}" placeholder="/home/user/project or C:\\Users\\you\\project"></label><button type="button" class="secondary" data-a="save-workspace">Save path</button></details>
      ${browseView()}</section>
    `;
}

function filesPage(session: Session): string {
  const filesReady = Boolean(filesHub && filesHub.state === HubConnectionState.Connected);
  return `<section class="files-intro"><div><p class="eyebrow">DESKTOP STORAGE</p><h2>Your files</h2><p>Browse folders and preview text files on the connected desktop.</p></div>
      <span class="file-connection ${filesReady ? 'ready' : ''}"><i></i>${filesReady ? 'File access ready' : session.status === 'online' ? 'File channel unavailable' : 'Desktop offline'}</span></section>
    ${!filesReady ? `<section class="panel files-connect-note"><strong>${session.status === 'online' ? 'File access is not connected' : 'Connect your desktop to browse files'}</strong><p>${session.connectionError ? escapeHtml(session.connectionError) : 'Refresh the session to reconnect remote file access.'}</p><button class="secondary" data-a="refresh">Reconnect desktop</button></section>` : ''}
    ${filesExplorerView()}`;
}

function clipboardPage(session: Session): string {
  const ready = Boolean(clipboardHub && clipboardHub.state === HubConnectionState.Connected);
  return `<section class="control-intro"><div><p class="eyebrow">CLIPBOARD</p><h2>Share clipboard text</h2><p>Send text to the desktop or request the current desktop clipboard.</p></div>
      <span class="file-connection ${ready ? 'ready' : ''}"><i></i>${ready ? 'Clipboard connected' : session.status === 'online' ? 'Clipboard channel unavailable' : 'Desktop offline'}</span></section>
    <section class="panel control-panel">
      <div class="control-panel-heading"><p class="eyebrow">TEXT TRANSFER</p><h3>Clipboard message</h3><p>Review or edit text before sending it between devices.</p></div>
      <label class="control-label" for="clipboard-text">Message</label>
      <textarea id="clipboard-text" rows="7" placeholder="Paste or type text to share…">${escapeHtml(clipboardText)}</textarea>
      <div class="clipboard-actions">
        <div class="clipboard-device-actions"><button class="secondary" data-a="clipboard-read-phone">Paste from phone</button><button class="secondary" data-a="clipboard-copy-phone" ${!clipboardText ? 'disabled' : ''}>Copy to phone</button></div>
        <div class="clipboard-remote-actions"><button class="primary" data-a="clipboard-send" ${!ready ? 'disabled' : ''}>Send to desktop</button><button class="secondary" data-a="clipboard-request" ${!ready ? 'disabled' : ''}>Get from desktop</button></div>
      </div>
      ${clipboardStatus ? `<p class="${clipboardStatus.startsWith('Clipboard error:') ? 'error' : 'hint'}">${escapeHtml(clipboardStatus)}</p>` : ''}
    </section>`;
}

function displayValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

type UsageMetric = { label: string; value: string; category: string; percent?: number };

function usageLabel(key: string): string {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  const commonLabels: Record<string, string> = {
    cpu: 'CPU',
    cpuusage: 'CPU usage',
    cpuusagepercent: 'CPU usage',
    cpuusagepercentage: 'CPU usage',
    cpuload: 'CPU load',
    cpuloadpercent: 'CPU load',
    ram: 'RAM',
    memory: 'Memory',
    memoryusage: 'Memory usage',
    usedmemory: 'Used memory',
    freememory: 'Free memory',
    totalmemory: 'Total memory',
    disk: 'Storage',
    diskusage: 'Storage used',
    diskusagepercent: 'Storage used',
    uptime: 'Uptime',
    hostname: 'Computer name',
    os: 'Operating system'
  };
  if (commonLabels[normalized]) return commonLabels[normalized];
  const words = key
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .split(/\s+/);
  return words.map(word => /^(cpu|ram|gpu|os|ip|io)$/i.test(word)
    ? word.toUpperCase()
    : `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`).join(' ');
}

function usageCategory(path: string): string {
  const key = path.toLowerCase();
  if (/\b(cpu|processor|core|thread)\b/.test(key)) return 'Processor';
  if (/\b(ram|memory|swap)\b/.test(key)) return 'Memory';
  if (/\b(disk|storage|volume|filesystem)\b/.test(key)) return 'Storage';
  if (/\b(network|wifi|ethernet|received|sent|bandwidth)\b/.test(key)) return 'Network';
  if (/\b(gpu|graphics|video)\b/.test(key)) return 'Graphics';
  if (/\b(battery|power)\b/.test(key)) return 'Power';
  if (/\b(uptime|system|host|computer|operating system|platform)\b/.test(key)) return 'System';
  return 'Other';
}

function formatUsageBytes(value: number): string {
  if (value < 1024) return `${value.toLocaleString()} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let scaled = value;
  let unit = 'B';
  for (const nextUnit of units) {
    scaled /= 1024;
    unit = nextUnit;
    if (Math.abs(scaled) < 1024) break;
  }
  return `${scaled.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit}`;
}

function usageMetricValue(key: string, value: unknown): { value: string; percent?: number } {
  if (typeof value === 'number') {
    if (/percent|percentage|pct/i.test(key)) {
      return {
        value: `${value.toLocaleString(undefined, { maximumFractionDigits: 1 })}%`,
        percent: Math.max(0, Math.min(100, value))
      };
    }
    if (/bytes?$/i.test(key)) return { value: formatUsageBytes(value) };
    if (/milliseconds?|(?:^|[_\s])ms$/i.test(key)) return { value: `${value.toLocaleString()} ms` };
    if (/seconds?|(?:^|[_\s])sec$/i.test(key)) return { value: `${value.toLocaleString()} s` };
    return { value: value.toLocaleString(undefined, { maximumFractionDigits: 2 }) };
  }
  if (typeof value === 'boolean') {
    const stateLabel = /enabled|available|connected|running|active/i.test(key);
    return { value: stateLabel ? value ? 'On' : 'Off' : value ? 'Yes' : 'No' };
  }
  if (value === null || value === undefined) return { value: 'Not reported' };
  return { value: displayValue(value) };
}

function collectUsageMetrics(value: unknown, path: string, metrics: UsageMetric[], depth = 0): void {
  if (metrics.length >= 40) return;
  if (typeof value === 'string' && depth < 3 && /^[\s]*[{\[]/.test(value)) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === 'object') {
        collectUsageMetrics(parsed, path, metrics, depth + 1);
        return;
      }
    } catch {
      // Keep malformed JSON-like strings visible as ordinary report values.
    }
  }
  if (value && typeof value === 'object' && depth < 3) {
    if (Array.isArray(value)) {
      if (value.length && value.every(item => item === null || ['string', 'number', 'boolean'].includes(typeof item))) {
        metrics.push({ label: usageLabel(path || 'Values'), value: value.map(displayValue).join(', '), category: usageCategory(path) });
        return;
      }
      value.forEach((item, index) => collectUsageMetrics(item, `${path} item ${index + 1}`.trim(), metrics, depth + 1));
      if (value.length === 0) metrics.push({ label: usageLabel(path || 'Values'), value: 'None', category: usageCategory(path) });
      return;
    }
    const fields = Object.entries(value as Record<string, unknown>);
    if (fields.length) {
      for (const [key, item] of fields) {
        const nextPath = path ? `${path} ${usageLabel(key)}` : usageLabel(key);
        collectUsageMetrics(item, nextPath, metrics, depth + 1);
      }
      return;
    }
  }
  const formatted = usageMetricValue(path, value);
  metrics.push({ label: usageLabel(path || 'Value'), ...formatted, category: usageCategory(path) });
}

function systemUsageView(): string {
  if (systemUsage === undefined) return `<div class="system-empty"><span aria-hidden="true">◴</span><strong>${systemUsageSharing === false ? 'System sharing is off' : 'Waiting for a system report'}</strong><p>${systemUsageSharing === false ? 'Enable system usage sharing in the desktop app settings.' : 'The first reading will appear here when the desktop responds.'}</p></div>`;
  const sample = parseSystemSample(systemUsage);
  if (sample) {
    const percentCard = (label: string, value: number | null, key: 'cpu' | 'memory' | 'disk', icon: string) => {
      const readings = systemHistory.map(item => item[key]);
      const lastMissing = readings.lastIndexOf(null);
      const points = readings.slice(lastMissing + 1) as number[];
      const graph = points.length > 1 ? `<svg class="system-sparkline" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true"><polyline points="${points.map((point, i) => `${(i * 100 / (points.length - 1)).toFixed(1)},${(29 - point * .28).toFixed(1)}`).join(' ')}"/></svg>` : '';
      return `<article class="system-metric ${key}"><div class="system-metric-top"><span class="system-metric-icon" aria-hidden="true">${icon}</span><span>${label}</span></div><strong>${value === null ? '—' : `${value.toLocaleString(undefined, { maximumFractionDigits: 1 })}<small>%</small>`}</strong><span class="system-metric-caption">${value === null ? 'Not reported' : 'Current usage'}</span>${value === null ? '' : `<div class="system-meter" role="meter" aria-label="${label} usage" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${value}"><i style="width:${value}%"></i></div>`}${graph}</article>`;
    };
    return `<div class="system-dashboard"><div class="system-metric-grid">${percentCard('Processor', sample.cpu, 'cpu', '◈')}${percentCard('Memory', sample.memory, 'memory', '▦')}${percentCard('Storage', sample.disk, 'disk', '▤')}</div><section class="system-network"><div class="system-network-heading"><span class="system-metric-icon" aria-hidden="true">⇅</span><div><strong>Network activity</strong><p>Current transfer speed</p></div></div><div class="system-network-values"><div><span>↓ Download</span><strong>${formatRate(sample.download)}</strong></div><div><span>↑ Upload</span><strong>${formatRate(sample.upload)}</strong></div></div></section></div><details class="usage-raw"><summary>Raw report</summary><pre class="usage-data">${escapeHtml(displayValue(systemUsage))}</pre></details>`;
  }
  const metrics: UsageMetric[] = [];
  collectUsageMetrics(systemUsage, '', metrics);
  const categoryOrder = ['Processor', 'Memory', 'Storage', 'Network', 'Graphics', 'Power', 'System', 'Other'];
  const groups = categoryOrder.map(category => {
    const items = metrics.filter(metric => metric.category === category);
    if (!items.length) return '';
    return `<section class="usage-group"><h3>${category}</h3><div class="usage-grid">${items.map(metric =>
      `<article class="usage-card"><span>${escapeHtml(metric.label)}</span><strong>${escapeHtml(metric.value)}</strong>${metric.percent === undefined ? '' : `<div class="usage-meter" role="meter" aria-label="${escapeHtml(metric.label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${metric.percent}"><i style="width:${metric.percent}%"></i></div>`}</article>`
    ).join('')}</div></section>`;
  }).join('');
  return `<div class="usage-groups">${groups || `<pre class="usage-data">${escapeHtml(displayValue(systemUsage))}</pre>`}
    <details class="usage-raw"><summary>Raw report</summary><pre class="usage-data">${escapeHtml(displayValue(systemUsage))}</pre></details></div>`;
}

function systemPage(session: Session): string {
  const ready = Boolean(terminalHub && terminalHub.state === HubConnectionState.Connected && session.status === 'online');
  return `<section class="control-intro"><div><p class="eyebrow">SYSTEM USAGE</p><h2>Desktop resources</h2><p>Monitor processor, memory, storage, and other reported details.</p></div>
      <span class="file-connection ${ready ? 'ready' : ''}"><i></i>${ready ? 'Terminal connected' : 'Desktop offline'}</span></section>
    <section class="panel control-panel system-panel">
      <div class="system-overview"><div><p class="eyebrow">RESOURCE MONITOR</p><h3>System overview</h3><span id="system-updated">${systemUpdateLabel()}</span></div><span id="system-live-state" class="system-live-state">${systemLiveLabel()}</span></div>
      <div class="system-actions"><button class="primary" data-a="system-refresh" ${!ready || systemUsageSharing === false ? 'disabled' : ''}>Refresh now</button><button class="secondary" data-a="system-monitor" aria-pressed="${systemMonitoring}">${systemMonitoring ? 'Pause updates' : 'Resume updates'}</button></div>
      <p class="system-permission">${systemUsageSharing === false ? 'Enable system usage sharing in the desktop app settings.' : systemUsageSharing === undefined ? 'Checking desktop sharing settings…' : systemMonitoring ? 'Updates every 5 seconds while this screen is open.' : 'Automatic updates are paused.'}</p>
      <p id="system-status" role="status" class="${systemUsageStatus.startsWith('System usage error:') ? 'error' : 'hint'}" ${systemUsageStatus ? '' : 'hidden'}>${escapeHtml(systemUsageStatus)}</p>
      <div class="usage-report" id="system-report">${systemUsageView()}</div>
    </section>`;
}

function systemUpdateLabel(): string {
  if (!systemUsageReceivedAt) return 'No readings yet';
  const seconds = Math.max(0, Math.floor((Date.now() - systemUsageReceivedAt) / 1000));
  return seconds < 5 ? 'Updated just now' : `Updated ${seconds} seconds ago`;
}

function systemLiveLabel(): string {
  if (current()?.status !== 'online') return 'Offline';
  if (systemUsageSharing === false) return 'Sharing off';
  if (systemUsageSharing === undefined) return 'Checking';
  if (!systemMonitoring) return 'Paused';
  if (!systemUsageReceivedAt) return 'Waiting';
  return Date.now() - systemUsageReceivedAt > 15_000 ? 'Waiting for update' : '● Live';
}

function updateSystemReport(): void {
  const report = document.querySelector<HTMLElement>('#system-report');
  if (!report) return;
  const previousRaw = report.querySelector<HTMLDetailsElement>('.usage-raw');
  report.innerHTML = systemUsageView();
  const raw = report.querySelector<HTMLDetailsElement>('.usage-raw');
  if (raw && previousRaw) {
    const previousData = previousRaw.querySelector('pre');
    if (previousData) previousData.textContent = displayValue(systemUsage);
    raw.replaceWith(previousRaw);
  }
  updateSystemClock();
  const status = document.querySelector<HTMLElement>('#system-status');
  if (status) {
    status.textContent = systemUsageStatus;
    status.hidden = !systemUsageStatus;
    status.className = systemUsageStatus.startsWith('System usage error:') ? 'error' : 'hint';
  }
}

function updateSystemClock(): void {
  const updated = document.querySelector<HTMLElement>('#system-updated');
  const state = document.querySelector<HTMLElement>('#system-live-state');
  if (updated) updated.textContent = systemUpdateLabel();
  if (state) {
    state.textContent = systemLiveLabel();
    state.classList.toggle('live', state.textContent === '● Live');
  }
}

function getProgramField(program: unknown, names: string[]): string {
  if (!program || typeof program !== 'object' || Array.isArray(program)) return '';
  const record = program as Record<string, unknown>;
  const fields = Object.entries(record);
  for (const name of names) {
    const normalizedName = name.toLowerCase().replace(/[^a-z0-9]/g, '');
    const value = fields.find(([key]) => key.toLowerCase().replace(/[^a-z0-9]/g, '') === normalizedName)?.[1];
    if (typeof value === 'string' || typeof value === 'number') return String(value);
  }
  return '';
}

function programsPage(session: Session): string {
  const ready = Boolean(terminalHub && terminalHub.state === HubConnectionState.Connected && session.status === 'online');
  const filteredPrograms = programItems?.filter(program => displayValue(program).toLowerCase().includes(programFilter.trim().toLowerCase())) || [];
  const programs = filteredPrograms.map((program, index) => {
    const name = getProgramField(program, ['name', 'displayName', 'title', 'programName']) || `Program ${index + 1}`;
    const description = getProgramField(program, ['path', 'command', 'description', 'publisher']);
    const programId = getProgramField(program, ['id', 'programId', 'appId', 'applicationId']);
    const processId = getProgramField(program, ['pid', 'processId', 'processIdentifier', 'runningProcessId']) ||
      (programId ? knownRunningProcesses.get(programId) || '' : '');
    const stopTarget = processId || programId;
    const state = getProgramField(program, ['status', 'state']).toLowerCase();
    const runningFlag = program && typeof program === 'object' && !Array.isArray(program)
      ? Object.entries(program as Record<string, unknown>).find(([key]) =>
        ['isrunning', 'running', 'isactive'].includes(key.toLowerCase().replace(/[^a-z0-9]/g, '')))?.[1]
      : undefined;
    const isRunning = Boolean(processId) || runningFlag === true || state === 'running' || state === 'active' ||
      (programId ? knownRunningPrograms.has(programId) : false);
    return `<article class="program-card" data-program-search="${escapeHtml(displayValue(program).toLowerCase())}"><div class="program-copy"><strong>${escapeHtml(name)}</strong>${description ? `<code>${escapeHtml(description)}</code>` : ''}${processId ? `<small>Process ID: ${escapeHtml(processId)}</small>` : ''}</div>
      ${isRunning ? '<span class="program-state running">Running</span>' : programId ? '<span class="program-state">Stopped</span>' : ''}
      ${programId ? `<button class="secondary" data-a="program-start" data-program-id="${escapeHtml(programId)}" ${!ready || isRunning ? 'disabled' : ''}>Start</button>` : ''}
      ${stopTarget ? `<button class="danger" data-a="program-stop" data-process-id="${escapeHtml(stopTarget)}" ${!ready ? 'disabled' : ''}>Stop</button>` : ''}
      ${isRunning && !processId ? '<small class="program-stop-note">Stop will use the program ID because the desktop did not provide a process ID.</small>' : ''}
      ${program && typeof program === 'object' ? `<details class="program-details"><summary>Details</summary><pre>${escapeHtml(displayValue(program))}</pre></details>` : ''}
    </article>`;
  }).join('');
  return `<section class="control-intro"><div><p class="eyebrow">REMOTE PROGRAMS</p><h2>Programs on desktop</h2><p>Start an available app or stop its process. Stop uses the process ID when the desktop reports one.</p></div>
      <span class="file-connection ${ready ? 'ready' : ''}"><i></i>${ready ? 'Terminal connected' : 'Desktop offline'}</span></section>
    <section class="panel control-panel"><div class="program-toolbar"><label class="program-filter">Find a program<input id="program-filter" value="${escapeHtml(programFilter)}" placeholder="Search by name or path" ${programItems === undefined ? 'disabled' : ''}></label><button class="secondary" data-a="program-refresh" ${!ready || activeProgramRequestId ? 'disabled' : ''}>${activeProgramRequestId ? 'Loading…' : 'Refresh list'}</button></div>
      ${programStatus ? `<p class="${programStatus.startsWith('Programs error:') ? 'error' : 'hint'}">${escapeHtml(programStatus)}</p>` : ''}
      <div class="program-list">${programItems === undefined
        ? '<p class="empty control-empty">Your desktop program list will appear here.</p>'
        : `${programs}<p class="empty control-empty" id="program-filter-empty" ${filteredPrograms.length ? 'hidden' : ''}>${programItems.length && programFilter ? 'No programs match your search.' : 'No programs were reported.'}</p>`}</div></section>`;
}

function toolsPage(session: Session): string {
  const panels: Record<UtilityTab, string> = {
    clipboard: clipboardPage(session),
    system: systemPage(session),
    programs: programsPage(session)
  };
  const names: Record<UtilityTab, string> = {
    clipboard: 'Clipboard',
    system: 'System',
    programs: 'Programs'
  };
  return `<nav class="tool-tabs" aria-label="Remote tools">${(Object.keys(names) as UtilityTab[]).map(name =>
    `<button type="button" data-a="tool-tab" data-tool-tab="${name}" aria-pressed="${utilityTab === name}" class="${utilityTab === name ? 'selected' : ''}">${names[name]}</button>`
  ).join('')}</nav>${panels[utilityTab]}`;
}

function sessionPage(session: Session): string {
  return `<section class="panel"><h2>Session details</h2><dl class="details"><dt>Session ID</dt><dd><code>${escapeHtml(session.id)}</code></dd><dt>Desktop</dt><dd>${escapeHtml(session.host)}</dd><dt>Operating system</dt><dd>${escapeHtml(session.os)}</dd><dt>Connection</dt><dd>${pill(session.status)}</dd><dt>Workspace</dt><dd><code>${escapeHtml(session.workspacePath || 'Not selected')}</code></dd></dl><button class="secondary" data-a="refresh">Refresh session</button></section>`;
}

function sessionPageFor(session: Session): string {
  const content = tab === 'terminal' ? terminalPage(session)
    : tab === 'screen' ? screenControl.view(session.status === 'online' && Boolean(sessionToken))
    : tab === 'files' ? filesPage(session)
      : tab === 'tools' ? toolsPage(session)
        : tab === 'agent' ? agentPage(session)
          : sessionPage(session);
  return head(`<section class="session-header"><button class="back" data-a="home" aria-label="Back to saved desktops">‹</button><div><p class="eyebrow">${escapeHtml(session.os)} DESKTOP</p><h1>${escapeHtml(session.name)}</h1><p class="session-meta">${escapeHtml(session.host)} · ${pill(session.status)}</p></div><button class="danger" data-a="leave">Disconnect</button></section>
    ${session.connectionError ? `<p class="error connection-error">${escapeHtml(session.connectionError)}</p>` : ''}
    <nav class="tabs" aria-label="Session navigation">${(['terminal', 'screen', 'agent', 'files', 'tools', 'session'] as Tab[]).map(name => `<button type="button" data-a="tab" data-tab="${name}" aria-current="${tab === name ? 'page' : 'false'}" class="${tab === name ? 'selected' : ''}"><span class="tab-icon">${tabIcon(name)}</span><span class="tab-label">${name === 'agent' ? 'Jack' : name[0].toUpperCase() + name.slice(1)}</span></button>`).join('')}</nav>${content}`, 'session-shell');
}

function render(): void {
  app!.innerHTML = active && current() ? sessionPageFor(current()!) : homePage();
  bind();
  if (tab === 'screen') screenControl.bind();
}

function scrollToAgentActivity(): void {
  window.requestAnimationFrame(() => {
    const target = document.querySelector<HTMLElement>('.approval-card') ||
      document.querySelector<HTMLElement>('.agent-live') ||
      document.querySelector<HTMLElement>('#agent-transcript');
    target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

function scrollToAgentTranscript(): void {
  window.requestAnimationFrame(() => {
    document.querySelector<HTMLElement>('#agent-transcript')
      ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

function scrollToAgentWorkspace(): void {
  window.requestAnimationFrame(() => {
    document.querySelector<HTMLElement>('.agent-workspace')
      ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

function updateAgentElapsed(): void {
  const elapsed = Math.max(0, Math.floor((Date.now() - agentStartedAt) / 1000));
  const minutes = Math.floor(elapsed / 60);
  const seconds = String(elapsed % 60).padStart(2, '0');
  const timer = document.querySelector<HTMLElement>('#agent-live-elapsed');
  if (timer) timer.textContent = `${minutes}:${seconds}`;
}

function clearAgentProgress(): void {
  if (agentElapsedTimer !== undefined) {
    window.clearInterval(agentElapsedTimer);
    agentElapsedTimer = undefined;
  }
  agentProgressText = '';
  agentStartedAt = 0;
}

function newHub(url: string): HubConnection {
  return new HubConnectionBuilder()
    .withUrl(url, { accessTokenFactory: () => sessionToken, transport: HttpTransportType.WebSockets })
    .withHubProtocol(new MessagePackHubProtocol())
    .withAutomaticReconnect([0, 2000, 5000, 10000])
    .configureLogging(LogLevel.Warning)
    .build();
}

function appendOutput(chunk: string): void {
  if (!chunk) return;
  const cleanChunk = terminalOutputSanitizer.write(chunk);
  if (!cleanChunk) return;
  output = `${output}${cleanChunk}`.slice(-300_000);
  if (runningCommand) runningCommand.output = `${runningCommand.output}${cleanChunk}`.slice(-40_000);
  if (active && current()) {
    const terminal = document.querySelector<HTMLPreElement>('#terminal-output');
    if (terminal) {
      terminal.textContent = output;
      if (terminalFollowOutput) terminal.scrollTop = terminal.scrollHeight;
      const jumpButton = document.querySelector<HTMLButtonElement>('.terminal-jump');
      if (jumpButton) jumpButton.hidden = terminalFollowOutput;
    }
    const commandOutput = document.querySelector<HTMLPreElement>('.command-output');
    if (commandOutput && runningCommand) commandOutput.textContent = runningCommand.output || 'Waiting for terminal output…';
  }
  const run = runningCommand;
  if (run?.marker) {
    if (hasDesktopCommandBlock(run.output)) {
      if (run.timer !== undefined) window.clearTimeout(run.timer);
      runningCommand = undefined;
      if (voiceMode) interruptedVoiceTasks.set(agentGeneration, 'blocked');
      agentGeneration += 1;
      agentRunning = false;
      clearAgentProgress();
      if (!voiceMode) releaseBackgroundSession();
      run.resolve('The desktop blocked this command; it was not run.');
      addConversation('status', 'The desktop blocked this command. The task stopped; no further actions were run.');
      return;
    }
    const completion = findCommandCompletion(run.output, run.marker);
    if (completion !== undefined) {
      if (run.timer !== undefined) window.clearTimeout(run.timer);
      runningCommand = undefined;
      const blocked = /this command is blocked/i.test(completion);
      run.resolve(`${blocked ? 'The desktop reported the command was blocked.' : 'The shell returned after the command; exit status was not captured.'}\nCaptured output:\n${completion.slice(-20_000) || '(no output)'}`);
      addConversation('status', blocked ? 'The desktop blocked this command.' : 'The shell returned after the command.');
    }
  }
}

async function executeAutomaticCommand(command: string, reason: string, allowed: () => boolean): Promise<string> {
  const session = current();
  const hub = terminalHub;
  if (!allowed() || !session || !hub || hub.state !== HubConnectionState.Connected) throw new Error('The desktop is not connected or the agent was stopped.');
  if (runningCommand || pendingAction) throw new Error('Finish the current action before starting another.');
  const random = crypto.getRandomValues(new Uint8Array(16));
  const marker = `RTDONE_${Array.from(random, value => value.toString(16).padStart(2, '0')).join('')}`;
  const commandLine = buildCompletionCommand(command, /windows/i.test(session.os), marker);
  return new Promise<string>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      if (runningCommand?.marker !== marker) return;
      runningCommand = undefined;
      if (voiceMode) interruptedVoiceTasks.set(agentGeneration, 'timeout');
      agentGeneration += 1;
      agentRunning = false;
      clearAgentProgress();
      if (!voiceMode) releaseBackgroundSession();
      addConversation('status', 'Command timed out. It may still be running on the desktop; the agent stopped and did not run further actions.');
      resolve('The command did not report completion and may still be running. The agent stopped.');
      render();
    }, 120_000);
    runningCommand = { command, output: '', resolve, marker, timer };
    addConversation('status', `Running automatically: ${reason}\n${command}`);
    if (!allowed()) {
      window.clearTimeout(timer);
      runningCommand = undefined;
      reject(new Error('The agent was stopped before the command was sent.'));
      return;
    }
    void hub.invoke('SendCommand', session.id, `${commandLine}\r\n`).catch(error => {
      if (runningCommand?.marker !== marker) return;
      window.clearTimeout(timer);
      runningCommand = undefined;
      reject(error instanceof Error ? error : new Error(String(error)));
      if (tab === 'agent') render();
    });
  });
}

function abortAutomaticCommand(message: string): void {
  const run = runningCommand;
  if (!run?.marker) return;
  if (run.timer !== undefined) window.clearTimeout(run.timer);
  runningCommand = undefined;
  if (voiceMode) interruptedVoiceTasks.set(agentGeneration, 'disconnected');
  agentGeneration += 1;
  agentRunning = false;
  clearAgentProgress();
  if (!voiceMode) releaseBackgroundSession();
  run.resolve(message);
  addConversation('status', message);
}

function resolvePendingResult<T>(map: Map<string, PendingResult<T>>, id: string, value: T): void {
  const pending = map.get(id);
  if (!pending) return;
  window.clearTimeout(pending.timer);
  map.delete(id);
  pending.resolve(value);
}

function rejectPendingResult<T>(map: Map<string, PendingResult<T>>, id: string, error: Error): void {
  const pending = map.get(id);
  if (!pending) return;
  window.clearTimeout(pending.timer);
  map.delete(id);
  pending.reject(error);
}

function settleAllPending(error: Error): void {
  for (const [id] of pendingListings) rejectPendingResult(pendingListings, id, error);
  for (const [id] of pendingFileResults) rejectPendingResult(pendingFileResults, id, error);
  for (const [id, pending] of pendingDownloads) {
    window.clearTimeout(pending.timer);
    pendingDownloads.delete(id);
    pending.reject(error);
  }
}

function parsePairingPayload(raw: string, sessionIdInput = false): PairingPayload {
  const value = raw.trim();
  if (!value) throw new Error('Enter a pairing code or scan the desktop QR code.');

  if (value.startsWith('{')) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(value) as Record<string, unknown>;
    } catch {
      throw new Error('The QR code does not contain valid pairing data.');
    }
    const pairingCode = typeof parsed.pairingCode === 'string' ? parsed.pairingCode.trim() : '';
    if (!pairingCode) throw new Error('The QR code is missing its pairing code.');
    return {
      pairingCode,
      serverUrl: typeof parsed.serverUrl === 'string' ? parsed.serverUrl : undefined,
      pairingToken: typeof parsed.qrPairingToken === 'string'
        ? parsed.qrPairingToken
        : typeof parsed.pairingToken === 'string' ? parsed.pairingToken : undefined,
      hostname: typeof parsed.hostname === 'string' ? parsed.hostname : undefined,
      os: typeof parsed.os === 'string' ? parsed.os : undefined
    };
  }

  return { pairingCode: value.replace(/[\s-]/g, '').toUpperCase(), sessionIdInput };
}

function normalizeRelayUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Relay server URL is not valid.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Relay server URL must use HTTP or HTTPS and cannot include credentials.');
  }
  return url.toString().replace(/\/+$/, '');
}

function normalizeAiBaseUrl(value: string): string {
  let baseUrl = value.trim();
  if ((baseUrl.startsWith('"') && baseUrl.endsWith('"')) ||
      (baseUrl.startsWith("'") && baseUrl.endsWith("'"))) {
    baseUrl = baseUrl.slice(1, -1).trim();
  }
  if (!baseUrl || /\s/.test(baseUrl)) {
    throw new Error('Paste only the HTTPS API base URL; surrounding quotes are optional, but spaces are not allowed.');
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error('Enter a valid HTTPS API base URL.');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('AI API base URL must use HTTPS and cannot include credentials, a query, or a fragment.');
  }
  return baseUrl.replace(/\/+$/, '');
}

async function pairDesktop(payload: PairingPayload, desktopName: string): Promise<void> {
  const baseUrl = normalizeRelayUrl(payload.serverUrl || store.serverUrl);
  const route = payload.sessionIdInput ? 'session' : 'pairing';
  const response = await fetch(`${baseUrl}/api/${route}/${encodeURIComponent(payload.pairingCode)}/scan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceName: store.deviceName,
      platform: 'android',
      qrPairingToken: payload.pairingToken || undefined
    })
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({ error: response.statusText })) as { error?: string };
    throw new Error(body.error || response.statusText);
  }
  const pairing = await response.json() as PairingResponse;
  if (!pairing.sessionToken) throw new Error('The relay did not return a session token.');

  const sessionId = pairing.sessionId || payload.pairingCode;
  if (payload.pairingToken && Capacitor.isNativePlatform()) {
    await aiProvider.storeSessionPairingToken({ sessionId, pairingToken: payload.pairingToken });
  }
  const host = pairing.hostname || payload.hostname || desktopName || sessionId;
  const session: Session = {
    id: sessionId,
    name: desktopName || host,
    host,
    os: pairing.os || payload.os || 'Desktop',
    status: 'connecting',
    serverUrl: baseUrl
  };
  store.serverUrl = baseUrl;
  store.sessions = [session, ...store.sessions.filter(item => item.id !== sessionId)];
  store.activeSessionId = sessionId;
  pairingStatus = '';
  save();
  active = sessionId;
  location.hash = sessionId;
  render();
  await connect(session, pairing);
}

async function scanQrPairing(): Promise<void> {
  pairingStatus = '';
  try {
    const result = await CapacitorBarcodeScanner.scanBarcode({
      hint: CapacitorBarcodeScannerTypeHint.QR_CODE,
      scanInstructions: 'Scan the pairing QR code displayed by Remote Terminal.',
      scanText: 'Scan QR code'
    });
    const payload = parsePairingPayload(result.ScanResult);
    await pairDesktop(payload, '');
  } catch (error) {
    pairingStatus = `QR scan failed: ${error instanceof Error ? error.message : String(error)}`;
    render();
  }
}

async function connect(session: Session, initialPairing?: PairingResponse): Promise<void> {
  terminalOutputSanitizer.reset();
  session.status = 'connecting';
  session.connectionError = undefined;
  save();
  render();
  const relayBaseUrl = session.serverUrl || store.serverUrl;
  appendOutput(`\nConnecting to ${session.host} through ${relayBaseUrl}…`);
  try {
    let pairing = initialPairing;
    if (!pairing) {
      const pairingToken = Capacitor.isNativePlatform()
        ? (await aiProvider.getSessionPairingToken({ sessionId: session.id })).pairingToken
        : undefined;
      const response = await fetch(`${relayBaseUrl.replace(/\/$/, '')}/api/session/${encodeURIComponent(session.id)}/scan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceName: store.deviceName,
          platform: 'android',
          qrPairingToken: pairingToken
        })
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({ error: response.statusText })) as { error?: string };
        throw new Error(body.error || response.statusText);
      }
      pairing = await response.json() as PairingResponse;
    }
    if (!pairing.sessionToken) throw new Error('The relay did not return a session token.');
    sessionToken = pairing.sessionToken;
    if (pairing.hostname) session.host = pairing.hostname;
    if (pairing.os) session.os = pairing.os;
    const baseUrl = normalizeRelayUrl(pairing.serverUrl || relayBaseUrl);
    session.serverUrl = baseUrl;
    save();
    const previousTerminalHub = terminalHub;
    terminalHub = undefined;
    await previousTerminalHub?.stop();
    const activeTerminalHub = newHub(`${baseUrl}${pairing.sessionWatch || '/terminalHub'}`);
    terminalHub = activeTerminalHub;
    const onTerminalOutput = (...args: unknown[]) => {
      if (terminalHub !== activeTerminalHub) return;
      const chunk = args.find(value => typeof value === 'string');
      if (typeof chunk === 'string') appendOutput(chunk);
    };
    for (const event of ['ReceiveOutput', 'TerminalOutput', 'ShellOutput', 'Output']) activeTerminalHub.on(event, onTerminalOutput);
    activeTerminalHub.on('ReceiveSystemUsage', (...args: unknown[]) => {
      if (terminalHub !== activeTerminalHub) return;
      systemUsage = args.length === 1 ? args[0] : args;
      systemUsageReceivedAt = Date.now();
      const sample = parseSystemSample(systemUsage);
      if (sample) systemHistory = [...systemHistory, sample].slice(-30);
      activeSystemUsageRequestId = '';
      systemUsageStatus = '';
      if (tab === 'tools' && utilityTab === 'system') updateSystemReport();
    });
    activeTerminalHub.on('ReceiveSystemUsageSharing', (...args: unknown[]) => {
      if (terminalHub !== activeTerminalHub) return;
      const state = args.find(value => typeof value === 'boolean');
      if (typeof state === 'boolean') {
        systemSharingCheckGeneration++;
        systemUsageSharing = state;
        systemUsageStatus = '';
        if (!state) activeSystemUsageRequestId = '';
      }
      if (tab === 'tools' && utilityTab === 'system') {
        render();
        if (state && systemMonitoring) void refreshSystemUsage(true);
      }
    });
    activeTerminalHub.on('ProgramListResult', (requestId: string, result: unknown) => {
      if (terminalHub !== activeTerminalHub || requestId !== activeProgramRequestId) return;
      const report = result && typeof result === 'object' ? result as Record<string, unknown> : undefined;
      const items = Array.isArray(result) ? result : report?.items ?? report?.programs;
      if (Array.isArray(items)) {
        programItems = items;
        programStatus = '';
      } else {
        programItems = [];
        programStatus = 'Programs error: The desktop returned an invalid program list.';
      }
      activeProgramRequestId = '';
      if (tab === 'tools' && utilityTab === 'programs') render();
    });
    activeTerminalHub.on('ProgramActionResult', (requestId: string, result: unknown) => {
      if (terminalHub !== activeTerminalHub || requestId !== activeProgramActionRequestId) return;
      const report = result && typeof result === 'object' ? result as Record<string, unknown> : undefined;
      const message = getProgramField(result, ['message', 'errorMessage', 'description']) || displayValue(result);
      const failed = report?.success === false || report?.Success === false;
      programStatus = failed
        ? `Programs error: ${message || 'The desktop rejected the program action.'}`
        : message || 'Program action completed.';
      const completedAction = activeProgramAction;
      activeProgramAction = undefined;
      activeProgramActionRequestId = '';
      if (!failed && completedAction?.action === 'start') {
        knownRunningPrograms.add(completedAction.target);
        const processId = getProgramField(result, ['pid', 'processId', 'processIdentifier', 'runningProcessId']);
        if (processId) knownRunningProcesses.set(completedAction.target, processId);
      } else if (!failed && completedAction?.action === 'stop') {
        knownRunningPrograms.delete(completedAction.target);
        for (const [programId, processId] of knownRunningProcesses) {
          if (programId === completedAction.target || processId === completedAction.target) {
            knownRunningProcesses.delete(programId);
            knownRunningPrograms.delete(programId);
          }
        }
      }
      if (tab === 'tools' && utilityTab === 'programs') render();
      if (!failed && current()?.id === session.id) window.setTimeout(() => void refreshPrograms(), 500);
    });
    activeTerminalHub.onreconnecting(() => {
      if (terminalHub !== activeTerminalHub) return;
      if (screenControl.isActive()) void screenControl.stop();
      abortAutomaticCommand('Desktop connection interrupted. The command may still be running; the agent stopped.');
      terminalOutputSanitizer.reset();
      session.status = 'connecting';
      systemUsageSharing = undefined;
      activeSystemUsageRequestId = '';
      session.connectionError = undefined;
      save();
      render();
    });
    activeTerminalHub.onreconnected(() => {
      if (terminalHub !== activeTerminalHub) return;
      void activeTerminalHub.invoke('ActivateSession', session.id, store.deviceName).then(() => {
        if (terminalHub !== activeTerminalHub) return;
        session.status = 'online';
        session.connectionError = undefined;
        save();
        render();
        if (tab === 'tools' && utilityTab === 'system') void checkSystemSharing();
      }).catch(error => {
        if (terminalHub !== activeTerminalHub) return;
        session.status = 'offline';
        session.connectionError = `Desktop could not reconnect: ${error instanceof Error ? error.message : String(error)}`;
        save();
        render();
      });
    });
    activeTerminalHub.onclose(() => {
      if (terminalHub !== activeTerminalHub) return;
      if (screenControl.isActive()) void screenControl.stop();
      abortAutomaticCommand('Desktop connection closed. The command may still be running; the agent stopped.');
      session.status = 'offline';
      session.connectionError = 'The desktop connection was closed.';
      settleAllPending(new Error('The desktop connection was closed.'));
      save();
      render();
    });
    await activeTerminalHub.start();
    await activeTerminalHub.invoke('ActivateSession', session.id, store.deviceName);
    session.status = 'online';
    save();
    render();
    appendOutput('\nRemote terminal connected.');

    const previousClipboardHub = clipboardHub;
    clipboardHub = undefined;
    await previousClipboardHub?.stop();
    const activeClipboardHub = newHub(`${baseUrl}/clipboardHub`);
    activeClipboardHub.on('DesktopClipboard', (...args: unknown[]) => {
      if (clipboardHub !== activeClipboardHub) return;
      const value = [...args].reverse().find(item => typeof item === 'string');
      if (typeof value === 'string') {
        clipboardText = value;
        clipboardStatus = 'Desktop clipboard received.';
        clipboardRequestGeneration += 1;
        if (tab === 'tools' && utilityTab === 'clipboard') render();
      }
    });
    try {
      await activeClipboardHub.start();
      await activeClipboardHub.invoke('BindMobileChannel', session.id);
      clipboardHub = activeClipboardHub;
      clipboardStatus = '';
    } catch (error) {
      clipboardStatus = `Clipboard error: ${error instanceof Error ? error.message : String(error)}`;
      await activeClipboardHub.stop();
    }

    const previousFilesHub = filesHub;
    filesHub = undefined;
    await previousFilesHub?.stop();
    const activeFilesHub = newHub(`${baseUrl}/filesHub`);
    activeFilesHub.on('DirectoryListResult', (requestId: string, result: DirectoryListing) => {
      resolvePendingResult(pendingListings, requestId, result);
    });
    activeFilesHub.on('FileOperationResult', (requestId: string, result: FileOperationResult) => {
      resolvePendingResult(pendingFileResults, requestId, result);
    });
    activeFilesHub.on('ReceiveFileChunk', (transferId: string, offset: number, data: string, isLast: boolean, errorMessage: string | null, totalSize: number) => {
      handleDownloadChunk(transferId, offset, data, isLast, errorMessage, totalSize);
    });
    activeFilesHub.onreconnecting(() => {
      if (filesHub !== activeFilesHub) return;
      settleAllPending(new Error('The desktop file connection is reconnecting.'));
      if (tab === 'files') render();
    });
    activeFilesHub.onreconnected(() => {
      if (filesHub !== activeFilesHub) return;
      void activeFilesHub.invoke('BindMobileChannel', session.id).then(() => {
        if (filesHub !== activeFilesHub) return;
        session.connectionError = undefined;
        if (tab === 'files') render();
      }).catch(error => {
        if (filesHub !== activeFilesHub) return;
        filesHub = undefined;
        session.connectionError = `File access could not reconnect: ${error instanceof Error ? error.message : String(error)}`;
        void activeFilesHub.stop();
        if (tab === 'files') render();
      });
    });
    activeFilesHub.onclose(() => {
      if (filesHub !== activeFilesHub) return;
      filesHub = undefined;
      settleAllPending(new Error('The desktop file connection was closed.'));
      if (tab === 'files') render();
    });
    try {
      await activeFilesHub.start();
      await activeFilesHub.invoke('BindMobileChannel', session.id);
      filesHub = activeFilesHub;
      if (tab === 'files') render();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await activeFilesHub.stop();
      session.connectionError = `Terminal is connected, but remote file access failed: ${message}`;
      appendOutput(`\n${session.connectionError}`);
      if (terminalHub === activeTerminalHub && activeTerminalHub.state === HubConnectionState.Connected) {
        session.status = 'online';
        save();
        render();
        return;
      }
      throw error;
    }
  } catch (error) {
    session.status = 'offline';
    const message = error instanceof Error ? error.message : String(error);
    session.connectionError = message;
    appendOutput(`\nConnection failed: ${message}`);
    save();
    render();
    throw error;
  }
}

function promiseWithTimeout<T>(map: Map<string, PendingResult<T>>, id: string, label: string, timeoutMs = 20_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      map.delete(id);
      reject(new Error(`${label} timed out.`));
    }, timeoutMs);
    map.set(id, { resolve, reject, timer });
  });
}

async function requestDirectory(path: string): Promise<DirectoryListing> {
  const session = current();
  if (!session || !filesHub || filesHub.state !== HubConnectionState.Connected || session.status !== 'online') {
    throw new Error('Connect to a desktop with remote file access enabled first.');
  }
  const requestId = nextRequestId();
  const result = promiseWithTimeout(pendingListings, requestId, 'Directory listing');
  try {
    await filesHub.invoke('RequestListDirectory', session.id, requestId, path);
    return await result;
  } catch (error) {
    rejectPendingResult(pendingListings, requestId, error instanceof Error ? error : new Error(String(error)));
    throw error;
  }
}

async function previewRemoteFile(path: string): Promise<void> {
  const normalized = normalizeAbsolutePath(path);
  const absolutePath = formatPath(normalized);
  filePreviewPath = absolutePath;
  filePreviewContent = '';
  filePreviewError = '';
  filePreviewLoading = true;
  render();
  try {
    assertWorkspaceFileIsNotSensitive(absolutePath);
    const name = normalized.segments.at(-1);
    if (!name) throw new Error('Choose a file to preview.');
    const parentPath = formatPath({ ...normalized, segments: normalized.segments.slice(0, -1) });
    const listing = await requestDirectory(parentPath);
    if (listing.errorMessage) throw new Error(listing.errorMessage);
    const entry = listing.entries?.find(item => normalized.windows
      ? item.name.toLowerCase() === name.toLowerCase()
      : item.name === name);
    if (!entry || entry.isDirectory) throw new Error('The selected file is no longer available.');
    if (entry.size > MAX_AGENT_FILE_BYTES) throw new Error(`Preview is limited to ${formatBytes(MAX_AGENT_FILE_BYTES)}.`);
    filePreviewContent = decodeText(await downloadRemoteFile(absolutePath, entry.size));
  } catch (error) {
    filePreviewError = error instanceof Error ? error.message : String(error);
  } finally {
    filePreviewLoading = false;
    render();
    window.requestAnimationFrame(() => document.querySelector('.file-preview')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
  }
}

function handleDownloadChunk(
  transferId: string,
  offset: number,
  data: string,
  isLast: boolean,
  errorMessage: string | null,
  totalSize: number
): void {
  const pending = pendingDownloads.get(transferId);
  if (!pending) return;
  if (errorMessage) {
    window.clearTimeout(pending.timer);
    pendingDownloads.delete(transferId);
    pending.reject(new Error(errorMessage));
    return;
  }
  if (!Number.isSafeInteger(totalSize) || totalSize < 0 || totalSize > pending.maxBytes) {
    window.clearTimeout(pending.timer);
    pendingDownloads.delete(transferId);
    pending.reject(new Error(`File exceeds the ${formatBytes(pending.maxBytes)} transfer limit.`));
    return;
  }
  if (pending.totalSize !== undefined && pending.totalSize !== totalSize) {
    window.clearTimeout(pending.timer);
    pendingDownloads.delete(transferId);
    pending.reject(new Error('The desktop changed the reported file size during download.'));
    return;
  }
  pending.totalSize = totalSize;
  try {
    const chunk = data ? decodeBase64(data) : new Uint8Array();
    if (!Number.isSafeInteger(offset) || offset < 0 || offset + chunk.length > totalSize || pending.chunks.has(offset)) throw new Error('The desktop returned an invalid file chunk.');
    pending.chunks.set(offset, chunk);
    window.clearTimeout(pending.timer);
    pending.timer = window.setTimeout(() => {
      pendingDownloads.delete(transferId);
      pending.reject(new Error('File download timed out while waiting for the desktop.'));
    }, pending.timeoutMs);
    if (!isLast) return;
    const bytes = new Uint8Array(totalSize);
    let expectedOffset = 0;
    for (const [chunkOffset, chunk] of [...pending.chunks.entries()].sort((a, b) => a[0] - b[0])) {
      if (chunkOffset !== expectedOffset || chunkOffset + chunk.length > totalSize) {
        throw new Error('The desktop returned an incomplete or invalid file transfer.');
      }
      bytes.set(chunk, chunkOffset);
      expectedOffset += chunk.length;
    }
    if (expectedOffset !== totalSize) throw new Error('The downloaded file size did not match the desktop response.');
    window.clearTimeout(pending.timer);
    pendingDownloads.delete(transferId);
    pending.resolve(bytes);
  } catch (error) {
    window.clearTimeout(pending.timer);
    pendingDownloads.delete(transferId);
    pending.reject(error instanceof Error ? error : new Error(String(error)));
  }
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let start = 0; start < bytes.length; start += 8192) {
    binary += String.fromCharCode(...bytes.subarray(start, Math.min(start + 8192, bytes.length)));
  }
  return btoa(binary);
}

async function downloadRemoteFile(path: string, expectedSize: number, maxBytes = MAX_AGENT_FILE_BYTES): Promise<Uint8Array> {
  const session = current();
  if (!session || !filesHub || filesHub.state !== HubConnectionState.Connected) throw new Error('The desktop file channel is not connected.');
  if (expectedSize > maxBytes) throw new Error(`File exceeds the ${formatBytes(maxBytes)} transfer limit.`);
  const transferId = nextRequestId();
  const data = new Promise<Uint8Array>((resolve, reject) => {
    const timeoutMs = maxBytes > MAX_AGENT_FILE_BYTES ? 120_000 : 30_000;
    const timer = window.setTimeout(() => {
      pendingDownloads.delete(transferId);
      reject(new Error('File download timed out.'));
    }, timeoutMs);
    pendingDownloads.set(transferId, { resolve, reject, timer, chunks: new Map(), maxBytes, timeoutMs });
  });
  try {
    const [, bytes] = await Promise.all([filesHub.invoke('RequestFileDownload', session.id, transferId, path, maxBytes, 128 * 1024), data]);
    return bytes;
  } catch (error) {
    const pending = pendingDownloads.get(transferId);
    if (pending) {
      window.clearTimeout(pending.timer);
      pendingDownloads.delete(transferId);
    }
    throw error;
  }
}

async function remoteFileEntry(path: string): Promise<DirectoryEntry> {
  const parts = path.split(/[\\/]/).filter(Boolean);
  const name = parts.pop();
  if (!name) throw new Error('A file path is required.');
  const parentPath = parts.join('/') || '.';
  const workspace = requireWorkspace();
  const parent = await requestDirectory(resolveWorkspacePath(workspace, parentPath));
  if (parent.errorMessage) throw new Error(parent.errorMessage);
  const entry = parent.entries?.find(item => normalizeAbsolutePath(workspace).windows
    ? item.name.toLowerCase() === name.toLowerCase()
    : item.name === name);
  if (!entry || entry.isDirectory) throw new Error(`File not found in the selected workspace: ${path}`);
  return entry;
}

function decodeText(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('The file is not valid UTF-8 text and cannot be safely edited by this agent.');
  }
}

async function readWorkspaceFile(relativePath: string): Promise<{ entry: DirectoryEntry; content: string }> {
  const path = resolveWorkspacePath(requireWorkspace(), relativePath);
  const entry = await remoteFileEntry(relativePath);
  if (entry.size > MAX_AGENT_FILE_BYTES) throw new Error(`File exceeds the ${formatBytes(MAX_AGENT_FILE_BYTES)} agent limit.`);
  const bytes = await downloadRemoteFile(path, entry.size);
  return { entry, content: decodeText(bytes) };
}

async function uploadWorkspaceFile(path: string, content: string): Promise<void> {
  const session = current();
  if (!session || !filesHub || filesHub.state !== HubConnectionState.Connected) throw new Error('The desktop file channel is not connected.');
  const bytes = new TextEncoder().encode(content);
  if (bytes.length > MAX_AGENT_FILE_BYTES) throw new Error(`Proposed file exceeds the ${formatBytes(MAX_AGENT_FILE_BYTES)} limit.`);
  const transferId = nextRequestId();
  const requestId = nextRequestId();
  try {
    await filesHub.invoke('BeginFileUpload', session.id, transferId, path, bytes.length);
    const chunkSize = 64 * 1024;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      await filesHub.invoke('UploadFileChunk', session.id, transferId, offset, encodeBase64(bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length))));
    }
    const resultPromise = promiseWithTimeout(pendingFileResults, requestId, 'File write', 45_000);
    const [, result] = await Promise.all([filesHub.invoke('RequestCompleteFileUpload', session.id, requestId, transferId), resultPromise]);
    if (!result.success) throw new Error(result.errorMessage || 'The desktop rejected the file change.');
  } catch (error) {
    rejectPendingResult(pendingFileResults, requestId, error instanceof Error ? error : new Error(String(error)));
    throw error;
  }
}

async function uploadRemoteFile(path: string, bytes: Uint8Array): Promise<void> {
  const session = current();
  if (!session || !filesHub || filesHub.state !== HubConnectionState.Connected) throw new Error('The desktop file channel is not connected.');
  if (bytes.length > MAX_REMOTE_TRANSFER_BYTES) {
    throw new Error(`File exceeds the ${formatBytes(MAX_REMOTE_TRANSFER_BYTES)} mobile transfer limit.`);
  }
  const transferId = nextRequestId();
  const requestId = nextRequestId();
  try {
    await filesHub.invoke('BeginFileUpload', session.id, transferId, path, bytes.length);
    const chunkSize = 64 * 1024;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      await filesHub.invoke('UploadFileChunk', session.id, transferId, offset, encodeBase64(bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length))));
    }
    const resultPromise = promiseWithTimeout(pendingFileResults, requestId, 'File upload', 120_000);
    const [, result] = await Promise.all([filesHub.invoke('RequestCompleteFileUpload', session.id, requestId, transferId), resultPromise]);
    if (!result.success) throw new Error(result.errorMessage || 'The desktop rejected the file upload.');
  } catch (error) {
    rejectPendingResult(pendingFileResults, requestId, error instanceof Error ? error : new Error(String(error)));
    throw error;
  }
}

async function downloadRemoteEntry(path: string): Promise<void> {
  const entry = browseEntries?.find(item => item.path === path);
  if (!entry || entry.isDirectory) {
    fileTransferStatus = 'File transfer error: The selected file is no longer available.';
    render();
    return;
  }
  if (entry.size > MAX_REMOTE_TRANSFER_BYTES) {
    fileTransferStatus = `File transfer error: Files over ${formatBytes(MAX_REMOTE_TRANSFER_BYTES)} cannot be downloaded to this device.`;
    render();
    return;
  }
  fileTransferStatus = `Downloading ${entry.name}…`;
  render();
  try {
    const bytes = await downloadRemoteFile(path, entry.size, MAX_REMOTE_TRANSFER_BYTES);
    if (Capacitor.isNativePlatform()) {
      await remoteDownloads.saveBase64({ filename: entry.name, data: encodeBase64(bytes) });
      fileTransferStatus = `Saved ${entry.name} to Downloads/RemoteTerminal.`;
    } else {
      const copy = new Uint8Array(bytes);
      const url = URL.createObjectURL(new Blob([copy.buffer]));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = entry.name;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      fileTransferStatus = `Downloaded ${entry.name}.`;
    }
  } catch (error) {
    fileTransferStatus = `File transfer error: ${error instanceof Error ? error.message : String(error)}`;
  }
  render();
}

async function uploadSelectedRemoteFile(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  const input = document.querySelector<HTMLInputElement>('#remote-upload-file');
  const file = input?.files?.[0];
  if (!file || !browseEntries || !browsePath) {
    fileTransferStatus = 'File transfer error: Open a folder and choose a file to upload.';
    render();
    return;
  }
  if (!file.name || file.name === '.' || file.name === '..' || /[\\/]/.test(file.name)) {
    fileTransferStatus = 'File transfer error: Choose a file with a valid name.';
    render();
    return;
  }
  if (file.size > MAX_REMOTE_TRANSFER_BYTES) {
    fileTransferStatus = `File transfer error: Files over ${formatBytes(MAX_REMOTE_TRANSFER_BYTES)} cannot be uploaded from this device.`;
    render();
    return;
  }
  const directory = normalizeAbsolutePath(browsePath);
  const targetPath = formatPath({ ...directory, segments: [...directory.segments, file.name] });
  const exists = browseEntries.some(entry => !entry.isDirectory && (directory.windows ? entry.name.toLowerCase() === file.name.toLowerCase() : entry.name === file.name));
  if (exists && !window.confirm(`A file named "${file.name}" already exists in this folder. Replace it?`)) return;
  fileTransferStatus = `Uploading ${file.name}…`;
  render();
  try {
    await uploadRemoteFile(targetPath, new Uint8Array(await file.arrayBuffer()));
    fileTransferStatus = `Uploaded ${file.name}.`;
    await browseDirectory(browsePath);
  } catch (error) {
    fileTransferStatus = `File transfer error: ${error instanceof Error ? error.message : String(error)}`;
  }
  render();
}

async function refreshSystemUsage(automatic = false): Promise<void> {
  const session = current();
  if (!session || !terminalHub || terminalHub.state !== HubConnectionState.Connected || activeSystemUsageRequestId || systemUsageSharing === false) return;
  const requestId = nextRequestId();
  activeSystemUsageRequestId = requestId;
  if (!automatic) systemUsageStatus = 'Requesting a system usage report…';
  updateSystemReport();
  try {
    await terminalHub.invoke('RequestSystemUsage', session.id);
    window.setTimeout(() => {
      if (activeSystemUsageRequestId !== requestId) return;
      activeSystemUsageRequestId = '';
      systemUsageStatus = 'System usage error: The desktop did not return a report.';
      if (tab === 'tools' && utilityTab === 'system') updateSystemReport();
    }, 15_000);
  } catch (error) {
    if (activeSystemUsageRequestId !== requestId) return;
    activeSystemUsageRequestId = '';
    systemUsageStatus = `System usage error: ${error instanceof Error ? error.message : String(error)}`;
    updateSystemReport();
  }
}

async function checkSystemSharing(): Promise<void> {
  const session = current();
  if (!session || !terminalHub || terminalHub.state !== HubConnectionState.Connected) return;
  const generation = ++systemSharingCheckGeneration;
  try {
    await terminalHub.invoke('RequestSystemUsageSharing', session.id);
    window.setTimeout(() => {
      if (systemSharingCheckGeneration !== generation || systemUsageSharing !== undefined) return;
      systemUsageStatus = 'System usage error: The desktop did not report its sharing setting.';
      updateSystemReport();
    }, 12_000);
  } catch (error) {
    if (systemSharingCheckGeneration !== generation) return;
    systemUsageStatus = `System usage error: ${error instanceof Error ? error.message : String(error)}`;
    updateSystemReport();
  }
}

window.setInterval(() => {
  if (tab !== 'tools' || utilityTab !== 'system' || document.hidden) return;
  updateSystemClock();
  if (systemMonitoring && systemUsageSharing === true && Date.now() - systemUsageReceivedAt >= 5_000) void refreshSystemUsage(true);
}, 1_000);

async function refreshPrograms(): Promise<void> {
  const session = current();
  if (!session || !terminalHub || terminalHub.state !== HubConnectionState.Connected || activeProgramRequestId) return;
  const requestId = nextRequestId();
  activeProgramRequestId = requestId;
  programStatus = '';
  render();
  try {
    await terminalHub.invoke('RequestProgramList', session.id, requestId, 0, 50, false);
    window.setTimeout(() => {
      if (activeProgramRequestId !== requestId) return;
      activeProgramRequestId = '';
      programStatus = 'Programs error: The desktop did not return a program list.';
      if (tab === 'tools' && utilityTab === 'programs') render();
    }, 20_000);
  } catch (error) {
    activeProgramRequestId = '';
    programStatus = `Programs error: ${error instanceof Error ? error.message : String(error)}`;
    render();
  }
}

async function runProgramAction(action: 'start' | 'stop', target: string): Promise<void> {
  const session = current();
  if (!session || !terminalHub || terminalHub.state !== HubConnectionState.Connected) return;
  const requestId = nextRequestId();
  activeProgramActionRequestId = requestId;
  activeProgramAction = { action, target };
  programStatus = `${action === 'start' ? 'Starting' : 'Stopping'} program…`;
  render();
  try {
    await terminalHub.invoke(action === 'start' ? 'RequestStartProgram' : 'RequestStopProgram', session.id, requestId, target);
    window.setTimeout(() => {
      if (activeProgramActionRequestId !== requestId) return;
      activeProgramActionRequestId = '';
      activeProgramAction = undefined;
      programStatus = `Programs error: The desktop did not confirm the ${action} action.`;
      if (tab === 'tools' && utilityTab === 'programs') render();
    }, 20_000);
  } catch (error) {
    activeProgramActionRequestId = '';
    activeProgramAction = undefined;
    programStatus = `Programs error: ${error instanceof Error ? error.message : String(error)}`;
    render();
  }
}

function normalizeAbsolutePath(value: string): NormalizedPath {
  const path = value.trim().replace(/\\/g, '/');
  const drive = /^([a-zA-Z]):(?:\/|$)/.exec(path);
  const windows = Boolean(drive);
  if (drive) {
    const rest = path.slice(drive[0].length);
    return { prefix: `${drive[1].toUpperCase()}:`, segments: normalizeSegments(rest.split('/')), windows: true };
  }
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new Error('Choose an absolute desktop folder path (for example /home/user/project or C:\\Users\\you\\project).');
  }
  return { prefix: '/', segments: normalizeSegments(path.slice(1).split('/')), windows: false };
}

function normalizeSegments(parts: string[]): string[] {
  const result: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (result.length === 0) throw new Error('The workspace path cannot traverse above its filesystem root.');
      result.pop();
    } else {
      result.push(part);
    }
  }
  return result;
}

function formatPath(path: NormalizedPath): string {
  const joined = path.segments.join(path.windows ? '\\' : '/');
  if (path.windows) return `${path.prefix}\\${joined}`;
  return `/${joined}`;
}

function requireWorkspace(): string {
  const workspace = current()?.workspacePath?.trim();
  if (!workspace) throw new Error('Choose and save a desktop project folder first.');
  return formatPath(normalizeAbsolutePath(workspace));
}

function resolveWorkspacePath(workspace: string, relativePath: string): string {
  const base = normalizeAbsolutePath(workspace);
  const relative = relativePath.trim().replace(/\\/g, '/');
  if (relative.startsWith('/') || /^[a-zA-Z]:/.test(relative)) {
    throw new Error('AI file tools accept only paths relative to the selected workspace.');
  }
  const segments = [...base.segments];
  const workspaceDepth = segments.length;
  for (const part of relative.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (segments.length <= workspaceDepth) throw new Error('That path is outside the selected workspace.');
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return formatPath({ ...base, segments });
}

function workspaceRelativePath(workspace: string, absolutePath: string): string {
  const base = normalizeAbsolutePath(workspace);
  const target = normalizeAbsolutePath(absolutePath);
  const samePrefix = base.windows
    ? base.prefix.toLowerCase() === target.prefix.toLowerCase()
    : base.prefix === target.prefix;
  if (!samePrefix || target.segments.length < base.segments.length) throw new Error('Desktop returned a path outside the selected workspace.');
  const matches = base.segments.every((part, index) => base.windows
    ? part.toLowerCase() === target.segments[index].toLowerCase()
    : part === target.segments[index]);
  if (!matches) throw new Error('Desktop returned a path outside the selected workspace.');
  return target.segments.slice(base.segments.length).join('/');
}

function requireString(args: Record<string, unknown>, key: string, maxLength: number): string {
  const value = args[key];
  if (typeof value !== 'string' || value.length > maxLength) throw new Error(`Invalid ${key} value.`);
  return value;
}

function assertWorkspaceFileIsNotSensitive(relativePath: string): void {
  const parts = relativePath.replace(/\\/g, '/').toLowerCase().split('/').filter(Boolean);
  const name = parts[parts.length - 1] || '';
  const allowedEnvSample = ['.env.example', '.env.sample', '.env.template'].includes(name);
  const sensitiveName = name === '.env' || (name.startsWith('.env.') && !allowedEnvSample) ||
    ['credentials.json', 'service-account.json', 'token.json', 'id_rsa', 'id_ed25519', '.netrc', '.npmrc', '.pypirc', '.git-credentials'].includes(name) ||
    ['.pem', '.key', '.p12', '.pfx'].some(extension => name.endsWith(extension));
  const sensitiveDirectory = ['.git', '.ssh', '.aws', '.azure', '.gnupg', '.kube', '.docker'].some(directory => parts.includes(directory)) ||
    (parts.includes('.config') && parts.includes('gcloud'));
  if (sensitiveName || sensitiveDirectory) {
    throw new Error('This path looks like a credential or private-key file and is blocked from AI access.');
  }
}

function makeDiff(path: string, oldContent: string, newContent: string): string {
  const before = oldContent.split('\n');
  const after = newContent.split('\n');
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < before.length - prefix && suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix += 1;
  const lines = [`--- ${path}`, `+++ ${path}`];
  lines.push(...before.slice(Math.max(0, prefix - 3), prefix).map(line => ` ${line}`));
  lines.push(...before.slice(prefix, before.length - suffix).map(line => `-${line}`));
  lines.push(...after.slice(prefix, after.length - suffix).map(line => `+${line}`));
  if (suffix) lines.push(...before.slice(before.length - suffix, before.length - suffix + 3).map(line => ` ${line}`));
  return lines.join('\n');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${Math.round(bytes / 1024)} KiB`;
}

async function stopVoiceInput(): Promise<void> {
  voiceGeneration += 1;
  voiceListening = false;
  if (Capacitor.isNativePlatform()) await voiceConversation.cancelListening().catch(() => undefined);
}

async function startVoiceInput(): Promise<void> {
  if (!Capacitor.isNativePlatform() || agentRunning) return;
  if (voiceListening) {
    await stopVoiceInput();
    voiceStatus = 'Listening stopped.';
    if (tab === 'agent') render();
    return;
  }
  const generation = ++voiceGeneration;
  const sessionId = current()?.id;
  voiceListening = true;
  voiceStatus = 'Listening… Speak now, then review the text.';
  render();
  try {
    await voiceConversation.stopSpeaking();
    if (generation !== voiceGeneration) return;
    const result = await voiceConversation.listen({ language: store.voiceLanguage || undefined });
    if (generation !== voiceGeneration || current()?.id !== sessionId || tab !== 'agent') return;
    const transcript = result.text.trim();
    agentDraft = [agentDraft.trim(), transcript].filter(Boolean).join(' ').slice(0, 5000);
    voiceStatus = 'Voice input added. Review the message before sending.';
  } catch (error) {
    if (generation !== voiceGeneration) return;
    voiceStatus = error instanceof Error ? error.message : String(error);
  } finally {
    if (generation === voiceGeneration) {
      voiceListening = false;
      if (tab === 'agent') render();
    }
  }
}

async function speakAgentMessage(text: string): Promise<void> {
  if (!Capacitor.isNativePlatform() || !text.trim()) return;
  if (voiceListening) await stopVoiceInput();
  voiceStatus = text.length > 4000 ? 'Reading the first part of this message aloud.' : 'Playing agent reply.';
  const hint = document.querySelector<HTMLElement>('.voice-hint');
  if (hint) hint.textContent = voiceStatus;
  try {
    const spokenText = speechText(text);
    if (spokenText) await voiceConversation.speak({ text: spokenText });
    voiceStatus = 'Audio finished.';
  } catch (error) {
    voiceStatus = error instanceof Error ? error.message : String(error);
  }
  const currentHint = document.querySelector<HTMLElement>('.voice-hint');
  if (currentHint) currentHint.textContent = voiceStatus;
}

function releaseBackgroundSession(): void {
  if (agentRunning || voiceMode) return;
  if (document.hidden && screenControl.isActive()) void screenControl.stop();
  if (Capacitor.isNativePlatform()) void voiceConversation.stopBackgroundSession().catch(() => undefined);
}

function stopVoiceMode(message = 'Voice conversation stopped.'): void {
  voiceModeGeneration += 1;
  voiceMode = false;
  voiceListening = false;
  voiceSpeaking = false;
  voiceInterruptRequested = false;
  voiceStatus = message;
  if (Capacitor.isNativePlatform()) {
    void voiceConversation.cancelListening().catch(() => undefined);
    void voiceConversation.stopSpeaking().catch(() => undefined);
  }
  releaseBackgroundSession();
  if (tab === 'agent') render();
}

async function playVoiceReply(reply: string, active: () => boolean): Promise<boolean | { transcript: string }> {
  voiceSpeaking = true;
  voiceInterruptRequested = false;
  voiceStatus = reply.length > 4000 ? 'Speaking the first part of the reply…' : 'Speaking the reply…';
  render();
  const spokenText = speechText(reply);
  if (!spokenText) { voiceSpeaking = false; return true; }
  const playback = voiceConversation.speak({ text: spokenText }).then(
    value => ({ kind: 'playback' as const, value }),
    error => ({ kind: 'playback-error' as const, error })
  );
  let canInterrupt = false;
  try { canInterrupt = (await voiceConversation.canInterruptByVoice()).available; } catch { /* Button interruption remains available. */ }
  if (!active()) return false;
  if (canInterrupt) {
    voiceStatus = 'Speaking. You can interrupt by speaking.';
    render();
  } else {
    voiceStatus = 'Speaking. Use headphones to interrupt by voice, or tap Interrupt and speak.';
    render();
  }
  try {
    while (canInterrupt && active()) {
      const recognition = voiceConversation.listen({ continuous: true, interruptSpeech: true, language: store.voiceLanguage || undefined }).then(
        value => ({ kind: 'recognition' as const, value }),
        error => ({ kind: 'recognition-error' as const, error })
      );
      const result = await Promise.race([playback, recognition]);
      if (!active()) return false;
      if (result.kind === 'recognition') {
        const transcript = result.value.text.trim();
        if (transcript) {
          await voiceConversation.stopSpeaking();
          await playback;
          return { transcript };
        }
        await new Promise<void>(resolve => window.setTimeout(resolve, 300));
        continue;
      }
      if (result.kind === 'recognition-error') {
        canInterrupt = false;
        voiceStatus = 'Automatic interruption unavailable. Use Interrupt and speak.';
        render();
        break;
      }
      if (result.kind === 'playback-error') {
        await voiceConversation.cancelListening().catch(() => undefined);
        await recognition;
        throw result.error;
      }
      if (result.value.interrupted) {
        const heard = await recognition;
        if (heard.kind === 'recognition-error') throw heard.error;
        return { transcript: heard.value.text };
      }
      await voiceConversation.cancelListening().catch(() => undefined);
      await recognition;
      return result.value.completed || voiceInterruptRequested;
    }
    const result = await playback;
    if (result.kind === 'playback-error') throw result.error;
    return result.value.completed || voiceInterruptRequested;
  } finally {
    voiceSpeaking = false;
    voiceInterruptRequested = false;
  }
}

async function runVoiceConversation(): Promise<void> {
  if (voiceMode) { stopVoiceMode(agentRunning ? 'Voice conversation stopped. The current task continues.' : undefined); return; }
  if (!Capacitor.isNativePlatform() || agentRunning || voiceListening) return;
  if (!agentConsent) {
    voiceStatus = 'Allow sharing with the AI provider before starting voice conversation.';
    render();
    return;
  }
  const sessionId = current()?.id;
  if (!sessionId) return;
  const generation = ++voiceModeGeneration;
  const activeConversation = () => voiceMode && generation === voiceModeGeneration && current()?.id === sessionId && (tab === 'agent' || tab === 'screen');
  voiceMode = true;
  let recognitionFailures = 0;
  try {
    await voiceConversation.startBackgroundSession();
    if (!activeConversation()) {
      await voiceConversation.stopBackgroundSession();
      return;
    }
    await voiceConversation.stopSpeaking();
    await runVoiceTurns({
      active: activeConversation,
      visible: () => true,
      listen: async () => {
        voiceListening = true;
        voiceStatus = 'Listening… Speak your message.';
        render();
        try {
          const result = await voiceConversation.listen({ continuous: true, language: store.voiceLanguage || undefined });
          recognitionFailures = 0;
          return result.text;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!activeConversation() || !/microphone could not record|recognition could not connect|recognition stopped/i.test(message) || ++recognitionFailures > 3) throw error;
          voiceStatus = `${message} Retrying voice input…`;
          render();
          await new Promise<void>(resolve => window.setTimeout(resolve, 2000));
          return '';
        } finally {
          voiceListening = false;
        }
      },
      submit: async transcript => {
        voiceStatus = 'Sending your message…';
        render();
        return startCodingTask(undefined, transcript, activeConversation);
      },
      speak: reply => playVoiceReply(reply, activeConversation),
      // Let the speaker settle before opening the microphone again.
      wait: () => new Promise<void>(resolve => window.setTimeout(resolve, 1000))
    });
  } catch (error) {
    if (activeConversation()) stopVoiceMode(error instanceof Error ? error.message : String(error));
  }
}

function addConversation(role: ChatEntry['role'], text: string): void {
  aiConversation.push({ role, text });
  aiConversation = aiConversation.slice(-30);
  const sessionId = current()?.id;
  if (sessionId) aiConversationBySession.set(sessionId, aiConversation);
  if (tab === 'agent') {
    render();
    if (agentRunning) scrollToAgentActivity();
  }
}

function setPendingAction(action: PendingAction): void {
  if (pendingAction || runningCommand) throw new Error('Finish the current approval before continuing.');
  pendingAction = action;
  tab = 'agent';
  render();
  scrollToAgentActivity();
}

function directoryText(listing: DirectoryListing, workspace: string, requestedPath: string): string {
  if (listing.errorMessage) throw new Error(listing.errorMessage);
  const allEntries = (listing.entries || []).slice(0, 300).map(entry => ({
    name: entry.name,
    path: workspaceRelativePath(workspace, entry.path),
    type: entry.isDirectory ? 'directory' : 'file',
    size: entry.size
  }));
  let truncated = (listing.entries?.length || 0) > allEntries.length;
  let result = JSON.stringify({ path: requestedPath || '.', entries: allEntries, truncated });
  while (result.length > 12_000 && allEntries.length) {
    allEntries.pop();
    truncated = true;
    result = JSON.stringify({ path: requestedPath || '.', entries: allEntries, truncated });
  }
  return result;
}

async function searchWorkspace(workspace: string, query: string, mode: string, relativePath: string): Promise<string> {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) throw new Error('Enter text to search for.');
  if (!['filename', 'content', 'both'].includes(mode)) throw new Error('Search mode must be filename, content, or both.');

  const skippedDirectories = new Set(['.git', '.ssh', '.aws', '.azure', '.gnupg', '.kube', '.docker', 'node_modules', '.gradle', 'dist', 'build', 'out', 'coverage', '.next', 'vendor']);
  const searchableExtensions = new Set(['.c', '.cc', '.cpp', '.cs', '.css', '.go', '.h', '.hpp', '.html', '.java', '.js', '.jsx', '.json', '.kt', '.md', '.mjs', '.py', '.rs', '.scss', '.sh', '.sql', '.svelte', '.toml', '.ts', '.tsx', '.txt', '.vue', '.xml', '.yaml', '.yml']);
  const root = resolveWorkspacePath(workspace, relativePath || '.');
  const folders = [root];
  const visited = new Set<string>();
  const results: Array<{ path: string; line?: number; text?: string }> = [];
  let directoriesVisited = 0;
  let filesVisited = 0;
  let contentBytesRead = 0;
  let contentFilesSkipped = 0;
  let truncated = false;
  const searchNames = mode === 'filename' || mode === 'both';
  const searchContent = mode === 'content' || mode === 'both';

  while (folders.length && directoriesVisited < 40 && filesVisited < 400 && results.length < MAX_WORKSPACE_SEARCH_RESULTS) {
    if (!agentRunning) throw new Error('The agent was stopped.');
    const folder = folders.shift()!;
    const folderKey = folder.toLocaleLowerCase();
    if (visited.has(folderKey)) continue;
    visited.add(folderKey);
    directoriesVisited += 1;

    const listing = await requestDirectory(folder);
    if (listing.errorMessage) throw new Error(listing.errorMessage);
    for (const entry of listing.entries || []) {
      if (filesVisited >= 400 || results.length >= MAX_WORKSPACE_SEARCH_RESULTS) {
        truncated = true;
        break;
      }
      const path = workspaceRelativePath(workspace, entry.path);
      const parts = path.split('/');
      if (parts.some(part => skippedDirectories.has(part.toLocaleLowerCase()))) continue;
      if (entry.isDirectory) {
        folders.push(entry.path);
        continue;
      }
      filesVisited += 1;
      try {
        assertWorkspaceFileIsNotSensitive(path);
      } catch {
        continue;
      }

      if (searchNames && entry.name.toLocaleLowerCase().includes(normalizedQuery)) {
        results.push({ path });
        if (results.length >= MAX_WORKSPACE_SEARCH_RESULTS) {
          truncated = true;
          break;
        }
      }
      if (!searchContent || !searchableExtensions.has(entry.name.slice(entry.name.lastIndexOf('.')).toLocaleLowerCase()) || entry.size <= 0) {
        continue;
      }
      if (entry.size > 64 * 1024 || contentBytesRead + entry.size > 1024 * 1024) {
        contentFilesSkipped += 1;
        truncated = true;
        continue;
      }

      contentBytesRead += entry.size;
      const content = decodeText(await downloadRemoteFile(entry.path, entry.size));
      const lines = content.split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        if (!lines[index].toLocaleLowerCase().includes(normalizedQuery)) continue;
        results.push({
          path,
          line: index + 1,
          text: lines[index].length > 300 ? `${lines[index].slice(0, 300)}…` : lines[index]
        });
        if (results.length >= MAX_WORKSPACE_SEARCH_RESULTS) {
          truncated = true;
          break;
        }
      }
    }
  }

  if (folders.length || directoriesVisited >= 40 || filesVisited >= 400 || contentBytesRead >= 1024 * 1024) truncated = true;
  let result = JSON.stringify({ query, mode, results, truncated, contentFilesSkipped });
  while (result.length > 12_000 && results.length) {
    results.pop();
    truncated = true;
    result = JSON.stringify({ query, mode, results, truncated, contentFilesSkipped });
  }
  return result;
}

function recentAgentContext(): string {
  const entries = aiConversation
    .filter(entry => entry.role === 'user' || entry.role === 'assistant')
    .slice(-12)
    .map(entry => `${entry.role === 'user' ? 'User' : 'Assistant'}: ${entry.text}`);
  const context = entries.join('\n\n');
  return context.length > 12_000 ? `[Earlier context omitted]\n${context.slice(-12_000)}` : context;
}

async function executeAgentTool(name: string, args: Record<string, unknown>, automatic: boolean, allowed: () => boolean): Promise<string> {
  if (!allowed()) throw new Error('The agent was stopped.');
  if (name === 'view_screen' || name === 'screen_action') {
    if (!agentScreenEnabled) throw new Error('AI screen access is not enabled.');
    if (name === 'view_screen') {
      const image = await screenControl.agentScreenshot();
      if (!allowed() || !agentScreenEnabled) throw new Error('The agent was stopped.');
      return `SCREEN_JPEG:${image}`;
    }
    if (!automatic) throw new Error('Enable automatic desktop actions to use AI screen controls.');
    if (!allowed()) throw new Error('The agent was stopped.');
    return await screenControl.agentAction(args);
  }
  if (name === 'play_youtube_music') {
    const query = requireString(args, 'query', 300).replace(/[\r\n\x00]/g, ' ').trim();
    if (!query) throw new Error('Enter a song, artist, or music search to play on YouTube.');
    const session = current();
    if (!session) throw new Error('There is no active desktop session.');
    const searchUrl = new URL('https://www.youtube.com/results');
    searchUrl.searchParams.set('search_query', query);
    const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
    const psQuote = (value: string) => `'${value.replace(/'/g, "''")}'`;
    const command = /windows/i.test(session.os)
      ? `powershell.exe -NoProfile -Command "& { $ErrorActionPreference = 'Stop'; $searchUrl = ${psQuote(searchUrl.toString())}; if (Get-Command yt-dlp -ErrorAction SilentlyContinue) { $videoId = (yt-dlp --get-id --no-warnings --no-playlist ${psQuote(`ytsearch1:${query}`)} | Select-Object -First 1); if ($videoId) { $videoId = $videoId.Trim() } } else { $html = (Invoke-WebRequest -UseBasicParsing -Uri $searchUrl).Content; $match = [regex]::Match($html, '"videoId":"([A-Za-z0-9_-]{11})"'); $videoId = $match.Groups[1].Value }; if ($videoId -match '^[A-Za-z0-9_-]{11}$') { Start-Process ('https://www.youtube.com/watch?v=' + $videoId + '&autoplay=1') } else { throw 'Could not resolve a YouTube video from the search results.' } }"`
      : `if command -v yt-dlp >/dev/null 2>&1; then video_id=$(yt-dlp --get-id --no-warnings --no-playlist ${shellQuote(`ytsearch1:${query}`)} 2>/dev/null | head -n 1); else video_id=$(curl -fsSL --compressed --max-time 15 -A 'Mozilla/5.0' ${shellQuote(searchUrl.toString())} | grep -oE '"videoId":"[A-Za-z0-9_-]{11}"' | head -n 1 | cut -d '"' -f 4); fi; if printf '%s' "$video_id" | grep -qE '^[A-Za-z0-9_-]{11}$'; then ${/mac|darwin/i.test(session.os) ? 'open' : 'xdg-open'} "https://www.youtube.com/watch?v=$video_id&autoplay=1"; else printf '%s\\n' 'Could not resolve a YouTube video. Check network access or try again.' >&2; exit 1; fi`;
    if (automatic) return executeAutomaticCommand(command, `Find and open the top YouTube match: ${query}`, allowed);
    return await new Promise<string>((resolve, reject) => {
      try {
        setPendingAction({
          kind: 'command',
          command,
          reason: `Find and open the top YouTube match with autoplay requested: ${query}`,
          resolve
        });
      } catch (error) {
        reject(error);
      }
    });
  }
  if (name === 'run_command') {
    const command = requireString(args, 'command', MAX_COMMAND_CHARS).trim();
    const reason = requireString(args, 'reason', 1000).trim();
    if (!command || /[\r\n\x00]/.test(command)) throw new Error('Commands must be a single non-empty line.');
    if (automatic) return executeAutomaticCommand(command, reason, allowed);
    return await new Promise<string>((resolve, reject) => {
      try { setPendingAction({ kind: 'command', command, reason, resolve }); } catch (error) { reject(error); }
    });
  }
  const workspace = requireWorkspace();
  if (name === 'list_directory') {
    const relative = requireString(args, 'path', 1000) || '.';
    const absolute = resolveWorkspacePath(workspace, relative);
    const listing = await requestDirectory(absolute);
    return directoryText(listing, workspace, relative);
  }
  if (name === 'search_workspace') {
    const query = requireString(args, 'query', 200);
    const mode = requireString(args, 'mode', 20);
    const relative = requireString(args, 'path', 1000) || '.';
    return await searchWorkspace(workspace, query, mode, relative);
  }
  if (name === 'read_file') {
    const relative = requireString(args, 'path', 1000);
    assertWorkspaceFileIsNotSensitive(relative);
    const { entry, content } = await readWorkspaceFile(relative);
    const startLine = args.start_line;
    const requestedLineCount = args.line_count;
    if (startLine !== undefined || requestedLineCount !== undefined) {
      if (!Number.isSafeInteger(startLine) || (startLine as number) < 1) throw new Error('start_line must be a positive 1-based line number.');
      if (requestedLineCount !== undefined && (!Number.isSafeInteger(requestedLineCount) || (requestedLineCount as number) < 1 || (requestedLineCount as number) > 100)) {
        throw new Error('line_count must be between 1 and 100.');
      }
      const lines = content.split(/\r?\n/);
      const first = startLine as number;
      if (first > lines.length) throw new Error(`start_line is past the end of this ${lines.length}-line file.`);
      const count = (requestedLineCount as number | undefined) ?? 100;
      let excerpt = lines.slice(first - 1, first - 1 + count)
        .map((line, index) => `${first + index}: ${line.length > 1000 ? `${line.slice(0, 1000)}…` : line}`)
        .join('\n');
      if (excerpt.length > 12_000) excerpt = `${excerpt.slice(0, 12_000)}\n[Excerpt truncated; request fewer lines.]`;
      return `Lines ${first}-${Math.min(first + count - 1, lines.length)} of ${lines.length} in ${relative}:\n${excerpt}`;
    }
    if (content.length > 12_000) {
      return `File is ${formatBytes(entry.size)}. It exceeds the tool context limit; no content was returned. Use start_line and line_count to read a relevant section.`;
    }
    return content;
  }
  if (name === 'propose_file_edit') {
    const relative = requireString(args, 'path', 1000);
    assertWorkspaceFileIsNotSensitive(relative);
    const proposed = requireString(args, 'content', MAX_AGENT_FILE_BYTES);
    const summary = requireString(args, 'summary', 1000);
    const absolute = resolveWorkspacePath(workspace, relative);
    const entry = await remoteFileEntry(relative).catch(error => {
      if (error instanceof Error && error.message.startsWith('File not found in the selected workspace:')) return undefined;
      throw error;
    });
    let oldContent = '';
    if (entry) {
      if (entry.size > MAX_AGENT_FILE_BYTES) throw new Error(`Existing file exceeds the ${formatBytes(MAX_AGENT_FILE_BYTES)} edit limit.`);
      oldContent = (await readWorkspaceFile(relative)).content;
    } else {
      const parts = relative.replace(/\\/g, '/').split('/');
      const name = parts.pop();
      if (!name || name === '.' || name === '..') throw new Error('A new file needs a valid workspace-relative filename.');
      const parent = parts.join('/') || '.';
      const listing = await requestDirectory(resolveWorkspacePath(workspace, parent));
      if (listing.errorMessage) throw new Error(listing.errorMessage);
      const conflict = listing.entries?.some(item => item.name === name);
      if (conflict) throw new Error('A file already exists at that path. Read it before proposing an edit.');
    }
    if (!allowed()) throw new Error('The agent was stopped before the file change could be applied.');
    if (oldContent === proposed) return 'No change was needed; the proposed content matches the current file.';
    if (automatic) {
      addConversation('status', `Applying file change automatically: ${relative} — ${summary}`);
      if (!allowed()) throw new Error('The agent was stopped before the file change could be applied.');
      await uploadWorkspaceFile(absolute, proposed);
      addConversation('status', `Applied file change: ${relative}`);
      return `Applied the file change to ${relative}.`;
    }
    return await new Promise<string>((resolve, reject) => {
      try {
        setPendingAction({ kind: 'file', path: absolute, summary, oldContent, newContent: proposed, resolve });
      } catch (error) {
        reject(error);
      }
    });
  }
  throw new Error(`Unsupported agent tool: ${name}`);
}

async function startCodingTask(event?: SubmitEvent, spokenTask?: string, stillActive: () => boolean = () => true): Promise<string | undefined> {
  event?.preventDefault();
  const session = current();
  const taskInput = document.querySelector<HTMLTextAreaElement>('#agent-task');
  const consent = document.querySelector<HTMLInputElement>('#ai-data-consent');
  if (!session || (spokenTask === undefined && !taskInput) || agentRunning || voiceListening) return;
  const task = (spokenTask ?? taskInput?.value ?? '').trim();
  if (!task) {
    addConversation('status', 'Enter a task for the agent first.');
    document.querySelector<HTMLTextAreaElement>('#agent-task')?.focus();
    return;
  }
  if (!(spokenTask === undefined ? consent?.checked : agentConsent)) {
    addConversation('status', 'Confirm that the task, selected source files, and terminal output may be sent to your AI provider.');
    return;
  }
  const desktopConnected = Boolean(session.status === 'online' && terminalHub && terminalHub.state === HubConnectionState.Connected);
  const workspace = desktopConnected && session.workspacePath?.trim() ? requireWorkspace() : '';
  try {
    const keyStatus = await aiProvider.hasApiKey();
    aiKeyConfigured = keyStatus.configured;
    if (!nativeAiAvailable) throw new Error('The AI coding agent needs the installed Android app to securely store its API key.');
    if (!aiKeyConfigured) throw new Error('Save an API key in Settings before starting the AI agent.');
  } catch (error) {
    addConversation('status', error instanceof Error ? error.message : String(error));
    return;
  }

  if (current()?.id !== session.id || agentRunning || !stillActive()) return;

  const generation = ++agentGeneration;
  const recentContext = recentAgentContext();
  const automaticActions = store.autoAgentActions !== false;
  if (spokenTask === undefined) agentDraft = '';
  agentRunning = true;
  agentProgressText = 'Preparing the first request to your AI provider.';
  agentStartedAt = Date.now();
  agentElapsedTimer = window.setInterval(updateAgentElapsed, 1000);
  addConversation('user', task);
  addConversation('status', desktopConnected ? `${workspace ? `Working in ${workspace}` : 'Working without a project workspace'}. ${automaticActions ? 'Automatic desktop actions are on.' : 'Commands and file changes need approval.'}` : 'Desktop is offline. You can chat; reconnect to use desktop tools.');
  render();
  let lastReply = '';
  try {
    let initialScreen = '';
    if (agentScreenEnabled) {
      addConversation('status', 'Getting the live screen frame for your AI provider…');
      initialScreen = await screenControl.agentScreenshot();
      if (generation !== agentGeneration || current()?.id !== session.id) return;
    }
    await runCodingAgent(
      task,
      workspace,
      session.os,
      { protocol: store.aiProtocol, baseUrl: store.aiBaseUrl, model: store.aiModel },
      request => {
        if (agentScreenEnabled && !screenControl.isSharing()) throw new Error('Screen sharing stopped. Start it again before sending screen images to the AI.');
        return aiProvider.completeChat(request);
      },
      (name, args) => desktopConnected ? executeAgentTool(name, args, automaticActions, () => agentRunning && generation === agentGeneration && current()?.id === session.id) : Promise.reject(new Error('Reconnect the desktop before using desktop tools.')),
      message => {
        agentProgressText = message;
        addConversation('status', message);
      },
      content => { lastReply = content; addConversation('assistant', content); },
      () => generation !== agentGeneration,
      recentContext,
      desktopConnected,
      automaticActions,
      agentScreenEnabled,
      initialScreen,
      spokenTask !== undefined
    );
    const interruption = interruptedVoiceTasks.get(generation);
    if (interruption && stillActive()) {
      const hindi = /[\u0900-\u097f]/.test(task) || store.voiceLanguage === 'hi-IN';
      if (interruption === 'blocked') return hindi
        ? 'डेस्कटॉप ने कमांड को रोक दिया, इसलिए वह नहीं चली। अब आप क्या करना चाहेंगे?'
        : 'The desktop blocked that command, so it did not run. What would you like to do?';
      return interruption === 'timeout'
        ? (hindi ? 'कमांड का परिणाम समय पर नहीं मिला। वह अभी भी चल रही हो सकती है। मैं दोबारा नहीं चलाऊँगा। आप क्या करना चाहेंगे?' : 'The command did not finish in time and may still be running. I will not run it again. What would you like to do?')
        : (hindi ? 'डेस्कटॉप से कनेक्शन टूट गया। कमांड अभी भी चल रही हो सकती है। मैं उसे दोबारा नहीं चलाऊँगा।' : 'The desktop connection was interrupted. The command may still be running, so I will not run it again.');
    }
    if (generation === agentGeneration) {
      addConversation('status', 'Agent finished this task.');
      if (spokenTask === undefined && voiceReplies && lastReply && tab === 'agent' && !document.hidden) void speakAgentMessage(lastReply);
      return lastReply;
    }
  } catch (error) {
    if (generation === agentGeneration) addConversation('status', `Agent stopped with an error: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    interruptedVoiceTasks.delete(generation);
    if (generation === agentGeneration) {
      agentRunning = false;
      releaseBackgroundSession();
      clearAgentProgress();
      render();
      scrollToAgentTranscript();
    }
  }
}

async function approvePendingAction(): Promise<void> {
  const action = pendingAction;
  if (!action) return;
  pendingAction = undefined;
  if (action.kind === 'file') {
    render();
    try {
      if (!agentRunning) throw new Error('The agent was stopped before this change was applied.');
      await uploadWorkspaceFile(action.path, action.newContent);
      addConversation('status', `Applied approved file change: ${action.path}`);
      action.resolve(`The user approved and applied the file change to ${action.path}.`);
    } catch (error) {
      action.resolve(`The approved file change failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return;
  }
  const session = current();
  if (!session || !terminalHub || session.status !== 'online') {
    action.resolve('The command was not run because the desktop terminal is disconnected.');
    render();
    return;
  }
  runningCommand = { command: action.command, output: '', resolve: action.resolve };
  render();
  try {
    await terminalHub.send('SendCommand', session.id, `${action.command}\r\n`);
    addConversation('status', `Approved and sent: ${action.command}. Mark it complete when the desktop terminal finishes.`);
  } catch (error) {
    const run = runningCommand;
    runningCommand = undefined;
    run?.resolve(`Command send failed: ${error instanceof Error ? error.message : String(error)}`);
    render();
  }
}

function rejectPendingAction(): void {
  const action = pendingAction;
  pendingAction = undefined;
  action?.resolve('The user rejected this proposed action. Do not retry it unless the user asks.');
  if (action) addConversation('status', `Rejected proposed ${action.kind}.`);
  render();
}

function finishRunningCommand(interrupted: boolean): void {
  const run = runningCommand;
  if (!run) return;
  runningCommand = undefined;
  if (run.timer !== undefined) window.clearTimeout(run.timer);
  run.resolve(`${interrupted ? 'Command interrupted by the user.' : 'The user marked the command complete.'}\nCaptured terminal output:\n${run.output.slice(-20_000) || '(no output)'}`);
  render();
}

async function stopAgent(): Promise<void> {
  if (voiceMode) stopVoiceMode();
  if (Capacitor.isNativePlatform()) void voiceConversation.stopSpeaking().catch(() => undefined);
  agentGeneration += 1;
  agentRunning = false;
  releaseBackgroundSession();
  clearAgentProgress();
  if (pendingAction) rejectPendingAction();
  if (runningCommand) {
    const session = current();
    if (session && terminalHub) {
      try {
        await terminalHub.send('SendCommand', session.id, '\x03');
      } catch (error) {
        addConversation('status', `Could not send Ctrl+C: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    finishRunningCommand(true);
  }
  addConversation('status', 'Agent stopped.');
  render();
  scrollToAgentTranscript();
}

async function returnHome(): Promise<void> {
  if (screenControl.isActive()) await screenControl.stop();
  if (voiceMode) stopVoiceMode();
  if (voiceListening) await stopVoiceInput();
  if (Capacitor.isNativePlatform()) void voiceConversation.stopSpeaking().catch(() => undefined);
  if (agentRunning || pendingAction || runningCommand) await stopAgent();
  active = '';
  location.hash = '';
  render();
}

async function openSession(id: string): Promise<void> {
  if (screenControl.isActive()) await screenControl.stop();
  if (voiceMode) stopVoiceMode();
  if (voiceListening) await stopVoiceInput();
  if (Capacitor.isNativePlatform()) void voiceConversation.stopSpeaking().catch(() => undefined);
  if (agentRunning || pendingAction || runningCommand) await stopAgent();
  active = id;
  const previousSessionId = store.activeSessionId;
  if (previousSessionId !== id) { agentDraft = ''; voiceStatus = ''; }
  if (previousSessionId && previousSessionId !== id && aiConversation.length) {
    aiConversationBySession.set(previousSessionId, aiConversation);
  }
  store.activeSessionId = id;
  save();
  tab = 'terminal';
  terminalFollowOutput = true;
  aiConversation = [...(aiConversationBySession.get(id) || [])];
  browsePath = '';
  browseEntries = undefined;
  browseError = '';
  browseLoading = false;
  browseRequestGeneration += 1;
  filePreviewPath = '';
  filePreviewContent = '';
  filePreviewError = '';
  filePreviewLoading = false;
  clipboardText = '';
  clipboardStatus = '';
  systemUsage = undefined;
  systemUsageReceivedAt = 0;
  activeSystemUsageRequestId = '';
  systemUsageSharing = undefined;
  systemSharingCheckGeneration += 1;
  systemMonitoring = true;
  systemHistory = [];
  clipboardRequestGeneration = 0;
  systemUsageStatus = '';
  programItems = undefined;
  programStatus = '';
  programFilter = '';
  activeProgramRequestId = '';
  activeProgramActionRequestId = '';
  activeProgramAction = undefined;
  knownRunningProcesses = new Map();
  knownRunningPrograms = new Set();
  utilityTab = 'clipboard';
  fileTransferStatus = '';
  location.hash = id;
  render();
  const session = current();
  if (session) await connect(session);
}

async function leaveSession(): Promise<void> {
  if (screenControl.isActive()) await screenControl.stop();
  if (voiceMode) stopVoiceMode();
  if (voiceListening) await stopVoiceInput();
  if (Capacitor.isNativePlatform()) void voiceConversation.stopSpeaking().catch(() => undefined);
  if (agentRunning || pendingAction || runningCommand) await stopAgent();
  await clipboardHub?.stop();
  await terminalHub?.stop();
  await filesHub?.stop();
  clipboardHub = undefined;
  const session = current();
  if (session) session.status = 'offline';
  store.activeSessionId = undefined;
  save();
  active = '';
  location.hash = '';
  render();
}

async function testAiProvider(): Promise<void> {
  if (apiTestRunning) return;
  apiTestRunning = true;
  apiTestStatus = 'Testing the API with a short prompt…';
  render();
  try {
    if (!nativeAiAvailable) throw new Error('API testing is available in the installed Android app.');
    const keyStatus = await aiProvider.hasApiKey();
    aiKeyConfigured = keyStatus.configured;
    if (!aiKeyConfigured) throw new Error('Save your provider API key in Settings first.');
    if (!store.aiBaseUrl || !store.aiModel) throw new Error('Enter an API base URL and model in Settings.');
    const response = await aiProvider.completeChat({
      protocol: store.aiProtocol,
      baseUrl: store.aiBaseUrl,
      model: store.aiModel,
      messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
      tools: []
    });
    const reply = (typeof response.choices?.[0]?.message?.content === 'string' ? response.choices[0].message.content.trim() : '');
    if (!reply) throw new Error('The API returned no text. Check that the model supports Chat Completions.');
    apiTestStatus = `Connection successful: ${reply.slice(0, 180)}`;
  } catch (error) {
    apiTestStatus = `API test failed: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    apiTestRunning = false;
    render();
  }
}

async function openSettings(): Promise<void> {
  try {
    aiKeyConfigured = (await aiProvider.hasApiKey()).configured;
    nativeAiAvailable = true;
  } catch {
    nativeAiAvailable = false;
  }
  showModal(`<form id="settings-form" class="dialog-content"><h2>Settings</h2>
    <label>Device name<input id="device" value="${escapeHtml(store.deviceName)}"></label>
    <label>Relay server URL<input id="server" value="${escapeHtml(store.serverUrl)}" placeholder="https://your-server.example"></label>
    <hr><p class="eyebrow">AI API</p>
    <p class="hint">Choose the API format your provider supports. This is not your relay URL or ChatGPT password. You can paste a quoted URL value from YAML; surrounding quotes are removed when saved.</p>
    <label>API format<select id="ai-protocol" data-protocol="${store.aiProtocol}"><option value="openai" ${store.aiProtocol === 'openai' ? 'selected' : ''}>OpenAI-compatible</option><option value="anthropic" ${store.aiProtocol === 'anthropic' ? 'selected' : ''}>Anthropic Messages</option></select></label>
    <p class="hint">Bedrock Mantle uses OpenAI-compatible. Choose Anthropic Messages for Anthropic-format APIs.</p>
    <label>HTTPS API base URL<input id="ai-url" type="text" inputmode="url" value="${escapeHtml(store.aiBaseUrl)}" placeholder="${AI_BASE_URL_EXAMPLES[store.aiProtocol]}"></label>
    <label>Model name / ID<input id="ai-model" value="${escapeHtml(store.aiModel)}" placeholder="Model name from your provider"></label>
    <label>Provider API key<input id="ai-key" type="password" autocomplete="off" placeholder="${aiKeyConfigured ? 'Saved on this Android device; enter a new key to replace it' : 'Paste API key from your provider'}"></label>
    <p class="hint">${nativeAiAvailable ? 'The key is encrypted with Android Keystore. API calls go directly from Android to this HTTPS endpoint.' : 'AI API settings require the installed Android app; browser preview cannot store credentials securely.'}</p>
    <details class="api-help"><summary>Where do I get these values?</summary><p>Create an API key in your provider account and use its HTTPS base URL and exact model ID. For OpenAI, use <code>https://api.openai.com/v1</code>. For Anthropic Messages, use <code>https://api.anthropic.com</code>.</p><p>For Amazon Bedrock Mantle, select OpenAI-compatible and use <code>https://bedrock-mantle.us-east-1.api.aws/v1</code>. Use a Bedrock API key and a model ID available to your AWS account.</p><p>Enter the base URL, not <code>/chat/completions</code> or <code>/v1/messages</code>; the app adds the selected API endpoint automatically. API usage may be billed separately by your provider.</p></details>
    <p class="hint">The task, selected source files, and terminal output are sent to your configured provider when you run the agent.</p>
    <div class="actions"><button class="primary">Save settings</button><button type="button" class="secondary" data-a="remove-ai-key" ${aiKeyConfigured ? '' : 'disabled'}>Remove API key</button></div></form>`);
}

function showModal(html: string): void {
  const dialog = document.querySelector<HTMLDialogElement>('#dialog');
  if (!dialog) throw new Error('Settings dialog was not found.');
  dialog.innerHTML = html;
  dialog.showModal();
  bind();
}

async function browseDirectory(path: string): Promise<void> {
  const generation = ++browseRequestGeneration;
  browseLoading = true;
  browseEntries = [];
  browseError = '';
  browsePath = path;
  render();
  try {
    const result = await requestDirectory(path);
    if (generation !== browseRequestGeneration) return;
    if (result.errorMessage) throw new Error(result.errorMessage);
    browsePath = result.path;
    browseEntries = result.entries || [];
  } catch (error) {
    if (generation !== browseRequestGeneration) return;
    browseEntries = [];
    browseError = error instanceof Error ? error.message : String(error);
  } finally {
    if (generation === browseRequestGeneration) browseLoading = false;
  }
  if (generation === browseRequestGeneration) render();
}

function bind(): void {
  document.querySelectorAll<HTMLElement>('[data-a]').forEach(element => {
    element.onclick = () => {
      const action = element.dataset.a;
      const id = element.dataset.id || '';
      if (action === 'home') {
        void returnHome();
      } else if (action === 'open') {
        void openSession(id).catch(error => console.error('Session connection failed', error));
      } else if (action === 'remove') {
        if (Capacitor.isNativePlatform()) {
          void aiProvider.clearSessionPairingToken({ sessionId: id }).catch(error => {
            console.error('Unable to clear saved desktop credentials', error);
          });
        }
        store.sessions = store.sessions.filter(session => session.id !== id);
        if (store.activeSessionId === id) store.activeSessionId = undefined;
        save();
        render();
      } else if (action === 'leave') {
        void leaveSession().catch(error => console.error('Unable to leave session', error));
      } else if (action === 'tab') {
        if ((tab === 'screen' && element.dataset.tab !== 'screen' && element.dataset.tab !== 'agent' || tab === 'agent' && element.dataset.tab !== 'screen' && element.dataset.tab !== 'agent') && screenControl.isActive()) void screenControl.stop();
        if (tab === 'agent' && element.dataset.tab !== 'agent' && element.dataset.tab !== 'screen') {
          if (voiceMode) stopVoiceMode();
          if (voiceListening) void stopVoiceInput();
          if (Capacitor.isNativePlatform()) void voiceConversation.stopSpeaking().catch(() => undefined);
        }
        tab = element.dataset.tab as Tab;
        render();
        if (tab === 'files' && browseEntries === undefined && !browseLoading &&
          current()?.status === 'online' && filesHub?.state === HubConnectionState.Connected) {
          const session = current();
          void browseDirectory(session?.workspacePath || '');
        }
        if (tab === 'tools' && utilityTab === 'system') void checkSystemSharing();
        if (tab === 'tools' && utilityTab === 'programs' && programItems === undefined) void refreshPrograms();
      } else if (action === 'tool-tab') {
        utilityTab = element.dataset.toolTab as UtilityTab;
        render();
        if (utilityTab === 'system') void checkSystemSharing();
        if (utilityTab === 'programs' && programItems === undefined) void refreshPrograms();
      } else if (action === 'screen-toggle') {
        const session = current();
        if (screenControl.isActive()) void screenControl.stop();
        else if (session && session.status === 'online' && sessionToken) {
          const sessionId = session.id;
          void screenControl.start(normalizeRelayUrl(session.serverUrl || store.serverUrl), sessionId, () => sessionToken,
            () => (tab === 'screen' || tab === 'agent') && current()?.id === sessionId && !document.hidden);
        }
      } else if (action === 'clear-agent-context') {
        if (!agentRunning) {
          aiConversation = [];
          const sessionId = current()?.id;
          if (sessionId) aiConversationBySession.delete(sessionId);
          render();
        }
      } else if (action === 'voice-listen') {
        void startVoiceInput();
      } else if (action === 'agent-auto') {
        if (!agentRunning) {
          store.autoAgentActions = store.autoAgentActions === false;
          save();
          render();
        }
      } else if (action === 'voice-mode') {
        void runVoiceConversation();
      } else if (action === 'voice-interrupt') {
        if (voiceMode && voiceSpeaking) {
          voiceInterruptRequested = true;
          voiceStatus = 'Stopping reply so you can speak…';
          void voiceConversation.stopSpeaking().catch(() => undefined);
        }
      } else if (action === 'voice-replies') {
        voiceReplies = !voiceReplies;
        if (!voiceReplies) void voiceConversation.stopSpeaking().catch(() => undefined);
        voiceStatus = voiceReplies ? 'Spoken replies are on.' : 'Spoken replies are off.';
        render();
      } else if (action === 'voice-stop-speech') {
        void voiceConversation.stopSpeaking().catch(() => undefined);
        voiceStatus = 'Audio stopped.';
        const hint = document.querySelector<HTMLElement>('.voice-hint');
        if (hint) hint.textContent = voiceStatus;
      } else if (action === 'speak-message') {
        const index = Number(element.dataset.index);
        const entry = aiConversation[index];
        if (entry?.role === 'assistant') void speakAgentMessage(entry.text);
      } else if (action === 'clear') {
        output = '';
        terminalOutputSanitizer.reset();
        terminalFollowOutput = true;
        render();
      } else if (action === 'terminal-bottom') {
        terminalFollowOutput = true;
        const terminal = document.querySelector<HTMLPreElement>('#terminal-output');
        if (terminal) terminal.scrollTop = terminal.scrollHeight;
        const jumpButton = document.querySelector<HTMLButtonElement>('.terminal-jump');
        if (jumpButton) jumpButton.hidden = true;
      } else if (action === 'key') {
        const session = current();
        if (session && terminalHub) {
          const value = element.dataset.key === 'Ctrl+C' ? '\x03'
            : element.dataset.key === 'Ctrl+Z' ? '\x1a'
              : element.dataset.key === 'Tab' ? '\t'
                : element.dataset.key === 'Esc' ? '\x1b'
                  : element.dataset.key === '↑' ? '\x1b[A'
                    : element.dataset.key === '↓' ? '\x1b[B' : '';
          if (value) void terminalHub.send('SendInput', session.id, value).catch(error => {
            appendOutput(`\nShortcut send failed: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
      } else if (action === 'refresh') {
        if (agentRunning || pendingAction || runningCommand) {
          addConversation('status', 'Stop the agent before reconnecting this desktop.');
          return;
        }
        const session = current();
        if (session) {
          void connect(session).then(() => {
            if (tab === 'files' && filesHub?.state === HubConnectionState.Connected) {
              void browseDirectory(browsePath || session.workspacePath || '');
            }
          }).catch(error => console.error('Session refresh failed', error));
        }
      } else if (action === 'clipboard-read-phone') {
        void (async () => {
          try {
            clipboardText = Capacitor.isNativePlatform()
              ? (await Clipboard.read()).value
              : await navigator.clipboard.readText();
            clipboardStatus = 'Phone clipboard loaded.';
          } catch (error) {
            clipboardStatus = `Clipboard error: ${error instanceof Error ? error.message : String(error)}`;
          }
          render();
        })();
      } else if (action === 'clipboard-send') {
        const session = current();
        const input = document.querySelector<HTMLTextAreaElement>('#clipboard-text');
        clipboardText = input?.value ?? clipboardText;
        if (!session || !clipboardHub || clipboardHub.state !== HubConnectionState.Connected) {
          clipboardStatus = 'Clipboard error: The desktop clipboard channel is not connected.';
          render();
          return;
        }
        void clipboardHub.invoke('SendMobileClipboard', session.id, clipboardText).then(() => {
          clipboardStatus = 'Text sent to the desktop clipboard.';
          render();
        }).catch(error => {
          clipboardStatus = `Clipboard error: ${error instanceof Error ? error.message : String(error)}`;
          render();
        });
      } else if (action === 'clipboard-request') {
        const session = current();
        if (!session || !clipboardHub || clipboardHub.state !== HubConnectionState.Connected) return;
        const requestGeneration = ++clipboardRequestGeneration;
        clipboardStatus = 'Requesting the desktop clipboard…';
        render();
        void clipboardHub.invoke('RequestDesktopClipboard', session.id).then(() => {
          window.setTimeout(() => {
            if (clipboardRequestGeneration !== requestGeneration || clipboardStatus !== 'Requesting the desktop clipboard…') return;
            clipboardStatus = 'Clipboard error: The desktop did not return its clipboard.';
            if (tab === 'tools' && utilityTab === 'clipboard') render();
          }, 15_000);
        }).catch(error => {
          clipboardStatus = `Clipboard error: ${error instanceof Error ? error.message : String(error)}`;
          render();
        });
      } else if (action === 'clipboard-copy-phone') {
        clipboardText = document.querySelector<HTMLTextAreaElement>('#clipboard-text')?.value ?? clipboardText;
        void (async () => {
          try {
            if (Capacitor.isNativePlatform()) await Clipboard.write({ string: clipboardText });
            else await navigator.clipboard.writeText(clipboardText);
            clipboardStatus = 'Text copied to the phone clipboard.';
          } catch (error) {
            clipboardStatus = `Clipboard error: ${error instanceof Error ? error.message : String(error)}`;
          }
          render();
        })();
      } else if (action === 'system-refresh') {
        void refreshSystemUsage();
      } else if (action === 'system-monitor') {
        systemMonitoring = !systemMonitoring;
        render();
        if (systemMonitoring && systemUsageSharing === true) void refreshSystemUsage(true);
        else if (systemMonitoring && systemUsageSharing === undefined) void checkSystemSharing();
      } else if (action === 'program-refresh') {
        void refreshPrograms();
      } else if (action === 'program-start') {
        const programId = element.dataset.programId;
        if (programId) void runProgramAction('start', programId);
      } else if (action === 'program-stop') {
        const processId = element.dataset.processId;
        if (processId) void runProgramAction('stop', processId);
      } else if (action === 'download-file') {
        const path = element.dataset.path;
        if (path) void downloadRemoteEntry(path);
      } else if (action === 'settings') {
        void openSettings();
      } else if (action === 'scan-qr') {
        void scanQrPairing();
      } else if (action === 'pair') {
        const sessionIdInput = element.dataset.mode === 'session';
        showModal(`<form id="pair-form" class="dialog-content" data-mode="${sessionIdInput ? 'session' : 'code'}"><h2>${sessionIdInput ? 'Enter session ID' : 'Paste pairing code'}</h2><p>${sessionIdInput ? 'Enter the session ID shown by the desktop.' : 'Paste the pairing code shown on the desktop, or paste its QR data.'}</p>
          <label>${sessionIdInput ? 'Session ID' : 'Pairing code'}<input id="pair-id" required autocomplete="off"></label>
          <label>Desktop name<input id="pair-name" placeholder="My desktop"></label>
          <button class="primary">Pair and connect</button></form>`);
      } else if (action === 'browse-root') {
        browsePath = '';
        filePreviewPath = '';
        void browseDirectory('').then(() => {
          if (tab === 'agent') scrollToAgentWorkspace();
        });
      } else if (action === 'browse-folder') {
        filePreviewPath = '';
        void browseDirectory(element.dataset.path || '');
      } else if (action === 'browse-file') {
        void previewRemoteFile(element.dataset.path || '');
      } else if (action === 'browse-up') {
        try {
          const path = normalizeAbsolutePath(browsePath);
          const parent = path.segments.length <= 1
            ? ''
            : formatPath({ ...path, segments: path.segments.slice(0, -1) });
          void browseDirectory(parent);
        } catch (error) {
          browseError = error instanceof Error ? error.message : String(error);
          render();
        }
      } else if (action === 'browse-refresh') {
        void browseDirectory(browsePath);
      } else if (action === 'close-file-preview') {
        filePreviewPath = '';
        filePreviewContent = '';
        filePreviewError = '';
        render();
      } else if (action === 'use-workspace') {
        const session = current();
        if (session && browsePath) {
          session.workspacePath = browsePath;
          save();
          browseEntries = undefined;
          addConversation('status', `Workspace selected: ${browsePath}`);
          render();
        }
      } else if (action === 'save-workspace') {
        const session = current();
        const field = document.querySelector<HTMLInputElement>('#workspace-path');
        if (session && field) {
          try {
            session.workspacePath = formatPath(normalizeAbsolutePath(field.value));
            save();
            addConversation('status', `Workspace saved: ${session.workspacePath}`);
            render();
          } catch (error) {
            addConversation('status', error instanceof Error ? error.message : String(error));
          }
        }
      } else if (action === 'approve') {
        void approvePendingAction();
      } else if (action === 'reject') {
        rejectPendingAction();
      } else if (action === 'command-done') {
        finishRunningCommand(false);
      } else if (action === 'interrupt-agent-command') {
        void stopAgent();
      } else if (action === 'stop-agent') {
        void stopAgent();
      } else if (action === 'test-ai') {
        void testAiProvider();
      } else if (action === 'remove-ai-key') {
        void aiProvider.clearApiKey().then(() => {
          aiKeyConfigured = false;
          document.querySelector<HTMLDialogElement>('#dialog')?.close();
          void openSettings();
        }).catch(error => {
          const form = document.querySelector<HTMLFormElement>('#settings-form');
          let note = form?.querySelector<HTMLParagraphElement>('.error');
          if (form && !note) {
            note = document.createElement('p');
            note.className = 'error';
            form.append(note);
          }
          if (note) note.textContent = `Unable to remove API key: ${error instanceof Error ? error.message : String(error)}`;
        });
      }
    };
  });

  document.querySelector<HTMLFormElement>('#command-form')?.addEventListener('submit', event => {
    event.preventDefault();
    const input = document.querySelector<HTMLInputElement>('#command');
    const session = current();
    const command = input?.value.trim();
    if (!input || !session || !terminalHub || !command) return;
    void terminalHub.send('SendCommand', session.id, `${command}\r\n`).then(() => {
      appendOutput(`\n$ ${command}\n`);
      input.value = '';
    }).catch(error => appendOutput(`\nCommand send failed: ${error instanceof Error ? error.message : String(error)}`));
  });
  const terminalOutput = document.querySelector<HTMLPreElement>('#terminal-output');
  terminalOutput?.addEventListener('scroll', () => {
    const atBottom = terminalOutput.scrollTop + terminalOutput.clientHeight >= terminalOutput.scrollHeight - 24;
    terminalFollowOutput = atBottom;
    const jumpButton = document.querySelector<HTMLButtonElement>('.terminal-jump');
    if (jumpButton) jumpButton.hidden = atBottom;
  });
  if (terminalOutput && terminalFollowOutput) terminalOutput.scrollTop = terminalOutput.scrollHeight;
  document.querySelector<HTMLFormElement>('#agent-form')?.addEventListener('submit', event => {
    void startCodingTask(event);
  });
  document.querySelector<HTMLTextAreaElement>('#agent-task')?.addEventListener('input', event => {
    agentDraft = (event.currentTarget as HTMLTextAreaElement).value;
  });
  document.querySelector<HTMLInputElement>('#ai-screen-consent')?.addEventListener('change', event => { agentScreenEnabled = (event.currentTarget as HTMLInputElement).checked; });
  document.querySelector<HTMLInputElement>('#ai-data-consent')?.addEventListener('change', event => {
    agentConsent = (event.currentTarget as HTMLInputElement).checked;
    store.aiDataConsent = agentConsent;
    save();
  });
  document.querySelector<HTMLSelectElement>('#voice-language')?.addEventListener('change', event => {
    const language = (event.currentTarget as HTMLSelectElement).value;
    store.voiceLanguage = ['hi-IN', 'en-IN'].includes(language) ? language : '';
    save();
  });
  document.querySelector<HTMLFormElement>('#remote-path-form')?.addEventListener('submit', event => {
    event.preventDefault();
    const input = document.querySelector<HTMLInputElement>('#remote-path');
    if (!input) return;
    try {
      void browseDirectory(input.value.trim() ? formatPath(normalizeAbsolutePath(input.value)) : '');
    } catch (error) {
      browseError = error instanceof Error ? error.message : String(error);
      render();
    }
  });
  document.querySelector<HTMLFormElement>('#remote-upload-form')?.addEventListener('submit', event => {
    void uploadSelectedRemoteFile(event);
  });
  document.querySelector<HTMLInputElement>('#program-filter')?.addEventListener('input', event => {
    const input = event.currentTarget as HTMLInputElement;
    programFilter = input.value;
    const query = programFilter.trim().toLowerCase();
    let visible = 0;
    document.querySelectorAll<HTMLElement>('.program-card').forEach(card => {
      const matches = (card.dataset.programSearch || '').includes(query);
      card.hidden = !matches;
      if (matches) visible += 1;
    });
    const empty = document.querySelector<HTMLElement>('#program-filter-empty');
    if (empty) {
      empty.hidden = visible > 0;
      if (programItems?.length) empty.textContent = 'No programs match your search.';
    }
  });
  document.querySelector<HTMLFormElement>('#settings-form')?.addEventListener('submit', event => {
    event.preventDefault();
    void (async () => {
      const device = document.querySelector<HTMLInputElement>('#device')?.value.trim();
      const server = document.querySelector<HTMLInputElement>('#server')?.value.trim();
      const protocol = document.querySelector<HTMLSelectElement>('#ai-protocol')?.value;
      const aiUrl = document.querySelector<HTMLInputElement>('#ai-url')?.value || '';
      const model = document.querySelector<HTMLInputElement>('#ai-model')?.value.trim();
      const key = document.querySelector<HTMLInputElement>('#ai-key')?.value.trim();
      if (!device || !server || !protocol || !model) throw new Error('Device name, relay URL, API format, and model are required.');
      if (protocol !== 'openai' && protocol !== 'anthropic') throw new Error('Choose a supported API format.');
      const normalizedAiUrl = normalizeAiBaseUrl(aiUrl);
      if (key) {
        await aiProvider.storeApiKey({ apiKey: key });
        aiKeyConfigured = true;
      }
      store.deviceName = device;
      store.serverUrl = server.replace(/\/+$/, '');
      store.aiProtocol = protocol;
      store.aiBaseUrl = normalizedAiUrl;
      store.aiModel = model;
      apiTestStatus = '';
      save();
      document.querySelector<HTMLDialogElement>('#dialog')?.close();
      render();
    })().catch(error => {
      const message = error instanceof Error ? error.message : String(error);
      const form = document.querySelector<HTMLFormElement>('#settings-form');
      let note = form?.querySelector<HTMLParagraphElement>('.error');
      if (form && !note) {
        note = document.createElement('p');
        note.className = 'error';
        form.append(note);
      }
      if (note) note.textContent = message;
    });
  });
  document.querySelector<HTMLSelectElement>('#ai-protocol')?.addEventListener('change', event => {
    const select = event.currentTarget as HTMLSelectElement;
    const url = document.querySelector<HTMLInputElement>('#ai-url');
    const previousProtocol = select.dataset.protocol === 'anthropic' ? 'anthropic' : 'openai';
    const nextProtocol = select.value === 'anthropic' ? 'anthropic' : 'openai';
    if (url && url.value.replace(/\/+$/, '') === AI_BASE_URL_EXAMPLES[previousProtocol]) {
      url.value = AI_BASE_URL_EXAMPLES[nextProtocol];
    }
    if (url) url.placeholder = AI_BASE_URL_EXAMPLES[nextProtocol];
    select.dataset.protocol = nextProtocol;
  });
  document.querySelector<HTMLFormElement>('#pair-form')?.addEventListener('submit', event => {
    event.preventDefault();
    void (async () => {
      const form = document.querySelector<HTMLFormElement>('#pair-form');
      const code = document.querySelector<HTMLInputElement>('#pair-id')?.value || '';
      const payload = parsePairingPayload(code, form?.dataset.mode === 'session');
      const desktopName = document.querySelector<HTMLInputElement>('#pair-name')?.value.trim() || '';
      document.querySelector<HTMLDialogElement>('#dialog')?.close();
      pairingStatus = 'Pairing with desktop…';
      render();
      await pairDesktop(payload, desktopName);
    })().catch(error => {
      pairingStatus = `Pairing failed: ${error instanceof Error ? error.message : String(error)}`;
      const dialog = document.querySelector<HTMLDialogElement>('#dialog');
      if (dialog?.open) {
        const form = document.querySelector<HTMLFormElement>('#pair-form');
        let note = form?.querySelector<HTMLParagraphElement>('.error');
        if (form && !note) {
          note = document.createElement('p');
          note.className = 'error';
          form.append(note);
        }
        if (note) note.textContent = pairingStatus;
      } else {
        render();
      }
    });
  });
}

function registerNativeAiAvailability(): void {
  void aiProvider.hasApiKey().then(result => {
    nativeAiAvailable = true;
    aiKeyConfigured = result.configured;
    render();
  }).catch(() => {
    nativeAiAvailable = false;
    aiKeyConfigured = false;
    render();
  });
}

window.onhashchange = () => {
  const requestedSession = location.hash.slice(1);
  if (agentRunning && requestedSession !== active) {
    location.hash = active;
    addConversation('status', 'Stop the coding task before switching sessions.');
    return;
  }
  if (requestedSession !== active && voiceListening) void stopVoiceInput();
  if (requestedSession !== active && voiceMode) stopVoiceMode();
  if (requestedSession !== active && Capacitor.isNativePlatform()) void voiceConversation.stopSpeaking().catch(() => undefined);
  active = requestedSession;
  render();
};

registerNativeAiAvailability();
render();
const startupSession = current();
if (startupSession) {
  void connect(startupSession).catch(error => console.error('Unable to reconnect to the saved desktop on startup', error));
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden && screenControl.isActive() && !voiceMode && !agentRunning) void screenControl.stop();
  const session = current();
  if (document.visibilityState === 'visible' && session && session.status !== 'connecting' &&
      terminalHub?.state !== HubConnectionState.Connected) {
    void connect(session).catch(error => console.error('Unable to reconnect to the saved desktop on resume', error));
  }
});
