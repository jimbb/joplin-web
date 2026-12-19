import { useCallback, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { addTagToNote, createNote, deleteResource, uploadResource } from "@/lib/api";
import { invalidateLists, invalidateOtherNotes } from "@/hooks/use-mutations";
import {
  buildAttachmentMarkdown,
  combinedNoteTitle,
  isInlineTextFile,
  noteTitleFromFileName,
  validateDropFiles,
} from "@/lib/file-drop";
import type { Note } from "@/lib/types";

export type FileImportMode = "separate" | "combined";

export interface ImportFilesOptions {
  files: File[];
  notebookId: string;
  notebookTitle?: string;
  /** Optional tag title to apply to each newly created note (e.g. when dropping in a tag view). */
  tagTitle?: string | null;
  /** `"separate"` creates one note per file; `"combined"` places all files into a single note. */
  mode?: FileImportMode;
  /** Folders filtered out from the drop before validation, surfaced to the user. */
  skippedDirectories?: number;
}

export interface ImportFilesResult {
  created: Note[];
  failed: Array<{ name: string; reason: string }>;
  notebookId: string;
}

interface PreparedFilePart {
  file: File;
  body: string;
  isInlineText: boolean;
  resourceId?: string;
  ocrPending: boolean;
}

async function prepareFilePart(file: File): Promise<PreparedFilePart> {
  if (isInlineTextFile(file)) {
    const text = await file.text();
    // Guard against binary files misnamed with a .txt/.md extension
    if (!text.includes("\u0000")) {
      return { file, body: text, isInlineText: true, ocrPending: false };
    }
  }

  const resource = await uploadResource(file);
  return {
    file,
    body: buildAttachmentMarkdown(resource, file.name),
    isInlineText: false,
    resourceId: resource.id,
    ocrPending: resource.ocrStatus === "pending",
  };
}

function errorMessageOf(err: unknown): string {
  return err instanceof Error && err.message ? err.message : "Upload failed";
}

/**
 * Uploads dropped or picked files and creates Joplin notes from them, reporting progress via
 * toasts and refreshing TanStack Query caches once the batch finishes.
 */
export function useFileNoteImport() {
  const queryClient = useQueryClient();
  const [isImporting, setIsImporting] = useState(false);
  const activeCountRef = useRef(0);

  const importFiles = useCallback(
    async ({
      files,
      notebookId,
      notebookTitle,
      tagTitle,
      mode = "separate",
      skippedDirectories = 0,
    }: ImportFilesOptions): Promise<ImportFilesResult> => {
      const { valid, errors: validationErrors } = validateDropFiles(files, skippedDirectories);

      if (valid.length === 0) {
        const message = validationErrors[0] ?? "No valid files to import";
        toast.error("Could not import files", {
          description: validationErrors.length > 1 ? validationErrors.join(" · ") : message,
        });
        return {
          created: [],
          failed: validationErrors.map((reason) => ({ name: "File", reason })),
          notebookId,
        };
      }

      if (validationErrors.length > 0) {
        toast.warning(
          validationErrors.length === 1 ? validationErrors[0] : `${validationErrors.length} items skipped`,
          { description: validationErrors.length > 1 ? validationErrors.slice(0, 3).join(" · ") : undefined }
        );
      }

      const destLabel = notebookTitle?.trim() ? ` in "${notebookTitle.trim()}"` : "";
      const effectiveMode: FileImportMode = valid.length > 1 && mode === "combined" ? "combined" : "separate";
      const toastId = `file-drop-import-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

      activeCountRef.current += 1;
      setIsImporting(true);

      const created: Note[] = [];
      const failed: Array<{ name: string; reason: string }> = [];
      let anyOcrPending = false;
      let anyTagFailed = false;

      try {
        if (effectiveMode === "combined") {
          const prepared: PreparedFilePart[] = [];
          for (let i = 0; i < valid.length; i++) {
            const file = valid[i];
            toast.loading(`Uploading ${i + 1} of ${valid.length}: "${file.name}"…`, { id: toastId });
            try {
              const part = await prepareFilePart(file);
              if (part.ocrPending) anyOcrPending = true;
              prepared.push(part);
            } catch (err) {
              failed.push({ name: file.name, reason: errorMessageOf(err) });
            }
          }

          if (prepared.length > 0) {
            toast.loading("Creating combined note…", { id: toastId });
            const title = combinedNoteTitle(prepared.map((p) => p.file));
            const body = prepared
              .map((part) => (part.isInlineText ? `### ${part.file.name}\n\n${part.body}` : part.body))
              .join("\n\n");
            try {
              let note = await createNote({ parentId: notebookId, title, body });
              if (tagTitle?.trim()) {
                try {
                  note = await addTagToNote(note.id, tagTitle.trim());
                } catch {
                  anyTagFailed = true;
                }
              }
              queryClient.setQueryData(["note", note.id], note);
              created.push(note);
            } catch (err) {
              // Best-effort cleanup so failed note creation does not leave orphaned attachments behind
              await Promise.allSettled(
                prepared
                  .map((p) => p.resourceId)
                  .filter((id): id is string => Boolean(id))
                  .map((id) => deleteResource(id))
              );
              failed.push({ name: title, reason: errorMessageOf(err) });
            }
          }
        } else {
          for (let i = 0; i < valid.length; i++) {
            const file = valid[i];
            const progressLabel =
              valid.length === 1
                ? `Creating note from "${file.name}"…`
                : `Creating note ${i + 1} of ${valid.length}: "${file.name}"…`;
            toast.loading(progressLabel, { id: toastId });

            let part: PreparedFilePart | null = null;
            try {
              part = await prepareFilePart(file);
              if (part.ocrPending) anyOcrPending = true;
              let note = await createNote({
                parentId: notebookId,
                title: noteTitleFromFileName(file.name),
                body: part.body,
              });
              if (tagTitle?.trim()) {
                try {
                  note = await addTagToNote(note.id, tagTitle.trim());
                } catch {
                  anyTagFailed = true;
                }
              }
              queryClient.setQueryData(["note", note.id], note);
              created.push(note);
            } catch (err) {
              if (part?.resourceId) {
                void deleteResource(part.resourceId).catch(() => undefined);
              }
              failed.push({ name: file.name, reason: errorMessageOf(err) });
            }
          }
        }

        if (created.length > 0) {
          invalidateOtherNotes(queryClient, created[0].id);
          invalidateLists(queryClient);
        }

        const notes: string[] = [];
        if (anyOcrPending) notes.push("OCR running in background");
        if (anyTagFailed && tagTitle?.trim()) notes.push(`could not add #${tagTitle.trim()}`);
        if (failed.length > 0) {
          const summary = failed
            .slice(0, 2)
            .map((f) => `${f.name}: ${f.reason}`)
            .join(" · ");
          notes.push(failed.length > 2 ? `${summary} (+${failed.length - 2} more)` : summary);
        }
        const description = notes.length > 0 ? notes.join(" · ") : undefined;

        if (created.length === 1 && failed.length === 0) {
          toast.success(`Created "${created[0].title || "Untitled"}"${destLabel}`, {
            id: toastId,
            description,
          });
        } else if (created.length > 0 && failed.length === 0) {
          toast.success(`Created ${created.length} notes${destLabel}`, {
            id: toastId,
            description,
          });
        } else if (created.length > 0) {
          const noun = created.length === 1 ? "note" : "notes";
          toast.warning(`Created ${created.length} ${noun}${destLabel}, ${failed.length} failed`, {
            id: toastId,
            description,
          });
        } else {
          toast.error(
            failed.length === 1 ? `Could not create note from "${failed[0].name}"` : "Could not create notes from files",
            {
              id: toastId,
              description: failed[0]?.reason,
            }
          );
        }

        return { created, failed, notebookId };
      } finally {
        activeCountRef.current = Math.max(0, activeCountRef.current - 1);
        setIsImporting(activeCountRef.current > 0);
      }
    },
    [queryClient]
  );

  return { importFiles, isImporting };
}
