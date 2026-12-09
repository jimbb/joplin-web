import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { encodeBase32 } from './totp.js';

export const PENDING_LOGIN_TTL_MS = 5 * 60 * 1000;
export const PENDING_LOGIN_MAX_ATTEMPTS = 5;
export const STEP_UP_TTL_MS = 5 * 60 * 1000;
export const TRUSTED_DEVICE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const REMEMBER_ME_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SETUP_TTL_MS = 10 * 60 * 1000;
export const WEBAUTHN_CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const RECOVERY_CODE_COUNT = 10;
export const LOCKOUT_THRESHOLD = 5;
export const LOCKOUT_BASE_MS = 60 * 1000;
export const LOCKOUT_MAX_MS = 60 * 60 * 1000;

const MAX_PENDING_LOGINS = 1000;
const MAX_TRUSTED_DEVICES = 50;
export const MAX_REMEMBER_ENTRIES_PER_USER = 20;
export const MAX_SHARE_TOKENS_PER_USER = 10;
export const SHARE_TOKEN_PREFIX = 'jw_';
export const SHARE_TOKEN_TOUCH_THROTTLE_MS = 60 * 1000;
const SESSIONS_FILE = 'sessions.json';
const REMEMBER_FILE = 'remember.json';
const SHARE_TOKENS_FILE = 'share-tokens.json';
const REMEMBER_ID_BYTES = 16;
const REMEMBER_KEY_BYTES = 32;
const SHARE_TOKEN_BYTES = 32;
const SHARE_TOKEN_HKDF_INFO = 'joplin-web:share-token:v1';
const REMEMBER_IV_BYTES = 12;
const REMEMBER_TAG_BYTES = 16;

export type TwoFactorMethod = 'passkey' | 'totp' | 'recovery';

export interface StoredPasskey {
  credentialID: string;
  publicKey: string;
  counter: number;
  transports?: string[];
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface StoredTotp {
  secret: string;
  createdAt: number;
  lastUsedStep: number | null;
}

export interface StoredRecoveryCode {
  hash: string;
  usedAt: number | null;
}

export interface StoredTrustedDevice {
  id: string;
  tokenHash: string;
  label: string;
  createdAt: number;
  lastUsedAt: number;
  expiresAt: number;
}

export interface UserTwoFactorRecord {
  version: 1;
  userId: string;
  totp: StoredTotp | null;
  passkeys: StoredPasskey[];
  recoverySalt: string | null;
  recoveryCodes: StoredRecoveryCode[];
  trustedDevices: StoredTrustedDevice[];
  failedAttempts: number;
  lockedUntil: number | null;
}

export interface WebAuthnChallengeRecord {
  challenge: string;
  expectedOrigin: string;
  expectedRPID: string;
  expiresAt: number;
  kind: 'register' | 'authenticate' | 'step-up';
}

export interface EncryptedCredentials {
  iv: string;
  ciphertext: string;
  tag: string;
}

export interface StoredRememberEntry extends EncryptedCredentials {
  idHash: string;
  userId: string;
  email: string;
  createdAt: number;
  expiresAt: number;
  userAgent: string;
  lastUsedAt: number;
}

export interface StoredShareToken extends EncryptedCredentials {
  id: string;
  tokenHash: string;
  userId: string;
  email: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface PendingRememberMe {
  entry: StoredRememberEntry;
  cookieValue: string;
}

export interface PendingLogin {
  tokenHash: string;
  joplinSessionId: string;
  userId: string;
  email: string;
  attempts: number;
  maxAttempts: number;
  createdAt: number;
  expiresAt: number;
  consumed: boolean;
  inFlight: boolean;
  pendingTotpSecret: string | null;
  webAuthnChallenge: WebAuthnChallengeRecord | null;
  rememberMe: PendingRememberMe | null;
}

export interface SessionRecord {
  userId: string;
  email?: string;
  createdAt: number;
  twoFactorPassed: boolean;
  lastSecondFactorAt: number | null;
  lastAccessedAt: number;
}

/**
 * Hashes a bearer/cookie token with SHA-256 so raw tokens are never stored on disk.
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function rememberAad(idHash: string, userId: string): Buffer {
  return Buffer.from(`${idHash}:${userId}`, 'utf8');
}

function shareTokenAad(id: string, tokenHash: string, userId: string): Buffer {
  return Buffer.from(`share-token:${id}:${tokenHash}:${userId}`, 'utf8');
}

/**
 * Encrypts `{ email, password }` with AES-256-GCM under a 32-byte key and bound AAD.
 * Shared by remember-me entries and personal share tokens so the server alone cannot decrypt them.
 */
export function encryptCredentials(
  creds: { email: string; password: string },
  key: Buffer,
  aad: Buffer
): EncryptedCredentials {
  if (key.length !== REMEMBER_KEY_BYTES) {
    throw new Error('Encryption key must be 32 bytes');
  }
  const iv = randomBytes(REMEMBER_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const plaintext = JSON.stringify({ email: creds.email, password: creds.password });
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
    tag: tag.toString('base64url'),
  };
}

/**
 * Decrypts an AES-256-GCM credential envelope with the caller-provided 32-byte key and AAD.
 * Returns null if the key, IV, tag, AAD, or ciphertext is invalid.
 */
export function decryptCredentials(
  encrypted: EncryptedCredentials,
  key: Buffer,
  aad: Buffer
): { email: string; password: string } | null {
  if (key.length !== REMEMBER_KEY_BYTES) return null;
  try {
    const iv = Buffer.from(encrypted.iv, 'base64url');
    const tag = Buffer.from(encrypted.tag, 'base64url');
    const ciphertext = Buffer.from(encrypted.ciphertext, 'base64url');
    if (iv.length !== REMEMBER_IV_BYTES || tag.length !== REMEMBER_TAG_BYTES) return null;

    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(plaintext) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const { email, password } = parsed as { email?: unknown; password?: unknown };
    if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) return null;
    return { email, password };
  } catch {
    return null;
  }
}

/**
 * Quick prefix check used by session auth middleware so `jw_...` share tokens are rejected
 * immediately without ever being forwarded to Joplin Server.
 */
export function isShareTokenLike(token: string): boolean {
  return token.startsWith(SHARE_TOKEN_PREFIX) && token.length >= 20;
}

function deriveShareTokenKey(rawBytes: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', rawBytes, Buffer.alloc(0), SHARE_TOKEN_HKDF_INFO, REMEMBER_KEY_BYTES));
}

/**
 * Parses a personal share token of the form `jw_<base64url(32 bytes)>` into its SHA-256 lookup hash
 * and domain-separated 32-byte AES-256-GCM key. Returns null for any malformed token.
 */
export function parseShareToken(raw: string): { tokenHash: string; key: Buffer } | null {
  if (!raw || raw.length !== SHARE_TOKEN_PREFIX.length + 43 || !raw.startsWith(SHARE_TOKEN_PREFIX)) {
    return null;
  }
  const encoded = raw.slice(SHARE_TOKEN_PREFIX.length);
  if (!/^[A-Za-z0-9_-]{43}$/.test(encoded)) return null;
  const rawBytes = Buffer.from(encoded, 'base64url');
  if (rawBytes.length !== SHARE_TOKEN_BYTES || rawBytes.toString('base64url') !== encoded) {
    return null;
  }
  return {
    tokenHash: hashToken(raw),
    key: deriveShareTokenKey(rawBytes),
  };
}

/**
 * Generates a personal share token (`jw_` + 32 random bytes base64url) and encrypts the user's
 * Joplin credentials under a key derived from the token itself. The raw token is returned once
 * and never stored on disk.
 */
export function prepareShareTokenEntry(input: {
  userId: string;
  email: string;
  password: string;
  name: string;
  now?: number;
}): { token: string; entry: StoredShareToken } {
  const now = input.now ?? Date.now();
  const id = randomBytes(REMEMBER_ID_BYTES).toString('hex');
  const rawBytes = randomBytes(SHARE_TOKEN_BYTES);
  const token = `${SHARE_TOKEN_PREFIX}${rawBytes.toString('base64url')}`;
  const tokenHash = hashToken(token);
  const key = deriveShareTokenKey(rawBytes);
  const encrypted = encryptCredentials(
    { email: input.email, password: input.password },
    key,
    shareTokenAad(id, tokenHash, input.userId)
  );
  return {
    token,
    entry: {
      id,
      tokenHash,
      userId: input.userId,
      email: input.email,
      name: input.name,
      ...encrypted,
      createdAt: now,
      lastUsedAt: null,
    },
  };
}

/**
 * Decrypts a persisted share token entry using the key derived from the caller's Bearer token.
 */
export function decryptShareTokenEntry(
  entry: StoredShareToken,
  key: Buffer
): { email: string; password: string } | null {
  return decryptCredentials(entry, key, shareTokenAad(entry.id, entry.tokenHash, entry.userId));
}

/**
 * Parses a remember-me cookie of the form `base64url(id).base64url(K)` where `id` is 16 bytes
 * and `K` is 32 bytes. Returns null for any malformed value.
 */
export function parseRememberCookie(raw: string): { id: Buffer; idHash: string; key: Buffer } | null {
  if (!raw || raw.length > 256) return null;
  const parts = raw.split('.');
  if (parts.length !== 2) return null;
  const [idPart, keyPart] = parts;
  if (!/^[A-Za-z0-9_-]{22}$/.test(idPart) || !/^[A-Za-z0-9_-]{43}$/.test(keyPart)) {
    return null;
  }
  const id = Buffer.from(idPart, 'base64url');
  const key = Buffer.from(keyPart, 'base64url');
  if (
    id.length !== REMEMBER_ID_BYTES ||
    key.length !== REMEMBER_KEY_BYTES ||
    id.toString('base64url') !== idPart ||
    key.toString('base64url') !== keyPart
  ) {
    return null;
  }
  const idHash = createHash('sha256').update(id).digest('hex');
  return { id, idHash, key };
}

/**
 * Generates a split-key remember-me entry in memory: random 16-byte id + 32-byte key K,
 * AES-256-GCM encrypted `{ email, password }` bound to `idHash + userId` via AAD.
 * The key K lives only in `cookieValue` and is never persisted on disk.
 */
export function prepareRememberEntry(input: {
  userId: string;
  email: string;
  password: string;
  userAgent: string | undefined;
  now?: number;
}): PendingRememberMe {
  const now = input.now ?? Date.now();
  const id = randomBytes(REMEMBER_ID_BYTES);
  const key = randomBytes(REMEMBER_KEY_BYTES);
  const idHash = createHash('sha256').update(id).digest('hex');
  const encrypted = encryptCredentials(
    { email: input.email, password: input.password },
    key,
    rememberAad(idHash, input.userId)
  );

  const entry: StoredRememberEntry = {
    idHash,
    userId: input.userId,
    email: input.email,
    ...encrypted,
    createdAt: now,
    expiresAt: now + REMEMBER_ME_TTL_MS,
    userAgent: summarizeUserAgent(input.userAgent),
    lastUsedAt: now,
  };

  return {
    entry,
    cookieValue: `${id.toString('base64url')}.${key.toString('base64url')}`,
  };
}

/**
 * Decrypts a persisted remember-me entry using the key K carried in the browser cookie.
 * Returns null if the key, IV, tag, AAD, or ciphertext is invalid.
 */
export function decryptRememberEntry(
  entry: StoredRememberEntry,
  key: Buffer
): { email: string; password: string } | null {
  return decryptCredentials(entry, key, rememberAad(entry.idHash, entry.userId));
}

/**
 * Derives the filesystem-safe ownerKey for a Joplin user id.
 * Uses the userId directly when it consists solely of safe filename characters; otherwise SHA-256.
 */
export function ownerKeyForUser(userId: string): string {
  if (!userId) throw new Error('userId is required');
  if (/^[A-Za-z0-9_-]{1,128}$/.test(userId)) return userId;
  return createHash('sha256').update(userId).digest('hex');
}

function emptyUserRecord(userId: string): UserTwoFactorRecord {
  return {
    version: 1,
    userId,
    totp: null,
    passkeys: [],
    recoverySalt: null,
    recoveryCodes: [],
    trustedDevices: [],
    failedAttempts: 0,
    lockedUntil: null,
  };
}

function authDirPath(cacheDir: string): string {
  return path.resolve(cacheDir, 'auth');
}

function userFilePath(cacheDir: string, userId: string): string {
  const dir = authDirPath(cacheDir);
  const ownerKey = ownerKeyForUser(userId);
  const resolved = path.resolve(dir, `${ownerKey}.json`);
  if (path.dirname(resolved) !== dir) {
    throw new Error('Invalid ownerKey path');
  }
  return resolved;
}

/**
 * Atomically writes a JSON file with mode 0600 (temp file in same directory + chmod + rename).
 */
export function atomicWriteJson(filePath: string, value: unknown): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(value, null, 2), { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function normalizeRecoveryCode(code: string): string {
  return code.trim().replace(/[-\s]/g, '').toUpperCase();
}

function hashRecoveryCode(salt: string, normalizedCode: string): string {
  return createHash('sha256').update(`${salt}:${normalizedCode}`).digest('hex');
}

/**
 * Generates 10 high-entropy recovery codes (80 bits each, formatted XXXX-XXXX-XXXX-XXXX)
 * along with a random per-user salt and salted SHA-256 hashes.
 */
export function generateRecoveryCodes(): {
  plaintextCodes: string[];
  salt: string;
  hashedCodes: StoredRecoveryCode[];
} {
  const salt = randomBytes(16).toString('hex');
  const plaintextCodes: string[] = [];
  const hashedCodes: StoredRecoveryCode[] = [];
  for (let i = 0; i < RECOVERY_CODE_COUNT; i++) {
    const raw = encodeBase32(randomBytes(10)); // 16 Base32 chars = 80 bits
    const formatted = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
    plaintextCodes.push(formatted);
    hashedCodes.push({ hash: hashRecoveryCode(salt, raw), usedAt: null });
  }
  return { plaintextCodes, salt, hashedCodes };
}

/**
 * Summarizes a User-Agent header into a concise non-sensitive device label.
 */
export function summarizeUserAgent(userAgent: string | undefined): string {
  if (!userAgent) return 'Unknown device';
  const ua = userAgent.slice(0, 512);
  let browser = 'Browser';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Chrome\//i.test(ua) && !/Chromium\//i.test(ua)) browser = 'Chrome';
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';

  let os = '';
  if (/iPhone|iPad/i.test(ua)) os = 'iOS';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Linux/i.test(ua)) os = 'Linux';

  return os ? `${browser} on ${os}` : browser;
}

/**
 * Lists the enrolled authentication methods available for a user record.
 */
export function getEnrolledMethods(record: UserTwoFactorRecord): TwoFactorMethod[] {
  const methods: TwoFactorMethod[] = [];
  if (record.passkeys.length > 0) methods.push('passkey');
  if (record.totp) methods.push('totp');
  if (record.recoveryCodes.some((c) => c.usedAt === null)) methods.push('recovery');
  return methods;
}

/**
 * Whether the user has at least one primary 2FA factor (TOTP or passkey) enrolled.
 */
export function hasPrimaryFactor(record: UserTwoFactorRecord): boolean {
  return Boolean(record.totp) || record.passkeys.length > 0;
}

/**
 * Returns remaining lockout duration in whole seconds (minimum 1) if `record` is currently locked,
 * or `null` if no active lock applies at `now`.
 */
export function getLockoutRetryAfterSeconds(record: UserTwoFactorRecord, now = Date.now()): number | null {
  if (record.lockedUntil === null || record.lockedUntil <= now) {
    return null;
  }
  return Math.max(1, Math.ceil((record.lockedUntil - now) / 1000));
}

/**
 * Increments `record.failedAttempts` after a failed second-factor verification and applies
 * exponential backoff (`1, 2, 4, ...` minutes up to `60` minutes) once `LOCKOUT_THRESHOLD`
 * consecutive failures are reached. Returns the applied lock duration in seconds, or `null`.
 */
export function recordFailedSecondFactor(record: UserTwoFactorRecord, now = Date.now()): number | null {
  // A quiet period after a lock expired starts a new count, so one stray failure much later doesn't
  // jump straight back to the longest lock
  if (record.lockedUntil !== null && now - record.lockedUntil >= LOCKOUT_MAX_MS) record.failedAttempts = 0;
  const nextAttempts = record.failedAttempts + 1;
  record.failedAttempts = nextAttempts;
  if (nextAttempts >= LOCKOUT_THRESHOLD) {
    const exponent = Math.min(nextAttempts - LOCKOUT_THRESHOLD, 10);
    const lockMs = Math.min(LOCKOUT_MAX_MS, LOCKOUT_BASE_MS * 2 ** exponent);
    record.lockedUntil = now + lockMs;
    return Math.max(1, Math.ceil(lockMs / 1000));
  }
  record.lockedUntil = null;
  return null;
}

/**
 * Clears consecutive second-factor failure tracking after a successful second-factor check.
 */
export function clearFailedSecondFactor(record: UserTwoFactorRecord): void {
  record.failedAttempts = 0;
  record.lockedUntil = null;
}

function validateUserRecord(raw: unknown, expectedUserId: string): UserTwoFactorRecord {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid 2FA record: expected object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 || typeof obj.userId !== 'string' || obj.userId !== expectedUserId) {
    throw new Error('Invalid 2FA record version or userId');
  }
  if (!Array.isArray(obj.passkeys) || !Array.isArray(obj.recoveryCodes) || !Array.isArray(obj.trustedDevices)) {
    throw new Error('Invalid 2FA record lists');
  }
  const failedAttempts = obj.failedAttempts === undefined ? 0 : obj.failedAttempts;
  if (typeof failedAttempts !== 'number' || !Number.isInteger(failedAttempts) || failedAttempts < 0) {
    throw new Error('Invalid 2FA record failedAttempts');
  }
  const lockedUntil = obj.lockedUntil === undefined ? null : obj.lockedUntil;
  if (
    lockedUntil !== null &&
    (typeof lockedUntil !== 'number' || !Number.isFinite(lockedUntil) || lockedUntil < 0)
  ) {
    throw new Error('Invalid 2FA record lockedUntil');
  }
  return {
    version: 1,
    userId: obj.userId,
    totp: (obj.totp as StoredTotp | null) ?? null,
    passkeys: obj.passkeys as StoredPasskey[],
    recoverySalt: (obj.recoverySalt as string | null) ?? null,
    recoveryCodes: obj.recoveryCodes as StoredRecoveryCode[],
    trustedDevices: obj.trustedDevices as StoredTrustedDevice[],
    failedAttempts,
    lockedUntil,
  };
}

export class ShareTokenLimitError extends Error {
  constructor() {
    super(`Maximum of ${MAX_SHARE_TOKENS_PER_USER} share tokens reached. Revoke an unused token first.`);
    this.name = 'ShareTokenLimitError';
  }
}

export class ShareTokenCreateAbortedError extends Error {
  public readonly status: number;
  public readonly details?: Record<string, unknown>;

  constructor(message: string, status: number, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ShareTokenCreateAbortedError';
    this.status = status;
    this.details = details;
  }
}

/**
 * Manages persistent 2FA enrollments, session bindings, pending logins, and ephemeral challenges.
 */
export class TwoFactorStore {
  private readonly cacheDir: string | null;
  private readonly userLocks = new Map<string, Promise<unknown>>();
  private rememberLock: Promise<unknown> = Promise.resolve();
  private shareTokenLock: Promise<unknown> = Promise.resolve();
  private readonly shareTokenLastUsed = new Map<string, number>();
  private readonly shareTokenRevocationGen = new Map<string, number>();
  private readonly pendingLogins = new Map<string, PendingLogin>();
  private readonly inMemorySessions = new Map<string, SessionRecord>();
  private sessionsLoaded = false;
  // In-memory only (never persisted to sessions.json) so active sessions can be cleaned up upstream and from caches
  private readonly sessionTokensByHash = new Map<string, string>();
  private readonly pendingTotpSetups = new Map<string, { secret: string; expiresAt: number }>();
  private readonly sessionChallenges = new Map<string, WebAuthnChallengeRecord>();

  /** Called after every recorded (fully signed-in) session, e.g. to share the user's note cache */
  private readonly onSessionRecorded?: (sessionId: string, userId: string) => void;
  /** Called after one or more share tokens are revoked so cached upstream sessions can be dropped */
  private readonly onShareTokensRevoked?: (tokenHashes: string[]) => Promise<void> | void;

  constructor(
    cacheDir: string | null,
    onSessionRecorded?: (sessionId: string, userId: string) => void,
    onShareTokensRevoked?: (tokenHashes: string[]) => Promise<void> | void
  ) {
    this.cacheDir = cacheDir;
    this.onSessionRecorded = onSessionRecorded;
    this.onShareTokensRevoked = onShareTokensRevoked;
  }

  /**
   * Ensures `CACHE_DIR/auth` exists with mode 0700 when persistence is configured.
   */
  public ensureAuthDir(): void {
    if (!this.cacheDir) return;
    const dir = authDirPath(this.cacheDir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }

  /**
   * Serializes read-modify-write sequences for a single user so concurrent requests cannot race.
   */
  public async withUserLock<T>(userId: string, fn: () => Promise<T> | T): Promise<T> {
    const key = ownerKeyForUser(userId);
    const prev = this.userLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prev.then(() => gate);
    this.userLocks.set(key, chain);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.userLocks.get(key) === chain) {
        this.userLocks.delete(key);
      }
    }
  }

  /**
   * Reads a user's 2FA record from disk. Returns an empty record if the file does not exist;
   * throws (fails closed) if the file exists but is unreadable or malformed.
   */
  public getUserRecord(userId: string): UserTwoFactorRecord {
    if (!this.cacheDir) return emptyUserRecord(userId);
    const filePath = userFilePath(this.cacheDir, userId);
    let text: string;
    try {
      text = readFileSync(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return emptyUserRecord(userId);
      }
      throw err;
    }
    const parsed = JSON.parse(text) as unknown;
    return validateUserRecord(parsed, userId);
  }

  /**
   * Persists a user's 2FA record atomically with mode 0600, pruning expired trusted devices.
   */
  public saveUserRecord(record: UserTwoFactorRecord, now = Date.now()): void {
    if (!this.cacheDir) {
      throw new Error('CACHE_DIR must be configured to persist two-factor authentication state');
    }
    const pruned: UserTwoFactorRecord = {
      ...record,
      trustedDevices: record.trustedDevices
        .filter((d) => d.expiresAt > now)
        .slice(-MAX_TRUSTED_DEVICES),
    };
    atomicWriteJson(userFilePath(this.cacheDir, record.userId), pruned);
  }

  /**
   * Verifies and consumes a single-use recovery code against an already-loaded user record inside
   * `withUserLock` (mutates `record.recoveryCodes` in memory on match without persisting).
   */
  public verifyAndConsumeRecoveryCodeLocked(
    record: UserTwoFactorRecord,
    inputCode: string,
    now = Date.now()
  ): { valid: boolean; remaining: number } {
    if (!record.recoverySalt || record.recoveryCodes.length === 0) {
      return { valid: false, remaining: 0 };
    }
    const normalized = normalizeRecoveryCode(inputCode);
    if (!/^[A-Z2-7]{16}$/.test(normalized)) {
      const remaining = record.recoveryCodes.filter((c) => c.usedAt === null).length;
      return { valid: false, remaining };
    }
    const candidateBuf = Buffer.from(hashRecoveryCode(record.recoverySalt, normalized), 'hex');
    let matchedIndex = -1;
    for (let i = 0; i < record.recoveryCodes.length; i++) {
      const entry = record.recoveryCodes[i];
      if (entry.usedAt !== null) continue;
      const storedBuf = Buffer.from(entry.hash, 'hex');
      if (storedBuf.length === candidateBuf.length && timingSafeEqual(storedBuf, candidateBuf)) {
        matchedIndex = i;
      }
    }
    if (matchedIndex === -1) {
      const remaining = record.recoveryCodes.filter((c) => c.usedAt === null).length;
      return { valid: false, remaining };
    }
    record.recoveryCodes[matchedIndex] = {
      ...record.recoveryCodes[matchedIndex],
      usedAt: now,
    };
    const remaining = record.recoveryCodes.filter((c) => c.usedAt === null).length;
    return { valid: true, remaining };
  }

  /**
   * Verifies and consumes a single-use recovery code for the given user.
   */
  public async verifyAndConsumeRecoveryCode(
    userId: string,
    inputCode: string
  ): Promise<{ valid: boolean; remaining: number }> {
    return this.withUserLock(userId, () => {
      const now = Date.now();
      const record = this.getUserRecord(userId);
      const outcome = this.verifyAndConsumeRecoveryCodeLocked(record, inputCode, now);
      if (outcome.valid) {
        this.saveUserRecord(record, now);
      }
      return outcome;
    });
  }

  /**
   * Creates and persists a new 30-day trusted device token for the user.
   */
  public async createTrustedDevice(
    userId: string,
    userAgent: string | undefined,
    now = Date.now()
  ): Promise<{ token: string; device: StoredTrustedDevice }> {
    return this.withUserLock(userId, () => {
      const record = this.getUserRecord(userId);
      const token = randomBytes(32).toString('base64url');
      const device: StoredTrustedDevice = {
        id: randomBytes(16).toString('hex'),
        tokenHash: hashToken(token),
        label: summarizeUserAgent(userAgent),
        createdAt: now,
        lastUsedAt: now,
        expiresAt: now + TRUSTED_DEVICE_TTL_MS,
      };
      record.trustedDevices = [...record.trustedDevices.filter((d) => d.expiresAt > now), device].slice(
        -MAX_TRUSTED_DEVICES
      );
      this.saveUserRecord(record, now);
      return { token, device };
    });
  }

  /**
   * Checks a trusted-device token against an already-loaded record inside `withUserLock`.
   * Mutates `record.trustedDevices` in place and returns `dirty: true` when persistence is needed.
   */
  public verifyTrustedDeviceLocked(
    record: UserTwoFactorRecord,
    token: string,
    now = Date.now()
  ): { matchedId: string | null; dirty: boolean } {
    if (!token || token.length > 256 || record.trustedDevices.length === 0) {
      return { matchedId: null, dirty: false };
    }

    const candidateBuf = Buffer.from(hashToken(token), 'hex');
    const active = record.trustedDevices.filter((d) => d.expiresAt > now);
    const prunedExpired = active.length !== record.trustedDevices.length;

    let matchedIndex = -1;
    for (let i = 0; i < active.length; i++) {
      const storedBuf = Buffer.from(active[i].tokenHash, 'hex');
      if (storedBuf.length === candidateBuf.length && timingSafeEqual(storedBuf, candidateBuf)) {
        matchedIndex = i;
      }
    }

    if (matchedIndex === -1) {
      if (prunedExpired) {
        record.trustedDevices = active;
        return { matchedId: null, dirty: true };
      }
      return { matchedId: null, dirty: false };
    }

    active[matchedIndex] = { ...active[matchedIndex], lastUsedAt: now };
    record.trustedDevices = active;
    return { matchedId: active[matchedIndex].id, dirty: true };
  }

  /**
   * Checks whether a trusted-device cookie token is valid and non-expired for the user.
   * Updates lastUsedAt on match.
   */
  public async verifyTrustedDevice(
    userId: string,
    token: string,
    now = Date.now()
  ): Promise<string | null> {
    if (!token || token.length > 256) return null;
    return this.withUserLock(userId, () => {
      const record = this.getUserRecord(userId);
      const { matchedId, dirty } = this.verifyTrustedDeviceLocked(record, token, now);
      if (dirty) {
        this.saveUserRecord(record, now);
      }
      return matchedId;
    });
  }

  /**
   * Finds which trusted device id matches the provided cookie token without mutating state.
   */
  public findMatchingTrustedDeviceId(record: UserTwoFactorRecord, token: string | undefined): string | null {
    if (!token || record.trustedDevices.length === 0) return null;
    const now = Date.now();
    const candidateBuf = Buffer.from(hashToken(token), 'hex');
    let matchedId: string | null = null;
    for (const device of record.trustedDevices) {
      if (device.expiresAt <= now) continue;
      const storedBuf = Buffer.from(device.tokenHash, 'hex');
      if (storedBuf.length === candidateBuf.length && timingSafeEqual(storedBuf, candidateBuf)) {
        matchedId = device.id;
      }
    }
    return matchedId;
  }

  // ---------------------------------------------------------------------------
  // Pending Login Management (5 min TTL, 5 attempts max, single use)
  // ---------------------------------------------------------------------------

  /**
   * Creates a pending login holding the Joplin Server session server-side until 2FA completes.
   * Returns the raw pending token to set in the httpOnly pending cookie, plus any evicted
   * Joplin session ids that callers should end upstream.
   */
  public createPendingLogin(input: {
    joplinSessionId: string;
    userId: string;
    email: string;
    rememberMe?: PendingRememberMe | null;
    now?: number;
  }): { token: string; pending: PendingLogin; evictedSessions: string[] } {
    const now = input.now ?? Date.now();
    const evictedSessions = this.pruneExpiredPendingLogins(now);

    while (this.pendingLogins.size >= MAX_PENDING_LOGINS) {
      const oldestKey = this.pendingLogins.keys().next().value;
      if (!oldestKey) break;
      const evicted = this.pendingLogins.get(oldestKey);
      this.pendingLogins.delete(oldestKey);
      if (evicted && !evicted.consumed) evictedSessions.push(evicted.joplinSessionId);
    }

    const token = randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    const pending: PendingLogin = {
      tokenHash,
      joplinSessionId: input.joplinSessionId,
      userId: input.userId,
      email: input.email,
      attempts: 0,
      maxAttempts: PENDING_LOGIN_MAX_ATTEMPTS,
      createdAt: now,
      expiresAt: now + PENDING_LOGIN_TTL_MS,
      consumed: false,
      inFlight: false,
      pendingTotpSecret: null,
      webAuthnChallenge: null,
      rememberMe: input.rememberMe ?? null,
    };
    this.pendingLogins.set(tokenHash, pending);
    return { token, pending, evictedSessions };
  }

  public getPendingLogin(rawToken: string): PendingLogin | null {
    if (!rawToken || rawToken.length > 256) return null;
    return this.pendingLogins.get(hashToken(rawToken)) ?? null;
  }

  public deletePendingLogin(rawToken: string): PendingLogin | null {
    if (!rawToken) return null;
    const key = hashToken(rawToken);
    const existing = this.pendingLogins.get(key) ?? null;
    if (existing) {
      existing.consumed = true;
      this.pendingLogins.delete(key);
    }
    return existing;
  }

  public deletePendingByHash(tokenHash: string): void {
    const existing = this.pendingLogins.get(tokenHash);
    if (existing) {
      existing.consumed = true;
      this.pendingLogins.delete(tokenHash);
    }
  }

  public pruneExpiredPendingLogins(now = Date.now()): string[] {
    const expiredSessions: string[] = [];
    for (const [key, entry] of this.pendingLogins) {
      if (entry.expiresAt <= now) {
        this.pendingLogins.delete(key);
        if (!entry.consumed) expiredSessions.push(entry.joplinSessionId);
      }
    }
    return expiredSessions;
  }

  // ---------------------------------------------------------------------------
  // Session Registry (persisted under CACHE_DIR/auth/sessions.json)
  // ---------------------------------------------------------------------------

  private sessionsFilePath(): string | null {
    return this.cacheDir ? path.join(authDirPath(this.cacheDir), SESSIONS_FILE) : null;
  }

  /**
   * Hydrates `inMemorySessions` from `sessions.json` once per store instance so hot-path session
   * lookups never perform synchronous disk reads on every HTTP request.
   */
  private ensureSessionsLoaded(): void {
    if (this.sessionsLoaded) return;
    this.sessionsLoaded = true;
    const filePath = this.sessionsFilePath();
    if (!filePath) return;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const obj = parsed as Record<string, unknown>;
      for (const hash of Object.keys(obj)) {
        const rec = obj[hash] as SessionRecord | undefined;
        if (
          rec &&
          typeof rec === 'object' &&
          typeof rec.userId === 'string' &&
          typeof rec.twoFactorPassed === 'boolean' &&
          typeof rec.lastAccessedAt === 'number'
        ) {
          this.inMemorySessions.set(hash, rec);
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        console.error('[TwoFactorStore] Failed to read sessions registry:', err);
      }
    }
  }

  private persistSessions(now = Date.now()): void {
    const filePath = this.sessionsFilePath();
    if (!filePath) return;
    const pruned: Record<string, SessionRecord> = Object.create(null);
    for (const [hash, rec] of this.inMemorySessions) {
      if (rec && typeof rec.userId === 'string' && now - rec.lastAccessedAt <= TRUSTED_DEVICE_TTL_MS) {
        pruned[hash] = rec;
      } else {
        this.inMemorySessions.delete(hash);
        this.sessionTokensByHash.delete(hash);
        this.pendingTotpSetups.delete(hash);
        this.sessionChallenges.delete(hash);
      }
    }
    atomicWriteJson(filePath, pruned);
  }

  /**
   * Records a full Joplin Web session (after login or 2FA promotion).
   */
  public recordSession(
    sessionId: string,
    info: { userId: string; email?: string; twoFactorPassed: boolean; lastSecondFactorAt: number | null },
    now = Date.now()
  ): void {
    this.ensureSessionsLoaded();
    const sessionHash = hashToken(sessionId);
    const record: SessionRecord = {
      userId: info.userId,
      email: info.email,
      createdAt: now,
      twoFactorPassed: info.twoFactorPassed,
      lastSecondFactorAt: info.lastSecondFactorAt,
      lastAccessedAt: now,
    };
    this.inMemorySessions.set(sessionHash, record);
    this.sessionTokensByHash.set(sessionHash, sessionId);
    if (this.cacheDir) {
      this.persistSessions(now);
    }
    this.onSessionRecorded?.(sessionId, info.userId);
  }

  /**
   * Retrieves a recorded session by raw Joplin sessionId from in-memory cache.
   */
  public getSession(sessionId: string): SessionRecord | null {
    this.ensureSessionsLoaded();
    const sessionHash = hashToken(sessionId);
    const mem = this.inMemorySessions.get(sessionHash) ?? null;
    if (mem) {
      this.sessionTokensByHash.set(sessionHash, sessionId);
    }
    return mem;
  }

  /**
   * Updates the lastSecondFactorAt timestamp for step-up authentication (and marks twoFactorPassed).
   */
  public touchStepUp(sessionId: string, now = Date.now()): number {
    this.ensureSessionsLoaded();
    const sessionHash = hashToken(sessionId);
    const existing = this.inMemorySessions.get(sessionHash);
    if (existing) {
      const updated = { ...existing, twoFactorPassed: true, lastSecondFactorAt: now, lastAccessedAt: now };
      this.inMemorySessions.set(sessionHash, updated);
      this.sessionTokensByHash.set(sessionHash, sessionId);
      if (this.cacheDir) {
        this.persistSessions(now);
      }
    }
    return now + STEP_UP_TTL_MS;
  }

  /**
   * Drops a session from the registry and clears its ephemeral setup/challenge state.
   */
  public removeSession(sessionId: string): void {
    this.ensureSessionsLoaded();
    const sessionHash = hashToken(sessionId);
    const existed = this.inMemorySessions.delete(sessionHash);
    this.sessionTokensByHash.delete(sessionHash);
    this.pendingTotpSetups.delete(sessionHash);
    this.sessionChallenges.delete(sessionHash);
    if (existed && this.cacheDir) {
      this.persistSessions();
    }
  }

  /**
   * Revokes all recorded sessions for `userId` except `keepSessionId` (called when enrolling the
   * user's first factor so sessions predating enrollment cannot survive it). Returns raw tokens
   * known in memory so callers can drop validation/note caches and end upstream sessions.
   */
  public revokeOtherSessionsForUser(userId: string, keepSessionId: string): string[] {
    this.ensureSessionsLoaded();
    const keepHash = hashToken(keepSessionId);
    const revokedHashes = new Set<string>();

    for (const [hash, rec] of this.inMemorySessions) {
      if (hash !== keepHash && rec.userId === userId) {
        revokedHashes.add(hash);
        this.inMemorySessions.delete(hash);
      }
    }
    if (revokedHashes.size > 0 && this.cacheDir) {
      this.persistSessions();
    }

    const revokedTokens: string[] = [];
    for (const hash of revokedHashes) {
      this.pendingTotpSetups.delete(hash);
      this.sessionChallenges.delete(hash);
      const rawToken = this.sessionTokensByHash.get(hash);
      this.sessionTokensByHash.delete(hash);
      if (rawToken) {
        revokedTokens.push(rawToken);
      }
    }
    return revokedTokens;
  }

  // ---------------------------------------------------------------------------
  // Remember-Me Persistent Sign-In Store (CACHE_DIR/auth/remember.json)
  // ---------------------------------------------------------------------------

  private rememberFilePath(): string | null {
    return this.cacheDir ? path.join(authDirPath(this.cacheDir), REMEMBER_FILE) : null;
  }

  private async withRememberLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const prev = this.rememberLock;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prev.then(() => gate);
    this.rememberLock = chain;
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private readRememberEntries(): Record<string, StoredRememberEntry> {
    const filePath = this.rememberFilePath();
    if (!filePath) return Object.create(null) as Record<string, StoredRememberEntry>;
    let text: string;
    try {
      text = readFileSync(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return Object.create(null) as Record<string, StoredRememberEntry>;
      }
      throw err;
    }
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid remember-me store: expected object');
    }
    const obj = parsed as Record<string, unknown>;
    const out: Record<string, StoredRememberEntry> = Object.create(null);
    for (const key of Object.keys(obj)) {
      const entry = obj[key] as Partial<StoredRememberEntry> | undefined;
      if (
        entry &&
        typeof entry === 'object' &&
        typeof entry.idHash === 'string' &&
        entry.idHash === key &&
        typeof entry.userId === 'string' &&
        typeof entry.email === 'string' &&
        typeof entry.iv === 'string' &&
        typeof entry.ciphertext === 'string' &&
        typeof entry.tag === 'string' &&
        typeof entry.createdAt === 'number' &&
        typeof entry.expiresAt === 'number' &&
        typeof entry.userAgent === 'string' &&
        typeof entry.lastUsedAt === 'number'
      ) {
        out[key] = entry as StoredRememberEntry;
      }
    }
    return out;
  }

  private writeRememberEntries(entries: Record<string, StoredRememberEntry>, now = Date.now()): void {
    const filePath = this.rememberFilePath();
    if (!filePath) {
      throw new Error('CACHE_DIR must be configured to persist remembered sign-ins');
    }
    this.ensureAuthDir();

    // Prune expired entries on write and group active entries by user to enforce per-user cap
    const byUser = new Map<string, StoredRememberEntry[]>();
    for (const hash of Object.keys(entries)) {
      const entry = entries[hash];
      if (!entry || entry.expiresAt <= now) continue;
      const list = byUser.get(entry.userId) ?? [];
      list.push(entry);
      byUser.set(entry.userId, list);
    }

    const pruned: Record<string, StoredRememberEntry> = Object.create(null);
    for (const list of byUser.values()) {
      list.sort((a, b) => a.createdAt - b.createdAt);
      const kept = list.slice(-MAX_REMEMBER_ENTRIES_PER_USER);
      for (const entry of kept) {
        pruned[entry.idHash] = entry;
      }
    }
    atomicWriteJson(filePath, pruned);
  }

  /**
   * Persists a pre-encrypted remember-me entry (e.g. promoted from a pending 2FA login).
   * Stamps a fixed 30-day expiry from `now`, prunes expired entries, and enforces the per-user cap.
   */
  public async savePreparedRememberEntry(
    entry: StoredRememberEntry,
    now = Date.now()
  ): Promise<StoredRememberEntry> {
    return this.withRememberLock(() => {
      const entries = this.readRememberEntries();
      const stamped: StoredRememberEntry = {
        ...entry,
        createdAt: now,
        expiresAt: now + REMEMBER_ME_TTL_MS,
        lastUsedAt: now,
      };
      entries[stamped.idHash] = stamped;
      this.writeRememberEntries(entries, now);
      return stamped;
    });
  }

  /**
   * Encrypts credentials under a fresh random split-key and persists the remember-me entry.
   */
  public async createRememberEntry(input: {
    userId: string;
    email: string;
    password: string;
    userAgent: string | undefined;
    now?: number;
  }): Promise<{ entry: StoredRememberEntry; cookieValue: string }> {
    const now = input.now ?? Date.now();
    const prepared = prepareRememberEntry({ ...input, now });
    const entry = await this.savePreparedRememberEntry(prepared.entry, now);
    return { entry, cookieValue: prepared.cookieValue };
  }

  /**
   * Looks up a persisted remember-me entry by `idHash` (without mutating state).
   */
  public getRememberEntry(idHash: string): StoredRememberEntry | null {
    if (!this.cacheDir || !/^[0-9a-f]{64}$/.test(idHash)) return null;
    const entries = this.readRememberEntries();
    return entries[idHash] ?? null;
  }

  /**
   * Lists active, non-expired remembered sign-ins for a user (most recently used first).
   */
  public listRememberEntriesForUser(userId: string, now = Date.now()): StoredRememberEntry[] {
    if (!this.cacheDir) return [];
    const entries = this.readRememberEntries();
    return Object.values(entries)
      .filter((entry) => entry.userId === userId && entry.expiresAt > now)
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  }

  /**
   * Updates `lastUsedAt` for an active remember-me entry without extending its fixed `expiresAt`.
   * Returns false if the entry was deleted or expired in the meantime.
   */
  public async touchRememberEntry(idHash: string, now = Date.now()): Promise<boolean> {
    if (!this.cacheDir) return false;
    return this.withRememberLock(() => {
      const entries = this.readRememberEntries();
      const existing = entries[idHash];
      if (!existing) return false;
      if (existing.expiresAt <= now) {
        delete entries[idHash];
        this.writeRememberEntries(entries, now);
        return false;
      }
      entries[idHash] = { ...existing, lastUsedAt: now };
      this.writeRememberEntries(entries, now);
      return true;
    });
  }

  /**
   * Deletes a single remember-me entry by `idHash`.
   */
  public async deleteRememberEntry(idHash: string): Promise<boolean> {
    if (!this.cacheDir || !/^[0-9a-f]{64}$/.test(idHash)) return false;
    return this.withRememberLock(() => {
      const entries = this.readRememberEntries();
      if (!(idHash in entries)) return false;
      delete entries[idHash];
      this.writeRememberEntries(entries);
      return true;
    });
  }

  /**
   * Deletes a single remember-me entry owned by `userId`.
   */
  public async deleteRememberEntryForUser(userId: string, idHash: string): Promise<boolean> {
    if (!this.cacheDir || !/^[0-9a-f]{64}$/.test(idHash)) return false;
    return this.withRememberLock(() => {
      const entries = this.readRememberEntries();
      const existing = entries[idHash];
      if (!existing || existing.userId !== userId) return false;
      delete entries[idHash];
      this.writeRememberEntries(entries);
      return true;
    });
  }

  /**
   * Deletes the remember-me entry corresponding to a raw cookie value (e.g. on logout),
   * verifying the key K against the stored entry before removing it.
   */
  public async deleteRememberEntryByCookie(rawCookie: string): Promise<boolean> {
    if (!this.cacheDir) return false;
    const parsed = parseRememberCookie(rawCookie);
    if (!parsed) return false;
    return this.withRememberLock(() => {
      const entries = this.readRememberEntries();
      const existing = entries[parsed.idHash];
      if (!existing) return false;
      const now = Date.now();
      if (existing.expiresAt > now && !decryptRememberEntry(existing, parsed.key)) {
        return false;
      }
      delete entries[parsed.idHash];
      this.writeRememberEntries(entries, now);
      return true;
    });
  }

  /**
   * Deletes all remember-me entries belonging to `userId`.
   */
  public async deleteAllRememberEntriesForUser(userId: string): Promise<number> {
    if (!this.cacheDir) return 0;
    return this.withRememberLock(() => {
      const entries = this.readRememberEntries();
      let removed = 0;
      for (const hash of Object.keys(entries)) {
        if (entries[hash].userId === userId) {
          delete entries[hash];
          removed += 1;
        }
      }
      if (removed > 0) {
        this.writeRememberEntries(entries);
      }
      return removed;
    });
  }

  // ---------------------------------------------------------------------------
  // Personal Share Token Store (CACHE_DIR/auth/share-tokens.json)
  // ---------------------------------------------------------------------------

  private shareTokensFilePath(): string | null {
    return this.cacheDir ? path.join(authDirPath(this.cacheDir), SHARE_TOKENS_FILE) : null;
  }

  private async withShareTokenLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const prev = this.shareTokenLock;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prev.then(() => gate);
    this.shareTokenLock = chain;
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private readShareTokens(): Record<string, StoredShareToken> {
    const filePath = this.shareTokensFilePath();
    if (!filePath) return Object.create(null) as Record<string, StoredShareToken>;
    let text: string;
    try {
      text = readFileSync(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return Object.create(null) as Record<string, StoredShareToken>;
      }
      throw err;
    }
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid share-tokens store: expected object');
    }
    const obj = parsed as Record<string, unknown>;
    const out: Record<string, StoredShareToken> = Object.create(null);
    for (const key of Object.keys(obj)) {
      const entry = obj[key] as Partial<StoredShareToken> | undefined;
      if (
        entry &&
        typeof entry === 'object' &&
        typeof entry.id === 'string' &&
        typeof entry.tokenHash === 'string' &&
        entry.tokenHash === key &&
        /^[0-9a-f]{64}$/.test(entry.tokenHash) &&
        typeof entry.userId === 'string' &&
        typeof entry.email === 'string' &&
        typeof entry.name === 'string' &&
        typeof entry.iv === 'string' &&
        typeof entry.ciphertext === 'string' &&
        typeof entry.tag === 'string' &&
        typeof entry.createdAt === 'number' &&
        (entry.lastUsedAt === null || typeof entry.lastUsedAt === 'number')
      ) {
        out[key] = entry as StoredShareToken;
      }
    }
    return out;
  }

  private writeShareTokens(entries: Record<string, StoredShareToken>): void {
    const filePath = this.shareTokensFilePath();
    if (!filePath) {
      throw new Error('CACHE_DIR must be configured to persist share tokens');
    }
    this.ensureAuthDir();
    atomicWriteJson(filePath, entries);
  }

  /**
   * Returns a per-user monotonic counter incremented on every revoke-all / factor-change wipe of
   * share tokens so in-flight creates that started before a revocation cannot land after it.
   */
  public getShareTokenRevocationGen(userId: string): number {
    return this.shareTokenRevocationGen.get(userId) ?? 0;
  }

  /**
   * Counts active share tokens for `userId` (used for early limit checks before verifying credentials).
   */
  public countShareTokensForUser(userId: string): number {
    if (!this.cacheDir) return 0;
    const entries = this.readShareTokens();
    let count = 0;
    for (const entry of Object.values(entries)) {
      if (entry.userId === userId) count += 1;
    }
    return count;
  }

  /**
   * Creates and persists a new personal share token (`jw_` + 32 random bytes base64url) whose
   * credentials are encrypted under a key derived from the token itself. Re-validates revocation
   * generation and caller-supplied session/step-up invariants inside the store lock right before
   * persisting so a concurrent revoke-all or factor change cannot leave a newly created token alive.
   */
  public async createShareToken(input: {
    userId: string;
    email: string;
    password: string;
    name: string;
    now?: number;
    expectedRevocationGen?: number;
    validateBeforeWrite?: () => void;
  }): Promise<{ token: string; entry: StoredShareToken }> {
    return this.withShareTokenLock(() => {
      if (
        input.expectedRevocationGen !== undefined &&
        this.getShareTokenRevocationGen(input.userId) !== input.expectedRevocationGen
      ) {
        throw new ShareTokenCreateAbortedError(
          'Security settings changed while creating the share token. Please try again.',
          409
        );
      }
      input.validateBeforeWrite?.();
      const entries = this.readShareTokens();
      let existingCount = 0;
      for (const entry of Object.values(entries)) {
        if (entry.userId === input.userId) existingCount += 1;
      }
      if (existingCount >= MAX_SHARE_TOKENS_PER_USER) {
        throw new ShareTokenLimitError();
      }
      const prepared = prepareShareTokenEntry(input);
      entries[prepared.entry.tokenHash] = prepared.entry;
      this.writeShareTokens(entries);
      return prepared;
    });
  }

  /**
   * Looks up a persisted share token by SHA-256 hash using constant-time comparison across stored
   * hashes (never short-circuits on a match).
   */
  public findShareTokenByHash(tokenHash: string): StoredShareToken | null {
    if (!this.cacheDir || !/^[0-9a-f]{64}$/.test(tokenHash)) return null;
    const entries = this.readShareTokens();
    const candidateBuf = Buffer.from(tokenHash, 'hex');
    let matched: StoredShareToken | null = null;
    for (const entry of Object.values(entries)) {
      const storedBuf = Buffer.from(entry.tokenHash, 'hex');
      if (storedBuf.length === candidateBuf.length && timingSafeEqual(storedBuf, candidateBuf)) {
        matched = entry;
      }
    }
    return matched;
  }

  /**
   * Lists share tokens for `userId` (newest first), merging any recent throttled in-memory
   * `lastUsedAt` timestamps. Never exposes raw tokens, hashes, or ciphertext.
   */
  public listShareTokensForUser(userId: string): StoredShareToken[] {
    if (!this.cacheDir) return [];
    const entries = this.readShareTokens();
    return Object.values(entries)
      .filter((entry) => entry.userId === userId)
      .map((entry) => {
        const memLastUsed = this.shareTokenLastUsed.get(entry.tokenHash);
        const lastUsedAt =
          memLastUsed !== undefined && (entry.lastUsedAt === null || memLastUsed > entry.lastUsedAt)
            ? memLastUsed
            : entry.lastUsedAt;
        return lastUsedAt === entry.lastUsedAt ? entry : { ...entry, lastUsedAt };
      })
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * Updates `lastUsedAt` for an active share token. Writes immediately on first use (when
   * `lastUsedAt` is null) and throttles subsequent disk writes to once per `throttleMs`.
   */
  public async touchShareToken(
    tokenHash: string,
    now = Date.now(),
    throttleMs = SHARE_TOKEN_TOUCH_THROTTLE_MS
  ): Promise<boolean> {
    if (!this.cacheDir || !/^[0-9a-f]{64}$/.test(tokenHash)) return false;
    const current = this.findShareTokenByHash(tokenHash);
    if (!current) return false;
    this.shareTokenLastUsed.set(tokenHash, now);
    if (current.lastUsedAt !== null && now - current.lastUsedAt < throttleMs) {
      return true;
    }
    return this.withShareTokenLock(() => {
      const entries = this.readShareTokens();
      const existing = entries[tokenHash];
      if (!existing) {
        this.shareTokenLastUsed.delete(tokenHash);
        return false;
      }
      if (existing.lastUsedAt !== null && now - existing.lastUsedAt < throttleMs) {
        return true;
      }
      entries[tokenHash] = { ...existing, lastUsedAt: now };
      this.writeShareTokens(entries);
      return true;
    });
  }

  /**
   * Revokes a single share token owned by `userId` by its public `id` and notifies listeners so
   * any cached upstream Joplin session is terminated.
   */
  public async deleteShareTokenForUser(userId: string, id: string): Promise<boolean> {
    if (!this.cacheDir || !/^[0-9a-f]{32}$/.test(id)) return false;
    const revokedHash = await this.withShareTokenLock(() => {
      const entries = this.readShareTokens();
      let foundHash: string | null = null;
      for (const [hash, entry] of Object.entries(entries)) {
        if (entry.userId === userId && entry.id === id) {
          foundHash = hash;
          break;
        }
      }
      if (!foundHash) return null;
      delete entries[foundHash];
      this.shareTokenLastUsed.delete(foundHash);
      this.writeShareTokens(entries);
      return foundHash;
    });
    if (!revokedHash) return false;
    await this.onShareTokensRevoked?.([revokedHash]);
    return true;
  }

  /**
   * Revokes all share tokens owned by `userId` (called on revoke-all, trusted-device reset, and
   * 2FA factor changes) and notifies listeners to end any cached upstream Joplin sessions.
   */
  public async deleteAllShareTokensForUser(userId: string): Promise<number> {
    if (!this.cacheDir) return 0;
    const revokedHashes = await this.withShareTokenLock(() => {
      this.shareTokenRevocationGen.set(userId, (this.shareTokenRevocationGen.get(userId) ?? 0) + 1);
      const entries = this.readShareTokens();
      const removed: string[] = [];
      for (const hash of Object.keys(entries)) {
        if (entries[hash].userId === userId) {
          delete entries[hash];
          this.shareTokenLastUsed.delete(hash);
          removed.push(hash);
        }
      }
      if (removed.length > 0) {
        this.writeShareTokens(entries);
      }
      return removed;
    });
    if (revokedHashes.length > 0) {
      await this.onShareTokensRevoked?.(revokedHashes);
    }
    return revokedHashes.length;
  }

  // ---------------------------------------------------------------------------
  // Ephemeral Full-Session TOTP Setup & WebAuthn Challenges
  // ---------------------------------------------------------------------------

  public setSessionTotpSetup(sessionId: string, secret: string, now = Date.now()): void {
    const key = hashToken(sessionId);
    this.pendingTotpSetups.set(key, { secret, expiresAt: now + SETUP_TTL_MS });
  }

  public getSessionTotpSetup(sessionId: string, now = Date.now()): string | null {
    const key = hashToken(sessionId);
    const entry = this.pendingTotpSetups.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      this.pendingTotpSetups.delete(key);
      return null;
    }
    return entry.secret;
  }

  public clearSessionTotpSetup(sessionId: string): void {
    this.pendingTotpSetups.delete(hashToken(sessionId));
  }

  public setSessionWebAuthnChallenge(sessionId: string, challenge: WebAuthnChallengeRecord): void {
    this.sessionChallenges.set(hashToken(sessionId), challenge);
  }

  /**
   * Atomically retrieves and removes the WebAuthn challenge for a session (single use).
   */
  public consumeSessionWebAuthnChallenge(
    sessionId: string,
    expectedKind: WebAuthnChallengeRecord['kind'],
    now = Date.now()
  ): WebAuthnChallengeRecord | null {
    const key = hashToken(sessionId);
    const entry = this.sessionChallenges.get(key);
    this.sessionChallenges.delete(key);
    if (!entry || entry.kind !== expectedKind || entry.expiresAt <= now) {
      return null;
    }
    return entry;
  }
}
