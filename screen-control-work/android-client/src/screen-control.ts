import { HubConnection, HubConnectionBuilder, HttpTransportType } from '@microsoft/signalr';
import { MessagePackHubProtocol } from '@microsoft/signalr-protocol-msgpack';

// This panel uses its own session connection so it can coexist with the
// terminal and other tabs. A desktop agent must implement /screenHub too.
const button = document.createElement('button');
button.textContent = 'Live screen';
button.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:9998;padding:12px;border-radius:12px;background:#3155c6;color:white;border:0';
document.body.appendChild(button);

const dialog = document.createElement('dialog');
dialog.style.cssText = 'width:min(95vw,900px);max-height:90vh;background:#111827;color:white;border:0;border-radius:12px';
dialog.innerHTML = `<form id="screen-pair"><h2>Live screen</h2><label>Server URL <input name="server" type="url" required></label><br><label>Session ID <input name="session" required></label><br><label>Join password <input name="password" type="password"></label><br><label>QR pairing token <input name="qr" type="password"></label><br><button>Connect</button> <button type="button" id="screen-close">Close</button></form><p id="screen-status">Enter your desktop session details.</p><div id="screen-view" style="position:relative;touch-action:none"><img id="screen-image" alt="Desktop screen" style="width:100%;display:block"></div><label><input id="screen-input-enabled" type="checkbox"> Enable mouse and keyboard</label><br><input id="screen-keyboard" placeholder="Tap here to type" autocomplete="off">`;
document.body.appendChild(dialog);
button.onclick = () => dialog.showModal();
const status = dialog.querySelector<HTMLElement>('#screen-status')!;
const image = dialog.querySelector<HTMLImageElement>('#screen-image')!;
const enabled = dialog.querySelector<HTMLInputElement>('#screen-input-enabled')!;
let connection: HubConnection | undefined;
let session = '';
let imageUrl = '';
let sequence = 0;

async function closeScreen() {
  sequence++;
  const old = connection;
  connection = undefined;
  if (old) {
    await old.send('StopScreenShare', session).catch(() => undefined);
    await old.stop().catch(() => undefined);
  }
  if (imageUrl) URL.revokeObjectURL(imageUrl);
  imageUrl = '';
  image.removeAttribute('src');
  enabled.checked = false;
}
dialog.querySelector<HTMLButtonElement>('#screen-close')!.onclick = () => { void closeScreen(); dialog.close(); };
dialog.addEventListener('cancel', () => { void closeScreen(); });
dialog.querySelector<HTMLFormElement>('#screen-pair')!.onsubmit = async event => {
  event.preventDefault();
  await closeScreen();
  const current = ++sequence;
  const form = new FormData(event.currentTarget as HTMLFormElement);
  const base = String(form.get('server')).replace(/\/+$/, '');
  session = String(form.get('session')).trim();
  status.textContent = 'Connecting…';
  try {
    const result = await fetch(`${base}/api/session/${encodeURIComponent(session)}/scan`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: 'Android', platform: 'android', joinPassword: form.get('password') || undefined, qrPairingToken: form.get('qr') || undefined })
    });
    if (!result.ok) throw new Error(`Pairing failed (${result.status})`);
    const paired = await result.json() as { sessionId: string; sessionToken: string };
    if (current !== sequence) return;
    session = paired.sessionId;
    const hub = new HubConnectionBuilder().withUrl(`${base}/screenHub`, { accessTokenFactory: () => paired.sessionToken, transport: HttpTransportType.WebSockets }).withHubProtocol(new MessagePackHubProtocol()).build();
    connection = hub;
    hub.on('ReceiveScreenFrame', (frame: { data: Uint8Array | number[]; mimeType?: string }) => {
      if (!frame?.data || hub !== connection) return;
      const bytes = new Uint8Array(frame.data);
      const next = URL.createObjectURL(new Blob([bytes], { type: frame.mimeType === 'image/webp' ? 'image/webp' : 'image/jpeg' }));
      image.src = next;
      if (imageUrl) URL.revokeObjectURL(imageUrl);
      imageUrl = next;
    });
    hub.on('ScreenShareStarted', () => { status.textContent = 'Screen sharing started.'; });
    hub.on('ScreenShareStopped', () => { status.textContent = 'Screen sharing stopped.'; enabled.checked = false; });
    hub.on('ScreenShareError', (message: string) => { status.textContent = message || 'Screen sharing failed.'; });
    hub.onclose(() => { if (connection === hub) { status.textContent = 'Disconnected.'; enabled.checked = false; connection = undefined; } });
    await hub.start();
    if (current !== sequence) { await hub.stop(); return; }
    await hub.invoke('BindMobileChannel', session, 'Android', 'android');
    await hub.invoke('StartScreenShare', session, {});
    status.textContent = 'Waiting for desktop approval…';
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : 'Connection failed.';
    await closeScreen();
  }
};
function sendPointer(event: PointerEvent, type: string) {
  if (!enabled.checked || !connection) return;
  const rect = image.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  void connection.send('SendMouseEvent', session, { type, x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)), y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)), button: event.button, buttons: event.buttons }).catch(() => undefined);
}
let lastMove = 0;
image.addEventListener('pointerdown', event => {
  if (!enabled.checked) return;
  image.setPointerCapture(event.pointerId);
  sendPointer(event, 'down');
});
image.addEventListener('pointermove', event => {
  if (!enabled.checked || !event.buttons || performance.now() - lastMove < 40) return;
  lastMove = performance.now();
  sendPointer(event, 'move');
});
image.addEventListener('pointerup', event => sendPointer(event, 'up'));
image.addEventListener('pointercancel', event => sendPointer(event, 'up'));
const keyboard = dialog.querySelector<HTMLInputElement>('#screen-keyboard')!;
for (const type of ['keydown', 'keyup'] as const) keyboard.addEventListener(type, event => {
  if (!enabled.checked || !connection) return;
  void connection.send('SendKeyboardEvent', session, { type, key: event.key, code: event.code, altKey: event.altKey, ctrlKey: event.ctrlKey, shiftKey: event.shiftKey, metaKey: event.metaKey }).catch(() => undefined);
});
