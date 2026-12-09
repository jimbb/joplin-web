import { timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import type { AppConfig } from '../config.js';
import { requireAuth } from '../middleware/auth.js';
import { joplinApi } from '../services/joplin-api.js';
import { MAX_HTML_FIELD_BYTES, MAX_TEXT_FIELD_BYTES } from '../services/multipart.js';
import { noteCache } from '../services/note-cache.js';
import { assertValidId, noteWriter, WriteValidationError } from '../services/note-writer.js';
import {
  escapeHtml,
  extractArticleFromHtml,
  fetchAndClipUrl,
  htmlToMarkdown,
  parseEmlMessage,
  sanitizeClippedHtml,
} from '../services/web-clipper.js';
import type { Notebook, NoteDetail } from '../types/index.js';

function firstWritableNotebookId(notebooks: Notebook[]): string | null {
  for (const nb of notebooks) {
    if (!nb.encrypted) return nb.id;
    const child = firstWritableNotebookId(nb.children);
    if (child) return child;
  }
  return null;
}

export function flattenNotebooks(notebooks: Notebook[]): Notebook[] {
  const out: Notebook[] = [];
  const walk = (list: Notebook[]) => {
    for (const nb of list) {
      out.push(nb);
      if (nb.children.length > 0) walk(nb.children);
    }
  };
  walk(notebooks);
  return out;
}

/**
 * Finds a notebook by 32-hex id or exact title (preferring an exact case match, then
 * case-insensitive match). Encrypted notebooks are returned so callers can distinguish
 * a 422 encrypted refusal from a 404 not found.
 */
export function findNotebookByIdOrTitle(notebooks: Notebook[], selector: string): Notebook | null {
  const trimmed = selector.trim();
  if (!trimmed) return null;
  const flat = flattenNotebooks(notebooks);
  if (/^[0-9a-f]{32}$/.test(trimmed)) {
    return flat.find((n) => n.id === trimmed) ?? null;
  }
  const exactWritable = flat.find((n) => !n.encrypted && n.title.trim() === trimmed);
  if (exactWritable) return exactWritable;
  const lower = trimmed.toLowerCase();
  const ciWritable = flat.find((n) => !n.encrypted && n.title.trim().toLowerCase() === lower);
  if (ciWritable) return ciWritable;
  return flat.find((n) => n.title.trim().toLowerCase() === lower) ?? null;
}

export function findInboxOrDefaultNotebookId(notebooks: Notebook[], configuredId: string | null): string | null {
  const flat = flattenNotebooks(notebooks).filter((n) => !n.encrypted);
  if (configuredId && flat.some((n) => n.id === configuredId)) return configuredId;
  const inbox =
    flat.find((n) => n.title.trim().toLowerCase() === 'inbox') ??
    flat.find((n) => n.title.trim().toLowerCase() === 'pending to sort');
  return inbox?.id ?? flat[0]?.id ?? null;
}

function verifySecret(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function resolveClipNotebookId(sessionId: string, parentId: unknown): Promise<string> {
  if (typeof parentId === 'string' && parentId.trim()) {
    return assertValidId(parentId.trim(), 'notebook id');
  }
  const notebooks = await noteCache.getNotebooks(sessionId);
  const fallback = findInboxOrDefaultNotebookId(notebooks, null);
  if (!fallback) {
    throw new WriteValidationError('Create a non-encrypted notebook before clipping pages', 400);
  }
  return fallback;
}

export function buildSourceBannerMarkdown(url: string, byline?: string): string {
  const bits = [`Clipped from ${url}`];
  if (byline) bits.push(`by ${byline}`);
  return `> ${bits.join(' · ')}`;
}

export function buildSourceBannerHtml(url: string, byline?: string): string {
  const safeUrl = escapeHtml(url);
  const bylinePart = byline ? ` &middot; by ${escapeHtml(byline)}` : '';
  return `<blockquote>Clipped from <a href="${safeUrl}">${safeUrl}</a>${bylinePart}</blockquote>`;
}

export function parseClipSourceUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new WriteValidationError('url is required', 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new WriteValidationError('url must be a valid http:// or https:// URL', 400);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WriteValidationError('Only http:// and https:// URLs are supported', 400);
  }
  return parsed.toString();
}

/**
 * Normalizes a tag list from either a string array or a comma-separated string, deduplicated
 * case-insensitively and capped at 10 tags.
 */
export function parseClipTags(rawTags: unknown): string[] {
  const items: string[] = [];
  if (Array.isArray(rawTags)) {
    for (const entry of rawTags) {
      if (typeof entry === 'string' && entry.trim()) items.push(entry.trim());
    }
  } else if (typeof rawTags === 'string' && rawTags.trim()) {
    for (const part of rawTags.split(',')) {
      const trimmed = part.trim();
      if (trimmed) items.push(trimmed);
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of items) {
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= 10) break;
  }
  return out;
}

export async function saveClippedNote(
  sessionId: string,
  input: {
    title: string;
    body: string;
    parentId: string;
    tags?: unknown;
    sourceUrl?: string;
    author?: string;
    markupLanguage?: 1 | 2;
  }
): Promise<NoteDetail> {
  let note = await noteWriter.createNote(sessionId, {
    title: input.title,
    body: input.body,
    parentId: input.parentId,
    sourceUrl: input.sourceUrl,
    author: input.author,
    markupLanguage: input.markupLanguage,
  });

  for (const tag of parseClipTags(input.tags)) {
    note = await noteWriter.addTagToNote(sessionId, note.id, tag);
  }

  return note;
}

export function createClipRouter(deps: { fetchClip?: typeof fetchAndClipUrl } = {}): Router {
  const router = Router();
  const clipUrl = deps.fetchClip ?? fetchAndClipUrl;

  /**
   * POST /api/clip
   * Body: { url, parentId?, tags?, includeSourceBanner? }
   */
  router.post('/clip', requireAuth, async (req, res) => {
    const { url, parentId, tags, includeSourceBanner } = (req.body ?? {}) as {
      url?: unknown;
      parentId?: unknown;
      tags?: unknown;
      includeSourceBanner?: unknown;
    };
    if (typeof url !== 'string' || !url.trim()) {
      res.status(400).json({ error: 'url is required' });
      return;
    }

    const targetNotebookId = await resolveClipNotebookId(req.sessionId!, parentId);
    const article = await clipUrl(url, {
      uploadImage: (image) => noteWriter.createResource(req.sessionId!, image),
    });

    const banner = includeSourceBanner !== false ? buildSourceBannerMarkdown(article.url, article.byline) : '';
    const fullBody = [banner, article.markdown].filter(Boolean).join('\n\n');

    const note = await saveClippedNote(req.sessionId!, {
      title: article.title,
      body: fullBody,
      parentId: targetNotebookId,
      tags,
      sourceUrl: article.url,
      author: article.byline,
      markupLanguage: 1,
    });

    res.status(201).json({
      note,
      extractedTitle: article.title,
      siteName: article.siteName,
      ...(article.skippedImages ? { skippedImages: article.skippedImages } : {}),
    });
  });

  /**
   * POST /api/clip/html
   * Body: { url, title, html, format: 'markdown'|'html', parentId?, tags?, byline?, siteName?, includeSourceBanner? }
   * Accepts rendered HTML captured by the browser clipper extension (with images already uploaded
   * as Joplin resources `:/<id>`), converts to Markdown or sanitizes HTML, and saves a note.
   */
  router.post('/clip/html', requireAuth, async (req, res) => {
    const { url, title, html, format, parentId, tags, byline, siteName, includeSourceBanner } = (req.body ?? {}) as {
      url?: unknown;
      title?: unknown;
      html?: unknown;
      format?: unknown;
      parentId?: unknown;
      tags?: unknown;
      byline?: unknown;
      siteName?: unknown;
      includeSourceBanner?: unknown;
    };

    const sourceUrl = parseClipSourceUrl(url);
    if (typeof title !== 'string' || !title.trim()) {
      res.status(400).json({ error: 'title is required' });
      return;
    }
    if (typeof html !== 'string' || !html.trim()) {
      res.status(400).json({ error: 'html is required' });
      return;
    }
    if (Buffer.byteLength(html, 'utf8') > MAX_HTML_FIELD_BYTES) {
      res.status(413).json({ error: 'HTML content exceeds the 5 MB size limit' });
      return;
    }
    for (const [field, value] of [
      ['title', title],
      ['byline', byline],
      ['siteName', siteName],
    ] as const) {
      if (typeof value === 'string' && Buffer.byteLength(value, 'utf8') > MAX_TEXT_FIELD_BYTES) {
        res.status(413).json({ error: `Field "${field}" exceeds the 1 MB size limit` });
        return;
      }
    }
    const resolvedFormat = format === undefined ? 'markdown' : format;
    if (resolvedFormat !== 'markdown' && resolvedFormat !== 'html') {
      res.status(400).json({ error: "format must be 'markdown' or 'html'" });
      return;
    }

    const cleanTitle = title.replace(/\s+/g, ' ').trim();
    const cleanByline = typeof byline === 'string' && byline.trim() ? byline.trim() : undefined;
    const cleanSiteName = typeof siteName === 'string' && siteName.trim() ? siteName.trim() : undefined;
    const targetNotebookId = await resolveClipNotebookId(req.sessionId!, parentId);

    let fullBody: string;
    let markupLanguage: 1 | 2;
    if (resolvedFormat === 'html') {
      const sanitized = sanitizeClippedHtml(html);
      const banner = includeSourceBanner !== false ? buildSourceBannerHtml(sourceUrl, cleanByline) : '';
      fullBody = [banner, sanitized].filter(Boolean).join('\n');
      markupLanguage = 2;
    } else {
      const markdown = htmlToMarkdown(html);
      const banner = includeSourceBanner !== false ? buildSourceBannerMarkdown(sourceUrl, cleanByline) : '';
      fullBody = [banner, markdown].filter(Boolean).join('\n\n');
      markupLanguage = 1;
    }

    const note = await saveClippedNote(req.sessionId!, {
      title: cleanTitle,
      body: fullBody,
      parentId: targetNotebookId,
      tags,
      sourceUrl,
      author: cleanByline,
      markupLanguage,
    });

    res.status(201).json({
      note,
      ...(cleanSiteName ? { siteName: cleanSiteName } : {}),
    });
  });

  /**
   * POST /api/integrations/email
   * Authenticated email import from raw .eml content or structured fields.
   */
  router.post('/integrations/email', requireAuth, async (req, res) => {
    const note = await createEmailNote(req.sessionId!, req.body, null, {
      parentIdHeader: headerString(req.headers['x-joplin-notebook-id']),
      tagsHeader: headerString(req.headers['x-joplin-tags']),
    });
    res.status(201).json({ note });
  });

  return router;
}

function headerString(val: string | string[] | undefined): string | undefined {
  if (typeof val === 'string') return val.trim() || undefined;
  if (Array.isArray(val) && typeof val[0] === 'string') return val[0].trim() || undefined;
  return undefined;
}

async function createEmailNote(
  sessionId: string,
  payload: unknown,
  defaultNotebookId: string | null = null,
  headers: { parentIdHeader?: string; tagsHeader?: string } = {}
) {
  let subject: unknown;
  let from: unknown;
  let text: unknown;
  let html: unknown;
  let parentId: unknown;
  let tags: unknown;
  let raw: string | Buffer | undefined;

  if (Buffer.isBuffer(payload) || typeof payload === 'string') {
    raw = payload;
  } else if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    ({ raw, subject, from, text, html, parentId, tags } = payload as {
      raw?: string | Buffer;
      subject?: unknown;
      from?: unknown;
      text?: unknown;
      html?: unknown;
      parentId?: unknown;
      tags?: unknown;
    });
  } else {
    throw new WriteValidationError('Request body must be a JSON object or raw RFC-822 email message', 400);
  }

  let parsed = {
    subject: typeof subject === 'string' && subject.trim() ? subject.trim() : 'Email Note',
    from: typeof from === 'string' ? from.trim() : '',
    date: '',
    markdownBody: '',
  };

  if (Buffer.isBuffer(raw)) {
    if (raw.toString('utf8').trim().length === 0) {
      throw new WriteValidationError('Email body must not be empty', 400);
    }
    parsed = parseEmlMessage(raw);
  } else if (typeof raw === 'string' && raw.trim()) {
    parsed = parseEmlMessage(raw);
  } else {
    const plain = typeof text === 'string' ? text.trim() : '';
    const htmlStr = typeof html === 'string' ? html.trim() : '';
    parsed.markdownBody = plain || (htmlStr ? extractArticleFromHtml(htmlStr, 'https://email.local/').markdown : '');
  }

  if (!parsed.subject && !parsed.markdownBody) {
    throw new WriteValidationError('Email must include raw .eml or subject/text/html content', 400);
  }

  const rawParentId = typeof parentId === 'string' && parentId.trim() ? parentId.trim() : headers.parentIdHeader;
  let targetNotebookId = rawParentId ? assertValidId(rawParentId, 'notebook id') : '';
  if (!targetNotebookId) {
    const notebooks = await noteCache.getNotebooks(sessionId);
    const fallback = findInboxOrDefaultNotebookId(notebooks, defaultNotebookId);
    if (!fallback) {
      throw new WriteValidationError('No writable notebook found for email ingest', 400);
    }
    targetNotebookId = fallback;
  }

  const headerQuote: string[] = [];
  if (parsed.from) headerQuote.push(`**From:** ${parsed.from}`);
  if (parsed.date) headerQuote.push(`**Date:** ${parsed.date}`);
  const fullBody = [headerQuote.length > 0 ? headerQuote.map((l) => `> ${l}`).join('\n') : '', parsed.markdownBody]
    .filter(Boolean)
    .join('\n\n');

  let note = await noteWriter.createNote(sessionId, {
    title: parsed.subject,
    body: fullBody,
    parentId: targetNotebookId,
    author: parsed.from || undefined,
  });

  const tagList = Array.isArray(tags)
    ? tags.filter((t): t is string => typeof t === 'string' && Boolean(t.trim())).slice(0, 10)
    : headers.tagsHeader
      ? headers.tagsHeader
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
          .slice(0, 10)
      : ['email'];
  for (const t of tagList) {
    note = await noteWriter.addTagToNote(sessionId, note.id, t);
  }

  return note;
}

export function createEmailWebhookRouter(config: AppConfig): Router {
  const router = Router();
  let serviceSession: { sessionId: string; obtainedAt: number } | null = null;

  router.post('/email', async (req, res) => {
    if (
      !config.emailIngestWebhookSecret ||
      !config.emailIngestJoplinEmail ||
      !config.emailIngestJoplinPassword
    ) {
      res.status(404).json({ error: 'Email webhook ingest is not configured on this server' });
      return;
    }

    const headerSecret = typeof req.headers['x-webhook-secret'] === 'string' ? req.headers['x-webhook-secret'].trim() : '';
    const bearer =
      typeof req.headers.authorization === 'string' && req.headers.authorization.toLowerCase().startsWith('bearer ')
        ? req.headers.authorization.slice(7).trim()
        : '';
    if (!verifySecret(headerSecret || bearer, config.emailIngestWebhookSecret)) {
      res.status(401).json({ error: 'Invalid webhook secret' });
      return;
    }

    const authenticate = async () => {
      const login = await joplinApi.createSession(config.emailIngestJoplinEmail!, config.emailIngestJoplinPassword!);
      noteCache.bindSession(login.sessionId, login.userId);
      serviceSession = { sessionId: login.sessionId, obtainedAt: Date.now() };
      return login.sessionId;
    };

    const now = Date.now();
    let sessionId =
      serviceSession && now - serviceSession.obtainedAt < config.authCacheTtlMs
        ? serviceSession.sessionId
        : await authenticate();

    const headerOpts = {
      parentIdHeader: headerString(req.headers['x-joplin-notebook-id']),
      tagsHeader: headerString(req.headers['x-joplin-tags']),
    };

    try {
      const note = await createEmailNote(sessionId, req.body, config.emailIngestNotebookId, headerOpts);
      res.status(201).json({ note });
    } catch (err) {
      if ((err as { status?: number })?.status === 401) {
        sessionId = await authenticate();
        const note = await createEmailNote(sessionId, req.body, config.emailIngestNotebookId, headerOpts);
        res.status(201).json({ note });
        return;
      }
      throw err;
    }
  });

  return router;
}

// Re-export helper so TypeScript knows it stays clean if needed
export { firstWritableNotebookId };
