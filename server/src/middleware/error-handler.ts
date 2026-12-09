import { NextFunction, Request, Response } from 'express';
import { JoplinApiError, JoplinAuthError, JoplinConnectionError, joplinApi } from '../services/joplin-api.js';
import { getHeaderSessionToken, invalidateSessionValidation, readRememberCookies } from './auth.js';

/**
 * Tells an expired session apart from a refused request after Joplin Server answered 401/403.
 * Joplin Server answers 403 for both, so the session is checked again.
 */
async function isSessionGone(err: JoplinAuthError, sessionId: string | undefined): Promise<boolean> {
  if (err.status === 401 || !sessionId) return true;
  try {
    return !(await joplinApi.checkSession(sessionId));
  } catch {
    return false;
  }
}

/**
 * Global Express error handling middleware. Details are logged, but responses only carry messages
 * meant for the client: no stack traces, internal error text or raw Joplin Server responses.
 *
 * The async work runs in `respond`, and an error thrown there goes explicitly to `next` (Express's
 * default handler). A response that has already started is handed to `next` as well.
 */
export function errorHandler(err: unknown, req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) {
    next(err);
    return;
  }
  respond(err, req, res).catch(next);
}

function isInboxRequest(req: Request): boolean {
  const pathname = (req.originalUrl || req.url || '').split('?')[0].replace(/\/+$/, '');
  return pathname === '/api/inbox';
}

function withInboxMessage(
  req: Request,
  body: Record<string, unknown>,
  inboxMessage?: string
): Record<string, unknown> {
  if (!isInboxRequest(req)) return body;
  const fallback =
    typeof body.error === 'string' && body.error
      ? `Not saved: ${body.error.charAt(0).toLowerCase()}${body.error.slice(1)}`
      : 'Not saved: server error';
  return { ...body, message: inboxMessage ?? fallback };
}

async function respond(err: unknown, req: Request, res: Response): Promise<void> {
  console.error('[ErrorHandler] Unhandled error:', err);

  // The session expired or was revoked after requireAuth accepted it: answer 401, so the
  // client signs in again, and stop accepting the session from the validation cache
  if (err instanceof JoplinAuthError) {
    const gone = await isSessionGone(err, req.sessionId);
    // The response may have been closed while the session was re-checked
    if (res.headersSent) return;
    if (gone) {
      if (req.sessionId) invalidateSessionValidation(req.sessionId, req.authState, req.twoFactorStore);
      // When a cookie-flow browser carries a remember-me cookie, signal that retrying once will
      // hit authenticateSession (now invalidated) and restore a fresh Joplin Server session.
      const retryable =
        !getHeaderSessionToken(req) &&
        Boolean(req.appConfig?.cacheDir) &&
        readRememberCookies(req).length === 1;
      res.status(401).json(
        withInboxMessage(
          req,
          {
            error: 'Unauthorized: Session has expired or is invalid',
            status: 401,
            ...(retryable ? { retryable: true } : {}),
          },
          'Not saved: session expired or invalid'
        )
      );
    } else {
      res.status(403).json(
        withInboxMessage(
          req,
          { error: 'Joplin Server refused this request', status: 403 },
          'Not saved: Joplin Server refused this request'
        )
      );
    }
    return;
  }

  if ((err as { type?: string })?.type === 'entity.too.large') {
    const message = req.originalUrl.startsWith('/api/clip')
      ? 'Clipped content exceeds the 10 MB size limit'
      : isInboxRequest(req)
        ? 'Upload exceeds the 25 MB size limit'
        : 'The file is too large to upload';
    res.status(413).json(withInboxMessage(req, { error: message }, 'Not saved: file is too large (max 25 MB)'));
    return;
  }

  if (err instanceof JoplinApiError) {
    // 5xx messages can contain internal details (Joplin Server URL, upstream error text)
    const message =
      err.status < 500
        ? err.message
        : err instanceof JoplinConnectionError
          ? 'Cannot connect to Joplin Server'
          : 'The request to Joplin Server failed';
    const body: Record<string, unknown> = { error: message, status: err.status };
    // Conflicts carry the current version of the note for the client's conflict dialog
    if (err.status === 409) body.details = err.details;
    res.status(err.status).json(withInboxMessage(req, body));
    return;
  }

  // Client errors raised by body parsers etc. (malformed JSON, unsupported encoding, ...)
  const status = (err as { status?: unknown; statusCode?: unknown })?.status ?? (err as { statusCode?: unknown })?.statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    res.status(status).json(withInboxMessage(req, { error: 'Invalid request' }, 'Not saved: invalid request'));
    return;
  }

  res.status(500).json(
    withInboxMessage(
      req,
      { error: 'An unexpected internal error occurred' },
      'Not saved: server error'
    )
  );
}
