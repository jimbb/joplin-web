import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Files, FileUp, Folder, Hash, Lock } from "lucide-react";
import { toast } from "sonner";
import { useNotebooks } from "@/hooks/use-notebooks";
import { FileImportMode, useFileNoteImport } from "@/hooks/use-file-note-import";
import {
  countDraggedFiles,
  extractDroppedFiles,
  hasDraggedFiles,
  resolveDropNotebook,
} from "@/lib/file-drop";
import type { Note, Notebook } from "@/lib/types";
import { cn } from "@/lib/utils";

export interface FileDropOutcome {
  created: Note[];
  notebookId: string;
  via: "workspace" | "notebook" | "picker";
}

export type DropSurfaceTarget = "main" | "notelist" | "notebook" | null;

export interface FileDropContextValue {
  readOnly: boolean;
  isImporting: boolean;
  dragTarget: DropSurfaceTarget;
  dragFileCount: number;
  hoveredNotebookId: string | null;
  mainTargetNotebook: Notebook | null;
  blockedReason: "encrypted" | "no-notebooks" | null;
  dropTagTitle: string | null;
  combineHovered: boolean;
  setCombineHovered: (hovered: boolean) => void;
  setHoveredNotebook: (notebookId: string | null) => void;
  dropOnNotebook: (notebook: Notebook, files: File[], skippedDirectories?: number) => Promise<void>;
  importToCurrentTarget: (
    files: File[],
    mode?: FileImportMode,
    skippedDirectories?: number,
    via?: "workspace" | "picker"
  ) => Promise<void>;
  registerEditor: () => () => void;
  resetDrag: () => void;
}

const FileDropContext = createContext<FileDropContextValue | null>(null);

/** Reads the nearest workspace file-drop controller (null outside `AppLayout`). */
export function useFileDrop(): FileDropContextValue | null {
  return useContext(FileDropContext);
}

/**
 * Registers an active file-accepting editor (CodeMirror / TipTap) so workspace drops yield to
 * the editor when dragging over it while keeping NoteList and Sidebar notebooks droppable.
 */
export function useRegisterEditorDropZone(active: boolean): void {
  const fileDrop = useFileDrop();
  const registerEditor = fileDrop?.registerEditor;
  useEffect(() => {
    if (!active || !registerEditor) return;
    return registerEditor();
  }, [active, registerEditor]);
}

function isModalDialogOpen(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector('[role="dialog"], [role="alertdialog"]'));
}

function isInsideEditor(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('[data-file-drop-zone="editor"]'));
}

function isInsideNoteList(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('[data-file-drop-zone="notelist"]'));
}

function isInsideNotebookTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest("[data-notebook-drop-target]"));
}

function isInsideCombineZone(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('[data-file-drop-mode="combined"]'));
}

interface FileDropWorkspaceProps {
  children: React.ReactNode;
  className?: string;
  readOnly?: boolean;
  /** Preferred notebook for workspace drops (e.g. the currently selected notebook). */
  dropNotebookId?: string | null;
  /** Optional tag title applied to notes created via a workspace drop (e.g. when viewing a tag). */
  dropTagTitle?: string | null;
  /** Custom handler after notes are created; defaults to opening the first note in its notebook. */
  onFileNotesCreated?: (outcome: FileDropOutcome) => void;
}

/**
 * Root workspace wrapper providing drag-and-drop file-to-note creation across the main pane,
 * note list (when an editor is active), and individual sidebar notebooks.
 */
export function FileDropWorkspace({
  children,
  className,
  readOnly = false,
  dropNotebookId = null,
  dropTagTitle = null,
  onFileNotesCreated,
}: FileDropWorkspaceProps) {
  const navigate = useNavigate();
  const { data: notebooks } = useNotebooks();
  const { importFiles, isImporting } = useFileNoteImport();

  const rootRef = useRef<HTMLDivElement>(null);
  const dragDepthRef = useRef(0);
  const [editorCount, setEditorCount] = useState(0);
  const [dragTarget, setDragTarget] = useState<DropSurfaceTarget>(null);
  const [dragFileCount, setDragFileCount] = useState(0);
  const [hoveredNotebookId, setHoveredNotebookId] = useState<string | null>(null);
  const [combineHovered, setCombineHovered] = useState(false);

  const editorActive = editorCount > 0;

  const { notebook: mainTargetNotebook, blockedReason } = useMemo(
    () => resolveDropNotebook(notebooks, dropNotebookId),
    [notebooks, dropNotebookId]
  );

  const registerEditor = useCallback(() => {
    setEditorCount((prev) => prev + 1);
    return () => {
      setEditorCount((prev) => Math.max(0, prev - 1));
    };
  }, []);

  const resetDrag = useCallback(() => {
    dragDepthRef.current = 0;
    setDragTarget(null);
    setDragFileCount(0);
    setHoveredNotebookId(null);
    setCombineHovered(false);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") resetDrag();
    };
    window.addEventListener("dragend", resetDrag);
    window.addEventListener("blur", resetDrag);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("dragend", resetDrag);
      window.removeEventListener("blur", resetDrag);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [resetDrag]);

  const finishOutcome = useCallback(
    (outcome: FileDropOutcome) => {
      if (outcome.created.length === 0) return;
      if (onFileNotesCreated) {
        onFileNotesCreated(outcome);
        return;
      }
      const first = outcome.created[0];
      navigate(`/notebooks/${outcome.notebookId}/notes/${first.id}`);
    },
    [navigate, onFileNotesCreated]
  );

  const importToCurrentTarget = useCallback(
    async (
      files: File[],
      mode: FileImportMode = "separate",
      skippedDirectories = 0,
      via: "workspace" | "picker" = "workspace"
    ) => {
      if (readOnly) return;
      if (!mainTargetNotebook) {
        if (blockedReason === "encrypted") {
          toast.error("Cannot create notes in an encrypted notebook", {
            description: "Drop onto a non-encrypted notebook in the sidebar instead.",
          });
        } else {
          toast.error("Create a notebook first", {
            description: "Notes in Joplin always belong to a notebook.",
          });
        }
        return;
      }
      const result = await importFiles({
        files,
        notebookId: mainTargetNotebook.id,
        notebookTitle: mainTargetNotebook.title,
        tagTitle: dropTagTitle,
        mode,
        skippedDirectories,
      });
      if (result.created.length > 0) {
        finishOutcome({ created: result.created, notebookId: result.notebookId, via });
      }
    },
    [readOnly, mainTargetNotebook, blockedReason, importFiles, dropTagTitle, finishOutcome]
  );

  const dropOnNotebook = useCallback(
    async (notebook: Notebook, files: File[], skippedDirectories = 0) => {
      if (readOnly) return;
      if (notebook.encrypted) {
        toast.error(`"${notebook.title || "Untitled Folder"}" is encrypted`, {
          description: "Drop onto a non-encrypted notebook instead.",
        });
        return;
      }
      const result = await importFiles({
        files,
        notebookId: notebook.id,
        notebookTitle: notebook.title,
        tagTitle: null,
        mode: "separate",
        skippedDirectories,
      });
      if (result.created.length > 0) {
        finishOutcome({ created: result.created, notebookId: result.notebookId, via: "notebook" });
      }
    },
    [readOnly, importFiles, finishOutcome]
  );

  const setHoveredNotebook = useCallback((notebookId: string | null) => {
    setHoveredNotebookId(notebookId);
    if (notebookId) {
      setDragTarget("notebook");
      setCombineHovered(false);
    } else {
      setDragTarget((prev) => (prev === "notebook" ? null : prev));
    }
  }, []);

  const handleDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (readOnly || !hasDraggedFiles(e.dataTransfer) || isModalDialogOpen()) return;
    if (isInsideNotebookTarget(e.target)) return;
    if (isInsideEditor(e.target)) {
      if (dragTarget) setDragTarget(null);
      return;
    }

    dragDepthRef.current += 1;
    const count = countDraggedFiles(e.dataTransfer);
    if (count > 0) setDragFileCount(count);
    setHoveredNotebookId(null);

    if (editorActive) {
      if (isInsideNoteList(e.target)) {
        setDragTarget("notelist");
      } else {
        setDragTarget(null);
      }
    } else {
      setDragTarget("main");
    }
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (readOnly || !hasDraggedFiles(e.dataTransfer) || isModalDialogOpen()) return;
    if (isInsideNotebookTarget(e.target)) return;
    if (isInsideEditor(e.target)) {
      if (dragTarget) setDragTarget(null);
      return;
    }

    e.preventDefault();
    const count = countDraggedFiles(e.dataTransfer);
    if (count > 0 && count !== dragFileCount) setDragFileCount(count);
    if (hoveredNotebookId) setHoveredNotebookId(null);

    if (editorActive) {
      if (isInsideNoteList(e.target)) {
        e.dataTransfer.dropEffect = mainTargetNotebook ? "copy" : "none";
        if (dragTarget !== "notelist") setDragTarget("notelist");
      } else {
        e.dataTransfer.dropEffect = "none";
        if (dragTarget !== null) setDragTarget(null);
      }
      return;
    }

    e.dataTransfer.dropEffect = mainTargetNotebook ? "copy" : "none";
    if (dragTarget !== "main") setDragTarget("main");
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (readOnly) return;
    if (isInsideNotebookTarget(e.target)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    const related = e.relatedTarget as Node | null;
    if (related) {
      if (!rootRef.current?.contains(related)) {
        resetDrag();
      }
      return;
    }
    if (dragDepthRef.current === 0) {
      resetDrag();
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (isInsideNotebookTarget(e.target)) return;
    if (isInsideEditor(e.target)) {
      resetDrag();
      return;
    }
    if (readOnly || !hasDraggedFiles(e.dataTransfer) || isModalDialogOpen()) {
      resetDrag();
      return;
    }

    e.preventDefault();
    const insideNoteList = isInsideNoteList(e.target);
    const isCombined = combineHovered || isInsideCombineZone(e.target);
    resetDrag();

    if (editorActive && !insideNoteList) return;

    const { files, skippedDirectories } = extractDroppedFiles(e.dataTransfer);
    if (files.length === 0 && skippedDirectories === 0) return;

    void importToCurrentTarget(files, isCombined ? "combined" : "separate", skippedDirectories, "workspace");
  };

  const value = useMemo<FileDropContextValue>(
    () => ({
      readOnly,
      isImporting,
      dragTarget,
      dragFileCount,
      hoveredNotebookId,
      mainTargetNotebook,
      blockedReason,
      dropTagTitle,
      combineHovered,
      setCombineHovered,
      setHoveredNotebook,
      dropOnNotebook,
      importToCurrentTarget,
      registerEditor,
      resetDrag,
    }),
    [
      readOnly,
      isImporting,
      dragTarget,
      dragFileCount,
      hoveredNotebookId,
      mainTargetNotebook,
      blockedReason,
      dropTagTitle,
      combineHovered,
      setHoveredNotebook,
      dropOnNotebook,
      importToCurrentTarget,
      registerEditor,
      resetDrag,
    ]
  );

  return (
    <FileDropContext.Provider value={value}>
      <div
        ref={rootRef}
        className={className}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {children}
      </div>
    </FileDropContext.Provider>
  );
}

interface FileDropOverlayProps {
  /** Compact variant rendered inside the NoteList column while an editor is open. */
  compact?: boolean;
}

/**
 * Translucent drop-zone overlay shown while dragging files over the workspace (or note list).
 * Supports single-file creation and, when dragging multiple files, both one-note-per-file
 * (anywhere on the overlay) and combine-into-one-note (secondary zone).
 */
export function FileDropOverlay({ compact = false }: FileDropOverlayProps) {
  const fileDrop = useFileDrop();
  if (!fileDrop || fileDrop.readOnly) return null;

  const expectedTarget: DropSurfaceTarget = compact ? "notelist" : "main";
  if (fileDrop.dragTarget !== expectedTarget) return null;

  const {
    dragFileCount,
    mainTargetNotebook,
    blockedReason,
    dropTagTitle,
    combineHovered,
    setCombineHovered,
  } = fileDrop;

  const count = Math.max(1, dragFileCount);
  const multiple = count > 1;
  const blocked = !mainTargetNotebook;

  return (
    <div
      role="region"
      aria-label="Drop files to create a note"
      className={cn(
        "absolute inset-0 z-40 flex items-center justify-center bg-background/80 backdrop-blur-xs animate-in fade-in duration-150",
        compact ? "p-3" : "p-4 sm:p-8"
      )}
    >
      <div
        className={cn(
          "w-full rounded-2xl border-2 border-dashed bg-card/95 text-center shadow-xl transition-colors",
          compact ? "max-w-xs p-5" : "max-w-md p-6 sm:p-8",
          blocked ? "border-destructive/60" : "border-primary/70"
        )}
      >
        <div
          className={cn(
            "mx-auto mb-3.5 flex h-12 w-12 items-center justify-center rounded-xl border",
            blocked
              ? "bg-destructive/10 text-destructive border-destructive/30"
              : "bg-primary/15 text-primary border-primary/25"
          )}
        >
          {blocked ? <Lock className="h-5 w-5" aria-hidden="true" /> : <FileUp className="h-6 w-6" aria-hidden="true" />}
        </div>

        {blocked ? (
          <>
            <h3 className="text-base font-semibold text-foreground">
              {blockedReason === "encrypted" ? "This notebook is encrypted" : "No writable notebook"}
            </h3>
            <p className="mt-1.5 text-xs text-muted-foreground leading-relaxed">
              {blockedReason === "encrypted"
                ? "Drop onto a non-encrypted notebook in the sidebar to create a note."
                : "Create a notebook first before importing files."}
            </p>
          </>
        ) : (
          <>
            <h3 className={cn("font-semibold text-foreground", compact ? "text-sm" : "text-base")}>
              {multiple ? `Drop to create ${count} notes` : "Drop to create a new note"}
            </h3>

            <div className="mt-2.5 flex flex-wrap items-center justify-center gap-1.5">
              <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/60 px-2.5 py-1 text-xs font-medium text-foreground max-w-full">
                <Folder className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                <span className="truncate">{mainTargetNotebook.title || "Untitled Folder"}</span>
              </span>
              {dropTagTitle && (
                <span className="inline-flex items-center gap-1 rounded-md border border-primary/30 bg-primary/10 px-2 py-1 text-xs font-medium text-primary">
                  <Hash className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span className="truncate max-w-[140px]">{dropTagTitle}</span>
                </span>
              )}
            </div>

            {multiple ? (
              <div className="mt-4 space-y-2.5">
                <p className="text-xs text-muted-foreground">Release anywhere for one note per file</p>
                <div
                  data-file-drop-mode="combined"
                  onDragEnter={(e) => {
                    e.preventDefault();
                    setCombineHovered(true);
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (!combineHovered) setCombineHovered(true);
                  }}
                  onDragLeave={(e) => {
                    const related = e.relatedTarget as Node | null;
                    if (!related || !e.currentTarget.contains(related)) {
                      setCombineHovered(false);
                    }
                  }}
                  className={cn(
                    "rounded-xl border-2 border-dashed px-3.5 py-3 transition-all duration-150",
                    combineHovered
                      ? "border-primary bg-primary/15 text-primary shadow-xs scale-[1.01]"
                      : "border-border bg-muted/40 text-muted-foreground hover:border-primary/60"
                  )}
                >
                  <div className="flex items-center justify-center gap-2 text-xs font-semibold">
                    <Files className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>Or drop here to combine into 1 note</span>
                  </div>
                </div>
              </div>
            ) : (
              <div className="mt-3 space-y-1">
                <p className="text-xs text-muted-foreground">
                  PDFs, images, text &amp; other files up to 25 MB
                </p>
                {!compact && (
                  <p className="hidden md:block text-[11px] text-muted-foreground/80">
                    Or drag onto any notebook in the sidebar
                  </p>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
