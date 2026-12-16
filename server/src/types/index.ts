/**
 * Joplin item types according to Joplin core specification
 */
export enum JoplinItemType {
  Note = 1,
  Folder = 2,
  Setting = 3,
  Resource = 4,
  Tag = 5,
  NoteTag = 6,
  Search = 7,
  Alarm = 8,
  MasterKey = 9,
  ItemChange = 10,
  NoteResource = 11,
  ResourceLocalState = 12,
  Revision = 13,
  Migration = 14,
  SmartFilter = 15,
  Command = 16,
}

/**
 * Representation of a deserialized raw Joplin item
 */
export interface RawJoplinItem {
  id: string;
  type_: number;
  title: string;
  body: string;
  parentId: string;
  createdTime: number;
  updatedTime: number;
  userCreatedTime: number;
  userUpdatedTime: number;
  deletedTime: number;
  isTodo: boolean;
  todoDue: number;
  todoCompleted: number;
  properties: Record<string, string>;
}

/**
 * Notebook tree item representation
 */
export interface Notebook {
  id: string;
  title: string;
  parentId: string;
  children: Notebook[];
  noteCount: number;
  /** Stored end-to-end encrypted (`encryption_applied: 1`): title and content are unreadable here */
  encrypted: boolean;
  createdTime?: number;
  updatedTime?: number;
  deletedTime?: number;
}

/**
 * A notebook at the top of a trashed subtree, as listed in the trash
 */
export interface TrashedNotebook {
  id: string;
  title: string;
  parentId: string;
  deletedTime: number;
  /** Notes trashed together with the notebook (they come back on restore), at any depth */
  noteCount: number;
  /** Sub-notebooks trashed together with the notebook, at any depth */
  notebookCount: number;
  /** Notes inside that were trashed on their own before; they stay trashed on restore but are deleted with the notebook */
  earlierNoteCount: number;
  /** Stored end-to-end encrypted (`encryption_applied: 1`): title and content are unreadable here */
  encrypted: boolean;
}

/**
 * Lightweight note item for lists and queries
 */
export interface NoteListItem {
  id: string;
  title: string;
  parentId: string;
  createdTime: number;
  updatedTime: number;
  /** User-facing creation date (`user_created_time`, falling back to `created_time`) */
  userCreatedTime: number;
  /** User-facing updated date (`user_updated_time`, falling back to `updated_time`) */
  userUpdatedTime: number;
  deletedTime: number;
  preview: string;
  isTodo: boolean;
  todoCompleted: boolean;
  todoDue: number;
  /** A conflict copy (`is_conflict: 1`) Joplin kept after a sync conflict */
  isConflict: boolean;
  /** Stored end-to-end encrypted (`encryption_applied: 1`): title and content are unreadable here */
  encrypted: boolean;
  /** First image or PDF attachment the body links to, shown as the note's thumbnail in lists */
  thumbnail?: { resourceId: string; kind: 'image' | 'pdf' };
  /** Linked tag ids (omitted when the note has no tags) */
  tagIds?: string[];
}

export interface NotebookBreadcrumb {
  id: string;
  title: string;
}

export interface NoteBacklink {
  id: string;
  title: string;
  parentId: string;
  updatedTime: number;
  userUpdatedTime: number;
  snippet: string;
}

/**
 * Full detail of a note including parent notebook and linked tags
 */
export interface NoteDetail {
  id: string;
  title: string;
  body: string;
  /** Plain-text preview of the body, as in note lists (lets clients update a list entry after a save) */
  preview: string;
  parentId: string;
  notebook: { id: string; title: string } | null;
  notebookId: string;
  notebookTitle: string;
  /** Clickable ancestor chain from root notebook down to parent notebook */
  notebookPath?: NotebookBreadcrumb[];
  /** Active notes containing a `:/<id>` link pointing to this note */
  backlinks?: NoteBacklink[];
  tags: Array<{ id: string; title: string }>;
  createdTime: number;
  updatedTime: number;
  /** User-facing creation date (`user_created_time`, falling back to `created_time`) */
  userCreatedTime: number;
  /** User-facing updated date (`user_updated_time`, falling back to `updated_time`) */
  userUpdatedTime: number;
  deletedTime: number;
  isTodo: boolean;
  todoCompleted: boolean;
  todoDue: number;
  /** A conflict copy (`is_conflict: 1`) Joplin kept after a sync conflict */
  isConflict: boolean;
  /** Id of the note the conflict copy was made from (`conflict_original_id`), '' if unknown */
  conflictOriginalId: string;
  /** Joplin's `markup_language`: 1 = Markdown, 2 = HTML (e.g. pages saved with the Web Clipper) */
  markupLanguage: number;
  /** Stored end-to-end encrypted (`encryption_applied: 1`): title and content are unreadable here */
  encrypted: boolean;
  properties: Record<string, string>;
}

/**
 * Tag with note count
 */
export interface TagItem {
  id: string;
  title: string;
  noteCount: number;
  /** Stored end-to-end encrypted (`encryption_applied: 1`): title and content are unreadable here */
  encrypted: boolean;
}

/**
 * Whether Joplin Web may write to the account (see `NoteWriterService.getWriteState`)
 */
export interface WriteState {
  writable: boolean;
  /** Why the account is read-only, as the writer's 422 refusal words it; absent when writable */
  reason?: string;
}

/**
 * Note-Tag association
 */
export interface NoteTagLink {
  id: string;
  noteId: string;
  tagId: string;
}

/**
 * Resource item metadata
 */
export interface ResourceMetadata {
  id: string;
  title: string;
  mime: string;
  filename: string;
  fileExtension: string;
  size: number;
  updatedTime: number;
  /** Extracted OCR text (`ocr_text`), kept only when `ocr_status` is 2 (done) */
  ocrText: string;
  /** Joplin `ocr_status` numeric code (1 = processing, 2 = done, 3 = error; omitted when 0/unset) */
  ocrStatus?: number;
}

/**
 * Item entry in Joplin Server /api/items/root:/:/children
 */
export interface JoplinChildItem {
  id: string;
  name: string;
  updated_time: number;
}

/** One entry of Joplin Server's delta feed (GET /api/items/root/delta) */
export interface JoplinDeltaChange {
  item_name: string;
  /** 1 created, 2 updated, 3 deleted */
  type: number;
  updated_time: number;
}

/**
 * Joplin Server children list response
 */
export interface JoplinChildrenResponse {
  items: JoplinChildItem[];
  has_more: boolean;
  cursor: string | null;
}

/**
 * Search result item
 */
export interface SearchResult extends NoteListItem {
  matches: {
    inTitle: boolean;
    inBody: boolean;
    /** Set to `'attachment'` when terms matched only inside linked attachments' OCR text */
    matchedIn?: 'attachment';
    snippet?: string;
    /** Lower-cased words and phrases the note matched, for highlighting (empty for filter-only queries) */
    terms: string[];
  };
}

/**
 * Item payload inside POST /api/notes/batch
 */
export interface BatchNoteItem {
  id: string;
  /** updatedTime the client based its change on; mismatched timestamps report status "conflict" */
  baseUpdatedTime?: number;
  /** Optional per-item destination notebook id (overrides top-level parentId; used by undo & auto-organize) */
  parentId?: string;
  /** Optional per-item title update (used by undo & auto-organize) */
  title?: string;
  /** Optional per-item tag titles to add (combined with top-level addTags; used by auto-organize) */
  addTags?: string[];
  /** Optional per-item tag titles to remove (combined with top-level removeTags; used by undo) */
  removeTags?: string[];
}

/**
 * Request body for POST /api/notes/batch
 */
export interface BatchNoteRequest {
  items: BatchNoteItem[];
  parentId?: string;
  addTags?: string[];
  removeTags?: string[];
  trash?: boolean;
  restore?: boolean;
}

/**
 * Per-note outcome returned by POST /api/notes/batch
 */
export interface BatchNoteResult {
  id: string;
  status: 'ok' | 'conflict' | 'error';
  updatedTime?: number;
  error?: string;
  /** Tag titles newly linked to this note during addTags (omits tags the note already had) */
  addedTags?: string[];
}

/**
 * Session verification response
 */
export interface SessionInfo {
  sessionId: string;
  userId: string;
}

export interface OrganizeStatus {
  enabled: boolean;
  model?: string;
}

export type OrganizeJobStatus = 'running' | 'done' | 'cancelled' | 'failed';
export type OrganizeItemStatus = 'pending' | 'running' | 'done' | 'failed';
export type OrganizeJobMode = 'organize' | 'retitle';
export type TitleDetail = 'short' | 'standard' | 'detailed';

export interface OrganizeSuggestion {
  title: string;
  notebookId: string;
  tags: string[];
  confidence: number;
  documentDate: string | null;
  reason: string;
}

export interface OrganizeJobItem {
  noteId: string;
  currentTitle: string;
  currentNotebookId: string;
  currentNotebookPath: string;
  updatedTime: number;
  status: OrganizeItemStatus;
  error?: string;
  skipped?: boolean;
  suggestion?: OrganizeSuggestion;
  /** A completed retitle suggestion equal to the current title needs no apply action. */
  unchanged?: boolean;
  /** True when the uniqueness pass changed this item's title to avoid a collision. */
  titleMadeUnique?: boolean;
  /** Number of other notes sharing this suggested title when a collision could not be resolved. */
  titleCollision?: number;
  applied?: boolean;
  applyStatus?: 'ok' | 'conflict' | 'error';
  applyError?: string;
  /** Set in job responses when the note was deleted or trashed after analysis (can't be applied). */
  gone?: boolean;
}

export interface OrganizeUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface OrganizeJobProgress {
  total: number;
  done: number;
  failed: number;
}

export interface OrganizeJobSummary {
  id: string;
  mode: OrganizeJobMode;
  titleDetail: TitleDetail;
  status: OrganizeJobStatus;
  error?: string;
  progress: OrganizeJobProgress;
  appliedCount: number;
  usage: OrganizeUsage;
  canUndo: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface OrganizeUndoItem {
  noteId: string;
  baseUpdatedTime: number;
  previousTitle: string;
  previousNotebookId: string;
  addedTags: string[];
}

export interface OrganizeUndoRecord {
  appliedAt: number;
  items: OrganizeUndoItem[];
}

export type OrganizeFilter = 'all' | 'very-high' | 'high' | 'moves';

export type OrganizeSelectionMode = 'very-high' | 'high';

export interface OrganizeFilterCounts {
  all: number;
  veryHigh: number;
  veryHighUnapplied: number;
  high: number;
  highUnapplied: number;
  moves: number;
  movesUnapplied: number;
}

export interface OrganizeTargetsResponse {
  noteIds: string[];
}

export interface OrganizeJobResponse {
  id: string;
  mode: OrganizeJobMode;
  titleDetail: TitleDetail;
  status: OrganizeJobStatus;
  error?: string;
  excludeNotebookIds: string[];
  progress: OrganizeJobProgress;
  appliedCount: number;
  /** Unapplied suggestions whose note was deleted or trashed after analysis. */
  goneCount: number;
  retryableFailedCount: number;
  /** Items never analysed (a cancelled job); retry resumes them. */
  pendingCount: number;
  filter: OrganizeFilter;
  filterCounts: OrganizeFilterCounts;
  usage: OrganizeUsage;
  offset: number;
  limit: number;
  totalItems: number;
  canUndo: boolean;
  createdAt: number;
  updatedAt: number;
  items: OrganizeJobItem[];
}

export interface OrganizeRetryResponse {
  id: string;
  status: OrganizeJobStatus;
  requeuedCount: number;
}

export interface OrganizeDeleteResponse {
  id: string;
  deleted: boolean;
}

export interface OrganizeApplyItemInput {
  noteId: string;
  title?: string;
  notebookId?: string;
  addTags?: string[];
  baseUpdatedTime?: number;
  useSuggestion?: boolean;
}

export interface OrganizeApplyResponse {
  results: BatchNoteResult[];
  appliedCount: number;
  conflictCount: number;
  errorCount: number;
  canUndo: boolean;
}

export interface OrganizeUndoResponse {
  results: BatchNoteResult[];
  revertedCount: number;
  conflictCount: number;
  errorCount: number;
  canUndo: boolean;
  remainingCount?: number;
}

export interface SavedSearch {
  id: string;
  name: string;
  query: string;
  createdAt: number;
}

export interface RecentReadEntry {
  noteId: string;
  readAt: number;
}

export type TaskCategoryColor =
  | 'slate'
  | 'terracotta'
  | 'amber'
  | 'emerald'
  | 'sky'
  | 'violet'
  | 'rose';

export interface TaskCategoryRules {
  /** Exact notebook IDs to match (matches tasks inside those notebooks and their sub-notebooks) */
  notebookIds?: string[];
  /** Case-insensitive notebook path prefixes (e.g. "Saved items / Facebook") */
  notebookPathPrefixes?: string[];
  /** Case-insensitive substrings matched against note source_url (e.g. "facebook.com") */
  sourceUrlPatterns?: string[];
  /** Exact tag IDs to match */
  tagIds?: string[];
  /** Case-insensitive keywords matched against task title or note title */
  keywords?: string[];
  /** Optional task kind filter: "todo" or "inline" (omit for both) */
  taskKind?: 'todo' | 'inline';
}

export interface TaskCategory {
  id: string;
  name: string;
  color: TaskCategoryColor;
  rules: TaskCategoryRules;
  createdAt: number;
  updatedAt: number;
}

export interface TaskCategoryInput {
  name: string;
  color?: TaskCategoryColor;
  rules?: TaskCategoryRules;
}

export interface UserPreferences {
  version: 1;
  favoriteNoteIds: string[];
  favoriteNotebookIds: string[];
  savedSearches: SavedSearch[];
  recentReads: RecentReadEntry[];
  scratchpad: string;
  taskCategories: TaskCategory[];
  taskCategoryAssignments: Record<string, string>;
  /** Unordered note-id pairs (`"<idA>:<idB>"`, sorted) dismissed as "Not duplicates" */
  dismissedDuplicatePairs: string[];
}

export interface FavoriteNotebookSummary {
  id: string;
  title: string;
  parentId: string;
  noteCount: number;
  encrypted: boolean;
}

export interface HydratedPreferences {
  favoriteNoteIds: string[];
  favoriteNotebookIds: string[];
  savedSearches: SavedSearch[];
  recentReads: RecentReadEntry[];
  scratchpad: string;
  taskCategories: TaskCategory[];
  taskCategoryAssignments: Record<string, string>;
  favoriteNotes: NoteListItem[];
  favoriteNotebooks: FavoriteNotebookSummary[];
}

export interface RecentReadNote extends NoteListItem {
  readAt: number;
}

export interface RecentNotesResponse {
  recentRead: RecentReadNote[];
  recentCreated: NoteListItem[];
}

export type NoteAttachmentKind = 'image' | 'pdf' | 'audio' | 'video' | 'file';

export type AttachmentOcrStatus = 'pending' | 'done' | 'failed' | 'skipped';

export interface NoteAttachment {
  id: string;
  title: string;
  mime: string;
  filename: string;
  fileExtension: string;
  size: number;
  updatedTime: number;
  ocrText: string;
  ocrStatus?: AttachmentOcrStatus;
  kind: NoteAttachmentKind;
}

export interface NoteRevisionMeta {
  id: string;
  itemId: string;
  titleUpdatedTime: number;
  updatedTime: number;
  createdTime: number;
}

export interface NoteRevisionDetail {
  id: string;
  itemId: string;
  title: string;
  body: string;
  updatedTime: number;
  createdTime: number;
}

export interface TodoTaskItem extends NoteListItem {
  notebookTitle: string;
  /** Full notebook hierarchy path (e.g. "Saved items / Facebook") */
  notebookPath?: string;
  /** Note source_url property, when present (e.g. "https://www.facebook.com/reel/...") */
  sourceUrl?: string;
}

export interface InlineTaskItem {
  noteId: string;
  noteTitle: string;
  parentId: string;
  notebookTitle: string;
  /** Full notebook hierarchy path (e.g. "Saved items / Facebook") */
  notebookPath?: string;
  /** Note source_url property, when present */
  sourceUrl?: string;
  line: number;
  column: number;
  text: string;
  checked: boolean;
  updatedTime: number;
  userUpdatedTime: number;
  /** Linked tag ids of the parent note (omitted when untagged) */
  tagIds?: string[];
}

export interface TasksResponse {
  todoNotes: TodoTaskItem[];
  inlineTasks: InlineTaskItem[];
}

export type DuplicateTier = 'identical' | 'near';

export interface HygieneNoteAttachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: NoteAttachmentKind;
  hasOcr: boolean;
}

export interface HygieneNoteItem extends NoteListItem {
  notebookTitle: string;
  notebookPath?: string;
  previewLength?: number;
  tagCount?: number;
  tags?: Array<{ id: string; title: string }>;
  attachments?: HygieneNoteAttachment[];
  ocrTextLength?: number;
}

export interface DuplicateCluster {
  id: string;
  tier: DuplicateTier;
  score: number;
  evidence: string;
  suggestedKeeperId: string;
  notes: HygieneNoteItem[];
}

export interface HygieneReport {
  duplicateClusters: DuplicateCluster[];
  totalDuplicateClusters: number;
  identicalClusterCount: number;
  nearClusterCount: number;
  emptyNotes: HygieneNoteItem[];
  untaggedNotes: HygieneNoteItem[];
}

export interface AiFeatureStatus {
  enabled: boolean;
  model?: string;
  transcribeEnabled?: boolean;
  transcribeModel?: string;
}

export interface AskNotesCitation {
  id: string;
  title: string;
  notebookTitle: string;
  updatedTime: number;
  userUpdatedTime: number;
  excerpt: string;
}

export interface AskNotesResponse {
  answer: string;
  citations: AskNotesCitation[];
  usage?: OrganizeUsage;
}

export type NoteAssistAction = 'summarize' | 'action-items' | 'suggest-tags' | 'cleanup';

export interface NoteAssistResponse {
  result: string;
  tags?: string[];
  usage?: OrganizeUsage;
}

export interface ClipResponse {
  note: NoteDetail;
  extractedTitle: string;
  siteName?: string;
}

export interface EmailIngestResponse {
  note: NoteDetail;
}

import type { AppConfig } from '../config.js';
import type { PreferencesStore } from '../services/preferences-store.js';
import type { TwoFactorStore } from '../services/two-factor-store.js';

export interface RestoredSessionResult {
  sessionId: string;
  userId: string;
  email: string;
}

export interface ShareTokenSessionEntry {
  sessionId: string;
  userId: string;
  obtainedAt: number;
}

export type InboxNoteKind = 'article' | 'bookmark' | 'text' | 'files';

export interface InboxSaveResponse {
  id: string;
  title: string;
  notebook: string;
  kind: InboxNoteKind;
  message: string;
}

export interface AppAuthState {
  validationCache: Map<string, { isValid: boolean; validatedAt: number }>;
  rememberRestoreInFlight: Map<string, Promise<RestoredSessionResult>>;
  shareTokenSessions: Map<string, ShareTokenSessionEntry>;
  shareTokenLoginInFlight: Map<string, Promise<ShareTokenSessionEntry>>;
}

/**
 * Express Request extension to include session and 2FA context
 */
declare global {
  namespace Express {
    interface Request {
      sessionId?: string;
      userId?: string;
      userEmail?: string;
      appConfig?: AppConfig;
      twoFactorStore?: TwoFactorStore;
      preferencesStore?: PreferencesStore;
      authState?: AppAuthState;
    }
  }
}
