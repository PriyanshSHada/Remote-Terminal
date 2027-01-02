import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { HubConnection, HubConnectionBuilder, HubConnectionState, HttpTransportType, LogLevel } from '@microsoft/signalr';
import { MessagePackHubProtocol } from '@microsoft/signalr-protocol-msgpack';
import { normalizeScreenPoint } from './screen-coordinates';
import { screenFrameState } from './screen-frame';
import { readControlLayout, moveControl, readMouseSensitivity, moveTrackpadPointer, type ControlId, type ControlLayout } from './screen-layout';

const screenView = registerPlugin<{ setImmersive(options: { enabled: boolean }): Promise<void>; addListener(event: 'exitRequested', callback: () => void): Promise<PluginListenerHandle> }>('ScreenView');

type ScreenInfo = { name?: string; width?: number; height?: number; platform?: string };
const CONTROL_LAYOUT_KEY = 'remote-screen-control-layout-v1';
const MOUSE_SENSITIVITY_KEY = 'remote-screen-mouse-sensitivity-v1';
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!));

export class ScreenControl {
  private hub?: HubConnection;
  private sessionId = '';
  private request = 0;
  private imageUrl = '';
  private frame?: Uint8Array;
  private frameAt = 0;
  private lastAgentActionAt = 0;
  private status = 'Start sharing to view and control your laptop.';
  private info?: ScreenInfo;
  private sharing = false;
  private busy = false;
  private fullscreen = false;
  private showControls = false;
  private showKeyboard = false;
  private editingControls = false;
  private controlLayout: ControlLayout = this.loadControlLayout();
  private mouseSensitivity = this.loadMouseSensitivity();
  private text = '';
  private pointer?: number;
  private pointerButton = 1;
  private lastMove = 0;
  constructor(private readonly update: () => void) {
    if (Capacitor.isNativePlatform()) void screenView.addListener('exitRequested', () => this.setFullscreen(false));
  }

  view(online: boolean): string {
    if (this.fullscreen && this.sharing) return this.fullscreenView();
    return `<section class="screen-intro"><div><p class="eyebrow">REMOTE DESKTOP</p><h2>Live screen</h2><p>View your laptop and control it from your phone.</p></div><span class="file-connection ${this.sharing ? 'ready' : ''}"><i></i>${this.sharing ? 'Sharing' : online ? 'Not sharing' : 'Desktop offline'}</span></section>
      <section class="panel screen-panel"><div class="screen-header"><div><strong>${escapeHtml(this.info?.name || 'Desktop preview')}</strong><p id="screen-status" role="status">${escapeHtml(this.status)}</p></div><button type="button" class="${this.sharing || this.busy ? 'danger' : 'primary'}" data-a="screen-toggle" ${!online && !this.sharing && !this.busy ? 'disabled' : ''}>${this.sharing || this.busy ? 'Stop' : 'Start screen'}</button>${this.sharing ? '<button type="button" class="secondary" data-screen-fullscreen>⛶ Full screen</button>' : ''}</div>
      <div id="screen-viewport" class="screen-viewport">${this.imageUrl ? `<img id="screen-image" src="${this.imageUrl}" alt="Live desktop screen. Touch to control the pointer." draggable="false">` : '<div class="screen-placeholder"><span aria-hidden="true">▣</span><strong>No live screen yet</strong><p>Start sharing and approve the request on your laptop.</p></div>'}</div>
      <p class="screen-help">Tap to click, drag to move, and use the buttons below for right-click and scrolling. ${this.info?.platform === 'linux' ? 'Linux text input currently supports English keyboard characters.' : ''}</p>
      <div class="screen-controls"><button type="button" class="secondary" data-screen="right" ${!this.sharing ? 'disabled' : ''}>Right click</button><button type="button" class="secondary" data-screen="scroll-up" ${!this.sharing ? 'disabled' : ''}>Scroll ↑</button><button type="button" class="secondary" data-screen="scroll-down" ${!this.sharing ? 'disabled' : ''}>Scroll ↓</button></div>
      <form id="screen-text-form" class="screen-text-form"><label for="screen-text">Virtual keyboard</label><div><input id="screen-text" type="text" value="${escapeHtml(this.text)}" placeholder="Type text for the laptop" autocomplete="off" ${!this.sharing ? 'disabled' : ''}><button class="primary" ${!this.sharing ? 'disabled' : ''}>Send</button></div></form>
      <div class="screen-keys" role="group" aria-label="Desktop keys">${['Esc', 'Tab', '←', '↑', '↓', '→', 'Backspace', 'Enter'].map((label, index) => `<button type="button" class="secondary" data-screen-key="${['Escape', 'Tab', 'ArrowLeft', 'ArrowUp', 'ArrowDown', 'ArrowRight', 'Backspace', 'Enter'][index]}" ${!this.sharing ? 'disabled' : ''}>${label}</button>`).join('')}${['A', 'C', 'V', 'X', 'Z'].map(key => `<button type="button" class="secondary" data-screen-hotkey="${key}" ${!this.sharing ? 'disabled' : ''}>Ctrl+${key}</button>`).join('')}</div></section>`;
  }

  private fullscreenView(): string {
    const img = this.imageUrl ? `<img id="screen-image" src="${this.imageUrl}" alt="Live desktop screen. Touch to control the pointer." draggable="false">` : '<div class="screen-placeholder"><strong>Waiting for the first screen frame…</strong></div>';
    return `<section class="screen-fullscreen ${this.showControls ? 'has-control-dock' : ''}" aria-label="Full-screen remote desktop">
      <div class="screen-fullscreen-image">${img}</div>
      ${this.showControls ? `<div class="screen-float-top"><span class="screen-live-badge">${this.editingControls ? 'DRAG TO MOVE' : '● LIVE'}</span><button type="button" data-screen-edit>${this.editingControls ? 'Done' : 'Customize'}</button>${this.editingControls ? '<button type="button" data-screen-reset>Reset</button>' : '<button type="button" data-screen-controls-toggle aria-pressed="true">Hide</button><button type="button" data-screen-exit>Exit</button>'}</div>` : `<button type="button" class="screen-controls-handle" data-screen-controls-toggle aria-label="Show controls" aria-pressed="false">☰</button>`}
      ${this.showControls && this.editingControls ? `<div class="screen-sensitivity"><label for="screen-sensitivity">Mouse sensitivity <output id="screen-sensitivity-value">${this.mouseSensitivity}%</output></label><input id="screen-sensitivity" type="range" min="25" max="250" step="5" value="${this.mouseSensitivity}" aria-label="Mouse sensitivity"><div><span>Slow</span><span>Fast</span></div></div>` : ''}
      ${this.showControls ? `<div class="screen-custom-controls ${this.editingControls ? 'editing' : ''}">
        <button type="button" ${this.controlPosition('up')} data-screen-key="ArrowUp" aria-label="Up">▲</button>
        <button type="button" ${this.controlPosition('left')} data-screen-key="ArrowLeft" aria-label="Left">◀</button>
        <button type="button" ${this.controlPosition('down')} data-screen-key="ArrowDown" aria-label="Down">▼</button>
        <button type="button" ${this.controlPosition('right')} data-screen-key="ArrowRight" aria-label="Right">▶</button>
        <button type="button" ${this.controlPosition('escape')} data-screen-key="Escape">Esc</button>
        <div id="screen-trackpad" class="screen-trackpad" ${this.controlPosition('trackpad')} aria-label="Mouse trackpad">MOUSE<br><small>Drag to move</small></div>
        <button type="button" ${this.controlPosition('mouseLeft')} data-screen="left" aria-label="Left click">L</button>
        <button type="button" ${this.controlPosition('mouseRight')} data-screen="right" aria-label="Right click">R</button>
        <button type="button" ${this.controlPosition('scrollUp')} data-screen="scroll-up" aria-label="Scroll up">↑</button>
        <button type="button" ${this.controlPosition('scrollDown')} data-screen="scroll-down" aria-label="Scroll down">↓</button>
        <button type="button" ${this.controlPosition('keyboard')} data-screen-keyboard aria-pressed="${this.showKeyboard}">⌨ Keyboard</button>
      </div>` : ''}
      ${this.showControls && this.showKeyboard ? `<div class="screen-keyboard-overlay"><form id="screen-text-form" class="screen-text-form"><label for="screen-text">Type on laptop</label><div><input id="screen-text" type="text" value="${escapeHtml(this.text)}" placeholder="Type text" autocomplete="off"><button class="primary">Send</button></div></form><div class="screen-keyboard-shortcuts">${['Tab','Backspace','Enter'].map(key => `<button type="button" data-screen-key="${key}">${key}</button>`).join('')}${['A','C','V','X','Z'].map(key => `<button type="button" data-screen-hotkey="${key}">Ctrl+${key}</button>`).join('')}</div></div>` : ''}
    </section>`;
  }

  private loadMouseSensitivity(): number {
    try { return readMouseSensitivity(localStorage.getItem(MOUSE_SENSITIVITY_KEY)); } catch { return 100; }
  }

  private loadControlLayout(): ControlLayout {
    try { return readControlLayout(localStorage.getItem(CONTROL_LAYOUT_KEY)); } catch { return readControlLayout(null); }
  }

  private saveControlLayout(): void {
    try { localStorage.setItem(CONTROL_LAYOUT_KEY, JSON.stringify(this.controlLayout)); } catch { /* Layout still works for this session. */ }
  }

  private controlPosition(id: ControlId): string {
    const { x, y } = this.controlLayout[id];
    return `data-control="${id}" style="left:${x}%;top:${y}%"`;
  }

  private bindControlEditor(): void {
    if (!this.editingControls) return;
    const root = document.querySelector<HTMLElement>('.screen-fullscreen');
    const controlArea = document.querySelector<HTMLElement>('.screen-custom-controls');
    if (!root || !controlArea) return;
    let dragging: { id: ControlId; pointer: number; element: HTMLElement; offsetX: number; offsetY: number } | undefined;
    root.addEventListener('pointerdown', event => {
      const element = (event.target as Element).closest<HTMLElement>('[data-control]');
      if (!element) {
        if ((event.target as Element).closest('.screen-fullscreen-image')) { event.preventDefault(); event.stopPropagation(); }
        return;
      }
      const id = element.dataset.control as ControlId;
      if (!(id in this.controlLayout) || dragging) return;
      event.preventDefault(); event.stopPropagation();
      const rect = element.getBoundingClientRect();
      dragging = { id, pointer: event.pointerId, element, offsetX: rect.left + rect.width / 2 - event.clientX, offsetY: rect.top + rect.height / 2 - event.clientY };
      element.setPointerCapture(event.pointerId);
    }, true);
    root.addEventListener('pointermove', event => {
      if (!dragging || dragging.pointer !== event.pointerId) return;
      event.preventDefault(); event.stopPropagation();
      const position = moveControl(event.clientX + dragging.offsetX, event.clientY + dragging.offsetY, controlArea.getBoundingClientRect(), dragging.element.getBoundingClientRect());
      if (!position) return;
      this.controlLayout[dragging.id] = position;
      dragging.element.style.left = `${position.x}%`;
      dragging.element.style.top = `${position.y}%`;
    }, true);
    const finish = (event: PointerEvent) => {
      if (!dragging || dragging.pointer !== event.pointerId) return;
      event.preventDefault(); event.stopPropagation();
      dragging = undefined;
      this.saveControlLayout();
    };
    root.addEventListener('pointerup', finish, true);
    root.addEventListener('pointercancel', finish, true);
    root.addEventListener('click', event => { if ((event.target as Element).closest('[data-control]')) { event.preventDefault(); event.stopPropagation(); } }, true);
  }

  private setFullscreen(enabled: boolean): void {
    if (enabled && !this.sharing) return;
    this.fullscreen = enabled;
    if (enabled) this.showControls = false;
    if (!enabled) { this.showKeyboard = false; this.editingControls = false; }
    document.body.classList.toggle('screen-fullscreen-active', enabled);
    if (Capacitor.isNativePlatform()) void screenView.setImmersive({ enabled }).catch(() => {});
    this.update();
  }

  bind(): void {
    document.querySelector<HTMLButtonElement>('[data-screen-fullscreen]')?.addEventListener('click', () => this.setFullscreen(true));
    document.querySelector<HTMLButtonElement>('[data-screen-exit]')?.addEventListener('click', () => this.setFullscreen(false));
    document.querySelector<HTMLButtonElement>('[data-screen-controls-toggle]')?.addEventListener('click', () => { this.showControls = !this.showControls; this.showKeyboard = false; this.editingControls = false; this.update(); });
    document.querySelector<HTMLButtonElement>('[data-screen-edit]')?.addEventListener('click', () => { this.editingControls = !this.editingControls; this.showKeyboard = false; this.update(); });
    document.querySelector<HTMLButtonElement>('[data-screen-reset]')?.addEventListener('click', () => { this.controlLayout = readControlLayout(null); this.saveControlLayout(); this.update(); });
    const sensitivity = document.querySelector<HTMLInputElement>('#screen-sensitivity');
    sensitivity?.addEventListener('input', () => {
      this.mouseSensitivity = readMouseSensitivity(sensitivity.value);
      const value = document.querySelector<HTMLOutputElement>('#screen-sensitivity-value');
      if (value) value.textContent = `${this.mouseSensitivity}%`;
      try { localStorage.setItem(MOUSE_SENSITIVITY_KEY, String(this.mouseSensitivity)); } catch { /* Keep the value for this session. */ }
    });
    this.bindControlEditor();
    document.querySelector<HTMLButtonElement>('[data-screen-keyboard]')?.addEventListener('click', () => { this.showKeyboard = !this.showKeyboard; this.update(); if (this.showKeyboard) document.querySelector<HTMLInputElement>('#screen-text')?.focus(); });
    const trackpad = document.querySelector<HTMLElement>('#screen-trackpad');
    let trackPointer: number | undefined, trackX = 0, trackY = 0;
    if (trackpad) {
      trackpad.onpointerdown = event => { event.preventDefault(); if (trackPointer !== undefined) return; trackPointer = event.pointerId; trackX = event.clientX; trackY = event.clientY; trackpad.setPointerCapture(event.pointerId); };
      trackpad.onpointermove = event => { if (event.pointerId !== trackPointer) return; event.preventDefault(); const rect = trackpad.getBoundingClientRect(); if (!rect.width || !rect.height) return; const point = moveTrackpadPointer({ x: this.lastX, y: this.lastY }, event.clientX - trackX, event.clientY - trackY, rect.width, rect.height, this.mouseSensitivity); trackX = event.clientX; trackY = event.clientY; if (!point) return; this.lastX = point.x; this.lastY = point.y; this.send({ type: 'move', x: this.lastX, y: this.lastY }); };
      const release = (event: PointerEvent) => { if (event.pointerId === trackPointer) trackPointer = undefined; };
      trackpad.onpointerup = release; trackpad.onpointercancel = release;
    }
    const image = document.querySelector<HTMLImageElement>('#screen-image');
    if (image) {
      image.onpointerdown = event => { if (!this.sharing || this.pointer !== undefined) return; event.preventDefault(); this.pointer = event.pointerId; this.pointerButton = event.button === 2 ? 3 : 1; image.setPointerCapture(event.pointerId); this.pointerEvent(event, 'down', this.pointerButton); };
      image.onpointermove = event => { if (event.pointerId !== this.pointer || performance.now() - this.lastMove < 35) return; this.lastMove = performance.now(); this.pointerEvent(event, 'move'); };
      const release = (event: PointerEvent) => { if (event.pointerId !== this.pointer) return; this.pointerEvent(event, 'up', this.pointerButton); this.pointer = undefined; };
      image.onpointerup = release;
      image.onpointercancel = release;
      image.oncontextmenu = event => event.preventDefault();
    }
    document.querySelectorAll<HTMLButtonElement>('[data-screen]').forEach(button => button.onclick = () => {
      if (button.dataset.screen === 'left') { this.send({ type: 'down', x: this.lastX, y: this.lastY, button: 1 }); this.send({ type: 'up', x: this.lastX, y: this.lastY, button: 1 }); }
      if (button.dataset.screen === 'right') { this.send({ type: 'down', x: this.lastX, y: this.lastY, button: 3 }); this.send({ type: 'up', x: this.lastX, y: this.lastY, button: 3 }); }
      if (button.dataset.screen === 'scroll-up') this.send({ type: 'scroll', delta: -3 });
      if (button.dataset.screen === 'scroll-down') this.send({ type: 'scroll', delta: 3 });
    });
    document.querySelectorAll<HTMLButtonElement>('[data-screen-key]').forEach(button => button.onclick = () => this.send({ type: 'key', key: button.dataset.screenKey }));
    document.querySelectorAll<HTMLButtonElement>('[data-screen-hotkey]').forEach(button => button.onclick = () => this.send({ type: 'hotkey', key: button.dataset.screenHotkey }));
    const input = document.querySelector<HTMLInputElement>('#screen-text');
    input?.addEventListener('input', () => { this.text = input.value; });
    document.querySelector<HTMLFormElement>('#screen-text-form')?.addEventListener('submit', event => {
      event.preventDefault();
      const text = this.text;
      if (!text) return;
      if (this.info?.platform === 'linux' && /[^\x20-\x7e]/.test(text)) { this.status = 'Linux remote typing currently supports English keyboard characters.'; this.update(); return; }
      if (text.length > 256 || /[\x00-\x1f\x7f]/.test(text)) { this.status = 'Send up to 256 printable characters at a time.'; this.update(); return; }
      this.send({ type: 'text', text });
      this.text = '';
      if (input) input.value = '';
    });
  }
  private lastX = .5;
  private lastY = .5;
  private pointerEvent(event: PointerEvent, type: 'move' | 'down' | 'up', button?: number): void {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const point = normalizeScreenPoint(event.clientX, event.clientY, rect);
    if (!point) return;
    this.lastX = point.x;
    this.lastY = point.y;
    this.send({ type, x: this.lastX, y: this.lastY, ...(button ? { button } : {}) });
  }
  private send(event: Record<string, unknown>): void {
    if (!this.sharing || !this.hub || this.hub.state !== HubConnectionState.Connected) return;
    const hub = this.hub;
    void hub.send('SendScreenInput', this.sessionId, event).catch(() => {
      if (this.hub !== hub) return;
      this.status = 'Control connection failed. Screen sharing stopped.';
      void this.stop(true, true);
    });
  }
  async start(baseUrl: string, sessionId: string, token: () => string, stillVisible: () => boolean): Promise<void> {
    await this.stop(false);
    if (!stillVisible()) return;
    const sequence = ++this.request;
    this.sessionId = sessionId;
    this.busy = true;
    this.status = 'Connecting to screen sharing…';
    this.update();
    const hub = new HubConnectionBuilder().withUrl(`${baseUrl.replace(/\/$/, '')}/screenHub`, { accessTokenFactory: token, transport: HttpTransportType.WebSockets }).withHubProtocol(new MessagePackHubProtocol()).configureLogging(LogLevel.Warning).build();
    this.hub = hub;
    hub.on('ScreenShareStarted', (info: ScreenInfo) => { if (this.hub !== hub) return; this.busy = false; this.sharing = true; this.info = info; this.status = 'Live. Touch the screen to control the laptop.'; this.update(); });
    hub.on('ReceiveScreenFrame', (frame: Uint8Array) => {
      if (this.hub !== hub || !this.sharing || !(frame instanceof Uint8Array) || !frame.byteLength || frame.byteLength > 1024 * 1024) return;
      const hadFrame = Boolean(this.frame);
      const copy = new Uint8Array(frame);
      this.frame = copy;
      this.frameAt = Date.now();
      const next = URL.createObjectURL(new Blob([copy.buffer], { type: 'image/jpeg' }));
      const old = this.imageUrl;
      this.imageUrl = next;
      const image = document.querySelector<HTMLImageElement>('#screen-image');
      if (image) { image.src = next; } else if (!hadFrame) this.update();
      if (old) URL.revokeObjectURL(old);
    });
    hub.on('ScreenShareStopped', () => { if (this.hub === hub) { this.status = 'Screen sharing stopped on the laptop.'; void this.stop(false, true); } });
    hub.on('ScreenShareError', (message: string) => { if (this.hub === hub) { this.status = message || 'Screen sharing failed.'; void this.stop(false, true); } });
    hub.onclose(() => { if (this.hub === hub) { this.status = 'Screen connection closed. Start sharing again.'; void this.stop(false, true); } });
    try {
      await hub.start();
      if (sequence !== this.request) { await hub.stop(); return; }
      await hub.invoke('BindMobileChannel', sessionId);
      await hub.invoke('StartScreenShare', sessionId);
      if (sequence !== this.request) return;
      if (!this.sharing) this.status = 'Approve screen sharing on your laptop.';
      this.update();
    } catch (error) {
      if (sequence !== this.request) return;
      this.status = `Screen sharing failed: ${error instanceof Error ? error.message : String(error)}`;
      await this.stop(false, true);
    }
  }
  async stop(notify = true, keepStatus = false): Promise<void> {
    this.request++;
    const old = this.hub;
    const oldSessionId = this.sessionId;
    this.hub = undefined;
    if (this.imageUrl) URL.revokeObjectURL(this.imageUrl);
    this.imageUrl = '';
    this.frame = undefined;
    this.frameAt = 0;
    this.lastAgentActionAt = 0;
    this.sharing = false;
    this.busy = false;
    this.info = undefined;
    this.pointer = undefined;
    if (this.fullscreen) this.setFullscreen(false);
    if (!keepStatus) this.status = 'Screen sharing stopped.';
    this.update();
    if (notify && old?.state === HubConnectionState.Connected) await old.send('StopScreenShare', oldSessionId).catch(() => undefined);
    if (old) await old.stop().catch(() => undefined);
  }
  async agentScreenshot(): Promise<string> {
    const deadline = Date.now() + 3000;
    while (this.sharing && screenFrameState(Boolean(this.frame), this.frameAt, this.lastAgentActionAt) !== 'ready' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
    if (!this.sharing) throw new Error('Screen sharing is not active. Start it in the Screen tab and approve it on the PC.');
    const state = screenFrameState(Boolean(this.frame), this.frameAt, this.lastAgentActionAt);
    if (state === 'missing') throw new Error('No screen image received. Check whether the Screen tab shows a preview and the PC has approved sharing.');
    if (state === 'waiting') throw new Error('No new screen image arrived after the last action. The action was sent but its result cannot be verified yet.');
    if (!this.frame) throw new Error('No screen image received.');
    const frame = this.frame;
    const request = this.request;
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => !this.sharing || this.request !== request ? reject(new Error('Screen sharing stopped.')) : typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('Could not read screen frame.'));
      reader.onerror = () => reject(new Error('Could not read screen frame.'));
      reader.readAsDataURL(new Blob([frame.slice().buffer], { type: 'image/jpeg' }));
    });
  }
  async agentAction(args: Record<string, unknown>): Promise<string> {
    if (!this.sharing || !this.hub || this.hub.state !== HubConnectionState.Connected) throw new Error('Screen sharing is not active.');
    const action = args.action;
    let events: Record<string, unknown>[];
    const coordinate = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
    if (action === 'click' || action === 'move') {
      if (!coordinate(args.x) || !coordinate(args.y)) throw new Error('x and y must be numbers between 0 and 1.');
      if (action === 'click') {
        const button = args.button ?? 1;
        if (![1, 2, 3].includes(button as number)) throw new Error('Invalid mouse button.');
        events = [{ type: 'down', x: args.x, y: args.y, button }, { type: 'up', x: args.x, y: args.y, button }];
      } else events = [{ type: 'move', x: args.x, y: args.y }];
    } else if (action === 'scroll' && Number.isInteger(args.delta) && Math.abs(args.delta as number) <= 5 && args.delta !== 0) events = [{ type: 'scroll', delta: args.delta }];
    else if (action === 'key' && ['Enter','Backspace','Tab','Escape','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Delete','Home','End','PageUp','PageDown'].includes(args.key as string)) events = [{ type: 'key', key: args.key }];
    else if (action === 'hotkey' && ['A','C','V','X','Z'].includes(args.key as string)) events = [{ type: 'hotkey', key: args.key }];
    else if (action === 'text' && typeof args.text === 'string' && args.text.length > 0 && args.text.length <= 256 && !/[\x00-\x1f\x7f]/.test(args.text) && (this.info?.platform !== 'linux' || !/[^\x20-\x7e]/.test(args.text))) events = [{ type: 'text', text: args.text }];
    else throw new Error('Invalid or unsupported screen action.');
    const hub = this.hub;
    for (const event of events) {
      if (!this.sharing || this.hub !== hub || hub.state !== HubConnectionState.Connected) throw new Error('Screen sharing stopped.');
      await hub.send('SendScreenInput', this.sessionId, event);
    }
    this.lastAgentActionAt = Date.now();
    return 'Input sent; inspect a fresh screen frame to verify the outcome.';
  }
  isSharing(): boolean { return this.sharing && this.hub?.state === HubConnectionState.Connected; }
  agentStatus(): string {
    if (this.sharing && this.frame) return 'Screen connected; showing the last received image';
    if (this.sharing) return 'Screen connected; waiting for a recent frame';
    if (this.busy) return 'Waiting for desktop approval';
    return this.status;
  }
  isActive(): boolean { return this.busy || this.sharing; }
}
