import { WriteValidationError } from './note-writer.js';

export const MAX_MULTIPART_PARTS = 100;
export const MAX_MULTIPART_FILES = 30;
/** Maximum byte size for an `html` text field in multipart or JSON requests (5 MB). */
export const MAX_HTML_FIELD_BYTES = 5 * 1024 * 1024;
/** Maximum byte size for any non-HTML text field in multipart or JSON requests (1 MB). */
export const MAX_TEXT_FIELD_BYTES = 1 * 1024 * 1024;

export interface MultipartFilePart {
  fieldName: string;
  filename: string;
  hasExplicitFilename: boolean;
  contentType: string;
  data: Buffer;
}

export interface ParsedMultipartForm {
  fields: Map<string, string[]>;
  files: MultipartFilePart[];
}

const CR = 0x0d;
const LF = 0x0a;
const SPACE = 0x20;
const TAB = 0x09;
const HYPHEN = 0x2d;

function extractBoundary(contentType: string): string {
  const match = /;\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = (match?.[1] ?? match?.[2] ?? '').trim();
  if (!boundary || boundary.length > 200 || /[\r\n]/.test(boundary)) {
    throw new WriteValidationError('Invalid multipart/form-data boundary', 400);
  }
  return boundary;
}

/**
 * Checks what follows a `--boundary` marker in `buf` at offset `afterMarker`:
 * - `'close'` if followed by `--` (end of multipart payload)
 * - number >= 0 (byte offset of next part start) if followed by optional whitespace + CRLF/LF
 * - `null` if this occurrence is not a valid boundary delimiter (e.g. inside binary data)
 */
function inspectAfterBoundary(buf: Buffer, afterMarker: number): 'close' | number | null {
  if (afterMarker + 2 <= buf.length && buf[afterMarker] === HYPHEN && buf[afterMarker + 1] === HYPHEN) {
    return 'close';
  }
  let pos = afterMarker;
  while (pos < buf.length && (buf[pos] === SPACE || buf[pos] === TAB)) {
    pos += 1;
  }
  if (pos + 1 < buf.length && buf[pos] === CR && buf[pos + 1] === LF) {
    return pos + 2;
  }
  if (pos < buf.length && buf[pos] === LF) {
    return pos + 1;
  }
  return null;
}

/** Finds the first valid `--boundary` line in `buf` (allowing an optional preamble). */
function findFirstBoundary(buf: Buffer, delimiter: Buffer): { next: 'close' | number } | null {
  let pos = 0;
  while (pos <= buf.length - delimiter.length) {
    const idx = buf.indexOf(delimiter, pos);
    if (idx === -1) return null;
    const atLineStart = idx === 0 || buf[idx - 1] === LF;
    if (atLineStart) {
      const next = inspectAfterBoundary(buf, idx + delimiter.length);
      if (next !== null) {
        return { next };
      }
    }
    pos = idx + 1;
  }
  return null;
}

/**
 * Finds the next valid `--boundary` line starting at or after `from`, returning the exact end of
 * the current part's body (excluding the preceding CRLF or LF) and the position after the boundary.
 */
function findNextBoundary(
  buf: Buffer,
  delimiter: Buffer,
  from: number
): { partEnd: number; next: 'close' | number } | null {
  let pos = from;
  while (pos <= buf.length - delimiter.length) {
    const idx = buf.indexOf(delimiter, pos);
    if (idx === -1) return null;
    if (idx > from && buf[idx - 1] === LF) {
      const next = inspectAfterBoundary(buf, idx + delimiter.length);
      if (next !== null) {
        const partEnd = idx >= from + 2 && buf[idx - 2] === CR ? idx - 2 : idx - 1;
        return { partEnd, next };
      }
    }
    pos = idx + 1;
  }
  return null;
}

function findHeaderBodySplit(part: Buffer): { headerEnd: number; bodyStart: number } | null {
  const crlfIdx = part.indexOf('\r\n\r\n');
  const lfIdx = part.indexOf('\n\n');
  if (crlfIdx === -1 && lfIdx === -1) return null;
  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
    return { headerEnd: crlfIdx, bodyStart: crlfIdx + 4 };
  }
  return { headerEnd: lfIdx, bodyStart: lfIdx + 2 };
}

function decodeRfc5987Value(raw: string): string {
  const firstQuote = raw.indexOf("'");
  const secondQuote = firstQuote === -1 ? -1 : raw.indexOf("'", firstQuote + 1);
  const encoded = secondQuote === -1 ? raw : raw.slice(secondQuote + 1);
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

function parseContentDisposition(raw: string): { name?: string; filename?: string } {
  const trimmed = raw.trim();
  if (!/^form-data(?:\s*;|$)/i.test(trimmed)) {
    return {};
  }

  let name: string | undefined;
  let filename: string | undefined;
  let filenameStar: string | undefined;

  const paramRegex = /;\s*([a-zA-Z0-9_-]+\*?)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;\s]+))/g;
  let match: RegExpExecArray | null;
  while ((match = paramRegex.exec(trimmed)) !== null) {
    const key = match[1].toLowerCase();
    const rawVal = match[2] !== undefined ? match[2].replace(/\\(.)/g, '$1') : match[3];
    if (key === 'name') {
      name = rawVal;
    } else if (key === 'filename') {
      filename = rawVal;
    } else if (key === 'filename*') {
      filenameStar = decodeRfc5987Value(rawVal);
    }
  }

  return {
    name,
    filename: filenameStar !== undefined ? filenameStar : filename,
  };
}

/**
 * Binary-safe RFC 7578 `multipart/form-data` parser for `POST /api/inbox`.
 * Supports repeated field/file names, arbitrary file part names, RFC 5987 `filename*`,
 * and binary parts (photos, PDFs, etc.) without mutating or UTF-8-decoding file bytes.
 */
export function parseMultipartFormData(body: Buffer, contentType: string): ParsedMultipartForm {
  const boundary = extractBoundary(contentType);
  const delimiter = Buffer.from(`--${boundary}`, 'latin1');

  const first = findFirstBoundary(body, delimiter);
  if (!first) {
    throw new WriteValidationError('Malformed multipart/form-data body', 400);
  }

  const fields = new Map<string, string[]>();
  const fieldByteTotals = new Map<string, number>();
  const files: MultipartFilePart[] = [];

  let cursor = first.next;
  let partCount = 0;

  while (cursor !== 'close') {
    partCount += 1;
    if (partCount > MAX_MULTIPART_PARTS) {
      throw new WriteValidationError(`Too many multipart parts (maximum ${MAX_MULTIPART_PARTS})`, 400);
    }

    const next = findNextBoundary(body, delimiter, cursor);
    if (!next) {
      throw new WriteValidationError('Incomplete multipart/form-data body', 400);
    }

    const partBuf = body.subarray(cursor, next.partEnd);
    cursor = next.next;

    const split = findHeaderBodySplit(partBuf);
    if (!split) {
      throw new WriteValidationError('Malformed multipart/form-data part headers', 400);
    }

    const headerText = partBuf.subarray(0, split.headerEnd).toString('utf8').replace(/\r?\n[ \t]+/g, ' ');
    const headers: Record<string, string> = {};
    for (const line of headerText.split(/\r?\n/)) {
      const colon = line.indexOf(':');
      if (colon <= 0) continue;
      const key = line.slice(0, colon).trim().toLowerCase();
      const val = line.slice(colon + 1).trim();
      if (!headers[key]) headers[key] = val;
    }

    const disposition = headers['content-disposition'];
    if (!disposition) continue;
    const { name: fieldName, filename } = parseContentDisposition(disposition);
    if (!fieldName) continue;

    const partContentType = (headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    const partBody = partBuf.subarray(split.bodyStart);
    const isFile =
      filename !== undefined ||
      (partContentType !== '' && partContentType !== 'text/plain');

    if (isFile) {
      if (files.length >= MAX_MULTIPART_FILES) {
        throw new WriteValidationError(`Too many files in one request (maximum ${MAX_MULTIPART_FILES})`, 400);
      }
      const rawFilename = filename ?? '';
      files.push({
        fieldName,
        filename: rawFilename,
        hasExplicitFilename: rawFilename.trim().length > 0,
        contentType: partContentType,
        data: partBody,
      });
    } else {
      const maxFieldBytes = fieldName === 'html' ? MAX_HTML_FIELD_BYTES : MAX_TEXT_FIELD_BYTES;
      const nextBytes = (fieldByteTotals.get(fieldName) ?? 0) + partBody.byteLength;
      if (nextBytes > maxFieldBytes) {
        throw new WriteValidationError(
          fieldName === 'html'
            ? 'HTML field exceeds the 5 MB size limit'
            : `Field "${fieldName}" exceeds the 1 MB size limit`,
          413
        );
      }
      fieldByteTotals.set(fieldName, nextBytes);
      const value = partBody.toString('utf8');
      const existing = fields.get(fieldName);
      if (existing) {
        existing.push(value);
      } else {
        fields.set(fieldName, [value]);
      }
    }
  }

  return { fields, files };
}
