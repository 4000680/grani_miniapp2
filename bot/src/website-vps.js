import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { checkWebsiteFts, handleWebsiteFts } from './fts-website.js';
import { handleWebsiteCalculator } from './website-calculator.js';

function openFtsStorage(path) {
  const database = new DatabaseSync(path);
  database.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;');
  database.exec('CREATE TABLE IF NOT EXISTS website_fts (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const read = database.prepare('SELECT value FROM website_fts WHERE key = ?');
  const write = database.prepare(
    'INSERT INTO website_fts VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  );
  let pending = Promise.resolve();
  return {
    transaction(action) {
      // Hold the write lock only for the existing quota/state transaction.
      // checkWebsiteFts calls the external provider outside this transaction.
      const current = pending.then(async () => {
        database.exec('BEGIN IMMEDIATE');
        try {
          const result = await action({
            get(key) {
              const row = read.get(key);
              return row ? JSON.parse(row.value) : undefined;
            },
            put(key, value) {
              write.run(key, JSON.stringify(value));
            },
          });
          database.exec('COMMIT');
          return result;
        } catch (error) {
          database.exec('ROLLBACK');
          throw error;
        }
      });
      pending = current.catch(() => {});
      return current;
    },
    close() {
      database.close();
    },
  };
}

export function createWebsiteApi({ databasePath, avcToken, lookup, readDocument } = {}) {
  const storage = openFtsStorage(databasePath);
  const env = {
    AVC_TOKEN: avcToken,
    APPLICATIONS: {
      getByName: () => ({
        checkWebsiteFts: (vin, browserId, ipKey) =>
          checkWebsiteFts(storage, env, vin, browserId, ipKey, { lookup }),
      }),
    },
  };

  const server = createServer(async (incoming, outgoing) => {
    try {
      const url = new URL(incoming.url, 'http://localhost');
      const isFts = url.pathname === '/api/website/fts';
      const calculator = url.pathname.match(/^\/api\/website\/util\/(options|manual|document|declaration)$/);
      if (!isFts && !calculator) {
        outgoing.writeHead(404).end();
        return;
      }

      const headers = new Headers(incoming.headers);
      // The service binds to loopback. Nginx replaces X-Real-IP on every request.
      headers.set('CF-Connecting-IP', headers.get('X-Real-IP') || incoming.socket.remoteAddress);
      const hasBody = incoming.method !== 'GET' && incoming.method !== 'HEAD';
      const request = new Request(url, {
        method: incoming.method,
        headers,
        ...(hasBody ? { body: Readable.toWeb(incoming), duplex: 'half' } : {}),
      });

      const result = isFts
        ? await handleWebsiteFts(request, env)
        : await handleWebsiteCalculator(request, calculator[1], { readDocument });
      if (result.status >= 500) console.error(isFts ? 'WEBSITE_FTS_ERROR' : 'WEBSITE_DOCUMENT_ERROR');
      outgoing.writeHead(result.status, Object.fromEntries(result.headers));
      if (result.body) await pipeline(Readable.fromWeb(result.body), outgoing);
      else outgoing.end();
    } catch {
      console.error('WEBSITE_API_ERROR');
      if (!outgoing.headersSent) outgoing.writeHead(500).end();
      else outgoing.destroy();
    }
  });
  server.once('close', () => storage.close());
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { WEBSITE_FTS_DB, AVC_TOKEN, WEBSITE_PORT = '8791' } = process.env;
  if (!WEBSITE_FTS_DB || !AVC_TOKEN) throw new Error('WEBSITE_FTS_DB and AVC_TOKEN are required');
  createWebsiteApi({ databasePath: WEBSITE_FTS_DB, avcToken: AVC_TOKEN })
    .listen(Number(WEBSITE_PORT), '127.0.0.1');
}
