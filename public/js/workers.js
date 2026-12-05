// Shared Web Worker clients. Each call returns a promise; progress messages
// are routed to an optional callback. Buffers listed in `transfer` are moved
// to the worker without copying.

function createWorker(file) {
  const worker = new Worker(new URL(`./workers/${file}`, import.meta.url), { type: 'module' });
  const pending = new Map();
  let nextId = 0;
  worker.onmessage = (e) => {
    const msg = e.data;
    const job = pending.get(msg.id);
    if (!job) return;
    if (msg.type === 'progress') job.onProgress?.(msg.done, msg.total);
    else {
      pending.delete(msg.id);
      msg.type === 'done' ? job.resolve(msg) : job.reject(new Error(msg.message || 'Worker error'));
    }
  };
  worker.onerror = (e) => {
    for (const job of pending.values()) job.reject(new Error(e.message || 'Worker crashed'));
    pending.clear();
  };
  return (payload, transfer = [], onProgress) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject, onProgress });
      worker.postMessage({ id, ...payload }, transfer);
    });
}

export const runCompression = createWorker('compression.worker.js');
export const runMedia = createWorker('media.worker.js');
