// CompressX server: serves the static frontend (gzip-compressed) and acts as
// the WebSocket signalling/relay server for transfers. It never stores files;
// room state lives only in memory and disappears when users leave.
import express from 'express';
import compression from 'compression';
import { createServer as createHttpServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { attachRooms } from './rooms.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

export function createServer({ log = console.log } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    // Only our own scripts may run; previews and downloads use blob: URLs.
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self'",
        "worker-src 'self' blob:",
        "style-src 'self'",
        "img-src 'self' data: blob:",
        "media-src 'self' blob:",
        "connect-src 'self' ws: wss: blob:",
        "object-src 'none'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
        "form-action 'none'",
      ].join('; ')
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });
  app.use(compression());
  app.use(express.static(PUBLIC_DIR, { extensions: ['html'] }));
  app.get('/health', (_req, res) => res.json({ ok: true, rooms: rooms.rooms.size }));

  const server = createHttpServer(app);
  const rooms = attachRooms(server, { log });
  server.on('close', () => rooms.close());
  return { app, server, rooms };
}

// Start listening only when run directly (not when imported by tests).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const PORT = Number(process.env.PORT) || 3000;
  const { server } = createServer();
  server.listen(PORT, () => console.log(`CompressX running at http://localhost:${PORT}`));
}
