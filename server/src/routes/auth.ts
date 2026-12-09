import { Router } from 'express';
import { resolveWebAuthnRp, type AppConfig } from '../config.js';
import {
  cacheSessionValidation,
  getPendingToken,
  getRememberToken,
  getSessionToken,
  getTrustedDeviceToken,
  invalidateSessionValidation,
  isWellFormedToken,
  readRememberCookies,
  requireAuth,
} from '../middleware/auth.js';
import {
  clearPendingCookies,
  clearRememberCookies,
  clearSessionCookies,
  endJoplinSessionSafe,
  pendingCookie,
  rememberCookie,
  sessionCookie,
} from '../services/auth-cookies.js';
import { joplinApi, JoplinAuthError } from '../services/joplin-api.js';
import { noteCache } from '../services/note-cache.js';
import { verifyTotp } from '../services/totp.js';
import {
  clearFailedSecondFactor,
  getEnrolledMethods,
  getLockoutRetryAfterSeconds,
  hasPrimaryFactor,
  isShareTokenLike,
  MAX_SHARE_TOKENS_PER_USER,
  parseRememberCookie,
  prepareRememberEntry,
  recordFailedSecondFactor,
  ShareTokenCreateAbortedError,
  ShareTokenLimitError,
  type TwoFactorMethod,
  TwoFactorStore,
} from '../services/two-factor-store.js';
import { createTwoFactorRouter, isStepUpFresh, requireStepUpSession } from './two-factor.js';

export { sessionCookie };

/**
 * Builds the /api/auth router
 */
export function createAuthRouter(
  config: AppConfig,
  store: TwoFactorStore = new TwoFactorStore(config.cacheDir)
): Router {
  // Shown in the client's connection status; only sent to signed-in users
  const serverHost = new URL(config.joplinServerUrl).host;
  const router = Router();

  /**
   * GET /api/auth/options
   * Unauthenticated login capabilities so the client knows whether to offer "Remember me for 30 days".
   */
  router.get('/options', (_req, res) => {
    res.status(200).json({
      rememberMeAvailable: Boolean(config.cacheDir),
    });
  });

  /**
   * POST /api/auth/login
   * Authenticates with Joplin Server using email and password.
   * When 2FA is active or required, browser logins enter a server-side pending state (httpOnly
   * `pending` cookie, no session cookie) until verified or enrolled. Non-browser API clients (no
   * Origin header) may pass `totpCode` or `recoveryCode` in the body for single-call authentication.
   */
  router.post('/login', async (req, res) => {
    try {
      const { email, password, totpCode, recoveryCode, rememberMe } = req.body ?? {};

      if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
        res.status(400).json({ error: 'Email and password are required' });
        return;
      }
      if (totpCode !== undefined && typeof totpCode !== 'string') {
        res.status(400).json({ error: 'Invalid totpCode format' });
        return;
      }
      if (recoveryCode !== undefined && typeof recoveryCode !== 'string') {
        res.status(400).json({ error: 'Invalid recoveryCode format' });
        return;
      }
      if (rememberMe !== undefined && typeof rememberMe !== 'boolean') {
        res.status(400).json({ error: 'Invalid rememberMe format' });
        return;
      }
      const hasTotpCode = typeof totpCode === 'string' && totpCode.trim().length > 0;
      const hasRecoveryCode = typeof recoveryCode === 'string' && recoveryCode.trim().length > 0;
      if (hasTotpCode && hasRecoveryCode) {
        res.status(400).json({ error: 'Provide either totpCode or recoveryCode, not both' });
        return;
      }

      const session = await joplinApi.createSession(email, password);

      try {
        const activeStore = req.twoFactorStore ?? store;
        const { token: previousPendingToken } = getPendingToken(req);
        if (previousPendingToken) {
          const prev = activeStore.deletePendingLogin(previousPendingToken);
          if (prev) await endJoplinSessionSafe(prev.joplinSessionId);
        }

        const isApiClient = req.headers.origin === undefined;
        const wantsRememberMe = rememberMe === true && !isApiClient && Boolean(config.cacheDir);
        const { token: tdToken, duplicateCookies: duplicateTd } = getTrustedDeviceToken(req);

        type LoginDecision =
          | { kind: 'full'; trustedDeviceBypass: boolean }
          | { kind: 'api_must_enroll' }
          | { kind: 'api_locked'; retryAfter: number }
          | { kind: 'api_failed'; methods: TwoFactorMethod[]; invalidCode: boolean }
          | { kind: 'api_verified' }
          | {
              kind: 'pending';
              pendingToken: string;
              evictedSessions: string[];
              methods: TwoFactorMethod[];
              mustEnroll: boolean;
            };

        const decideLogin = (): LoginDecision => {
          const now = Date.now();
          const record = config.cacheDir ? activeStore.getUserRecord(session.userId) : null;
          const userHas2fa = record ? hasPrimaryFactor(record) : false;
          const requiresTwoFactor = userHas2fa || config.require2fa;
          const mustEnroll = config.require2fa && !userHas2fa;
          const methods = record ? getEnrolledMethods(record) : [];

          if (!requiresTwoFactor) {
            cacheSessionValidation(session.sessionId, true, req.authState, config.authCacheTtlMs);
            activeStore.recordSession(
              session.sessionId,
              {
                userId: session.userId,
                email,
                twoFactorPassed: true,
                lastSecondFactorAt: null,
              },
              now
            );
            return { kind: 'full', trustedDeviceBypass: false };
          }

          // API client one-call 2FA flow (no Origin header)
          if (isApiClient) {
            if (mustEnroll) {
              return { kind: 'api_must_enroll' };
            }

            if (record && (hasTotpCode || hasRecoveryCode)) {
              const lockedRetryAfter = getLockoutRetryAfterSeconds(record, now);
              if (lockedRetryAfter !== null) {
                return { kind: 'api_locked', retryAfter: lockedRetryAfter };
              }

              let verified = false;
              if (hasTotpCode && record.totp) {
                const check = verifyTotp(record.totp.secret, totpCode!, {
                  lastUsedStep: record.totp.lastUsedStep,
                });
                if (check.valid && check.step !== null) {
                  record.totp = { ...record.totp, lastUsedStep: check.step };
                  verified = true;
                }
              } else if (hasRecoveryCode) {
                const recovery = activeStore.verifyAndConsumeRecoveryCodeLocked(record, recoveryCode!, now);
                verified = recovery.valid;
              }

              if (!verified) {
                recordFailedSecondFactor(record, now);
                activeStore.saveUserRecord(record, now);
                return { kind: 'api_failed', methods, invalidCode: true };
              }

              clearFailedSecondFactor(record);
              activeStore.saveUserRecord(record, now);
              cacheSessionValidation(session.sessionId, true, req.authState, config.authCacheTtlMs);
              activeStore.recordSession(
                session.sessionId,
                {
                  userId: session.userId,
                  email,
                  twoFactorPassed: true,
                  lastSecondFactorAt: now,
                },
                now
              );
              return { kind: 'api_verified' };
            }

            return { kind: 'api_failed', methods, invalidCode: false };
          }

          // Browser flow: check optional 30-day trusted-device cookie when 2FA is already enrolled
          if (!mustEnroll && userHas2fa && record && tdToken && !duplicateTd) {
            const { matchedId, dirty } = activeStore.verifyTrustedDeviceLocked(record, tdToken, now);
            if (dirty) {
              activeStore.saveUserRecord(record, now);
            }
            if (matchedId) {
              cacheSessionValidation(session.sessionId, true, req.authState, config.authCacheTtlMs);
              activeStore.recordSession(
                session.sessionId,
                {
                  userId: session.userId,
                  email,
                  // Trusted device bypasses login prompt, but Settings mutations still require step-up
                  twoFactorPassed: true,
                  lastSecondFactorAt: null,
                },
                now
              );
              return { kind: 'full', trustedDeviceBypass: true };
            }
          }

          // Browser 2FA step required: hold Joplin session server-side behind a pending cookie
          const pendingRememberMe = wantsRememberMe
            ? prepareRememberEntry({
                userId: session.userId,
                email,
                password,
                userAgent: req.headers['user-agent'],
                now,
              })
            : null;
          const { token: pendingToken, evictedSessions } = activeStore.createPendingLogin({
            joplinSessionId: session.sessionId,
            userId: session.userId,
            email,
            rememberMe: pendingRememberMe,
            now,
          });
          return { kind: 'pending', pendingToken, evictedSessions, methods, mustEnroll };
        };

        const decision = config.cacheDir
          ? await activeStore.withUserLock(session.userId, decideLogin)
          : decideLogin();

        if (decision.kind === 'full') {
          console.log(
            `[AuthRoute] ${decision.trustedDeviceBypass ? 'Trusted-device login' : 'Login'} succeeded, session ${session.sessionId.substring(0, 8)}...`
          );

          const cookie = sessionCookie(config, req);
          clearSessionCookies(res, cookie.name);
          clearPendingCookies(res);
          res.cookie(cookie.name, session.sessionId, cookie.options);
          if (wantsRememberMe) {
            const { cookieValue } = await activeStore.createRememberEntry({
              userId: session.userId,
              email,
              password,
              userAgent: req.headers['user-agent'],
            });
            const rCookie = rememberCookie(config, req);
            clearRememberCookies(res, rCookie.name);
            res.cookie(rCookie.name, cookieValue, rCookie.options);
          }
          res.status(200).json({
            userId: session.userId,
            ...(isApiClient ? { sessionId: session.sessionId } : {}),
          });
          return;
        }

        if (decision.kind === 'api_must_enroll') {
          await endJoplinSessionSafe(session.sessionId);
          res.status(401).json({
            error: 'Two-factor authentication enrollment is required. Sign in via the web UI first.',
            twoFactor: { required: true, methods: [], mustEnroll: true },
          });
          return;
        }

        if (decision.kind === 'api_locked') {
          await endJoplinSessionSafe(session.sessionId);
          res.setHeader('Retry-After', String(decision.retryAfter));
          res.status(429).json({
            error: `Too many failed two-factor verification attempts. Try again in ${decision.retryAfter} seconds.`,
            retryAfter: decision.retryAfter,
          });
          return;
        }

        if (decision.kind === 'api_failed') {
          await endJoplinSessionSafe(session.sessionId);
          res.status(401).json({
            error: decision.invalidCode
              ? 'Invalid two-factor verification code'
              : 'Two-factor authentication required',
            twoFactor: { required: true, methods: decision.methods, mustEnroll: false },
          });
          return;
        }

        if (decision.kind === 'api_verified') {
          console.log(`[AuthRoute] Login succeeded, session ${session.sessionId.substring(0, 8)}...`);

          const cookie = sessionCookie(config, req);
          clearSessionCookies(res, cookie.name);
          clearPendingCookies(res);
          res.cookie(cookie.name, session.sessionId, cookie.options);
          res.status(200).json({
            userId: session.userId,
            sessionId: session.sessionId,
          });
          return;
        }

        clearSessionCookies(res);
        for (const evictedSessionId of decision.evictedSessions) {
          await endJoplinSessionSafe(evictedSessionId);
        }

        const pCookie = pendingCookie(config, req);
        clearPendingCookies(res, pCookie.name);
        res.cookie(pCookie.name, decision.pendingToken, pCookie.options);

        res.status(200).json({
          twoFactor: {
            required: true,
            methods: decision.methods,
            mustEnroll: decision.mustEnroll,
            passkeysAvailable: Boolean(resolveWebAuthnRp(config, req.headers.origin)),
          },
        });
      } catch (err) {
        await endJoplinSessionSafe(session.sessionId);
        throw err;
      }
    } catch (error) {
      if (error instanceof JoplinAuthError) {
        console.log('[AuthRoute] Login failed: invalid credentials');
        res.status(401).json({ error: 'Invalid email or password' });
        return;
      }
      throw error;
    }
  });

  /**
   * POST /api/auth/logout
   * Ends the session (or pending 2FA login) on Joplin Server, drops all cached state and clears cookies.
   * Succeeds even if Joplin Server can't be reached; the session is then still rejected locally.
   */
  router.post('/logout', async (req, res) => {
    const activeStore = req.twoFactorStore ?? store;
    const { token: sessionId } = getSessionToken(req);
    const { token: pendingToken } = getPendingToken(req);
    const rememberCookies = readRememberCookies(req);
    clearSessionCookies(res);
    clearPendingCookies(res);
    clearRememberCookies(res);

    // Malformed tokens and personal share tokens are never cached or sent upstream
    if (sessionId && !isShareTokenLike(sessionId) && isWellFormedToken(sessionId)) {
      console.log(`[AuthRoute] Logging out session: ${sessionId.substring(0, 8)}...`);
      invalidateSessionValidation(sessionId, req.authState, activeStore);
      noteCache.clearCache(sessionId);
      await endJoplinSessionSafe(sessionId);
    }

    if (pendingToken) {
      const pending = activeStore.deletePendingLogin(pendingToken);
      if (pending) {
        await endJoplinSessionSafe(pending.joplinSessionId);
      }
    }

    if (config.cacheDir && rememberCookies.length === 1) {
      await activeStore.deleteRememberEntryByCookie(rememberCookies[0]);
    }

    res.status(200).json({ message: 'Successfully logged out' });
  });

  /**
   * GET /api/auth/check
   * Validates the current session and returns the Joplin Server host for display. The token itself
   * is never echoed back.
   */
  router.get('/check', requireAuth, (_req, res) => {
    res.status(200).json({ valid: true, serverHost });
  });

  /**
   * GET /api/auth/remembered
   * Lists active non-expired remembered sign-ins for the signed-in user.
   */
  router.get('/remembered', requireAuth, (req, res) => {
    if (!config.cacheDir || !req.userId) {
      res.status(503).json({ error: 'Remembered sign-ins require CACHE_DIR to be configured on the server.' });
      return;
    }
    const activeStore = req.twoFactorStore ?? store;
    const { token: rawRemember, duplicateCookies } = getRememberToken(req);
    const currentIdHash =
      !duplicateCookies && rawRemember ? (parseRememberCookie(rawRemember)?.idHash ?? null) : null;
    const entries = activeStore.listRememberEntriesForUser(req.userId).map((entry) => ({
      id: entry.idHash,
      userAgent: entry.userAgent,
      createdAt: entry.createdAt,
      lastUsedAt: entry.lastUsedAt,
      expiresAt: entry.expiresAt,
      current: currentIdHash !== null && entry.idHash === currentIdHash,
    }));
    res.status(200).json({ entries });
  });

  /**
   * DELETE /api/auth/remembered
   * Revokes all remembered sign-ins for the current user (requires step-up when 2FA is active).
   */
  router.delete('/remembered', async (req, res) => {
    const activeStore = req.twoFactorStore ?? store;
    const ctx = await requireStepUpSession(req, res, config, activeStore);
    if (!ctx) return;

    await activeStore.deleteAllRememberEntriesForUser(ctx.userId);
    clearRememberCookies(res);
    res.status(200).json({ revokedAll: true });
  });

  /**
   * DELETE /api/auth/remembered/:id
   * Revokes a single remembered sign-in owned by the current user (requires step-up when 2FA is active).
   */
  router.delete('/remembered/:id', async (req, res) => {
    const activeStore = req.twoFactorStore ?? store;
    const ctx = await requireStepUpSession(req, res, config, activeStore);
    if (!ctx) return;

    const { token: rawRemember, duplicateCookies } = getRememberToken(req);
    const currentIdHash =
      !duplicateCookies && rawRemember ? (parseRememberCookie(rawRemember)?.idHash ?? null) : null;
    const removed = await activeStore.deleteRememberEntryForUser(ctx.userId, req.params.id);
    if (!removed) {
      res.status(404).json({ error: 'Remembered sign-in not found.' });
      return;
    }
    if (currentIdHash !== null && req.params.id === currentIdHash) {
      clearRememberCookies(res);
    }
    res.status(200).json({ removed: true });
  });

  /**
   * GET /api/auth/share-tokens
   * Lists active personal share tokens for the signed-in user (never exposes raw tokens or hashes).
   */
  router.get('/share-tokens', requireAuth, (req, res) => {
    if (!config.cacheDir || !req.userId) {
      res.status(503).json({ error: 'Share tokens require CACHE_DIR to be configured on the server.' });
      return;
    }
    const activeStore = req.twoFactorStore ?? store;
    const tokens = activeStore.listShareTokensForUser(req.userId).map((entry) => ({
      id: entry.id,
      name: entry.name,
      createdAt: entry.createdAt,
      lastUsedAt: entry.lastUsedAt,
    }));
    res.status(200).json({ tokens });
  });

  /**
   * POST /api/auth/share-tokens
   * Creates a personal share token for POST /api/inbox. Requires step-up when 2FA is enrolled and
   * verifies the user's Joplin password against Joplin Server before encrypting it under a key
   * derived from the new token. The raw token is returned once.
   */
  router.post('/share-tokens', async (req, res) => {
    const activeStore = req.twoFactorStore ?? store;
    const ctx = await requireStepUpSession(req, res, config, activeStore);
    if (!ctx) return;

    const { name, password } = (req.body ?? {}) as { name?: unknown; password?: unknown };
    if (typeof name !== 'string' || !name.trim()) {
      res.status(400).json({ error: 'Token name is required.' });
      return;
    }
    if (typeof password !== 'string' || !password) {
      res.status(400).json({ error: 'Joplin password is required to create a share token.' });
      return;
    }
    const email = req.userEmail?.trim();
    if (!email) {
      res.status(400).json({ error: 'Account email is unavailable for this session. Please sign in again.' });
      return;
    }

    const cleanName = name.trim().slice(0, 64);
    const expectedRevocationGen = activeStore.getShareTokenRevocationGen(ctx.userId);
    if (activeStore.countShareTokensForUser(ctx.userId) >= MAX_SHARE_TOKENS_PER_USER) {
      res.status(400).json({
        error: `Maximum of ${MAX_SHARE_TOKENS_PER_USER} share tokens reached. Revoke an unused token first.`,
      });
      return;
    }

    // Verify the Joplin password against Joplin Server and close the temporary verification session
    let verifiedSession: { sessionId: string; userId: string };
    try {
      verifiedSession = await joplinApi.createSession(email, password);
    } catch (err) {
      if (err instanceof JoplinAuthError) {
        // Return 400 (not 401) so the browser's active session is not treated as expired
        res.status(400).json({ error: 'Invalid Joplin password.' });
        return;
      }
      throw err;
    }

    try {
      if (verifiedSession.userId !== ctx.userId) {
        res.status(400).json({ error: 'Invalid Joplin password.' });
        return;
      }
    } finally {
      await endJoplinSessionSafe(verifiedSession.sessionId);
    }

    try {
      const created = await activeStore.createShareToken({
        userId: ctx.userId,
        email,
        password,
        name: cleanName,
        expectedRevocationGen,
        validateBeforeWrite: () => {
          const liveSession = activeStore.getSession(ctx.sessionId);
          if (!liveSession || liveSession.userId !== ctx.userId || !liveSession.twoFactorPassed) {
            throw new ShareTokenCreateAbortedError(
              'Unauthorized: Session has expired or was revoked.',
              401
            );
          }
          const liveRecord = activeStore.getUserRecord(ctx.userId);
          if (hasPrimaryFactor(liveRecord) && !isStepUpFresh(activeStore, ctx.sessionId).valid) {
            throw new ShareTokenCreateAbortedError(
              'Please verify your identity with a second factor to make security changes.',
              403,
              { stepUpRequired: true, methods: getEnrolledMethods(liveRecord) }
            );
          }
        },
      });
      res.status(201).json({
        token: created.token,
        entry: {
          id: created.entry.id,
          name: created.entry.name,
          createdAt: created.entry.createdAt,
          lastUsedAt: created.entry.lastUsedAt,
        },
      });
    } catch (err) {
      if (err instanceof ShareTokenCreateAbortedError) {
        res.status(err.status).json({ error: err.message, ...(err.details ?? {}) });
        return;
      }
      if (err instanceof ShareTokenLimitError) {
        res.status(400).json({ error: err.message });
        return;
      }
      throw err;
    }
  });

  /**
   * DELETE /api/auth/share-tokens
   * Revokes all personal share tokens for the signed-in user (requires step-up when 2FA is active).
   */
  router.delete('/share-tokens', async (req, res) => {
    const activeStore = req.twoFactorStore ?? store;
    const ctx = await requireStepUpSession(req, res, config, activeStore);
    if (!ctx) return;

    await activeStore.deleteAllShareTokensForUser(ctx.userId);
    res.status(200).json({ revokedAll: true });
  });

  /**
   * DELETE /api/auth/share-tokens/:id
   * Revokes a single personal share token owned by the signed-in user (requires step-up when 2FA is active).
   */
  router.delete('/share-tokens/:id', async (req, res) => {
    const activeStore = req.twoFactorStore ?? store;
    const ctx = await requireStepUpSession(req, res, config, activeStore);
    if (!ctx) return;

    const removed = await activeStore.deleteShareTokenForUser(ctx.userId, req.params.id);
    if (!removed) {
      res.status(404).json({ error: 'Share token not found.' });
      return;
    }
    res.status(200).json({ removed: true });
  });

  router.use('/2fa', createTwoFactorRouter(config, store));

  return router;
}
