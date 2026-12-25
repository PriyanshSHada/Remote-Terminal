"use strict";

// Attach to an already authenticated and session-bound SignalR screen hub.
// The desktop application is responsible for stopping this controller when
// its paired session ends. Remote input is deliberately not implemented here.
const { BrowserWindow, desktopCapturer, dialog, ipcMain, session: electronSession } = require("electron");
const { randomUUID } = require("node:crypto");

function createScreenShareController(hub) {
  let active = null;
  let generation = 0;

  async function stop(notify = true) {
    generation++;
    const previous = active;
    active = null;
    if (!previous) return;
    ipcMain.removeListener(previous.channel, previous.onFrame);
    if (!previous.window.isDestroyed()) previous.window.destroy();
    if (notify) await hub.send("ScreenShareStopped", previous.sessionId).catch(() => {});
  }

  async function start(sessionId) {
    await stop();
    const request = ++generation;
    const choice = await dialog.showMessageBox({
      type: "question", buttons: ["Deny", "Share screen"], defaultId: 0, cancelId: 0,
      title: "Screen sharing request",
      message: "A paired device wants to view your screen.",
      detail: "Choose Share screen to select a display. Remote mouse and keyboard control are not enabled."
    });
    if (request !== generation) return;
    if (choice.response !== 1) {
      await hub.send("ScreenShareError", sessionId, "Screen sharing was declined.");
      return;
    }

    try {
      // A separate partition confines the display-media handler to this window.
      const partition = `screen-share-${randomUUID()}`;
      const captureSession = electronSession.fromPartition(partition);
      captureSession.setDisplayMediaRequestHandler(async (_request, callback) => {
        try {
          const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } });
          if (request !== generation || !sources.length) return callback({});
          const selection = await dialog.showMessageBox({
            type: "question", title: "Choose a display", message: "Select the display to share",
            buttons: [...sources.map(source => source.name), "Cancel"], cancelId: sources.length,
            defaultId: sources.length
          });
          if (request !== generation || selection.response >= sources.length) return callback({});
          callback({ video: sources[selection.response] });
        } catch {
          callback({});
        }
      }, { useSystemPicker: true });

      const channel = `screen-frame-${randomUUID()}`;
      const window = new BrowserWindow({ title: "Remote Terminal screen sharing", width: 420, height: 210, webPreferences: { partition, nodeIntegration: true, contextIsolation: false, sandbox: false } });
      const state = { window, channel, sessionId, sending: false, onFrame: null };
      state.onFrame = (_event, type, value) => {
        if (active !== state || _event.sender !== window.webContents) return;
        if (type === "error") {
          void hub.send("ScreenShareError", sessionId, String(value).slice(0, 300)).finally(() => stop(false));
        } else if (type === "started") {
          void hub.send("ScreenShareStarted", sessionId, value).catch(() => {});
        } else if (type === "frame" && !state.sending && value instanceof Uint8Array && value.byteLength <= 2 * 1024 * 1024) {
          state.sending = true;
          void hub.send("ScreenFrame", sessionId, { mimeType: "image/jpeg", data: Buffer.from(value) }).catch(() => stop(false)).finally(() => { state.sending = false; });
        } else if (type === "ended") {
          void stop();
        }
      };
      active = state;
      ipcMain.on(channel, state.onFrame);
      window.on("closed", () => { if (active === state) void stop(); });
      const html = `<!doctype html><p>Remote Terminal screen sharing</p><button id="start">Start sharing</button> <button id="stop">Stop sharing</button><video autoplay muted playsinline style="display:none"></video><canvas style="display:none"></canvas><script>
        const { ipcRenderer } = require('electron');
        const channel = ${JSON.stringify(channel)};
        document.querySelector('#stop').onclick = () => ipcRenderer.send(channel, 'ended');
        document.querySelector('#start').onclick = async () => {
          document.querySelector('#start').disabled = true;
          try {
          const stream = await navigator.mediaDevices.getDisplayMedia({video: true, audio: false});
          const track = stream.getVideoTracks()[0];
          track.onended = () => ipcRenderer.send(channel, 'ended');
          const video = document.querySelector('video'); video.srcObject = stream; await video.play();
          const canvas = document.querySelector('canvas');
          ipcRenderer.send(channel, 'started', track.getSettings());
          const tick = () => {
            if (track.readyState !== 'live') return;
            canvas.width = Math.min(video.videoWidth, 1280);
            canvas.height = Math.round(video.videoHeight * canvas.width / video.videoWidth);
            if (canvas.width && canvas.height) {
              canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
              canvas.toBlob(async blob => { if (blob) ipcRenderer.send(channel, 'frame', Buffer.from(await blob.arrayBuffer())); }, 'image/jpeg', 0.65);
            }
            setTimeout(tick, 250);
          }; tick();
          } catch (error) { ipcRenderer.send(channel, 'error', String(error)); }
        };
      </script>`;
      await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    } catch (error) {
      await stop(false);
      await hub.send("ScreenShareError", sessionId, String(error.message || error)).catch(() => {});
    }
  }

  hub.on("OnStartScreenShare", start);
  hub.on("OnStopScreenShare", () => { void stop(); });
  return { stop };
}

module.exports = { createScreenShareController };
