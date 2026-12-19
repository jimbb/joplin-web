import { findNotebookById, flattenNotebooks } from "@/lib/notebooks";
import { resourceLink } from "@/lib/markdown-format";
import type { Notebook } from "@/lib/types";

/** Largest single file accepted for upload (matches server MAX_UPLOAD_BYTES = 25 MB). */
export const MAX_DROP_FILE_BYTES = 25 * 1024 * 1024;

/** Maximum number of files imported from a single drop or file picker batch. */
export const MAX_DROP_FILES_PER_BATCH = 20;

/** Plain-text / Markdown files up to 1 MB are imported directly as readable note text. */
export const MAX_INLINE_TEXT_BYTES = 1 * 1024 * 1024;

const INLINE_TEXT_EXTENSIONS = new Set(["md", "markdown", "txt"]);
const INLINE_TEXT_MIMES = new Set(["text/markdown", "text/x-markdown", "text/plain"]);

/** Image MIME types browsers render reliably in `<img>` (HEIC/HEIF stay download links). */
const RENDERABLE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/avif",
  "image/svg+xml",
  "image/x-icon",
  "image/vnd.microsoft.icon",
]);

/** Formats a byte count for user-facing validation messages (e.g. `1.4 MB`). */
export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb < 10 ? mb.toFixed(1) : mb.toFixed(1)} MB`;
}

/** Returns true when a drag event carries OS files (ignoring internal text/link drags). */
export function hasDraggedFiles(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false;
  if (dataTransfer.types && Array.from(dataTransfer.types).includes("Files")) return true;
  if (dataTransfer.items && Array.from(dataTransfer.items).some((item) => item.kind === "file")) return true;
  return Boolean(dataTransfer.files && dataTransfer.files.length > 0);
}

/**
 * Estimates how many files are being dragged during dragenter/dragover.
 * Falls back to 1 when the browser exposes `"Files"` in `types` without `items`.
 */
export function countDraggedFiles(dataTransfer: DataTransfer | null | undefined): number {
  if (!dataTransfer) return 0;
  if (dataTransfer.items && dataTransfer.items.length > 0) {
    const fileItems = Array.from(dataTransfer.items).filter((item) => item.kind === "file");
    if (fileItems.length > 0) return fileItems.length;
  }
  if (dataTransfer.files && dataTransfer.files.length > 0) {
    return dataTransfer.files.length;
  }
  return hasDraggedFiles(dataTransfer) ? 1 : 0;
}

function isDirectoryEntry(item: DataTransferItem): boolean {
  try {
    return Boolean(item.webkitGetAsEntry?.()?.isDirectory);
  } catch {
    return false;
  }
}

/**
 * Extracts dropped files from a DataTransfer while skipping dropped folders when the browser
 * exposes `webkitGetAsEntry()`.
 */
export function extractDroppedFiles(dataTransfer: DataTransfer | null | undefined): {
  files: File[];
  skippedDirectories: number;
} {
  if (!dataTransfer) return { files: [], skippedDirectories: 0 };

  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  if (items.length > 0 && items.some((item) => item.kind === "file")) {
    const files: File[] = [];
    let skippedDirectories = 0;
    for (const item of items) {
      if (item.kind !== "file") continue;
      if (isDirectoryEntry(item)) {
        skippedDirectories += 1;
        continue;
      }
      const file = item.getAsFile?.();
      if (file) files.push(file);
    }
    if (files.length > 0 || skippedDirectories > 0) {
      return { files, skippedDirectories };
    }
  }

  return {
    files: Array.from(dataTransfer.files ?? []),
    skippedDirectories: 0,
  };
}

function stripControlChars(input: string): string {
  let out = "";
  let prevSpace = false;
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) {
      if (!prevSpace) {
        out += " ";
        prevSpace = true;
      }
    } else {
      out += ch;
      prevSpace = false;
    }
  }
  return out;
}

/** Derives a clean note title from a filename by stripping its final extension when present. */
export function noteTitleFromFileName(fileName: string | undefined | null, fallback = "Untitled file"): string {
  const cleaned = stripControlChars(fileName ?? "")
    .replace(/^.*[\\/]/, "")
    .trim();
  if (!cleaned) return fallback;
  const dot = cleaned.lastIndexOf(".");
  // Keep dotfiles like ".env" intact; only strip when there is a non-empty stem and extension
  const stem = dot > 0 && dot < cleaned.length - 1 ? cleaned.slice(0, dot).trim() : cleaned;
  return (stem || cleaned).slice(0, 120);
}

/** Builds a concise title for a single note combining multiple dropped files. */
export function combinedNoteTitle(files: ReadonlyArray<{ name: string }>): string {
  if (files.length === 0) return "Imported files";
  const first = noteTitleFromFileName(files[0].name);
  if (files.length === 1) return first;
  const rest = files.length - 1;
  return `${first} (+${rest} ${rest === 1 ? "file" : "files"})`.slice(0, 120);
}

function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

/**
 * Whether a dropped file should be imported directly as note body text rather than an attachment.
 * Limited to `.md`, `.markdown`, and `.txt` up to 1 MB so binary/structured files stay intact.
 */
export function isInlineTextFile(file: Pick<File, "name" | "type" | "size">): boolean {
  if (file.size <= 0 || file.size > MAX_INLINE_TEXT_BYTES) return false;
  const ext = fileExtension(file.name);
  if (INLINE_TEXT_EXTENSIONS.has(ext)) return true;
  if (!ext) {
    const mime = (file.type || "").split(";")[0].trim().toLowerCase();
    return INLINE_TEXT_MIMES.has(mime);
  }
  return false;
}

/** Whether a MIME type should be embedded as Markdown image syntax `![name](:/id)`. */
export function isRenderableImageMime(mime: string | undefined | null): boolean {
  const clean = (mime ?? "").split(";")[0].trim().toLowerCase();
  return RENDERABLE_IMAGE_MIMES.has(clean);
}

/**
 * Formats the Markdown reference for an uploaded attachment resource.
 * PDFs ensure a `.pdf` suffix in the link label so `MarkdownRenderer` shows the inline viewer.
 */
export function buildAttachmentMarkdown(
  resource: { id: string; title: string; mime: string },
  fallbackName: string
): string {
  const mime = (resource.mime || "").split(";")[0].trim().toLowerCase();
  let label = (resource.title || fallbackName || "file").replace(/[\r\n]+/g, " ").trim() || "file";
  if (mime === "application/pdf" && !/\.pdf$/i.test(label)) {
    label = `${label}.pdf`;
  }
  return resourceLink({ id: resource.id, title: label }, isRenderableImageMime(mime), false);
}

export interface ValidatedDropBatch {
  valid: File[];
  errors: string[];
}

/** Validates dropped/selected files against emptiness, 25 MB size cap, and per-batch count cap. */
export function validateDropFiles(files: File[], skippedDirectories = 0): ValidatedDropBatch {
  const valid: File[] = [];
  const errors: string[] = [];

  if (skippedDirectories > 0) {
    errors.push(
      skippedDirectories === 1
        ? "Skipped 1 folder (drop individual files instead)"
        : `Skipped ${skippedDirectories} folders (drop individual files instead)`
    );
  }

  for (const file of files) {
    const name = file.name || "Untitled file";
    if (file.size === 0) {
      errors.push(`"${name}" is empty`);
      continue;
    }
    if (file.size > MAX_DROP_FILE_BYTES) {
      errors.push(`"${name}" is too large (${formatByteSize(file.size)}; max ${formatByteSize(MAX_DROP_FILE_BYTES)})`);
      continue;
    }
    if (valid.length >= MAX_DROP_FILES_PER_BATCH) {
      continue;
    }
    valid.push(file);
  }

  const eligibleCount = files.filter((f) => f.size > 0 && f.size <= MAX_DROP_FILE_BYTES).length;
  if (eligibleCount > MAX_DROP_FILES_PER_BATCH) {
    const excess = eligibleCount - MAX_DROP_FILES_PER_BATCH;
    errors.push(
      `Only the first ${MAX_DROP_FILES_PER_BATCH} files will be imported (${excess} skipped)`
    );
  }

  return { valid, errors };
}

export interface DropNotebookResolution {
  notebook: Notebook | null;
  blockedReason: "encrypted" | "no-notebooks" | null;
}

/**
 * Picks the destination notebook for a workspace drop:
 * 1. When a specific notebook is active (`preferredNotebookId`), uses it (or reports `"encrypted"` if locked).
 * 2. Otherwise prefers `"Inbox"`, then `"Pending to sort"`, then the first writable notebook.
 */
export function resolveDropNotebook(
  notebooks: Notebook[] | undefined,
  preferredNotebookId?: string | null
): DropNotebookResolution {
  if (preferredNotebookId) {
    const selected = findNotebookById(notebooks, preferredNotebookId);
    if (selected) {
      if (selected.encrypted) {
        return { notebook: null, blockedReason: "encrypted" };
      }
      return { notebook: selected, blockedReason: null };
    }
  }

  const writable = flattenNotebooks(notebooks).filter((nb) => !nb.encrypted);
  if (writable.length === 0) {
    return { notebook: null, blockedReason: "no-notebooks" };
  }

  const lower = (s: string) => s.trim().toLowerCase();
  const inbox =
    writable.find((nb) => lower(nb.title) === "inbox") ??
    writable.find((nb) => lower(nb.title) === "pending to sort");
  const picked = inbox ?? writable[0];

  return { notebook: findNotebookById(notebooks, picked.id), blockedReason: null };
}
