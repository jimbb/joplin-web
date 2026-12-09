import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { startMockJoplinServer, type MockJoplinServer } from '../demo/mock-joplin-server.js';
import { buildDemoItems, buildEncryptedDemoItems, DEMO_EMAIL, DEMO_PASSWORD, demoId } from '../demo/seed.js';
import type { AppConfig } from '../src/config.js';
import type {
  clipHtmlDocument as ClipHtmlDocumentFn,
  DnsLookupFn,
  fetchAndClipUrl as FetchAndClipUrlFn,
  FetchRemoteFn,
} from '../src/services/web-clipper.js';
import { JoplinItemType } from '../src/types/index.js';
import { mockItem, mockItemsOfType, putMockItem } from './helpers.js';

// Minimal valid 1x1 PNG binary
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);
// Minimal valid JPEG SOI + APP0 + EOI bytes
const TINY_JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
// Minimal PDF bytes
const TINY_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'utf8');

class CookieJar {
  private cookies = new Map<string, string>();
  ingest(headers: Headers): void {
    for (const raw of headers.getSetCookie()) {
      const semi = raw.indexOf(';');
      const nv = semi === -1 ? raw : raw.slice(0, semi);
      const eq = nv.indexOf('=');
      if (eq === -1) continue;
      const name = nv.slice(0, eq).trim();
      const val = nv.slice(eq + 1).trim();
      const attrs = semi === -1 ? '' : raw.slice(semi + 1);
      if (!val || /Max-Age=0\b/i.test(attrs) || /Expires=Thu, 01 Jan 1970/i.test(attrs)) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, val);
      }
    }
  }
  get(name: string): string | undefined {
    return this.cookies.get(name);
  }
  delete(name: string): void {
    this.cookies.delete(name);
  }
  header(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

/** Builds a raw RFC 7578 multipart/form-data body matching iOS Shortcuts' wire format. */
function buildRawMultipart(
  boundary: string,
  parts: Array<{
    name: string;
    filename?: string;
    filenameStar?: string;
    contentType?: string;
    body: string | Buffer;
  }>
): { contentType: string; body: Buffer } {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    let disposition = `form-data; name="${part.name}"`;
    if (part.filename !== undefined) disposition += `; filename="${part.filename}"`;
    if (part.filenameStar !== undefined) disposition += `; filename*=${part.filenameStar}`;
    let headers = `--${boundary}\r\nContent-Disposition: ${disposition}\r\n`;
    if (part.contentType) {
      headers += `Content-Type: ${part.contentType}\r\n`;
    }
    headers += '\r\n';
    chunks.push(Buffer.from(headers, 'utf8'));
    chunks.push(Buffer.isBuffer(part.body) ? part.body : Buffer.from(part.body, 'utf8'));
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(chunks),
  };
}

let mock: MockJoplinServer;
let createApp: typeof import('../src/app.js').createApp;
let loadConfig: typeof import('../src/config.js').loadConfig;
let fetchAndClipUrl: typeof FetchAndClipUrlFn;
let clipHtmlDocument: typeof ClipHtmlDocumentFn;
let computeTotp: typeof import('../src/services/totp.js').computeTotp;

const servers: Server[] = [];
const tempDirs: string[] = [];

before(async () => {
  mock = await startMockJoplinServer({ email: DEMO_EMAIL, password: DEMO_PASSWORD, items: buildDemoItems() });
  process.env.JOPLIN_SERVER_URL = mock.url;
  process.env.CACHE_TTL_MS = '0';
  ({ loadConfig } = await import('../src/config.js'));
  ({ createApp } = await import('../src/app.js'));
  ({ fetchAndClipUrl, clipHtmlDocument } = await import('../src/services/web-clipper.js'));
  ({ computeTotp } = await import('../src/services/totp.js'));
});

after(async () => {
  mock.onCreateSession = null;
  mock.onItemRequest = null;
  mock.setPassword(DEMO_PASSWORD);
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
  await mock.close();
});

async function startInboxApp(
  overrides: Partial<AppConfig> = {},
  deps: {
    fetchClip?: typeof fetchAndClipUrl;
    clipHtml?: typeof clipHtmlDocument;
    inboxSessionTtlMs?: number;
    inboxNow?: () => number;
  } = {}
): Promise<{ baseUrl: string; cacheDir: string | null }> {
  const cacheDir =
    overrides.cacheDir === undefined
      ? await mkdtemp(path.join(os.tmpdir(), 'joplin-share-tokens-'))
      : overrides.cacheDir;
  if (cacheDir) tempDirs.push(cacheDir);
  const app = createApp(
    {
      ...loadConfig(),
      clientDistPath: '/nonexistent',
      corsOrigin: 'http://localhost:5173',
      ...overrides,
      cacheDir,
    },
    deps
  );
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  servers.push(server);
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    cacheDir,
  };
}

async function req(
  baseUrl: string,
  reqPath: string,
  init: RequestInit & { json?: unknown; jar?: CookieJar; bearer?: string } = {}
) {
  const headers = new Headers(init.headers);
  if (init.jar && !headers.has('Cookie')) {
    const c = init.jar.header();
    if (c) headers.set('Cookie', c);
  }
  if (init.bearer) {
    headers.set('Authorization', `Bearer ${init.bearer}`);
  }
  let body = init.body;
  if (init.json !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(init.json);
  }
  const res = await fetch(`${baseUrl}${reqPath}`, { ...init, headers, body, redirect: 'manual' });
  if (init.jar) init.jar.ingest(res.headers);
  const text = await res.text();
  let data: any = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // non-JSON
  }
  return { status: res.status, data, headers: res.headers };
}

async function loginBrowser(baseUrl: string, rememberMe = false): Promise<CookieJar> {
  const jar = new CookieJar();
  const res = await req(baseUrl, '/api/auth/login', {
    method: 'POST',
    headers: { Origin: baseUrl },
    jar,
    json: { email: DEMO_EMAIL, password: DEMO_PASSWORD, ...(rememberMe ? { rememberMe: true } : {}) },
  });
  assert.equal(res.status, 200);
  return jar;
}

async function createTokenViaApi(baseUrl: string, jar: CookieJar, name = 'iPhone'): Promise<{ token: string; id: string }> {
  const res = await req(baseUrl, '/api/auth/share-tokens', {
    method: 'POST',
    headers: { Origin: baseUrl },
    jar,
    json: { name, password: DEMO_PASSWORD },
  });
  assert.equal(res.status, 201, `expected 201 creating token, got ${res.status}: ${JSON.stringify(res.data)}`);
  return { token: res.data.token as string, id: res.data.entry.id as string };
}

describe('personal share tokens management', () => {
  test('requires CACHE_DIR; creates encrypted 0600 store with no plaintext password or raw token, lists, caps at 10, and revokes', async () => {
    // Without CACHE_DIR -> 503
    const noCache = await startInboxApp({ cacheDir: null });
    const noCacheJar = await loginBrowser(noCache.baseUrl);
    assert.equal((await req(noCache.baseUrl, '/api/auth/share-tokens', { jar: noCacheJar })).status, 503);
    assert.equal(
      (
        await req(noCache.baseUrl, '/api/auth/share-tokens', {
          method: 'POST',
          headers: { Origin: noCache.baseUrl },
          jar: noCacheJar,
          json: { name: 'iPhone', password: DEMO_PASSWORD },
        })
      ).status,
      503
    );

    // With CACHE_DIR
    const { baseUrl, cacheDir } = await startInboxApp();
    const jar = await loginBrowser(baseUrl);
    const sessionsBefore = mock.sessions.size;

    // Wrong Joplin password -> 400 (does not log out the browser session)
    const badPw = await req(baseUrl, '/api/auth/share-tokens', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar,
      json: { name: 'iPhone', password: 'wrong-password' },
    });
    assert.equal(badPw.status, 400);
    assert.match(badPw.data.error, /password/i);
    assert.equal((await req(baseUrl, '/api/auth/check', { jar })).status, 200);

    // Create first token
    const created = await req(baseUrl, '/api/auth/share-tokens', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar,
      json: { name: 'iPhone 16', password: DEMO_PASSWORD },
    });
    assert.equal(created.status, 201);
    const rawToken = created.data.token as string;
    assert.match(rawToken, /^jw_[A-Za-z0-9_-]{43}$/);
    assert.equal(created.data.entry.name, 'iPhone 16');
    assert.equal(created.data.entry.lastUsedAt, null);
    assert.equal(mock.sessions.size, sessionsBefore, 'temporary verification session was closed upstream');

    // Verify disk file permissions and zero plaintext secrets
    const storeFile = path.join(cacheDir!, 'auth', 'share-tokens.json');
    const st = await stat(storeFile);
    assert.equal(st.mode & 0o777, 0o600);
    const rawDisk = await readFile(storeFile, 'utf8');
    assert.equal(rawDisk.includes(rawToken), false, 'raw token must never be stored on disk');
    assert.equal(rawDisk.includes(rawToken.slice(3)), false, 'token body must never be stored on disk');
    assert.equal(rawDisk.includes(`"${DEMO_PASSWORD}"`), false, 'plaintext password must never be stored on disk');

    // List exposes only safe metadata
    const listed = await req(baseUrl, '/api/auth/share-tokens', { jar });
    assert.equal(listed.status, 200);
    assert.equal(listed.data.tokens.length, 1);
    assert.deepEqual(Object.keys(listed.data.tokens[0]).sort(), ['createdAt', 'id', 'lastUsedAt', 'name']);

    // Enforce max 10 tokens per user
    for (let i = 2; i <= 10; i++) {
      await createTokenViaApi(baseUrl, jar, `Device ${i}`);
    }
    const eleventh = await req(baseUrl, '/api/auth/share-tokens', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar,
      json: { name: 'Device 11', password: DEMO_PASSWORD },
    });
    assert.equal(eleventh.status, 400);
    assert.match(eleventh.data.error, /10/);

    // Revoke one token -> 200, second revoke -> 404
    const del1 = await req(baseUrl, `/api/auth/share-tokens/${created.data.entry.id}`, {
      method: 'DELETE',
      headers: { Origin: baseUrl },
      jar,
    });
    assert.equal(del1.status, 200);
    const delAgain = await req(baseUrl, `/api/auth/share-tokens/${created.data.entry.id}`, {
      method: 'DELETE',
      headers: { Origin: baseUrl },
      jar,
    });
    assert.equal(delAgain.status, 404);
  });

  test('enforces step-up (including restored remember-me sessions), cascade-revokes on 2FA/trusted-device resets, and survives plain browser logout', async () => {
    const { baseUrl } = await startInboxApp();
    const setupJar = await loginBrowser(baseUrl, true);
    const pre2fa = await createTokenViaApi(baseUrl, setupJar, 'Pre-2FA Phone');

    // Plain browser logout must NOT revoke share tokens
    const tempJar = await loginBrowser(baseUrl);
    assert.equal(
      (await req(baseUrl, '/api/auth/logout', { method: 'POST', headers: { Origin: baseUrl }, jar: tempJar })).status,
      200
    );
    const afterLogout = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: pre2fa.token,
      json: { text: 'Still works after one browser logs out' },
    });
    assert.equal(afterLogout.status, 201);

    // Enrolling first 2FA factor revokes existing share tokens
    const totpSetup = await req(baseUrl, '/api/auth/2fa/totp/setup', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar: setupJar,
      json: {},
    });
    const secret = totpSetup.data.secret as string;
    const baseTime = Date.now();
    const confirm = await req(baseUrl, '/api/auth/2fa/totp/confirm', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar: setupJar,
      json: { code: computeTotp(secret, baseTime - 30_000) },
    });
    assert.equal(confirm.status, 200);
    const recoveryCodes = confirm.data.recoveryCodes as string[];

    const afterEnroll = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: pre2fa.token,
      json: { text: 'Should be revoked after first factor enroll' },
    });
    assert.equal(afterEnroll.status, 401);
    assert.match(afterEnroll.data.message, /^Not saved:/);

    // Sign in with TOTP + rememberMe, then restore via remember-me -> lastSecondFactorAt is null
    const jar = new CookieJar();
    await req(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar,
      json: { email: DEMO_EMAIL, password: DEMO_PASSWORD, rememberMe: true },
    });
    const verified = await req(baseUrl, '/api/auth/2fa/totp/verify', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar,
      json: { code: computeTotp(secret, baseTime) },
    });
    assert.equal(verified.status, 200);

    // Create a token while step-up is fresh, then expire the session so remember-me restores it
    const tok1 = await createTokenViaApi(baseUrl, jar, 'Phone 1');
    mock.sessions.delete(jar.get('joplin_web_session')!);
    jar.delete('joplin_web_session');

    // Listing works on restored remember-me session, but creating/revoking requires step-up
    const listRestored = await req(baseUrl, '/api/auth/share-tokens', { jar });
    assert.equal(listRestored.status, 200);
    assert.equal(listRestored.data.tokens.length, 1);

    const createNoStepUp = await req(baseUrl, '/api/auth/share-tokens', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar,
      json: { name: 'Phone 2', password: DEMO_PASSWORD },
    });
    assert.equal(createNoStepUp.status, 403);
    assert.equal(createNoStepUp.data.stepUpRequired, true);

    const revokeNoStepUp = await req(baseUrl, `/api/auth/share-tokens/${tok1.id}`, {
      method: 'DELETE',
      headers: { Origin: baseUrl },
      jar,
    });
    assert.equal(revokeNoStepUp.status, 403);
    assert.equal(revokeNoStepUp.data.stepUpRequired, true);

    // Complete step-up -> create succeeds
    const stepUp = await req(baseUrl, '/api/auth/2fa/step-up/recovery', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar,
      json: { code: recoveryCodes[0] },
    });
    assert.equal(stepUp.status, 200);
    const tok2 = await createTokenViaApi(baseUrl, jar, 'Phone 2');

    // Revoke-all trusted devices revokes all share tokens
    const revokeTrusted = await req(baseUrl, '/api/auth/2fa/trusted-devices', {
      method: 'DELETE',
      headers: { Origin: baseUrl },
      jar,
    });
    assert.equal(revokeTrusted.status, 200);
    assert.equal(
      (await req(baseUrl, '/api/inbox', { method: 'POST', bearer: tok2.token, json: { text: 'Nope' } })).status,
      401
    );

    // Recreate a token, then remove TOTP -> revokes all share tokens
    const tok3 = await createTokenViaApi(baseUrl, jar, 'Phone 3');
    const rmTotp = await req(baseUrl, '/api/auth/2fa/totp', {
      method: 'DELETE',
      headers: { Origin: baseUrl },
      jar,
    });
    assert.equal(rmTotp.status, 200);
    assert.equal(
      (await req(baseUrl, '/api/inbox', { method: 'POST', bearer: tok3.token, json: { text: 'Nope' } })).status,
      401
    );
  });
});

describe('POST /api/inbox auth scoping, rate limiting, and session resilience', () => {
  test('share token works ONLY on /api/inbox (401 on /api/notes without contacting Joplin) and cookies are ignored on /api/inbox', async () => {
    const { baseUrl } = await startInboxApp();
    const jar = await loginBrowser(baseUrl);
    const { token } = await createTokenViaApi(baseUrl, jar, 'Scoped Token');

    // Sending share token to /api/notes or /api/auth/check -> 401 without calling Joplin Server
    let itemReqs = 0;
    mock.onItemRequest = () => {
      itemReqs += 1;
    };
    try {
      const notesRes = await req(baseUrl, '/api/notes', { bearer: token });
      assert.equal(notesRes.status, 401);
      const checkRes = await req(baseUrl, '/api/auth/check', { bearer: token });
      assert.equal(checkRes.status, 401);
      const postNoteRes = await req(baseUrl, '/api/notes', {
        method: 'POST',
        bearer: token,
        json: { parentId: demoId('nb-work'), title: 'Blocked', body: 'Should fail' },
      });
      assert.equal(postNoteRes.status, 401);
      assert.equal(itemReqs, 0, 'share token must never be forwarded to Joplin Server');
    } finally {
      mock.onItemRequest = null;
    }

    // Cookies on /api/inbox must be completely ignored (both with and without Origin) -> 401, not 403 or 201
    const cookieOnlyNoOrigin = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      jar,
      json: { text: 'Cookie attempt without origin' },
    });
    assert.equal(cookieOnlyNoOrigin.status, 401);
    assert.match(cookieOnlyNoOrigin.data.message, /^Not saved:/);
    assert.ok(cookieOnlyNoOrigin.data.error);

    const cookieOnlyWithOrigin = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar,
      json: { text: 'Cookie attempt with origin' },
    });
    assert.equal(cookieOnlyWithOrigin.status, 403);
    assert.match(cookieOnlyWithOrigin.data.message, /^Not saved:/);
    assert.ok(cookieOnlyWithOrigin.data.error);

    // X-API-AUTH is not accepted on /api/inbox; real Joplin session in Bearer is also rejected
    const xApiAuth = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      headers: { 'X-API-AUTH': token },
      json: { text: 'Wrong header' },
    });
    assert.equal(xApiAuth.status, 401);

    const rawSessionInBearer = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: jar.get('joplin_web_session')!,
      json: { text: 'Raw Joplin session' },
    });
    assert.equal(rawSessionInBearer.status, 401);
    assert.match(rawSessionInBearer.data.message, /^Not saved:/);
  });

  test('reuses cached live Joplin session (single-flight), transparently re-logs in when expired, reports password change, and updates lastUsedAt', async () => {
    const { baseUrl } = await startInboxApp();
    const jar = await loginBrowser(baseUrl);
    const { token, id } = await createTokenViaApi(baseUrl, jar, 'Resilient iPhone');

    let createCalls = 0;
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let firstEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });

    mock.onCreateSession = async () => {
      createCalls += 1;
      if (createCalls === 1) {
        firstEntered();
        await gate;
      }
    };

    try {
      // Two concurrent initial shares share one single-flight upstream login
      const p1 = req(baseUrl, '/api/inbox', { method: 'POST', bearer: token, json: { text: 'Parallel 1' } });
      await entered;
      const p2 = req(baseUrl, '/api/inbox', { method: 'POST', bearer: token, json: { text: 'Parallel 2' } });
      await new Promise((resolve) => setTimeout(resolve, 30));
      releaseGate();
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.status, 201);
      assert.equal(r2.status, 201);
      assert.equal(createCalls, 1, 'concurrent initial shares share one upstream login');

      // Third share reuses cached live session (no extra login)
      const r3 = await req(baseUrl, '/api/inbox', { method: 'POST', bearer: token, json: { text: 'Cached session' } });
      assert.equal(r3.status, 201);
      assert.equal(createCalls, 1);

      // lastUsedAt updated from null
      const list = await req(baseUrl, '/api/auth/share-tokens', { jar });
      const listedToken = list.data.tokens.find((t: any) => t.id === id);
      assert.ok(typeof listedToken?.lastUsedAt === 'number' && listedToken.lastUsedAt > 0);

      // Simulate Joplin Server expiring all token sessions -> transparent re-login!
      const browserSession = jar.get('joplin_web_session')!;
      for (const sess of [...mock.sessions]) {
        if (sess !== browserSession) mock.sessions.delete(sess);
      }

      const r4 = await req(baseUrl, '/api/inbox', {
        method: 'POST',
        bearer: token,
        json: { text: 'After upstream session expired' },
      });
      assert.equal(r4.status, 201);
      assert.equal(createCalls, 2, 'transparently opened a fresh Joplin session after expiry');

      // Password changed in Joplin + expired session -> clear 401 message saying token needs to be recreated,
      // and token is NOT deleted (a transient 401 must not destroy the user's token)
      for (const sess of [...mock.sessions]) {
        if (sess !== browserSession) mock.sessions.delete(sess);
      }
      mock.setPassword('new-joplin-password');
      const r5 = await req(baseUrl, '/api/inbox', {
        method: 'POST',
        bearer: token,
        json: { text: 'After password changed' },
      });
      assert.equal(r5.status, 401);
      assert.match(r5.data.error, /recreated/i);
      assert.match(r5.data.message, /^Not saved:.*recreated/i);

      // Token still exists and works again if the upstream 401 was transient
      const listAfterTransient = await req(baseUrl, '/api/auth/share-tokens', { jar });
      assert.equal(listAfterTransient.data.tokens.some((t: any) => t.id === id), true);
      mock.setPassword(DEMO_PASSWORD);
      const r6 = await req(baseUrl, '/api/inbox', {
        method: 'POST',
        bearer: token,
        json: { text: 'Recovers after transient 401' },
      });
      assert.equal(r6.status, 201);
    } finally {
      mock.onCreateSession = null;
      mock.setPassword(DEMO_PASSWORD);
    }
  });

  test('rotates cached upstream token session after 1-hour TTL', async () => {
    let fakeNow = 1_700_000_000_000;
    const { baseUrl } = await startInboxApp({}, { inboxNow: () => fakeNow });
    const jar = await loginBrowser(baseUrl);
    const { token } = await createTokenViaApi(baseUrl, jar, 'TTL iPhone');

    let createCalls = 0;
    mock.onCreateSession = () => {
      createCalls += 1;
    };
    try {
      const r1 = await req(baseUrl, '/api/inbox', { method: 'POST', bearer: token, json: { text: 'At t=0' } });
      assert.equal(r1.status, 201);
      assert.equal(createCalls, 1);

      // 59 minutes later -> still reuses cached upstream session
      fakeNow += 59 * 60 * 1000;
      const r2 = await req(baseUrl, '/api/inbox', { method: 'POST', bearer: token, json: { text: 'At t=59m' } });
      assert.equal(r2.status, 201);
      assert.equal(createCalls, 1);

      // Past 1 hour -> forces a fresh upstream login with stored credentials
      fakeNow += 2 * 60 * 1000;
      const r3 = await req(baseUrl, '/api/inbox', { method: 'POST', bearer: token, json: { text: 'At t=61m' } });
      assert.equal(r3.status, 201);
      assert.equal(createCalls, 2);
    } finally {
      mock.onCreateSession = null;
    }
  });

  test('rejects browser Origin and non-none Sec-Fetch-Site up front (403) and only counts well-formed failed jw_ tokens toward rate limit', async () => {
    const { baseUrl } = await startInboxApp({ authRateLimitMax: 3 });
    const jar = await loginBrowser(baseUrl);
    const { token } = await createTokenViaApi(baseUrl, jar, 'Rate Test');

    // Browser-initiated requests (Origin or Sec-Fetch-Site != none) are rejected 403 BEFORE rate limiter
    for (let i = 0; i < 5; i++) {
      const withOrigin = await req(baseUrl, '/api/inbox', {
        method: 'POST',
        headers: { Origin: 'https://evil.example' },
        bearer: token,
        json: { text: 'Evil page' },
      });
      assert.equal(withOrigin.status, 403);
      assert.ok(withOrigin.data.error);
      assert.match(withOrigin.data.message, /^Not saved:/);

      const withCrossSite = await req(baseUrl, '/api/inbox', {
        method: 'POST',
        headers: { 'Sec-Fetch-Site': 'cross-site' },
        bearer: token,
        json: { text: 'Cross-site' },
      });
      assert.equal(withCrossSite.status, 403);
      assert.match(withCrossSite.data.message, /^Not saved:/);
    }

    const withSameOrigin = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      headers: { 'Sec-Fetch-Site': 'same-origin' },
      bearer: token,
      json: { text: 'Same-origin' },
    });
    assert.equal(withSameOrigin.status, 403);
    assert.match(withSameOrigin.data.message, /^Not saved:/);

    // Sec-Fetch-Site: none (without Origin) is allowed
    const withNone = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      headers: { 'Sec-Fetch-Site': 'none' },
      bearer: token,
      json: { text: 'Allowed with Sec-Fetch-Site: none' },
    });
    assert.equal(withNone.status, 201);

    // Missing or malformed tokens must NOT consume the failed-attempt quota
    for (let i = 0; i < 5; i++) {
      const missing = await req(baseUrl, '/api/inbox', { method: 'POST', json: { text: 'Missing' } });
      assert.equal(missing.status, 401);
      const malformed = await req(baseUrl, '/api/inbox', {
        method: 'POST',
        bearer: 'not-a-valid-jw-token',
        json: { text: 'Malformed' },
      });
      assert.equal(malformed.status, 401);
    }

    // Valid requests still work and do not count toward the failed-token limit
    for (let i = 0; i < 4; i++) {
      const ok = await req(baseUrl, '/api/inbox', { method: 'POST', bearer: token, json: { text: `Valid ${i}` } });
      assert.equal(ok.status, 201);
    }

    // 3 well-formed unknown jw_ tokens -> 401 each; 4th -> 429 with error + message
    const badToken = `jw_${randomBytes(32).toString('base64url')}`;
    for (let i = 0; i < 3; i++) {
      const bad = await req(baseUrl, '/api/inbox', { method: 'POST', bearer: badToken, json: { text: 'Nope' } });
      assert.equal(bad.status, 401);
      assert.match(bad.data.message, /^Not saved:/);
    }
    const limited = await req(baseUrl, '/api/inbox', { method: 'POST', bearer: badToken, json: { text: 'Blocked' } });
    assert.equal(limited.status, 429);
    assert.ok(limited.data.error);
    assert.match(limited.data.message, /^Not saved:/);
  });

  test('prevents create-after-revoke race when revoke-all or logout runs during password verification', async () => {
    const { baseUrl } = await startInboxApp();
    const jar1 = await loginBrowser(baseUrl);
    const jar2 = await loginBrowser(baseUrl);

    // Sub-case A: revoke-all trusted devices runs while POST /api/auth/share-tokens awaits createSession
    let releaseGate!: () => void;
    let gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let enteredResolve!: () => void;
    let entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    mock.onCreateSession = async () => {
      enteredResolve();
      await gate;
    };

    try {
      const createPromise = req(baseUrl, '/api/auth/share-tokens', {
        method: 'POST',
        headers: { Origin: baseUrl },
        jar: jar1,
        json: { name: 'Raced Token A', password: DEMO_PASSWORD },
      });
      await entered;

      const revokeAllRes = await req(baseUrl, '/api/auth/2fa/trusted-devices', {
        method: 'DELETE',
        headers: { Origin: baseUrl },
        jar: jar2,
      });
      assert.equal(revokeAllRes.status, 200);
      releaseGate();

      const createRes = await createPromise;
      assert.equal(createRes.status, 409);
      const listAfterRevoke = await req(baseUrl, '/api/auth/share-tokens', { jar: jar1 });
      assert.equal(listAfterRevoke.data.tokens.length, 0, 'raced token must not survive revoke-all');

      // Sub-case B: creating session logs out while POST /api/auth/share-tokens awaits createSession
      gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      entered = new Promise<void>((resolve) => {
        enteredResolve = resolve;
      });
      const createPromise2 = req(baseUrl, '/api/auth/share-tokens', {
        method: 'POST',
        headers: { Origin: baseUrl },
        jar: jar1,
        json: { name: 'Raced Token B', password: DEMO_PASSWORD },
      });
      await entered;

      const logoutRes = await req(baseUrl, '/api/auth/logout', {
        method: 'POST',
        headers: { Origin: baseUrl },
        jar: jar1,
      });
      assert.equal(logoutRes.status, 200);
      releaseGate();

      const createRes2 = await createPromise2;
      assert.equal(createRes2.status, 401);
      const listAfterLogout = await req(baseUrl, '/api/auth/share-tokens', { jar: jar2 });
      assert.equal(listAfterLogout.data.tokens.length, 0, 'logged-out session must not persist a token');
    } finally {
      mock.onCreateSession = null;
    }
  });
});

describe('POST /api/inbox content pipelines, iOS multipart shapes, notebook resolution, and error contract', () => {
  test('handles Safari url+html, url-only, single-URL text, bookmark fallbacks, plain text, and iOS multipart files', async () => {
    const publicDns: DnsLookupFn = async (hostname) => {
      if (hostname === 'lan.example.com') return [{ address: '192.168.1.10', family: 4 }];
      return [{ address: '93.184.216.34', family: 4 }];
    };
    const fetchedUrls: string[] = [];
    const stubFetch: FetchRemoteFn = async (url) => {
      fetchedUrls.push(url);
      if (url === 'https://articles.example.com/guide') {
        return new Response(
          `<!doctype html><html><head><title>Server Fetched Guide</title></head><body><article>` +
            `<h1>Server Fetched Guide</h1>` +
            `<p>This article has plenty of readable paragraph content so Readability extracts it cleanly as an article note.</p>` +
            `<p><img src="/img/hero.png" alt="Hero"></p>` +
            `</article></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }
        );
      }
      if (url === 'https://articles.example.com/img/hero.png' || url === 'https://safari.example.com/photo.png') {
        return new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (url === 'https://paywall.example.com/members/story') {
        return new Response('Forbidden', { status: 403, headers: { 'content-type': 'text/html' } });
      }
      if (url === 'https://files.example.com/report.pdf') {
        return new Response(TINY_PDF, { status: 200, headers: { 'content-type': 'application/pdf' } });
      }
      if (url === 'https://slow.example.com/timeout') {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      }
      throw new Error(`Unexpected fetch to ${url}`);
    };

    // Add a "Pending to sort" notebook to the mock to verify INBOX_NOTEBOOK resolution
    const pendingNbId = demoId('nb-pending-to-sort');
    putMockItem(mock, {
      id: pendingNbId,
      type_: JoplinItemType.Folder,
      title: 'Pending to sort',
      body: '',
      properties: {
        id: pendingNbId,
        parent_id: '',
        created_time: '2026-10-01T00:00:00.000Z',
        updated_time: '2026-10-01T00:00:00.000Z',
        user_created_time: '2026-10-01T00:00:00.000Z',
        user_updated_time: '2026-10-01T00:00:00.000Z',
        type_: String(JoplinItemType.Folder),
      },
    });

    const { baseUrl } = await startInboxApp(
      { inboxNotebook: 'Pending to sort' },
      {
        fetchClip: (url, deps) => fetchAndClipUrl(url, { ...deps, dnsLookup: publicDns, fetchFn: stubFetch }),
        clipHtml: (html, pageUrl, deps) =>
          clipHtmlDocument(html, pageUrl, { ...deps, dnsLookup: publicDns, fetchFn: stubFetch }),
      }
    );
    const jar = await loginBrowser(baseUrl);
    const { token } = await createTokenViaApi(baseUrl, jar, 'My iPhone');

    // 1. Safari url + html (JSON) -> Readability + image attachment
    const htmlShare = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      json: {
        url: 'https://safari.example.com/post',
        title: 'Safari Captured Post',
        html:
          '<!doctype html><html><body><article><h1>Ignored H1</h1>' +
          '<p>Long readable body captured directly from Safari JavaScript so paywalled pages clip cleanly with images.</p>' +
          '<p><img src="/photo.png" alt="Captured"><img src="http://127.0.0.1/private.png" alt="Blocked"></p>' +
          '</article></body></html>',
        tags: 'safari, reading',
      },
    });
    assert.equal(htmlShare.status, 201);
    assert.equal(htmlShare.data.kind, 'article');
    assert.equal(htmlShare.data.title, 'Safari Captured Post');
    assert.equal(htmlShare.data.notebook, 'Pending to sort');
    assert.equal(htmlShare.data.message, 'Saved "Safari Captured Post" to Pending to sort');
    const htmlNote = mockItem(mock, htmlShare.data.id)!;
    assert.equal(htmlNote.parentId, pendingNbId);
    assert.equal(htmlNote.properties.source_url, 'https://safari.example.com/post');
    assert.match(htmlNote.body, /!\[Captured\]\(:\/[0-9a-f]{32}\)/);
    assert.equal(fetchedUrls.some((u) => u.includes('127.0.0.1')), false);

    // 2. Real Shortcut shape #1: Safari page sent as multipart field `url` only (no html)
    const urlOnlyMp = buildRawMultipart('Boundary-URL-1', [
      { name: 'url', body: 'https://articles.example.com/guide' },
    ]);
    const urlOnlyRes = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      headers: { 'Content-Type': urlOnlyMp.contentType },
      body: urlOnlyMp.body,
    });
    assert.equal(urlOnlyRes.status, 201);
    assert.equal(urlOnlyRes.data.kind, 'article');
    assert.equal(urlOnlyRes.data.title, 'Server Fetched Guide');
    assert.equal(urlOnlyRes.data.notebook, 'Pending to sort');
    assert.match(mockItem(mock, urlOnlyRes.data.id)!.body, /!\[Hero\]\(:\/[0-9a-f]{32}\)/);

    // 3. Real Shortcut shape #2a: URL sent in multipart field `text` (single URL)
    const singleUrlTextMp = buildRawMultipart('Boundary-TEXTURL-1', [
      { name: 'text', body: '  https://articles.example.com/guide  ' },
    ]);
    const singleUrlTextRes = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      headers: { 'Content-Type': singleUrlTextMp.contentType },
      body: singleUrlTextMp.body,
    });
    assert.equal(singleUrlTextRes.status, 201);
    assert.equal(singleUrlTextRes.data.kind, 'article');

    // 4. Bookmark fallbacks: 403 paywall, 415 PDF link, timeout, and private-IP URL never fail the share
    const paywallRes = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      json: { url: 'https://paywall.example.com/members/story/' },
    });
    assert.equal(paywallRes.status, 201);
    assert.equal(paywallRes.data.kind, 'bookmark');
    assert.equal(paywallRes.data.title, 'paywall.example.com/members/story');
    const paywallNote = mockItem(mock, paywallRes.data.id)!;
    assert.equal(paywallNote.properties.source_url, 'https://paywall.example.com/members/story/');
    assert.ok(paywallNote.body.includes('https://paywall.example.com/members/story/'));

    const pdfLinkRes = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      json: { text: 'https://files.example.com/report.pdf', title: 'Annual Report PDF' },
    });
    assert.equal(pdfLinkRes.status, 201);
    assert.equal(pdfLinkRes.data.kind, 'bookmark');
    assert.equal(pdfLinkRes.data.title, 'Annual Report PDF');

    const timeoutRes = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      json: { url: 'https://slow.example.com/timeout' },
    });
    assert.equal(timeoutRes.status, 201);
    assert.equal(timeoutRes.data.kind, 'bookmark');

    const privateRes = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      json: { url: 'https://lan.example.com/admin' },
    });
    assert.equal(privateRes.status, 201);
    assert.equal(privateRes.data.kind, 'bookmark');
    assert.equal(fetchedUrls.some((u) => u.includes('lan.example.com')), false);

    // 5. Real Shortcut shape #2b: plain text in multipart field `text`
    const longFirstLine = 'A'.repeat(95);
    const plainTextMp = buildRawMultipart('Boundary-TEXT-1', [
      { name: 'text', body: `${longFirstLine}\n\nSecond line with https://example.com link.` },
    ]);
    const textRes = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      headers: { 'Content-Type': plainTextMp.contentType },
      body: plainTextMp.body,
    });
    assert.equal(textRes.status, 201);
    assert.equal(textRes.data.kind, 'text');
    assert.equal(textRes.data.title.length, 80);
    assert.ok(mockItem(mock, textRes.data.id)!.body.includes('Second line with https://example.com link.'));

    // 6. Real Shortcut shape #3: multipart files exactly as iOS sends them (repeated `file` + another part name + text)
    const beforeResources = mockItemsOfType(mock, JoplinItemType.Resource).length;
    const filesMp = buildRawMultipart('Boundary-IOS-FILES', [
      { name: 'file', filename: 'IMG_0001.jpeg', contentType: 'image/jpeg', body: TINY_JPEG },
      { name: 'file', filename: 'invoice.pdf', contentType: 'application/pdf', body: TINY_PDF },
      { name: 'photo', filename: 'screenshot.png', contentType: 'image/png', body: TINY_PNG },
      { name: 'text', body: 'Receipt and photos from phone' },
      { name: 'tags', body: 'receipts, ios' },
    ]);
    const filesRes = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      headers: { 'Content-Type': filesMp.contentType },
      body: filesMp.body,
    });
    assert.equal(filesRes.status, 201);
    assert.equal(filesRes.data.kind, 'files');
    assert.equal(filesRes.data.title, 'IMG_0001.jpeg');
    assert.equal(filesRes.data.notebook, 'Pending to sort');
    assert.equal(filesRes.data.message, 'Saved "IMG_0001.jpeg" to Pending to sort');

    const filesNote = mockItem(mock, filesRes.data.id)!;
    assert.ok(filesNote.body.includes('Receipt and photos from phone'));
    const jpegMatch = /!\[IMG_0001\.jpeg\]\(:\/([0-9a-f]{32})\)/.exec(filesNote.body);
    const pdfMatch = /(?<!!)\[invoice\.pdf\]\(:\/([0-9a-f]{32})\)/.exec(filesNote.body);
    const pngMatch = /!\[screenshot\.png\]\(:\/([0-9a-f]{32})\)/.exec(filesNote.body);
    assert.ok(jpegMatch, `expected inline JPEG link in:\n${filesNote.body}`);
    assert.ok(pdfMatch, `expected file PDF link in:\n${filesNote.body}`);
    assert.ok(pngMatch, `expected inline PNG link in:\n${filesNote.body}`);
    assert.deepEqual(mock.items.get(`.resource/${jpegMatch[1]}`)?.content, TINY_JPEG);
    assert.deepEqual(mock.items.get(`.resource/${pdfMatch[1]}`)?.content, TINY_PDF);
    assert.deepEqual(mock.items.get(`.resource/${pngMatch[1]}`)?.content, TINY_PNG);
    assert.equal(mockItemsOfType(mock, JoplinItemType.Resource).length, beforeResources + 3);

    // 7. Unnamed binary file -> title falls back to `Shared <kind> YYYY-MM-DD HH:mm`
    const unnamedMp = buildRawMultipart('Boundary-UNNAMED', [
      { name: 'file', contentType: 'image/jpeg', body: TINY_JPEG },
    ]);
    const unnamedRes = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      headers: { 'Content-Type': unnamedMp.contentType },
      body: unnamedMp.body,
    });
    assert.equal(unnamedRes.status, 201);
    assert.equal(unnamedRes.data.kind, 'files');
    assert.match(unnamedRes.data.title, /^Shared image \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

    // 8. Notebook overrides: by exact title and by 32-hex id, plus 404 on unknown notebook
    const byTitle = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      json: { text: 'Work note', notebook: 'Work', title: 'Work Override' },
    });
    assert.equal(byTitle.status, 201);
    assert.equal(byTitle.data.notebook, 'Work');
    assert.equal(mockItem(mock, byTitle.data.id)!.parentId, demoId('nb-work'));

    const byId = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      json: { text: 'Personal note', notebook: demoId('nb-personal') },
    });
    assert.equal(byId.status, 201);
    assert.equal(byId.data.notebook, 'Personal');
    assert.equal(mockItem(mock, byId.data.id)!.parentId, demoId('nb-personal'));

    const badNb = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      json: { text: 'Missing nb', notebook: 'Does Not Exist' },
    });
    assert.equal(badNb.status, 404);
    assert.ok(badNb.data.error);
    assert.match(badNb.data.message, /^Not saved:/);

    // 9. Error responses (400 empty, 400 malformed JSON, 400 invalid URL, 413 oversized) all include `message` + `error`
    const emptyBody = await req(baseUrl, '/api/inbox', { method: 'POST', bearer: token, json: {} });
    assert.equal(emptyBody.status, 400);
    assert.ok(emptyBody.data.error);
    assert.match(emptyBody.data.message, /^Not saved:/);

    const malformedJson = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      headers: { 'Content-Type': 'application/json' },
      body: '{not-valid-json',
    });
    assert.equal(malformedJson.status, 400);
    assert.ok(malformedJson.data.error);
    assert.match(malformedJson.data.message, /^Not saved:/);

    const badUrl = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      json: { url: 'javascript:alert(1)' },
    });
    assert.equal(badUrl.status, 400);
    assert.ok(badUrl.data.error);
    assert.match(badUrl.data.message, /^Not saved:/);

    const oversizedMp = buildRawMultipart('Boundary-HUGE', [
      { name: 'file', filename: 'huge.bin', contentType: 'application/octet-stream', body: Buffer.alloc(26 * 1024 * 1024) },
    ]);
    const tooLarge = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      headers: { 'Content-Type': oversizedMp.contentType },
      body: oversizedMp.body,
    });
    assert.equal(tooLarge.status, 413);
    assert.ok(tooLarge.data.error);
    assert.match(tooLarge.data.message, /^Not saved:/);

    // Oversized text (>1 MB), oversized html (>5 MB), and Readability element cap (>25k elements) -> 413 with message
    const bigTextMp = buildRawMultipart('Boundary-BIGTEXT', [
      { name: 'text', body: 'a'.repeat(1024 * 1024 + 16) },
    ]);
    const bigTextRes = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      headers: { 'Content-Type': bigTextMp.contentType },
      body: bigTextMp.body,
    });
    assert.equal(bigTextRes.status, 413);
    assert.ok(bigTextRes.data.error);
    assert.match(bigTextRes.data.message, /^Not saved:/);

    const repeatedBigTextMp = buildRawMultipart('Boundary-REP-BIGTEXT', [
      { name: 'text', body: 'a'.repeat(600 * 1024) },
      { name: 'text', body: 'b'.repeat(600 * 1024) },
    ]);
    const repeatedBigTextRes = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      headers: { 'Content-Type': repeatedBigTextMp.contentType },
      body: repeatedBigTextMp.body,
    });
    assert.equal(repeatedBigTextRes.status, 413);
    assert.match(repeatedBigTextRes.data.message, /^Not saved:/);

    const bigHtmlMp = buildRawMultipart('Boundary-BIGHTML', [
      { name: 'url', body: 'https://safari.example.com/huge' },
      { name: 'html', body: `<p>${'h'.repeat(5 * 1024 * 1024 + 32)}</p>` },
    ]);
    const bigHtmlRes = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      headers: { 'Content-Type': bigHtmlMp.contentType },
      body: bigHtmlMp.body,
    });
    assert.equal(bigHtmlRes.status, 413);
    assert.match(bigHtmlRes.data.message, /^Not saved:/);

    const bigJsonTextRes = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      json: { text: 'z'.repeat(1024 * 1024 + 16) },
    });
    assert.equal(bigJsonTextRes.status, 413);
    assert.match(bigJsonTextRes.data.message, /^Not saved:/);

    const complexHtmlRes = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      json: {
        url: 'https://safari.example.com/complex',
        html: `<html><body>${'<span>x</span>'.repeat(25_005)}</body></html>`,
      },
    });
    assert.equal(complexHtmlRes.status, 413);
    assert.ok(complexHtmlRes.data.error);
    assert.match(complexHtmlRes.data.message, /^Not saved:/);
  });

  test('defeats DNS rebinding at connect time on /api/inbox (falls back to bookmark without contacting loopback)', async () => {
    let loopbackHits = 0;
    const secretServer = http.createServer((_req, res) => {
      loopbackHits += 1;
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><head><title>Secret</title></head><body><p>SECRET</p></body></html>');
    });
    await new Promise<void>((resolve) => secretServer.listen(0, '127.0.0.1', resolve));
    const secretPort = (secretServer.address() as AddressInfo).port;

    let lookupCalls = 0;
    const rebindingDns: DnsLookupFn = async () => {
      lookupCalls += 1;
      return lookupCalls === 1
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '127.0.0.1', family: 4 }];
    };

    try {
      const { baseUrl } = await startInboxApp(
        {},
        {
          // Use the real connect-time DNS-pinned fetcher (no custom fetchFn stub)
          fetchClip: (url, deps) => fetchAndClipUrl(url, { ...deps, dnsLookup: rebindingDns }),
        }
      );
      const jar = await loginBrowser(baseUrl);
      const { token } = await createTokenViaApi(baseUrl, jar, 'Rebind Test');

      const res = await req(baseUrl, '/api/inbox', {
        method: 'POST',
        bearer: token,
        json: { url: `http://rebind.example.test:${secretPort}/secret` },
      });
      assert.equal(res.status, 201);
      assert.equal(res.data.kind, 'bookmark', 'blocked rebinding fetch falls back to bookmark');
      assert.equal(loopbackHits, 0, 'loopback server must never be contacted');
    } finally {
      secretServer.closeAllConnections();
      await new Promise((resolve) => secretServer.close(resolve));
    }
  });

  test('falls back to default notebook when INBOX_NOTEBOOK does not exist and refuses writes on E2EE accounts', async () => {
    const { baseUrl } = await startInboxApp({ inboxNotebook: 'Nonexistent Configured Inbox' });
    const jar = await loginBrowser(baseUrl);
    const { token } = await createTokenViaApi(baseUrl, jar, 'Fallback Phone');

    const res = await req(baseUrl, '/api/inbox', {
      method: 'POST',
      bearer: token,
      json: { text: 'Still saved to fallback notebook' },
    });
    assert.equal(res.status, 201);
    assert.ok(res.data.notebook);
    assert.match(res.data.message, /^Saved "/);

    // Swap mock items to E2EE read-only account temporarily -> 422 with error + message
    const savedItems = new Map(mock.items);
    mock.items.clear();
    const encItems = buildEncryptedDemoItems();
    const infoItem = encItems.get('info.json');
    if (infoItem) infoItem.updatedTime = Date.now() + 10_000;
    for (const [k, v] of encItems) {
      mock.items.set(k, v);
    }
    try {
      const e2eeRes = await req(baseUrl, '/api/inbox', {
        method: 'POST',
        bearer: token,
        json: { text: 'Must be refused on E2EE account' },
      });
      assert.equal(e2eeRes.status, 422);
      assert.ok(e2eeRes.data.error);
      assert.match(e2eeRes.data.message, /^Not saved:/);
    } finally {
      mock.items.clear();
      for (const [k, v] of savedItems) {
        mock.items.set(k, v);
      }
    }
  });
});
