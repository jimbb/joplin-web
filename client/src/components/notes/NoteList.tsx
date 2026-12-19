import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { NoteListItem as NoteListItemType, Notebook, Tag } from "@/lib/types";
import { NoteListItem } from "./NoteListItem";
import { getResourceUrl } from "@/lib/api";
import { formatRelativeTime, noteCreatedTime, noteDisplayTitle, noteUpdatedTime } from "@/lib/format";
import { NOTE_LIST_PAGE_SIZE, NOTE_LIST_VIEW_STORAGE_KEY } from "@/lib/ui-constants";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Check,
  CheckSquare,
  Columns3,
  FileQuestion,
  FileText,
  FileUp,
  FolderInput,
  LayoutGrid,
  LayoutList,
  ListChecks,
  Loader2,
  Plus,
  Search,
  Sparkles,
  Star,
  Table2,
  Tag as TagIcon,
  Trash2,
} from "lucide-react";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { FileDropOverlay, useFileDrop } from "@/components/layout/FileDropZone";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { QueryError, StaleDataHint } from "@/components/common/QueryError";
import { NotebookPicker } from "@/components/notebooks/NotebookPicker";
import { TagAutocompleteInput } from "@/components/tags/TagAutocompleteInput";
import { NoteSelection, SelectionModifiers, useNoteSelection } from "@/hooks/use-note-selection";
import { BulkUpdateProgress } from "@/hooks/use-mutations";
import { useSearch } from "@/hooks/use-search";
import { useTags } from "@/hooks/use-tags";
import { TitleDetailControl, useTitleDetail } from "@/components/organize/TitleDetailControl";
import { NoteSortMenu } from "./NoteSortMenu";
import {
  DEFAULT_LIST_SORT,
  DEFAULT_SEARCH_SORT,
  LIST_SORT_FIELDS,
  LIST_SORT_STORAGE_KEY,
  SEARCH_SORT_FIELDS,
  SEARCH_SORT_STORAGE_KEY,
  SortChoice,
  loadSort,
  saveSort,
  sortNotes,
} from "@/lib/note-sort";

export { NOTE_LIST_PAGE_SIZE } from "@/lib/ui-constants";

interface NoteListProps {
  notes?: NoteListItemType[];
  isLoading?: boolean;
  /** Set when the list failed to load; shows an error with Retry instead of an empty list */
  error?: Error | null;
  /** A refetch failed while the earlier list is still shown */
  isStale?: boolean;
  onRetry?: () => void;
  isRetrying?: boolean;
  selectedNoteId?: string | null;
  onSelectNote: (id: string) => void;
  /** Called once with the top note when the list first loads with no note open (opens it, like Evernote) */
  onOpenFirst?: (id: string) => void;
  title?: string;
  subtitle?: string;
  /** Empty-state text for this list (e.g. "Trash is empty") */
  emptyTitle?: string;
  emptyDescription?: string;
  /** Extra button under the empty state (e.g. a link to this notebook's tasks) */
  emptyAction?: React.ReactNode;
  /** Shows the "New" menu when provided */
  onCreateNote?: (isTodo: boolean) => void;
  isCreating?: boolean;
  /** Optional override for "From file…" in the New menu (falls back to the workspace file-drop controller) */
  onImportFiles?: (files: File[]) => void;
  isImportingFiles?: boolean;
  onToggleTodo?: (id: string, completed: boolean) => void;
  /** Content above the notes (e.g. trashed notebooks), given the current filter text */
  renderLeading?: (filterText: string) => React.ReactNode;
  /** Notebooks shown in the bulk "Move to…" picker */
  notebooks?: Notebook[];
  /** Tags used to label lanes in Board view when grouped by tags */
  tags?: Tag[];
  /** Multi-selection controller owned by NotesPage (falls back to local state when omitted) */
  selection?: NoteSelection;
  /** Enables selection mode toggle in the header (disabled in Trash / read-only) */
  canSelect?: boolean;
  /** Enables "Add tag…" in the bulk bar (disabled on Conflicts where tags are read-only) */
  canBulkTag?: boolean;
  /** Enables "Auto-organize" in the bulk bar when server AI config is enabled */
  canAutoOrganize?: boolean;
  onBulkMove?: (notes: NoteListItemType[], notebookId: string, notebookTitle: string) => void;
  onBulkAddTag?: (notes: NoteListItemType[], tagTitle: string) => void;
  onBulkTrash?: (notes: NoteListItemType[]) => void;
  onAutoOrganize?: (notes: NoteListItemType[], defaultExcludedNotebookId: string | null) => void;
  onAutoRetitle?: (notes: NoteListItemType[], defaultExcludedNotebookId: string | null) => void;
  isBulkPending?: boolean;
  bulkProgress?: BulkUpdateProgress | null;
  favoriteNoteIds?: ReadonlySet<string>;
}

type CollectionViewMode = "list" | "gallery" | "table" | "board";

function loadViewMode(): CollectionViewMode {
  try {
    const raw = localStorage.getItem(NOTE_LIST_VIEW_STORAGE_KEY);
    if (raw === "list" || raw === "gallery" || raw === "table" || raw === "board") return raw;
  } catch {
    // storage unavailable
  }
  return "list";
}

function saveViewMode(mode: CollectionViewMode) {
  try {
    localStorage.setItem(NOTE_LIST_VIEW_STORAGE_KEY, mode);
  } catch {
    // storage unavailable
  }
}

/**
 * Middle column: the notes of the selected notebook, tag, trash or all notes, with a local
 * filter and sort. Remount it (via `key`) when the list changes so the filter doesn't carry over;
 * the sort choice is remembered in localStorage and stays. While the filter has text the list uses
 * the search results' sort, Relevance by default.
 */
export function NoteList({
  notes = [],
  isLoading = false,
  error = null,
  isStale = false,
  onRetry,
  isRetrying = false,
  selectedNoteId,
  onSelectNote,
  onOpenFirst,
  title = "Notes",
  subtitle,
  emptyTitle = "No notes yet",
  emptyDescription,
  emptyAction,
  onCreateNote,
  isCreating = false,
  onImportFiles,
  isImportingFiles = false,
  onToggleTodo,
  renderLeading,
  notebooks = [],
  tags: tagsProp,
  selection: selectionProp,
  canSelect = true,
  canBulkTag = true,
  canAutoOrganize = false,
  onBulkMove,
  onBulkAddTag,
  onBulkTrash,
  onAutoOrganize,
  onAutoRetitle,
  isBulkPending = false,
  bulkProgress = null,
  favoriteNoteIds,
}: NoteListProps) {
  const [filterText, setFilterText] = useState("");
  const [listSort, setListSort] = useState<SortChoice>(() =>
    loadSort(LIST_SORT_STORAGE_KEY, DEFAULT_LIST_SORT, LIST_SORT_FIELDS)
  );
  const [searchSort, setSearchSort] = useState<SortChoice>(() =>
    loadSort(SEARCH_SORT_STORAGE_KEY, DEFAULT_SEARCH_SORT, SEARCH_SORT_FIELDS)
  );
  const [viewMode, setViewMode] = useState<CollectionViewMode>(loadViewMode);
  const isFiltering = filterText.trim().length > 0;
  const sort = isFiltering ? searchSort : listSort;
  const [renderLimit, setRenderLimit] = useState(NOTE_LIST_PAGE_SIZE);
  const [moveOpen, setMoveOpen] = useState(false);
  const [moveFilter, setMoveFilter] = useState("");
  const [tagOpen, setTagOpen] = useState(false);
  const [tagValue, setTagValue] = useState("");
  const [titleDetail, setTitleDetail] = useTitleDetail();
  const fileDrop = useFileDrop();
  const pendingImportInputRef = useRef<HTMLInputElement | null>(null);

  const removePendingImportInput = useCallback(() => {
    pendingImportInputRef.current?.remove();
    pendingImportInputRef.current = null;
  }, []);

  useEffect(() => removePendingImportInput, [removePendingImportInput]);

  const handlePickedFiles = (files: File[]) => {
    if (files.length === 0) return;
    if (onImportFiles) {
      onImportFiles(files);
      return;
    }
    void fileDrop?.importToCurrentTarget(files, "separate", 0, "picker");
  };

  const openFilePicker = () => {
    removePendingImportInput();
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.hidden = true;
    input.setAttribute("aria-label", "Import files as notes");
    input.addEventListener("change", () => {
      const files = Array.from(input.files ?? []);
      removePendingImportInput();
      handlePickedFiles(files);
    });
    input.addEventListener("cancel", removePendingImportInput);
    document.body.appendChild(input);
    pendingImportInputRef.current = input;
    input.click();
  };

  const canImportFromMenu = Boolean(onImportFiles || (fileDrop && !fileDrop.readOnly));
  const isBusyCreating = isCreating || isImportingFiles || Boolean(fileDrop?.isImporting);

  const { data: fetchedTags } = useTags(tagsProp === undefined && viewMode === "board");
  // The filter also keeps notes the full-text search finds (body and attachment OCR), not just
  // title/preview matches; hits from a query older than the current text are ignored.
  // Each hit maps to its rank in the search results, which orders the list by Relevance.
  const search = useSearch(filterText);
  const searchHitRanks = useMemo(
    () =>
      search.debouncedQuery === filterText.trim() && search.data
        ? new Map(search.data.map((r, i) => [r.id, i]))
        : null,
    [search.debouncedQuery, search.data, filterText]
  );
  // Waiting for the full-text search of the current text (including the debounce)
  const isSearchPending = filterText.trim().length >= 2 && searchHitRanks === null && !search.error;
  const availableTags = useMemo(() => tagsProp ?? fetchedTags ?? [], [tagsProp, fetchedTags]);

  const localSelection = useNoteSelection();
  const activeSelection = selectionProp ?? localSelection;
  const { isSelecting, selectedIds, toggleSelectionMode, selectAll, exitSelectionMode, handleItemAction } =
    activeSelection;

  // Reset the progressive slice when the local filter changes (synchronously during render)
  const [prevFilterText, setPrevFilterText] = useState(filterText);
  if (filterText !== prevFilterText) {
    setPrevFilterText(filterText);
    if (renderLimit !== NOTE_LIST_PAGE_SIZE) {
      setRenderLimit(NOTE_LIST_PAGE_SIZE);
    }
  }

  const updateSort = (next: SortChoice) => {
    if (isFiltering) {
      setSearchSort(next);
      saveSort(SEARCH_SORT_STORAGE_KEY, next);
    } else {
      setListSort(next);
      saveSort(LIST_SORT_STORAGE_KEY, next);
    }
  };

  const updateViewMode = (next: CollectionViewMode) => {
    setViewMode(next);
    saveViewMode(next);
  };

  const filteredAndSortedNotes = useMemo(() => {
    if (!filterText.trim()) return sortNotes(notes, sort);

    const q = filterText.toLowerCase();
    const titleHits = new Set<string>();
    const result = notes.filter((n) => {
      if (n.title.toLowerCase().includes(q)) {
        titleHits.add(n.id);
        return true;
      }
      return (n.preview && n.preview.toLowerCase().includes(q)) || Boolean(searchHitRanks?.has(n.id));
    });

    // Relevance: the search's ranking first; notes it didn't return (still searching, or Trash and
    // Conflicts, which search skips) follow with title matches first, then the newest
    return sortNotes(result, sort, (a, b) => {
      const rankA = searchHitRanks?.get(a.id) ?? Infinity;
      const rankB = searchHitRanks?.get(b.id) ?? Infinity;
      if (rankA !== rankB) return rankA < rankB ? -1 : 1;
      const titleA = titleHits.has(a.id);
      if (titleA !== titleHits.has(b.id)) return titleA ? -1 : 1;
      return noteUpdatedTime(b) - noteUpdatedTime(a);
    });
  }, [notes, filterText, searchHitRanks, sort]);

  // Once per list (it remounts per notebook/tag), so closing the note doesn't reopen one
  const openedFirst = useRef(false);
  useEffect(() => {
    if (openedFirst.current || isLoading || !onOpenFirst) return;
    openedFirst.current = true;
    if (!selectedNoteId && filteredAndSortedNotes[0]) onOpenFirst(filteredAndSortedNotes[0].id);
  }, [isLoading, onOpenFirst, selectedNoteId, filteredAndSortedNotes]);

  const orderedIds = useMemo(() => filteredAndSortedNotes.map((n) => n.id), [filteredAndSortedNotes]);
  const orderedIdsRef = useRef<string[]>(orderedIds);
  useEffect(() => {
    orderedIdsRef.current = orderedIds;
  }, [orderedIds]);

  const activeIndex = selectedNoteId
    ? filteredAndSortedNotes.findIndex((n) => n.id === selectedNoteId)
    : -1;
  const visibleCount = Math.min(
    filteredAndSortedNotes.length,
    Math.max(renderLimit, activeIndex >= 0 ? activeIndex + 1 : 0)
  );
  const visibleNotes = useMemo(
    () => filteredAndSortedNotes.slice(0, visibleCount),
    [filteredAndSortedNotes, visibleCount]
  );

  const boardLanes = useMemo(() => {
    if (viewMode !== "board") return [];

    const titleById = new Map<string, string>();
    for (const t of availableTags) {
      titleById.set(t.id, t.title);
    }
    for (const note of visibleNotes) {
      const embedded = (note as NoteListItemType & { tags?: ReadonlyArray<{ id: string; title?: string }> }).tags;
      if (embedded) {
        for (const t of embedded) {
          if (t.title && !titleById.has(t.id)) titleById.set(t.id, t.title);
        }
      }
    }

    const byTag = new Map<string, { title: string; items: NoteListItemType[] }>();
    const untagged: NoteListItemType[] = [];

    for (const note of visibleNotes) {
      const embedded = (note as NoteListItemType & { tags?: ReadonlyArray<{ id: string }> }).tags;
      const rawIds = note.tagIds && note.tagIds.length > 0 ? note.tagIds : embedded?.map((t) => t.id) ?? [];
      const uniqueIds = Array.from(new Set(rawIds));
      if (uniqueIds.length === 0) {
        untagged.push(note);
        continue;
      }
      for (const tid of uniqueIds) {
        const tagTitle = titleById.get(tid) ?? tid.slice(0, 8);
        let group = byTag.get(tid);
        if (!group) {
          group = { title: tagTitle, items: [] };
          byTag.set(tid, group);
        }
        group.items.push(note);
      }
    }

    const lanes = Array.from(byTag.entries())
      .sort((a, b) => a[1].title.localeCompare(b[1].title, undefined, { sensitivity: "base" }))
      .map(([tid, group]) => ({
        key: `tag:${tid}`,
        label: `#${group.title}`,
        items: group.items,
      }));

    if (untagged.length > 0) {
      lanes.push({ key: "tag:untagged", label: "Untagged", items: untagged });
    }
    return lanes;
  }, [viewMode, visibleNotes, availableTags]);

  const selectedNotes = useMemo(
    () => notes.filter((n) => selectedIds.has(n.id)),
    [notes, selectedIds]
  );
  const selectedCount = selectedNotes.length;

  // Close popovers automatically when nothing is selected or selection mode ends
  const [prevShowBar, setPrevShowBar] = useState(selectedCount > 0);
  const showBar = isSelecting && selectedCount > 0;
  if (showBar !== prevShowBar) {
    setPrevShowBar(showBar);
    if (!showBar) {
      if (moveOpen) setMoveOpen(false);
      if (moveFilter) setMoveFilter("");
      if (tagOpen) setTagOpen(false);
      if (tagValue) setTagValue("");
    }
  }

  // Esc exits selection mode once any open action popover has closed
  useEffect(() => {
    if (!isSelecting) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isBulkPending || moveOpen || tagOpen) return;
      const target = e.target;
      if (target instanceof Element) {
        if (
          target.closest("[role='dialog'], [role='alertdialog'], [role='menu'], .cm-editor, textarea, [contenteditable='true']")
        ) {
          return;
        }
        if (target.tagName === "INPUT" && target.getAttribute("aria-label") !== "Filter this list") {
          return;
        }
      }
      e.preventDefault();
      exitSelectionMode();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isSelecting, isBulkPending, moveOpen, tagOpen, exitSelectionMode]);

  const handleActivateItem = useCallback(
    (id: string, modifiers: SelectionModifiers) => {
      if (!canSelect) {
        onSelectNote(id);
        return;
      }
      const outcome = handleItemAction(id, modifiers, orderedIdsRef.current);
      if (outcome === "open") {
        onSelectNote(id);
      }
    },
    [canSelect, handleItemAction, onSelectNote]
  );

  const handleToggleTodoById = useCallback(
    (id: string, completed: boolean) => {
      onToggleTodo?.(id, completed);
    },
    [onToggleTodo]
  );

  const uniformCurrentNotebookId = useMemo(() => {
    if (selectedNotes.length === 0) return null;
    if (selectedNotes.some((n) => n.isConflict)) return null;
    const first = selectedNotes[0].parentId || selectedNotes[0].notebookId;
    if (!first) return null;
    return selectedNotes.every((n) => (n.parentId || n.notebookId) === first) ? first : null;
  }, [selectedNotes]);

  const commonTagIds = useMemo<ReadonlySet<string> | undefined>(() => {
    if (selectedNotes.length === 0) return undefined;
    const getTagIds = (item: NoteListItemType) =>
      item.tagIds && item.tagIds.length > 0
        ? item.tagIds
        : (item as NoteListItemType & { tags?: ReadonlyArray<{ id: string }> }).tags?.map((t) => t.id);
    const firstTags = getTagIds(selectedNotes[0]);
    if (!firstTags || firstTags.length === 0) return undefined;
    const intersection = new Set<string>(firstTags);
    for (let i = 1; i < selectedNotes.length; i++) {
      const nextTags = getTagIds(selectedNotes[i]);
      if (!nextTags || nextTags.length === 0) return undefined;
      const nextIds = new Set(nextTags);
      for (const id of intersection) {
        if (!nextIds.has(id)) intersection.delete(id);
      }
      if (intersection.size === 0) return undefined;
    }
    return intersection;
  }, [selectedNotes]);

  const submitTag = (rawTitle: string) => {
    const trimmed = rawTitle.trim();
    if (!trimmed) return;
    setTagOpen(false);
    setTagValue("");
    onBulkAddTag?.(selectedNotes, trimmed);
  };

  const showSelectToggle = canSelect && !isLoading && !error && (notes.length > 0 || isSelecting);

  return (
    <div
      data-file-drop-zone="notelist"
      className="relative flex flex-col h-full bg-background border-r border-border"
    >
      {/* Top bar with Title, Select toggle, Sort & New */}
      <div className="px-4 py-3.5 border-b border-border space-y-2.5 shrink-0">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
          <div className="min-w-0">
            <h2 className="text-base font-bold text-foreground truncate">{title}</h2>
            {subtitle && (
              <p className="text-xs text-muted-foreground truncate">{subtitle}</p>
            )}
          </div>

          <div className="flex items-center gap-1 ml-auto shrink-0">
            {!isLoading && !error && (
              <span className="text-xs text-muted-foreground font-mono mr-0.5">
                {isSearchPending
                  ? "Searching…"
                  : `${filteredAndSortedNotes.length} ${filteredAndSortedNotes.length === 1 ? "note" : "notes"}`}
              </span>
            )}

            {showSelectToggle && (
              <Button
                type="button"
                variant={isSelecting ? "secondary" : "ghost"}
                size="sm"
                onClick={toggleSelectionMode}
                aria-pressed={isSelecting}
                disabled={isBulkPending}
                className="h-7 px-2 text-xs gap-1"
              >
                <ListChecks className="h-3.5 w-3.5" aria-hidden="true" />
                Select
              </Button>
            )}

            <NoteSortMenu
              sort={sort}
              onChange={updateSort}
              fields={isFiltering ? SEARCH_SORT_FIELDS : LIST_SORT_FIELDS}
            />

            {onCreateNote && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="sm"
                    className="h-7 gap-1 px-2.5"
                    disabled={isBusyCreating}
                    aria-label="Create new note"
                  >
                    {isBusyCreating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                    New
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-44">
                  <DropdownMenuItem onClick={() => onCreateNote(false)}>
                    <FileText className="h-4 w-4" />
                    Note
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => onCreateNote(true)}>
                    <CheckSquare className="h-4 w-4" />
                    To-do
                  </DropdownMenuItem>
                  {canImportFromMenu && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem onClick={openFilePicker}>
                        <FileUp className="h-4 w-4" />
                        From file…
                      </DropdownMenuItem>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>

        {/* Filter input & collection view switcher */}
        <div className="flex items-center gap-1.5">
          <div className="relative flex-1 min-w-0">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              placeholder="Filter this list..."
              aria-label="Filter this list"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && filterText) {
                  e.stopPropagation();
                  setFilterText("");
                }
              }}
              className="h-8 pl-8 text-xs bg-muted/40 border-border/40 focus-visible:ring-primary/70"
            />
            {isSearchPending && (
              <Loader2
                className="absolute right-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 animate-spin text-muted-foreground"
                aria-label="Searching note contents"
              />
            )}
          </div>

          <div
            role="group"
            aria-label="Collection view mode"
            className="inline-flex h-8 shrink-0 items-center rounded-md border border-border/50 bg-muted/30 p-0.5"
          >
            {(
              [
                { mode: "list", label: "List view", icon: LayoutList },
                { mode: "gallery", label: "Gallery view", icon: LayoutGrid },
                { mode: "table", label: "Table view", icon: Table2 },
                { mode: "board", label: "Board view", icon: Columns3 },
              ] as const
            ).map(({ mode, label, icon: Icon }) => (
              <button
                key={mode}
                type="button"
                onClick={() => updateViewMode(mode)}
                aria-label={label}
                aria-pressed={viewMode === mode}
                title={label}
                className={cn(
                  "h-7 w-7 inline-flex items-center justify-center rounded-sm transition-colors",
                  viewMode === mode
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                <Icon className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            ))}
          </div>
        </div>

        {isSelecting && (
          <div className="flex items-center justify-between gap-2 pt-0.5" role="region" aria-label="Selection controls">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={filteredAndSortedNotes.length === 0 || isBulkPending}
              onClick={() => selectAll(orderedIds)}
            >
              Select all ({filteredAndSortedNotes.length})
            </Button>
            {selectedCount === 0 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                disabled={isBulkPending}
                onClick={exitSelectionMode}
              >
                Cancel
              </Button>
            )}
          </div>
        )}
      </div>

      {/* Content Area */}
      <ScrollArea
        className="flex-1 min-h-0 p-3 [&>[data-radix-scroll-area-viewport]>div]:block!"
        onScrollCapture={(e) => {
          const el = e.target as HTMLElement;
          if (
            visibleCount < filteredAndSortedNotes.length &&
            el.scrollHeight - el.scrollTop - el.clientHeight < 200
          ) {
            setRenderLimit((prev) => Math.max(prev, visibleCount) + NOTE_LIST_PAGE_SIZE);
          }
        }}
      >
        {isStale && !isLoading && !error && (
          <StaleDataHint className="px-1 pb-2" onRetry={onRetry} isRetrying={isRetrying} />
        )}
        {renderLeading?.(filterText)}
        {isLoading ? (
          <div className="space-y-3">
            {Array.from({ length: 6 }).map((_, i) => (
              <div
                key={i}
                className="p-3.5 rounded-xl border border-border/40 bg-card/20 space-y-2.5"
              >
                <div className="flex justify-between items-center">
                  <Skeleton className="h-4 w-3/5" />
                  <Skeleton className="h-3 w-12" />
                </div>
                <Skeleton className="h-3 w-full" />
                <Skeleton className="h-3 w-4/5" />
              </div>
            ))}
          </div>
        ) : error ? (
          <QueryError message="Couldn't load notes" error={error} onRetry={onRetry} isRetrying={isRetrying} />
        ) : filteredAndSortedNotes.length === 0 && isSearchPending ? (
          <div className="flex flex-col items-center justify-center h-64 text-center px-4" role="status">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground mb-3" aria-hidden="true" />
            <h4 className="text-sm font-semibold text-foreground">Searching…</h4>
            <p className="text-xs text-muted-foreground mt-1 max-w-[220px] wrap-break-word">
              Looking for &ldquo;{filterText.trim()}&rdquo; in note text and attachments.
            </p>
          </div>
        ) : filteredAndSortedNotes.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-64 text-center px-4">
            <div className="h-12 w-12 rounded-full bg-muted/50 flex items-center justify-center text-muted-foreground mb-3">
              <FileQuestion className="h-6 w-6" />
            </div>
            <h4 className="text-sm font-semibold text-foreground">{isFiltering ? "No matches" : emptyTitle}</h4>
            {(isFiltering || emptyDescription) && (
              <p className="text-xs text-muted-foreground mt-1 max-w-[220px] wrap-break-word">
                {isFiltering ? `No notes in this list match "${filterText.trim()}".` : emptyDescription}
              </p>
            )}
            {isFiltering ? (
              <Button variant="outline" size="sm" className="h-8 mt-3" onClick={() => setFilterText("")}>
                Clear filter
              </Button>
            ) : (
              onCreateNote && (
                <Button size="sm" className="h-8 mt-3 gap-1" onClick={() => onCreateNote(false)} disabled={isCreating}>
                  {isCreating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                  New note
                </Button>
              )
            )}
            {!isFiltering && emptyAction}
          </div>
        ) : (
          <div className="space-y-2 pb-6">
            {viewMode === "list" &&
              visibleNotes.map((note) => (
                <NoteListItem
                  key={note.id}
                  note={note}
                  isActive={!isSelecting && selectedNoteId === note.id}
                  isFavorite={Boolean(favoriteNoteIds?.has(note.id))}
                  selectionMode={isSelecting}
                  isSelected={isSelecting && selectedIds.has(note.id)}
                  onActivate={handleActivateItem}
                  onToggleTodoById={onToggleTodo ? handleToggleTodoById : undefined}
                />
              ))}

            {viewMode === "gallery" && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {visibleNotes.map((note) => {
                  const itemTitle = noteDisplayTitle(note);
                  const active = !isSelecting && selectedNoteId === note.id;
                  const selected = isSelecting && selectedIds.has(note.id);
                  return (
                    <div
                      key={note.id}
                      role="button"
                      tabIndex={0}
                      aria-current={active ? "true" : undefined}
                      onClick={(e) => {
                        if (e.ctrlKey || e.metaKey || (isSelecting && e.shiftKey)) e.preventDefault();
                        handleActivateItem(note.id, { shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey });
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          handleActivateItem(note.id, { shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey });
                        }
                      }}
                      className={cn(
                        "group flex flex-col justify-between rounded-xl border p-3 text-left cursor-pointer transition-colors overflow-hidden",
                        selected
                          ? "bg-primary/10 border-primary/50"
                          : active
                            ? "bg-card border-primary"
                            : "bg-card/40 border-border/60 hover:bg-muted/60"
                      )}
                    >
                      <div className="space-y-2">
                        {note.thumbnail?.kind === "image" && !note.encrypted ? (
                          <div className="h-24 w-full overflow-hidden rounded-lg border border-border/40 bg-muted">
                            <img
                              src={getResourceUrl(note.thumbnail.resourceId)}
                              alt=""
                              loading="lazy"
                              className="h-full w-full object-cover"
                            />
                          </div>
                        ) : null}
                        <div className="flex items-start gap-1.5 min-w-0">
                          {isSelecting && (
                            <button
                              type="button"
                              role="checkbox"
                              aria-checked={selected}
                              aria-label={`Select ${itemTitle}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleActivateItem(note.id, { shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey });
                              }}
                              className={cn(
                                "shrink-0 mt-0.5 flex h-4 w-4 items-center justify-center rounded-sm border",
                                selected ? "bg-primary border-primary text-primary-foreground" : "border-muted-foreground/50"
                              )}
                            >
                              {selected && <Check className="h-3 w-3 stroke-[3]" />}
                            </button>
                          )}
                          <h3 className="font-semibold text-xs text-foreground line-clamp-2 flex-1">{itemTitle}</h3>
                          {favoriteNoteIds?.has(note.id) && (
                            <Star className="h-3.5 w-3.5 fill-amber-500 text-amber-500 shrink-0" aria-hidden="true" />
                          )}
                        </div>
                        <p className="text-[11px] text-muted-foreground line-clamp-2">
                          {note.encrypted ? "End-to-end encrypted" : note.preview || "Empty note"}
                        </p>
                      </div>
                      <div className="mt-2 pt-1.5 border-t border-border/40 flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                        <span className="font-mono">
                          {formatRelativeTime(noteUpdatedTime(note) || noteCreatedTime(note))}
                        </span>
                        {note.isTodo && (
                          <span className={cn("font-medium", note.todoCompleted ? "text-success" : "text-warning")}>
                            {note.todoCompleted ? "Done" : "To-do"}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {viewMode === "table" && (
              <div className="overflow-x-auto rounded-lg border border-border">
                <table className="w-full text-left text-xs">
                  <thead className="bg-muted/50 text-muted-foreground font-medium border-b border-border">
                    <tr>
                      {isSelecting && <th className="w-7 px-2 py-2" />}
                      <th className="px-2.5 py-2">Title</th>
                      <th className="px-2 py-2">Type</th>
                      <th className="px-2 py-2 text-right">Updated</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/50">
                    {visibleNotes.map((note) => {
                      const itemTitle = noteDisplayTitle(note);
                      const active = !isSelecting && selectedNoteId === note.id;
                      const selected = isSelecting && selectedIds.has(note.id);
                      return (
                        <tr
                          key={note.id}
                          onClick={(e) => {
                            if (e.ctrlKey || e.metaKey || (isSelecting && e.shiftKey)) e.preventDefault();
                            handleActivateItem(note.id, { shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey });
                          }}
                          className={cn(
                            "cursor-pointer transition-colors",
                            selected ? "bg-primary/10" : active ? "bg-card font-medium" : "hover:bg-muted/40"
                          )}
                        >
                          {isSelecting && (
                            <td className="px-2 py-2">
                              <input
                                type="checkbox"
                                checked={selected}
                                aria-label={`Select ${itemTitle}`}
                                onChange={() => undefined}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleActivateItem(note.id, { shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey });
                                }}
                              />
                            </td>
                          )}
                          <td className="px-2.5 py-2 max-w-[160px]">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleActivateItem(note.id, { shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey });
                              }}
                              className="flex items-center gap-1.5 text-left w-full font-medium text-foreground truncate"
                            >
                              {favoriteNoteIds?.has(note.id) && (
                                <Star className="h-3 w-3 fill-amber-500 text-amber-500 shrink-0" aria-hidden="true" />
                              )}
                              <span className="truncate">{itemTitle}</span>
                            </button>
                          </td>
                          <td className="px-2 py-2 whitespace-nowrap">
                            {note.isTodo ? (
                              <Badge variant="outline" className={cn("text-[10px] px-1.5 py-0", note.todoCompleted ? "text-success border-success/30" : "text-warning border-warning/30")}>
                                {note.todoCompleted ? "Done" : "To-do"}
                              </Badge>
                            ) : (
                              <span className="text-muted-foreground">Note</span>
                            )}
                          </td>
                          <td className="px-2 py-2 text-right font-mono text-[11px] text-muted-foreground whitespace-nowrap">
                            {formatRelativeTime(noteUpdatedTime(note) || noteCreatedTime(note))}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {viewMode === "board" && (
              <div className="space-y-4">
                {boardLanes.map((lane) => (
                  <section key={lane.key} className="rounded-xl border border-border/70 bg-muted/20 p-2.5 space-y-2">
                    <div className="flex items-center justify-between px-1">
                      <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        {lane.label}
                      </h4>
                      <Badge variant="secondary" className="text-[10px] font-mono h-4 px-1.5">
                        {lane.items.length}
                      </Badge>
                    </div>
                    <div className="space-y-1.5">
                      {lane.items.map((note) => {
                        const itemTitle = noteDisplayTitle(note);
                        const active = !isSelecting && selectedNoteId === note.id;
                        const selected = isSelecting && selectedIds.has(note.id);
                        return (
                          <div
                            key={`${lane.key}:${note.id}`}
                            role="button"
                            tabIndex={0}
                            onClick={(e) => {
                              handleActivateItem(note.id, { shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey });
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                handleActivateItem(note.id, { shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey });
                              }
                            }}
                            className={cn(
                              "flex items-start gap-2 rounded-lg border p-2.5 bg-background cursor-pointer transition-colors",
                              selected
                                ? "border-primary bg-primary/10"
                                : active
                                  ? "border-primary"
                                  : "border-border/50 hover:bg-muted/50"
                            )}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1">
                                <span className={cn("text-xs font-medium text-foreground truncate", note.isTodo && note.todoCompleted && "line-through text-muted-foreground")}>
                                  {itemTitle}
                                </span>
                                {favoriteNoteIds?.has(note.id) && (
                                  <Star className="h-3 w-3 fill-amber-500 text-amber-500 shrink-0" aria-hidden="true" />
                                )}
                              </div>
                              {note.preview && !note.encrypted && (
                                <p className="text-[11px] text-muted-foreground truncate mt-0.5">{note.preview}</p>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                ))}
              </div>
            )}

            {visibleCount < filteredAndSortedNotes.length && (
              <div className="pt-2 text-center">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-8 text-xs text-muted-foreground hover:text-foreground"
                  onClick={() => setRenderLimit((prev) => Math.max(prev, visibleCount) + NOTE_LIST_PAGE_SIZE)}
                >
                  Show more ({filteredAndSortedNotes.length - visibleCount} remaining)
                </Button>
              </div>
            )}
          </div>
        )}
      </ScrollArea>

      {/* Sticky Bulk Action Bar */}
      {showBar && (
        <div
          role="region"
          aria-label="Bulk actions"
          className="sticky bottom-0 z-10 shrink-0 border-t border-border bg-card/95 backdrop-blur-xs px-3 py-2.5 shadow-sm"
        >
          <div className="flex items-center justify-between gap-2 mb-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-xs font-semibold text-foreground whitespace-nowrap">
                {selectedCount} selected
              </span>
              {isBulkPending && (
                <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground font-mono truncate">
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden="true" />
                  {bulkProgress && bulkProgress.total > 0
                    ? `${bulkProgress.completed} / ${bulkProgress.total}`
                    : "Working…"}
                </span>
              )}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground shrink-0"
              disabled={isBulkPending}
              onClick={exitSelectionMode}
            >
              Cancel
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Popover
              open={moveOpen}
              onOpenChange={(open) => {
                setMoveOpen(open);
                if (!open) setMoveFilter("");
              }}
            >
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={isBulkPending}
                  className="h-8 gap-1.5 px-2.5 text-xs flex-1 min-w-[5.25rem]"
                >
                  <FolderInput className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  Move to…
                </Button>
              </PopoverTrigger>
              <PopoverContent
                side="top"
                align="start"
                sideOffset={8}
                collisionPadding={12}
                onCloseAutoFocus={(e) => {
                  if (document.activeElement?.closest("[role='dialog']")) {
                    e.preventDefault();
                  }
                }}
                className="w-72 max-w-[calc(100vw-1.5rem)] p-3"
              >
                <p className="mb-2 text-xs font-medium text-muted-foreground">
                  Move {selectedCount} {selectedCount === 1 ? "note" : "notes"} to
                </p>
                <NotebookPicker
                  notebooks={notebooks}
                  currentId={uniformCurrentNotebookId}
                  filter={moveFilter}
                  onFilterChange={setMoveFilter}
                  autoFocusFilter
                  listClassName="max-h-52"
                  disabled={isBulkPending}
                  onSelect={(notebookId, notebookTitle) => {
                    setMoveOpen(false);
                    setMoveFilter("");
                    onBulkMove?.(selectedNotes, notebookId, notebookTitle);
                  }}
                />
              </PopoverContent>
            </Popover>

            {canBulkTag && (
              <Popover
                open={tagOpen}
                onOpenChange={(open) => {
                  setTagOpen(open);
                  if (!open) setTagValue("");
                }}
              >
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={isBulkPending}
                    className="h-8 gap-1.5 px-2.5 text-xs flex-1 min-w-[5.25rem]"
                  >
                    <TagIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    Add tag…
                  </Button>
                </PopoverTrigger>
                <PopoverContent
                  side="top"
                  align="center"
                  sideOffset={8}
                  collisionPadding={12}
                  onCloseAutoFocus={(e) => {
                    if (document.activeElement?.closest("[role='dialog']")) {
                      e.preventDefault();
                    }
                  }}
                  className="w-72 max-w-[calc(100vw-1.5rem)] p-3"
                >
                  <p className="mb-2 text-xs font-medium text-muted-foreground">
                    Add tag to {selectedCount} {selectedCount === 1 ? "note" : "notes"}
                  </p>
                  <div className="flex items-start gap-1.5">
                    <div className="flex-1 min-w-0">
                      <TagAutocompleteInput
                        excludeTagIds={commonTagIds}
                        value={tagValue}
                        onValueChange={setTagValue}
                        onSubmit={submitTag}
                        onCancel={() => {
                          setTagOpen(false);
                          setTagValue("");
                        }}
                        isPending={isBulkPending}
                        inlineList
                        autoFocus
                        inputClassName="h-8 w-full rounded-md border-input px-2.5 text-sm"
                      />
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      className="h-8 px-2.5 text-xs shrink-0"
                      disabled={isBulkPending || !tagValue.trim()}
                      onClick={() => submitTag(tagValue)}
                    >
                      Add
                    </Button>
                  </div>
                </PopoverContent>
              </Popover>
            )}

            {canAutoOrganize && onAutoOrganize && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isBulkPending}
                onClick={() => onAutoOrganize(selectedNotes, uniformCurrentNotebookId)}
                className="h-8 gap-1.5 px-2.5 text-xs flex-1 min-w-[6.75rem]"
              >
                <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                Auto-organize
              </Button>
            )}
            {canAutoOrganize && onAutoRetitle && (
              <Button type="button" variant="outline" size="sm" disabled={isBulkPending} onClick={() => onAutoRetitle(selectedNotes, uniformCurrentNotebookId)} className="h-8 gap-1.5 px-2.5 text-xs flex-1 min-w-[6.75rem]">
                <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                Auto-retitle
              </Button>
            )}

            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isBulkPending}
              onClick={() => onBulkTrash?.(selectedNotes)}
              className="h-8 gap-1.5 px-2.5 text-xs text-destructive border-destructive/30 hover:bg-destructive/10 hover:text-destructive flex-1 min-w-[6.5rem]"
            >
              <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              Move to trash
            </Button>
          </div>

          {canAutoOrganize && onAutoRetitle && (
            <TitleDetailControl
              value={titleDetail}
              onChange={setTitleDetail}
              disabled={isBulkPending}
              compact
              className="mt-2 pt-2 border-t border-border/60"
            />
          )}
        </div>
      )}
      <FileDropOverlay compact />
    </div>
  );
}
