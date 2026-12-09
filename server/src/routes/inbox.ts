import express, { Request, Response, Router } from 'express';
import rateLimit from 'express-rate-limit';
import type { AppConfig } from '../config.js';
import { endJoplinSessionSafe } from '../services/auth-cookies.js';
import { joplinApi, JoplinApiError, JoplinAuthError, JoplinConnectionError } from '../services/joplin-api.js';
import { parseMultipartFormData, type MultipartFilePart } from '../services/multipart.js';
import { noteCache } from '../services/note-cache.js';
import { noteWriter, WriteValidationError } from '../services/note-writer.js';
import { ocrBridgeService } from '../services/ocr-bridge.js';
import {
  decryptShareTokenEntry,
  hasPrimaryFactor,
  parseShareToken,
  type StoredShareToken,
  TwoFactorStore,
} from '../services/two-factor-store.js';
import { clipHtmlDocument, fetchAndClipUrl, htmlToMarkdown } from '../services/web-clipper.js';
import type { AppAuthState, InboxNoteKind, InboxSaveResponse, Notebook, ShareTokenSessionEntry } from '../types/index.js';
import {
  buildSourceBannerMarkdown,
  findInboxOrDefaultNotebookId,
  findNotebookByIdOrTitle,
  flattenNotebooks,
  parseClipSourceUrl,
  saveClippedNote,
} from './clip.js';
import { MAX_UPLOAD_BYTES, resolveAttachmentMime, sanitizeAttachmentName } from './resources.js';

class ShareTokenPasswordChangedError extends Error {
  constructor() {
    super('Joplin password changed; this share token needs to be recreated.');
    this.name = 'ShareTokenPasswordChangedError';
  }
}

class ShareTokenRevokedError extends Error {
  constructor() {
    super('Share token is invalid or was revoked.');
    this.name = 'ShareTokenRevokedError';
  }
}

interface ParsedInboxPayload {
  url?: string;
  html?: string;
  text?: string;
  title?: string;
  notebook?: string;
  tags?: string | string[];
  files: MultipartFilePart[];
  hadEmptyFilesOnly: boolean;
}

const DEFAULT_EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'application/json': 'json',
  'application/zip': 'zip',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/wav': 'wav',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
};

function sendInboxError(res: Response, status: number, error: string, message: string): void {
  res.status(status).json({ error, message });
}

function extractBearerToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string') return null;
  const match = /^bearer\s+(\S+)$/i.exec(authHeader.trim());
  return match ? match[1] : null;
}

function formatSharedTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function parseSingleHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function bookmarkTitleFromUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const combined = cleanPath ? `${parsed.host}${cleanPath}` : parsed.host;
  return combined.slice(0, 120);
}

function titleFromText(text: string, now: Date): string {
  for (const line of text.split(/\r?\n/)) {
    const cleaned = line.replace(/\s+/g, ' ').trim();
    if (cleaned) {
      return cleaned.length <= 80 ? cleaned : cleaned.slice(0, 80).trimEnd();
    }
  }
  return `Shared text ${formatSharedTimestamp(now)}`;
}

function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/[\r\n]+/g, ' ').replace(/([[\]])/g, '\\$1');
}

function fileKindLabel(mime: string): string {
  if (mime.startsWith('image/')) return 'image';
  if (mime === 'application/pdf') return 'PDF';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  return 'file';
}

function fallbackAttachmentName(mime: string, index: number): string {
  const ext = DEFAULT_EXT_BY_MIME[mime];
  const base = mime.startsWith('image/') ? 'image' : mime === 'application/pdf' ? 'document' : 'file';
  const suffix = index > 0 ? `-${index + 1}` : '';
  return ext ? `${base}${suffix}.${ext}` : `${base}${suffix}`;
}

function truncateForNotification(title: string, maxLen = 80): string {
  if (title.length <= maxLen) return title;
  return `${title.slice(0, maxLen - 1).trimEnd()}…`;
}

function firstNonEmptyString(values: string[] | undefined): string | undefined {
  if (!values) return undefined;
  for (const val of values) {
    if (val.trim()) return val;
  }
  return undefined;
}

function readOptionalString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new WriteValidationError(`${fieldName} must be a string`, 400);
  }
  return value.trim() ? value : undefined;
}

function parseInboxRequest(req: Request): ParsedInboxPayload {
  const contentType = (req.headers['content-type'] ?? '').toLowerCase();
  if (contentType.startsWith('multipart/form-data')) {
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const { fields, files } = parseMultipartFormData(rawBody, req.headers['content-type'] ?? '');
    const nonEmptyFiles = files.filter((file) => file.data.length > 0);
    const textParts = (fields.get('text') ?? []).filter((value) => value.trim().length > 0);
    const tagParts = (fields.get('tags') ?? []).filter((value) => value.trim().length > 0);

    return {
      url: firstNonEmptyString(fields.get('url'))?.trim(),
      html: firstNonEmptyString(fields.get('html')),
      text: textParts.length > 0 ? textParts.join('\n\n') : undefined,
      title: firstNonEmptyString(fields.get('title'))?.trim(),
      notebook: firstNonEmptyString(fields.get('notebook'))?.trim(),
      tags: tagParts.length > 0 ? tagParts.join(',') : undefined,
      files: nonEmptyFiles,
      hadEmptyFilesOnly: files.length > 0 && nonEmptyFiles.length === 0,
    };
  }

  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Buffer.isBuffer(req.body)) {
    throw new WriteValidationError('Request body must be JSON or multipart/form-data', 400);
  }

  const body = req.body as Record<string, unknown>;
  const rawTags = body.tags;
  let tags: string | string[] | undefined;
  if (rawTags !== undefined && rawTags !== null) {
    if (typeof rawTags === 'string') {
      tags = rawTags.trim() ? rawTags : undefined;
    } else if (Array.isArray(rawTags) && rawTags.every((t) => typeof t === 'string')) {
      tags = rawTags;
    } else {
      throw new WriteValidationError('tags must be a comma-separated string or array of strings', 400);
    }
  }

  return {
    url: readOptionalString(body.url, 'url')?.trim(),
    html: readOptionalString(body.html, 'html'),
    text: readOptionalString(body.text, 'text'),
    title: readOptionalString(body.title, 'title')?.trim(),
    notebook: readOptionalString(body.notebook, 'notebook')?.trim(),
    tags,
    files: [],
    hadEmptyFilesOnly: false,
  };
}

/**
 * Resolves the target notebook for an inbox share:
 * 1. Explicit `notebook` field (32-hex id or exact title; errors with 404/422 if missing/encrypted)
 * 2. Configured `INBOX_NOTEBOOK` env var (id or exact title; falls through gracefully if absent)
 * 3. Clipper's default (`findInboxOrDefaultNotebookId`)
 */
export function resolveInboxNotebook(
  notebooks: Notebook[],
  requested: string | undefined,
  envDefault: string | null
): { id: string; title: string } {
  if (requested) {
    const match = findNotebookByIdOrTitle(notebooks, requested);
    if (!match) {
      throw new WriteValidationError(`Notebook not found: ${requested}`, 404);
    }
    if (match.encrypted) {
      throw new WriteValidationError(
        'This notebook is end-to-end encrypted, so nothing can be added to it here',
        422
      );
    }
    return { id: match.id, title: match.title };
  }

  if (envDefault) {
    const match = findNotebookByIdOrTitle(notebooks, envDefault);
    if (match && !match.encrypted) {
      return { id: match.id, title: match.title };
    }
  }

  const fallbackId = findInboxOrDefaultNotebookId(notebooks, null);
  if (!fallbackId) {
    throw new WriteValidationError('Create a non-encrypted notebook before saving shares', 400);
  }
  const flat = flattenNotebooks(notebooks);
  const fallbackNb = flat.find((nb) => nb.id === fallbackId);
  return { id: fallbackId, title: fallbackNb?.title || 'Inbox' };
}

function shouldPropagateClipError(err: unknown): boolean {
  if (err instanceof JoplinAuthError || err instanceof JoplinConnectionError) return true;
  if (err instanceof WriteValidationError && err.status === 422) return true;
  if (err instanceof JoplinApiError && (err.status === 401 || err.status === 422)) return true;
  return false;
}

/**
 * Builds the `POST /api/inbox` router authenticated exclusively via personal `jw_...` Bearer tokens.
 * Ignores cookies completely and always includes a human-readable top-level `message` on both
 * success and error responses for iOS Shortcuts notifications.
 */
export function createInboxRouter(
  config: AppConfig,
  store: TwoFactorStore,
  authState: AppAuthState,
  deps: {
    fetchClip?: typeof fetchAndClipUrl;
    clipHtml?: typeof clipHtmlDocument;
  } = {}
): Router {
  const router = Router();
  const clipUrl = deps.fetchClip ?? fetchAndClipUrl;
  const clipHtml = deps.clipHtml ?? clipHtmlDocument;

  // Rate limit failed token attempts per IP (only 401s count toward the limit)
  const failedTokenLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: config.authRateLimitMax,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (_req, res) => res.statusCode !== 401,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: 'Too many failed share token attempts, please try again later.',
      message: 'Not saved: too many failed attempts, try again later',
    },
  });

  async function resolveTokenSession(
    entry: StoredShareToken,
    creds: { email: string; password: string },
    options: { forceFresh?: boolean; failedSessionId?: string } = {}
  ): Promise<ShareTokenSessionEntry> {
    const cached = authState.shareTokenSessions.get(entry.tokenHash);
    if (!options.forceFresh && cached) {
      return cached;
    }
    if (options.forceFresh && cached) {
      if (options.failedSessionId && cached.sessionId !== options.failedSessionId) {
        return cached;
      }
      authState.shareTokenSessions.delete(entry.tokenHash);
      noteCache.clearCache(cached.sessionId);
    }

    const existingPromise = authState.shareTokenLoginInFlight.get(entry.tokenHash);
    if (existingPromise) {
      return existingPromise;
    }

    const promise = (async (): Promise<ShareTokenSessionEntry> => {
      try {
        const login = await joplinApi.createSession(creds.email, creds.password);
        if (login.userId !== entry.userId) {
          await endJoplinSessionSafe(login.sessionId);
          throw new ShareTokenPasswordChangedError();
        }
        // Re-check that the token was not revoked while the upstream login was in flight
        if (!store.findShareTokenByHash(entry.tokenHash)) {
          await endJoplinSessionSafe(login.sessionId);
          throw new ShareTokenRevokedError();
        }
        noteCache.bindSession(login.sessionId, login.userId);
        const fresh: ShareTokenSessionEntry = {
          sessionId: login.sessionId,
          userId: login.userId,
          obtainedAt: Date.now(),
        };
        authState.shareTokenSessions.set(entry.tokenHash, fresh);
        return fresh;
      } catch (err) {
        if (err instanceof JoplinAuthError) {
          throw new ShareTokenPasswordChangedError();
        }
        throw err;
      } finally {
        authState.shareTokenLoginInFlight.delete(entry.tokenHash);
      }
    })();

    authState.shareTokenLoginInFlight.set(entry.tokenHash, promise);
    return promise;
  }

  const authenticateShareToken = (req: Request, res: Response, next: express.NextFunction): void => {
    const rawToken = extractBearerToken(req);
    if (!rawToken) {
      sendInboxError(res, 401, 'Missing share token', 'Not saved: missing share token');
      return;
    }

    const parsedToken = parseShareToken(rawToken);
    if (!parsedToken) {
      sendInboxError(res, 401, 'Invalid share token', 'Not saved: invalid share token');
      return;
    }

    if (!config.cacheDir) {
      sendInboxError(
        res,
        503,
        'Share tokens require CACHE_DIR to be configured on the server.',
        'Not saved: share tokens are not enabled on this server'
      );
      return;
    }

    const entry = store.findShareTokenByHash(parsedToken.tokenHash);
    if (!entry) {
      sendInboxError(
        res,
        401,
        'Share token is invalid or was revoked',
        'Not saved: share token was revoked or is invalid'
      );
      return;
    }

    if (config.require2fa && !hasPrimaryFactor(store.getUserRecord(entry.userId))) {
      sendInboxError(
        res,
        401,
        'Two-factor authentication enrollment is required before using share tokens',
        'Not saved: set up two-factor authentication first'
      );
      return;
    }

    const creds = decryptShareTokenEntry(entry, parsedToken.key);
    if (!creds) {
      sendInboxError(res, 401, 'Invalid share token', 'Not saved: invalid share token');
      return;
    }

    res.locals.shareTokenAuth = { entry, creds };
    next();
  };

  router.post(
    '/',
    failedTokenLimiter,
    authenticateShareToken,
    express.raw({ type: 'multipart/form-data', limit: MAX_UPLOAD_BYTES }),
    async (req, res) => {
      const { entry, creds } = res.locals.shareTokenAuth as {
        entry: StoredShareToken;
        creds: { email: string; password: string };
      };

    let payload: ParsedInboxPayload;
    try {
      payload = parseInboxRequest(req);
    } catch (err) {
      if (err instanceof WriteValidationError) {
        sendInboxError(res, err.status, err.message, `Not saved: ${err.message}`);
        return;
      }
      throw err;
    }

    const hasContent = Boolean(
      payload.url || payload.html || payload.text || payload.files.length > 0
    );
    if (!hasContent) {
      if (payload.hadEmptyFilesOnly) {
        sendInboxError(res, 400, 'Uploaded file is empty', 'Not saved: uploaded file is empty');
        return;
      }
      sendInboxError(
        res,
        400,
        'Provide url, html, text, or at least one file',
        'Not saved: nothing to save'
      );
      return;
    }

    // Validate explicit `url` field up front before opening any upstream session
    let validatedUrl: string | undefined;
    if (payload.url) {
      try {
        validatedUrl = parseClipSourceUrl(payload.url);
      } catch (err) {
        if (err instanceof WriteValidationError) {
          sendInboxError(res, 400, err.message, 'Not saved: invalid URL');
          return;
        }
        throw err;
      }
    }

    const executeSave = async (sessionId: string): Promise<InboxSaveResponse> => {
      const notebooks = await noteCache.getNotebooks(sessionId);
      const targetNotebook = resolveInboxNotebook(notebooks, payload.notebook, config.inboxNotebook);
      const now = new Date();

      const uploadAttachments = async (files: MultipartFilePart[]) => {
        const uploaded: Array<{
          id: string;
          name: string;
          mime: string;
          hasExplicitFilename: boolean;
          markdownLink: string;
        }> = [];
        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          const prelimName = file.hasExplicitFilename ? sanitizeAttachmentName(file.filename) : '';
          const mime = resolveAttachmentMime(prelimName || 'file', file.contentType || undefined, file.data);
          const name = prelimName || fallbackAttachmentName(mime, i);
          const resource = await noteWriter.createResource(sessionId, { name, mime, data: file.data });
          if (ocrBridgeService.isEnabled()) {
            void ocrBridgeService
              .uploadAndMaybeWait(sessionId, resource.id, { data: file.data, mime, name })
              .catch(() => undefined);
          }
          const safeLabel = escapeMarkdownLinkLabel(name);
          const markdownLink = mime.startsWith('image/')
            ? `![${safeLabel}](:/${resource.id})`
            : `[${safeLabel}](:/${resource.id})`;
          uploaded.push({
            id: resource.id,
            name,
            mime,
            hasExplicitFilename: file.hasExplicitFilename,
            markdownLink,
          });
        }
        return uploaded;
      };

      let kind: InboxNoteKind;
      let noteTitle: string;
      let noteBody: string;
      let sourceUrl: string | undefined;
      let author: string | undefined;

      if (validatedUrl && payload.html) {
        // Safari page captured via "Run JavaScript on Webpage" -> Readability + image attachments
        const article = await clipHtml(payload.html, validatedUrl, {
          uploadImage: (image) => noteWriter.createResource(sessionId, image),
        });
        const uploadedFiles = payload.files.length > 0 ? await uploadAttachments(payload.files) : [];
        noteTitle = payload.title || article.title || bookmarkTitleFromUrl(validatedUrl);
        const banner = buildSourceBannerMarkdown(validatedUrl, article.byline);
        const extraText = payload.text?.trim() && payload.text.trim() !== validatedUrl ? payload.text.trim() : '';
        const bodyContent = article.markdown.trim() || `[${noteTitle}](${validatedUrl})`;
        noteBody = [
          extraText,
          banner,
          bodyContent,
          ...uploadedFiles.map((f) => f.markdownLink),
        ]
          .filter(Boolean)
          .join('\n\n');
        sourceUrl = validatedUrl;
        author = article.byline;
        kind = 'article';
      } else if (payload.files.length > 0) {
        // One or more shared files (photos, PDFs, etc.), plus any accompanying text or URL
        const uploadedFiles = await uploadAttachments(payload.files);
        const firstFile = uploadedFiles[0];
        noteTitle =
          payload.title ||
          (firstFile.hasExplicitFilename
            ? firstFile.name
            : `Shared ${fileKindLabel(firstFile.mime)} ${formatSharedTimestamp(now)}`);
        const textPart = payload.text?.trim() || '';
        const urlPart = validatedUrl && textPart !== validatedUrl ? `[${bookmarkTitleFromUrl(validatedUrl)}](${validatedUrl})` : '';
        noteBody = [textPart, urlPart, ...uploadedFiles.map((f) => f.markdownLink)]
          .filter(Boolean)
          .join('\n\n');
        sourceUrl = validatedUrl;
        kind = 'files';
      } else {
        // Check for URL-only or text that is only a single http(s) URL
        const singleTextUrl = !validatedUrl && payload.text ? parseSingleHttpUrl(payload.text) : null;
        const targetUrl = validatedUrl ?? singleTextUrl;

        if (targetUrl) {
          const extraText =
            validatedUrl && payload.text?.trim() && payload.text.trim() !== validatedUrl
              ? payload.text.trim()
              : '';
          try {
            const article = await clipUrl(targetUrl, {
              uploadImage: (image) => noteWriter.createResource(sessionId, image),
            });
            if (!article.markdown.trim()) {
              throw new Error('Empty extracted article');
            }
            noteTitle = payload.title || article.title || bookmarkTitleFromUrl(article.url);
            const banner = buildSourceBannerMarkdown(article.url, article.byline);
            noteBody = [extraText, banner, article.markdown].filter(Boolean).join('\n\n');
            sourceUrl = article.url;
            author = article.byline;
            kind = 'article';
          } catch (err) {
            if (shouldPropagateClipError(err)) throw err;
            // Never lose a share: fall back to saving a bookmark note
            noteTitle = payload.title || bookmarkTitleFromUrl(targetUrl);
            noteBody = [extraText, `[${noteTitle}](${targetUrl})`].filter(Boolean).join('\n\n');
            sourceUrl = targetUrl;
            kind = 'bookmark';
          }
        } else if (payload.html) {
          const markdown = htmlToMarkdown(payload.html);
          const bodyContent = markdown || payload.text?.trim() || '';
          noteTitle = payload.title || titleFromText(bodyContent, now);
          noteBody = bodyContent;
          kind = 'text';
        } else {
          const textBody = payload.text!;
          noteTitle = payload.title || titleFromText(textBody, now);
          noteBody = textBody;
          kind = 'text';
        }
      }

      const note = await saveClippedNote(sessionId, {
        title: noteTitle,
        body: noteBody,
        parentId: targetNotebook.id,
        tags: payload.tags,
        sourceUrl,
        author,
        markupLanguage: 1,
      });

      return {
        id: note.id,
        title: note.title,
        notebook: targetNotebook.title,
        kind,
        message: `Saved "${truncateForNotification(note.title)}" to ${targetNotebook.title}`,
      };
    };

    try {
      const first = await resolveTokenSession(entry, creds);
      let result: InboxSaveResponse;
      try {
        result = await executeSave(first.sessionId);
      } catch (err) {
        if (err instanceof JoplinAuthError) {
          const gone =
            err.status === 401 || !(await joplinApi.checkSession(first.sessionId).catch(() => false));
          if (gone) {
            const refreshed = await resolveTokenSession(entry, creds, {
              forceFresh: true,
              failedSessionId: first.sessionId,
            });
            result = await executeSave(refreshed.sessionId);
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }

      await store.touchShareToken(entry.tokenHash);
      res.status(201).json(result);
    } catch (err) {
      if (err instanceof ShareTokenPasswordChangedError) {
        sendInboxError(
          res,
          401,
          err.message,
          'Not saved: Joplin password changed — token needs to be recreated'
        );
        return;
      }
      if (err instanceof ShareTokenRevokedError) {
        sendInboxError(
          res,
          401,
          err.message,
          'Not saved: share token was revoked or is invalid'
        );
        return;
      }
      if (err instanceof JoplinConnectionError) {
        sendInboxError(res, 503, 'Cannot connect to Joplin Server', 'Not saved: cannot reach Joplin Server');
        return;
      }
      if (err instanceof WriteValidationError) {
        sendInboxError(res, err.status, err.message, `Not saved: ${err.message}`);
        return;
      }
      if (err instanceof JoplinApiError) {
        const errorText = err.status < 500 ? err.message : 'The request to Joplin Server failed';
        sendInboxError(res, err.status, errorText, `Not saved: ${errorText}`);
        return;
      }
      throw err;
    }
  });

  return router;
}
