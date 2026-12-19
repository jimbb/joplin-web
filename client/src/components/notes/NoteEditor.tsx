import { lazy, Suspense, useCallback, useDeferredValue, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronDown,
  Circle,
  Columns2,
  Eye,
  FileCode,
  Loader2,
  Lock,
  Mic,
  Paperclip,
  PencilLine,
  Sparkles,
  Type,
} from "lucide-react";
import { MARKUP_HTML, Note, TitleDetail } from "@/lib/types";
import { ApiError, getConflictNote, isReadOnlyError } from "@/lib/api";
import { invalidateLists } from "@/hooks/use-mutations";
import { useNoteSaver } from "@/hooks/use-note-saver";
import { setTaskChecked } from "@/lib/tasks";
import { MarkdownEditor, MarkdownEditorHandle, UPLOAD_PLACEHOLDER } from "./MarkdownEditor";
import { ErrorBoundary } from "@/components/common/ErrorBoundary";
import type { RichEditorHandle } from "./RichEditor";
import { VoiceNoteModal } from "./VoiceNoteModal";
import { TagEditor } from "@/components/tags/TagEditor";
import { MarkdownRenderer } from "@/components/common/MarkdownRenderer";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { TITLE_DETAIL_LABELS, TITLE_DETAIL_OPTIONS, useTitleDetail } from "@/components/organize/TitleDetailControl";
import { cn } from "@/lib/utils";
import { useIsMobile } from "@/hooks/use-mobile";
import { getConnectionSnapshot, isTemporaryFailure, setNoteUnsaved } from "@/lib/connection";
import { createRetryScheduler, RetryScheduler } from "@/lib/retry";
import { clearDraft, saveDraft, StoredDraft } from "@/lib/drafts";
import { asSentence } from "@/lib/format";
import { suggestNoteTitle } from "@/lib/api";
import { useOrganizeStatus } from "@/hooks/use-organize";
import { useRegisterEditorDropZone } from "@/components/layout/FileDropZone";

const AUTOSAVE_DELAY_MS = 1500;
const MODE_STORAGE_KEY = "joplin-editor-mode";

const lazyRichEditor = () => lazy(() => import("./RichEditor").then((m) => ({ default: m.RichEditor })));
let RichEditor = lazyRichEditor();

type EditorMode = "rich" | "edit" | "split" | "preview";
type UploadSource = "markdown" | "rich";
type SaveStatus = "saved" | "dirty" | "saving" | "error" | "conflict";

interface Draft {
  title: string;
  body: string;
}

function sameDraft(a: Draft, b: Draft) {
  return a.title === b.title && a.body === b.body;
}

function loadMode(): EditorMode {
  try {
    const stored = localStorage.getItem(MODE_STORAGE_KEY);
    if (stored === "rich" || stored === "edit" || stored === "split" || stored === "preview") return stored;
  } catch {
    // storage unavailable
  }
  return "split";
}

interface NoteEditorProps {
  note: Note;
  readOnly?: boolean;
  /** Focus the title instead of the body (used for freshly created notes) */
  focusTitle?: boolean;
  /** Start from a draft restored from this device instead of the server text */
  initialDraft?: StoredDraft | null;
  /** Called after the note is saved to the server */
  onSaved?: (saved: Note) => void;
  onDone: () => void;
}

const isSessionExpired = (err: unknown) => err instanceof ApiError && err.status === 401;

const stripUploadPlaceholders = (body: string) =>
  body.replace(new RegExp(`${UPLOAD_PLACEHOLDER.source}\\n?`, "g"), "");

const escapeVoiceHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * Markdown note editor with debounced autosave, Ctrl+S, and conflict detection.
 * Initialised once from `note`; later updates to the prop are ignored so typing is never reset.
 * Unsaved text is mirrored to localStorage (see lib/drafts) until the server has it.
 */
export function NoteEditor({ note, readOnly = false, focusTitle = false, initialDraft = null, onSaved, onDone }: NoteEditorProps) {
  const onSavedRef = useRef(onSaved);
  useEffect(() => {
    onSavedRef.current = onSaved;
  }, [onSaved]);
  const queryClient = useQueryClient();
  // Split view needs the width of the lg breakpoint; below it (phones, three panes on tablets) it acts as Edit
  const noRoomForSplit = useIsMobile(1024);
  const [draft, setDraft] = useState<Draft>(
    initialDraft ? { title: initialDraft.title, body: initialDraft.body } : { title: note.title, body: note.body }
  );
  // Preview-only would leave nothing to type into for an empty note, so start in split view then
  const [mode, setMode] = useState<EditorMode>(() => {
    const stored = loadMode();
    return stored === "preview" && !note.body.trim() ? "split" : stored;
  });
  const [status, setStatus] = useState<SaveStatus>(initialDraft ? "dirty" : "saved");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // The last save was refused as read-only (422, e.g. end-to-end encryption): retrying won't help,
  // so the server's reason is shown in the editor instead of only in the indicator's tooltip
  const [refused, setRefused] = useState(false);
  const [conflict, setConflict] = useState<Note | null>(null);
  // A newer version arrived through a refresh while the editor is open
  const [remoteChange, setRemoteChange] = useState<Note | null>(null);
  const [editorKey, setEditorKey] = useState(0);
  const [uploadCount, setUploadCount] = useState(0);
  const [richAttempt, setRichAttempt] = useState(0);
  const [voiceModalOpen, setVoiceModalOpen] = useState(false);
  const [titleSuggestion, setTitleSuggestion] = useState<string | null>(null);
  const [titleSuggestionLoading, setTitleSuggestionLoading] = useState(false);
  const [titleDetail, setTitleDetail] = useTitleDetail();
  const editorRef = useRef<MarkdownEditorHandle>(null);
  const richEditorRef = useRef<RichEditorHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadsRef = useRef(0);
  // Both editors can have uploads in flight at once (one started before a layout switch)
  const uploadsBySourceRef = useRef<Record<UploadSource, number>>({ markdown: 0, rich: 0 });

  const draftRef = useRef(draft);
  const savedRef = useRef<Draft>({ title: note.title, body: note.body });
  const initialUpdatedTimeRef = useRef(note.updatedTime);
  const pendingAttachedToastRef = useRef(false);
  // Saves run one at a time; later ones chain onto the one in flight so each starts from the
  // baseUpdatedTime the previous one returned. A restored draft keeps the base it was written
  // against, so a newer server version conflicts.
  const saver = useNoteSaver(note.id, initialDraft?.baseUpdatedTime ?? note.updatedTime)!;
  const restoredRef = useRef(Boolean(initialDraft));
  // Set when the editor closes: no more saves, retries or toasts from this instance
  const unmountedRef = useRef(false);
  const retryRef = useRef<RetryScheduler | null>(null);
  const timerRef = useRef<number | null>(null);
  const conflictRef = useRef(false);

  const deferredBody = useDeferredValue(draft.body);
  // HTML notes (Web Clipper) are edited as raw HTML, like in Joplin desktop; saving keeps markup_language
  const isHtml = note.markupLanguage === MARKUP_HTML;
  const { data: organizeStatus } = useOrganizeStatus();

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  /**
   * Saves the current draft. While another save is in flight, waits for it and then saves
   * whatever is still unsaved, so the returned promise tells whether the draft is now stored.
   */
  const save = useCallback(
    function save(force = false): Promise<boolean> {
      clearTimer();
      if (unmountedRef.current) return Promise.resolve(false);
      if (conflictRef.current && !force) return Promise.resolve(false);
      if (uploadsRef.current > 0) {
        timerRef.current = window.setTimeout(() => void save(force), AUTOSAVE_DELAY_MS);
        return Promise.resolve(false);
      }
      const inflight = saver.inflight;
      if (inflight) return inflight.then(() => save(force));

      const toSave = draftRef.current;
      if (!force && sameDraft(toSave, savedRef.current)) {
        setStatus("saved");
        return Promise.resolve(true);
      }

      setStatus("saving");
      setErrorMessage(null);
      setRefused(false);
      return saver.send(
        { title: toSave.title, body: toSave.body, force },
        {
          onSaved: (saved) => {
            savedRef.current = toSave;
            conflictRef.current = false;
            restoredRef.current = false;
            retryRef.current?.reset();
            const upToDate = sameDraft(draftRef.current, toSave);
            if (upToDate) clearDraft(note.id);
            else saveDraft(note.id, { ...draftRef.current, baseUpdatedTime: saved.updatedTime });
            setStatus(upToDate ? "saved" : "dirty");
            // An earlier failure is resolved now
            toast.dismiss(`save-error-${note.id}`);
            onSavedRef.current?.(saved);
          },
          onError: (err) => {
            if (err instanceof ApiError && err.status === 409) {
              conflictRef.current = true;
              setConflict(getConflictNote(err));
              setStatus("conflict");
              return;
            }
            const message = err instanceof Error ? err.message : "Save failed";
            setStatus("error");
            setErrorMessage(message);
            setRefused(isReadOnlyError(err));
            // A closed editor reports through its flush; an expired session through its dialog
            if (unmountedRef.current || isSessionExpired(err)) return;
            // The indicator only shows "Save failed"; the toast carries the reason (one per note,
            // so repeated autosave failures replace it instead of stacking)
            toast.error(isReadOnlyError(err) ? "This note can't be saved here" : "Could not save note", {
              id: `save-error-${note.id}`,
              description: message,
            });
            // Server unreachable or rate limited: try again with backoff, no sooner than the server's
            // Retry-After (and right away when the browser is back online)
            if (err instanceof ApiError && isTemporaryFailure(err.status) && navigator.onLine) {
              retryRef.current?.schedule(err.retryAfterMs);
            }
          },
        }
      );
    },
    [note.id, saver]
  );

  const updateDraft = (changes: Partial<Draft>) => {
    const next = { ...draftRef.current, ...changes };
    draftRef.current = next;
    setDraft(next);
    // Safety net until the server has the text (tab closed, connection or session lost)
    if (sameDraft(next, savedRef.current) && !restoredRef.current) clearDraft(note.id);
    else saveDraft(note.id, { ...next, baseUpdatedTime: saver.baseUpdatedTime ?? note.updatedTime });
    if (conflictRef.current) return;
    setStatus(sameDraft(next, savedRef.current) ? "saved" : "dirty");
    clearTimer();
    timerRef.current = window.setTimeout(() => void save(), AUTOSAVE_DELAY_MS);
  };

  // A restored draft is saved like any other edit (and conflicts if the note changed since)
  useEffect(() => {
    if (!restoredRef.current) return;
    timerRef.current = window.setTimeout(() => void save(), AUTOSAVE_DELAY_MS);
    return clearTimer;
  }, [save]);

  // Retries of failed saves belong to this editor and stop when it closes (or on logout, which
  // closes it), so a leftover timer can never write text the user has discarded since
  useEffect(() => {
    unmountedRef.current = false;
    const retry = createRetryScheduler(() => void save());
    retryRef.current = retry;
    return () => {
      unmountedRef.current = true;
      retry.dispose();
    };
  }, [save]);

  // Saves that failed while offline go out as soon as the connection is back
  useEffect(() => {
    const onOnline = () => {
      retryRef.current?.reset();
      void save();
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [save]);

  // Refreshes skip notes with unsaved edits, so typing never races a refetch
  useEffect(() => {
    setNoteUnsaved(note.id, status !== "saved");
  }, [note.id, status]);
  useEffect(() => () => setNoteUnsaved(note.id, false), [note.id]);

  // Metadata-only updates (to-do toggle, move) bump updatedTime without touching the text.
  // Adopt them as the new base so the next save isn't reported as a conflict. A newer text from
  // another device replaces the text when there are no local edits; with local edits a banner lets
  // the user choose instead of waiting for the 409 at save time.
  useEffect(() => {
    if (note.updatedTime <= (saver.baseUpdatedTime ?? 0) || saver.inflight || restoredRef.current) return;
    const theirs = { title: note.title, body: note.body };
    if (sameDraft(theirs, savedRef.current)) {
      saver.rebase(note.updatedTime);
    } else if (conflictRef.current) {
      return;
    } else if (sameDraft(draftRef.current, savedRef.current) && uploadsRef.current === 0) {
      draftRef.current = theirs;
      savedRef.current = theirs;
      saver.rebase(note.updatedTime);
      setDraft(theirs);
      setEditorKey((k) => k + 1);
      setRemoteChange(null);
    } else {
      setRemoteChange(note);
    }
  }, [note, saver]);

  // Ctrl+S / Cmd+S saves immediately
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void save();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [save]);

  // Warn before closing the tab with unsaved changes
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (saver.inflight || uploadsRef.current > 0 || !sameDraft(draftRef.current, savedRef.current)) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [saver]);

  /**
   * Flushes the latest draft (with any still-in-flight upload placeholders stripped) after the
   * editor has closed. Waits for any in-flight save first so detached uploads completing after
   * switching or creating another note chain onto the previous save without conflicting.
   */
  const flushClosedDraft = useCallback(() => {
      const getPending = (): Draft => ({
        ...draftRef.current,
        body: stripUploadPlaceholders(draftRef.current.body),
      });
      const reportLost = (pending: Draft, err?: unknown) => {
        saveDraft(note.id, {
          ...pending,
          baseUpdatedTime: saver.baseUpdatedTime ?? initialUpdatedTimeRef.current,
        });
        // A refusal (422) says why, e.g. end-to-end encryption; other failures only that it failed
        const reason = isReadOnlyError(err) ? `${asSentence(err.message)} ` : "";
        toast.error(`Could not save "${pending.title || "Untitled"}"`, {
          description: `${reason}Your changes are kept on this device. Open the note again to restore them.`,
          action: {
            label: "Copy text",
            onClick: () => void navigator.clipboard?.writeText(pending.body),
          },
          duration: 15000,
        });
      };
      const flush = (): void => {
        const inflight = saver.inflight;
        if (inflight) {
          void inflight.then(flush);
          return;
        }
        const pending = getPending();
        if (sameDraft(pending, savedRef.current)) {
          if (uploadsRef.current === 0) clearDraft(note.id);
          return;
        }
        // The session-expired dialog already says the draft is kept on this device
        if (getConnectionSnapshot().sessionExpired) {
          saveDraft(note.id, {
            ...pending,
            baseUpdatedTime: saver.baseUpdatedTime ?? initialUpdatedTimeRef.current,
          });
          return;
        }
        if (conflictRef.current) {
          reportLost(pending);
          return;
        }
        const announceAttached = pendingAttachedToastRef.current;
        pendingAttachedToastRef.current = false;
        void saver.send(
          { title: pending.title, body: pending.body },
          {
            onSaved: (saved) => {
              savedRef.current = pending;
              if (uploadsRef.current === 0) clearDraft(note.id);
              else saveDraft(note.id, { ...pending, baseUpdatedTime: saved.updatedTime });
              if (announceAttached) {
                invalidateLists(queryClient);
                toast.success(`Attached file to "${saved.title || "Untitled"}"`);
              }
              onSavedRef.current?.(saved);
            },
            onError: (err) => {
              if (announceAttached) pendingAttachedToastRef.current = true;
              if (!isSessionExpired(err)) reportLost(pending, err);
            },
          }
        );
      };
      flush();
    },
    [note.id, queryClient, saver]
  );

  // Flush pending changes when the editor closes (switching notes, Done, ...). The flush waits for
  // any save still in flight, so it compares against (and builds on) that save's result.
  useEffect(() => {
    const fallbackUpdatedTime = initialUpdatedTimeRef.current;
    return () => {
      clearTimer();
      // Keep any unfinished upload placeholders out of localStorage in case the tab closes before they finish
      if (uploadsRef.current > 0) {
        const stripped: Draft = {
          ...draftRef.current,
          body: stripUploadPlaceholders(draftRef.current.body),
        };
        if (sameDraft(stripped, savedRef.current)) clearDraft(note.id);
        else saveDraft(note.id, { ...stripped, baseUpdatedTime: saver.baseUpdatedTime ?? fallbackUpdatedTime });
      }
      flushClosedDraft();
    };
  }, [note.id, saver, flushClosedDraft]);

  // What the live region announces: uploads, failures and conflicts, and "Saved" only once a
  // failure or conflict is resolved (routine autosaves stay silent)
  const [announcement, setAnnouncement] = useState("");
  const hadProblemRef = useRef(false);
  useEffect(() => {
    if (uploadCount > 0) {
      setAnnouncement(`Uploading ${uploadCount} ${uploadCount === 1 ? "file" : "files"}`);
    } else if (status === "error") {
      hadProblemRef.current = true;
      setAnnouncement(errorMessage ? `Save failed: ${errorMessage}` : "Save failed");
    } else if (status === "conflict") {
      hadProblemRef.current = true;
      setAnnouncement("Conflict: this note was changed elsewhere");
    } else if (status === "saved" && hadProblemRef.current) {
      hadProblemRef.current = false;
      setAnnouncement("Saved");
    } else {
      setAnnouncement("");
    }
  }, [uploadCount, status, errorMessage]);

  const changeMode = (next: EditorMode) => {
    setMode(next);
    // On narrow screens, split already shows as Edit, so picking Edit keeps a stored split preference
    // for the next time the editor opens on a wider screen
    if (noRoomForSplit && next === "edit" && loadMode() === "split") return;
    try {
      localStorage.setItem(MODE_STORAGE_KEY, next);
    } catch {
      // storage unavailable
    }
  };

  const handleUploadsChange = (source: UploadSource, pending: number) => {
    uploadsBySourceRef.current[source] = pending;
    uploadsRef.current = uploadsBySourceRef.current.markdown + uploadsBySourceRef.current.rich;
    if (!unmountedRef.current) {
      setUploadCount(uploadsRef.current);
      return;
    }
    if (uploadsRef.current === 0 && !saver.inflight) {
      const stripped: Draft = {
        ...draftRef.current,
        body: stripUploadPlaceholders(draftRef.current.body),
      };
      if (sameDraft(stripped, savedRef.current)) clearDraft(note.id);
    }
  };

  /**
   * Links an upload that finished after its editor closed:
   * - If the user only switched editor layouts, updates the open draft in place.
   * - If the user navigated away or created another note before the upload finished, patches the
   *   previous note's draft in memory and flushes it through the note saver so the file isn't lost.
   */
  const handleDetachedUpload = (link: string, placeholder?: string) => {
    const body = draftRef.current.body;
    let nextBody: string | null = null;
    if (placeholder) {
      if (body.includes(placeholder)) {
        nextBody = body.replace(placeholder, () => link);
      }
    } else if (link) {
      const text = body.trimEnd();
      nextBody = text ? `${text}\n\n${link}` : link;
    }

    if (nextBody === null) return;

    if (unmountedRef.current) {
      draftRef.current = { ...draftRef.current, body: nextBody };
      if (link) {
        pendingAttachedToastRef.current = true;
        flushClosedDraft();
      }
      return;
    }

    updateDraft({ body: nextBody });
  };

  const retryRichEditor = () => {
    // Failing again after a fresh import usually means the chunk is gone (new deployment): reload
    if (richAttempt > 0) {
      window.location.reload();
      return;
    }
    RichEditor = lazyRichEditor();
    setRichAttempt((n) => n + 1);
  };

  const handleDone = async () => {
    if (status === "conflict" || uploadsRef.current > 0) return;
    if (await save()) onDone();
  };

  const resolveOverwrite = async () => {
    setConflict(null);
    conflictRef.current = false;
    await save(true);
  };

  /** Replaces the editor text with the server's version; unsaved text goes to the clipboard first */
  const loadVersion = async (theirs: Note | null) => {
    const mine = draftRef.current;
    if (!sameDraft(mine, savedRef.current)) {
      try {
        await navigator.clipboard?.writeText(mine.title ? `# ${mine.title}\n\n${mine.body}` : mine.body);
        toast.success("Your version was copied to the clipboard");
      } catch {
        toast.warning("Could not copy your version to the clipboard");
      }
    }
    clearTimer();
    if (theirs) {
      const next = { title: theirs.title, body: theirs.body };
      draftRef.current = next;
      savedRef.current = next;
      saver.rebase(theirs.updatedTime);
      setDraft(next);
      setEditorKey((k) => k + 1);
      queryClient.setQueryData(["note", note.id], theirs);
    }
    clearDraft(note.id);
    restoredRef.current = false;
    conflictRef.current = false;
    setConflict(null);
    setRemoteChange(null);
    setStatus("saved");
    invalidateLists(queryClient);
  };

  const resolveLoadTheirs = () => loadVersion(conflict);

  /** Keeps the editor text and makes it overwrite the version from the other device */
  const keepMine = () => {
    if (!remoteChange) return;
    saver.rebase(remoteChange.updatedTime);
    savedRef.current = { title: remoteChange.title, body: remoteChange.body };
    setRemoteChange(null);
    if (!sameDraft(draftRef.current, savedRef.current)) {
      setStatus("dirty");
      void save();
    }
  };

  // Narrow screens have no room for split view (its tab is hidden there), so it behaves like Edit
  const effectiveMode: EditorMode = noRoomForSplit && mode === "split" ? "edit" : mode;
  const isRichMode = effectiveMode === "rich";
  const showEditor = effectiveMode === "edit" || effectiveMode === "split";
  const showPreview = effectiveMode === "preview" || effectiveMode === "split";
  const showUploadTools = showEditor || isRichMode;
  useRegisterEditorDropZone(showUploadTools);

  const modeOptions = [
    { id: "rich" as const, label: "Rich", icon: Type },
    { id: "edit" as const, label: "Edit", icon: PencilLine },
    { id: "split" as const, label: "Split", icon: Columns2 },
    { id: "preview" as const, label: "Preview", icon: Eye },
  ];

  const handleVoiceUploaded = (resource: { id: string; title: string; transcript?: string }) => {
    const safeTitle = resource.title.replace(/[[\]]/g, (c) => (c === "[" ? "(" : ")"));
    const transcript = resource.transcript?.trim();
    const snippet = isHtml
      ? `<a href=":/${resource.id}">${escapeVoiceHtml(resource.title)}</a>${
          transcript ? `<blockquote><p>${escapeVoiceHtml(transcript).replace(/\r?\n/g, "<br>")}</p></blockquote>` : ""
        }`
      : `[${safeTitle}](:/${resource.id})${
          transcript
            ? `\n\n${transcript
                .split(/\r?\n/)
                .map((line) => `> ${line}`)
                .join("\n")}\n`
            : ""
        }`;
    if (isRichMode && richEditorRef.current?.insertText) {
      richEditorRef.current.insertText(snippet);
      return;
    }
    if (showEditor && editorRef.current?.insertText) {
      editorRef.current.insertText(snippet);
      return;
    }
    updateDraft({ body: draftRef.current.body ? `${draftRef.current.body}\n${snippet}` : snippet });
  };

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Editor toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 sm:px-6 py-2 border-b border-border/40">
        <div className="flex items-center rounded-lg bg-muted p-0.5" role="group" aria-label="Editor layout">
          {modeOptions.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              aria-pressed={effectiveMode === id}
              title={label}
              onClick={() => changeMode(id)}
              className={cn(
                "flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
                id === "split" && "hidden lg:flex",
                effectiveMode === id
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              <Icon className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="md:sr-only xl:not-sr-only">{label}</span>
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
          {showUploadTools && (
            <>
              <Button
                variant="ghost"
                size="sm"
                className="h-8 text-muted-foreground hover:text-foreground"
                onClick={() => fileInputRef.current?.click()}
                aria-label="Attach files"
                title="Attach images or files (or drop / paste them into the text)"
              >
                <Paperclip className="h-3.5 w-3.5" />
                <span className="hidden lg:inline">Attach</span>
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="h-8 text-muted-foreground hover:text-foreground"
                onClick={() => setVoiceModalOpen(true)}
                aria-label="Record voice note"
                title="Record voice note"
              >
                <Mic className="h-3.5 w-3.5" />
                <span className="hidden lg:inline">Voice note</span>
              </Button>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  const files = Array.from(e.target.files ?? []);
                  e.target.value = "";
                  if (isRichMode) {
                    richEditorRef.current?.insertFiles(files);
                  } else {
                    editorRef.current?.insertFiles(files);
                  }
                }}
              />
            </>
          )}
          {/* Below sm only the icon is visible to keep Done in view. Screen readers get the
              visually hidden live region instead of every Unsaved/Saving/Saved change. */}
          <span role="status" aria-live="polite" className="sr-only">
            {announcement}
          </span>
          <div className="flex items-center">
            {uploadCount > 0 ? (
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span className="sr-only sm:not-sr-only md:sr-only xl:not-sr-only">
                  Uploading {uploadCount} {uploadCount === 1 ? "file" : "files"}…
                </span>
              </span>
            ) : (
              <SaveIndicator status={status} errorMessage={errorMessage} onRetry={() => void save()} />
            )}
          </div>
          <Button
            size="sm"
            className="h-8"
            onClick={() => void handleDone()}
            disabled={status === "conflict" || uploadCount > 0}
          >
            Done
          </Button>
        </div>
      </div>

      {refused && status === "error" && errorMessage && (
        <div
          role="alert"
          className="mx-4 sm:mx-6 mt-3 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-foreground"
        >
          <Lock className="h-3.5 w-3.5 mt-px shrink-0 text-destructive" aria-hidden="true" />
          <span>
            <strong className="font-semibold">Not saved.</strong> {asSentence(errorMessage)}{" "}
            <span className="text-muted-foreground">Your text is kept on this device.</span>
          </span>
        </div>
      )}

      {remoteChange && status !== "conflict" && (
        <div
          role="status"
          className="mx-4 sm:mx-6 mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-primary/30 bg-primary/10 px-3 py-2 text-xs text-foreground"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span className="flex-1 min-w-48">This note was changed on another device.</span>
          <div className="flex items-center gap-1.5">
            <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => void loadVersion(remoteChange)}>
              Load latest
            </Button>
            <Button size="sm" variant="ghost" className="h-7 px-2.5 text-xs" onClick={keepMine}>
              Keep mine
            </Button>
          </div>
        </div>
      )}

      {isHtml && (
        <div
          role="note"
          className="mx-4 sm:mx-6 mt-3 flex items-start gap-2 rounded-lg border border-border/60 bg-muted/50 px-3 py-2 text-xs text-muted-foreground"
        >
          <FileCode className="h-3.5 w-3.5 mt-px shrink-0" aria-hidden="true" />
          <span>
            {isRichMode
              ? "This is an HTML note (for example a page saved with the Joplin Web Clipper). Editing visually in Rich mode; complex custom layout or CSS may be simplified by TipTap."
              : "This is an HTML note (for example a page saved with the Joplin Web Clipper). You are editing its raw HTML; Markdown formatting does not apply here."}
          </span>
        </div>
      )}

      {/* Title */}
      <div className="px-4 sm:px-10 lg:px-12 pt-6 pb-2">
        <div className="flex items-center gap-2">
          <input
            value={draft.title}
            onChange={(e) => updateDraft({ title: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              // In preview-only mode there is no editor to jump to, so open the split view first
              if (mode === "preview") setMode("split");
              window.setTimeout(() => {
                const target = (document.querySelector(".cm-content") ??
                  document.querySelector(".rich-editor-content")) as HTMLElement | null;
                target?.focus();
              }, 0);
            }
          }}
            autoFocus={focusTitle}
            placeholder="Untitled"
            aria-label="Note title"
            className={cn(
              "min-w-0 flex-1 block bg-transparent text-2xl sm:text-3xl font-bold tracking-tight text-foreground placeholder:text-muted-foreground outline-hidden",
              effectiveMode !== "split" && "max-w-4xl"
            )}
          />
          {organizeStatus?.enabled && !readOnly && !note.encrypted && (
            <div className="inline-flex shrink-0 items-center rounded-md border border-border/60 bg-background">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 rounded-r-none gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                disabled={titleSuggestionLoading}
                onClick={async () => {
                  setTitleSuggestionLoading(true);
                  try {
                    const result = await suggestNoteTitle(note.id, titleDetail);
                    setTitleSuggestion(result.title);
                  } catch (err) {
                    toast.error("Could not suggest a title", { description: err instanceof Error ? err.message : undefined });
                  } finally {
                    setTitleSuggestionLoading(false);
                  }
                }}
                aria-label="Suggest title"
                title={`Suggest title (${TITLE_DETAIL_LABELS[titleDetail]})`}
              >
                {titleSuggestionLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                <span className="hidden sm:inline">Suggest title</span>
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={titleSuggestionLoading}
                    aria-label="Title length"
                    title={`Title length: ${TITLE_DETAIL_LABELS[titleDetail]}`}
                    className="h-8 rounded-l-none border-l border-border/60 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                  >
                    <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-72">
                  <DropdownMenuLabel className="text-xs text-muted-foreground font-medium">Title length</DropdownMenuLabel>
                  <DropdownMenuRadioGroup
                    value={titleDetail}
                    onValueChange={(next) => setTitleDetail(next as TitleDetail)}
                  >
                    {TITLE_DETAIL_OPTIONS.map((opt) => (
                      <DropdownMenuRadioItem key={opt.value} value={opt.value} className="items-start py-1.5">
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-medium text-foreground">{opt.label}</div>
                          <div className="truncate text-[11px] text-muted-foreground">{opt.example}</div>
                        </div>
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          )}
        </div>
        {titleSuggestion && (
          <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-xs">
            <span className="text-muted-foreground">Suggested title</span>
            <span className="font-medium text-foreground">{titleSuggestion}</span>
            <Button type="button" size="sm" className="ml-auto h-7 px-2 text-xs" onClick={() => { updateDraft({ title: titleSuggestion }); setTitleSuggestion(null); }}>Accept</Button>
            <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => setTitleSuggestion(null)}>Dismiss</Button>
          </div>
        )}
        <div className={cn("pt-2 text-xs text-muted-foreground", effectiveMode !== "split" && "max-w-4xl mx-auto")}>
          <TagEditor noteId={note.id} tags={note.tags ?? []} />
        </div>
      </div>

      {/* Body */}
      <div
        className={cn(
          "flex-1 min-h-0 grid",
          effectiveMode === "split" ? "grid-cols-1 lg:grid-cols-2" : "grid-cols-1"
        )}
      >
        {isRichMode && (
          <div data-file-drop-zone="editor" className="min-h-0 overflow-hidden px-4 sm:px-10 lg:px-12 pt-2">
            <div className="h-full max-w-4xl mx-auto">
              {/* A failed chunk (offline, or this tab predates a deployment) only takes out Rich mode */}
              <ErrorBoundary
                key={richAttempt}
                fallback={() => (
                  <div role="alert" className="flex flex-col items-center justify-center gap-3 py-12 text-center">
                    <AlertCircle className="h-6 w-6 text-destructive" aria-hidden="true" />
                    <p className="text-sm font-medium text-foreground">Rich editor could not be loaded</p>
                    <p className="max-w-xs text-xs text-muted-foreground">
                      Your text is kept. Check your connection and try again, or keep writing in Edit.
                    </p>
                    <div className="flex gap-2">
                      <Button size="sm" onClick={retryRichEditor}>
                        Retry
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => changeMode("edit")}>
                        Switch to Edit
                      </Button>
                    </div>
                  </div>
                )}
              >
                <Suspense
                  fallback={
                    <div className="flex items-center gap-2 py-8 text-xs text-muted-foreground">
                      <Loader2 className="h-4 w-4 animate-spin" /> Loading rich editor...
                    </div>
                  }
                >
                  <RichEditor
                    ref={richEditorRef}
                    key={`rich-${isHtml ? "html" : "md"}-${editorKey}`}
                    html={isHtml}
                    onUploadsChange={(pending) => handleUploadsChange("rich", pending)}
                    onDetachedUpload={handleDetachedUpload}
                    noteId={note.id}
                    value={draft.body}
                    onChange={(body) => updateDraft({ body })}
                    autoFocus={!focusTitle}
                    className="h-full"
                  />
                </Suspense>
              </ErrorBoundary>
            </div>
          </div>
        )}
        {showEditor && (
          <div
            data-file-drop-zone="editor"
            className={cn(
              "min-h-0 overflow-hidden px-4 sm:px-10 lg:px-12 pt-2",
              effectiveMode === "split" && "lg:border-r border-border/40 lg:pr-8"
            )}
          >
            <div className={cn("h-full", effectiveMode === "edit" && "max-w-4xl mx-auto")}>
              <MarkdownEditor
                ref={editorRef}
                key={editorKey}
                onUploadsChange={(pending) => handleUploadsChange("markdown", pending)}
                onDetachedUpload={handleDetachedUpload}
                html={isHtml}
                noteId={note.id}
                value={draft.body}
                onChange={(body) => updateDraft({ body })}
                autoFocus={!focusTitle}
                className="h-full"
              />
            </div>
          </div>
        )}
        {showPreview && (
          <div
            className={cn(
              "min-h-0 overflow-y-auto px-4 sm:px-10 lg:px-12 pt-2 pb-20",
              effectiveMode === "split" && "hidden lg:block lg:pl-8"
            )}
          >
            <div className="max-w-4xl mx-auto">
              {deferredBody.trim() ? (
                <MarkdownRenderer
                  content={deferredBody}
                  html={isHtml}
                  onToggleTask={(location, checked) => {
                    // The location refers to the rendered text; ignore clicks on a preview that
                    // hasn't caught up with the latest typing yet
                    if (deferredBody !== draftRef.current.body) return;
                    const body = setTaskChecked(draftRef.current.body, location, checked);
                    if (body !== null) updateDraft({ body });
                  }}
                />
              ) : (
                <p className="text-sm text-muted-foreground italic">Nothing to preview yet.</p>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Conflict resolution */}
      <Dialog open={status === "conflict"} onOpenChange={() => undefined}>
        <DialogContent
          onEscapeKeyDown={(e) => e.preventDefault()}
          onPointerDownOutside={(e) => e.preventDefault()}
          className="[&>button:last-child]:hidden"
        >
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-primary" />
              This note was changed elsewhere
            </DialogTitle>
            <DialogDescription>
              Someone (or another device) saved a newer version of this note while you were editing.
              Choose which version to keep.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => void resolveLoadTheirs()}>
              Load their version
            </Button>
            <Button onClick={() => void resolveOverwrite()}>Keep mine (overwrite)</Button>
          </DialogFooter>
          <p className="text-xs text-muted-foreground -mt-1">
            "Load their version" copies your text to the clipboard first.
          </p>
        </DialogContent>
      </Dialog>
      {/* Voice note recorder */}
      <VoiceNoteModal
        open={voiceModalOpen}
        onOpenChange={setVoiceModalOpen}
        onUploaded={handleVoiceUploaded}
      />
    </div>
  );
}

function SaveIndicator({
  status,
  errorMessage,
  onRetry,
}: {
  status: SaveStatus;
  errorMessage: string | null;
  onRetry: () => void;
}) {
  // Below sm only the icon is visible; the text stays available to screen readers
  const label = (text: string) => <span className="sr-only sm:not-sr-only md:sr-only xl:not-sr-only">{text}</span>;
  if (status === "saving") {
    return (
      <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Loader2 className="h-3.5 w-3.5 animate-spin" /> {label("Saving…")}
      </span>
    );
  }
  if (status === "dirty") {
    return (
      <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Circle className="h-2.5 w-2.5 fill-current" /> {label("Unsaved changes")}
      </span>
    );
  }
  if (status === "error") {
    return (
      <button
        type="button"
        onClick={onRetry}
        title={errorMessage ?? undefined}
        className="flex items-center gap-1.5 rounded text-xs text-destructive hover:underline outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
      >
        <AlertTriangle className="h-3.5 w-3.5" /> {label("Save failed, retry")}
      </button>
    );
  }
  if (status === "conflict") {
    return (
      <span className="flex items-center gap-1.5 text-xs text-primary">
        <AlertTriangle className="h-3.5 w-3.5" /> {label("Conflict")}
      </span>
    );
  }
  return (
    <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <Check className="h-3.5 w-3.5" /> {label("Saved")}
    </span>
  );
}
