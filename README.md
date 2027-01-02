# Remote Terminal Northflank Backend

A Northflank-ready self-hosted relay server compatible with the current **Remote Terminal Android app** and desktop/agent flow. Use this instead of `p01--render-backend--xqlzxs8pdyk7.code.run` so your PC and phone traffic stays on your own server.

## What this server does

- Replaces the cloud backend `https://p01--render-backend--xqlzxs8pdyk7.code.run`
- Desktop agent connects here over HTTPS
- Mobile app connects here over HTTPS
- Server relays terminal, clipboard, file, and program-control messages between them
- Supports the Android app routes such as `/api/pairing/:pairingCode/scan` and `/api/session/:sessionId/scan`
- No third-party relay cloud is required. If you use the optional AI agent,
  Android sends requests directly to the model provider you configure.

## Requirements

- Node.js 18+
- A public server/VPS with a domain or static IP
- SSL certificate (Let's Encrypt recommended) — the desktop agent **requires HTTPS**

## Installation

```bash
git clone git@github.com:PriyanshSHada/Remote-Terminal.git
cd Remote-Terminal
npm ci
```

## Configuration

Set environment variables:

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `PORT` | No | `8080` (managed container) / `443` when `HTTPS=true` | HTTP server port |
| `HOST` | No | 0.0.0.0 | Bind address |
| `HTTPS` | No on Northflank | false | Enable HTTPS for local/self-managed TLS only |
| `SSL_KEY_FILE` | If HTTPS | - | Path to SSL private key |
| `SSL_CERT_FILE` | If HTTPS | - | Path to SSL certificate |
| `PUBLIC_SERVER_URL` | Recommended | auto-detected | Canonical URL returned to app and agent |
| `AGENT_SECRET` | No | - | Secret required for desktop agent bootstrap |
| `ALLOWED_ORIGINS` | No | `*` | Comma-separated origins for browser HTTP and WebSocket requests |
| `CORS_ORIGIN` | Legacy | `*` | Backward-compatible CORS setting |
| `SESSION_TOKEN_LIFETIME_MINUTES` | No | `1440` | Lifetime for mobile session tokens |
| `AGENT_TOKEN_LIFETIME_MINUTES` | No | `1440` | Lifetime for agent auth tokens |
| `TRUST_PROXY` | No | true | Trust X-Forwarded-* headers |

## Running

### On Northflank

1. Create a new Northflank service from this repository.
2. Use the Dockerfile build option.
3. Set the container start command to `npm start` if Northflank asks for one.
4. In **Ports**, expose container port `8080` as a public HTTP port. Enable WebSockets if your port settings offer that switch.
5. Set `PUBLIC_SERVER_URL` to the exact public URL shown by Northflank, for example `https://your-service.northflank.app`. Do not use `http://0.0.0.0:8080` or an older deployment URL.
6. Set the health check path to `/health` on port `8080`.
7. Leave `HTTPS=false` because Northflank terminates TLS for you.

### With HTTPS on your own server

```bash
export HTTPS=true
export SSL_KEY_FILE=/path/to/privkey.pem
export SSL_CERT_FILE=/path/to/fullchain.pem
export PUBLIC_SERVER_URL=https://your-domain.com
export AGENT_SECRET=your-strong-secret
node server.js
```

### HTTP (only for local testing)

```bash
HOST=127.0.0.1 PORT=5085 node server.js
```

Run `npm test` from the source checkout. The suite starts a temporary relay
on localhost and connects SignalR clients using the Android and desktop
protocols. The offline desktop test waits 15 seconds for the activation
timeout. No phone or desktop agent is required.

Android file uploads require the updated relay, including `upload-relay.js`.
Deploy the current server alongside the Android app update; the Dockerfile
includes both files. Uploads and downloads in the Android app are limited to
20 MiB per file. Enable remote file access in the desktop app and open a
destination folder before uploading.

## Connection troubleshooting

The desktop registers on `/agentHub` while it waits for the phone. When the
phone activates a session, the desktop opens `/terminalHub`. The relay waits
up to 15 seconds for this channel before confirming the terminal is ready.
If it times out, the phone slot is released. Check the desktop connection
and retry. Opening files or clipboard alone does not mark the terminal ready.

If the desktop connects but the phone cannot connect, check that both clients
use the same relay and that only one replica is running. If you configured
`ALLOWED_ORIGINS`, include the WebView origin sent by the Android app.
Requests without an Origin header still require the usual authentication.

## Desktop/Linux agent setup

1. Open Remote Terminal desktop app on Windows, macOS, or Linux.
2. Select **Cloud** in Settings. The cloud-only installer already uses this mode.
3. Set backend URL to your server: `https://your-service.northflank.app`
4. If you set `AGENT_SECRET`, configure it in the agent environment:
   ```bash
   REMOTE_TERMINAL_AGENT_SECRET=your-strong-secret remote-terminal
   ```
5. Restart the agent. It will bootstrap and show a QR code.

## Install the desktop agent from a terminal

Place the matching installer and install script in the same folder. The script asks for one-time confirmation, installs the app, and starts it minimized when a desktop session is available. The app keeps pairing and activity history in the user profile; terminal transcripts are not saved. Login startup follows the saved setting and can be changed in Settings.

### Linux x64

```bash
chmod +x install-linux.sh
./install-linux.sh
```

The script uses `sudo` for the `.deb` install. If there is no active graphical session, start the agent after logging in with:

```bash
"/opt/Remote Terminal/run-linux.sh" --start-minimized
```

### Windows x64 (PowerShell)

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\install-windows.ps1
```

The installer requests administrator approval once. To uninstall, use the normal package manager on Linux or Windows **Installed apps**; user-profile pairing and activity data are kept.

## Mobile app setup

1. Open Remote Terminal mobile app
2. Set Server URL to `https://your-service.northflank.app`
3. Scan the QR code from the desktop agent, or enter its pairing code or
   session ID in the Android app.
4. Pairing codes and session IDs do not require a password.

The Android app saves the QR pairing credential encrypted with Android
Keystore so a saved desktop can reconnect after the app restarts. After
updating from an older app version, scan the QR code once more to save this
credential for that existing session.

## Android remote-control features

The Android session's **Tools** tab groups the desktop controls alongside
**Jack**, the AI agent:

- **Clipboard** sends text to the desktop, requests desktop clipboard text, and
  reads or writes the phone clipboard.
- **System** requests a system-usage report and can enable or stop live usage
  updates.
- **Files** browses and previews remote files and supports upload/download.
  Mobile transfers are limited to 20 MiB; downloaded Android files are saved
  under `Downloads/RemoteTerminal`.
- **Programs** lists desktop programs and exposes start/stop actions when the
  desktop report includes the required program or process IDs.

These controls use the existing desktop relay channels. Their availability
depends on the paired desktop agent supporting the corresponding operation.

### Live screen and remote input

The session's **Screen** tab requests a live desktop preview and lets you tap,
drag, scroll, send text, and use common keyboard shortcuts. The person at the
desktop selects a display and accepts the request; the always-visible sharing
window can be closed locally to stop access. Switching between Screen and Jack
keeps the screen share and an active voice conversation open. Leaving those
tabs or disconnecting stops sharing. Frames are sent as low-rate JPEG previews,
so this is not yet a full-speed video stream.

To let the AI use the shared screen, start sharing in **Screen**, approve it on
the desktop, then switch to **Jack** and check **Allow AI to view and control
the shared screen**. A vision-capable model and provider are required. The agent
requests screenshots as needed and can send clicks, pointer movement, scrolling,
text, keys, and supported Ctrl shortcuts while automatic desktop actions are on.
Screenshots are sent to the configured AI provider and may contain sensitive
information. Stop sharing on the desktop or in the Screen tab to revoke access.
If automatic desktop actions are off, the agent can view the screen but cannot
send screen input; commands continue to follow the existing approval setting.
Screen input is sent without a desktop execution acknowledgement, so the agent
must inspect a later frame to verify the result.
Jack is instructed to leave the sharing indicator open. The updated desktop
agent also blocks remote clicks within the indicator window; the person at the
desktop can still close it to stop sharing. Window-position reporting varies
by desktop environment, especially on Wayland.

The desktop agent, Android app, and relay all need the screen-control update.
Desktop input supports Windows and Linux X11. On Linux Wayland, screen sharing
and input use the desktop portal and PipeWire and depend on portal support and
user consent. Linux X11 text input currently accepts English keyboard
characters. Windows protected or secure desktop screens may not be available.
The maintained desktop sources can be copied into an extracted agent with
`node screen-control-work/desktop/install-screen-control.js` before packaging.
The relay change must be deployed before connecting the Screen tab.

## Development and tests

Run the relay tests with `npm test` in the repository root. For the Android
client, run `npm ci` and `npm run build` in
`screen-control-work/android-client`; its JavaScript tests can be run with
`node --test tests/*.test.mjs` from the same directory. Building an Android
APK also requires a configured Android SDK and Java environment; use
`npm run android:apk` in that directory.

## Android AI coding agent

The Android app's **Jack** tab supports both OpenAI-compatible Chat
Completions APIs and Anthropic Messages APIs. Choose the protocol in app
**Settings → AI API**:

- **OpenAI-compatible:** OpenAI uses `https://api.openai.com/v1`. Amazon
  Bedrock Mantle uses `https://bedrock-mantle.us-east-1.api.aws/v1`; select
  this protocol and use a Bedrock API key and a model available to your AWS
  account.
- **Anthropic Messages:** use `https://api.anthropic.com` and an Anthropic API
  key. Other Anthropic-compatible providers should use their documented base
  URL and model ID.

Enter the exact model ID supported by the selected provider. The app adds the
appropriate `/chat/completions` or `/v1/messages` endpoint automatically.
Provider API access or usage may be billed separately.

Select a project folder in **Jack** and describe the task. The data-sharing
choice is remembered on the device. With **Automatic desktop actions on**, the
agent runs requested commands and applies workspace edits without separate
approval. Turn it off to review each action. Commands must return to the shell;
interactive or long-running commands may time out and require attention in the
Terminal tab. Background commands ending in `&` are supported. If a command
is blocked or its completion cannot be confirmed, the current task stops;
voice conversation can continue and an uncertain command is not automatically
repeated. The agent can search project files and run validation. Recent user/agent chat context is
kept in memory per desktop while the app is open; use **Clear** in the activity
panel to remove it. This context is not saved across app restarts.

In **Jack**, allow sharing with your provider and tap **Start voice
conversation** to speak hands-free. Recognized speech is sent automatically;
Jack normally gives a short reply and provides more detail when asked. It
speaks the reply and then listens again, including after pauses. With wired or
Bluetooth headphones connected, speak while Jack is replying to interrupt.
On the phone speaker, use **Interrupt and speak**; listening during playback
is disabled to reduce the chance that Jack hears its own voice. Interruption
while a model request or desktop action is processing is not supported.
Stop the conversation at any time.
Choose Hindi, English (India), or the device language for speech recognition.
Desktop actions follow the automatic-actions setting. Alternatively, use
**Dictate** to review a transcription before sending, turn **Replies on** to
hear replies, or tap **Listen** on an individual reply.
Speech recognition uses the Android device's configured speech service, which
may send audio over the internet. Spoken replies use its text-to-speech engine;
the app prefers a male-labelled voice when the engine supplies one, otherwise
it uses the device's available voice. Markdown formatting is removed from
spoken replies.

An active voice conversation starts an Android foreground service with a
notification and a partial wake lock, allowing the conversation and an active
screen share to continue when the display times out. Start the conversation
while the app is visible and grant microphone permission. Device battery
policies, speech services, network interruptions, or Android stopping the app
can still interrupt a session; background behavior varies by device.

The API key is encrypted with Android Keystore. Model requests go directly
from Android to the configured HTTPS endpoint; the relay does not receive the
key. Tasks, selected source files, and terminal output are sent to the chosen
provider. You can chat while a saved desktop is offline; desktop tools require
the desktop to be online. Select a project folder and enable
remote file access for file inspection or edits; desktop-only actions do not
require a project folder.

For YouTube music requests, the agent resolves the top matching video and
opens its watch page with autoplay requested. Browser autoplay restrictions
may still require you to press Play.

### Using the AI agent

1. Pair and connect to the desktop by scanning its QR code or entering its
   pairing code or session ID.
2. Open **Settings → AI API**. Choose **OpenAI-compatible** or
   **Anthropic Messages**, then enter the provider's HTTPS base URL, exact
   model ID, and API key. For Bedrock Mantle, use
   `https://bedrock-mantle.us-east-1.api.aws/v1` with **OpenAI-compatible**.
3. Save settings, open the **AI Agent** tab, and tap **Test API connection**.
   API access or usage may be billed separately by your provider.
4. Choose a project folder if needed, then describe the task. Review the
   remembered data-sharing and automatic-actions settings.
5. Use **Stop task** to interrupt. If automatic actions are off, review and
   approve each proposed file diff and shell command.

The AI Agent tab is available beside **Terminal**. The API key is encrypted
with Android Keystore and API requests go directly from Android to the
provider; the relay does not receive the key. Source files and terminal output
are sent to the selected API only while running an agent task.
Agent file reads and writes are limited to 1 MiB per file; source-file contents
are returned in bounded excerpts, and large files can be read by line range.
Workspace search is bounded and skips common generated and credential
directories. Common credential, private-key, and Git metadata paths are blocked
from the file tools.

## Security notes

- Always use HTTPS in production
- Set `AGENT_SECRET` so random agents cannot bootstrap
- Pairing is passwordless. Anyone who knows an active session ID or pairing
  code can pair a phone while that desktop session is open. Keep session IDs,
  pairing codes, and QR codes private.
- Keep your SSL certificates up to date
- Firewall the server so only necessary ports are open

## Limitations

This is a community-compatible relay implementation. It covers:
- Agent bootstrap and token refresh
- Session creation and QR pairing
- Mobile scan endpoints expected by the Android app
- SignalR MessagePack hub negotiation
- Terminal command/input/resize forwarding
- Clipboard forwarding
- File operation forwarding, including SignalR downloads up to 100 MiB
  in chunks of 512 KiB
- System usage and program list reports

Sessions and credentials are stored in memory. Restarting or redeploying the
server clears them, so the desktop agent must reconnect and the phone may need
to pair again. Multiple server replicas do not share session state.
