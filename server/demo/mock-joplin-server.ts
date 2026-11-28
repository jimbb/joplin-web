import express, { Request, Response } from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { randomBytes } from 'crypto';

/**
 * In-memory stand-in for Joplin Server's sync-target API.
 *
 * Implements exactly the endpoints Joplin Web uses (see src/services/joplin-api.ts):
 *   GET    /api/ping
 *   POST   /api/sessions                              { email, password } -> { id, user_id }
 *   POST   /logout                                    ends the session (X-API-AUTH or sessionId cookie)
 *   GET    /api/items/root:/:/children                paginated { items, has_more, cursor }
 *   GET    /api/items/root:/<name>:/content           raw item text, resource binary or info.json
 *   PUT    /api/items/root:/<name>:/content           multipart upload (field "file")
 *   DELETE /api/items/root:/<name>:
 *   GET    /api/items/root/delta                      only with `delta: true`: { items, cursor, has_more }
 *
 * Used by the integration tests and the local demo (npm run demo). Never point it at real data.
 */

export interface MockItem {
  content: Buffer;
  contentType: string;
  updatedTime: number;
}

export interface MockJoplinServerOptions {
  email: string;
  password: string;
  /** Initial items keyed by item name ("<id>.md" or ".resource/<id>") */
  items?: Map<string, MockItem>;
  /** Page size for the children listing, small values exercise cursor pagination */
  pageSize?: number;
  /** Serve the delta feed (unknown route, i.e. 404, otherwise, like an old Joplin Server) */
  delta?: boolean;
}

export interface MockChange {
  item_name: string;
  type: number;
  updated_time: number;
}

export interface MockJoplinServer {
  url: string;
  items: Map<string, MockItem>;
  /** Active session tokens on the mock Joplin Server */
  sessions: Set<string>;
  /**
   * Makes the next `count` requests to /api/items answer with `status`, to simulate
   * Joplin Server failures (e.g. 500) in tests. Calls queue up in order.
   */
  failNextItemRequests: (status: number, count?: number) => void;
  /**
   * Test hook called before every /api/items request is handled (after injected failures). The
   * request waits for a returned promise, so tests can count, hold or reorder requests.
   * `name` is the item name ('' for the root listing), `suffix` '/content', '/children' or ''.
   */
  onItemRequest: ((request: { method: string; name: string; suffix: string }) => void | Promise<void>) | null;
  /** Adds a delta feed entry, for items changed straight in `items` (1 created, 2 updated, 3 deleted) */
  recordChange: (name: string, type: number) => void;
  /** Makes every delta cursor handed out so far invalid, as when Joplin Server prunes old changes */
  expireCursors: () => void;
  /**
   * Test hook called before every POST /api/sessions request is handled.
   */
  onCreateSession: (() => void | Promise<void>) | null;
  /** Updates the password accepted by POST /api/sessions (to simulate a password change in tests). */
  setPassword: (password: string) => void;
  close: () => Promise<void>;
}

/**
 * Builds the sync target's `info.json` the way Joplin desktop (sync version 3) writes it.
 * Store it under the name "info.json" to simulate an account with or without E2EE.
 */
export function syncTargetInfoItem(e2ee: boolean, updatedTime = Date.now()): MockItem {
  const info = {
    version: 3,
    e2ee: { value: e2ee, updatedTime },
    activeMasterKeyId: { value: e2ee ? '0123456789abcdef0123456789abcdef' : '', updatedTime },
    masterKeys: [],
    ppk: { value: null, updatedTime: 0 },
    appMinVersion: '3.0.0',
  };
  return { content: Buffer.from(JSON.stringify(info)), contentType: 'application/json', updatedTime };
}

const ITEM_PATH = /^\/root:\/(.*?):(\/content|\/children)?$/;

function parseMultipartFile(body: Buffer, contentType: string): Buffer | null {
  const boundaryMatch = /boundary=(.+)$/i.exec(contentType);
  if (!boundaryMatch) return null;
  const boundary = Buffer.from(`--${boundaryMatch[1]}`);
  let start = body.indexOf(boundary);
  while (start >= 0) {
    const next = body.indexOf(boundary, start + boundary.length);
    if (next < 0) break;
    const part = body.subarray(start + boundary.length, next);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd >= 0) {
      const headers = part.subarray(0, headerEnd).toString('utf8');
      if (/name="file"/i.test(headers)) {
        // Part content ends with the CRLF that precedes the next boundary
        return part.subarray(headerEnd + 4, part.length - 2);
      }
    }
    start = next;
  }
  return null;
}

export async function startMockJoplinServer(
  options: MockJoplinServerOptions,
  port = 0
): Promise<MockJoplinServer> {
  const items = options.items ?? new Map<string, MockItem>();
  const pageSize = options.pageSize ?? 100;
  const sessions = new Set<string>();
  let currentPassword = options.password;
  let clock = Date.now();
  const tick = () => (clock = Math.max(clock + 1, Date.now()));
  const failures: number[] = [];
  const changes: MockChange[] = [];
  let cursorEpoch = 0;
  const recordChange = (name: string, type: number) => {
    if (options.delta) changes.push({ item_name: name, type, updated_time: items.get(name)?.updatedTime ?? tick() });
  };
  for (const name of items.keys()) recordChange(name, 1);
  let server: Server | undefined;
  const handle: MockJoplinServer = {
    url: '',
    items,
    sessions,
    failNextItemRequests: (status, count = 1) => {
      for (let i = 0; i < count; i++) failures.push(status);
    },
    onItemRequest: null,
    recordChange,
    expireCursors: () => void cursorEpoch++,
    onCreateSession: null,
    setPassword: (password: string) => {
      currentPassword = password;
    },
    close: () => new Promise((resolve) => (server ? server.close(() => resolve()) : resolve())),
  };

  const app = express();

  app.get('/api/ping', (_req, res) => {
    res.json({ status: 'ok', message: 'Joplin Server (mock) is running' });
  });

  app.post('/api/sessions', express.json(), async (req, res) => {
    if (handle.onCreateSession) await handle.onCreateSession();
    const { email, password } = req.body ?? {};
    if (email !== options.email || password !== currentPassword) {
      res.status(403).json({ error: 'Invalid username or password' });
      return;
    }
    const id = randomBytes(11).toString('base64url');
    sessions.add(id);
    res.json({ id, user_id: 'mockuser0000000000000000000000' });
  });

  // Joplin Server's web logout: ends the session from X-API-AUTH or the sessionId cookie
  app.post('/logout', (req, res) => {
    const header = req.headers['x-api-auth'];
    const cookie = /(?:^|;\s*)sessionId=([^;]*)/.exec(req.headers.cookie ?? '')?.[1];
    const id = typeof header === 'string' && header ? header : cookie ? decodeURIComponent(cookie) : '';
    sessions.delete(id);
    res.redirect(302, '/login');
  });

  app.use('/api/items', express.raw({ type: () => true, limit: '50mb' }), async (req: Request, res: Response) => {
    const failure = failures.shift();
    if (failure !== undefined) {
      res.status(failure).json({ error: `Injected failure (HTTP ${failure})` });
      return;
    }
    const session = req.headers['x-api-auth'];
    if (typeof session !== 'string' || !sessions.has(session)) {
      res.status(403).json({ error: 'Invalid session' });
      return;
    }

    if (options.delta && req.method === 'GET' && req.path === '/root/delta') {
      // Cursors are "<epoch>.<position>", so expireCursors() can invalidate all of them
      const cursor = String(req.query.cursor ?? '');
      const [epoch, position] = cursor ? cursor.split('.').map(Number) : [cursorEpoch, 0];
      if (epoch !== cursorEpoch || !Number.isInteger(position)) {
        res.status(400).json({ error: 'Delta cursor is invalid', code: 'resyncRequired' });
        return;
      }
      const end = Math.min(changes.length, position + (Number(req.query.limit) || 200));
      res.json({ items: changes.slice(position, end), cursor: `${cursorEpoch}.${end}`, has_more: end < changes.length });
      return;
    }

    const match = ITEM_PATH.exec(decodeURIComponent(req.path));
    if (!match) {
      res.status(404).json({ error: `Unknown item path ${req.path}` });
      return;
    }
    const [, name, suffix = ''] = match;
    if (handle.onItemRequest) await handle.onItemRequest({ method: req.method, name, suffix });

    if (req.method === 'GET' && suffix === '/children' && name === '') {
      // Resource binaries live in a sub-folder and are not listed at the root
      const all = [...items.entries()]
        .filter(([itemName]) => !itemName.startsWith('.resource/'))
        .map(([itemName, item]) => ({ id: itemName, name: itemName, updated_time: item.updatedTime }));
      const limit = Number(req.query.limit) || pageSize;
      const offset = Number(req.query.cursor) || 0;
      const page = all.slice(offset, offset + limit);
      const hasMore = offset + limit < all.length;
      res.json({ items: page, has_more: hasMore, cursor: hasMore ? String(offset + limit) : null });
      return;
    }

    if (req.method === 'GET' && suffix === '/content') {
      const item = items.get(name);
      if (!item) {
        res.status(404).json({ error: `Not found: ${name}` });
        return;
      }
      res.type(item.contentType).send(item.content);
      return;
    }

    if (req.method === 'PUT' && suffix === '/content') {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const file = parseMultipartFile(body, req.headers['content-type'] ?? '');
      if (!file) {
        res.status(400).json({ error: 'Expected multipart upload with a "file" field' });
        return;
      }
      const isResource = name.startsWith('.resource/');
      items.set(name, {
        content: Buffer.from(file),
        contentType: isResource ? 'application/octet-stream' : 'text/plain; charset=utf-8',
        updatedTime: tick(),
      });
      recordChange(name, 2);
      res.json({ name, updated_time: clock });
      return;
    }

    if (req.method === 'DELETE' && !suffix) {
      if (!items.delete(name)) {
        res.status(404).json({ error: `Not found: ${name}` });
        return;
      }
      recordChange(name, 3);
      res.status(200).end();
      return;
    }

    res.status(405).json({ error: `${req.method} not supported on ${req.path}` });
  });

  const listening: Server = await new Promise((resolve) => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
  });
  server = listening;
  const { port: boundPort } = listening.address() as AddressInfo;

  handle.url = `http://127.0.0.1:${boundPort}`;
  return handle;
}
