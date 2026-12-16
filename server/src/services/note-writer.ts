import { randomUUID } from 'crypto';
import { JoplinApiError, JoplinAuthError, JoplinConnectionError, JoplinNotFoundError, joplinApi } from './joplin-api.js';
import { isConflictNote, noteCache } from './note-cache.js';
import { deserialize, serialize } from './serializer.js';
import { trashedTogether } from './trash.js';
import {
  defaultFolderProperties,
  defaultNoteProperties,
  defaultNoteTagProperties,
  defaultResourceProperties,
  defaultTagProperties,
} from './item-defaults.js';
import {
  BatchNoteItem,
  BatchNoteRequest,
  BatchNoteResult,
  JoplinItemType,
  NoteDetail,
  RawJoplinItem,
  WriteState,
} from '../types/index.js';

/** Maximum number of notes accepted by POST /api/notes/batch in a single request */
export const MAX_BATCH_SIZE = 1000;

/** Maximum concurrent item operations against Joplin Server within one batch */
export const BATCH_CONCURRENCY = 4;

/**
 * Thrown when an item changed on Joplin Server since the client loaded it
 */
export class ConflictError extends JoplinApiError {
  public current: NoteDetail | null;

  constructor(current: NoteDetail | null) {
    super('The note was changed elsewhere since you opened it', 409, { conflict: true, current });
    this.name = 'ConflictError';
    this.current = current;
  }
}

/**
 * Thrown for invalid write requests (bad ids, encrypted items, wrong item type, ...)
 */
export class WriteValidationError extends JoplinApiError {
  constructor(message: string, status = 400, details?: unknown) {
    super(message, status, details);
    this.name = 'WriteValidationError';
  }
}

const ID_PATTERN = /^[0-9a-f]{32}$/;

/**
 * Validates a Joplin item id, so it can be safely used in Joplin Server item paths
 */
export function assertValidId(id: string | undefined, label = 'id'): string {
  if (!id || !ID_PATTERN.test(id)) {
    throw new WriteValidationError(`Invalid ${label}: expected 32 lowercase hex characters`);
  }
  return id;
}

/** Refuses to modify an item that is end-to-end encrypted */
function assertNotEncrypted(item: RawJoplinItem): void {
  if (item.properties.encryption_applied === '1') {
    throw new WriteValidationError('This item is end-to-end encrypted and cannot be edited here', 422);
  }
}

const TYPE_NAMES: Partial<Record<JoplinItemType, string>> = {
  [JoplinItemType.Note]: 'note',
  [JoplinItemType.Folder]: 'notebook',
  [JoplinItemType.Tag]: 'tag',
  [JoplinItemType.Resource]: 'resource',
};

/** Refuses an item of another type than expected (e.g. a notebook id passed as a note id) */
function assertType(item: RawJoplinItem, type: JoplinItemType): void {
  if (item.type_ !== type) {
    throw new WriteValidationError(`Item ${item.id} is not a ${TYPE_NAMES[type] ?? 'supported item'}`, 404);
  }
}

/** How long a successful E2EE check of info.json is reused while its `updated_time` is unchanged */
const WRITABLE_CHECK_TTL_MS = 60_000;

/** Parallel Joplin Server reads when collecting a notebook subtree (same as the cache refresh) */
const SUBTREE_READ_CONCURRENCY = 10;

/** Maps items with at most `limit` calls of `fn` in flight, keeping the input order */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Generates a Joplin-style id (uuid v4 without dashes) */
function newId(): string {
  return randomUUID().replace(/-/g, '');
}

function sanitizeTitle(title: string | undefined): string {
  return (title ?? '').replace(/[\r\n]+/g, ' ').trim();
}

/** Marks properties as modified now, the way Joplin desktop does on save */
function touch(props: Record<string, string>): void {
  const now = new Date().toISOString();
  props.updated_time = now;
  props.user_updated_time = now;
}

function hasPositiveTimestamp(val?: string): boolean {
  if (!val || val === '0') return false;
  const num = Number(val);
  if (!Number.isNaN(num)) return num > 0;
  const parsed = Date.parse(val);
  return !Number.isNaN(parsed) && parsed > 0;
}

/**
 * Advances only sync `updated_time` so other Joplin clients pull the change, while preserving
 * `user_updated_time` (like Joplin desktop's `Note.moveToFolder`), so bulk moves, retitles,
 * trash/restore and AI-organize runs do not reorder the Updated-date list. If the note had no
 * explicit `user_updated_time` yet (missing/0), pins it to the previous timestamp before bumping
 * `updated_time` so the displayed date still does not jump to now.
 */
function touchSyncOnly(props: Record<string, string>, current: RawJoplinItem): void {
  if (!hasPositiveTimestamp(props.user_updated_time) && current.userUpdatedTime > 0) {
    props.user_updated_time = new Date(current.userUpdatedTime).toISOString();
  }
  const nextMs = Math.max(Date.now(), current.updatedTime + 1);
  props.updated_time = new Date(nextMs).toISOString();
}

/**
 * Write operations against Joplin Server. Every write re-reads the item from the server first,
 * keeps its original properties, and updates the in-memory cache afterwards.
 */
export class NoteWriterService {
  /** Successful info.json checks per session, see `assertWritable` */
  private writableChecks = new Map<string, { checkedAt: number; infoUpdatedTime: number | null; infoMissing: boolean }>();

  /**
   * Refuses every write when the account uses end-to-end encryption. Joplin Web cannot encrypt,
   * so anything it wrote would be stored and synced in plaintext.
   *
   * A successful check is reused for up to a minute while the cache listing shows the same
   * info.json `updated_time`, so autosaves do not re-read info.json each time. Without an
   * info.json (sync targets from before sync version 3), master key items or encrypted items in
   * the cache are taken as a sign of E2EE and also make the account read-only.
   */
  private async assertWritable(sessionId: string): Promise<void> {
    const entry = await noteCache.getEntry(sessionId);
    const now = Date.now();
    const cached = this.writableChecks.get(sessionId);
    let infoMissing: boolean;
    if (cached && now - cached.checkedAt < WRITABLE_CHECK_TTL_MS && cached.infoUpdatedTime === entry.syncInfoUpdatedTime) {
      infoMissing = cached.infoMissing;
    } else {
      this.writableChecks.delete(sessionId);
      infoMissing = await this.checkSyncTargetInfo(sessionId);
      for (const [id, check] of this.writableChecks) {
        if (now - check.checkedAt >= WRITABLE_CHECK_TTL_MS) this.writableChecks.delete(id);
      }
      this.writableChecks.set(sessionId, { checkedAt: now, infoUpdatedTime: entry.syncInfoUpdatedTime, infoMissing });
    }
    // An item that could not be read might be a master key, so it counts as one (fail safe)
    const encryptedData =
      entry.masterKeyIds.size > 0 || entry.encryptedItemIds.size > 0 || entry.unreadableItems.size > 0;
    if (infoMissing && encryptedData) {
      throw new WriteValidationError(
        'This account has end-to-end encrypted data. Joplin Web cannot encrypt data, so it is read-only here',
        422
      );
    }
  }

  /**
   * Tells the client up front whether writes to the account will be accepted, using the same
   * check every write runs (`assertWritable`), so the answer and the 422 refusals always agree.
   * Only that refusal becomes `writable: false`; other failures (expired session, Joplin Server
   * unreachable) are thrown as usual. Single encrypted items in a writable account are not
   * covered here: they are flagged `encrypted` in the lists and refused one by one.
   */
  public async getWriteState(sessionId: string): Promise<WriteState> {
    try {
      await this.assertWritable(sessionId);
      return { writable: true };
    } catch (err) {
      if (err instanceof WriteValidationError && err.status === 422) {
        return { writable: false, reason: err.message };
      }
      throw err;
    }
  }

  /**
   * Reads info.json and throws when E2EE is enabled. Mirrors Joplin's SyncTargetInfo: E2EE is on
   * when `info.json` has `e2ee.value === true`. An unreadable info.json fails closed, as Joplin
   * desktop also refuses to sync with it.
   *
   * @returns true when the sync target has no info.json
   */
  private async checkSyncTargetInfo(sessionId: string): Promise<boolean> {
    const raw = await joplinApi.getSyncTargetInfo(sessionId);
    if (raw === null || raw.trim() === '') return true;
    let e2ee: unknown;
    try {
      const info = JSON.parse(raw) as { e2ee?: unknown };
      e2ee = info.e2ee;
    } catch {
      throw new WriteValidationError(
        'Cannot read the sync target info (info.json), so Joplin Web does not write to this account',
        422
      );
    }
    const enabled = e2ee === true || (typeof e2ee === 'object' && e2ee !== null && (e2ee as { value?: unknown }).value === true);
    if (enabled) {
      throw new WriteValidationError(
        'This account uses end-to-end encryption. Joplin Web cannot encrypt data, so it is read-only here',
        422
      );
    }
    return false;
  }

  /** Reads the current server version of an item (bypassing the cache), or null if it is gone */
  private async readFresh(sessionId: string, id: string): Promise<RawJoplinItem | null> {
    try {
      const raw = await joplinApi.getItemContent(sessionId, `${id}.md`);
      return deserialize(raw, `${id}.md`);
    } catch (err) {
      if (err instanceof JoplinNotFoundError) return null;
      throw err;
    }
  }

  /** Reads the current server version of an item (bypassing the cache) */
  private async fetchFresh(sessionId: string, id: string): Promise<RawJoplinItem> {
    const raw = await joplinApi.getItemContent(sessionId, `${id}.md`);
    const item = deserialize(raw, `${id}.md`);
    assertNotEncrypted(item);
    return item;
  }

  private async fetchFreshOfType(sessionId: string, id: string, type: JoplinItemType): Promise<RawJoplinItem> {
    const item = await this.fetchFresh(sessionId, id);
    assertType(item, type);
    return item;
  }

  /** Serializes and uploads an item, then mirrors it into the cache */
  private async write(
    sessionId: string,
    item: { type_: number; title?: string; body: string; properties: Record<string, string> }
  ): Promise<RawJoplinItem> {
    const content = serialize(item);
    const id = item.properties.id;
    await joplinApi.createOrUpdateItem(sessionId, `${id}.md`, content);
    const written = deserialize(content, `${id}.md`);
    noteCache.upsertItem(sessionId, written);
    return written;
  }

  /**
   * Ensures a notebook exists on Joplin Server, is not in the trash and is not encrypted
   * (a cleartext note inside an encrypted notebook would defeat E2EE). Reads it fresh, so a
   * notebook trashed or deleted by another client since the last cache refresh is refused.
   */
  private async assertActiveNotebook(sessionId: string, notebookId: string): Promise<void> {
    assertValidId(notebookId, 'notebook id');
    const notebook = await this.readFresh(sessionId, notebookId);
    if (!notebook || notebook.type_ !== JoplinItemType.Folder || notebook.deletedTime > 0) {
      throw new WriteValidationError(`Notebook not found: ${notebookId}`, 404);
    }
    if (notebook.properties.encryption_applied === '1') {
      throw new WriteValidationError('This notebook is end-to-end encrypted, so nothing can be added to it here', 422);
    }
  }

  private async noteDetail(sessionId: string, id: string): Promise<NoteDetail> {
    const detail = await noteCache.getNote(sessionId, id);
    if (!detail) {
      throw new WriteValidationError(`Note not found: ${id}`, 404);
    }
    return detail;
  }

  // ---------------------------------------------------------------------------
  // Notes
  // ---------------------------------------------------------------------------

  public async createNote(
    sessionId: string,
    input: {
      title?: string;
      body?: string;
      parentId: string;
      isTodo?: boolean;
      sourceUrl?: string;
      author?: string;
      markupLanguage?: number;
    }
  ): Promise<NoteDetail> {
    assertValidId(input.parentId, 'notebook id');
    await this.assertWritable(sessionId);
    await this.assertActiveNotebook(sessionId, input.parentId);
    const id = newId();
    const props = defaultNoteProperties(id, input.parentId, Boolean(input.isTodo));
    if (typeof input.sourceUrl === 'string' && input.sourceUrl.trim()) {
      props.source_url = input.sourceUrl.trim().slice(0, 2000);
    }
    if (typeof input.author === 'string' && input.author.trim()) {
      props.author = input.author.trim().slice(0, 500);
    }
    if (input.markupLanguage === 1 || input.markupLanguage === 2) {
      props.markup_language = String(input.markupLanguage);
    }
    await this.write(sessionId, {
      type_: JoplinItemType.Note,
      title: sanitizeTitle(input.title),
      body: input.body ?? '',
      properties: props,
    });
    return this.noteDetail(sessionId, id);
  }

  public async restoreNoteRevision(
    sessionId: string,
    noteId: string,
    revId: string,
    options: { baseUpdatedTime?: number; force?: boolean } = {}
  ): Promise<NoteDetail> {
    assertValidId(noteId, 'note id');
    assertValidId(revId, 'revision id');
    await this.assertWritable(sessionId);
    const rev = await noteCache.getNoteRevisionDetail(sessionId, noteId, revId);
    if (!rev) {
      throw new WriteValidationError(`Revision not found: ${revId}`, 404);
    }
    return this.updateNote(sessionId, noteId, {
      title: rev.title,
      body: rev.body,
      baseUpdatedTime: options.baseUpdatedTime,
      force: options.force,
    });
  }

  public async updateNote(
    sessionId: string,
    id: string,
    changes: {
      title?: string;
      body?: string;
      parentId?: string;
      todoCompleted?: boolean;
      /** Due date in Unix ms; 0 clears it. Only to-dos can have one. */
      todoDue?: number;
      baseUpdatedTime?: number;
      force?: boolean;
    }
  ): Promise<NoteDetail> {
    assertValidId(id, 'note id');
    await this.assertWritable(sessionId);
    const current = await this.fetchFreshOfType(sessionId, id, JoplinItemType.Note);

    if (!changes.force && changes.baseUpdatedTime !== undefined && current.updatedTime !== changes.baseUpdatedTime) {
      // Refresh the cache with the server version so the client can show it
      noteCache.upsertItem(sessionId, current);
      throw new ConflictError(await noteCache.getNote(sessionId, id));
    }

    const props = { ...current.properties };
    if (this.applyParentChange(props, current, changes.parentId)) {
      await this.assertActiveNotebook(sessionId, changes.parentId!);
    }
    if (changes.todoCompleted !== undefined) {
      props.todo_completed = changes.todoCompleted ? String(Date.now()) : '0';
    }
    if (changes.todoDue !== undefined) {
      if (changes.todoDue > 0 && !current.isTodo) {
        throw new WriteValidationError('Only to-dos can have a due date');
      }
      // Joplin stores the due date as Unix ms (not ISO like the item times); 0 means none
      props.todo_due = String(changes.todoDue);
    }
    touch(props);

    await this.write(sessionId, {
      type_: JoplinItemType.Note,
      title: changes.title !== undefined ? sanitizeTitle(changes.title) : current.title,
      body: changes.body !== undefined ? changes.body : current.body,
      properties: props,
    });
    return this.noteDetail(sessionId, id);
  }

  /** Moves a note to the trash (soft delete, syncs to Joplin's trash) */
  public async trashNote(sessionId: string, id: string): Promise<void> {
    assertValidId(id, 'note id');
    await this.assertWritable(sessionId);
    const current = await this.fetchFreshOfType(sessionId, id, JoplinItemType.Note);
    if (current.deletedTime > 0) return;
    const props = { ...current.properties, deleted_time: String(Date.now()) };
    touch(props);
    await this.write(sessionId, { type_: JoplinItemType.Note, title: current.title, body: current.body, properties: props });
  }

  /**
   * Moves a note into `parentId`, clearing conflict-copy markers just like Joplin's
   * `Note.moveToFolder`. Returns true if the note's parent (or conflict state) changed.
   */
  private applyParentChange(props: Record<string, string>, current: RawJoplinItem, parentId: string | undefined): boolean {
    const conflictMoved = parentId !== undefined && isConflictNote(current);
    if (parentId !== undefined && (parentId !== current.parentId || conflictMoved)) {
      props.parent_id = parentId;
      if (conflictMoved) {
        props.is_conflict = '0';
        props.conflict_original_id = '';
      }
      return true;
    }
    return false;
  }

  /** Refuses to tag a note while the note or any ancestor notebook is in the trash */
  private async assertNoteNotInTrash(sessionId: string, note: RawJoplinItem): Promise<void> {
    const inTrash =
      note.deletedTime > 0 ||
      (!isConflictNote(note) && (await this.freshAncestors(sessionId, note.parentId)).some((f) => f.deletedTime > 0));
    if (inTrash) throw new WriteValidationError(`Note not found: ${note.id}`, 404);
  }

  /**
   * Restores any trashed ancestor notebooks of `note` (reading all before any write so an
   * encrypted ancestor aborts before touching anything). Optional `restoreFolder` lets batch
   * operations deduplicate concurrent writes to the same ancestor folder.
   */
  private async restoreTrashedAncestors(
    sessionId: string,
    note: RawJoplinItem,
    restoreFolder?: (folder: RawJoplinItem) => Promise<void>
  ): Promise<void> {
    const trashedAncestors: RawJoplinItem[] = [];
    const ancestors = isConflictNote(note) ? [] : await this.freshAncestors(sessionId, note.parentId);
    for (const folder of ancestors) {
      if (folder.deletedTime > 0) {
        assertNotEncrypted(folder);
        trashedAncestors.push(folder);
      }
    }
    const doRestore =
      restoreFolder ??
      (async (folder: RawJoplinItem) => {
        const folderProps = { ...folder.properties, deleted_time: '0' };
        touch(folderProps);
        await this.write(sessionId, { type_: JoplinItemType.Folder, title: folder.title, body: '', properties: folderProps });
      });
    for (const folder of trashedAncestors) {
      await doRestore(folder);
    }
  }

  /**
   * Restores a note from the trash, including any trashed parent notebooks. A conflict copy only
   * gets its own `deleted_time` cleared: it goes back to "Conflicts", which ignores the notebook.
   */
  public async restoreNote(sessionId: string, id: string): Promise<NoteDetail> {
    assertValidId(id, 'note id');
    await this.assertWritable(sessionId);
    const current = await this.fetchFreshOfType(sessionId, id, JoplinItemType.Note);
    await this.restoreTrashedAncestors(sessionId, current);

    if (current.deletedTime > 0) {
      const props = { ...current.properties, deleted_time: '0' };
      touch(props);
      await this.write(sessionId, { type_: JoplinItemType.Note, title: current.title, body: current.body, properties: props });
    }
    return this.noteDetail(sessionId, id);
  }

  /**
   * Permanently deletes a note and its note-tag links from Joplin Server. Like Joplin's
   * "Delete permanently", this only applies to notes in the trash: the note itself is trashed
   * or one of its notebooks is. The note is re-read first, so other item types, encrypted
   * notes and notes restored or moved elsewhere by another client are refused. A conflict copy
   * must be trashed itself: in a trashed notebook it is still listed in "Conflicts", not the trash.
   */
  public async purgeNote(sessionId: string, id: string): Promise<void> {
    assertValidId(id, 'note id');
    await this.assertWritable(sessionId);
    const current = await this.readFresh(sessionId, id);
    if (!current) {
      // Already deleted on the server (e.g. the trash was emptied on another device)
      await this.deleteNoteAndLinks(sessionId, id);
      return;
    }
    assertType(current, JoplinItemType.Note);
    assertNotEncrypted(current);

    if (!(current.deletedTime > 0)) {
      const ancestors = isConflictNote(current) ? [] : await this.freshAncestors(sessionId, current.parentId);
      if (!ancestors.some((folder) => folder.deletedTime > 0)) {
        throw new WriteValidationError('Only notes in the trash can be deleted permanently', 409);
      }
    }
    await this.deleteNoteAndLinks(sessionId, id);
  }

  /**
   * Reads the notebook chain above an item from Joplin Server, nearest parent first.
   * Stops at the root, at a missing notebook or at a cycle.
   */
  private async freshAncestors(sessionId: string, parentId: string): Promise<RawJoplinItem[]> {
    const chain: RawJoplinItem[] = [];
    const visited = new Set<string>();
    let cursor = parentId;
    while (cursor && ID_PATTERN.test(cursor) && !visited.has(cursor)) {
      visited.add(cursor);
      const folder = await this.readFresh(sessionId, cursor);
      if (!folder || folder.type_ !== JoplinItemType.Folder) break;
      chain.push(folder);
      cursor = folder.parentId;
    }
    return chain;
  }

  /** Deletes a note item and its note-tag links (callers have checked that it may be purged) */
  private async deleteNoteAndLinks(sessionId: string, id: string): Promise<void> {
    const entry = await noteCache.getEntry(sessionId);
    const linkIds = entry.noteTags.filter((link) => link.noteId === id).map((link) => link.id);

    await joplinApi.deleteItem(sessionId, `${id}.md`);
    noteCache.removeItem(sessionId, id);

    for (const linkId of linkIds) {
      if (!ID_PATTERN.test(linkId)) continue;
      await joplinApi.deleteItem(sessionId, `${linkId}.md`);
      noteCache.removeItem(sessionId, linkId);
    }
  }

  // ---------------------------------------------------------------------------
  // Notebooks
  // ---------------------------------------------------------------------------

  public async createNotebook(
    sessionId: string,
    input: { title: string; parentId?: string }
  ): Promise<{ id: string; title: string; parentId: string }> {
    const title = sanitizeTitle(input.title);
    if (!title) throw new WriteValidationError('Notebook title is required');
    const parentId = input.parentId || '';
    if (parentId) assertValidId(parentId, 'notebook id');
    await this.assertWritable(sessionId);
    if (parentId) await this.assertActiveNotebook(sessionId, parentId);

    const id = newId();
    await this.write(sessionId, {
      type_: JoplinItemType.Folder,
      title,
      body: '',
      properties: defaultFolderProperties(id, parentId),
    });
    return { id, title, parentId };
  }

  public async updateNotebook(
    sessionId: string,
    id: string,
    changes: { title?: string; parentId?: string }
  ): Promise<{ id: string; title: string; parentId: string }> {
    assertValidId(id, 'notebook id');
    await this.assertWritable(sessionId);
    const current = await this.fetchFreshOfType(sessionId, id, JoplinItemType.Folder);
    const props = { ...current.properties };

    let title = current.title;
    if (changes.title !== undefined) {
      title = sanitizeTitle(changes.title);
      if (!title) throw new WriteValidationError('Notebook title is required');
    }

    if (changes.parentId !== undefined && changes.parentId !== current.parentId) {
      if (changes.parentId) {
        await this.assertActiveNotebook(sessionId, changes.parentId);
        // Prevent moving a notebook into itself or one of its descendants
        const entry = await noteCache.getEntry(sessionId);
        let cursor: string | undefined = changes.parentId;
        const seen = new Set<string>();
        while (cursor && !seen.has(cursor)) {
          if (cursor === id) throw new WriteValidationError('Cannot move a notebook into itself');
          seen.add(cursor);
          cursor = entry.notebooks.get(cursor)?.parentId;
        }
      }
      props.parent_id = changes.parentId;
    }

    touch(props);
    await this.write(sessionId, { type_: JoplinItemType.Folder, title, body: '', properties: props });
    return { id, title, parentId: props.parent_id || '' };
  }

  /**
   * Reads a notebook subtree fresh from Joplin Server: the root, its sub-notebooks and their
   * notes. The candidates come from the cache; each one is re-read and kept only if it still
   * belongs to the subtree, so items moved elsewhere by another client are never touched.
   * Every item is checked before the caller writes anything, so an encrypted item stops the
   * whole operation up front instead of leaving it half done.
   */
  private async freshSubtree(
    sessionId: string,
    root: RawJoplinItem
  ): Promise<{ folders: RawJoplinItem[]; notes: RawJoplinItem[] }> {
    const entry = await noteCache.getEntry(sessionId);
    const folders: RawJoplinItem[] = [root];
    const folderIds = new Set([root.id]);

    // Breadth-first, one level at a time, so a parent is always verified before its children
    let level: RawJoplinItem[] = [root];
    while (level.length > 0) {
      const parentIds = new Set(level.map((folder) => folder.id));
      const candidates = [...entry.notebooks.values()].filter(
        (cached) => parentIds.has(cached.parentId) && !folderIds.has(cached.id) && ID_PATTERN.test(cached.id)
      );
      const fresh = await mapLimit(candidates, SUBTREE_READ_CONCURRENCY, (cached) => this.readFresh(sessionId, cached.id));
      level = [];
      for (const [index, folder] of fresh.entries()) {
        if (!folder || folder.type_ !== JoplinItemType.Folder || folder.parentId !== candidates[index].parentId) continue;
        if (folderIds.has(folder.id)) continue;
        assertNotEncrypted(folder);
        folders.push(folder);
        folderIds.add(folder.id);
        level.push(folder);
      }
    }

    const candidates = [...entry.notes.values()].filter(
      (cached) => folderIds.has(cached.parentId) && ID_PATTERN.test(cached.id)
    );
    const fresh = await mapLimit(candidates, SUBTREE_READ_CONCURRENCY, (cached) => this.readFresh(sessionId, cached.id));
    const notes: RawJoplinItem[] = [];
    for (const note of fresh) {
      if (!note || note.type_ !== JoplinItemType.Note || !folderIds.has(note.parentId)) continue;
      assertNotEncrypted(note);
      notes.push(note);
    }
    return { folders, notes };
  }

  /**
   * Moves a notebook, its sub-notebooks and all their notes to the trash,
   * matching Joplin desktop's trash behaviour. All items are checked before the first write.
   * Conflict copies are left alone, as Joplin's `Folder.batchDelete` does (`Folder.noteIds`
   * excludes them): they stay in "Conflicts".
   */
  public async trashNotebook(sessionId: string, id: string): Promise<{ notebooks: number; notes: number }> {
    assertValidId(id, 'notebook id');
    await this.assertWritable(sessionId);
    const root = await this.fetchFreshOfType(sessionId, id, JoplinItemType.Folder);
    const { folders, notes } = await this.freshSubtree(sessionId, root);
    const activeNotes = notes.filter((note) => !(note.deletedTime > 0) && !isConflictNote(note));

    const deletedTime = String(Date.now());
    const trash = async (item: RawJoplinItem) => {
      if (item.deletedTime > 0) return;
      const props = { ...item.properties, deleted_time: deletedTime };
      touch(props);
      await this.write(sessionId, { type_: item.type_, title: item.title, body: item.body, properties: props });
    };

    // Notes first, so an interrupted operation never leaves visible notes under a trashed notebook
    for (const note of activeNotes) await trash(note);
    for (const folder of [...folders].reverse()) await trash(folder);

    return { notebooks: folders.length, notes: activeNotes.length };
  }

  /**
   * Permanently deletes a trashed notebook with its sub-notebooks and their notes.
   * Only notebooks that are already in the trash can be purged. The cache is refreshed and
   * every item re-read first, so notes restored or moved out by another client survive.
   * Conflict copies that are not trashed themselves survive too (like Joplin desktop, which
   * skips them when deleting a folder); they stay in "Conflicts".
   */
  public async purgeNotebook(sessionId: string, id: string): Promise<{ notebooks: number; notes: number }> {
    assertValidId(id, 'notebook id');
    await this.assertWritable(sessionId);
    const root = await this.fetchFreshOfType(sessionId, id, JoplinItemType.Folder);
    if (!(root.deletedTime > 0)) {
      throw new WriteValidationError('Only notebooks in the trash can be deleted permanently', 409);
    }
    // Pick up notes moved into or out of the notebook elsewhere since the last refresh
    await noteCache.refreshCache(sessionId);
    const { folders, notes } = await this.freshSubtree(sessionId, root);
    const purged = notes.filter((note) => note.deletedTime > 0 || !isConflictNote(note));

    for (const note of purged) await this.deleteNoteAndLinks(sessionId, note.id);
    for (const folder of [...folders].reverse()) {
      await joplinApi.deleteItem(sessionId, `${folder.id}.md`);
      noteCache.removeItem(sessionId, folder.id);
    }
    return { notebooks: folders.length, notes: purged.length };
  }

  /**
   * Restores a trashed notebook with the sub-notebooks and notes that were trashed together with
   * it (see `trashedTogether`). Items trashed individually before stay in the trash. Trashed
   * parent notebooks are restored too, so the notebook is visible again. Every item is read
   * fresh and checked before the first write.
   */
  public async restoreNotebook(sessionId: string, id: string): Promise<{ notebooks: number; notes: number }> {
    assertValidId(id, 'notebook id');
    await this.assertWritable(sessionId);
    const root = await this.fetchFreshOfType(sessionId, id, JoplinItemType.Folder);
    if (!(root.deletedTime > 0)) {
      throw new WriteValidationError('Only notebooks in the trash can be restored', 409);
    }

    const trashedAncestors: RawJoplinItem[] = [];
    for (const folder of await this.freshAncestors(sessionId, root.parentId)) {
      if (folder.deletedTime > 0) {
        assertNotEncrypted(folder);
        trashedAncestors.push(folder);
      }
    }
    // Pick up items trashed or moved by another client since the last refresh
    await noteCache.refreshCache(sessionId);
    const { folders, notes } = await this.freshSubtree(sessionId, root);

    const restore = async (item: RawJoplinItem) => {
      const props = { ...item.properties, deleted_time: '0' };
      touch(props);
      await this.write(sessionId, { type_: item.type_, title: item.title, body: item.body, properties: props });
    };

    // freshSubtree lists parents before children, so one pass finds the notebooks that come back:
    // the root and every sub-notebook trashed with it whose parent comes back too
    const restoredIds = new Set([root.id]);
    for (const folder of folders) {
      if (folder.id === root.id || !restoredIds.has(folder.parentId)) continue;
      if (!(folder.deletedTime > 0) || trashedTogether(folder, root.deletedTime)) restoredIds.add(folder.id);
    }
    const subtreeFolders = folders.filter((folder) => restoredIds.has(folder.id) && folder.deletedTime > 0);
    // Notebooks top-down first, so restored notes never sit in a notebook that is still trashed
    const trashedFolders = [...trashedAncestors.reverse(), ...subtreeFolders];
    const trashedNotes = notes.filter((note) => restoredIds.has(note.parentId) && trashedTogether(note, root.deletedTime));
    for (const folder of trashedFolders) await restore(folder);
    for (const note of trashedNotes) await restore(note);

    return { notebooks: trashedFolders.length, notes: trashedNotes.length };
  }

  // ---------------------------------------------------------------------------
  // Resources (attachments)
  // ---------------------------------------------------------------------------

  /**
   * Stores an attachment: uploads the file first, then the resource metadata item (type 4),
   * so clients never see metadata without its file.
   */
  public async createResource(
    sessionId: string,
    file: { name: string; mime: string; data: Buffer }
  ): Promise<{ id: string; title: string; mime: string; size: number }> {
    if (file.data.length === 0) throw new WriteValidationError('The file is empty');
    const title = sanitizeTitle(file.name) || 'file';
    const dot = title.lastIndexOf('.');
    const extension = dot > 0 ? title.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10) : '';
    await this.assertWritable(sessionId);

    const id = newId();
    await joplinApi.uploadResourceBinary(sessionId, id, file.data);
    await this.write(sessionId, {
      type_: JoplinItemType.Resource,
      title,
      body: '',
      properties: defaultResourceProperties(id, { mime: file.mime, extension, size: file.data.length }),
    });
    return { id, title, mime: file.mime, size: file.data.length };
  }

  /**
   * Updates Joplin-compatible OCR fields on an existing resource item (type 4).
   */
  public async updateResourceOcr(
    sessionId: string,
    resourceId: string,
    input: { ocrText: string; status: 2 | 3; error?: string }
  ): Promise<void> {
    assertValidId(resourceId, 'resource id');
    await this.assertWritable(sessionId);
    const current = await this.fetchFreshOfType(sessionId, resourceId, JoplinItemType.Resource);
    const props: Record<string, string> = {
      ...current.properties,
      ocr_status: String(input.status),
      ocr_driver_id: current.properties.ocr_driver_id || '1',
      ocr_details: '',
      ocr_error: input.status === 3 ? (input.error || 'OCR failed').slice(0, 500) : '',
      ocr_text: input.status === 2 ? input.ocrText : current.properties.ocr_text || '',
    };
    touch(props);
    await this.write(sessionId, {
      type_: JoplinItemType.Resource,
      title: current.title,
      body: current.body,
      properties: props,
    });
  }

  /** Permanently deletes an attachment: its metadata item first, then the file */
  public async deleteResource(sessionId: string, resourceId: string): Promise<void> {
    assertValidId(resourceId, 'resource id');
    await this.assertWritable(sessionId);
    await this.fetchFreshOfType(sessionId, resourceId, JoplinItemType.Resource);
    await joplinApi.deleteItem(sessionId, `${resourceId}.md`);
    noteCache.removeItem(sessionId, resourceId);
    await joplinApi.deleteResourceBinary(sessionId, resourceId);
  }

  // ---------------------------------------------------------------------------
  // Tags
  // ---------------------------------------------------------------------------

  /** Finds an existing tag (case-insensitive) or creates it; refuses encrypted tags */
  private async resolveOrCreateTag(sessionId: string, tagTitle: string): Promise<RawJoplinItem> {
    const entry = await noteCache.getEntry(sessionId);
    let tag = Array.from(entry.tags.values()).find(
      (t) => t.title.trim().toLowerCase() === tagTitle.toLowerCase()
    );
    if (tag) {
      // Never link a note to an encrypted tag, or to one deleted elsewhere since the last refresh
      const fresh = await this.readFresh(sessionId, tag.id);
      if (fresh && fresh.type_ === JoplinItemType.Tag) {
        assertNotEncrypted(fresh);
      } else {
        noteCache.removeItem(sessionId, tag.id);
        tag = undefined;
      }
    }
    if (!tag) {
      tag = await this.write(sessionId, {
        type_: JoplinItemType.Tag,
        title: tagTitle,
        body: '',
        properties: defaultTagProperties(newId()),
      });
    }
    return tag;
  }

  /** Creates a note-tag link if the note doesn't already have it; returns true if linked now */
  private async linkTagItemToNote(sessionId: string, noteId: string, tagId: string): Promise<boolean> {
    const entry = await noteCache.getEntry(sessionId);
    const alreadyTagged = entry.noteTags.some((link) => link.noteId === noteId && link.tagId === tagId);
    if (alreadyTagged) return false;
    const linkId = newId();
    await this.write(sessionId, {
      type_: JoplinItemType.NoteTag,
      body: '',
      properties: defaultNoteTagProperties(linkId, noteId, tagId),
    });
    return true;
  }

  /** Deletes note-tag link items matching (noteId, tagId) */
  private async unlinkTagLinks(sessionId: string, noteId: string, tagId: string): Promise<void> {
    const entry = await noteCache.getEntry(sessionId);
    const links = entry.noteTags.filter((link) => link.noteId === noteId && link.tagId === tagId);
    for (const link of links) {
      if (!ID_PATTERN.test(link.id)) continue;
      await joplinApi.deleteItem(sessionId, `${link.id}.md`);
      noteCache.removeItem(sessionId, link.id);
    }
  }

  /**
   * Tags a note. Reuses an existing tag with the same title (case-insensitive, like Joplin),
   * otherwise creates it. Tagging doesn't modify the note item itself.
   */
  public async addTagToNote(sessionId: string, noteId: string, title: string): Promise<NoteDetail> {
    assertValidId(noteId, 'note id');
    const tagTitle = sanitizeTitle(title);
    if (!tagTitle) throw new WriteValidationError('Tag title is required');
    await this.assertWritable(sessionId);
    const note = await this.fetchFreshOfType(sessionId, noteId, JoplinItemType.Note);
    // Like creating a note in a trashed notebook: a note in the trash cannot be tagged
    await this.assertNoteNotInTrash(sessionId, note);

    const tag = await this.resolveOrCreateTag(sessionId, tagTitle);
    await this.linkTagItemToNote(sessionId, noteId, tag.id);
    return this.noteDetail(sessionId, noteId);
  }

  /** Removes a tag from a note (deletes the note-tag link items; the tag itself stays) */
  public async removeTagFromNote(sessionId: string, noteId: string, tagId: string): Promise<NoteDetail> {
    assertValidId(noteId, 'note id');
    assertValidId(tagId, 'tag id');
    await this.assertWritable(sessionId);
    await this.unlinkTagLinks(sessionId, noteId, tagId);
    return this.noteDetail(sessionId, noteId);
  }

  /**
   * Applies bulk updates across a batch of notes with bounded concurrency toward Joplin Server.
   * Reuses the same conflict detection, E2EE refusal, cache updates and property preservation
   * as the single-note write paths; one failing or conflicting note never aborts the rest.
   */
  public async batchUpdateNotes(sessionId: string, request: BatchNoteRequest): Promise<BatchNoteResult[]> {
    if (!Array.isArray(request.items) || request.items.length === 0) {
      throw new WriteValidationError('items must be a non-empty array');
    }
    if (request.items.length > MAX_BATCH_SIZE) {
      throw new WriteValidationError(`Batch size exceeds maximum of ${MAX_BATCH_SIZE} items`);
    }
    if (request.parentId !== undefined && typeof request.parentId !== 'string') {
      throw new WriteValidationError('parentId must be a string');
    }
    if (request.trash !== undefined && typeof request.trash !== 'boolean') {
      throw new WriteValidationError('trash must be a boolean');
    }
    if (request.restore !== undefined && typeof request.restore !== 'boolean') {
      throw new WriteValidationError('restore must be a boolean');
    }
    if (request.trash && request.restore) {
      throw new WriteValidationError('Cannot trash and restore in the same batch');
    }

    const parseTagList = (raw: unknown, field: string): string[] => {
      if (raw === undefined) return [];
      if (!Array.isArray(raw)) throw new WriteValidationError(`${field} must be an array of strings`);
      const parsed: string[] = [];
      for (const entry of raw) {
        if (typeof entry !== 'string') throw new WriteValidationError(`${field} must contain strings only`);
        const clean = sanitizeTitle(entry);
        if (!clean) throw new WriteValidationError('Tag title is required');
        parsed.push(clean);
      }
      return parsed;
    };

    const mergeTagLists = (first: string[], second: string[]): string[] => {
      if (first.length === 0 && second.length === 0) return [];
      const seen = new Set<string>();
      const merged: string[] = [];
      for (const list of [first, second]) {
        for (const tagTitle of list) {
          const key = tagTitle.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push(tagTitle);
        }
      }
      return merged;
    };

    const addTags = parseTagList(request.addTags, 'addTags');
    const removeTags = parseTagList(request.removeTags, 'removeTags');

    const hasPerItemChange = request.items.some(
      (item) =>
        item &&
        typeof item === 'object' &&
        (item.parentId !== undefined ||
          item.title !== undefined ||
          (item.addTags !== undefined && (!Array.isArray(item.addTags) || item.addTags.length > 0)) ||
          (item.removeTags !== undefined && (!Array.isArray(item.removeTags) || item.removeTags.length > 0)))
    );
    if (
      request.parentId === undefined &&
      addTags.length === 0 &&
      removeTags.length === 0 &&
      !request.trash &&
      !request.restore &&
      !hasPerItemChange
    ) {
      throw new WriteValidationError('No batch operation specified');
    }

    await this.assertWritable(sessionId);

    const checkedNotebooks = new Map<string, Promise<void>>();
    const ensureNotebook = (notebookId: string): Promise<void> => {
      let pending = checkedNotebooks.get(notebookId);
      if (!pending) {
        pending = this.assertActiveNotebook(sessionId, notebookId);
        pending.catch((err) => {
          // Only drop transient failures so another item can retry; 4xx validation stays cached
          if (!(err instanceof WriteValidationError) && checkedNotebooks.get(notebookId) === pending) {
            checkedNotebooks.delete(notebookId);
          }
        });
        checkedNotebooks.set(notebookId, pending);
      }
      return pending;
    };

    if (request.parentId !== undefined) {
      await ensureNotebook(request.parentId);
    }

    // Tag creation and folder restore must run at most once per title/folder across concurrent workers
    const resolvedTags = new Map<string, Promise<RawJoplinItem>>();
    const getOrCreateTag = (tagTitle: string): Promise<RawJoplinItem> => {
      const key = tagTitle.toLowerCase();
      let pending = resolvedTags.get(key);
      if (!pending) {
        pending = this.resolveOrCreateTag(sessionId, tagTitle);
        pending.catch((err) => {
          if (!(err instanceof WriteValidationError) && resolvedTags.get(key) === pending) {
            resolvedTags.delete(key);
          }
        });
        resolvedTags.set(key, pending);
      }
      return pending;
    };

    const restoredFolders = new Map<string, Promise<void>>();
    const restoreFolderOnce = (folder: RawJoplinItem): Promise<void> => {
      let pending = restoredFolders.get(folder.id);
      if (!pending) {
        pending = (async () => {
          const folderProps = { ...folder.properties, deleted_time: '0' };
          touch(folderProps);
          await this.write(sessionId, {
            type_: JoplinItemType.Folder,
            title: folder.title,
            body: '',
            properties: folderProps,
          });
        })();
        pending.catch(() => {
          if (restoredFolders.get(folder.id) === pending) restoredFolders.delete(folder.id);
        });
        restoredFolders.set(folder.id, pending);
      }
      return pending;
    };

    const inFlightByNote = new Map<string, Promise<unknown>>();
    const runPerNote = <T>(id: string, fn: () => Promise<T>): Promise<T> => {
      const prev = inFlightByNote.get(id) ?? Promise.resolve();
      const next = prev.catch(() => undefined).then(fn);
      inFlightByNote.set(id, next);
      return next;
    };

    const processItem = async (rawItem: BatchNoteItem): Promise<BatchNoteResult> => {
      const id = typeof rawItem?.id === 'string' ? rawItem.id : '';
      try {
        if (!rawItem || typeof rawItem !== 'object') {
          throw new WriteValidationError('Invalid batch item');
        }
        assertValidId(id, 'note id');
        if (rawItem.baseUpdatedTime !== undefined && (typeof rawItem.baseUpdatedTime !== 'number' || !Number.isFinite(rawItem.baseUpdatedTime))) {
          throw new WriteValidationError('Invalid baseUpdatedTime');
        }
        if (rawItem.parentId !== undefined && typeof rawItem.parentId !== 'string') {
          throw new WriteValidationError('Invalid notebook id');
        }
        if (rawItem.title !== undefined && typeof rawItem.title !== 'string') {
          throw new WriteValidationError('Invalid note title');
        }

        const itemAddTags = parseTagList(rawItem.addTags, 'addTags');
        const itemRemoveTags = parseTagList(rawItem.removeTags, 'removeTags');
        const effectiveAddTags = mergeTagLists(addTags, itemAddTags);
        const effectiveRemoveTags = mergeTagLists(removeTags, itemRemoveTags);

        const current = await this.fetchFreshOfType(sessionId, id, JoplinItemType.Note);
        if (rawItem.baseUpdatedTime !== undefined && current.updatedTime !== rawItem.baseUpdatedTime) {
          noteCache.upsertItem(sessionId, current);
          return { id, status: 'conflict', error: 'The note was changed elsewhere since you opened it' };
        }

        const targetParentId = rawItem.parentId !== undefined ? rawItem.parentId : request.parentId;
        if (targetParentId !== undefined) {
          await ensureNotebook(targetParentId);
        }

        if (effectiveAddTags.length > 0 && !request.restore) {
          if (current.deletedTime > 0) {
            throw new WriteValidationError(`Note not found: ${id}`, 404);
          }
          if (targetParentId === undefined) {
            await this.assertNoteNotInTrash(sessionId, current);
          }
        }

        if (request.restore && targetParentId === undefined) {
          await this.restoreTrashedAncestors(sessionId, current, restoreFolderOnce);
        }

        const props = { ...current.properties };
        let dirty = false;
        let nextTitle = current.title;

        if (request.restore && current.deletedTime > 0) {
          props.deleted_time = '0';
          dirty = true;
        }
        if (this.applyParentChange(props, current, targetParentId)) {
          dirty = true;
        }
        if (rawItem.title !== undefined) {
          const sanitized = sanitizeTitle(rawItem.title);
          if (sanitized !== current.title) {
            nextTitle = sanitized;
            dirty = true;
          }
        }
        if (request.trash && !(current.deletedTime > 0)) {
          props.deleted_time = String(Date.now());
          dirty = true;
        }

        let updatedTime = current.updatedTime;
        if (dirty) {
          touchSyncOnly(props, current);
          const written = await this.write(sessionId, {
            type_: JoplinItemType.Note,
            title: nextTitle,
            body: current.body,
            properties: props,
          });
          updatedTime = written.updatedTime;
        }

        let addedTags: string[] | undefined;
        if (effectiveAddTags.length > 0) {
          addedTags = [];
          for (const tagTitle of effectiveAddTags) {
            const tag = await getOrCreateTag(tagTitle);
            if (await this.linkTagItemToNote(sessionId, id, tag.id)) {
              addedTags.push(tag.title);
            }
          }
        }

        if (effectiveRemoveTags.length > 0) {
          const entry = await noteCache.getEntry(sessionId);
          for (const tagTitle of effectiveRemoveTags) {
            const tag = Array.from(entry.tags.values()).find(
              (t) => t.title.trim().toLowerCase() === tagTitle.toLowerCase()
            );
            if (!tag) continue;
            if (tag.properties.encryption_applied === '1' || entry.encryptedItemIds.has(tag.id)) {
              throw new WriteValidationError('This item is end-to-end encrypted and cannot be edited here', 422);
            }
            await this.unlinkTagLinks(sessionId, id, tag.id);
          }
        }

        return {
          id,
          status: 'ok',
          updatedTime,
          ...(addedTags !== undefined ? { addedTags } : {}),
        };
      } catch (err) {
        return this.mapBatchItemError(sessionId, id, err);
      }
    };

    return mapLimit(request.items, BATCH_CONCURRENCY, (rawItem) => {
      const key = typeof rawItem?.id === 'string' && rawItem.id ? rawItem.id : '';
      return key ? runPerNote(key, () => processItem(rawItem)) : processItem(rawItem);
    });
  }

  private async isSessionInvalid(sessionId: string, err: JoplinAuthError): Promise<boolean> {
    if (err.status === 401) return true;
    try {
      return !(await joplinApi.checkSession(sessionId));
    } catch {
      return false;
    }
  }

  private async mapBatchItemError(sessionId: string, id: string, err: unknown): Promise<BatchNoteResult> {
    if (err instanceof JoplinAuthError) {
      if (await this.isSessionInvalid(sessionId, err)) {
        throw err;
      }
      return { id, status: 'error', error: 'Joplin Server refused this request' };
    }
    if (err instanceof ConflictError) {
      return { id, status: 'conflict', error: err.message };
    }
    if (err instanceof WriteValidationError) {
      return { id, status: 'error', error: err.message };
    }
    if (err instanceof JoplinNotFoundError) {
      return { id, status: 'error', error: `Note not found: ${id}` };
    }
    if (err instanceof JoplinConnectionError) {
      return { id, status: 'error', error: 'Cannot connect to Joplin Server' };
    }
    if (err instanceof JoplinApiError) {
      return {
        id,
        status: 'error',
        error: err.status < 500 ? err.message : 'The request to Joplin Server failed',
      };
    }
    console.error(`[NoteWriter] Unexpected batch error for note ${id}:`, err);
    return { id, status: 'error', error: 'Unexpected error while updating note' };
  }

  public async renameTag(sessionId: string, tagId: string, title: string): Promise<{ id: string; title: string }> {
    assertValidId(tagId, 'tag id');
    const tagTitle = sanitizeTitle(title);
    if (!tagTitle) throw new WriteValidationError('Tag title is required');
    await this.assertWritable(sessionId);

    const entry = await noteCache.getEntry(sessionId);
    const clash = Array.from(entry.tags.values()).find(
      (t) => t.id !== tagId && t.title.trim().toLowerCase() === tagTitle.toLowerCase()
    );
    if (clash) throw new WriteValidationError(`A tag named "${clash.title}" already exists`, 409);

    const current = await this.fetchFreshOfType(sessionId, tagId, JoplinItemType.Tag);
    const props = { ...current.properties };
    touch(props);
    await this.write(sessionId, { type_: JoplinItemType.Tag, title: tagTitle, body: '', properties: props });
    return { id: tagId, title: tagTitle };
  }

  /** Deletes a tag and all its note-tag links; the notes themselves are untouched */
  public async deleteTag(sessionId: string, tagId: string): Promise<{ notes: number }> {
    assertValidId(tagId, 'tag id');
    await this.assertWritable(sessionId);
    await this.fetchFreshOfType(sessionId, tagId, JoplinItemType.Tag);
    const entry = await noteCache.getEntry(sessionId);
    const links = entry.noteTags.filter((link) => link.tagId === tagId);

    for (const link of links) {
      if (!ID_PATTERN.test(link.id)) continue;
      await joplinApi.deleteItem(sessionId, `${link.id}.md`);
      noteCache.removeItem(sessionId, link.id);
    }
    await joplinApi.deleteItem(sessionId, `${tagId}.md`);
    noteCache.removeItem(sessionId, tagId);
    return { notes: links.length };
  }
}

export const noteWriter = new NoteWriterService();

