import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';
import type {
  BatchNoteItem,
  BatchNoteResult,
  OrganizeApplyItemInput,
  OrganizeApplyResponse,
  OrganizeDeleteResponse,
  OrganizeFilter,
  OrganizeFilterCounts,
  OrganizeJobItem,
  OrganizeJobMode,
  OrganizeJobResponse,
  OrganizeJobStatus,
  OrganizeJobSummary,
  OrganizeRetryResponse,
  OrganizeSelectionMode,
  OrganizeStatus,
  OrganizeSuggestion,
  OrganizeTargetsResponse,
  OrganizeUndoRecord,
  OrganizeUndoResponse,
  OrganizeUsage,
  RawJoplinItem,
  TitleDetail,
} from '../types/index.js';
import { CacheEntry, isConflictNote, noteCache } from './note-cache.js';
import { assertValidId, MAX_BATCH_SIZE, noteWriter, WriteValidationError } from './note-writer.js';
import { extractLinkedResourceIds } from './search-query.js';
import { markupLanguageOf, replaceMarkdownLinks } from './serializer.js';

/** Fixed document-type tag vocabulary allowed for Auto-organize suggestions. */
export const ORGANIZE_DOCUMENT_TYPE_TAGS = [
  'statement',
  'invoice',
  'receipt',
  'bill',
  'letter',
  'contract',
  'policy',
  'payslip',
  'tax',
  'certificate',
  'id-document',
  'manual',
  'warranty',
  'booking',
  'ticket',
  'quote',
  'report',
  'form',
  'medical',
  'other',
] as const;

const ORGANIZE_DOCUMENT_TYPE_TAG_SET = new Set<string>(ORGANIZE_DOCUMENT_TYPE_TAGS);

/** Supported title detail levels for Auto-organize and Auto-retitle. */
export const VALID_TITLE_DETAILS = ['short', 'standard', 'detailed'] as const;

/** Default title detail level for new jobs and one-off suggestions. */
export const DEFAULT_TITLE_DETAIL: TitleDetail = 'standard';

/** Soft character budgets per title detail level. */
export const TITLE_MAX_CHARS: Record<TitleDetail, number> = {
  short: 80,
  standard: 100,
  detailed: 140,
};

const MAX_UNIQUENESS_CHUNK_SIZE = 15;
const MAX_UNIQUENESS_EXCERPT_CHARS = 1200;
const MAX_UNIQUENESS_CONTEXT_NOTES = 5;
const UNIQUENESS_SYSTEM_HEADER = 'Task: Disambiguate colliding note titles.';
const RETITLE_SYSTEM_HEADER = 'You suggest concise English titles for personal notes and scanned documents.';

/** Returns true when `value` is a valid title detail level. */
export function isValidTitleDetail(value: unknown): value is TitleDetail {
  return value === 'short' || value === 'standard' || value === 'detailed';
}

/** Validates an optional `titleDetail` input, defaulting to `'standard'` and throwing 400 on unknown values. */
export function parseTitleDetail(value: unknown): TitleDetail {
  if (value === undefined) return DEFAULT_TITLE_DETAIL;
  if (isValidTitleDetail(value)) return value;
  throw new OrganizeValidationError('titleDetail must be short, standard, or detailed');
}

/** Normalizes a title for case- and whitespace-insensitive collision comparison. */
export function normalizeTitleKey(title: string): string {
  return title.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Returns the title-formatting rule block for the given title detail level. */
export function buildTitleRule(titleDetail: TitleDetail = DEFAULT_TITLE_DETAIL): string {
  const commonGuards =
    'Never repeat information already in the date (no "Nov 2024" next to 2024-11-30 unless the period differs from the date). ' +
    'Never put full account numbers in titles: last 4 digits only (e.g. "…3207"). ' +
    'When the content lists several cards/accounts/people (e.g. one combined statement filed once per card), use the one named in the current title or notebook path. ' +
    'NEVER include a file extension (.pdf, .png, .jpg, etc.).';

  if (titleDetail === 'short') {
    return (
      `Title detail level: short\n` +
      `- "title": ALWAYS write titles in English, formatted as "YYYY-MM-DD Issuer – Document type" (using an en-dash " – ", e.g. "2024-11-30 BOCHK – Statement"), ` +
      `where the date is the document's own date (from the document text, OCR, or filename) or else the note's created date. ` +
      `Keep titles concise (max ~${TITLE_MAX_CHARS.short} characters). ${commonGuards} ` +
      `When the note's current title is already meaningful and descriptive and already satisfies the short level, keep the current title unchanged (return it verbatim).`
    );
  }
  if (titleDetail === 'detailed') {
    return (
      `Title detail level: detailed\n` +
      `- "title": ALWAYS write titles in English. Start from "YYYY-MM-DD Issuer – Document type" (using an en-dash " – "), ` +
      `where the date is the document's own date (from the document text, OCR, or filename) or else the note's created date, ` +
      `and add up to 3 distinguishing details from the content after a second " – " when present: card/account last 4 digits ("…3207"), person ("Ting"), ` +
      `tax year or billing period when it differs from the document date ("2022-23", "Q3 2024"), or a short policy/invoice/reference number ` +
      `(e.g. "2023-10-26 HMRC – Self Assessment Tax Return – Ting, 2021-22, SA100"). ` +
      `If no distinguishing detail is available in the content, omit the extra part. Keep titles under ~${TITLE_MAX_CHARS.detailed} characters. ${commonGuards} ` +
      `Keep a meaningful descriptive current title unchanged ONLY when it already satisfies the detailed level (already includes the distinguishing details present in the content).`
    );
  }
  return (
    `Title detail level: standard\n` +
    `- "title": ALWAYS write titles in English. Start from "YYYY-MM-DD Issuer – Document type" (using an en-dash " – "), ` +
    `where the date is the document's own date (from the document text, OCR, or filename) or else the note's created date, ` +
    `and add the ONE detail that best tells this document apart from other documents of the same issuer and type after a second " – ", when the content has one: ` +
    `card/account last 4 digits ("…3207"), person ("Ting"), tax year or period when it differs from the document date ("2022-23", "Q3 2024"), or a short policy/invoice/reference number. ` +
    `Format: "YYYY-MM-DD Issuer – Document type – Detail" (e.g. "2023-10-26 HMRC – Self Assessment Tax Return – Ting 2021-22", "2026-05-12 PrimeCredit – Credit Card Statement – …3207"). ` +
    `If no distinguishing detail is available in the content, omit the third part (same as short). Keep titles under ~${TITLE_MAX_CHARS.standard} characters. ${commonGuards} ` +
    `Keep a meaningful descriptive current title unchanged ONLY when it already satisfies the standard level (already includes the distinguishing detail when the content has one).`
  );
}

/** Builds the system instruction preamble for full Auto-organize jobs at the given title detail level. */
export function buildOrganizeInstructions(titleDetail: TitleDetail = DEFAULT_TITLE_DETAIL): string {
  return `You organize personal notes and scanned document notes into a user's existing Joplin taxonomy.
Return ONLY a valid JSON object matching this exact schema:
{
  "title": string,
  "notebookId": string,
  "tags": string[],
  "confidence": number,
  "documentDate": string | null,
  "reason": string
}

Rules:
${buildTitleRule(titleDetail)}
- "notebookId": MUST be one of the allowed target notebook IDs listed below. NEVER suggest an excluded notebook ID.
- "tags": At most 2 lowercase-hyphenated tags: first, exactly one document type from [${ORGANIZE_DOCUMENT_TYPE_TAGS.join(', ')}]; plus optionally one issuer tag (lowercase, hyphenated, e.g. "hsbc", "hang-seng", "john-lewis"). Existing account tags listed below may still be used when they clearly fit.
- "confidence": Number from 0 to 1 reflecting your certainty (use < 0.7 when ambiguous or uncertain).
- "documentDate": Document date formatted as "YYYY-MM-DD", or null if none is found.
- "reason": One short English sentence explaining the suggestion.`;
}

/** Builds the system prompt for retitle-only jobs and the editor's one-off suggestion. */
export function buildRetitleSystemPrompt(titleDetail: TitleDetail = DEFAULT_TITLE_DETAIL): string {
  return `${RETITLE_SYSTEM_HEADER}
Return ONLY a valid JSON object matching this exact schema:
{ "title": string, "confidence": number, "reason": string }

Rules:
${buildTitleRule(titleDetail)}
- "confidence": Number from 0 to 1 reflecting certainty.
- "reason": One short English sentence explaining the suggestion.`;
}

/** Builds the system prompt for disambiguating a group of colliding note titles. */
export function buildUniquenessSystemPrompt(titleDetail: TitleDetail = DEFAULT_TITLE_DETAIL): string {
  const maxChars = Math.max(TITLE_MAX_CHARS[titleDetail], 100);
  return `${UNIQUENESS_SYSTEM_HEADER}
Title detail level: ${titleDetail}
Several notes received the same title (or matched an existing note's title). Give each requested note a DISTINCT English title in the same format by adding the distinguishing detail from its excerpt (card/account last 4 digits "…3207", person, tax year or period when it differs from the date, or short policy/invoice/reference number).

Return ONLY a valid JSON object matching this exact schema:
{
  "titles": {
    "<noteId>": "<distinct English title>"
  }
}

Rules:
- Include EVERY requested note id as a key in "titles" with a non-empty string value.
- Every returned title MUST be unique (case- and whitespace-insensitive) and MUST differ from any listed existing note titles (which cannot be renamed).
- Keep the existing "YYYY-MM-DD Issuer – Document type" format and append the distinguishing detail after " – " (max ~${maxChars} characters).
- Never repeat information already in the date unless the period differs from the date.
- Never put full account numbers in titles: last 4 digits only ("…1234").
- NEVER include a file extension (.pdf, .png, .jpg, etc.).`;
}

export interface UniquenessTargetNote {
  noteId: string;
  createdDate: string;
  currentTitle: string;
  /** Notebook path; tells copies of one combined document filed per card/account apart */
  notebookPath?: string;
  currentSuggestion: string;
  excerpt: string;
}

export interface UniquenessExistingNote {
  createdDate: string;
  title: string;
  excerpt: string;
}

/** Builds the user prompt for one uniqueness disambiguation chunk. */
export function buildUniquenessUserPrompt(input: {
  collidingTitle: string;
  targetNotes: UniquenessTargetNote[];
  existingNotes?: UniquenessExistingNote[];
  alreadyTakenTitles?: string[];
}): string {
  const lines: string[] = [`Colliding title: ${sanitizeLine(input.collidingTitle)}`];

  if (input.existingNotes && input.existingNotes.length > 0) {
    lines.push('', 'Existing notes with this title (do NOT rename these; returned titles must differ from them):');
    for (const ex of input.existingNotes) {
      lines.push(
        `--- EXISTING NOTE ---`,
        `title: ${sanitizeLine(ex.title)}`,
        `createdDate: ${ex.createdDate}`,
        `excerpt: ${ex.excerpt || '(empty)'}`
      );
    }
  }

  if (input.alreadyTakenTitles && input.alreadyTakenTitles.length > 0) {
    lines.push('', 'Already used titles to avoid:', ...input.alreadyTakenTitles.map((t) => `- ${sanitizeLine(t)}`));
  }

  lines.push('', 'Notes to give distinct titles:');
  for (const target of input.targetNotes) {
    lines.push(
      `--- NOTE ${target.noteId} ---`,
      `id: ${target.noteId}`,
      `createdDate: ${target.createdDate}`,
      `currentTitle: ${sanitizeLine(target.currentTitle) || '(untitled)'}`,
      ...(target.notebookPath ? [`notebook: ${sanitizeLine(target.notebookPath)}`] : []),
      `currentSuggestion: ${sanitizeLine(target.currentSuggestion)}`,
      `excerpt: ${target.excerpt || '(empty)'}`
    );
  }

  return lines.join('\n');
}

/** Verbatim system prompt instructions template (short level) kept for backward compatibility. */
export const ORGANIZE_SYSTEM_INSTRUCTIONS = buildOrganizeInstructions('short');

/** Smaller prompt used for retitle-only jobs (short level) kept for backward compatibility. */
export const RETITLE_SYSTEM_INSTRUCTIONS = buildRetitleSystemPrompt('short');

const MAX_BODY_CHARS = 2000;
const MAX_OCR_CHARS = 6000;
const MIN_INDEX_OCR_CHARS = 150;
const MAX_SIMILAR_NOTES = 5;
const SIMILARITY_THRESHOLD = 0.05;
const SIMILARITY_TOKEN_SOURCE = '[a-z]{3,}|\\d{4,}|[\\u4e00-\\u9fff]{2}';
const MAX_EXAMPLES_PER_NOTEBOOK = 8;
const MAX_SYSTEM_TAGS = 300;
const MAX_TITLE_CHARS = 80;
const MAX_REASON_CHARS = 240;
const REQUEST_TIMEOUT_MS = 60_000;
const PERSIST_DEBOUNCE_MS = 300;
export const MAX_RETAINED_JOBS = 20;
export const MAX_ORGANIZE_NOTES = 25_000;
export const MAX_EXCLUDED_NOTEBOOKS = 5_000;
export const VERY_HIGH_CONFIDENCE_THRESHOLD = 0.85;
export const HIGH_CONFIDENCE_THRESHOLD = 0.7;
const ORGANIZE_INDEX_FILE = 'index.json';
const OWNER_KEY_RE = /^[A-Za-z0-9_-]+$/;
const SAFE_JOB_ID_RE = /^[0-9a-f]{32}$|^[0-9a-f-]{16,64}$/i;
const NON_RETRYABLE_ERROR_RE =
  /\bskipped\b|\btrashed\b|duplicate copy|^note not found$|^encrypted notes cannot|^conflict copies cannot/i;
/** Preflight marker for a duplicate copy of a filed note: never organized, whatever its live state. */
const DUPLICATE_COPY_RE = /duplicate copy/i;
const DOC_EXTENSION_RE = /\.(pdf|png|jpe?g|tiff?|bmp|webp|heic|heif|gif)$/i;
const SCANNER_TITLE_PATTERNS: RegExp[] = [
  DOC_EXTENSION_RE,
  /^(img|dsc|scan|scanned|doc|document|image|photo|camscanner|screenshot|untitled)([_\-\s]*\d*)?$/i,
  /^(img|dsc|scan|camscanner|screenshot)[_\-\s]+\S+$/i,
  /^[\d_\-.:/ T]+$/,
  /^\d{4}[_-]\d{2}[_-]\d{2}(?:[_T\- ]\d{2}){1,4}(?:_\d+)?$/,
];

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LlmCompletionResult {
  content: string;
  usage?: Partial<OrganizeUsage>;
}

export type LlmCompletionFn = (messages: LlmMessage[], signal: AbortSignal) => Promise<LlmCompletionResult>;

export interface OrganizerDeps {
  aiBaseUrl?: string | null;
  aiApiKey?: string | null;
  aiModel?: string | null;
  aiConcurrency?: number;
  aiFake?: boolean;
  aiFakeDelayMs?: number;
  cacheDir?: string | null;
  completionFn?: LlmCompletionFn;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  retryBaseDelayMs?: number;
  maxRetries?: number;
}

interface StartJobInput {
  noteIds?: unknown;
  sourceNotebookIds?: unknown;
  includeSubNotebooks?: unknown;
  excludeNotebookIds?: unknown;
  mode?: unknown;
  titleDetail?: unknown;
}

interface InternalJobItem extends OrganizeJobItem {
  systemRetryCount?: number;
}

interface InternalOrganizeJob {
  id: string;
  mode: OrganizeJobMode;
  titleDetail: TitleDetail;
  ownerKey: string;
  status: OrganizeJobStatus;
  error?: string;
  excludeNotebookIds: string[];
  allowedNotebookIds: string[];
  systemPrompt: string;
  items: InternalJobItem[];
  usage: OrganizeUsage;
  lastUndo: OrganizeUndoRecord | null;
  createdAt: number;
  updatedAt: number;
}

interface PersistedJobFileV1 {
  version: 1;
  job: InternalOrganizeJob;
}

interface PersistedJobFileV2 {
  version: 2;
  job: InternalOrganizeJob;
}

interface PersistedLegacyJobsV2 {
  version: 2;
  jobs: InternalOrganizeJob[];
}

interface PersistedOrganizeIndexFile {
  version: 2;
  jobs: OrganizeJobSummary[];
}

interface OwnerJobState {
  summaries: OrganizeJobSummary[];
  loadedJobs: Map<string, InternalOrganizeJob>;
  lastViewedFinishedJobId: string | null;
}

interface PersistTimerEntry {
  ownerKey: string;
  jobId: string;
  timer: NodeJS.Timeout;
}

interface ParsedNotebookSpec {
  id: string;
  path: string;
  examples: string[];
}

export class OrganizeValidationError extends WriteValidationError {
  constructor(message: string, status = 400, details?: unknown) {
    super(message, status, details);
    this.name = 'OrganizeValidationError';
  }
}

/**
 * Returns true when a title looks like a raw scanner/camera filename or placeholder rather than
 * a human-written note title.
 */
export function isScannerStyleTitle(title: string): boolean {
  const trimmed = title.trim();
  if (!trimmed) return true;
  return SCANNER_TITLE_PATTERNS.some((re) => re.test(trimmed));
}

function sanitizeLine(raw: string): string {
  return raw.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function formatIsoDate(ts: number): string {
  const date = new Date(Number.isFinite(ts) && ts > 0 ? ts : 0);
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() < 1970) {
    return new Date().toISOString().slice(0, 10);
  }
  return date.toISOString().slice(0, 10);
}

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * Removes URLs, HTML tags/links, and Joplin resource links (`:/id`) from a note body while preserving
 * human-readable link text, capped to `maxChars`.
 */
export function stripLinksFromBody(body: string, markupLanguage = 1, maxChars = MAX_BODY_CHARS): string {
  if (!body) return '';
  let text = body;
  if (markupLanguage === 2) {
    text = text
      .replace(/<\/?a\b[^<>]*>/gi, '')
      .replace(/<img\b[^<>]*>/gi, (tag) => {
        const alt = /\balt=(?:"([^"]*)"|'([^']*)')/i.exec(tag);
        return alt ? (alt[1] ?? alt[2] ?? '') : ' ';
      })
      .replace(/<[^<>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"');
  } else if (text.includes('[')) {
    if (text.includes('![')) {
      text = replaceMarkdownLinks(text, { images: true, keepLabel: true, allowEmptyLabel: true });
    }
    text = replaceMarkdownLinks(text, { images: false, keepLabel: true, allowEmptyLabel: true });
  }
  text = text
    .replace(/:\/[0-9a-fA-F]{32}/g, ' ')
    .replace(/https?:\/\/[^\s)>"']+/gi, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+(\n)?/g, (m, nl) => (nl ? '\n' : m))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars - 1).trimEnd()}…`;
  }
  return text;
}

/** Computes `Path / Child` for all active non-encrypted notebooks in `entry`. */
function buildNotebookPaths(entry: CacheEntry): {
  pathById: Map<string, string>;
  activeNonEncryptedIds: Set<string>;
} {
  const deletedIds = new Set<string>();
  const activeMap = new Map<string, RawJoplinItem>();
  for (const nb of entry.notebooks.values()) {
    if (nb.deletedTime && nb.deletedTime > 0) {
      deletedIds.add(nb.id);
    } else {
      activeMap.set(nb.id, nb);
    }
  }

  // Mark sub-notebooks whose ancestors are trashed or encrypted cleanly
  const isDeletedOrCycle = (id: string): boolean => {
    const seen = new Set<string>();
    let cur = id;
    while (cur && !seen.has(cur)) {
      if (deletedIds.has(cur)) return true;
      seen.add(cur);
      const nb = activeMap.get(cur);
      if (!nb) break;
      cur = nb.parentId;
    }
    return false;
  };

  const pathById = new Map<string, string>();
  const activeNonEncryptedIds = new Set<string>();

  for (const nb of activeMap.values()) {
    if (isDeletedOrCycle(nb.id)) continue;
    const segments: string[] = [];
    const seen = new Set<string>();
    let cur: RawJoplinItem | undefined = nb;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      const label =
        cur.properties.encryption_applied === '1'
          ? 'Encrypted notebook'
          : sanitizeLine(cur.title) || 'Untitled Notebook';
      segments.unshift(label);
      cur = cur.parentId ? activeMap.get(cur.parentId) : undefined;
    }
    pathById.set(nb.id, segments.join(' / '));
    if (nb.properties.encryption_applied !== '1') {
      activeNonEncryptedIds.add(nb.id);
    }
  }

  return { pathById, activeNonEncryptedIds };
}

function isNotebookTrashed(entry: CacheEntry, notebookId: string): boolean {
  const seen = new Set<string>();
  let curId = notebookId;
  while (curId && !seen.has(curId)) {
    seen.add(curId);
    const nb = entry.notebooks.get(curId);
    if (!nb) return false;
    if (nb.deletedTime && nb.deletedTime > 0) return true;
    curId = nb.parentId;
  }
  return false;
}

/** True when the note was deleted or trashed after the job ran, so its suggestion can no longer be applied. */
function isNoteGone(entry: CacheEntry | null, noteId: string): boolean {
  if (!entry) return false;
  const note = entry.notes.get(noteId);
  return !note || note.deletedTime > 0 || Boolean(note.parentId && isNotebookTrashed(entry, note.parentId));
}

function resolveNotebookPath(entry: CacheEntry, notebookId: string, pathById: Map<string, string>): string {
  if (!notebookId) return '';
  const direct = pathById.get(notebookId);
  if (direct) return direct;
  const nb = entry.notebooks.get(notebookId);
  if (!nb) return '';
  if (nb.deletedTime > 0 || isNotebookTrashed(entry, notebookId)) {
    return `${sanitizeLine(nb.title) || 'Trashed Notebook'} (Trashed)`;
  }
  return nb.properties.encryption_applied === '1' ? 'Encrypted notebook' : sanitizeLine(nb.title);
}

function classifyRetryability(
  item: InternalJobItem,
  entry: CacheEntry | null
): { retryable: boolean; reason?: string; liveNote?: RawJoplinItem } {
  if (item.error && DUPLICATE_COPY_RE.test(item.error)) {
    return { retryable: false, reason: item.error };
  }
  // Every other skip reason (missing, encrypted, conflict copy, trashed) is live state, so re-check it:
  // a note restored from the trash can be organized again.
  if (entry) {
    const liveNote = entry.notes.get(item.noteId);
    if (!liveNote) {
      return { retryable: false, reason: 'Note not found' };
    }
    if (liveNote.properties.encryption_applied === '1') {
      return { retryable: false, reason: 'Encrypted notes cannot be read or organized' };
    }
    if (isConflictNote(liveNote)) {
      return { retryable: false, reason: 'Conflict copies cannot be auto-organized here' };
    }
    if (liveNote.deletedTime > 0 || (liveNote.parentId && isNotebookTrashed(entry, liveNote.parentId))) {
      return { retryable: false, reason: 'Trashed notes cannot be organized' };
    }
    return { retryable: true, liveNote };
  }
  if (item.skipped) {
    return { retryable: false, reason: item.error || 'Skipped note' };
  }
  if (item.error && NON_RETRYABLE_ERROR_RE.test(item.error)) {
    return { retryable: false, reason: item.error };
  }
  return { retryable: true };
}

function computeJobSummary(job: InternalOrganizeJob): OrganizeJobSummary {
  let done = 0;
  let failed = 0;
  let appliedCount = 0;
  for (const item of job.items) {
    if (item.status === 'done') done++;
    else if (item.status === 'failed') failed++;
    if (item.applied) appliedCount++;
  }
  return {
    id: job.id,
    mode: job.mode ?? 'organize',
    titleDetail: isValidTitleDetail(job.titleDetail) ? job.titleDetail : 'short',
    status: job.status,
    ...(job.error ? { error: job.error } : {}),
    progress: {
      total: job.items.length,
      done,
      failed,
    },
    appliedCount,
    usage: {
      promptTokens: job.usage?.promptTokens ?? 0,
      completionTokens: job.usage?.completionTokens ?? 0,
      totalTokens: job.usage?.totalTokens ?? 0,
    },
    canUndo: Boolean(job.lastUndo && job.lastUndo.items.length > 0),
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

function sortSummariesNewestFirst(summaries: OrganizeJobSummary[]): void {
  summaries.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
}

function normalizeLoadedJob(raw: InternalOrganizeJob): InternalOrganizeJob {
  if (raw.mode !== 'retitle') raw.mode = 'organize';
  if (!isValidTitleDetail(raw.titleDetail)) raw.titleDetail = 'short';
  for (const item of raw.items) {
    if (item.status === 'running') {
      item.status = 'pending';
    }
  }
  if (!raw.usage) {
    raw.usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  }
  if (!Array.isArray(raw.excludeNotebookIds)) {
    raw.excludeNotebookIds = [];
  }
  if (!Array.isArray(raw.allowedNotebookIds)) {
    raw.allowedNotebookIds = [];
  }
  if (raw.lastUndo === undefined) {
    raw.lastUndo = null;
  }
  return raw;
}

/**
 * Builds the deterministic system prompt from the current account taxonomy (notebook tree + up to 8
 * non-scanner example titles per notebook + existing tags). Stored once per job so every API request
 * in the job uses the byte-identical system prompt for provider prompt caching.
 */
export function buildOrganizeSystemPrompt(
  entry: CacheEntry,
  excludeNotebookIds: ReadonlySet<string>,
  titleDetail: TitleDetail = DEFAULT_TITLE_DETAIL
): { systemPrompt: string; allowedNotebookIds: string[]; pathById: Map<string, string> } {
  const { pathById, activeNonEncryptedIds } = buildNotebookPaths(entry);

  // Collect up to 8 non-scanner example titles per allowed notebook (sorted deterministically)
  const notesByNotebook = new Map<string, RawJoplinItem[]>();
  for (const note of entry.notes.values()) {
    if (note.deletedTime > 0 || isConflictNote(note) || note.properties.encryption_applied === '1') {
      continue;
    }
    if (!note.parentId || !activeNonEncryptedIds.has(note.parentId)) continue;
    const list = notesByNotebook.get(note.parentId) ?? [];
    list.push(note);
    notesByNotebook.set(note.parentId, list);
  }

  const allowedSpecs: ParsedNotebookSpec[] = [];
  const excludedLines: string[] = [];

  const sortedNotebookIds = [...activeNonEncryptedIds].sort((a, b) => {
    const pa = pathById.get(a) ?? '';
    const pb = pathById.get(b) ?? '';
    return pa.localeCompare(pb) || a.localeCompare(b);
  });

  for (const nbId of sortedNotebookIds) {
    const path = pathById.get(nbId) ?? nbId;
    if (excludeNotebookIds.has(nbId)) {
      excludedLines.push(`- ${nbId} | ${path}`);
      continue;
    }
    const candidates = (notesByNotebook.get(nbId) ?? []).sort(
      (a, b) =>
        (b.userUpdatedTime || b.updatedTime) - (a.userUpdatedTime || a.updatedTime) || a.id.localeCompare(b.id)
    );
    const examples: string[] = [];
    const seenTitles = new Set<string>();
    for (const n of candidates) {
      const clean = sanitizeLine(n.title);
      if (!clean || isScannerStyleTitle(clean)) continue;
      const key = clean.toLowerCase();
      if (seenTitles.has(key)) continue;
      seenTitles.add(key);
      examples.push(clean.length > 80 ? `${clean.slice(0, 79)}…` : clean);
      if (examples.length >= MAX_EXAMPLES_PER_NOTEBOOK) break;
    }
    allowedSpecs.push({ id: nbId, path, examples });
  }

  const tagTitles: string[] = [];
  const seenTags = new Set<string>();
  const sortedTags = [...entry.tags.values()]
    .filter((t) => t.properties.encryption_applied !== '1' && t.deletedTime === 0)
    .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  for (const tag of sortedTags) {
    const clean = sanitizeLine(tag.title).toLowerCase();
    if (!clean || seenTags.has(clean)) continue;
    seenTags.add(clean);
    tagTitles.push(clean);
    if (tagTitles.length >= MAX_SYSTEM_TAGS) break;
  }

  const allowedSection =
    allowedSpecs.length > 0
      ? allowedSpecs
          .map((spec) =>
            spec.examples.length > 0
              ? `- ${spec.id} | ${spec.path} | examples: ${spec.examples.map((ex) => JSON.stringify(ex)).join(', ')}`
              : `- ${spec.id} | ${spec.path}`
          )
          .join('\n')
      : '- (none — keep current notebook)';

  const sections: string[] = [
    buildOrganizeInstructions(titleDetail),
    '',
    'Allowed target notebooks (id | Path | example titles):',
    allowedSection,
  ];

  if (excludedLines.length > 0) {
    sections.push('', 'Excluded target notebooks (NEVER choose these notebookId values):', ...excludedLines);
  }

  sections.push('', 'Existing tags:', tagTitles.length > 0 ? tagTitles.join(', ') : '(none)');

  return {
    systemPrompt: sections.join('\n'),
    allowedNotebookIds: allowedSpecs.map((s) => s.id),
    pathById,
  };
}

export interface SimilarNoteHint {
  noteId: string;
  notebookId: string;
  notebookPath: string;
  title: string;
  similarity: number;
}

export interface NoteSimilarityIndex {
  readonly size: number;
  findSimilar(ocrText: string, limit?: number): SimilarNoteHint[];
}

function detachTokenString(token: string): string {
  // Break V8 SlicedString references >= 13 chars so vocabulary maps never retain 6 KB OCR buffers
  return token.length >= 13 ? Buffer.from(token, 'utf8').toString('utf8') : token;
}

/**
 * Builds an in-memory TF-IDF cosine-similarity index over already-filed notes that have at least
 * 150 characters of attachment OCR text. Uses flat typed arrays for inverted postings so indexing
 * ~3,000 notes fits comfortably inside the container's 768 MB memory budget.
 */
export function buildNoteSimilarityIndex(
  entry: CacheEntry,
  options: {
    excludeNotebookIds?: ReadonlySet<string>;
    excludeNoteIds?: ReadonlySet<string>;
  } = {}
): NoteSimilarityIndex {
  const excludeNotebookIds = options.excludeNotebookIds ?? new Set<string>();
  const excludeNoteIds = options.excludeNoteIds ?? new Set<string>();
  const { pathById, activeNonEncryptedIds } = buildNotebookPaths(entry);

  const docNoteIds: string[] = [];
  const docNotebookIds: string[] = [];
  const docTitles: string[] = [];
  const rawDf = new Map<string, number>();

  for (const note of entry.notes.values()) {
    if (note.deletedTime > 0 || isConflictNote(note) || note.properties.encryption_applied === '1') {
      continue;
    }
    if (!note.parentId || !activeNonEncryptedIds.has(note.parentId)) continue;
    if (excludeNotebookIds.has(note.parentId) || excludeNoteIds.has(note.id)) continue;

    const ocr = noteCache.getAttachmentTextFromEntry(entry, note.id, { maxChars: MAX_OCR_CHARS });
    if (ocr.length < MIN_INDEX_OCR_CHARS) continue;

    docNoteIds.push(note.id);
    docNotebookIds.push(note.parentId);
    const cleanTitle = sanitizeLine(note.title) || '(untitled)';
    docTitles.push(cleanTitle.length > MAX_TITLE_CHARS ? `${cleanTitle.slice(0, MAX_TITLE_CHARS - 1)}…` : cleanTitle);

    const lower = ocr.toLowerCase();
    const re = new RegExp(SIMILARITY_TOKEN_SOURCE, 'g');
    const seen = new Set<string>();
    let match: RegExpExecArray | null;
    while ((match = re.exec(lower)) !== null) {
      seen.add(match[0]);
    }
    for (const token of seen) {
      const prev = rawDf.get(token);
      if (prev === undefined) {
        rawDf.set(detachTokenString(token), 1);
      } else {
        rawDf.set(token, prev + 1);
      }
    }
  }

  const N = docNoteIds.length;
  const termToId = new Map<string, number>();
  const dfList: number[] = [];
  for (const [token, df] of rawDf) {
    if (df < 2 || df >= N) continue;
    termToId.set(token, dfList.length);
    dfList.push(df);
  }
  rawDf.clear();

  const V = dfList.length;
  if (N < 2 || V === 0) {
    return {
      size: N,
      findSimilar: () => [],
    };
  }

  const idf = new Float64Array(V);
  const termOffsets = new Uint32Array(V + 1);
  let nnz = 0;
  for (let t = 0; t < V; t++) {
    const df = dfList[t];
    idf[t] = Math.log(N / df);
    termOffsets[t] = nnz;
    nnz += df;
  }
  termOffsets[V] = nnz;

  const cursor = new Uint32Array(termOffsets);
  const postingDocIds = new Uint32Array(nnz);
  const postingWeights = new Float64Array(nnz);
  const docNorms = new Float64Array(N);

  const tfMap = new Map<number, number>();
  for (let docIdx = 0; docIdx < N; docIdx++) {
    const ocr = noteCache.getAttachmentTextFromEntry(entry, docNoteIds[docIdx], { maxChars: MAX_OCR_CHARS });
    const lower = ocr.toLowerCase();
    const re = new RegExp(SIMILARITY_TOKEN_SOURCE, 'g');
    tfMap.clear();
    let match: RegExpExecArray | null;
    while ((match = re.exec(lower)) !== null) {
      const termId = termToId.get(match[0]);
      if (termId !== undefined) {
        tfMap.set(termId, (tfMap.get(termId) ?? 0) + 1);
      }
    }

    let sumSq = 0;
    for (const [termId, tf] of tfMap) {
      const weight = (1 + Math.log(tf)) * idf[termId];
      sumSq += weight * weight;
      const pos = cursor[termId]++;
      postingDocIds[pos] = docIdx;
      postingWeights[pos] = weight;
    }
    docNorms[docIdx] = Math.sqrt(sumSq) || 1;
  }

  return {
    size: N,
    findSimilar(ocrText: string, limit = MAX_SIMILAR_NOTES): SimilarNoteHint[] {
      if (!ocrText || limit <= 0) return [];
      const lower = ocrText.toLowerCase();
      const re = new RegExp(SIMILARITY_TOKEN_SOURCE, 'g');
      const qTf = new Map<number, number>();
      let match: RegExpExecArray | null;
      while ((match = re.exec(lower)) !== null) {
        const termId = termToId.get(match[0]);
        if (termId !== undefined) {
          qTf.set(termId, (qTf.get(termId) ?? 0) + 1);
        }
      }
      if (qTf.size === 0) return [];

      let qNormSq = 0;
      const dots = new Float64Array(N);
      for (const [termId, tf] of qTf) {
        const qw = (1 + Math.log(tf)) * idf[termId];
        qNormSq += qw * qw;
        const start = termOffsets[termId];
        const end = termOffsets[termId + 1];
        for (let p = start; p < end; p++) {
          dots[postingDocIds[p]] += qw * postingWeights[p];
        }
      }
      const qNorm = Math.sqrt(qNormSq) || 1;

      const candidates: Array<{ docIdx: number; similarity: number }> = [];
      for (let docIdx = 0; docIdx < N; docIdx++) {
        const dot = dots[docIdx];
        if (dot <= 0) continue;
        const similarity = dot / (qNorm * docNorms[docIdx]);
        if (similarity > SIMILARITY_THRESHOLD) {
          candidates.push({ docIdx, similarity });
        }
      }
      candidates.sort(
        (a, b) => b.similarity - a.similarity || docNoteIds[a.docIdx].localeCompare(docNoteIds[b.docIdx])
      );

      return candidates.slice(0, limit).map(({ docIdx, similarity }) => {
        const notebookId = docNotebookIds[docIdx];
        return {
          noteId: docNoteIds[docIdx],
          notebookId,
          notebookPath: pathById.get(notebookId) ?? notebookId,
          title: docTitles[docIdx],
          similarity,
        };
      });
    },
  };
}

/**
 * Builds the per-note user message with current title, notebook path, created date, stripped body,
 * attachment filenames, OCR text, and optional similar filed notes.
 */
export function buildOrganizeUserPrompt(input: {
  currentTitle: string;
  currentNotebookId: string;
  currentNotebookPath: string;
  createdDate: string;
  bodyText: string;
  attachmentFilenames: string[];
  ocrText: string;
  similarNotes?: SimilarNoteHint[];
}): string {
  const lines = [
    `Current title: ${sanitizeLine(input.currentTitle) || '(untitled)'}`,
    `Current notebook: ${input.currentNotebookPath || '(none)'} (id: ${input.currentNotebookId || 'none'})`,
    `Created date: ${input.createdDate}`,
    'Body text:',
    input.bodyText || '(empty)',
    'Attachment filenames:',
    input.attachmentFilenames.length > 0 ? input.attachmentFilenames.join(', ') : '(none)',
    'Attachment OCR text:',
    input.ocrText || '(none)',
  ];

  const neighbours = input.ocrText.trim()
    ? (input.similarNotes ?? []).filter((n) => n.similarity > SIMILARITY_THRESHOLD).slice(0, MAX_SIMILAR_NOTES)
    : [];

  if (neighbours.length > 0) {
    lines.push(
      '',
      'Similar notes already filed by the user (by attachment text; usually the same issuer belongs in the same notebook):',
      ...neighbours.map((n) => {
        const cleanTitle = sanitizeLine(n.title) || '(untitled)';
        const shortTitle =
          cleanTitle.length > MAX_TITLE_CHARS ? `${cleanTitle.slice(0, MAX_TITLE_CHARS - 1)}…` : cleanTitle;
        return `- ${n.notebookPath} (id: ${n.notebookId}) | "${shortTitle}" | similarity ${n.similarity.toFixed(2)}`;
      })
    );
  }

  return lines.join('\n');
}

export function buildRetitleUserPrompt(input: {
  currentTitle: string;
  /** Notebook path of the note; names the card/account when one document is filed per card */
  notebookPath?: string;
  createdDate: string;
  bodyText: string;
  attachmentFilenames: string[];
  ocrText: string;
}): string {
  return [
    `Current title: ${sanitizeLine(input.currentTitle) || '(untitled)'}`,
    ...(input.notebookPath ? [`Notebook: ${sanitizeLine(input.notebookPath)}`] : []),
    `Created date: ${input.createdDate}`,
    'Body text:',
    input.bodyText || '(empty)',
    'Attachment filenames:',
    input.attachmentFilenames.length > 0 ? input.attachmentFilenames.join(', ') : '(none)',
    'Attachment OCR text:',
    input.ocrText || '(none)',
  ].join('\n');
}

function unwrapJsonContent(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('```') && trimmed.endsWith('```') && trimmed.length >= 6) {
    return trimmed.slice(3, -3).replace(/^json/i, '').trim();
  }
  return trimmed;
}

function normalizeSuggestedTitle(rawTitle: string, currentTitle: string, maxChars = MAX_TITLE_CHARS): string {
  const singleLine = sanitizeLine(rawTitle);
  const currentSingle = sanitizeLine(currentTitle);
  if (currentSingle && singleLine === currentSingle) {
    return currentSingle;
  }
  const withoutExt = singleLine.replace(DOC_EXTENSION_RE, '').trim();
  const finalTitle = withoutExt || singleLine;
  if (finalTitle.length <= maxChars) return finalTitle;
  const sliced = finalTitle.slice(0, maxChars);
  const minSpace = Math.floor(maxChars * 0.6);
  const lastSpace = sliced.lastIndexOf(' ');
  const cut = (lastSpace >= minSpace ? sliced.slice(0, lastSpace) : sliced).trim();
  // A cut right after a " – " separator (or "&", ",", "(") would leave it dangling at the end
  return cut.replace(/[\s–—\-,&/:;(+]+$/u, '') || cut;
}

export interface ValidationOutcome {
  ok: true;
  suggestion: OrganizeSuggestion;
}

export interface ValidationFailure {
  ok: false;
  error: string;
}

/**
 * Normalizes a suggested tag to lowercase-hyphenated form (`"John Lewis"` -> `"john-lewis"`).
 */
export function normalizeOrganizeTag(raw: string): string {
  return sanitizeLine(raw)
    .toLowerCase()
    .replace(/^#+/, '')
    .replace(/[\s_/]+/g, '-')
    .replace(/[^\p{L}\p{N}-]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** An issuer tag is only suggested once that issuer appears in this many of a job's notes */
export const MIN_ISSUER_TAG_NOTES = 3;

/**
 * Returns a predicate for the tags a job shows: document-type tags and tags that already exist in
 * the account always, any other (issuer) tag only when it occurs in at least `minCount` of the job's
 * suggestions, so a large backlog doesn't create one tag per one-off issuer. Counts grow while a job
 * runs, so an issuer can appear once it recurs.
 */
export function recurringTagFilter(
  items: ReadonlyArray<{ suggestion?: { tags: string[] } | null }>,
  existingTags: ReadonlySet<string>,
  minCount = MIN_ISSUER_TAG_NOTES
): (tag: string) => boolean {
  const counts = new Map<string, number>();
  for (const item of items) {
    for (const tag of new Set(item.suggestion?.tags ?? [])) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  return (tag) => ORGANIZE_DOCUMENT_TYPE_TAG_SET.has(tag) || existingTags.has(tag) || (counts.get(tag) ?? 0) >= minCount;
}

/**
 * Strictly validates and normalizes a model's JSON output. Unknown or excluded `notebookId`
 * values fall back to `currentNotebookId` with `confidence = 0`.
 * Tags are normalized to lowercase-hyphenated and capped to at most one document type from
 * `ORGANIZE_DOCUMENT_TYPE_TAGS` plus at most one other (issuer/existing) tag.
 */
export function parseAndValidateSuggestion(
  rawContent: string,
  context: {
    currentTitle: string;
    currentNotebookId: string;
    allowedNotebookIds: ReadonlySet<string>;
    titleDetail?: TitleDetail;
  }
): ValidationOutcome | ValidationFailure {
  let parsed: unknown;
  try {
    parsed = JSON.parse(unwrapJsonContent(rawContent));
  } catch {
    return { ok: false, error: 'Output is not valid JSON' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'JSON root must be an object' };
  }
  const obj = parsed as Record<string, unknown>;

  if (typeof obj.title !== 'string' || !sanitizeLine(obj.title)) {
    return { ok: false, error: '"title" must be a non-empty string' };
  }
  if (typeof obj.notebookId !== 'string' || !obj.notebookId.trim()) {
    return { ok: false, error: '"notebookId" must be a non-empty string' };
  }
  if (!Array.isArray(obj.tags) || !obj.tags.every((t) => typeof t === 'string')) {
    return { ok: false, error: '"tags" must be an array of strings' };
  }
  if (typeof obj.confidence !== 'number' || !Number.isFinite(obj.confidence) || obj.confidence < 0 || obj.confidence > 1) {
    return { ok: false, error: '"confidence" must be a finite number between 0 and 1' };
  }
  if (
    obj.documentDate !== null &&
    (typeof obj.documentDate !== 'string' || !isValidIsoDate(obj.documentDate))
  ) {
    return { ok: false, error: '"documentDate" must be YYYY-MM-DD or null' };
  }
  if (typeof obj.reason !== 'string' || !sanitizeLine(obj.reason)) {
    return { ok: false, error: '"reason" must be a non-empty string' };
  }

  const rawNotebookId = obj.notebookId.trim();
  const validNotebook = context.allowedNotebookIds.has(rawNotebookId);
  const notebookId = validNotebook ? rawNotebookId : context.currentNotebookId;
  const confidence = validNotebook ? Math.round(obj.confidence * 100) / 100 : 0;

  let typeTag: string | null = null;
  let otherTag: string | null = null;
  for (const rawTag of obj.tags) {
    const clean = normalizeOrganizeTag(rawTag);
    if (!clean) continue;
    if (ORGANIZE_DOCUMENT_TYPE_TAG_SET.has(clean)) {
      if (!typeTag) typeTag = clean;
    } else if (!otherTag) {
      otherTag = clean;
    }
    if (typeTag && otherTag) break;
  }
  const tags: string[] = [];
  if (typeTag) tags.push(typeTag);
  if (otherTag) tags.push(otherTag);

  const maxTitleChars = TITLE_MAX_CHARS[context.titleDetail ?? DEFAULT_TITLE_DETAIL];
  const title = normalizeSuggestedTitle(obj.title, context.currentTitle, maxTitleChars);
  const rawReason = sanitizeLine(obj.reason);
  const reason = rawReason.length > MAX_REASON_CHARS ? `${rawReason.slice(0, MAX_REASON_CHARS - 1).trimEnd()}…` : rawReason;

  return {
    ok: true,
    suggestion: {
      title,
      notebookId,
      tags,
      confidence,
      documentDate: obj.documentDate,
      reason: validNotebook ? reason : `${reason} (Kept current notebook: suggested destination unavailable.)`.slice(0, MAX_REASON_CHARS),
    },
  };
}

export function parseAndValidateRetitleSuggestion(
  rawContent: string,
  context: { currentTitle: string; titleDetail?: TitleDetail }
): ValidationOutcome | ValidationFailure {
  let parsed: unknown;
  try {
    parsed = JSON.parse(unwrapJsonContent(rawContent));
  } catch {
    return { ok: false, error: 'Output is not valid JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'JSON root must be an object' };
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.title !== 'string' || !sanitizeLine(obj.title)) {
    return { ok: false, error: '"title" must be a non-empty string' };
  }
  if (typeof obj.confidence !== 'number' || !Number.isFinite(obj.confidence) || obj.confidence < 0 || obj.confidence > 1) {
    return { ok: false, error: '"confidence" must be a finite number between 0 and 1' };
  }
  if (typeof obj.reason !== 'string' || !sanitizeLine(obj.reason)) {
    return { ok: false, error: '"reason" must be a non-empty string' };
  }
  const maxTitleChars = TITLE_MAX_CHARS[context.titleDetail ?? DEFAULT_TITLE_DETAIL];
  const title = normalizeSuggestedTitle(obj.title, context.currentTitle, maxTitleChars);
  const reason = sanitizeLine(obj.reason);
  return {
    ok: true,
    suggestion: {
      title,
      notebookId: '',
      tags: [],
      confidence: Math.round(obj.confidence * 100) / 100,
      documentDate: null,
      reason: reason.length > MAX_REASON_CHARS ? `${reason.slice(0, MAX_REASON_CHARS - 1).trimEnd()}…` : reason,
    },
  };
}

const DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}\s+\S/;

/**
 * Validates the JSON returned by a uniqueness disambiguation LLM call.
 * Checks every requested noteId is present with a non-empty, distinct title that keeps the
 * original document date/en-dash format, has no file extension, and avoids `forbiddenKeys`.
 */
export function parseAndValidateUniquenessResponse(
  rawContent: string,
  context: {
    targets: ReadonlyArray<{ noteId: string; currentSuggestion: string }>;
    forbiddenKeys: ReadonlySet<string>;
    titleDetail: TitleDetail;
  }
): { ok: true; titles: Map<string, string> } | ValidationFailure {
  let parsed: unknown;
  try {
    parsed = JSON.parse(unwrapJsonContent(rawContent));
  } catch {
    return { ok: false, error: 'Uniqueness output is not valid JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Uniqueness JSON root must be an object' };
  }
  const root = parsed as Record<string, unknown>;
  const rawMap = root.titles;
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) {
    return { ok: false, error: '"titles" must be an object mapping noteId to title' };
  }
  const titlesObj = rawMap as Record<string, unknown>;
  const maxChars = Math.max(TITLE_MAX_CHARS[context.titleDetail], 100);
  const result = new Map<string, string>();
  const seenKeys = new Set<string>();

  for (const target of context.targets) {
    const rawVal = titlesObj[target.noteId];
    if (typeof rawVal !== 'string') {
      return { ok: false, error: `Missing title for note ${target.noteId}` };
    }
    const clean = sanitizeLine(rawVal);
    if (!clean) {
      return { ok: false, error: `Empty title for note ${target.noteId}` };
    }
    if (DOC_EXTENSION_RE.test(clean) || isScannerStyleTitle(clean)) {
      return { ok: false, error: `Title for note ${target.noteId} contains a file extension or scanner name` };
    }
    if (clean.length > maxChars + 20) {
      return { ok: false, error: `Title for note ${target.noteId} exceeds length budget` };
    }
    const orig = sanitizeLine(target.currentSuggestion);
    if (DATE_PREFIX_RE.test(orig) && !DATE_PREFIX_RE.test(clean)) {
      return { ok: false, error: `Title for note ${target.noteId} lost YYYY-MM-DD date prefix` };
    }
    if (orig.includes('–') && !clean.includes('–') && !clean.includes(' - ')) {
      return { ok: false, error: `Title for note ${target.noteId} lost en-dash format` };
    }
    const key = normalizeTitleKey(clean);
    if (seenKeys.has(key)) {
      return { ok: false, error: 'Disambiguated titles are not distinct' };
    }
    if (context.forbiddenKeys.has(key)) {
      return { ok: false, error: `Title for note ${target.noteId} still collides with an existing note` };
    }
    seenKeys.add(key);
    result.set(target.noteId, clean);
  }

  return { ok: true, titles: result };
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseRetryAfterHeader(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(30_000, parseInt(trimmed, 10) * 1000);
  }
  const ts = Date.parse(trimmed);
  if (!Number.isNaN(ts)) {
    return Math.max(0, Math.min(30_000, ts - Date.now()));
  }
  return null;
}

function createOpenAiCompletionClient(opts: {
  baseUrl: string;
  apiKey: string | null;
  model: string;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  retryBaseDelayMs: number;
  maxRetries: number;
}): LlmCompletionFn {
  const endpoint = `${opts.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  return async (messages, signal) => {
    let lastError: Error | null = null;
    for (let attempt = 0; attempt <= opts.maxRetries; attempt++) {
      if (signal.aborted) {
        throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      }
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (opts.apiKey) {
        headers.Authorization = `Bearer ${opts.apiKey}`;
      }

      const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const combinedSignal = AbortSignal.any([signal, timeoutSignal]);

      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: opts.model,
            messages,
            response_format: { type: 'json_object' },
            temperature: 0.2,
          }),
          signal: combinedSignal,
        });
      } catch (err) {
        if (signal.aborted) throw err;
        lastError = new Error('AI provider request failed');
        if (attempt < opts.maxRetries) {
          const delay = opts.retryBaseDelayMs * 2 ** attempt;
          await opts.sleep(delay, signal);
          continue;
        }
        throw lastError;
      }

      if (response.status === 429 || (response.status >= 500 && response.status < 600)) {
        const headerDelay = parseRetryAfterHeader(response.headers.get('Retry-After'));
        lastError = new Error(`AI provider returned HTTP ${response.status}`);
        if (attempt < opts.maxRetries) {
          const delay = headerDelay ?? opts.retryBaseDelayMs * 2 ** attempt;
          await opts.sleep(delay, signal);
          continue;
        }
        throw lastError;
      }

      if (!response.ok) {
        throw new Error(`AI provider returned HTTP ${response.status}`);
      }

      const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: unknown } }>;
        usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown };
      };
      const content = data.choices?.[0]?.message?.content;
      if (typeof content !== 'string') {
        throw new Error('AI provider response did not include message content');
      }
      const promptTokens = typeof data.usage?.prompt_tokens === 'number' ? data.usage.prompt_tokens : 0;
      const completionTokens = typeof data.usage?.completion_tokens === 'number' ? data.usage.completion_tokens : 0;
      const totalTokens =
        typeof data.usage?.total_tokens === 'number' ? data.usage.total_tokens : promptTokens + completionTokens;

      return {
        content,
        usage: { promptTokens, completionTokens, totalTokens },
      };
    }
    throw lastError ?? new Error('AI provider request failed');
  };
}

/** Parses allowed notebooks from the system prompt so the fake organizer follows identical contracts. */
function parsePromptContext(systemPrompt: string): {
  allowed: Array<{ id: string; path: string }>;
  existingTags: string[];
} {
  const allowed: Array<{ id: string; path: string }> = [];
  const lines = systemPrompt.split('\n');
  let mode: 'none' | 'allowed' | 'excluded' | 'tags' = 'none';
  let tagLine = '';

  for (const line of lines) {
    if (line.startsWith('Allowed target notebooks')) {
      mode = 'allowed';
      continue;
    }
    if (line.startsWith('Excluded target notebooks')) {
      mode = 'excluded';
      continue;
    }
    if (line === 'Existing tags:') {
      mode = 'tags';
      continue;
    }
    if (mode === 'allowed' && line.startsWith('- ')) {
      const m = /^- ([0-9a-f]{32})\s+\|\s+(.*?)(?:\s+\|\s+examples:.*)?$/i.exec(line);
      if (m) {
        allowed.push({ id: m[1], path: m[2].trim() });
      }
    } else if (mode === 'tags' && line.trim() && line.trim() !== '(none)') {
      tagLine = line.trim();
    }
  }

  const existingTags = tagLine
    ? tagLine.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean)
    : [];
  return { allowed, existingTags };
}

const MONTH_NAMES: Record<string, string> = {
  january: '01', jan: '01',
  february: '02', feb: '02',
  march: '03', mar: '03',
  april: '04', apr: '04',
  may: '05',
  june: '06', jun: '06',
  july: '07', jul: '07',
  august: '08', aug: '08',
  september: '09', sep: '09', sept: '09',
  october: '10', oct: '10',
  november: '11', nov: '11',
  december: '12', dec: '12',
};

function extractDocumentDate(text: string): string | null {
  const iso = /\b(20\d{2}|19\d{2})[-_/](0[1-9]|1[0-2])[-_/](0[1-9]|[12]\d|3[01])\b/.exec(text);
  if (iso) {
    const candidate = `${iso[1]}-${iso[2]}-${iso[3]}`;
    if (isValidIsoDate(candidate)) return candidate;
  }
  const named = /\b(january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sep|sept|october|oct|november|nov|december|dec)\s+(\d{1,2}),?\s+(20\d{2}|19\d{2})\b/i.exec(
    text
  );
  if (named) {
    const month = MONTH_NAMES[named[1].toLowerCase()];
    const day = String(parseInt(named[2], 10)).padStart(2, '0');
    const candidate = `${named[3]}-${month}-${day}`;
    if (isValidIsoDate(candidate)) return candidate;
  }
  return null;
}

function parseTitleDetailFromSystemPrompt(systemPrompt: string): TitleDetail {
  const match = /^Title detail level:\s*(short|standard|detailed)\b/im.exec(systemPrompt);
  return match && isValidTitleDetail(match[1].toLowerCase())
    ? (match[1].toLowerCase() as TitleDetail)
    : 'short';
}

function periodRepeatsDate(period: string, datePrefix: string | null): boolean {
  if (!datePrefix || !/^\d{4}-\d{2}-\d{2}$/.test(datePrefix)) return false;
  const [year, month] = datePrefix.split('-');
  const m = /^(january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sep|sept|october|oct|november|nov|december|dec)\s+(20\d{2}|19\d{2})$/i.exec(
    period.trim()
  );
  if (!m) return false;
  return MONTH_NAMES[m[1].toLowerCase()] === month && m[2] === year;
}

/** Extracts deterministic distinguishing details (last-4 digits, person, tax year/period, ref) from note text. */
function extractDistinguishingDetails(text: string, datePrefix: string | null = null): string[] {
  const details: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const clean = sanitizeLine(raw).replace(/[.,;:\s]+$/, '');
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    details.push(clean);
  };

  // 1. Card/account last 4 digits (never full account numbers)
  const last4Labelled = /(?:card|account|acct|a\/c|ending(?:\s+in)?|last\s*4)[^\n\d]{0,20}(?:[*xX•…\-\s]*(\d{4}))\b/i.exec(text);
  if (last4Labelled) {
    add(`…${last4Labelled[1]}`);
  } else {
    const maskedLast4 = /(?:[•*xX]{2,}|…)[-\s]?(\d{4})\b/.exec(text);
    if (maskedLast4) add(`…${maskedLast4[1]}`);
  }

  // 2. Person / taxpayer / cardholder
  const personMatch = /(?:taxpayer|cardholder|account\s+holder|holder|member|patient|recipient|name)\s*:\s*([A-Z][A-Za-z'-]+(?:\s+[A-Z][A-Za-z'-]+)?)/i.exec(text);
  if (personMatch) {
    add(personMatch[1]);
  }

  // 3. Tax year / period / quarter (skip if it repeats the document date's month+year)
  const periodMatch =
    /(?:tax\s+year|billing\s+period|statement\s+period|period|quarter)\s*:?\s*(Q[1-4]\s+20\d{2}|20\d{2}[-/]\d{2}(?:\d{2})?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+20\d{2})/i.exec(
      text
    );
  if (periodMatch && !periodRepeatsDate(periodMatch[1], datePrefix)) {
    add(periodMatch[1]);
  }

  // 4. Short invoice / policy / reference number (truncate purely numeric >=6 digits to last 4)
  const refMatch =
    /(?:invoice|inv|policy|customer\s+reference|ref(?:erence)?|claim|order)\s*(?:#|no\.?|number|:)\s*#?([A-Za-z0-9][A-Za-z0-9-]{2,20})/i.exec(
      text
    );
  if (refMatch) {
    const val = refMatch[1];
    add(/^\d{6,}$/.test(val) ? `…${val.slice(-4)}` : val);
  }

  // 5. Bill To / Attention party
  const billToMatch = /(?:bill\s+to|attention|attn)\s*:\s*([A-Za-z0-9][A-Za-z0-9 .&'-]{1,28})/i.exec(text);
  if (billToMatch) {
    add(billToMatch[1]);
  }

  return details;
}

function applyFakeTitleDetail(baseTitle: string, details: string[], titleDetail: TitleDetail): string {
  if (titleDetail === 'short' || details.length === 0) return baseTitle;
  const baseLower = baseTitle.toLowerCase();
  const fresh = details.filter((d) => !baseLower.includes(d.toLowerCase()));
  if (fresh.length === 0) return baseTitle;
  const maxItems = titleDetail === 'detailed' ? 3 : 1;
  const suffix = fresh.slice(0, maxItems).join(', ');
  return normalizeSuggestedTitle(`${baseTitle} – ${suffix}`, '', TITLE_MAX_CHARS[titleDetail]);
}

function handleFakeUniquenessPrompt(systemMsg: string, userMsg: string): LlmCompletionResult {
  const titleDetail = parseTitleDetailFromSystemPrompt(systemMsg);
  const usedKeys = new Set<string>();

  for (const m of userMsg.matchAll(/^--- EXISTING NOTE ---\ntitle:\s*(.+)$/gm)) {
    const key = normalizeTitleKey(m[1]);
    if (key) usedKeys.add(key);
  }
  const takenSection = /Already used titles to avoid:\n([\s\S]*?)(?=\n\nNotes to give distinct titles:|$)/.exec(userMsg);
  if (takenSection) {
    for (const line of takenSection[1].split('\n')) {
      const cleaned = line.replace(/^- /, '').trim();
      const key = normalizeTitleKey(cleaned);
      if (key) usedKeys.add(key);
    }
  }

  const targetBlocks = userMsg.split(/\n--- NOTE [^\n]+ ---\n/).slice(1);
  const titles: Record<string, string> = {};

  for (let i = 0; i < targetBlocks.length; i++) {
    const block = targetBlocks[i];
    const idMatch = /^id:\s*(\S+)$/m.exec(block);
    const createdMatch = /^createdDate:\s*(\d{4}-\d{2}-\d{2})$/m.exec(block);
    const suggMatch = /^currentSuggestion:\s*(.+)$/m.exec(block);
    const excerptMatch = /excerpt:\s*([\s\S]*)$/.exec(block);
    const noteId = idMatch?.[1]?.trim();
    if (!noteId) continue;

    const createdDate = createdMatch?.[1] ?? '';
    const baseSuggestion = sanitizeLine(suggMatch?.[1] ?? 'Untitled');
    const excerpt = excerptMatch?.[1]?.trim() === '(empty)' ? '' : excerptMatch?.[1]?.trim() ?? '';
    const datePrefix = /^\d{4}-\d{2}-\d{2}/.exec(baseSuggestion)?.[0] ?? (createdDate || null);
    const details = extractDistinguishingDetails(excerpt, datePrefix);

    const candidates: string[] = [];
    for (const d of details) {
      candidates.push(`${baseSuggestion} – ${d}`);
    }
    if (details.length >= 2) {
      candidates.push(`${baseSuggestion} – ${details.slice(0, 2).join(' ')}`);
      candidates.push(`${baseSuggestion} – ${details.slice(0, 3).join(', ')}`);
    }
    if (createdDate && !baseSuggestion.includes(createdDate)) {
      candidates.push(`${baseSuggestion} – ${createdDate}`);
    }
    candidates.push(`${baseSuggestion} – Note ${i + 1}`);
    candidates.push(`${baseSuggestion} – ${noteId.slice(0, 4)}`);

    const maxChars = Math.max(TITLE_MAX_CHARS[titleDetail], 100);
    let chosen = candidates[candidates.length - 1];
    for (const rawCand of candidates) {
      const cand = normalizeSuggestedTitle(rawCand, '', maxChars);
      const key = normalizeTitleKey(cand);
      if (key && !usedKeys.has(key)) {
        chosen = cand;
        break;
      }
    }
    usedKeys.add(normalizeTitleKey(chosen));
    titles[noteId] = chosen;
  }

  const content = JSON.stringify({ titles });
  const promptTokens = Math.max(100, Math.round((systemMsg.length + userMsg.length) / 4));
  const completionTokens = Math.max(25, Math.round(content.length / 4));
  return {
    content,
    usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens },
  };
}

/**
 * Deterministic fake organizer for demo and offline testing. Reads only the prompt messages so it
 * honors exclusions, OCR extraction, meaningful-title preservation, title detail levels, uniqueness
 * disambiguation, and token reporting end-to-end.
 */
export function createFakeCompletionClient(
  delayMs = 0,
  sleep: (ms: number, signal?: AbortSignal) => Promise<void> = defaultSleep
): LlmCompletionFn {
  return async (messages, signal) => {
    if (delayMs > 0) {
      await sleep(delayMs, signal);
    }

    const systemMsg = messages.find((m) => m.role === 'system')?.content ?? '';
    const userMsg = messages.find((m) => m.role === 'user')?.content ?? '';

    if (systemMsg.startsWith(UNIQUENESS_SYSTEM_HEADER)) {
      return handleFakeUniquenessPrompt(systemMsg, userMsg);
    }

    const titleDetail = parseTitleDetailFromSystemPrompt(systemMsg);
    const { allowed, existingTags } = parsePromptContext(systemMsg);

    const titleMatch = /^Current title:\s*(.+)$/m.exec(userMsg);
    const nbMatch = /^Current notebook:\s*(.*?)\s*\(id:\s*([^)]+)\)$/m.exec(userMsg);
    const createdMatch = /^Created date:\s*(\d{4}-\d{2}-\d{2})$/m.exec(userMsg);
    const bodyMatch = /Body text:\n([\s\S]*?)\nAttachment filenames:/m.exec(userMsg);
    const ocrMatch =
      /Attachment OCR text:\n([\s\S]*?)(?=\n+Similar notes already filed by the user \(by attachment text;|$)/.exec(
        userMsg
      );

    const currentTitle = titleMatch?.[1]?.trim() === '(untitled)' ? '' : titleMatch?.[1]?.trim() ?? '';
    const currentNotebookId = nbMatch?.[2]?.trim() === 'none' ? '' : nbMatch?.[2]?.trim() ?? '';
    const createdDate = createdMatch?.[1] ?? '2026-01-01';
    const bodyText = bodyMatch?.[1]?.trim() === '(empty)' ? '' : bodyMatch?.[1]?.trim() ?? '';
    const ocrText = ocrMatch?.[1]?.trim() === '(none)' ? '' : ocrMatch?.[1]?.trim() ?? '';

    const combined = `${currentTitle}\n${bodyText}\n${ocrText}`;
    const combinedLower = combined.toLowerCase();
    const documentDate = extractDocumentDate(`${ocrText}\n${bodyText}\n${currentTitle}`);
    const datePrefix = documentDate ?? createdDate;
    const details = extractDistinguishingDetails(`${ocrText}\n${bodyText}`, datePrefix);

    if (systemMsg.startsWith(RETITLE_SYSTEM_HEADER)) {
      let baseTitle: string;
      let generated = true;
      if (/acme cloud services|dedicated backup storage/i.test(combined)) {
        baseTitle = `${datePrefix} Acme Cloud Services – Dedicated Backup Storage Invoice`;
      } else if (/hmrc|self assessment|tax return/i.test(combined)) {
        baseTitle = `${datePrefix} HMRC – Self Assessment Tax Return`;
      } else if (/credit card statement/i.test(combined)) {
        const issuerLine = sanitizeLine((ocrText || bodyText).split('\n').find((l) => l.trim().length >= 2) ?? 'Card Issuer');
        const issuer = issuerLine.split(/\s+credit\s+card|\s+statement/i)[0].trim().slice(0, 32) || 'Card Issuer';
        baseTitle = `${datePrefix} ${issuer} – Credit Card Statement`;
      } else if (isScannerStyleTitle(currentTitle)) {
        const firstMeaningfulLine = sanitizeLine((ocrText || bodyText).split('\n').find((line) => line.trim().length >= 3) ?? '');
        const shortSubject = firstMeaningfulLine.slice(0, 48).replace(DOC_EXTENSION_RE, '').trim();
        baseTitle = shortSubject ? `${datePrefix} ${shortSubject} – Document` : currentTitle;
      } else {
        baseTitle = currentTitle;
        generated = DATE_PREFIX_RE.test(currentTitle);
      }

      const title = generated ? applyFakeTitleDetail(baseTitle, details, titleDetail) : baseTitle;
      const suggestion = {
        title,
        confidence: ocrText || details.length > 0 ? 0.86 : 0.62,
        reason: ocrText
          ? `Generated a ${titleDetail} title from attachment OCR.`
          : title !== currentTitle
            ? `Generated a ${titleDetail} title from note content.`
            : 'Kept the existing meaningful title.',
      };
      const promptTokens = Math.max(80, Math.round((systemMsg.length + userMsg.length) / 4));
      const content = JSON.stringify(suggestion);
      const completionTokens = Math.max(20, Math.round(content.length / 4));
      return { content, usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens } };
    }

    // Pick destination notebook from allowed list based on keywords
    const pickNotebook = (patterns: RegExp[], avoidCurrent = true): string => {
      for (const re of patterns) {
        const match = allowed.find((nb) => re.test(nb.path) && (!avoidCurrent || nb.id !== currentNotebookId));
        if (match) return match.id;
      }
      const sameAllowed = allowed.find((nb) => nb.id === currentNotebookId);
      if (!avoidCurrent && sameAllowed) return sameAllowed.id;
      return allowed.find((nb) => nb.id !== currentNotebookId)?.id ?? allowed[0]?.id ?? currentNotebookId;
    };

    const pickTags = (candidates: string[]): string[] => {
      let typeTag: string | null = null;
      let otherTag: string | null = null;
      for (const c of candidates) {
        const clean = normalizeOrganizeTag(c);
        if (!clean) continue;
        if (ORGANIZE_DOCUMENT_TYPE_TAG_SET.has(clean)) {
          if (!typeTag) typeTag = clean;
        } else if (!otherTag) {
          otherTag = clean;
        }
        if (typeTag && otherTag) break;
      }
      return [...(typeTag ? [typeTag] : []), ...(otherTag ? [otherTag] : [])];
    };

    let suggestion: OrganizeSuggestion;

    if (/acme cloud services|dedicated backup storage/i.test(combined)) {
      suggestion = {
        title: applyFakeTitleDetail(
          `${datePrefix} Acme Cloud Services – Dedicated Backup Storage Invoice`,
          details,
          titleDetail
        ),
        notebookId: pickNotebook([/invoice|finance|bill/i, /projects/i, /personal/i, /work/i]),
        tags: pickTags(['invoice', 'acme-cloud']),
        confidence: 0.94,
        documentDate,
        reason: 'Extracted issuer, invoice date, and backup storage renewal details from attachment OCR.',
      };
    } else if (/hmrc|self assessment|tax return/i.test(combined)) {
      suggestion = {
        title: applyFakeTitleDetail(`${datePrefix} HMRC – Self Assessment Tax Return`, details, titleDetail),
        notebookId: pickNotebook([/tax|finance|personal/i, /work|projects/i]),
        tags: pickTags(['tax', 'hmrc']),
        confidence: 0.92,
        documentDate,
        reason: 'Matched HMRC tax return details from note content.',
      };
    } else if (/credit card statement/i.test(combined)) {
      const issuerLine = sanitizeLine((ocrText || bodyText).split('\n').find((l) => l.trim().length >= 2) ?? 'Card Issuer');
      const issuer = issuerLine.split(/\s+credit\s+card|\s+statement/i)[0].trim().slice(0, 32) || 'Card Issuer';
      suggestion = {
        title: applyFakeTitleDetail(`${datePrefix} ${issuer} – Credit Card Statement`, details, titleDetail),
        notebookId: pickNotebook([/bank|finance|bill|personal/i, /work|projects/i]),
        tags: pickTags(['statement', normalizeOrganizeTag(issuer) || 'card']),
        confidence: 0.91,
        documentDate,
        reason: 'Matched credit card statement details from note content.',
      };
    } else if (/electricity bill|utility|statement/i.test(combined)) {
      const baseTitle = isScannerStyleTitle(currentTitle) ? `${datePrefix} Utility Provider – Electricity Bill` : currentTitle;
      suggestion = {
        title: isScannerStyleTitle(currentTitle) ? applyFakeTitleDetail(baseTitle, details, titleDetail) : currentTitle,
        notebookId: pickNotebook([/bill|finance|personal/i, /reading|work/i], false),
        tags: pickTags(['bill', existingTags.includes('important') ? 'important' : 'utility-provider']),
        confidence: 0.88,
        documentDate,
        reason: 'Matched utility bill content and kept the descriptive note title.',
      };
    } else if (/markdown extras|math, diagrams/i.test(combined)) {
      suggestion = {
        title: currentTitle,
        notebookId: pickNotebook([/projects/i, /ideas|reading/i]),
        tags: pickTags(['other', existingTags.includes('ideas') ? 'ideas' : 'reference']),
        confidence: 0.58,
        documentDate: null,
        reason: 'Reference note spans work and general syntax examples; please confirm destination.',
      };
    } else if (isScannerStyleTitle(currentTitle)) {
      const firstMeaningfulLine =
        sanitizeLine(
          (ocrText || bodyText)
            .split('\n')
            .map((l) => l.trim())
            .find((l) => l.length >= 3) ?? ''
        ) || 'Scanned Document';
      const shortSubject = firstMeaningfulLine.slice(0, 48).replace(DOC_EXTENSION_RE, '').trim();
      const lowerHint = combinedLower;
      const notebookPatterns =
        /recipe|cooking|ramen|sourdough/.test(lowerHint)
          ? [/recipe|personal/i]
          : /travel|flight|hotel|train|lisbon|porto/.test(lowerHint)
          ? [/travel|personal/i]
          : /meeting|sync|agenda/.test(lowerHint)
          ? [/meeting|work/i]
          : [/projects|work|personal|reading/i];

      suggestion = {
        title: applyFakeTitleDetail(`${datePrefix} ${shortSubject} – Document`, details, titleDetail),
        notebookId: pickNotebook(notebookPatterns),
        tags: pickTags([
          'other',
          existingTags.find((t) => lowerHint.includes(t)) ?? 'scanned',
        ]),
        confidence: ocrText ? 0.86 : 0.62,
        documentDate,
        reason: ocrText
          ? 'Generated standardized English title from scanned attachment OCR text.'
          : 'Replaced scanner filename using note creation date and content.',
      };
    } else {
      const lowerHint = combinedLower;
      const matchedTag = existingTags.find((t) => lowerHint.includes(t));
      const notebookPatterns =
        /recipe|miso|ramen|sourdough|cooking/.test(lowerHint)
          ? [/recipes/i, /personal/i]
          : /travel|train|lisbon|porto|passport/.test(lowerHint)
          ? [/travel/i, /personal/i]
          : /book|read|deep work/.test(lowerHint)
          ? [/reading/i]
          : /meeting|sync|attendees/.test(lowerHint)
          ? [/meeting/i, /work/i]
          : /roadmap|api|design|project/.test(lowerHint)
          ? [/projects/i, /work/i]
          : [/work|personal|reading/i];

      const candidateNb = pickNotebook(notebookPatterns, false);
      const highCertainty = Boolean(matchedTag || bodyText.length >= 25);

      suggestion = {
        title: currentTitle,
        notebookId: candidateNb,
        tags: pickTags(['other', matchedTag ?? (existingTags.includes('planning') && /roadmap|sync|plan/.test(lowerHint) ? 'planning' : '')].filter(Boolean)),
        confidence: highCertainty ? 0.85 : 0.61,
        documentDate,
        reason: highCertainty
          ? 'Kept meaningful title and matched notebook and tags from note content.'
          : 'Kept existing title; sparse content gives lower categorization confidence.',
      };
    }

    const promptTokens = Math.max(120, Math.round((systemMsg.length + userMsg.length) / 4));
    const content = JSON.stringify(suggestion);
    const completionTokens = Math.max(35, Math.round(content.length / 4));

    return {
      content,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      },
    };
  };
}

export class OrganizerService {
  private deps: OrganizerDeps;
  private owners = new Map<string, OwnerJobState>();
  private activeControllers = new Map<string, AbortController>();
  private activeLoops = new Map<string, Promise<void>>();
  private activeRunningJobIds = new Map<string, string>();
  private activeIndexes = new Map<string, NoteSimilarityIndex>();
  private activeSessions = new Map<string, string>();
  private persistTimers = new Map<string, PersistTimerEntry>();
  private jobLocks = new Map<string, Promise<unknown>>();
  private initializedFromDisk = false;

  constructor(deps: OrganizerDeps = {}) {
    this.deps = deps;
  }

  /** Whether an in-memory similarity index is currently held for this user's active job. */
  public hasSimilarityIndex(sessionId: string): boolean {
    const ownerKey = noteCache.getOwnerKey(sessionId);
    return this.activeIndexes.has(ownerKey);
  }

  /** Whether a specific job's full item list is currently retained in RAM (helper for tests). */
  public isJobLoadedInMemory(sessionId: string, jobId: string): boolean {
    const ownerKey = noteCache.getOwnerKey(sessionId);
    return Boolean(this.owners.get(ownerKey)?.loadedJobs.has(jobId));
  }

  private resolveConfig() {
    const aiBaseUrl = this.deps.aiBaseUrl !== undefined ? this.deps.aiBaseUrl : config.aiBaseUrl;
    const aiApiKey = this.deps.aiApiKey !== undefined ? this.deps.aiApiKey : config.aiApiKey;
    const aiModel = this.deps.aiModel !== undefined ? this.deps.aiModel : config.aiModel;
    const aiConcurrency = this.deps.aiConcurrency !== undefined ? this.deps.aiConcurrency : config.aiConcurrency;
    const aiFake = this.deps.aiFake !== undefined ? this.deps.aiFake : config.aiFake;
    const aiFakeDelayMs = this.deps.aiFakeDelayMs !== undefined ? this.deps.aiFakeDelayMs : config.aiFakeDelayMs;
    const cacheDir = this.deps.cacheDir !== undefined ? this.deps.cacheDir : config.cacheDir;
    const sleep = this.deps.sleep ?? defaultSleep;
    const retryBaseDelayMs = this.deps.retryBaseDelayMs ?? 500;
    const maxRetries = this.deps.maxRetries ?? 3;
    return {
      aiBaseUrl,
      aiApiKey,
      aiModel,
      aiConcurrency,
      aiFake,
      aiFakeDelayMs,
      cacheDir,
      sleep,
      retryBaseDelayMs,
      maxRetries,
    };
  }

  public isEnabled(): boolean {
    const cfg = this.resolveConfig();
    return Boolean(cfg.aiBaseUrl && cfg.aiModel);
  }

  public getStatus(sessionId?: string): OrganizeStatus {
    if (sessionId) {
      this.attachSession(sessionId);
    } else {
      this.ensureLoadedFromDisk();
    }
    const cfg = this.resolveConfig();
    if (!cfg.aiBaseUrl || !cfg.aiModel) {
      return { enabled: false };
    }
    return {
      enabled: true,
      model: cfg.aiModel,
    };
  }

  private jobsDir(): string | null {
    const { cacheDir } = this.resolveConfig();
    return cacheDir ? join(cacheDir, 'organize') : null;
  }

  private ownerJobsDir(ownerKey: string): string | null {
    const dir = this.jobsDir();
    if (!dir || !OWNER_KEY_RE.test(ownerKey)) return null;
    return join(dir, ownerKey);
  }

  private legacyJobFilePath(ownerKey: string): string | null {
    const dir = this.jobsDir();
    if (!dir || !OWNER_KEY_RE.test(ownerKey)) return null;
    return join(dir, `${ownerKey}.json`);
  }

  private indexFilePath(ownerKey: string): string | null {
    const ownerDir = this.ownerJobsDir(ownerKey);
    return ownerDir ? join(ownerDir, ORGANIZE_INDEX_FILE) : null;
  }

  private jobFilePath(ownerKey: string, jobId: string): string | null {
    const ownerDir = this.ownerJobsDir(ownerKey);
    if (!ownerDir || !SAFE_JOB_ID_RE.test(jobId)) return null;
    return join(ownerDir, `${jobId}.json`);
  }

  private persistKey(ownerKey: string, jobId: string): string {
    return `${ownerKey}:${jobId}`;
  }

  private hasPendingPersistTimer(ownerKey: string, jobId: string): boolean {
    return this.persistTimers.has(this.persistKey(ownerKey, jobId));
  }

  private writeJobFileSync(ownerKey: string, job: InternalOrganizeJob): boolean {
    const ownerDir = this.ownerJobsDir(ownerKey);
    const filePath = this.jobFilePath(ownerKey, job.id);
    if (!ownerDir || !filePath) return false;
    try {
      mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
      const payload: PersistedJobFileV2 = { version: 2, job };
      writeFileSync(`${filePath}.tmp`, JSON.stringify(payload), { mode: 0o600 });
      renameSync(`${filePath}.tmp`, filePath);
      return true;
    } catch (err) {
      console.error(`[Organizer] Failed to persist job ${job.id} for ${ownerKey}:`, err);
      return false;
    }
  }

  private writeIndexFileSync(ownerKey: string, summaries: OrganizeJobSummary[]): boolean {
    const ownerDir = this.ownerJobsDir(ownerKey);
    const indexPath = this.indexFilePath(ownerKey);
    if (!ownerDir || !indexPath) return false;
    try {
      mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
      const payload: PersistedOrganizeIndexFile = { version: 2, jobs: summaries };
      writeFileSync(`${indexPath}.tmp`, JSON.stringify(payload), { mode: 0o600 });
      renameSync(`${indexPath}.tmp`, indexPath);
      return true;
    } catch (err) {
      console.error(`[Organizer] Failed to persist job index for ${ownerKey}:`, err);
      return false;
    }
  }

  private upsertSummary(state: OwnerJobState, job: InternalOrganizeJob): void {
    const summary = computeJobSummary(job);
    const idx = state.summaries.findIndex((s) => s.id === job.id);
    if (idx >= 0) {
      state.summaries[idx] = summary;
    } else {
      state.summaries.unshift(summary);
    }
    sortSummariesNewestFirst(state.summaries);
  }

  private enforceRetentionCap(ownerKey: string, state: OwnerJobState): boolean {
    let removedAny = false;
    while (state.summaries.length > MAX_RETAINED_JOBS) {
      let dropIndex = -1;
      for (let i = state.summaries.length - 1; i >= 0; i--) {
        const candidate = state.summaries[i];
        if (candidate.status !== 'running' && this.activeRunningJobIds.get(ownerKey) !== candidate.id) {
          dropIndex = i;
          break;
        }
      }
      if (dropIndex === -1) {
        dropIndex = state.summaries.length - 1;
      }
      const [removed] = state.summaries.splice(dropIndex, 1);
      removedAny = true;
      const pKey = this.persistKey(ownerKey, removed.id);
      const pending = this.persistTimers.get(pKey);
      if (pending) {
        clearTimeout(pending.timer);
        this.persistTimers.delete(pKey);
      }
      state.loadedJobs.delete(removed.id);
      if (state.lastViewedFinishedJobId === removed.id) {
        state.lastViewedFinishedJobId = null;
      }
      const jobFile = this.jobFilePath(ownerKey, removed.id);
      if (jobFile && existsSync(jobFile)) {
        try {
          unlinkSync(jobFile);
        } catch (err) {
          console.error(`[Organizer] Failed to delete evicted job file ${jobFile}:`, err);
        }
      }
    }
    return removedAny;
  }

  /**
   * When disk persistence is enabled, keep only running jobs plus at most one recently viewed
   * finished job in RAM so large backlogs never hold thousands of notes in memory simultaneously.
   */
  private markJobAccessed(ownerKey: string, state: OwnerJobState, job: InternalOrganizeJob): void {
    if (!this.jobsDir() || job.status === 'running') return;
    state.lastViewedFinishedJobId = job.id;
    for (const [loadedId, loadedJob] of state.loadedJobs) {
      if (loadedJob.status === 'running') continue;
      if (loadedId === state.lastViewedFinishedJobId) continue;
      if (this.hasPendingPersistTimer(ownerKey, loadedId)) continue;
      // An apply/undo in flight still holds this object and must be able to save it.
      if (this.jobLocks.has(this.persistKey(ownerKey, loadedId))) continue;
      state.loadedJobs.delete(loadedId);
    }
  }

  private saveJobNow(ownerKey: string, jobId: string): void {
    const pKey = this.persistKey(ownerKey, jobId);
    const pendingTimer = this.persistTimers.get(pKey);
    if (pendingTimer) {
      clearTimeout(pendingTimer.timer);
      this.persistTimers.delete(pKey);
    }
    const state = this.owners.get(ownerKey);
    const job = state?.loadedJobs.get(jobId);
    if (!state || !job) return;

    this.upsertSummary(state, job);
    this.enforceRetentionCap(ownerKey, state);

    if (!this.jobsDir()) return;
    this.writeJobFileSync(ownerKey, job);
    this.writeIndexFileSync(ownerKey, state.summaries);
  }

  private scheduleSave(ownerKey: string, jobId: string): void {
    const pKey = this.persistKey(ownerKey, jobId);
    if (!this.jobsDir() || this.persistTimers.has(pKey)) return;
    const timer = setTimeout(() => {
      this.persistTimers.delete(pKey);
      this.saveJobNow(ownerKey, jobId);
    }, PERSIST_DEBOUNCE_MS);
    timer.unref?.();
    this.persistTimers.set(pKey, { ownerKey, jobId, timer });
  }

  private loadJobFromDisk(ownerKey: string, jobId: string): InternalOrganizeJob | null {
    const filePath = this.jobFilePath(ownerKey, jobId);
    if (!filePath) return null;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PersistedJobFileV2>;
      if (parsed?.version !== 2 || !parsed.job) return null;
      const job = parsed.job;
      if (typeof job.id !== 'string' || job.id !== jobId) return null;
      if (job.ownerKey && job.ownerKey !== ownerKey) return null;
      if (!job.ownerKey) job.ownerKey = ownerKey;
      return normalizeLoadedJob(job);
    } catch {
      return null;
    }
  }

  private readIndexSummariesFromDisk(ownerKey: string): OrganizeJobSummary[] | null {
    const indexPath = this.indexFilePath(ownerKey);
    if (!indexPath || !existsSync(indexPath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(indexPath, 'utf8')) as Partial<PersistedOrganizeIndexFile>;
      if (parsed?.version !== 2 || !Array.isArray(parsed.jobs)) return null;
      const summaries = parsed.jobs.filter(
        (s): s is OrganizeJobSummary =>
          Boolean(s && typeof s.id === 'string' && SAFE_JOB_ID_RE.test(s.id) && typeof s.status === 'string')
      );
      for (const summary of summaries) {
        summary.mode = summary.mode === 'retitle' ? 'retitle' : 'organize';
        summary.titleDetail = isValidTitleDetail(summary.titleDetail) ? summary.titleDetail : 'short';
      }
      sortSummariesNewestFirst(summaries);
      return summaries;
    } catch {
      return null;
    }
  }

  private reconstructIndexFromJobFiles(ownerKey: string): OrganizeJobSummary[] {
    const ownerDir = this.ownerJobsDir(ownerKey);
    if (!ownerDir || !existsSync(ownerDir)) return [];
    let files: string[];
    try {
      files = readdirSync(ownerDir).filter((name) => name.endsWith('.json') && name !== ORGANIZE_INDEX_FILE);
    } catch {
      return [];
    }
    const summaries: OrganizeJobSummary[] = [];
    for (const file of files) {
      const jobId = file.replace(/\.json$/, '');
      if (!SAFE_JOB_ID_RE.test(jobId)) continue;
      const job = this.loadJobFromDisk(ownerKey, jobId);
      if (!job) continue;
      summaries.push(computeJobSummary(job));
    }
    sortSummariesNewestFirst(summaries);
    return summaries;
  }

  private migrateLegacyOwnerFile(ownerKey: string, state: OwnerJobState): boolean {
    const legacyPath = this.legacyJobFilePath(ownerKey);
    if (!legacyPath || !existsSync(legacyPath)) return false;

    let legacyJobs: InternalOrganizeJob[] = [];
    try {
      const raw = JSON.parse(readFileSync(legacyPath, 'utf8')) as
        | Partial<PersistedJobFileV1>
        | Partial<PersistedLegacyJobsV2>;
      if (raw?.version === 1 && 'job' in raw && raw.job) {
        const job = raw.job;
        if (typeof job.id === 'string' && SAFE_JOB_ID_RE.test(job.id) && (!job.ownerKey || job.ownerKey === ownerKey)) {
          if (!job.ownerKey) job.ownerKey = ownerKey;
          legacyJobs = [normalizeLoadedJob(job)];
        }
      } else if (raw?.version === 2 && 'jobs' in raw && Array.isArray(raw.jobs)) {
        for (const job of raw.jobs) {
          if (
            job &&
            typeof job.id === 'string' &&
            SAFE_JOB_ID_RE.test(job.id) &&
            (!job.ownerKey || job.ownerKey === ownerKey)
          ) {
            if (!job.ownerKey) job.ownerKey = ownerKey;
            legacyJobs.push(normalizeLoadedJob(job));
          }
        }
      }
    } catch (err) {
      console.error(`[Organizer] Failed to parse legacy organize file ${legacyPath}:`, err);
      return false;
    }

    if (legacyJobs.length === 0) {
      return false;
    }

    let allWritten = true;
    for (const job of legacyJobs) {
      const existingSummary = state.summaries.find((s) => s.id === job.id);
      if (!existingSummary) {
        if (!this.writeJobFileSync(ownerKey, job)) {
          allWritten = false;
          continue;
        }
        this.upsertSummary(state, job);
      }
      if (job.status === 'running') {
        state.loadedJobs.set(job.id, job);
      }
    }

    this.enforceRetentionCap(ownerKey, state);
    if (!this.writeIndexFileSync(ownerKey, state.summaries)) {
      allWritten = false;
    }

    if (allWritten) {
      try {
        unlinkSync(legacyPath);
      } catch (err) {
        console.error(`[Organizer] Migrated ${legacyPath} to v2, but failed to remove legacy file:`, err);
      }
    }
    return true;
  }

  private getOrLoadOwnerState(ownerKey: string): OwnerJobState {
    let state = this.owners.get(ownerKey);
    const legacyPath = this.legacyJobFilePath(ownerKey);
    const hasLegacyFile = Boolean(legacyPath && existsSync(legacyPath));

    if (!state) {
      state = {
        summaries: [],
        loadedJobs: new Map(),
        lastViewedFinishedJobId: null,
      };
      this.owners.set(ownerKey, state);

      const diskSummaries = this.readIndexSummariesFromDisk(ownerKey);
      if (diskSummaries !== null) {
        state.summaries = diskSummaries;
      } else {
        const rebuilt = this.reconstructIndexFromJobFiles(ownerKey);
        if (rebuilt.length > 0) {
          state.summaries = rebuilt;
          this.writeIndexFileSync(ownerKey, state.summaries);
        }
      }

      if (hasLegacyFile) {
        this.migrateLegacyOwnerFile(ownerKey, state);
      }

      const capped = this.enforceRetentionCap(ownerKey, state);
      if (capped) {
        this.writeIndexFileSync(ownerKey, state.summaries);
      }

      // Eagerly load only running job(s); finished jobs load lazily on demand
      for (const summary of state.summaries) {
        if (summary.status !== 'running' || state.loadedJobs.has(summary.id)) continue;
        const job = this.loadJobFromDisk(ownerKey, summary.id);
        if (job) {
          state.loadedJobs.set(job.id, job);
        }
      }
      return state;
    }

    if (hasLegacyFile) {
      this.migrateLegacyOwnerFile(ownerKey, state);
      for (const summary of state.summaries) {
        if (summary.status !== 'running' || state.loadedJobs.has(summary.id)) continue;
        const job = this.loadJobFromDisk(ownerKey, summary.id);
        if (job) {
          state.loadedJobs.set(job.id, job);
        }
      }
    }
    return state;
  }

  private ensureLoadedFromDisk(): void {
    if (this.initializedFromDisk) return;
    this.initializedFromDisk = true;
    const dir = this.jobsDir();
    if (!dir || !existsSync(dir)) return;

    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const ownerKeys = new Set<string>();
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.json') && !entry.name.endsWith('.tmp')) {
        const ownerKey = entry.name.slice(0, -5);
        if (OWNER_KEY_RE.test(ownerKey)) ownerKeys.add(ownerKey);
      } else if (entry.isDirectory() && OWNER_KEY_RE.test(entry.name)) {
        ownerKeys.add(entry.name);
      }
    }

    for (const ownerKey of ownerKeys) {
      this.getOrLoadOwnerState(ownerKey);
    }
  }

  /**
   * Loads persisted organize jobs from CACHE_DIR on startup and immediately resumes any unfinished
   * job whose user note cache exists in CACHE_DIR.
   */
  public resumeFromDiskOnStartup(): void {
    this.ensureLoadedFromDisk();
    if (!this.isEnabled()) return;
    for (const [ownerKey, state] of this.owners) {
      const runningSummary = state.summaries.find((s) => s.status === 'running');
      if (!runningSummary || this.activeLoops.has(ownerKey)) continue;
      let job = state.loadedJobs.get(runningSummary.id);
      if (!job) {
        job = this.loadJobFromDisk(ownerKey, runningSummary.id) ?? undefined;
        if (job) state.loadedJobs.set(job.id, job);
      }
      if (!job || job.status !== 'running') continue;
      const savedEntry = noteCache.loadSavedEntryByOwnerKey(ownerKey);
      if (savedEntry) {
        this.startWorkerLoop(ownerKey, job, undefined, savedEntry);
      }
    }
  }

  /**
   * Records a live authenticated `sessionId` for its owner and resumes any persisted running job
   * on first access after a server restart.
   */
  public attachSession(sessionId: string): string {
    this.ensureLoadedFromDisk();
    const ownerKey = noteCache.getOwnerKey(sessionId);
    this.activeSessions.set(ownerKey, sessionId);

    const state = this.getOrLoadOwnerState(ownerKey);
    const runningSummary = state.summaries.find((s) => s.status === 'running');
    if (runningSummary && this.isEnabled() && !this.activeLoops.has(ownerKey)) {
      let job = state.loadedJobs.get(runningSummary.id);
      if (!job) {
        job = this.loadJobFromDisk(ownerKey, runningSummary.id) ?? undefined;
        if (job) state.loadedJobs.set(job.id, job);
      }
      if (job && job.status === 'running') {
        this.startWorkerLoop(ownerKey, job, sessionId);
      }
    }
    return ownerKey;
  }

  private getCompletionClient(): LlmCompletionFn {
    if (this.deps.completionFn) return this.deps.completionFn;
    const cfg = this.resolveConfig();
    if (cfg.aiFake) {
      return createFakeCompletionClient(cfg.aiFakeDelayMs, cfg.sleep);
    }
    if (!cfg.aiBaseUrl || !cfg.aiModel) {
      throw new OrganizeValidationError('Auto-organize is not configured', 503);
    }
    return createOpenAiCompletionClient({
      baseUrl: cfg.aiBaseUrl,
      apiKey: cfg.aiApiKey,
      model: cfg.aiModel,
      sleep: cfg.sleep,
      retryBaseDelayMs: cfg.retryBaseDelayMs,
      maxRetries: cfg.maxRetries,
    });
  }

  private resolveStartNoteIds(entry: CacheEntry, input: StartJobInput, allowEmpty = false): string[] {
    const hasNoteIds = input.noteIds !== undefined;
    const hasSourceScope = input.sourceNotebookIds !== undefined;
    if (hasNoteIds === hasSourceScope) {
      throw new OrganizeValidationError('Provide exactly one of noteIds or sourceNotebookIds');
    }
    const noteIds: string[] = [];
    const seen = new Set<string>();
    if (hasNoteIds) {
      if (!Array.isArray(input.noteIds) || input.noteIds.length === 0) {
        throw new OrganizeValidationError('noteIds must be a non-empty array');
      }
      if (input.noteIds.length > MAX_ORGANIZE_NOTES) {
        throw new OrganizeValidationError(`Cannot auto-organize more than ${MAX_ORGANIZE_NOTES} notes per job`);
      }
      for (const rawId of input.noteIds) {
        if (typeof rawId !== 'string') throw new OrganizeValidationError('noteIds must contain strings only');
        assertValidId(rawId, 'note id');
        if (!seen.has(rawId)) {
          seen.add(rawId);
          noteIds.push(rawId);
        }
      }
      return noteIds;
    }

    if (!Array.isArray(input.sourceNotebookIds) || !input.sourceNotebookIds.every((id) => typeof id === 'string')) {
      throw new OrganizeValidationError('sourceNotebookIds must be an array of notebook ids');
    }
    if (input.sourceNotebookIds.length > MAX_EXCLUDED_NOTEBOOKS) {
      throw new OrganizeValidationError(`Cannot select more than ${MAX_EXCLUDED_NOTEBOOKS} source notebooks`);
    }
    const sourceIds = new Set<string>();
    for (const rawId of input.sourceNotebookIds) {
      assertValidId(rawId, 'notebook id');
      if (!entry.notebooks.has(rawId)) throw new OrganizeValidationError(`Notebook not found: ${rawId}`);
      sourceIds.add(rawId);
    }
    const selected = new Set<string>(sourceIds);
    if (input.includeSubNotebooks !== false && sourceIds.size > 0) {
      let changed = true;
      while (changed) {
        changed = false;
        for (const notebook of entry.notebooks.values()) {
          if (notebook.parentId && selected.has(notebook.parentId) && !selected.has(notebook.id)) {
            selected.add(notebook.id);
            changed = true;
          }
        }
      }
    }
    for (const note of entry.notes.values()) {
      if (
        (sourceIds.size === 0 || (note.parentId && selected.has(note.parentId))) &&
        note.deletedTime === 0 &&
        note.parentId &&
        !isNotebookTrashed(entry, note.parentId) &&
        !isConflictNote(note) &&
        note.properties.encryption_applied !== '1'
      ) {
        noteIds.push(note.id);
      }
    }
    if (noteIds.length > MAX_ORGANIZE_NOTES) {
      throw new OrganizeValidationError(`Scope matched ${noteIds.length} notes, exceeding the maximum of ${MAX_ORGANIZE_NOTES}`);
    }
    if (noteIds.length === 0 && !allowEmpty) throw new OrganizeValidationError('The selected scope contains no active notes');
    return noteIds;
  }

  /** Counts the active notes a start request would match without creating a job or calling the AI provider. */
  public async countJob(sessionId: string, input: StartJobInput): Promise<{ matched: number }> {
    if (!this.isEnabled()) throw new OrganizeValidationError('Auto-organize is not configured on this server', 503);
    if (input.includeSubNotebooks !== undefined && typeof input.includeSubNotebooks !== 'boolean') {
      throw new OrganizeValidationError('includeSubNotebooks must be a boolean');
    }
    if (input.mode !== undefined && input.mode !== 'organize' && input.mode !== 'retitle') {
      throw new OrganizeValidationError('mode must be organize or retitle');
    }
    // Validate titleDetail on dryRun as well (ignored when counting)
    parseTitleDetail(input.titleDetail);
    const entry = await noteCache.ensureFresh(sessionId, 'stale-ok');
    const ids = this.resolveStartNoteIds(entry, input, true);
    const matched = ids.filter((id) => {
      const note = entry.notes.get(id);
      return Boolean(note && note.deletedTime === 0 && note.parentId && !isNotebookTrashed(entry, note.parentId) && !isConflictNote(note) && note.properties.encryption_applied !== '1');
    }).length;
    return { matched };
  }

  private findRunningJobId(ownerKey: string, state: OwnerJobState, excludeJobId?: string): string | null {
    const activeId = this.activeRunningJobIds.get(ownerKey);
    if (activeId && activeId !== excludeJobId) return activeId;
    const summaryRunning = state.summaries.find((s) => s.status === 'running' && s.id !== excludeJobId);
    return summaryRunning ? summaryRunning.id : null;
  }

  public listJobs(sessionId: string): { jobs: OrganizeJobSummary[] } {
    const ownerKey = this.attachSession(sessionId);
    const state = this.getOrLoadOwnerState(ownerKey);
    for (const job of state.loadedJobs.values()) {
      this.upsertSummary(state, job);
    }
    sortSummariesNewestFirst(state.summaries);
    return {
      jobs: state.summaries.map((s) => ({
        ...s,
        mode: s.mode === 'retitle' ? 'retitle' : 'organize',
        titleDetail: isValidTitleDetail(s.titleDetail) ? s.titleDetail : 'short',
        progress: { ...s.progress },
        usage: { ...s.usage },
      })),
    };
  }

  private async buildNoteExcerpt(
    entry: CacheEntry,
    note: RawJoplinItem,
    sessionId?: string,
    maxChars = MAX_UNIQUENESS_EXCERPT_CHARS
  ): Promise<string> {
    const rawBody = stripLinksFromBody(note.body, markupLanguageOf(note.properties), maxChars);
    const rawOcr = sessionId
      ? await noteCache.getNoteAttachmentText(sessionId, note.id, { maxChars })
      : noteCache.getAttachmentTextFromEntry(entry, note.id, { maxChars });
    const ocrTrim = rawOcr.trim();
    const bodyTrim = rawBody.trim();
    if (!bodyTrim) return ocrTrim.slice(0, maxChars);
    if (!ocrTrim) return bodyTrim.slice(0, maxChars);
    const bodyBudget = Math.min(bodyTrim.length, Math.floor(maxChars * 0.45));
    const bodyPart = bodyTrim.length > bodyBudget ? `${bodyTrim.slice(0, bodyBudget - 1).trimEnd()}…` : bodyTrim;
    const ocrBudget = Math.max(0, maxChars - bodyPart.length - 1);
    const ocrPart = ocrTrim.length > ocrBudget ? `${ocrTrim.slice(0, Math.max(0, ocrBudget - 1)).trimEnd()}…` : ocrTrim;
    return ocrPart ? `${bodyPart}\n${ocrPart}` : bodyPart;
  }

  private collectActiveNotesByTitleKey(
    entry: CacheEntry,
    excludeNoteIds: ReadonlySet<string>
  ): Map<string, RawJoplinItem[]> {
    const map = new Map<string, RawJoplinItem[]>();
    for (const note of entry.notes.values()) {
      if (excludeNoteIds.has(note.id)) continue;
      if (
        note.deletedTime > 0 ||
        isConflictNote(note) ||
        note.properties.encryption_applied === '1' ||
        (note.parentId && isNotebookTrashed(entry, note.parentId))
      ) {
        continue;
      }
      const key = normalizeTitleKey(note.title);
      if (!key) continue;
      const list = map.get(key) ?? [];
      list.push(note);
      map.set(key, list);
    }
    return map;
  }

  /** Suggests a title for one editable note without creating a persisted job. */
  public async suggestRetitle(
    sessionId: string,
    noteId: unknown,
    rawTitleDetail?: unknown
  ): Promise<{ title: string }> {
    if (!this.isEnabled()) throw new OrganizeValidationError('Auto-organize is not configured on this server', 503);
    if (typeof noteId !== 'string') throw new OrganizeValidationError('noteId is required');
    assertValidId(noteId, 'note id');
    const titleDetail = parseTitleDetail(rawTitleDetail);
    const entry = await noteCache.ensureFresh(sessionId, 'stale-ok');
    const note = entry.notes.get(noteId);
    if (!note) throw new OrganizeValidationError(`Note not found: ${noteId}`, 404);
    if (note.properties.encryption_applied === '1') {
      throw new OrganizeValidationError('Encrypted notes cannot be read or retitled', 422);
    }
    const bodyText = stripLinksFromBody(note.body, markupLanguageOf(note.properties), MAX_BODY_CHARS);
    const attachmentFilenames: string[] = [];
    const seenFilenames = new Set<string>();
    for (const resId of extractLinkedResourceIds(note.body)) {
      const res = entry.resources.get(resId);
      const filename = sanitizeLine(res?.filename || res?.title || '');
      if (filename && !seenFilenames.has(filename)) {
        seenFilenames.add(filename);
        attachmentFilenames.push(filename);
      }
    }
    const ocrText = await noteCache.getNoteAttachmentText(sessionId, note.id, { maxChars: MAX_OCR_CHARS });
    const messages: LlmMessage[] = [
      { role: 'system', content: buildRetitleSystemPrompt(titleDetail) },
      {
        role: 'user',
        content: buildRetitleUserPrompt({
          currentTitle: note.title,
          notebookPath: buildNotebookPaths(entry).pathById.get(note.parentId) ?? '',
          createdDate: formatIsoDate(note.userCreatedTime || note.createdTime || note.userUpdatedTime || note.updatedTime),
          bodyText,
          attachmentFilenames,
          ocrText,
        }),
      },
    ];
    const completion = this.getCompletionClient();
    const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const first = await completion(messages, timeoutSignal);
    let parsed = parseAndValidateRetitleSuggestion(first.content, { currentTitle: note.title, titleDetail });
    if (!parsed.ok) {
      const repair = await completion([
        ...messages,
        { role: 'assistant', content: first.content },
        { role: 'user', content: `Your previous response was invalid (${parsed.error}). Reply ONLY with { "title": string, "confidence": number, "reason": string }.` },
      ], timeoutSignal);
      parsed = parseAndValidateRetitleSuggestion(repair.content, { currentTitle: note.title, titleDetail });
    }
    if (!parsed.ok) throw new OrganizeValidationError('Model returned invalid title suggestion', 502);

    let suggestedTitle = parsed.suggestion.title;
    const suggestedKey = normalizeTitleKey(suggestedTitle);
    const othersByKey = this.collectActiveNotesByTitleKey(entry, new Set([note.id]));
    const collidingOthers = suggestedKey ? othersByKey.get(suggestedKey) ?? [] : [];

    if (collidingOthers.length > 0) {
      try {
        const existingNotes: UniquenessExistingNote[] = [];
        for (const other of collidingOthers.slice(0, MAX_UNIQUENESS_CONTEXT_NOTES)) {
          existingNotes.push({
            createdDate: formatIsoDate(other.userCreatedTime || other.createdTime || other.userUpdatedTime || other.updatedTime),
            title: other.title,
            excerpt: await this.buildNoteExcerpt(entry, other, sessionId),
          });
        }
        const targetExcerpt = await this.buildNoteExcerpt(entry, note, sessionId);
        const disambigMessages: LlmMessage[] = [
          { role: 'system', content: buildUniquenessSystemPrompt(titleDetail) },
          {
            role: 'user',
            content: buildUniquenessUserPrompt({
              collidingTitle: suggestedTitle,
              existingNotes,
              targetNotes: [
                {
                  noteId: note.id,
                  createdDate: formatIsoDate(note.userCreatedTime || note.createdTime || note.userUpdatedTime || note.updatedTime),
                  currentTitle: note.title,
                  currentSuggestion: suggestedTitle,
                  excerpt: targetExcerpt,
                },
              ],
            }),
          },
        ];
        const disambigResult = await completion(disambigMessages, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
        const validated = parseAndValidateUniquenessResponse(disambigResult.content, {
          targets: [{ noteId: note.id, currentSuggestion: suggestedTitle }],
          forbiddenKeys: new Set(othersByKey.keys()),
          titleDetail,
        });
        if (validated.ok) {
          const uniqueTitle = validated.titles.get(note.id);
          if (uniqueTitle) {
            suggestedTitle = uniqueTitle;
          }
        }
      } catch {
        // Keep the initial suggestion if disambiguation fails
      }
    }

    return { title: suggestedTitle };
  }

  /**
   * Creates and starts an Auto-organize background job for `noteIds`. Refuses with 409 when another
   * job for the same owner is already running.
   */
  public async startJob(
    sessionId: string,
    input: StartJobInput
  ): Promise<{ jobId: string }> {
    if (!this.isEnabled()) {
      throw new OrganizeValidationError('Auto-organize is not configured on this server', 503);
    }
    const ownerKey = this.attachSession(sessionId);

    let mode: OrganizeJobMode = 'organize';
    if (input.mode !== undefined) {
      if (input.mode !== 'organize' && input.mode !== 'retitle') {
        throw new OrganizeValidationError('mode must be organize or retitle');
      }
      mode = input.mode;
    }
    const titleDetail = parseTitleDetail(input.titleDetail);
    if (input.includeSubNotebooks !== undefined && typeof input.includeSubNotebooks !== 'boolean') {
      throw new OrganizeValidationError('includeSubNotebooks must be a boolean');
    }
    let uniqueNoteIds: string[];

    const excludeSet = new Set<string>();
    if (input.excludeNotebookIds !== undefined) {
      if (!Array.isArray(input.excludeNotebookIds)) {
        throw new OrganizeValidationError('excludeNotebookIds must be an array of notebook ids');
      }
      if (input.excludeNotebookIds.length > MAX_EXCLUDED_NOTEBOOKS) {
        throw new OrganizeValidationError(`Cannot exclude more than ${MAX_EXCLUDED_NOTEBOOKS} notebooks`);
      }
      for (const rawNbId of input.excludeNotebookIds) {
        if (typeof rawNbId !== 'string') {
          throw new OrganizeValidationError('excludeNotebookIds must contain strings only');
        }
        assertValidId(rawNbId, 'notebook id');
        excludeSet.add(rawNbId);
      }
    }

    const state = this.getOrLoadOwnerState(ownerKey);
    const runningJobId = this.findRunningJobId(ownerKey, state);
    if (runningJobId) {
      throw new OrganizeValidationError(
        `Another Auto-organize job (${runningJobId}) is already running. Cancel it before starting a new job.`,
        409,
        { runningJobId }
      );
    }

    const entry = await noteCache.ensureFresh(sessionId, 'stale-ok');
    uniqueNoteIds = this.resolveStartNoteIds(entry, input);
    const seenNoteIds = new Set(uniqueNoteIds);
    // A second request (double click, other tab) may have started a job while the cache refreshed.
    const startedMeanwhile = this.findRunningJobId(ownerKey, state);
    if (startedMeanwhile) {
      throw new OrganizeValidationError(
        `Another Auto-organize job (${startedMeanwhile}) is already running. Cancel it before starting a new job.`,
        409,
        { runningJobId: startedMeanwhile }
      );
    }
    const { systemPrompt, allowedNotebookIds, pathById } = mode === 'retitle'
      ? { systemPrompt: buildRetitleSystemPrompt(titleDetail), allowedNotebookIds: [], pathById: buildNotebookPaths(entry).pathById }
      : buildOrganizeSystemPrompt(entry, excludeSet, titleDetail);

    const items: InternalJobItem[] = uniqueNoteIds.map((noteId) => {
      const note = entry.notes.get(noteId);
      if (!note) {
        return {
          noteId,
          currentTitle: '',
          currentNotebookId: '',
          currentNotebookPath: '',
          updatedTime: 0,
          status: 'failed',
          skipped: true,
          error: 'Note not found',
        };
      }
      if (note.properties.encryption_applied === '1') {
        return {
          noteId,
          currentTitle: 'Encrypted note',
          currentNotebookId: note.parentId || '',
          currentNotebookPath: resolveNotebookPath(entry, note.parentId || '', pathById),
          updatedTime: note.updatedTime,
          status: 'failed',
          skipped: true,
          error: 'Encrypted notes cannot be read or organized',
        };
      }
      if (note.deletedTime > 0 || isConflictNote(note) || (note.parentId && isNotebookTrashed(entry, note.parentId))) {
        return {
          noteId,
          currentTitle: note.title,
          currentNotebookId: note.parentId || '',
          currentNotebookPath: resolveNotebookPath(entry, note.parentId || '', pathById),
          updatedTime: note.updatedTime,
          status: 'failed',
          skipped: true,
          error: isConflictNote(note) ? 'Conflict copies cannot be auto-organized here' : 'Trashed notes cannot be organized',
        };
      }
      return {
        noteId,
        currentTitle: note.title,
        currentNotebookId: note.parentId || '',
        currentNotebookPath: pathById.get(note.parentId || '') ?? '',
        updatedTime: note.updatedTime,
        status: 'pending',
      };
    });

    const hasPending = items.some((i) => i.status === 'pending');
    const createdAt = Math.max(Date.now(), (state.summaries[0]?.createdAt ?? 0) + 1);
    const job: InternalOrganizeJob = {
      id: randomUUID().replace(/-/g, ''),
      mode,
      titleDetail,
      ownerKey,
      status: hasPending ? 'running' : 'done',
      excludeNotebookIds: [...excludeSet],
      allowedNotebookIds,
      systemPrompt,
      items,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      lastUndo: null,
      createdAt,
      updatedAt: createdAt,
    };

    state.loadedJobs.set(job.id, job);
    this.saveJobNow(ownerKey, job.id);

    if (hasPending) {
      const similarityIndex = mode === 'organize' ? buildNoteSimilarityIndex(entry, {
        excludeNotebookIds: excludeSet,
        excludeNoteIds: seenNoteIds,
      }) : undefined;
      this.startWorkerLoop(ownerKey, job, sessionId, undefined, similarityIndex);
    } else {
      this.markJobAccessed(ownerKey, state, job);
    }

    return { jobId: job.id };
  }

  private startWorkerLoop(
    ownerKey: string,
    job: InternalOrganizeJob,
    initialSessionId?: string,
    initialEntry?: CacheEntry,
    initialSimilarityIndex?: NoteSimilarityIndex
  ): void {
    if (this.activeLoops.has(ownerKey)) return;

    const controller = new AbortController();
    this.activeControllers.set(ownerKey, controller);
    this.activeRunningJobIds.set(ownerKey, job.id);

    const cfg = this.resolveConfig();
    const concurrency = Math.max(1, cfg.aiConcurrency);
    const allowedSet = new Set(job.allowedNotebookIds);
    const excludeSet = new Set(job.excludeNotebookIds);
    const jobNoteIds = new Set(job.items.map((it) => it.noteId));
    const completionFn = this.getCompletionClient();

    let similarityIndex: NoteSimilarityIndex | null = initialSimilarityIndex ?? null;
    if (similarityIndex) {
      this.activeIndexes.set(ownerKey, similarityIndex);
    }

    const ensureSimilarityIndex = (entry: CacheEntry): NoteSimilarityIndex => {
      if (!similarityIndex) {
        similarityIndex = buildNoteSimilarityIndex(entry, {
          excludeNotebookIds: excludeSet,
          excludeNoteIds: jobNoteIds,
        });
        this.activeIndexes.set(ownerKey, similarityIndex);
      }
      return similarityIndex;
    };

    const addUsage = (usage?: Partial<OrganizeUsage>) => {
      if (!usage) return;
      const p = typeof usage.promptTokens === 'number' ? usage.promptTokens : 0;
      const c = typeof usage.completionTokens === 'number' ? usage.completionTokens : 0;
      const t = typeof usage.totalTokens === 'number' ? usage.totalTokens : p + c;
      job.usage.promptTokens += p;
      job.usage.completionTokens += c;
      job.usage.totalTokens += t;
    };

    let loopPromise: Promise<void> | undefined;
    loopPromise = (async () => {
      try {
        let nextIndex = 0;

        const runOne = async (): Promise<void> => {
          while (!controller.signal.aborted && job.status === 'running') {
            const idx = nextIndex++;
            if (idx >= job.items.length) return;
            const item = job.items[idx];
            if (item.status !== 'pending') continue;

            item.status = 'running';
            job.updatedAt = Date.now();

            try {
              const liveSessionId = this.activeSessions.get(ownerKey) ?? initialSessionId;
              const entry = liveSessionId
                ? await noteCache.ensureFresh(liveSessionId, 'stale-ok')
                : initialEntry ?? noteCache.loadSavedEntryByOwnerKey(ownerKey);

              if (controller.signal.aborted || job.status !== 'running') {
                if (item.status === 'running') item.status = 'pending';
                return;
              }

              if (!entry) {
                item.status = 'pending';
                controller.abort('waiting-for-session');
                return;
              }

              const note = entry.notes.get(item.noteId);
              if (!note) {
                item.status = 'failed';
                item.skipped = true;
                item.error = 'Note not found';
                job.updatedAt = Date.now();
                this.scheduleSave(ownerKey, job.id);
                continue;
              }
              if (note.properties.encryption_applied === '1') {
                item.status = 'failed';
                item.skipped = true;
                item.error = 'Encrypted notes cannot be read or organized';
                job.updatedAt = Date.now();
                this.scheduleSave(ownerKey, job.id);
                continue;
              }
              if (
                note.deletedTime > 0 ||
                isConflictNote(note) ||
                (note.parentId && isNotebookTrashed(entry, note.parentId))
              ) {
                item.status = 'failed';
                item.skipped = true;
                item.error = isConflictNote(note)
                  ? 'Conflict copies cannot be auto-organized here'
                  : 'Trashed notes cannot be organized';
                job.updatedAt = Date.now();
                this.scheduleSave(ownerKey, job.id);
                continue;
              }

              const index = ensureSimilarityIndex(entry);
              const bodyText = stripLinksFromBody(note.body, markupLanguageOf(note.properties), MAX_BODY_CHARS);
              const attachmentFilenames: string[] = [];
              const seenFilenames = new Set<string>();
              for (const resId of extractLinkedResourceIds(note.body)) {
                const res = entry.resources.get(resId);
                const filename = sanitizeLine(res?.filename || res?.title || '');
                if (filename && !seenFilenames.has(filename)) {
                  seenFilenames.add(filename);
                  attachmentFilenames.push(filename);
                }
              }

              const ocrText = liveSessionId
                ? await noteCache.getNoteAttachmentText(liveSessionId, item.noteId, { maxChars: MAX_OCR_CHARS })
                : noteCache.getAttachmentTextFromEntry(entry, item.noteId, { maxChars: MAX_OCR_CHARS });

              if (controller.signal.aborted || job.status !== 'running') {
                if (item.status === 'running') item.status = 'pending';
                return;
              }

              const similarNotes = job.mode === 'organize' && ocrText.trim() ? index.findSimilar(ocrText, MAX_SIMILAR_NOTES) : [];
              const userPrompt = job.mode === 'retitle'
                ? buildRetitleUserPrompt({
                    currentTitle: note.title,
                    notebookPath: item.currentNotebookPath,
                    createdDate: formatIsoDate(note.userCreatedTime || note.createdTime || note.userUpdatedTime || note.updatedTime),
                    bodyText,
                    attachmentFilenames,
                    ocrText,
                  })
                : buildOrganizeUserPrompt({
                    currentTitle: note.title,
                    currentNotebookId: note.parentId || '',
                    currentNotebookPath: item.currentNotebookPath,
                    createdDate: formatIsoDate(note.userCreatedTime || note.createdTime || note.userUpdatedTime || note.updatedTime),
                    bodyText,
                    attachmentFilenames,
                    ocrText,
                    similarNotes,
                  });

              const messages: LlmMessage[] = [
                { role: 'system', content: job.systemPrompt },
                { role: 'user', content: userPrompt },
              ];

              const firstResult = await completionFn(messages, controller.signal);
              addUsage(firstResult.usage);

              let validation = job.mode === 'retitle'
                ? parseAndValidateRetitleSuggestion(firstResult.content, { currentTitle: note.title, titleDetail: job.titleDetail })
                : parseAndValidateSuggestion(firstResult.content, {
                    currentTitle: note.title,
                    currentNotebookId: note.parentId || '',
                    allowedNotebookIds: allowedSet,
                    titleDetail: job.titleDetail,
                  });

              if (!validation.ok) {
                if (controller.signal.aborted || job.status !== 'running') {
                  if (item.status === 'running') item.status = 'pending';
                  return;
                }
                const repairMessages: LlmMessage[] = [
                  ...messages,
                  { role: 'assistant', content: firstResult.content },
                  {
                    role: 'user',
                    content: job.mode === 'retitle'
                      ? `Your previous response was invalid (${validation.error}). Reply ONLY with a valid JSON object matching { "title": string, "confidence": number, "reason": string }.`
                      : `Your previous response was invalid (${validation.error}). Reply ONLY with a valid JSON object matching { "title": string, "notebookId": string, "tags": string[], "confidence": number, "documentDate": "YYYY-MM-DD" | null, "reason": string }.`,
                  },
                ];
                const repairResult = await completionFn(repairMessages, controller.signal);
                addUsage(repairResult.usage);
                validation = job.mode === 'retitle'
                  ? parseAndValidateRetitleSuggestion(repairResult.content, { currentTitle: note.title, titleDetail: job.titleDetail })
                  : parseAndValidateSuggestion(repairResult.content, {
                      currentTitle: note.title,
                      currentNotebookId: note.parentId || '',
                      allowedNotebookIds: allowedSet,
                      titleDetail: job.titleDetail,
                    });
              }

              if (!validation.ok) {
                item.status = 'failed';
                item.error = 'Model returned invalid suggestion JSON';
              } else {
                item.status = 'done';
                delete item.error;
                delete item.skipped;
                delete item.titleMadeUnique;
                delete item.titleCollision;
                item.suggestion = validation.suggestion;
                item.unchanged = job.mode === 'retitle' && validation.suggestion.title === sanitizeLine(note.title);
              }
            } catch (err) {
              if (controller.signal.aborted) {
                if (item.status === 'running') item.status = 'pending';
                return;
              }
              item.status = 'failed';
              item.error = err instanceof Error ? err.message : 'Failed to analyse note';
            }

            job.updatedAt = Date.now();
            this.scheduleSave(ownerKey, job.id);
          }
        };

        await Promise.all(Array.from({ length: Math.min(concurrency, job.items.length) }, runOne));

        if (!controller.signal.aborted && job.status === 'running') {
          await this.runUniquenessPass({
            ownerKey,
            job,
            completionFn,
            signal: controller.signal,
            addUsage,
            initialSessionId,
            initialEntry,
          });
        }

        if (!controller.signal.aborted && job.status === 'running') {
          job.status = 'done';
          job.updatedAt = Date.now();
        }
      } finally {
        if (this.activeControllers.get(ownerKey) === controller) {
          this.activeControllers.delete(ownerKey);
        }
        if (loopPromise && this.activeLoops.get(ownerKey) === loopPromise) {
          this.activeLoops.delete(ownerKey);
          this.activeRunningJobIds.delete(ownerKey);
          this.activeIndexes.delete(ownerKey);
        } else if (similarityIndex && this.activeIndexes.get(ownerKey) === similarityIndex) {
          this.activeIndexes.delete(ownerKey);
        }
        similarityIndex = null;
        initialSimilarityIndex = undefined;
        this.saveJobNow(ownerKey, job.id);
        const ownerState = this.owners.get(ownerKey);
        if (ownerState && job.status !== 'running') {
          this.markJobAccessed(ownerKey, ownerState, job);
        }
      }
    })();

    this.activeLoops.set(ownerKey, loopPromise);
  }

  /**
   * Disambiguates colliding suggested titles across the job's done unapplied items and against
   * existing active notes (case/whitespace-insensitive). Never renames non-job notes.
   */
  private async runUniquenessPass(opts: {
    ownerKey: string;
    job: InternalOrganizeJob;
    completionFn: LlmCompletionFn;
    signal: AbortSignal;
    addUsage: (usage?: Partial<OrganizeUsage>) => void;
    initialSessionId?: string;
    initialEntry?: CacheEntry;
  }): Promise<void> {
    const { ownerKey, job, completionFn, signal, addUsage, initialSessionId, initialEntry } = opts;
    if (signal.aborted || job.status !== 'running') return;

    const liveSessionId = this.activeSessions.get(ownerKey) ?? initialSessionId;
    let entry: CacheEntry | null = null;
    try {
      entry = liveSessionId
        ? await noteCache.ensureFresh(liveSessionId, 'stale-ok')
        : initialEntry ?? noteCache.loadSavedEntryByOwnerKey(ownerKey);
    } catch {
      entry = initialEntry ?? noteCache.loadSavedEntryByOwnerKey(ownerKey);
    }
    if (signal.aborted || job.status !== 'running') return;

    for (const item of job.items) {
      delete item.titleCollision;
    }

    const candidateItems = job.items.filter((it) => it.status === 'done' && it.suggestion && !it.applied);
    if (candidateItems.length === 0) return;

    const candidateIds = new Set(candidateItems.map((it) => it.noteId));
    const externalByKey = entry ? this.collectActiveNotesByTitleKey(entry, candidateIds) : new Map<string, RawJoplinItem[]>();

    const groups = new Map<string, InternalJobItem[]>();
    for (const item of candidateItems) {
      const key = normalizeTitleKey(item.suggestion!.title);
      if (!key) continue;
      const list = groups.get(key) ?? [];
      list.push(item);
      groups.set(key, list);
    }

    const systemPrompt = buildUniquenessSystemPrompt(job.titleDetail);

    for (const [key, group] of groups) {
      if (signal.aborted || job.status !== 'running') return;
      const collidingExternal = externalByKey.get(key) ?? [];
      if (group.length < 2 && collidingExternal.length === 0) continue;

      const existingNotes: UniquenessExistingNote[] = [];
      if (entry && collidingExternal.length > 0) {
        for (const ext of collidingExternal.slice(0, MAX_UNIQUENESS_CONTEXT_NOTES)) {
          existingNotes.push({
            createdDate: formatIsoDate(ext.userCreatedTime || ext.createdTime || ext.userUpdatedTime || ext.updatedTime),
            title: ext.title,
            excerpt: await this.buildNoteExcerpt(entry, ext, liveSessionId),
          });
        }
      }

      const claimedKeys = new Set<string>();
      if (collidingExternal.length > 0) {
        claimedKeys.add(key);
      }
      const alreadyTakenTitles: string[] = [];

      for (let offset = 0; offset < group.length; offset += MAX_UNIQUENESS_CHUNK_SIZE) {
        if (signal.aborted || job.status !== 'running') return;
        const chunk = group.slice(offset, offset + MAX_UNIQUENESS_CHUNK_SIZE);
        const targetNotes: UniquenessTargetNote[] = [];
        for (const item of chunk) {
          const liveNote = entry?.notes.get(item.noteId);
          const excerpt =
            entry && liveNote ? await this.buildNoteExcerpt(entry, liveNote, liveSessionId) : '';
          targetNotes.push({
            noteId: item.noteId,
            createdDate: formatIsoDate(
              liveNote?.userCreatedTime || liveNote?.createdTime || liveNote?.userUpdatedTime || liveNote?.updatedTime || item.updatedTime
            ),
            currentTitle: liveNote?.title ?? item.currentTitle,
            notebookPath: item.currentNotebookPath,
            currentSuggestion: item.suggestion!.title,
            excerpt,
          });
        }

        const messages: LlmMessage[] = [
          { role: 'system', content: systemPrompt },
          {
            role: 'user',
            content: buildUniquenessUserPrompt({
              collidingTitle: chunk[0].suggestion!.title,
              targetNotes,
              existingNotes,
              alreadyTakenTitles,
            }),
          },
        ];

        try {
          const result = await completionFn(messages, signal);
          addUsage(result.usage);
          if (signal.aborted || job.status !== 'running') return;

          const validated = parseAndValidateUniquenessResponse(result.content, {
            targets: chunk.map((it) => ({ noteId: it.noteId, currentSuggestion: it.suggestion!.title })),
            forbiddenKeys: claimedKeys,
            titleDetail: job.titleDetail,
          });
          if (validated.ok) {
            for (const item of chunk) {
              const nextTitle = validated.titles.get(item.noteId)!;
              const prevTitle = item.suggestion!.title;
              if (nextTitle !== prevTitle) {
                item.suggestion!.title = nextTitle;
                item.titleMadeUnique = true;
                const liveNote = entry?.notes.get(item.noteId);
                const baselineTitle = liveNote ? liveNote.title : item.currentTitle;
                item.unchanged = job.mode === 'retitle' && nextTitle === sanitizeLine(baselineTitle);
              }
              claimedKeys.add(normalizeTitleKey(nextTitle));
              alreadyTakenTitles.push(nextTitle);
            }
          }
        } catch {
          if (signal.aborted) return;
          // Keep original titles on provider failure; final collision scan will flag remaining collisions.
        }
      }
    }

    // Recompute any remaining collisions across all active notes + job candidates.
    const finalCounts = new Map<string, number>();
    for (const [k, extList] of externalByKey) {
      finalCounts.set(k, (finalCounts.get(k) ?? 0) + extList.length);
    }
    for (const item of candidateItems) {
      const k = normalizeTitleKey(item.suggestion!.title);
      if (k) finalCounts.set(k, (finalCounts.get(k) ?? 0) + 1);
    }
    for (const item of candidateItems) {
      const k = normalizeTitleKey(item.suggestion!.title);
      const otherCount = k ? Math.max(0, (finalCounts.get(k) ?? 0) - 1) : 0;
      if (otherCount > 0) {
        item.titleCollision = otherCount;
      } else {
        delete item.titleCollision;
      }
    }

    job.updatedAt = Date.now();
    this.scheduleSave(ownerKey, job.id);
  }

  /** Runs apply/undo for one job one at a time so their undo records can't overwrite each other. */
  private async withJobLock<T>(sessionId: string, jobId: string, fn: () => Promise<T>): Promise<T> {
    const { ownerKey } = this.assertOwnerJob(sessionId, jobId);
    const key = this.persistKey(ownerKey, jobId);
    const run = (this.jobLocks.get(key) ?? Promise.resolve()).then(fn);
    const tail = run.catch(() => undefined);
    this.jobLocks.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.jobLocks.get(key) === tail) this.jobLocks.delete(key);
    }
  }

  private assertOwnerJob(
    sessionId: string,
    jobId: string
  ): { ownerKey: string; state: OwnerJobState; job: InternalOrganizeJob } {
    if (!SAFE_JOB_ID_RE.test(jobId)) {
      throw new OrganizeValidationError('Invalid job id');
    }
    const ownerKey = this.attachSession(sessionId);
    const state = this.getOrLoadOwnerState(ownerKey);
    const hasSummary = state.summaries.some((s) => s.id === jobId);
    let job = state.loadedJobs.get(jobId);
    if (!job && hasSummary) {
      job = this.loadJobFromDisk(ownerKey, jobId) ?? undefined;
      if (job) {
        state.loadedJobs.set(job.id, job);
      }
    }
    if (!hasSummary || !job) {
      throw new OrganizeValidationError(`Organize job not found: ${jobId}`, 404);
    }
    this.markJobAccessed(ownerKey, state, job);
    return { ownerKey, state, job };
  }

  public async getJob(
    sessionId: string,
    jobId: string,
    query: { offset?: number; limit?: number; filter?: OrganizeFilter } = {}
  ): Promise<OrganizeJobResponse> {
    const { ownerKey, job } = this.assertOwnerJob(sessionId, jobId);

    const offset = Number.isFinite(query.offset) && (query.offset ?? 0) >= 0 ? Math.floor(query.offset!) : 0;
    const rawLimit = Number.isFinite(query.limit) ? Math.floor(query.limit!) : 100;
    const limit = Math.max(1, Math.min(500, rawLimit || 100));
    const filter: OrganizeFilter =
      query.filter === 'very-high' || query.filter === 'high' || query.filter === 'moves' ? query.filter : 'all';

    const entry = noteCache.peekEntry(sessionId) ?? noteCache.loadSavedEntryByOwnerKey(ownerKey);
    const pathById = entry ? buildNotebookPaths(entry).pathById : null;
    const existingTags = new Set(
      entry
        ? [...entry.tags.values()].filter((t) => !(t.deletedTime > 0)).map((t) => t.title.trim().toLowerCase())
        : []
    );
    const keepTag = recurringTagFilter(job.items, existingTags);

    let done = 0;
    let failed = 0;
    let appliedCount = 0;
    let retryableFailedCount = 0;
    let pendingCount = 0;
    const goneIds = new Set<string>();
    const filterCounts: OrganizeFilterCounts = {
      all: job.items.length,
      veryHigh: 0,
      veryHighUnapplied: 0,
      high: 0,
      highUnapplied: 0,
      moves: 0,
      movesUnapplied: 0,
    };
    const matchingItems: InternalJobItem[] = [];

    for (const item of job.items) {
      if (item.status === 'done') done++;
      else if (item.status === 'pending') pendingCount++;
      else if (item.status === 'failed') {
        failed++;
        if (classifyRetryability(item, entry).retryable) {
          retryableFailedCount++;
        }
      }
      if (item.applied) appliedCount++;

      let matchesFilter = filter === 'all';
      if (item.status === 'done' && item.suggestion && !item.unchanged) {
        // Unapplied suggestions for notes trashed since the job ran can never be applied: keep them out
        // of the "left to apply" counts so the numbers reach zero once everything applicable is done.
        const gone = !item.applied && isNoteGone(entry, item.noteId);
        if (gone) goneIds.add(item.noteId);
        const open = !item.applied && !gone;
        const conf = item.suggestion.confidence;
        const liveNote = entry?.notes.get(item.noteId);
        const currentNotebookId = liveNote ? liveNote.parentId || '' : item.currentNotebookId;
        const isVeryHigh = conf >= VERY_HIGH_CONFIDENCE_THRESHOLD;
        const isHigh = conf >= HIGH_CONFIDENCE_THRESHOLD;
        const isMove = Boolean(item.suggestion.notebookId && item.suggestion.notebookId !== currentNotebookId);

        if (isVeryHigh) {
          filterCounts.veryHigh++;
          if (open) filterCounts.veryHighUnapplied++;
        }
        if (isHigh) {
          filterCounts.high++;
          if (open) filterCounts.highUnapplied++;
        }
        if (isMove) {
          filterCounts.moves++;
          if (open) filterCounts.movesUnapplied++;
        }

        if (filter === 'very-high') matchesFilter = isVeryHigh;
        else if (filter === 'high') matchesFilter = isHigh;
        else if (filter === 'moves') matchesFilter = isMove;
      }

      if (matchesFilter) {
        matchingItems.push(item);
      }
    }

    // Applied rows sink to the end (stable sort) so the first page shows the work left; otherwise
    // "Select all" ticks nothing visible once the first page has been applied.
    const isSettled = (it: InternalJobItem) => Number(Boolean(it.applied) || goneIds.has(it.noteId));
    matchingItems.sort((a, b) => isSettled(a) - isSettled(b));

    const slice = matchingItems.slice(offset, offset + limit).map((item): OrganizeJobItem => {
      const liveNote = entry?.notes.get(item.noteId);
      const currentTitle = liveNote ? liveNote.title : item.currentTitle;
      const currentNotebookId = liveNote ? liveNote.parentId || '' : item.currentNotebookId;
      const currentNotebookPath =
        (pathById && currentNotebookId ? pathById.get(currentNotebookId) : undefined) ?? item.currentNotebookPath;
      const updatedTime = liveNote ? liveNote.updatedTime : item.updatedTime;
      const isNonRetryableFailed = item.status === 'failed' && !classifyRetryability(item, entry).retryable;
      // `skipped` reflects live state (a restored note can be retried), not the flag stored at skip time.
      const { skipped: _storedSkipped, ...rest } = item;
      return {
        ...rest,
        ...(isNonRetryableFailed ? { skipped: true } : {}),
        ...(goneIds.has(item.noteId) ? { gone: true } : {}),
        currentTitle,
        currentNotebookId,
        currentNotebookPath,
        updatedTime,
        ...(item.suggestion ? { suggestion: { ...item.suggestion, tags: item.suggestion.tags.filter(keepTag) } } : {}),
      };
    });

    return {
      id: job.id,
      mode: job.mode ?? 'organize',
      titleDetail: isValidTitleDetail(job.titleDetail) ? job.titleDetail : 'short',
      status: job.status,
      ...(job.error ? { error: job.error } : {}),
      excludeNotebookIds: [...job.excludeNotebookIds],
      progress: {
        total: job.items.length,
        done,
        failed,
      },
      appliedCount,
      goneCount: goneIds.size,
      retryableFailedCount,
      pendingCount,
      filter,
      filterCounts,
      usage: { ...job.usage },
      offset,
      limit,
      totalItems: matchingItems.length,
      canUndo: Boolean(job.lastUndo && job.lastUndo.items.length > 0),
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      items: slice,
    };
  }

  /**
   * Lists all unapplied completed `noteId`s across the whole job that satisfy the requested
   * confidence threshold (`very-high` >= 0.85, `high` >= 0.7), skipping notes trashed since the job ran.
   */
  public async getApplyTargets(
    sessionId: string,
    jobId: string,
    mode: OrganizeSelectionMode
  ): Promise<OrganizeTargetsResponse> {
    const { ownerKey, job } = this.assertOwnerJob(sessionId, jobId);
    const threshold = mode === 'very-high' ? VERY_HIGH_CONFIDENCE_THRESHOLD : HIGH_CONFIDENCE_THRESHOLD;
    const entry = noteCache.peekEntry(sessionId) ?? noteCache.loadSavedEntryByOwnerKey(ownerKey);
    const noteIds: string[] = [];
    for (const item of job.items) {
      if (
        item.status === 'done' &&
        !item.applied &&
        item.suggestion &&
        item.suggestion.confidence >= threshold &&
        !isNoteGone(entry, item.noteId)
      ) {
        noteIds.push(item.noteId);
      }
    }
    return { noteIds };
  }

  public async cancelJob(sessionId: string, jobId: string): Promise<{ id: string; status: OrganizeJobStatus }> {
    const { ownerKey, state, job } = this.assertOwnerJob(sessionId, jobId);
    if (job.status === 'running') {
      job.status = 'cancelled';
      job.updatedAt = Date.now();
      if (this.activeRunningJobIds.get(ownerKey) === job.id) {
        this.activeControllers.get(ownerKey)?.abort('cancelled');
        await this.activeLoops.get(ownerKey)?.catch(() => undefined);
        this.activeIndexes.delete(ownerKey);
      }
      for (const item of job.items) {
        if (item.status === 'running') item.status = 'pending';
      }
      this.saveJobNow(ownerKey, job.id);
      this.markJobAccessed(ownerKey, state, job);
    }
    return { id: job.id, status: job.status };
  }

  public async deleteJob(sessionId: string, jobId: string): Promise<OrganizeDeleteResponse> {
    if (!SAFE_JOB_ID_RE.test(jobId)) {
      throw new OrganizeValidationError('Invalid job id');
    }
    const ownerKey = this.attachSession(sessionId);
    const state = this.getOrLoadOwnerState(ownerKey);
    const summaryIdx = state.summaries.findIndex((s) => s.id === jobId);
    if (summaryIdx < 0) {
      throw new OrganizeValidationError(`Organize job not found: ${jobId}`, 404);
    }
    const summary = state.summaries[summaryIdx];
    if (summary.status === 'running' || this.activeRunningJobIds.get(ownerKey) === jobId) {
      throw new OrganizeValidationError(
        `Cancel the running job (${jobId}) before deleting it.`,
        409,
        { runningJobId: jobId }
      );
    }

    const pKey = this.persistKey(ownerKey, jobId);
    const pending = this.persistTimers.get(pKey);
    if (pending) {
      clearTimeout(pending.timer);
      this.persistTimers.delete(pKey);
    }

    state.summaries.splice(summaryIdx, 1);
    state.loadedJobs.delete(jobId);
    if (state.lastViewedFinishedJobId === jobId) {
      state.lastViewedFinishedJobId = null;
    }

    const jobFile = this.jobFilePath(ownerKey, jobId);
    if (jobFile && existsSync(jobFile)) {
      unlinkSync(jobFile);
    }
    if (this.jobsDir()) {
      this.writeIndexFileSync(ownerKey, state.summaries);
    }

    return { id: jobId, deleted: true };
  }

  public async retryJob(sessionId: string, jobId: string): Promise<OrganizeRetryResponse> {
    if (!this.isEnabled()) {
      throw new OrganizeValidationError('Auto-organize is not configured on this server', 503);
    }
    const { ownerKey, state, job } = this.assertOwnerJob(sessionId, jobId);
    if (job.status === 'running') {
      throw new OrganizeValidationError('This Auto-organize job is already running.', 409, {
        runningJobId: job.id,
      });
    }
    const otherRunningId = this.findRunningJobId(ownerKey, state, job.id);
    if (otherRunningId) {
      throw new OrganizeValidationError(
        `Another Auto-organize job (${otherRunningId}) is already running. Cancel it before retrying this job.`,
        409,
        { runningJobId: otherRunningId }
      );
    }

    const entry = await noteCache.ensureFresh(sessionId, 'stale-ok');
    const excludeSet = new Set(job.excludeNotebookIds);
    const jobTitleDetail: TitleDetail = isValidTitleDetail(job.titleDetail) ? job.titleDetail : 'short';
    const { systemPrompt, allowedNotebookIds, pathById } = job.mode === 'retitle'
      ? { systemPrompt: buildRetitleSystemPrompt(jobTitleDetail), allowedNotebookIds: [], pathById: buildNotebookPaths(entry).pathById }
      : buildOrganizeSystemPrompt(entry, excludeSet, jobTitleDetail);

    const retryTargets: Array<{ item: InternalJobItem; liveNote: RawJoplinItem }> = [];
    const liveSkipUpdates: Array<{ item: InternalJobItem; reason: string }> = [];

    for (const item of job.items) {
      if (item.status !== 'failed') continue;
      const verdict = classifyRetryability(item, entry);
      if (verdict.retryable && verdict.liveNote) {
        retryTargets.push({ item, liveNote: verdict.liveNote });
      } else if (!verdict.retryable && verdict.reason && !item.skipped && !NON_RETRYABLE_ERROR_RE.test(item.error ?? '')) {
        liveSkipUpdates.push({ item, reason: verdict.reason });
      }
    }

    // A cancelled (or stopped) job resumes its never-analysed items along with the retried ones.
    const pendingCount = job.items.filter((it) => it.status === 'pending').length;

    if (retryTargets.length === 0 && pendingCount === 0) {
      for (const { item, reason } of liveSkipUpdates) {
        item.skipped = true;
        item.error = reason;
      }
      if (liveSkipUpdates.length > 0) {
        job.updatedAt = Date.now();
        this.saveJobNow(ownerKey, job.id);
      }
      throw new OrganizeValidationError('Nothing to retry or resume for this job.', 409);
    }

    for (const { item, reason } of liveSkipUpdates) {
      item.skipped = true;
      item.error = reason;
    }

    for (const { item, liveNote } of retryTargets) {
      item.status = 'pending';
      delete item.error;
      delete item.skipped;
      delete item.systemRetryCount;
      item.currentTitle = liveNote.title;
      item.currentNotebookId = liveNote.parentId || '';
      item.currentNotebookPath = pathById.get(item.currentNotebookId) ?? '';
      item.updatedTime = liveNote.updatedTime;
    }

    job.systemPrompt = systemPrompt;
    job.allowedNotebookIds = allowedNotebookIds;
    job.status = 'running';
    delete job.error;
    job.updatedAt = Date.now();

    this.saveJobNow(ownerKey, job.id);

    const similarityIndex = job.mode === 'organize' ? buildNoteSimilarityIndex(entry, {
      excludeNotebookIds: excludeSet,
      excludeNoteIds: new Set(job.items.map((it) => it.noteId)),
    }) : undefined;
    this.startWorkerLoop(ownerKey, job, sessionId, undefined, similarityIndex);

    return {
      id: job.id,
      status: job.status,
      requeuedCount: retryTargets.length + pendingCount,
    };
  }

  public async applyJob(
    sessionId: string,
    jobId: string,
    body: { items?: unknown; undoMode?: unknown }
  ): Promise<OrganizeApplyResponse> {
    return this.withJobLock(sessionId, jobId, () => this.applyJobLocked(sessionId, jobId, body));
  }

  private async applyJobLocked(
    sessionId: string,
    jobId: string,
    body: { items?: unknown; undoMode?: unknown }
  ): Promise<OrganizeApplyResponse> {
    const { ownerKey, job } = this.assertOwnerJob(sessionId, jobId);
    if (!body || !Array.isArray(body.items) || body.items.length === 0) {
      throw new OrganizeValidationError('items must be a non-empty array');
    }
    let undoMode: 'replace' | 'append' = 'replace';
    if (body.undoMode !== undefined) {
      if (body.undoMode !== 'replace' && body.undoMode !== 'append') {
        throw new OrganizeValidationError('undoMode must be replace or append');
      }
      undoMode = body.undoMode;
    }

    const parsedInputs: OrganizeApplyItemInput[] = [];
    const seenNoteIds = new Set<string>();
    for (const raw of body.items) {
      if (!raw || typeof raw !== 'object') {
        throw new OrganizeValidationError('Each item must be an object');
      }
      const item = raw as Record<string, unknown>;
      const noteId = typeof item.noteId === 'string' ? item.noteId : '';
      assertValidId(noteId, 'note id');
      if (item.title !== undefined && typeof item.title !== 'string') {
        throw new OrganizeValidationError('Invalid note title');
      }
      if (item.notebookId !== undefined && typeof item.notebookId !== 'string') {
        throw new OrganizeValidationError('Invalid notebook id');
      }
      if (item.notebookId !== undefined) {
        assertValidId(item.notebookId, 'notebook id');
      }
      if (item.baseUpdatedTime !== undefined && (typeof item.baseUpdatedTime !== 'number' || !Number.isFinite(item.baseUpdatedTime))) {
        throw new OrganizeValidationError('Invalid baseUpdatedTime');
      }
      if (item.useSuggestion !== undefined && typeof item.useSuggestion !== 'boolean') {
        throw new OrganizeValidationError('useSuggestion must be a boolean');
      }
      let addTags: string[] | undefined;
      if (item.addTags !== undefined) {
        if (!Array.isArray(item.addTags) || !item.addTags.every((t) => typeof t === 'string')) {
          throw new OrganizeValidationError('addTags must be an array of strings');
        }
        addTags = item.addTags.map((t) => sanitizeLine(t)).filter(Boolean);
      }
      if (seenNoteIds.has(noteId)) continue;
      seenNoteIds.add(noteId);
      parsedInputs.push({
        noteId,
        ...(item.title !== undefined ? { title: item.title } : {}),
        ...(item.notebookId !== undefined ? { notebookId: item.notebookId } : {}),
        ...(addTags !== undefined ? { addTags } : {}),
        ...(item.baseUpdatedTime !== undefined ? { baseUpdatedTime: item.baseUpdatedTime } : {}),
        ...(item.useSuggestion ? { useSuggestion: true } : {}),
      });
    }

    // Snapshot pre-apply titles and parent notebooks before sending batch updates
    const entry = await noteCache.getEntry(sessionId);
    const jobItemMap = new Map(job.items.map((it) => [it.noteId, it]));
    // Re-applying an applied row would snapshot the AI title as the "previous" one and break undo.
    const inputs = parsedInputs.filter((inp) => !jobItemMap.get(inp.noteId)?.applied && !jobItemMap.get(inp.noteId)?.unchanged);
    const needsSuggestionTags = inputs.some((inp) => inp.useSuggestion && inp.addTags === undefined);
    const keepTag = needsSuggestionTags
      ? recurringTagFilter(
          job.items,
          new Set([...entry.tags.values()].filter((t) => !(t.deletedTime > 0)).map((t) => t.title.trim().toLowerCase()))
        )
      : null;
    const prevSnapshot = new Map<string, { title: string; parentId: string; updatedTime: number }>();

    const batchItems: BatchNoteItem[] = inputs.map((inp) => {
      const liveNote = entry.notes.get(inp.noteId);
      const jobItem = jobItemMap.get(inp.noteId);
      if (inp.useSuggestion && (!jobItem || jobItem.status !== 'done' || !jobItem.suggestion)) {
        throw new OrganizeValidationError(`No completed suggestion available for note ${inp.noteId}`);
      }
      const suggestion = inp.useSuggestion ? jobItem!.suggestion! : undefined;
      const effectiveTitle = inp.title !== undefined ? inp.title : suggestion?.title;
      const effectiveNotebookId = job.mode === 'retitle'
        ? undefined
        : inp.notebookId !== undefined
          ? inp.notebookId
          : suggestion?.notebookId
            ? suggestion.notebookId
            : undefined;
      const effectiveAddTags = job.mode === 'retitle'
        ? undefined
        : inp.addTags !== undefined ? inp.addTags : suggestion ? suggestion.tags.filter(keepTag!) : undefined;

      const prevTitle = liveNote?.title ?? jobItem?.currentTitle ?? '';
      const prevParentId = liveNote?.parentId ?? jobItem?.currentNotebookId ?? '';
      const baseUpdated = inp.baseUpdatedTime ?? liveNote?.updatedTime ?? jobItem?.updatedTime;
      prevSnapshot.set(inp.noteId, {
        title: prevTitle,
        parentId: prevParentId,
        updatedTime: liveNote?.updatedTime ?? jobItem?.updatedTime ?? 0,
      });

      const batchItem: BatchNoteItem = {
        id: inp.noteId,
        ...(baseUpdated !== undefined ? { baseUpdatedTime: baseUpdated } : {}),
        ...(effectiveTitle !== undefined ? { title: effectiveTitle } : {}),
        ...(effectiveNotebookId !== undefined && effectiveNotebookId !== prevParentId
          ? { parentId: effectiveNotebookId }
          : {}),
        ...(effectiveAddTags && effectiveAddTags.length > 0 ? { addTags: effectiveAddTags } : {}),
      };
      // If caller sent unchanged notebookId, ensure batch call still has an explicit change if title/tags weren't sent
      if (
        batchItem.title === undefined &&
        batchItem.parentId === undefined &&
        batchItem.addTags === undefined &&
        effectiveNotebookId !== undefined
      ) {
        batchItem.parentId = effectiveNotebookId;
      }
      return batchItem;
    });

    const allResults: BatchNoteResult[] = [];
    const undoItems: OrganizeUndoRecord['items'] = [];
    let appliedCount = 0;
    let conflictCount = 0;
    let errorCount = 0;

    const recordResult = (res: BatchNoteResult) => {
      const jobItem = jobItemMap.get(res.id);
      const prev = prevSnapshot.get(res.id);
      if (res.status === 'ok') {
        appliedCount++;
        if (jobItem) {
          jobItem.applied = true;
          jobItem.applyStatus = 'ok';
          delete jobItem.applyError;
          if (res.updatedTime !== undefined) jobItem.updatedTime = res.updatedTime;
        }
        if (prev) {
          undoItems.push({
            noteId: res.id,
            baseUpdatedTime: res.updatedTime ?? prev.updatedTime,
            previousTitle: prev.title,
            previousNotebookId: prev.parentId,
            addedTags: res.addedTags ?? [],
          });
        }
      } else if (res.status === 'conflict') {
        conflictCount++;
        if (jobItem) {
          jobItem.applyStatus = 'conflict';
          jobItem.applyError = res.error;
        }
      } else {
        errorCount++;
        if (jobItem) {
          jobItem.applyStatus = 'error';
          jobItem.applyError = res.error;
        }
        // The writer saves title/notebook before linking tags, so a failed tag step can leave the
        // note half-changed: keep an undo entry so the original title and notebook stay recoverable.
        const live = noteCache.peekEntry(sessionId)?.notes.get(res.id);
        if (prev && live && (live.title !== prev.title || (live.parentId || '') !== prev.parentId)) {
          undoItems.push({
            noteId: res.id,
            baseUpdatedTime: live.updatedTime,
            previousTitle: prev.title,
            previousNotebookId: prev.parentId,
            addedTags: [],
          });
        }
      }
    };

    // Record each chunk as it lands and save in `finally`, so a failing later chunk (expired session,
    // server error) can't leave earlier, already written notes unmarked and without undo.
    try {
      for (let offset = 0; offset < batchItems.length; offset += MAX_BATCH_SIZE) {
        const chunk = batchItems.slice(offset, offset + MAX_BATCH_SIZE);
        const chunkResults = await noteWriter.batchUpdateNotes(sessionId, { items: chunk });
        allResults.push(...chunkResults);
        chunkResults.forEach(recordResult);
      }
    } finally {
      if (undoItems.length > 0) {
        if (undoMode === 'append' && job.lastUndo) {
          const byNoteId = new Map(job.lastUndo.items.map((u) => [u.noteId, u]));
          for (const u of undoItems) {
            const existing = byNoteId.get(u.noteId);
            if (existing) {
              // Keep the original title/notebook, but undo must start from the newest write.
              existing.baseUpdatedTime = u.baseUpdatedTime;
              existing.addedTags = [...new Set([...existing.addedTags, ...u.addedTags])];
            } else {
              job.lastUndo.items.push(u);
              byNoteId.set(u.noteId, u);
            }
          }
          job.lastUndo.appliedAt = Date.now();
        } else {
          job.lastUndo = {
            appliedAt: Date.now(),
            items: undoItems,
          };
        }
      }
      job.updatedAt = Date.now();
      this.saveJobNow(ownerKey, job.id);
    }

    return {
      results: allResults,
      appliedCount,
      conflictCount,
      errorCount,
      canUndo: Boolean(job.lastUndo && job.lastUndo.items.length > 0),
    };
  }

  public async undoJob(
    sessionId: string,
    jobId: string,
    body?: { limit?: unknown }
  ): Promise<OrganizeUndoResponse> {
    return this.withJobLock(sessionId, jobId, () => this.undoJobLocked(sessionId, jobId, body));
  }

  private async undoJobLocked(
    sessionId: string,
    jobId: string,
    body?: { limit?: unknown }
  ): Promise<OrganizeUndoResponse> {
    const { ownerKey, job } = this.assertOwnerJob(sessionId, jobId);
    const record = job.lastUndo;
    if (!record || record.items.length === 0) {
      throw new OrganizeValidationError('Nothing to undo for this job', 409);
    }

    let limit = record.items.length;
    if (body && body.limit !== undefined) {
      if (typeof body.limit !== 'number' || !Number.isFinite(body.limit) || Math.floor(body.limit) < 1) {
        throw new OrganizeValidationError('limit must be a positive integer');
      }
      limit = Math.floor(body.limit);
    }

    const targetItems = record.items.slice(0, limit);
    const batchItems: BatchNoteItem[] = targetItems.map((item) => ({
      id: item.noteId,
      baseUpdatedTime: item.baseUpdatedTime,
      title: item.previousTitle,
      ...(item.previousNotebookId ? { parentId: item.previousNotebookId } : {}),
      ...(item.addedTags.length > 0 ? { removeTags: item.addedTags } : {}),
    }));

    const allResults: BatchNoteResult[] = [];
    const jobItemMap = new Map(job.items.map((it) => [it.noteId, it]));
    const settledIds = new Set<string>();
    let revertedCount = 0;
    let conflictCount = 0;
    let errorCount = 0;

    const recordResult = (res: BatchNoteResult) => {
      const jobItem = jobItemMap.get(res.id);
      // Reverted and conflicting notes (edited since the apply) leave the record; errors stay for a retry.
      if (res.status !== 'error') settledIds.add(res.id);
      if (res.status === 'ok') {
        revertedCount++;
        if (jobItem) {
          jobItem.applied = false;
          delete jobItem.applyStatus;
          delete jobItem.applyError;
          if (res.updatedTime !== undefined) jobItem.updatedTime = res.updatedTime;
        }
      } else if (res.status === 'conflict') {
        conflictCount++;
        if (jobItem) {
          jobItem.applyStatus = 'conflict';
          jobItem.applyError = res.error;
        }
      } else {
        errorCount++;
        if (jobItem) {
          jobItem.applyStatus = 'error';
          jobItem.applyError = res.error;
        }
      }
    };

    try {
      for (let offset = 0; offset < batchItems.length; offset += MAX_BATCH_SIZE) {
        const chunk = batchItems.slice(offset, offset + MAX_BATCH_SIZE);
        const chunkResults = await noteWriter.batchUpdateNotes(sessionId, { items: chunk });
        allResults.push(...chunkResults);
        chunkResults.forEach(recordResult);
      }
    } finally {
      // Failed reverts move behind the untried ones (unless the note is gone), so a later Undo retries them.
      const entry = noteCache.peekEntry(sessionId) ?? null;
      const attemptedIds = new Set(allResults.map((r) => r.id));
      const failed = targetItems.filter(
        (u) => attemptedIds.has(u.noteId) && !settledIds.has(u.noteId) && !isNoteGone(entry, u.noteId)
      );
      const untried = record.items.filter((u) => !attemptedIds.has(u.noteId));
      const remainingItems = [...untried, ...failed];
      job.lastUndo = remainingItems.length > 0 ? { appliedAt: record.appliedAt, items: remainingItems } : null;
      job.updatedAt = Date.now();
      this.saveJobNow(ownerKey, job.id);
    }

    return {
      results: allResults,
      revertedCount,
      conflictCount,
      errorCount,
      canUndo: Boolean(job.lastUndo && job.lastUndo.items.length > 0),
      remainingCount: job.lastUndo?.items.length ?? 0,
    };
  }

  /** Wait until the current running job for a session/owner finishes (helper for tests). */
  public async waitForIdle(sessionId: string): Promise<void> {
    const ownerKey = this.attachSession(sessionId);
    const loop = this.activeLoops.get(ownerKey);
    if (loop) await loop.catch(() => undefined);
  }

  /** Aborts all running worker loops and flushes persisted state (called on server shutdown). */
  public async shutdown(): Promise<void> {
    for (const controller of this.activeControllers.values()) {
      controller.abort('shutdown');
    }
    await Promise.all([...this.activeLoops.values()].map((p) => p.catch(() => undefined)));
    this.activeIndexes.clear();
    const pendingEntries = [...this.persistTimers.values()];
    for (const entry of pendingEntries) {
      this.saveJobNow(entry.ownerKey, entry.jobId);
    }
    for (const [ownerKey, state] of this.owners) {
      for (const jobId of [...state.loadedJobs.keys()]) {
        this.saveJobNow(ownerKey, jobId);
      }
    }
  }
}

export const organizerService = new OrganizerService();
