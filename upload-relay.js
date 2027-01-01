'use strict';

// Bridge SignalR uploads to the desktop agent's authenticated HTTP chunk pull.
function createUploadRelay() {
  const transfers = new Map();
  const maxFileBytes = 20 * 1024 * 1024;
  const maxQueuedBytes = 40 * 1024 * 1024;
  const ttl = 5 * 60 * 1000;
  let queuedBytes = 0;
  const key = (sessionId, transferId) => `${sessionId}:${transferId}`;
  const validId = id => typeof id === 'string' && /^[\w-]{1,128}$/.test(id);
  function wake(transfer) {
    if (transfer.waiter) { const waiter = transfer.waiter; transfer.waiter = null; waiter(); }
  }
  function remove(id) {
    const transfer = transfers.get(id);
    if (!transfer) return;
    transfers.delete(id);
    queuedBytes -= transfer.chunks.reduce((sum, chunk) => sum + chunk.data.length, 0);
    transfer.closed = true;
    wake(transfer);
  }
  function cleanup() {
    const now = Date.now();
    for (const [id, transfer] of transfers) if (now - transfer.updatedAt > ttl) remove(id);
  }
  function begin(sessionId, transferId, size) {
    cleanup();
    if (!validId(transferId) || !Number.isSafeInteger(size) || size < 0 || size > maxFileBytes) throw new Error('Invalid upload size or transfer ID.');
    const id = key(sessionId, transferId);
    if (transfers.has(id) || transfers.size >= 100) throw new Error('Too many active uploads or duplicate transfer ID.');
    transfers.set(id, { size, received: 0, chunks: [], done: false, closed: false, waiter: null, updatedAt: Date.now() });
  }
  function chunk(sessionId, transferId, offset, base64) {
    const transfer = transfers.get(key(sessionId, transferId));
    if (!transfer || transfer.done) throw new Error('Upload is not active.');
    if (!Number.isSafeInteger(offset) || offset !== transfer.received || typeof base64 !== 'string' || base64.length > 90000 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)) throw new Error('Invalid upload chunk.');
    const data = Buffer.from(base64, 'base64');
    if (!data.length || data.length > 64 * 1024 || offset + data.length > transfer.size || queuedBytes + data.length > maxQueuedBytes) throw new Error('Upload chunk exceeds the transfer limit or relay capacity.');
    transfer.chunks.push({ offset, data });
    transfer.received += data.length;
    transfer.updatedAt = Date.now();
    queuedBytes += data.length;
    wake(transfer);
  }
  function finish(sessionId, transferId) {
    const transfer = transfers.get(key(sessionId, transferId));
    if (!transfer || transfer.done || transfer.received !== transfer.size) throw new Error('Upload is incomplete.');
    transfer.done = true;
    transfer.updatedAt = Date.now();
    wake(transfer);
  }
  function pull(req, res) {
    cleanup();
    const id = key(req.params.sessionId, req.params.transferId);
    const transfer = transfers.get(id);
    if (!transfer) return res.status(404).end();
    if (transfer.waiter) return res.status(409).end();
    let timer;
    const deliver = () => {
      clearTimeout(timer);
      if (res.destroyed || res.writableEnded) return;
      if (transfer.closed) return res.status(410).end();
      transfer.updatedAt = Date.now();
      const item = transfer.chunks.shift();
      const done = transfer.done && transfer.chunks.length === 0;
      if (item) {
        queuedBytes -= item.data.length;
        res.set('X-Chunk-Offset', String(item.offset));
        res.set('X-Transfer-Done', done ? '1' : '0');
        res.type('application/octet-stream').send(item.data);
      } else {
        if (done) res.set('X-Transfer-Done', '1');
        res.status(204).end();
      }
      // The desktop may start a second pull while finalizing. Keep the
      // completion marker briefly so that repeated pulls remain idempotent.
    };
    if (transfer.chunks.length || transfer.done) return deliver();
    transfer.waiter = deliver;
    const requested = Number(req.query.timeoutMs);
    const timeout = Number.isFinite(requested) ? Math.max(100, Math.min(10000, requested)) : 10000;
    timer = setTimeout(() => { if (transfer.waiter === deliver) transfer.waiter = null; deliver(); }, timeout);
    res.on('close', () => { clearTimeout(timer); if (transfer.waiter === deliver) transfer.waiter = null; });
  }
  return { begin, chunk, finish, pull, cleanup, removeSession(sessionId) { for (const id of transfers.keys()) if (id.startsWith(`${sessionId}:`)) remove(id); } };
}
module.exports = { createUploadRelay };
