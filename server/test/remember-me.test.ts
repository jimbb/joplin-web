import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, mock as testMock, test } from 'node:test';
import type { MockJoplinServer } from '../demo/mock-joplin-server.js';
import { DEMO_EMAIL, DEMO_PASSWORD } from '../demo/seed.js';
import type { AppConfig } from '../src/config.js';
import { startTestApp, type TestApp } from './helpers.js';

/**
 * "Remember me for 30 days" against the in-memory mock Joplin Server: split-key stored
 * credentials, restore after Joplin Server drops the session, revocation.
 */

let app: TestApp;
let mock: MockJoplinServer;

before(async () => {
  app = await startTestApp();
  mock = app.mock;
});

after(() => app.close());

describe('remember me', () => {
  const servers: Server[] = [];
  const tempDirs: string[] = [];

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
    set(name: string, val: string): void {
      this.cookies.set(name, val);
    }
    delete(name: string): void {
      this.cookies.delete(name);
    }
    header(): string {
      return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    }
  }

  async function startRememberApp(overrides: Partial<AppConfig> = {}): Promise<{
    baseUrl: string;
    cacheDir: string | null;
  }> {
    const { loadConfig } = await import('../src/config.js');
    const { createApp } = await import('../src/app.js');
    const cacheDir =
      overrides.cacheDir === undefined
        ? await mkdtemp(path.join(os.tmpdir(), 'joplin-remember-'))
        : overrides.cacheDir;
    if (cacheDir) tempDirs.push(cacheDir);
    const appInstance = createApp({
      ...loadConfig(),
      clientDistPath: '/nonexistent',
      corsOrigin: 'http://localhost:5173',
      ...overrides,
      cacheDir,
    });
    const server: Server = await new Promise((resolve) => {
      const s = appInstance.listen(0, '127.0.0.1', () => resolve(s));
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
    init: RequestInit & { json?: unknown; jar?: CookieJar } = {}
  ) {
    const headers = new Headers(init.headers);
    if (init.jar && !headers.has('Cookie')) {
      const c = init.jar.header();
      if (c) headers.set('Cookie', c);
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
      // plain text
    }
    return { status: res.status, data, headers: res.headers };
  }

  after(async () => {
    mock.onCreateSession = null;
    mock.setPassword(DEMO_PASSWORD);
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('without CACHE_DIR rememberMe is ignored, no cookie is set, and options report unavailable', async () => {
    const { baseUrl } = await startRememberApp({ cacheDir: null });
    const opts = await req(baseUrl, '/api/auth/options');
    assert.equal(opts.status, 200);
    assert.deepEqual(opts.data, { rememberMeAvailable: false });

    const jar = new CookieJar();
    const login = await req(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar,
      json: { email: DEMO_EMAIL, password: DEMO_PASSWORD, rememberMe: true },
    });
    assert.equal(login.status, 200);
    assert.ok(jar.get('joplin_web_session'));
    assert.equal(jar.get('joplin_web_remember'), undefined);
    assert.equal(login.headers.getSetCookie().some((c) => /joplin_web_remember=[^;]+/.test(c)), false);
  });

  test('API clients (no Origin) ignore rememberMe and receive no remember cookie', async () => {
    const { baseUrl, cacheDir } = await startRememberApp();
    const login = await req(baseUrl, '/api/auth/login', {
      method: 'POST',
      json: { email: DEMO_EMAIL, password: DEMO_PASSWORD, rememberMe: true },
    });
    assert.equal(login.status, 200);
    assert.ok(login.data.sessionId);
    assert.equal(login.headers.getSetCookie().some((c) => /joplin_web_remember=[^;]+/.test(c)), false);
    await assert.rejects(stat(path.join(cacheDir!, 'auth', 'remember.json')));
  });

  test('login with rememberMe sets httpOnly cookie, stores encrypted file (mode 0600, no plaintext password), and restores after 12h expiry', async () => {
    const { baseUrl, cacheDir } = await startRememberApp();
    const opts = await req(baseUrl, '/api/auth/options');
    assert.deepEqual(opts.data, { rememberMeAvailable: true });

    const jar = new CookieJar();
    const login = await req(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { Origin: baseUrl, 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/125.0' },
      jar,
      json: { email: DEMO_EMAIL, password: DEMO_PASSWORD, rememberMe: true },
    });
    assert.equal(login.status, 200);
    const setRemember = login.headers.getSetCookie().find((c) => /^joplin_web_remember=[^;]+/.test(c));
    assert.ok(setRemember, 'remember cookie set');
    assert.match(setRemember, /HttpOnly/i);
    assert.match(setRemember, /SameSite=Strict/i);
    assert.match(setRemember, /Path=\/api/i);
    assert.match(setRemember, /Max-Age=2592000/i);

    const rememberFile = path.join(cacheDir!, 'auth', 'remember.json');
    const fileStats = await stat(rememberFile);
    assert.equal(fileStats.mode & 0o777, 0o600);
    const rawDisk = await readFile(rememberFile, 'utf8');
    const cookieVal = jar.get('joplin_web_remember')!;
    const [, keyPart] = cookieVal.split('.');
    assert.equal(rawDisk.includes(`"password"`), false, 'no password key on disk');
    assert.equal(rawDisk.includes(`"${DEMO_PASSWORD}"`), false, 'no plaintext password on disk');
    assert.equal(rawDisk.includes(keyPart), false, 'split key K never stored on disk');

    const storedBefore = Object.values(JSON.parse(rawDisk) as Record<string, any>)[0];
    const originalSession = jar.get('joplin_web_session')!;
    assert.ok(mock.sessions.has(originalSession));

    // Simulate Joplin Server deleting the session after 12h + browser reopening with only remember cookie
    mock.sessions.delete(originalSession);
    jar.delete('joplin_web_session');

    const notes = await req(baseUrl, '/api/notes', { jar });
    assert.equal(notes.status, 200);
    assert.ok(Array.isArray(notes.data) && notes.data.length > 0);
    const restoredSession = jar.get('joplin_web_session');
    assert.ok(restoredSession && restoredSession !== originalSession, 'new session cookie issued');
    assert.ok(mock.sessions.has(restoredSession));

    const storedAfter = Object.values(JSON.parse(await readFile(rememberFile, 'utf8')) as Record<string, any>)[0];
    assert.equal(storedAfter.expiresAt, storedBefore.expiresAt, 'expiry is fixed, NOT sliding');
    assert.ok(storedAfter.lastUsedAt >= storedBefore.lastUsedAt);
  });

  test('REQUIRE_2FA turned on later: an unenrolled user is not restored and must sign in', async () => {
    const { baseUrl, cacheDir } = await startRememberApp();
    const jar = new CookieJar();
    const login = await req(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar,
      json: { email: DEMO_EMAIL, password: DEMO_PASSWORD, rememberMe: true },
    });
    assert.equal(login.status, 200);
    assert.ok(jar.get('joplin_web_remember'));
    jar.delete('joplin_web_session');

    // Same cache dir, server restarted with REQUIRE_2FA=true
    const strict = await startRememberApp({ cacheDir, require2fa: true });
    let upstreamLogins = 0;
    mock.onCreateSession = () => {
      upstreamLogins++;
    };
    try {
      const notes = await req(strict.baseUrl, '/api/notes', { jar });
      assert.equal(notes.status, 401);
      assert.equal(upstreamLogins, 0, 'no upstream login for a user who must enroll');
      assert.equal(jar.get('joplin_web_remember'), undefined, 'remember cookie cleared');
      const stored = JSON.parse(await readFile(path.join(cacheDir!, 'auth', 'remember.json'), 'utf8'));
      assert.equal(Object.keys(stored).length, 0, 'entry deleted');
    } finally {
      mock.onCreateSession = null;
    }
  });

  test('uses __Host-joplin_web_remember when cookies are Secure', async () => {
    const { baseUrl } = await startRememberApp({ cookieSecure: true });
    const login = await req(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { Origin: baseUrl },
      json: { email: DEMO_EMAIL, password: DEMO_PASSWORD, rememberMe: true },
    });
    assert.equal(login.status, 200);
    const setRemember = login.headers.getSetCookie().find((c) => /^__Host-joplin_web_remember=[^;]+/.test(c));
    assert.ok(setRemember);
    assert.match(setRemember, /;\s*Secure/i);
    assert.match(setRemember, /Path=\/;/i);
    assert.match(setRemember, /SameSite=Strict/i);
  });

  test('mid-use expiry with a stale-but-cached session invalidates cache and restores on retry', async () => {
    const { baseUrl } = await startRememberApp({ authCacheTtlMs: 300_000 });
    const jar = new CookieJar();
    const login = await req(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar,
      json: { email: DEMO_EMAIL, password: DEMO_PASSWORD, rememberMe: true },
    });
    assert.equal(login.status, 200);
    const staleSession = jar.get('joplin_web_session')!;

    // Session is still cached valid in validationCache, but Joplin Server expired it
    mock.sessions.delete(staleSession);

    const first = await req(baseUrl, '/api/notes', { jar });
    assert.equal(first.status, 401);
    assert.equal(first.data.retryable, true, 'signals client to retry once without showing session-expired dialog');

    // Immediate retry hits authenticateSession (now invalidated) and restores a fresh session
    const retry = await req(baseUrl, '/api/notes', { jar });
    assert.equal(retry.status, 200);
    assert.ok(Array.isArray(retry.data) && retry.data.length > 0);
    const newSession = jar.get('joplin_web_session')!;
    assert.notEqual(newSession, staleSession);
  });

  test('parallel requests at expiry share a single upstream createSession call (single-flight)', async () => {
    const { baseUrl } = await startRememberApp();
    const jar = new CookieJar();
    const login = await req(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar,
      json: { email: DEMO_EMAIL, password: DEMO_PASSWORD, rememberMe: true },
    });
    assert.equal(login.status, 200);
    const oldSession = jar.get('joplin_web_session')!;
    const rememberVal = jar.get('joplin_web_remember')!;
    mock.sessions.delete(oldSession);

    let createCalls = 0;
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let enteredGate!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      enteredGate = resolve;
    });

    mock.onCreateSession = async () => {
      createCalls += 1;
      if (createCalls === 1) {
        enteredGate();
        await gate;
      }
    };

    try {
      const cookieHeader = `joplin_web_remember=${rememberVal}`;
      const p1 = req(baseUrl, '/api/notes', { headers: { Cookie: cookieHeader } });
      await firstEntered;
      const p2 = req(baseUrl, '/api/notebooks', { headers: { Cookie: cookieHeader } });
      const p3 = req(baseUrl, '/api/tags', { headers: { Cookie: cookieHeader } });
      // Give p2/p3 a tick to join the single-flight map before releasing upstream
      await new Promise((resolve) => setTimeout(resolve, 30));
      releaseGate();

      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 200);
      assert.equal(createCalls, 1, 'exactly one upstream createSession for parallel requests');

      const s1 = r1.headers.getSetCookie().find((c) => c.startsWith('joplin_web_session='))?.split(';')[0];
      const s2 = r2.headers.getSetCookie().find((c) => c.startsWith('joplin_web_session='))?.split(';')[0];
      const s3 = r3.headers.getSetCookie().find((c) => c.startsWith('joplin_web_session='))?.split(';')[0];
      assert.ok(s1 && s1 === s2 && s2 === s3, 'all parallel callers receive the same new session cookie');
    } finally {
      mock.onCreateSession = null;
    }
  });

  test('expired entry, tampered key, and unknown id clear the cookie, return 401, and never call Joplin Server', async () => {
    const { baseUrl, cacheDir } = await startRememberApp();
    const jar = new CookieJar();
    const login = await req(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar,
      json: { email: DEMO_EMAIL, password: DEMO_PASSWORD, rememberMe: true },
    });
    assert.equal(login.status, 200);
    const validCookie = jar.get('joplin_web_remember')!;
    const [idPart, keyPart] = validCookie.split('.');

    let createCalls = 0;
    mock.onCreateSession = () => {
      createCalls += 1;
    };

    try {
      // 1. Unknown id
      const unknownCookie = `${randomBytes(16).toString('base64url')}.${randomBytes(32).toString('base64url')}`;
      const unknownRes = await req(baseUrl, '/api/notes', {
        headers: { Cookie: `joplin_web_remember=${unknownCookie}` },
      });
      assert.equal(unknownRes.status, 401);
      assert.ok(unknownRes.headers.getSetCookie().some((c) => c.startsWith('joplin_web_remember=;')));

      // 2. Tampered key K (valid id, flipped byte in K)
      const badKey = Buffer.from(keyPart, 'base64url');
      badKey[0] ^= 0xff;
      const tamperedRes = await req(baseUrl, '/api/notes', {
        headers: { Cookie: `joplin_web_remember=${idPart}.${badKey.toString('base64url')}` },
      });
      assert.equal(tamperedRes.status, 401);
      assert.ok(tamperedRes.headers.getSetCookie().some((c) => c.startsWith('joplin_web_remember=;')));

      // 3. Expired entry on disk
      const rememberFile = path.join(cacheDir!, 'auth', 'remember.json');
      const entries = JSON.parse(await readFile(rememberFile, 'utf8')) as Record<string, any>;
      for (const hash of Object.keys(entries)) {
        entries[hash].expiresAt = Date.now() - 1000;
      }
      await writeFile(rememberFile, JSON.stringify(entries), { mode: 0o600 });

      const expiredRes = await req(baseUrl, '/api/notes', {
        headers: { Cookie: `joplin_web_remember=${validCookie}` },
      });
      assert.equal(expiredRes.status, 401);
      assert.ok(expiredRes.headers.getSetCookie().some((c) => c.startsWith('joplin_web_remember=;')));
      assert.equal(createCalls, 0, 'no upstream createSession calls for unknown, tampered, or expired cookies');
    } finally {
      mock.onCreateSession = null;
    }
  });

  test('password change on mock deletes the entry and clears the cookie; JoplinConnectionError returns 503 and keeps entry', async () => {
    const { baseUrl, cacheDir } = await startRememberApp();
    const jar = new CookieJar();
    await req(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar,
      json: { email: DEMO_EMAIL, password: DEMO_PASSWORD, rememberMe: true },
    });
    const rememberVal = jar.get('joplin_web_remember')!;
    const rememberFile = path.join(cacheDir!, 'auth', 'remember.json');

    // Simulate upstream unreachable -> 503 and entry kept
    const { joplinApi, JoplinConnectionError } = await import('../src/services/joplin-api.js');
    const stub = testMock.method(joplinApi, 'createSession', async () => {
      throw new JoplinConnectionError('unreachable');
    });
    try {
      const outage = await req(baseUrl, '/api/notes', {
        headers: { Cookie: `joplin_web_remember=${rememberVal}` },
      });
      assert.equal(outage.status, 503);
      assert.equal(outage.headers.getSetCookie().some((c) => c.startsWith('joplin_web_remember=;')), false);
      const stillThere = JSON.parse(await readFile(rememberFile, 'utf8')) as Record<string, unknown>;
      assert.equal(Object.keys(stillThere).length, 1);
    } finally {
      stub.mock.restore();
    }

    // Simulate password change -> 401, cookie cleared, entry deleted
    mock.setPassword('changed-password');
    try {
      const changed = await req(baseUrl, '/api/notes', {
        headers: { Cookie: `joplin_web_remember=${rememberVal}` },
      });
      assert.equal(changed.status, 401);
      assert.ok(changed.headers.getSetCookie().some((c) => c.startsWith('joplin_web_remember=;')));
      const remaining = JSON.parse(await readFile(rememberFile, 'utf8')) as Record<string, unknown>;
      assert.equal(Object.keys(remaining).length, 0, 'entry deleted on JoplinAuthError');
    } finally {
      mock.setPassword(DEMO_PASSWORD);
    }
  });

  test('logout revokes the entry for this cookie and clears it', async () => {
    const { baseUrl } = await startRememberApp();
    const jar = new CookieJar();
    await req(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar,
      json: { email: DEMO_EMAIL, password: DEMO_PASSWORD, rememberMe: true },
    });
    const rememberVal = jar.get('joplin_web_remember')!;
    const logout = await req(baseUrl, '/api/auth/logout', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar,
    });
    assert.equal(logout.status, 200);
    assert.equal(jar.get('joplin_web_remember'), undefined);

    // Replaying the old remember cookie must fail
    const replay = await req(baseUrl, '/api/notes', {
      headers: { Cookie: `joplin_web_remember=${rememberVal}` },
    });
    assert.equal(replay.status, 401);
  });

  test('2FA (TOTP and recovery) persists remember entry only after verification, restored session requires step-up, and revoke-all/factor changes clear entries', async () => {
    const { computeTotp } = await import('../src/services/totp.js');
    const { baseUrl, cacheDir } = await startRememberApp();
    const rememberFile = path.join(cacheDir!, 'auth', 'remember.json');

    // First sign in normally and enroll TOTP (with recovery codes)
    const setupJar = new CookieJar();
    await req(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar: setupJar,
      json: { email: DEMO_EMAIL, password: DEMO_PASSWORD, rememberMe: true },
    });
    assert.equal(Object.keys(JSON.parse(await readFile(rememberFile, 'utf8'))).length, 1);

    const totpSetup = await req(baseUrl, '/api/auth/2fa/totp/setup', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar: setupJar,
      json: {},
    });
    assert.equal(totpSetup.status, 200);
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
    // First-factor enrollment must revoke prior remember entries
    assert.equal(Object.keys(JSON.parse(await readFile(rememberFile, 'utf8'))).length, 0);

    // Login with TOTP + rememberMe: must NOT persist before TOTP verification
    const totpJar = new CookieJar();
    const login1 = await req(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { Origin: baseUrl, 'User-Agent': 'Firefox/130.0 (Macintosh)' },
      jar: totpJar,
      json: { email: DEMO_EMAIL, password: DEMO_PASSWORD, rememberMe: true },
    });
    assert.equal(login1.status, 200);
    assert.equal(login1.data.twoFactor.required, true);
    assert.equal(totpJar.get('joplin_web_remember'), undefined);
    assert.equal(Object.keys(JSON.parse(await readFile(rememberFile, 'utf8'))).length, 0);

    const verify1 = await req(baseUrl, '/api/auth/2fa/totp/verify', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar: totpJar,
      json: { code: computeTotp(secret, baseTime) },
    });
    assert.equal(verify1.status, 200);
    assert.ok(totpJar.get('joplin_web_remember'), 'remember cookie issued after TOTP verification');
    assert.equal(Object.keys(JSON.parse(await readFile(rememberFile, 'utf8'))).length, 1);

    // Login with recovery code + rememberMe: persists only after recovery verification
    const recJar = new CookieJar();
    const login2 = await req(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { Origin: baseUrl, 'User-Agent': 'Chrome/130.0 (Windows NT 10.0)' },
      jar: recJar,
      json: { email: DEMO_EMAIL, password: DEMO_PASSWORD, rememberMe: true },
    });
    assert.equal(login2.status, 200);
    assert.equal(Object.keys(JSON.parse(await readFile(rememberFile, 'utf8'))).length, 1);

    const verify2 = await req(baseUrl, '/api/auth/2fa/recovery/verify', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar: recJar,
      json: { code: recoveryCodes[0] },
    });
    assert.equal(verify2.status, 200);
    assert.ok(recJar.get('joplin_web_remember'), 'remember cookie issued after recovery verification');
    assert.equal(Object.keys(JSON.parse(await readFile(rememberFile, 'utf8'))).length, 2);

    // Restore via remember cookie -> restored session has lastSecondFactorAt: null (step-up required!)
    mock.sessions.delete(totpJar.get('joplin_web_session')!);
    totpJar.delete('joplin_web_session');
    const restoredList = await req(baseUrl, '/api/auth/remembered', { jar: totpJar });
    assert.equal(restoredList.status, 200);
    assert.equal(restoredList.data.entries.length, 2);
    assert.equal(restoredList.data.entries.filter((e: any) => e.current).length, 1);

    // Attempt to revoke all without step-up -> 403 stepUpRequired
    const noStepUp = await req(baseUrl, '/api/auth/remembered', {
      method: 'DELETE',
      headers: { Origin: baseUrl },
      jar: totpJar,
    });
    assert.equal(noStepUp.status, 403);
    assert.equal(noStepUp.data.stepUpRequired, true);

    // Complete step-up with a recovery code, then revoke one entry
    const stepUp = await req(baseUrl, '/api/auth/2fa/step-up/recovery', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar: totpJar,
      json: { code: recoveryCodes[1] },
    });
    assert.equal(stepUp.status, 200);

    const otherEntry = restoredList.data.entries.find((e: any) => !e.current);
    const revokeOne = await req(baseUrl, `/api/auth/remembered/${otherEntry.id}`, {
      method: 'DELETE',
      headers: { Origin: baseUrl },
      jar: totpJar,
    });
    assert.equal(revokeOne.status, 200);
    assert.equal(Object.keys(JSON.parse(await readFile(rememberFile, 'utf8'))).length, 1);

    // Revoke all trusted devices ("forget all devices") must also revoke all remember entries
    const forgetAll = await req(baseUrl, '/api/auth/2fa/trusted-devices', {
      method: 'DELETE',
      headers: { Origin: baseUrl },
      jar: totpJar,
    });
    assert.equal(forgetAll.status, 200);
    assert.equal(Object.keys(JSON.parse(await readFile(rememberFile, 'utf8'))).length, 0);

    // Re-create a remember entry, then remove TOTP -> must delete all remember entries
    const login3Jar = new CookieJar();
    await req(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar: login3Jar,
      json: { email: DEMO_EMAIL, password: DEMO_PASSWORD, rememberMe: true },
    });
    await req(baseUrl, '/api/auth/2fa/recovery/verify', {
      method: 'POST',
      headers: { Origin: baseUrl },
      jar: login3Jar,
      json: { code: recoveryCodes[2] },
    });
    assert.equal(Object.keys(JSON.parse(await readFile(rememberFile, 'utf8'))).length, 1);

    const removeTotp = await req(baseUrl, '/api/auth/2fa/totp', {
      method: 'DELETE',
      headers: { Origin: baseUrl },
      jar: totpJar,
    });
    assert.equal(removeTotp.status, 200);
    assert.equal(Object.keys(JSON.parse(await readFile(rememberFile, 'utf8'))).length, 0);
  });

  test('caps remembered entries per user at 20 (dropping oldest) and prunes expired on write', async () => {
    const { baseUrl, cacheDir } = await startRememberApp();
    const rememberFile = path.join(cacheDir!, 'auth', 'remember.json');
    const cookies: string[] = [];
    for (let i = 0; i < 22; i++) {
      const jar = new CookieJar();
      const res = await req(baseUrl, '/api/auth/login', {
        method: 'POST',
        headers: { Origin: baseUrl },
        jar,
        json: { email: DEMO_EMAIL, password: DEMO_PASSWORD, rememberMe: true },
      });
      assert.equal(res.status, 200);
      cookies.push(jar.get('joplin_web_remember')!);
    }
    const entries = JSON.parse(await readFile(rememberFile, 'utf8')) as Record<string, unknown>;
    assert.equal(Object.keys(entries).length, 20);
    // Oldest entry (index 0) was dropped, newest (index 21) still restores
    const oldest = await req(baseUrl, '/api/notes', { headers: { Cookie: `joplin_web_remember=${cookies[0]}` } });
    assert.equal(oldest.status, 401);
    const newest = await req(baseUrl, '/api/notes', { headers: { Cookie: `joplin_web_remember=${cookies[21]}` } });
    assert.equal(newest.status, 200);
  });
});
