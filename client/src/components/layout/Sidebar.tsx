import { useNotebooks } from "@/hooks/use-notebooks";
import { useTags } from "@/hooks/use-tags";
import {
  useDeleteSavedSearch,
  usePreferences,
  useToggleFavoriteNote,
  useToggleFavoriteNotebook,
} from "@/hooks/use-preferences";
import { useId, useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { NotebookTree, NotebookAction } from "@/components/notebooks/NotebookTree";
import { MoveNotebookDialog } from "@/components/notebooks/MoveNotebookDialog";
import { ConfirmDialog, PromptDialog } from "@/components/common/Dialogs";
import {
  useCreateNotebook,
  useDeleteNotebook,
  useDeleteTag,
  useRenameTag,
  useUpdateNotebook,
} from "@/hooks/use-mutations";
import { TagListItem } from "@/components/tags/TagListItem";
import { countNotebookContents, findNotebookById, notebookContentsLabel } from "@/lib/notebooks";
import { Notebook, Tag } from "@/lib/types";
import { noteDisplayTitle } from "@/lib/format";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import {
  BookOpen,
  Bookmark,
  Bot,
  CheckSquare,
  ChevronRight,
  Clock,
  FileText,
  Files,
  Folder,
  FolderTree,
  GitCompareArrows,
  Globe,
  Hash,
  Home,
  Plus,
  ScanSearch,
  Search,
  Sparkles,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { QueryError } from "@/components/common/QueryError";
import { MOBILE_SEARCH_INPUT_ID, SEARCH_SYNTAX_HINT, TAGS_EXPANDED_STORAGE_KEY } from "@/lib/ui-constants";
import { ConnectionStatus } from "./ConnectionStatus";
import { StaleDataHint } from "@/components/common/QueryError";

const tagsExpandedListeners = new Set<() => void>();

function loadTagsExpanded(): boolean {
  try {
    return localStorage.getItem(TAGS_EXPANDED_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function saveTagsExpanded(expanded: boolean) {
  try {
    localStorage.setItem(TAGS_EXPANDED_STORAGE_KEY, String(expanded));
  } catch {
    // storage unavailable
  }
  tagsExpandedListeners.forEach((cb) => cb());
}

export type SidebarView =
  | "home"
  | "notes"
  | "recent"
  | "tasks"
  | "conflicts"
  | "trash"
  | "organize"
  | "hygiene"
  | "clip";

interface SidebarProps {
  selectedNotebookId?: string | null;
  /** Notebook containing the currently open note, so its ancestors stay expanded */
  openNoteNotebookId?: string | null;
  selectedTagId?: string | null;
  activeView?: SidebarView;
  isAllNotesSelected?: boolean;
  isTrashSelected?: boolean;
  isConflictsSelected?: boolean;
  isOrganizeSelected?: boolean;
  /** Conflict copies Joplin kept after sync conflicts; the Conflicts entry shows only when there are any */
  conflictCount?: number;
  organizeJobCount?: number;
  runningOrganizeJob?: boolean;
  aiEnabled?: boolean;
  onSelectAllNotes: () => void;
  onSelectTrash: () => void;
  onSelectConflicts?: () => void;
  onSelectOrganize?: () => void;
  onSelectNotebook: (id: string) => void;
  onSelectTag: (id: string) => void;
  onOpenNote?: (noteId: string) => void;
  onApplySavedSearch?: (query: string) => void;
  onOpenAskAi?: () => void;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  onCloseMobile?: () => void;
  className?: string;
  /** The account can't be written: no notebook or tag actions */
  readOnly?: boolean;
}

export function Sidebar({
  selectedNotebookId,
  openNoteNotebookId,
  selectedTagId,
  activeView,
  isAllNotesSelected,
  isTrashSelected,
  isConflictsSelected,
  isOrganizeSelected,
  conflictCount = 0,
  organizeJobCount = 0,
  runningOrganizeJob = false,
  aiEnabled = false,
  onSelectAllNotes,
  onSelectTrash,
  onSelectConflicts,
  onSelectOrganize,
  onSelectNotebook,
  onSelectTag,
  onOpenNote,
  onApplySavedSearch,
  onOpenAskAi,
  searchQuery,
  onSearchChange,
  onCloseMobile,
  className,
  readOnly = false,
}: SidebarProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const notebooksQuery = useNotebooks();
  const tagsQuery = useTags();
  const preferencesQuery = usePreferences();
  const { data: notebooks, isLoading: isLoadingNotebooks } = notebooksQuery;
  const { data: tags, isLoading: isLoadingTags } = tagsQuery;
  const preferences = preferencesQuery.data;
  const createNotebook = useCreateNotebook();
  const updateNotebook = useUpdateNotebook();
  const deleteNotebook = useDeleteNotebook();
  const renameTag = useRenameTag();
  const deleteTag = useDeleteTag();
  const toggleFavoriteNote = useToggleFavoriteNote();
  const toggleFavoriteNotebook = useToggleFavoriteNotebook();
  const deleteSavedSearch = useDeleteSavedSearch();
  const tagsContentId = useId();
  const shortcutsContentId = useId();
  const [shortcutsExpanded, setShortcutsExpanded] = useState(true);
  const [persistedTagsExpanded, setPersistedTagsExpanded] = useState<boolean>(loadTagsExpanded);
  const [prevSelectedTagId, setPrevSelectedTagId] = useState<string | null | undefined>(selectedTagId);
  const [tagCollapsedInSession, setTagCollapsedInSession] = useState(false);
  if (prevSelectedTagId !== selectedTagId) {
    setPrevSelectedTagId(selectedTagId);
    if (tagCollapsedInSession) setTagCollapsedInSession(false);
  }

  useEffect(() => {
    const sync = () => setPersistedTagsExpanded(loadTagsExpanded());
    const onStorage = (e: StorageEvent) => {
      if (e.key === TAGS_EXPANDED_STORAGE_KEY || e.key === null) sync();
    };
    tagsExpandedListeners.add(sync);
    window.addEventListener("storage", onStorage);
    return () => {
      tagsExpandedListeners.delete(sync);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const favoriteNoteList = preferences?.favoriteNotes ?? [];
  const favoriteNotebookList = preferences?.favoriteNotebooks ?? [];
  const savedSearches = preferences?.savedSearches ?? [];
  const hasShortcuts = favoriteNoteList.length > 0 || favoriteNotebookList.length > 0 || savedSearches.length > 0;
  const favoriteNotebookIds = useMemo(
    () => new Set(preferences?.favoriteNotebookIds ?? []),
    [preferences?.favoriteNotebookIds]
  );

  const handleToggleFavoriteNotebook = (notebook: Notebook) => {
    const favorited = favoriteNotebookIds.has(notebook.id);
    toggleFavoriteNotebook.mutate(
      { id: notebook.id, favorited },
      {
        onSuccess: () =>
          toast.success(
            favorited
              ? `Removed "${notebook.title}" from shortcuts`
              : `Pinned "${notebook.title}" to shortcuts`
          ),
        onError: (err) => toast.error("Could not update shortcuts", { description: err.message }),
      }
    );
  };

  const isHomeSelected = activeView === "home" || location.pathname === "/home";
  const isRecentSelected = activeView === "recent" || location.pathname.startsWith("/recent");
  const isTasksSelected = activeView === "tasks" || location.pathname.startsWith("/tasks");
  const isHygieneSelected = activeView === "hygiene" || location.pathname.startsWith("/hygiene");
  const isClipSelected = activeView === "clip" || location.pathname.startsWith("/clip");

  const isTagsExpanded = persistedTagsExpanded || (Boolean(selectedTagId) && !tagCollapsedInSession);

  const handleToggleTags = () => {
    if (isTagsExpanded) {
      saveTagsExpanded(false);
      setPersistedTagsExpanded(false);
      setTagCollapsedInSession(Boolean(selectedTagId));
      return;
    }
    saveTagsExpanded(true);
    setPersistedTagsExpanded(true);
    setTagCollapsedInSession(false);
  };

  // Which notebook dialog is open: create (optionally under a parent), rename, or delete
  const [dialog, setDialog] = useState<
    | { kind: "create"; parent: Notebook | null }
    | { kind: "rename"; notebook: Notebook }
    | { kind: "move"; notebook: Notebook }
    | { kind: "delete"; notebook: Notebook }
    | { kind: "rename-tag"; tag: Tag }
    | { kind: "delete-tag"; tag: Tag }
    | null
  >(null);

  const handleNotebookAction = (action: NotebookAction, notebook: Notebook) => {
    if (action === "create-child") setDialog({ kind: "create", parent: notebook });
    else if (action === "rename") setDialog({ kind: "rename", notebook });
    else if (action === "move") setDialog({ kind: "move", notebook });
    else setDialog({ kind: "delete", notebook });
  };

  const handleMove = (parentId: string) => {
    if (dialog?.kind !== "move") return;
    const target = dialog.notebook;
    const destination = parentId ? findNotebookById(notebooks, parentId)?.title : null;
    updateNotebook.mutate(
      { id: target.id, changes: { parentId } },
      {
        onSuccess: () => {
          setDialog(null);
          toast.success(destination ? `Moved "${target.title}" to "${destination}"` : `Moved "${target.title}" to the top level`);
        },
        onError: (err) => toast.error("Could not move notebook", { description: err.message }),
      }
    );
  };

  const handleCreate = (title: string) => {
    if (dialog?.kind !== "create") return;
    createNotebook.mutate(
      { title, parentId: dialog.parent?.id },
      {
        onSuccess: (nb) => {
          setDialog(null);
          onSelectNotebook(nb.id);
        },
        onError: (err) => toast.error("Could not create notebook", { description: err.message }),
      }
    );
  };

  const handleRename = (title: string) => {
    if (dialog?.kind !== "rename") return;
    updateNotebook.mutate(
      { id: dialog.notebook.id, changes: { title } },
      {
        onSuccess: () => setDialog(null),
        onError: (err) => toast.error("Could not rename notebook", { description: err.message }),
      }
    );
  };

  const handleDelete = () => {
    if (dialog?.kind !== "delete") return;
    const target = dialog.notebook;
    deleteNotebook.mutate(target.id, {
      onSuccess: () => {
        setDialog(null);
        toast.success(`"${target.title}" moved to trash`);
        // Leave the notebook view if the selected notebook was (inside) the deleted one
        if (selectedNotebookId && findNotebookById([target], selectedNotebookId)) onSelectAllNotes();
      },
      onError: (err) => toast.error("Could not delete notebook", { description: err.message }),
    });
  };

  const handleRenameTag = (title: string) => {
    if (dialog?.kind !== "rename-tag") return;
    renameTag.mutate(
      { id: dialog.tag.id, title },
      {
        onSuccess: () => setDialog(null),
        onError: (err) => toast.error("Could not rename tag", { description: err.message }),
      }
    );
  };

  const handleDeleteTag = () => {
    if (dialog?.kind !== "delete-tag") return;
    const target = dialog.tag;
    deleteTag.mutate(target.id, {
      onSuccess: () => {
        setDialog(null);
        toast.success(`Tag "${target.title}" deleted`);
        if (selectedTagId === target.id) onSelectAllNotes();
      },
      onError: (err) => toast.error("Could not delete tag", { description: err.message }),
    });
  };

  /** Same wording and counting as the trash list, so the numbers match after trashing */
  const contentsOf = (nb: Notebook) => {
    const { notes, notebooks } = countNotebookContents(nb);
    return notebookContentsLabel(notes, notebooks);
  };

  return (
    <aside
      className={cn(
        "flex flex-col h-full w-full bg-sidebar text-sidebar-foreground border-r border-sidebar-border select-none",
        className
      )}
    >
      {/* Brand & App Logo */}
      {/* Same height and line as the header, so the line runs through both columns */}
      <div className="flex items-center justify-between h-14 shrink-0 px-4 border-b border-sidebar-border">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/15 text-primary border border-primary/25">
            <BookOpen className="h-4 w-4" />
          </div>
          <h1 className="text-sm font-bold text-foreground tracking-tight">
            Joplin Web
          </h1>
        </div>

        {onCloseMobile && (
          <Button
            variant="ghost"
            size="icon"
            onClick={onCloseMobile}
            className="md:hidden h-8 w-8 text-muted-foreground hover:text-foreground"
            aria-label="Close menu"
          >
            <X className="h-4 w-4" />
          </Button>
        )}
      </div>

      {/* Search Input Bar: only in the mobile slide-out menu; on desktop the header holds the search field */}
      {onCloseMobile && (
        <div className="p-3 border-b border-sidebar-border">
          <div className="relative">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              id={MOBILE_SEARCH_INPUT_ID}
              type="search"
              placeholder="Search notes..."
              title={SEARCH_SYNTAX_HINT}
              aria-label="Search notes"
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                // Outside the note list (no onApplySavedSearch), open the results there as saved searches do
                const q = searchQuery.trim();
                if (!onApplySavedSearch && q) navigate(`/notes?q=${encodeURIComponent(q)}`);
                // Close the menu so the results are visible
                onCloseMobile();
              }}
              enterKeyHint="search"
              className="h-8 pl-8 pr-7 text-xs bg-background/60 border-sidebar-border focus-visible:ring-primary/60 [&::-webkit-search-cancel-button]:hidden"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => onSearchChange("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded text-muted-foreground hover:text-foreground"
                aria-label="Clear search text"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Navigable Sidebar Items */}
      <ScrollArea className="flex-1 px-3 py-2">
        <div className="space-y-5">
          {((notebooksQuery.isError && notebooks) || (tagsQuery.isError && tags)) && (
            <StaleDataHint
              className="px-2"
              onRetry={() => {
                if (notebooksQuery.isError) void notebooksQuery.refetch();
                if (tagsQuery.isError) void tagsQuery.refetch();
              }}
              isRetrying={notebooksQuery.isFetching || tagsQuery.isFetching}
            />
          )}
          {/* Main Views */}
          <div className="space-y-1">
            <button
              type="button"
              onClick={() => {
                navigate("/home");
                onCloseMobile?.();
              }}
              aria-current={isHomeSelected ? "page" : undefined}
              className={cn(
                "w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-sm transition-all duration-150 font-medium",
                isHomeSelected
                  ? "bg-sidebar-accent text-sidebar-accent-foreground"
                  : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
              )}
            >
              <div className="flex items-center gap-2">
                <Home className="h-4 w-4" />
                <span>Home</span>
              </div>
            </button>

            <button
              type="button"
              onClick={onSelectAllNotes}
              aria-current={isAllNotesSelected ? "page" : undefined}
              className={cn(
                "w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-sm transition-all duration-150 font-medium",
                isAllNotesSelected
                  ? "bg-sidebar-accent text-sidebar-accent-foreground"
                  : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
              )}
            >
              <div className="flex items-center gap-2">
                <Files className="h-4 w-4" />
                <span>All Notes</span>
              </div>
            </button>

            <button
              type="button"
              onClick={() => {
                navigate("/recent");
                onCloseMobile?.();
              }}
              aria-current={isRecentSelected ? "page" : undefined}
              className={cn(
                "w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-sm transition-all duration-150 font-medium",
                isRecentSelected
                  ? "bg-sidebar-accent text-sidebar-accent-foreground"
                  : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
              )}
            >
              <div className="flex items-center gap-2">
                <Clock className="h-4 w-4" />
                <span>Recent</span>
              </div>
            </button>

            <button
              type="button"
              onClick={() => {
                navigate("/tasks");
                onCloseMobile?.();
              }}
              aria-current={isTasksSelected ? "page" : undefined}
              className={cn(
                "w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-sm transition-all duration-150 font-medium",
                isTasksSelected
                  ? "bg-sidebar-accent text-sidebar-accent-foreground"
                  : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
              )}
            >
              <div className="flex items-center gap-2">
                <CheckSquare className="h-4 w-4" />
                <span>Tasks</span>
              </div>
            </button>

            {/* Like Joplin desktop's Conflicts folder: only there while there are conflicts (or it is open) */}
            {onSelectConflicts && (conflictCount > 0 || isConflictsSelected) && (
              <button
                type="button"
                onClick={onSelectConflicts}
                aria-current={isConflictsSelected ? "page" : undefined}
                className={cn(
                  "w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-sm transition-all duration-150 font-medium",
                  isConflictsSelected
                    ? "bg-sidebar-accent text-sidebar-accent-foreground"
                    : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
                )}
              >
                <div className="flex items-center gap-2">
                  <GitCompareArrows className="h-4 w-4 text-warning" />
                  <span>Conflicts</span>
                </div>
                {conflictCount > 0 && (
                  <span
                    className="text-[10px] font-mono text-warning"
                    aria-label={`${conflictCount} conflict${conflictCount === 1 ? "" : "s"}`}
                  >
                    {conflictCount}
                  </span>
                )}
              </button>
            )}

            <button
              type="button"
              onClick={onSelectTrash}
              aria-current={isTrashSelected ? "page" : undefined}
              className={cn(
                "w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-sm transition-all duration-150 font-medium",
                isTrashSelected
                  ? "bg-sidebar-accent text-sidebar-accent-foreground"
                  : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
              )}
            >
              <div className="flex items-center gap-2">
                <Trash2 className={cn("h-4 w-4", isTrashSelected && "text-destructive")} />
                <span>Trash</span>
              </div>
            </button>

            {onSelectOrganize && (organizeJobCount > 0 || isOrganizeSelected) && (
              <button
                type="button"
                onClick={onSelectOrganize}
                aria-current={isOrganizeSelected ? "page" : undefined}
                className={cn(
                  "w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-sm transition-all duration-150 font-medium",
                  isOrganizeSelected
                    ? "bg-sidebar-accent text-sidebar-accent-foreground"
                    : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
                )}
              >
                <div className="flex items-center gap-2">
                  <Sparkles className={cn("h-4 w-4 text-primary", runningOrganizeJob && "animate-pulse")} />
                  <span>Auto-organize</span>
                </div>
                {organizeJobCount > 0 && (
                  <span
                    className={cn(
                      "text-[10px] font-mono",
                      runningOrganizeJob ? "text-primary font-semibold" : "text-muted-foreground"
                    )}
                    aria-label={`${organizeJobCount} organize ${organizeJobCount === 1 ? "job" : "jobs"}`}
                  >
                    {organizeJobCount}
                  </span>
                )}
              </button>
            )}

            <button
              type="button"
              onClick={() => {
                navigate("/hygiene");
                onCloseMobile?.();
              }}
              aria-current={isHygieneSelected ? "page" : undefined}
              className={cn(
                "w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-sm transition-all duration-150 font-medium",
                isHygieneSelected
                  ? "bg-sidebar-accent text-sidebar-accent-foreground"
                  : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
              )}
            >
              <div className="flex items-center gap-2">
                <ScanSearch className="h-4 w-4" />
                <span>Hygiene</span>
              </div>
            </button>

            <button
              type="button"
              onClick={() => {
                navigate("/clip");
                onCloseMobile?.();
              }}
              aria-current={isClipSelected ? "page" : undefined}
              className={cn(
                "w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-sm transition-all duration-150 font-medium",
                isClipSelected
                  ? "bg-sidebar-accent text-sidebar-accent-foreground"
                  : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
              )}
            >
              <div className="flex items-center gap-2">
                <Globe className="h-4 w-4" />
                <span>Clip &amp; Import</span>
              </div>
            </button>

            {aiEnabled && onOpenAskAi && (
              <button
                type="button"
                onClick={() => {
                  onOpenAskAi();
                  onCloseMobile?.();
                }}
                className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-sm transition-all duration-150 font-medium text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
              >
                <div className="flex items-center gap-2">
                  <Bot className="h-4 w-4 text-primary" />
                  <span>Ask AI</span>
                </div>
              </button>
            )}
          </div>

          {/* Shortcuts Section (hidden when empty) */}
          {hasShortcuts && (
            <div className="space-y-1.5">
              <button
                type="button"
                onClick={() => setShortcutsExpanded((prev) => !prev)}
                aria-expanded={shortcutsExpanded}
                aria-controls={shortcutsContentId}
                className="w-full flex items-center justify-between pl-2 pr-2.5 py-0.5 rounded-md text-[11px] font-semibold text-muted-foreground uppercase tracking-wider hover:text-foreground hover:bg-sidebar-accent/60 transition-colors outline-hidden focus-visible:ring-1 focus-visible:ring-sidebar-ring"
              >
                <span className="flex items-center gap-1.5">
                  <ChevronRight
                    className={cn(
                      "h-3 w-3 shrink-0 transition-transform duration-200",
                      shortcutsExpanded && "rotate-90"
                    )}
                    aria-hidden="true"
                  />
                  <Star className="h-3 w-3 shrink-0 text-amber-500" aria-hidden="true" />
                  <span>Shortcuts</span>
                </span>
              </button>

              {shortcutsExpanded && (
                <div id={shortcutsContentId} className="space-y-0.5">
                  {favoriteNoteList.map((note) => {
                    const label = noteDisplayTitle(note);
                    return (
                      <div key={`fav-note-${note.id}`} className="group flex items-center gap-1 rounded-lg px-2 py-1 text-sm text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground">
                        <button
                          type="button"
                          onClick={() => {
                            if (note.isTodo) navigate(`/tasks/${note.id}`);
                            else if (onOpenNote) onOpenNote(note.id);
                            else navigate(`/notes/${note.id}`);
                            onCloseMobile?.();
                          }}
                          className="flex flex-1 items-center gap-2 min-w-0 text-left"
                        >
                          <FileText className="h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden="true" />
                          <span className="truncate">{label}</span>
                        </button>
                        {!readOnly && (
                          <button
                            type="button"
                            onClick={() => toggleFavoriteNote.mutate({ id: note.id, favorited: true })}
                            aria-label={`Remove shortcut for ${label}`}
                            className="p-0.5 rounded text-muted-foreground hover:text-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    );
                  })}

                  {favoriteNotebookList.map((nb) => (
                    <div key={`fav-nb-${nb.id}`} className="group flex items-center gap-1 rounded-lg px-2 py-1 text-sm text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground">
                      <button
                        type="button"
                        onClick={() => {
                          onSelectNotebook(nb.id);
                          onCloseMobile?.();
                        }}
                        className="flex flex-1 items-center gap-2 min-w-0 text-left"
                      >
                        <Folder className="h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden="true" />
                        <span className="truncate">{nb.title || "Untitled Folder"}</span>
                      </button>
                      {!readOnly && (
                        <button
                          type="button"
                          onClick={() => toggleFavoriteNotebook.mutate({ id: nb.id, favorited: true })}
                          aria-label={`Remove shortcut for notebook ${nb.title}`}
                          className="p-0.5 rounded text-muted-foreground hover:text-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  ))}

                  {savedSearches.map((saved) => (
                    <div key={`saved-${saved.id}`} className="group flex items-center gap-1 rounded-lg px-2 py-1 text-sm text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground">
                      <button
                        type="button"
                        onClick={() => {
                          if (onApplySavedSearch) {
                            onApplySavedSearch(saved.query);
                          } else {
                            navigate(`/notes?q=${encodeURIComponent(saved.query)}`);
                            onSearchChange(saved.query);
                          }
                          onCloseMobile?.();
                        }}
                        title={saved.query}
                        className="flex flex-1 items-center gap-2 min-w-0 text-left"
                      >
                        <Bookmark className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                        <span className="truncate">{saved.name}</span>
                      </button>
                      {!readOnly && (
                        <button
                          type="button"
                          onClick={() => deleteSavedSearch.mutate(saved.id)}
                          aria-label={`Remove saved search ${saved.name}`}
                          className="p-0.5 rounded text-muted-foreground hover:text-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Notebooks Section */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between px-2 text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
              <span className="flex items-center gap-1.5">
                <FolderTree className="h-3 w-3" />
                Notebooks
              </span>
              {!readOnly && (
                <button
                  type="button"
                  onClick={() => setDialog({ kind: "create", parent: null })}
                  className="p-0.5 rounded text-muted-foreground hover:text-foreground hover:bg-sidebar-accent"
                  aria-label="New notebook"
                  title="New notebook"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {isLoadingNotebooks ? (
              <div className="space-y-2 px-2 py-1">
                <Skeleton className="h-4 w-3/4" />
                <Skeleton className="h-4 w-5/6" />
                <Skeleton className="h-4 w-2/3" />
              </div>
            ) : notebooksQuery.isError && !notebooks ? (
              <QueryError
                compact
                message="Couldn't load notebooks"
                onRetry={() => void notebooksQuery.refetch()}
                isRetrying={notebooksQuery.isFetching}
              />
            ) : (
              <NotebookTree
                notebooks={notebooks || []}
                selectedNotebookId={selectedNotebookId}
                openNoteNotebookId={openNoteNotebookId}
                favoriteNotebookIds={favoriteNotebookIds}
                onSelectNotebook={onSelectNotebook}
                onNotebookAction={readOnly ? undefined : handleNotebookAction}
                onToggleFavoriteNotebook={readOnly ? undefined : handleToggleFavoriteNotebook}
              />
            )}
          </div>

          {/* Tags Section */}
          <div className="space-y-1.5 pt-2">
            <button
              type="button"
              onClick={handleToggleTags}
              aria-expanded={isTagsExpanded}
              aria-controls={tagsContentId}
              className="w-full flex items-center justify-between pl-2 pr-2.5 py-0.5 rounded-md text-[11px] font-semibold text-muted-foreground uppercase tracking-wider hover:text-foreground hover:bg-sidebar-accent/60 transition-colors outline-hidden focus-visible:ring-1 focus-visible:ring-sidebar-ring"
            >
              <span className="flex items-center gap-1.5">
                <ChevronRight
                  className={cn(
                    "h-3 w-3 shrink-0 transition-transform duration-200",
                    isTagsExpanded && "rotate-90"
                  )}
                  aria-hidden="true"
                />
                <Hash className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>Tags</span>
                {tags && tags.length > 0 && (
                  <span className="sr-only">
                    , {tags.length} {tags.length === 1 ? "tag" : "tags"}
                  </span>
                )}
              </span>
              {tags && tags.length > 0 && (
                <span aria-hidden="true" className="text-[10px] text-muted-foreground font-mono shrink-0">
                  {tags.length}
                </span>
              )}
            </button>

            {isTagsExpanded && (
              <div id={tagsContentId}>
                {isLoadingTags ? (
                  <div className="space-y-2 px-2 py-1">
                    <Skeleton className="h-4 w-1/2" />
                    <Skeleton className="h-4 w-2/3" />
                  </div>
                ) : tagsQuery.isError && !tags ? (
                  <QueryError
                    compact
                    message="Couldn't load tags"
                    onRetry={() => void tagsQuery.refetch()}
                    isRetrying={tagsQuery.isFetching}
                  />
                ) : !tags || tags.length === 0 ? (
                  <div className="px-2 py-1 text-xs text-muted-foreground italic">
                    No tags
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    {tags.map((tag) => (
                      <TagListItem
                        key={tag.id}
                        tag={tag}
                        isSelected={selectedTagId === tag.id}
                        onSelect={() => onSelectTag(tag.id)}
                        onRename={readOnly ? undefined : () => setDialog({ kind: "rename-tag", tag })}
                        onDelete={readOnly ? undefined : () => setDialog({ kind: "delete-tag", tag })}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </ScrollArea>

      <ConnectionStatus />

      <PromptDialog
        open={dialog?.kind === "create"}
        onOpenChange={(open) => !open && setDialog(null)}
        title={dialog?.kind === "create" && dialog.parent ? `New notebook in "${dialog.parent.title}"` : "New notebook"}
        placeholder="Notebook name"
        confirmLabel="Create"
        isPending={createNotebook.isPending}
        onSubmit={handleCreate}
      />
      <PromptDialog
        open={dialog?.kind === "rename"}
        onOpenChange={(open) => !open && setDialog(null)}
        title="Rename notebook"
        initialValue={dialog?.kind === "rename" ? dialog.notebook.title : ""}
        confirmLabel="Rename"
        isPending={updateNotebook.isPending}
        onSubmit={handleRename}
      />
      <MoveNotebookDialog
        notebook={dialog?.kind === "move" ? dialog.notebook : null}
        notebooks={notebooks || []}
        isPending={updateNotebook.isPending}
        onOpenChange={(open) => !open && setDialog(null)}
        onMove={handleMove}
      />
      <ConfirmDialog
        open={dialog?.kind === "delete"}
        onOpenChange={(open) => !open && setDialog(null)}
        title="Move notebook to trash?"
        description={
          dialog?.kind === "delete"
            ? `"${dialog.notebook.title}" and everything in it (${contentsOf(dialog.notebook)}) will be moved to the trash. You can restore it from the trash.`
            : undefined
        }
        confirmLabel="Move to trash"
        destructive
        isPending={deleteNotebook.isPending}
        onConfirm={handleDelete}
      />
      <PromptDialog
        open={dialog?.kind === "rename-tag"}
        onOpenChange={(open) => !open && setDialog(null)}
        title="Rename tag"
        initialValue={dialog?.kind === "rename-tag" ? dialog.tag.title : ""}
        confirmLabel="Rename"
        isPending={renameTag.isPending}
        onSubmit={handleRenameTag}
      />
      <ConfirmDialog
        open={dialog?.kind === "delete-tag"}
        onOpenChange={(open) => !open && setDialog(null)}
        title="Delete tag?"
        description={
          dialog?.kind === "delete-tag"
            ? `"${dialog.tag.title}" will be removed from ${dialog.tag.noteCount} note${dialog.tag.noteCount === 1 ? "" : "s"}. The notes themselves are not changed.`
            : undefined
        }
        confirmLabel="Delete tag"
        destructive
        isPending={deleteTag.isPending}
        onConfirm={handleDeleteTag}
      />
    </aside>
  );
}
