import { describe, expect, it } from "vitest";
import {
  MAX_DROP_FILE_BYTES,
  MAX_DROP_FILES_PER_BATCH,
  MAX_INLINE_TEXT_BYTES,
  buildAttachmentMarkdown,
  combinedNoteTitle,
  countDraggedFiles,
  extractDroppedFiles,
  formatByteSize,
  hasDraggedFiles,
  isInlineTextFile,
  isRenderableImageMime,
  noteTitleFromFileName,
  resolveDropNotebook,
  validateDropFiles,
} from "./file-drop";
import type { Notebook } from "./types";

function makeFile(name: string, content: BlobPart = "hello", type = ""): File {
  return new File([content], name, { type });
}

function makeSizedFile(name: string, size: number, type = "application/pdf"): File {
  const file = new File(["x"], name, { type });
  Object.defineProperty(file, "size", { value: size });
  return file;
}

describe("file-drop helpers", () => {
  it("formats byte sizes cleanly", () => {
    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(1536)).toBe("1.5 KB");
    expect(formatByteSize(240 * 1024)).toBe("240 KB");
    expect(formatByteSize(25 * 1024 * 1024)).toBe("25.0 MB");
  });

  it("distinguishes file drags from internal text/link drags", () => {
    expect(hasDraggedFiles(null)).toBe(false);
    expect(hasDraggedFiles({ types: ["text/plain"], items: [], files: [] } as unknown as DataTransfer)).toBe(false);
    expect(hasDraggedFiles({ types: ["Files"], items: [], files: [] } as unknown as DataTransfer)).toBe(true);
    expect(
      hasDraggedFiles({
        types: [],
        items: [{ kind: "file" }],
        files: [],
      } as unknown as DataTransfer)
    ).toBe(true);
  });

  it("estimates dragged file counts with safe fallback", () => {
    expect(
      countDraggedFiles({
        types: ["Files"],
        items: [{ kind: "file" }, { kind: "file" }, { kind: "string" }],
        files: [],
      } as unknown as DataTransfer)
    ).toBe(2);
    expect(countDraggedFiles({ types: ["Files"], items: [], files: [] } as unknown as DataTransfer)).toBe(1);
    expect(countDraggedFiles({ types: ["text/plain"], items: [], files: [] } as unknown as DataTransfer)).toBe(0);
  });

  it("extracts dropped files and skips dropped directories", () => {
    const pdf = makeFile("statement.pdf", "%PDF-1.4", "application/pdf");
    const dt = {
      items: [
        {
          kind: "file",
          webkitGetAsEntry: () => ({ isDirectory: true }),
          getAsFile: () => makeFile("Folder", ""),
        },
        {
          kind: "file",
          webkitGetAsEntry: () => ({ isDirectory: false }),
          getAsFile: () => pdf,
        },
      ],
      files: [pdf],
    } as unknown as DataTransfer;

    const extracted = extractDroppedFiles(dt);
    expect(extracted.files).toEqual([pdf]);
    expect(extracted.skippedDirectories).toBe(1);
  });

  it("derives clean note titles from filenames", () => {
    expect(noteTitleFromFileName("2026-12 Statement.pdf")).toBe("2026-12 Statement");
    expect(noteTitleFromFileName("report.v2.pdf")).toBe("report.v2");
    expect(noteTitleFromFileName(".env")).toBe(".env");
    expect(noteTitleFromFileName("README")).toBe("README");
    expect(noteTitleFromFileName("folder/sub\\invoice.pdf")).toBe("invoice");
    expect(noteTitleFromFileName("   ")).toBe("Untitled file");
  });

  it("builds combined titles for multi-file drops", () => {
    expect(combinedNoteTitle([])).toBe("Imported files");
    expect(combinedNoteTitle([{ name: "tax.pdf" }])).toBe("tax");
    expect(combinedNoteTitle([{ name: "receipt-1.jpg" }, { name: "receipt-2.jpg" }])).toBe("receipt-1 (+1 file)");
    expect(
      combinedNoteTitle([{ name: "a.pdf" }, { name: "b.pdf" }, { name: "c.pdf" }])
    ).toBe("a (+2 files)");
  });

  it("classifies inline text files vs attachments", () => {
    expect(isInlineTextFile(makeFile("notes.md", "# Hi", "text/markdown"))).toBe(true);
    expect(isInlineTextFile(makeFile("draft.markdown", "Hi", ""))).toBe(true);
    expect(isInlineTextFile(makeFile("todo.txt", "buy milk", "text/plain"))).toBe(true);
    expect(isInlineTextFile(makeSizedFile("huge.txt", MAX_INLINE_TEXT_BYTES + 1, "text/plain"))).toBe(false);
    expect(isInlineTextFile(makeFile("empty.md", "", "text/markdown"))).toBe(false);
    expect(isInlineTextFile(makeFile("doc.pdf", "%PDF", "application/pdf"))).toBe(false);
    expect(isInlineTextFile(makeFile("data.json", "{}", "application/json"))).toBe(false);
  });

  it("detects renderable image MIME types", () => {
    expect(isRenderableImageMime("image/png")).toBe(true);
    expect(isRenderableImageMime("image/jpeg; charset=binary")).toBe(true);
    expect(isRenderableImageMime("image/svg+xml")).toBe(true);
    expect(isRenderableImageMime("image/heic")).toBe(false);
    expect(isRenderableImageMime("application/pdf")).toBe(false);
  });

  it("builds attachment Markdown links correctly per file type", () => {
    const rid = "a".repeat(32);
    expect(
      buildAttachmentMarkdown({ id: rid, title: "Bank [2026].pdf", mime: "application/pdf" }, "fallback.pdf")
    ).toBe(`[Bank (2026).pdf](:/${rid})`);
    // Ensures .pdf suffix when PDF MIME was sniffed on an extensionless file
    expect(
      buildAttachmentMarkdown({ id: rid, title: "statement", mime: "application/pdf" }, "statement")
    ).toBe(`[statement.pdf](:/${rid})`);
    expect(
      buildAttachmentMarkdown({ id: rid, title: "photo.png", mime: "image/png" }, "photo.png")
    ).toBe(`![photo.png](:/${rid})`);
    expect(
      buildAttachmentMarkdown({ id: rid, title: "photo.heic", mime: "image/heic" }, "photo.heic")
    ).toBe(`[photo.heic](:/${rid})`);
    expect(
      buildAttachmentMarkdown({ id: rid, title: "budget.xlsx", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }, "budget.xlsx")
    ).toBe(`[budget.xlsx](:/${rid})`);
  });

  it("validates empty, oversized, directory, and over-limit batches", () => {
    const ok = makeFile("ok.pdf", "%PDF-1.4", "application/pdf");
    const empty = makeFile("empty.pdf", "", "application/pdf");
    const big = makeSizedFile("big.pdf", MAX_DROP_FILE_BYTES + 1024);

    const res = validateDropFiles([ok, empty, big], 1);
    expect(res.valid).toEqual([ok]);
    expect(res.errors).toHaveLength(3);
    expect(res.errors[0]).toMatch(/Skipped 1 folder/);
    expect(res.errors[1]).toMatch(/empty/);
    expect(res.errors[2]).toMatch(/too large/);

    const many = Array.from({ length: MAX_DROP_FILES_PER_BATCH + 3 }, (_, i) => makeFile(`f-${i}.pdf`, "%PDF"));
    const capped = validateDropFiles(many);
    expect(capped.valid).toHaveLength(MAX_DROP_FILES_PER_BATCH);
    expect(capped.errors[0]).toMatch(/3 skipped/);
  });

  it("resolves destination notebook preferring selected, then Inbox, then Pending to sort", () => {
    const nb = (c: string, title: string, encrypted = false): Notebook => ({
      id: c.repeat(32),
      title,
      parentId: "",
      children: [],
      noteCount: 0,
      encrypted,
    });
    const work = nb("1", "Work");
    const pending = nb("2", "Pending to sort");
    const inbox = nb("3", "Inbox");
    const secret = nb("4", "Secret", true);

    expect(resolveDropNotebook([work, pending], work.id)).toEqual({ notebook: work, blockedReason: null });
    expect(resolveDropNotebook([work, secret], secret.id)).toEqual({ notebook: null, blockedReason: "encrypted" });
    expect(resolveDropNotebook([work, pending, inbox], null)).toEqual({ notebook: inbox, blockedReason: null });
    expect(resolveDropNotebook([work, pending], null)).toEqual({ notebook: pending, blockedReason: null });
    expect(resolveDropNotebook([work], null)).toEqual({ notebook: work, blockedReason: null });
    expect(resolveDropNotebook([secret], null)).toEqual({ notebook: null, blockedReason: "no-notebooks" });
  });
});
