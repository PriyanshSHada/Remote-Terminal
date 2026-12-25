# Remote Terminal Northflank Backend

A Northflank-ready self-hosted relay server compatible with the current **Remote Terminal Android app** and desktop/agent flow. Use this instead of `p01--render-backend--xqlzxs8pdyk7.code.run` so your PC and phone traffic stays on your own server.

## What this server does

- Replaces the cloud backend `https://p01--render-backend--xqlzxs8pdyk7.code.run`
- Desktop agent connects here over HTTPS
- Mobile app connects here over HTTPS
- Server relays terminal, clipboard, file, program-control, and live screen-control messages between them
- Supports the Android app routes such as `/api/pairing/:pairingCode/scan` and `/api/session/:sessionId/scan`
- No third-party cloud involved

## Requirements

- Node.js 18+
- A public server/VPS with a domain or static IP
- SSL certificate (Let's Encrypt recommended) — the desktop agent **requires HTTPS**

## Installation

```bash
cd render-backend
npm install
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
| `JOIN_PASSWORD` | No | - | Password required for phone pairing |
| `ALLOWED_ORIGINS` | No | `*` | Comma-separated CORS allowlist |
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
export JOIN_PASSWORD=your-join-password
node server.js
```

### HTTP (only for local testing)

```bash
PORT=5085 node server.js
```

## Desktop/Linux agent setup

1. Open Remote Terminal desktop app on Windows, macOS, or Linux.
2. Go to Settings → Switch connection mode → **Cloud**
3. Set backend URL to your server: `https://your-service.northflank.app`
4. If you set `AGENT_SECRET`, configure it in the agent environment:
   ```bash
   REMOTE_TERMINAL_AGENT_SECRET=your-strong-secret remote-terminal
   ```
5. Restart the agent. It will bootstrap and show a QR code.

## Mobile app setup

1. Open Remote Terminal mobile app
2. Set Server URL to `https://your-service.northflank.app`
3. Scan the QR code from the desktop agent
4. If you set `JOIN_PASSWORD`, enter it when prompted

## Security notes

- Always use HTTPS in production
- Set `AGENT_SECRET` so random agents cannot bootstrap
- Set `JOIN_PASSWORD` so only authorized phones can pair
- Pairing without a QR token requires a configured join password. Session IDs
  and pairing codes alone cannot authorize a phone.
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
- File operation forwarding
- System usage and program list reports

## Live screen sharing and remote input

**Experimental:** the files under `screen-control-work/` are a development
prototype. The desktop bridge has not been verified on Wayland, remote mouse
and keyboard injection is not implemented, and no completed APK is included.
Deploying the relay alone does not enable screen control in existing apps.

The relay now exposes an authenticated SignalR MessagePack endpoint at
`/screenHub`. The desktop agent uses its agent access token and the mobile
client uses its paired session token. Each first binds with `BindAgentChannel`
or `BindMobileChannel`, passing the session ID. Every invocation below must
also include the session ID as its first argument; desktop callbacks receive
that ID, while mobile callbacks do not. The server relays the
following contract; it does not capture a screen or inject input on its own.

| Direction | Client invokes | Peer receives |
| --- | --- | --- |
| Mobile → desktop | `StartScreenShare(sessionId, options)` | `OnStartScreenShare(sessionId, options)` |
| Mobile → desktop | `StopScreenShare(sessionId)` | `OnStopScreenShare(sessionId)` |
| Mobile → desktop | `SendMouseEvent(sessionId, event)` | `OnMouseEvent(sessionId, event)` |
| Mobile → desktop | `SendKeyboardEvent(sessionId, event)` | `OnKeyboardEvent(sessionId, event)` |
| Mobile → desktop | `SetScreenQuality(sessionId, options)` | `OnSetScreenQuality(sessionId, options)` |
| Desktop → mobile | `ScreenShareStarted(sessionId, info)` | `ScreenShareStarted(info)` |
| Desktop → mobile | `ScreenFrame(sessionId, frame)` | `ReceiveScreenFrame(frame)` |
| Desktop → mobile | `ScreenMetrics(sessionId, metrics)` | `ScreenMetrics(metrics)` |
| Desktop → mobile | `ScreenShareStopped(sessionId)` | `ScreenShareStopped()` |
| Desktop → mobile | `ScreenShareError(sessionId, message)` | `ScreenShareError(message)` |

Use normalized pointer coordinates (`x` and `y` from `0` to `1`) in mouse
events so the desktop agent can map them to the current display size. Keyboard
events should include `key`, `code`, `type` (`keydown` or `keyup`), and modifier
flags. Frames can be JPEG/WebP byte arrays or an encoded video chunk; for a
production-quality stream, use WebRTC for the media path and retain this hub
for session control and input.

The existing terminal, files, programs, and clipboard hubs already forward
their updates live. The companion desktop agent needs screen-capture and
input-injection permissions, and the mobile client needs a screen viewer plus
an explicit input-enable control. Keep input disabled until the person at the
desktop approves the session.

If you want, I can also add a tiny reverse-proxy config example for Nginx or Caddy next.
