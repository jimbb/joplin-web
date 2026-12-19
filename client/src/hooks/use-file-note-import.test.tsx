import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { resetConnection } from "@/lib/connection";
import { FetchCall, jsonResponse, mockFetch } from "@/test/fetch-mock";
import type { Note } from "@/lib/types";
import { MAX_DROP_FILE_BYTES } from "@/lib/file-drop";
import { ImportFilesResult, useFileNoteImport } from "./use-file-note-import";

const NB_ID = "1".repeat(32);

function makeNote(idChar: string, title: string, body: string, parentId = NB_ID): Note {
  return {
    id: idChar.repeat(32),
    title,
    body,
    updatedTime: 2000,
    createdTime: 1000,
    parentId,
    notebookId: parentId,
    notebookTitle: "Pending to sort",
    tags: [],
    isTodo: false,
    todoCompleted: false,
  };
}

let queryClient: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  resetConnection();
  vi.restoreAllMocks();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
});

describe("useFileNoteImport", () => {
  it("uploads a PDF and creates a note with an inline PDF link and background OCR feedback", async () => {
    const resId = "a".repeat(32);
    const createdNote = makeNote("b", "HSBC Statement", `[HSBC Statement.pdf](:/${resId})`);
    const successSpy = vi.spyOn(toast, "success");

    const calls = mockFetch((call: FetchCall) => {
      if (call.method === "POST" && call.path === "/api/resources") {
        return jsonResponse(
          { id: resId, title: "HSBC Statement.pdf", mime: "application/pdf", size: 8, ocrStatus: "pending" },
          201
        );
      }
      if (call.method === "POST" && call.path === "/api/notes") {
        return jsonResponse(createdNote, 201);
      }
      return undefined;
    });

    const { result } = renderHook(() => useFileNoteImport(), { wrapper });
    const pdf = new File(["%PDF-1.4"], "HSBC Statement.pdf", { type: "application/pdf" });

    let outcome: ImportFilesResult | undefined;
    await act(async () => {
      outcome = await result.current.importFiles({
        files: [pdf],
        notebookId: NB_ID,
        notebookTitle: "Pending to sort",
      });
    });

    expect(outcome).toEqual({ created: [createdNote], failed: [], notebookId: NB_ID });
    expect(calls.filter((c) => c.path === "/api/resources")).toHaveLength(1);
    const createCall = calls.find((c) => c.method === "POST" && c.path === "/api/notes");
    expect(createCall?.body).toEqual({
      parentId: NB_ID,
      title: "HSBC Statement",
      body: `[HSBC Statement.pdf](:/${resId})`,
    });
    expect(successSpy).toHaveBeenCalledWith(
      'Created "HSBC Statement" in "Pending to sort"',
      expect.objectContaining({ description: "OCR running in background" })
    );
  });

  it("imports Markdown and plain text files directly into the note body without uploading a resource", async () => {
    const createdNote = makeNote("c", "Meeting Notes", "# Agenda\n\n- Review Q4");
    const calls = mockFetch((call) => {
      if (call.method === "POST" && call.path === "/api/notes") {
        return jsonResponse(createdNote, 201);
      }
      return undefined;
    });

    const { result } = renderHook(() => useFileNoteImport(), { wrapper });
    const md = new File(["# Agenda\n\n- Review Q4"], "Meeting Notes.md", { type: "text/markdown" });

    await act(async () => {
      await result.current.importFiles({ files: [md], notebookId: NB_ID, notebookTitle: "Work" });
    });

    expect(calls.filter((c) => c.path === "/api/resources")).toHaveLength(0);
    expect(calls.find((c) => c.path === "/api/notes")?.body).toEqual({
      parentId: NB_ID,
      title: "Meeting Notes",
      body: "# Agenda\n\n- Review Q4",
    });
  });

  it("combines multiple files into a single note when mode is combined and applies tag", async () => {
    const imgId = "e".repeat(32);
    const pdfId = "f".repeat(32);
    const created = makeNote("9", "photo (+1 file)", `![photo.png](:/${imgId})\n\n[doc.pdf](:/${pdfId})`);
    const tagged: Note = { ...created, tags: [{ id: "7".repeat(32), title: "receipts", noteCount: 1 }] };

    let uploadIndex = 0;
    const calls = mockFetch((call) => {
      if (call.method === "POST" && call.path === "/api/resources") {
        uploadIndex += 1;
        return uploadIndex === 1
          ? jsonResponse({ id: imgId, title: "photo.png", mime: "image/png", size: 4 }, 201)
          : jsonResponse({ id: pdfId, title: "doc.pdf", mime: "application/pdf", size: 8 }, 201);
      }
      if (call.method === "POST" && call.path === "/api/notes") return jsonResponse(created, 201);
      if (call.method === "POST" && call.path === `/api/notes/${created.id}/tags`) return jsonResponse(tagged, 200);
      return undefined;
    });

    const { result } = renderHook(() => useFileNoteImport(), { wrapper });
    const img = new File(["png!"], "photo.png", { type: "image/png" });
    const pdf = new File(["%PDF-1.4"], "doc.pdf", { type: "application/pdf" });

    let outcome: ImportFilesResult | undefined;
    await act(async () => {
      outcome = await result.current.importFiles({
        files: [img, pdf],
        notebookId: NB_ID,
        notebookTitle: "Personal",
        tagTitle: "receipts",
        mode: "combined",
      });
    });

    expect(outcome).toEqual({ created: [tagged], failed: [], notebookId: NB_ID });
    const noteCalls = calls.filter((c) => c.method === "POST" && c.path === "/api/notes");
    expect(noteCalls).toHaveLength(1);
    expect(noteCalls[0].body).toEqual({
      parentId: NB_ID,
      title: "photo (+1 file)",
      body: `![photo.png](:/${imgId})\n\n[doc.pdf](:/${pdfId})`,
    });
    expect(calls.find((c) => c.path === `/api/notes/${created.id}/tags`)?.body).toEqual({ title: "receipts" });
  });

  it("cleans up uploaded resources when createNote fails", async () => {
    const resId = "d".repeat(32);
    const calls = mockFetch((call) => {
      if (call.method === "POST" && call.path === "/api/resources") {
        return jsonResponse({ id: resId, title: "scan.pdf", mime: "application/pdf", size: 8 }, 201);
      }
      if (call.method === "POST" && call.path === "/api/notes") {
        return jsonResponse({ error: "Notebook is encrypted" }, 422);
      }
      if (call.method === "DELETE" && call.path === `/api/resources/${resId}`) {
        return jsonResponse(null, 204);
      }
      return undefined;
    });

    const { result } = renderHook(() => useFileNoteImport(), { wrapper });
    const pdf = new File(["%PDF-1.4"], "scan.pdf", { type: "application/pdf" });

    let outcome: ImportFilesResult | undefined;
    await act(async () => {
      outcome = await result.current.importFiles({ files: [pdf], notebookId: NB_ID });
    });

    expect(outcome?.created).toEqual([]);
    expect(outcome?.failed).toHaveLength(1);
    expect(calls.some((c) => c.method === "DELETE" && c.path === `/api/resources/${resId}`)).toBe(true);
  });

  it("rejects oversized files before making any network calls", async () => {
    const errorSpy = vi.spyOn(toast, "error");
    const calls = mockFetch(() => undefined);
    const huge = new File(["x"], "movie.pdf", { type: "application/pdf" });
    Object.defineProperty(huge, "size", { value: MAX_DROP_FILE_BYTES + 1 });

    const { result } = renderHook(() => useFileNoteImport(), { wrapper });
    let outcome: ImportFilesResult | undefined;
    await act(async () => {
      outcome = await result.current.importFiles({ files: [huge], notebookId: NB_ID });
    });

    expect(outcome?.created).toEqual([]);
    expect(calls).toHaveLength(0);
    expect(errorSpy).toHaveBeenCalled();
  });
});
