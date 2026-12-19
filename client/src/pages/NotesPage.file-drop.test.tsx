import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { toast } from "sonner";
import { Note, NoteListItem, Notebook, Tag } from "@/lib/types";
import { draftOwner, setDraftOwner } from "@/lib/drafts";
import { useRegisterEditorDropZone } from "@/components/layout/FileDropZone";
import { FetchCall, jsonResponse, mockFetch } from "@/test/fetch-mock";
import { LocationProbe, renderWithProviders } from "@/test/render";
import { NotesPage } from "./NotesPage";

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ email: "me@example.com", serverHost: "notes.example.com", logout: vi.fn() }),
}));

const editorDropSpy = vi.fn();

// Lightweight NoteEditor stub that registers itself as an active editor drop zone
vi.mock("@/components/notes/NoteEditor", () => ({
  NoteEditor: ({ note }: { note: Note }) => {
    useRegisterEditorDropZone(true);
    return (
      <div
        data-testid="mock-editor"
        data-file-drop-zone="editor"
        onDrop={(e) => {
          e.preventDefault();
          editorDropSpy(Array.from(e.dataTransfer?.files ?? []).map((f) => f.name));
        }}
      >
        Editing {note.id}
      </div>
    );
  },
}));

const id = (c: string) => c.repeat(32);
const work: Notebook = { id: id("1"), title: "Work", parentId: "", children: [], noteCount: 1 };
const pending: Notebook = { id: id("2"), title: "Pending to sort", parentId: "", children: [], noteCount: 1 };
const locked: Notebook = { id: id("3"), title: "Encrypted", parentId: "", children: [], encrypted: true, noteCount: 0 };
const receiptsTag: Tag = { id: id("a"), title: "receipts", noteCount: 1 };

const fullNote = (c: string, title: string, notebook: Notebook, body: string, tags: Tag[] = []): Note => ({
  id: id(c),
  title,
  body,
  updatedTime: Date.now() - 3_600_000,
  createdTime: Date.now() - 7_200_000,
  parentId: notebook.id,
  notebookId: notebook.id,
  notebookTitle: notebook.title,
  tags,
  isTodo: false,
  todoCompleted: false,
});

const baseNotes = [
  fullNote("b", "Roadmap", work, "## Goals\n\nShip the feature."),
  fullNote("c", "Old Receipt", pending, "Paid.", [receiptsTag]),
];

const listItem = (n: Note): NoteListItem => ({
  id: n.id,
  title: n.title,
  preview: n.body,
  updatedTime: n.updatedTime,
  createdTime: n.createdTime,
  notebookId: n.notebookId,
  parentId: n.parentId,
});

function createFileDataTransfer(files: File[]): DataTransfer {
  return {
    types: ["Files"],
    files,
    items: files.map((file) => ({
      kind: "file",
      type: file.type,
      getAsFile: () => file,
      webkitGetAsEntry: () => ({ isDirectory: false }),
    })),
    dropEffect: "none",
  } as unknown as DataTransfer;
}

function mockApi(
  extraNotes: Note[] = [],
  override?: (call: FetchCall) => Response | undefined,
  options?: { writable?: boolean; notebooks?: Notebook[] }
) {
  const allNotes = [...baseNotes, ...extraNotes];
  const notebooks = options?.notebooks ?? [work, pending, locked];
  const writable = options?.writable ?? true;

  return mockFetch((call) => {
    const answer = override?.(call);
    if (answer) return answer;
    const url = new URL(call.path, "http://localhost");
    if (url.pathname === "/api/account/write-state") {
      return jsonResponse({ writable, reason: writable ? null : "End-to-end encryption is enabled." });
    }
    if (url.pathname === "/api/notebooks") return jsonResponse(notebooks);
    if (url.pathname === "/api/tags") return jsonResponse([receiptsTag]);
    if (url.pathname === "/api/notes" && call.method === "GET") {
      if (url.searchParams.get("is_trash") || url.searchParams.get("is_conflict")) return jsonResponse([]);
      const notebookId = url.searchParams.get("notebookId");
      const tagId = url.searchParams.get("tagId");
      return jsonResponse(
        allNotes
          .filter((n) => !notebookId || n.notebookId === notebookId)
          .filter((n) => !tagId || n.tags.some((t) => t.id === tagId))
          .map(listItem)
      );
    }
    const found = allNotes.find((n) => url.pathname === `/api/notes/${n.id}`);
    if (found && call.method === "GET") return jsonResponse(found);
    return undefined;
  });
}

function renderPage(route: string) {
  return renderWithProviders(
    <>
      <Routes>
        <Route path="/notes" element={<NotesPage />} />
        <Route path="/notes/:id" element={<NotesPage />} />
        <Route path="/notebooks/:id" element={<NotesPage />} />
        <Route path="/notebooks/:notebookId/notes/:id" element={<NotesPage />} />
        <Route path="/trash" element={<NotesPage />} />
      </Routes>
      <LocationProbe />
    </>,
    { route }
  );
}

const location = () => screen.getByTestId("location").textContent;

beforeEach(() => {
  localStorage.clear();
  editorDropSpy.mockReset();
  vi.restoreAllMocks();
  setDraftOwner(draftOwner("me@example.com", "notes.example.com"));
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: query.includes("min-width"),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }))
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("NotesPage drag-and-drop file import", () => {
  it("drops a PDF onto the workspace to create and open a new note in view mode", async () => {
    const resId = id("e");
    const created = fullNote("f", "Tax Bill 2026", work, `[Tax Bill 2026.pdf](:/${resId})`);
    const createdList: Note[] = [];

    const calls = mockApi(createdList, (call) => {
      if (call.method === "POST" && call.path === "/api/resources") {
        return jsonResponse({ id: resId, title: "Tax Bill 2026.pdf", mime: "application/pdf", size: 8 }, 201);
      }
      if (call.method === "POST" && call.path === "/api/notes") {
        createdList.push(created);
        return jsonResponse(created, 201);
      }
      if (call.method === "GET" && call.path === `/api/notes/${created.id}`) {
        return jsonResponse(created);
      }
      return undefined;
    });

    renderPage(`/notebooks/${work.id}`);
    await screen.findByText("Roadmap", { selector: "h3" });

    const pdf = new File(["%PDF-1.4"], "Tax Bill 2026.pdf", { type: "application/pdf" });
    const dt = createFileDataTransfer([pdf]);
    const main = screen.getByRole("main");

    fireEvent.dragEnter(main, { dataTransfer: dt });
    const overlay = await screen.findByRole("region", { name: "Drop files to create a note" });
    expect(within(overlay).getByText("Drop to create a new note")).toBeTruthy();
    expect(within(overlay).getByText("Work")).toBeTruthy();

    fireEvent.drop(overlay, { dataTransfer: dt });

    await waitFor(() => expect(location()).toBe(`/notebooks/${work.id}/notes/${created.id}`));
    expect(screen.queryByRole("region", { name: "Drop files to create a note" })).toBeNull();
    // Opens in view mode (not edit mode) so PDF renders inline immediately
    expect(screen.queryByTestId("mock-editor")).toBeNull();
    expect(calls.find((c) => c.method === "POST" && c.path === "/api/notes")?.body).toEqual({
      parentId: work.id,
      title: "Tax Bill 2026",
      body: `[Tax Bill 2026.pdf](:/${resId})`,
    });
  });

  it("drops a PDF directly onto a sidebar notebook row and navigates there", async () => {
    const resId = id("e");
    const created = fullNote("f", "Scan", pending, `[Scan.pdf](:/${resId})`);

    const calls = mockApi([], (call) => {
      if (call.method === "POST" && call.path === "/api/resources") {
        return jsonResponse({ id: resId, title: "Scan.pdf", mime: "application/pdf", size: 8 }, 201);
      }
      if (call.method === "POST" && call.path === "/api/notes") {
        return jsonResponse(created, 201);
      }
      if (call.method === "GET" && call.path === `/api/notes/${created.id}`) {
        return jsonResponse(created);
      }
      return undefined;
    });

    renderPage(`/notebooks/${work.id}`);
    await screen.findByText("Roadmap", { selector: "h3" });

    const pendingRow = document.querySelector(`[data-notebook-drop-target="${pending.id}"]`) as HTMLElement;
    expect(pendingRow).toBeTruthy();

    const pdf = new File(["%PDF-1.4"], "Scan.pdf", { type: "application/pdf" });
    const dt = createFileDataTransfer([pdf]);

    fireEvent.dragEnter(pendingRow, { dataTransfer: dt });
    expect(within(pendingRow).getByText("Drop")).toBeTruthy();
    // Main overlay stays hidden while targeting a specific sidebar notebook
    expect(screen.queryByRole("region", { name: "Drop files to create a note" })).toBeNull();

    fireEvent.drop(pendingRow, { dataTransfer: dt });

    await waitFor(() => expect(location()).toBe(`/notebooks/${pending.id}/notes/${created.id}`));
    expect(calls.find((c) => c.method === "POST" && c.path === "/api/notes")?.body).toEqual({
      parentId: pending.id,
      title: "Scan",
      body: `[Scan.pdf](:/${resId})`,
    });
  });

  it("refuses drops onto an encrypted notebook in the sidebar", async () => {
    const errorSpy = vi.spyOn(toast, "error");
    const calls = mockApi();

    renderPage(`/notebooks/${work.id}`);
    await screen.findByText("Roadmap", { selector: "h3" });

    const lockedRow = document.querySelector(`[data-notebook-drop-target="${locked.id}"]`) as HTMLElement;
    const pdf = new File(["%PDF-1.4"], "secret.pdf", { type: "application/pdf" });
    const dt = createFileDataTransfer([pdf]);

    fireEvent.dragEnter(lockedRow, { dataTransfer: dt });
    expect(within(lockedRow).getByText("Locked")).toBeTruthy();

    fireEvent.drop(lockedRow, { dataTransfer: dt });

    await waitFor(() => expect(errorSpy).toHaveBeenCalled());
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("combines multiple files into 1 note when dropped on the combine zone", async () => {
    const res1 = id("d");
    const res2 = id("e");
    const created = fullNote("f", "page-1 (+1 file)", pending, `![page-1.png](:/${res1})\n\n[page-2.pdf](:/${res2})`);

    let uploadNum = 0;
    const calls = mockApi([], (call) => {
      if (call.method === "POST" && call.path === "/api/resources") {
        uploadNum += 1;
        return uploadNum === 1
          ? jsonResponse({ id: res1, title: "page-1.png", mime: "image/png", size: 4 }, 201)
          : jsonResponse({ id: res2, title: "page-2.pdf", mime: "application/pdf", size: 8 }, 201);
      }
      if (call.method === "POST" && call.path === "/api/notes") return jsonResponse(created, 201);
      if (call.method === "GET" && call.path === `/api/notes/${created.id}`) return jsonResponse(created);
      return undefined;
    });

    // On All Notes, destination defaults to "Pending to sort"
    renderPage("/notes");
    await screen.findByText("Roadmap", { selector: "h3" });

    const files = [
      new File(["png!"], "page-1.png", { type: "image/png" }),
      new File(["%PDF-1.4"], "page-2.pdf", { type: "application/pdf" }),
    ];
    const dt = createFileDataTransfer(files);
    const main = screen.getByRole("main");

    fireEvent.dragEnter(main, { dataTransfer: dt });
    const overlay = await screen.findByRole("region", { name: "Drop files to create a note" });
    expect(within(overlay).getByText("Drop to create 2 notes")).toBeTruthy();
    expect(within(overlay).getByText("Pending to sort")).toBeTruthy();

    const combineZone = overlay.querySelector('[data-file-drop-mode="combined"]') as HTMLElement;
    expect(combineZone).toBeTruthy();
    fireEvent.dragEnter(combineZone, { dataTransfer: dt });
    fireEvent.drop(combineZone, { dataTransfer: dt });

    await waitFor(() => expect(location()).toBe(`/notes/${created.id}`));
    const noteCreates = calls.filter((c) => c.method === "POST" && c.path === "/api/notes");
    expect(noteCreates).toHaveLength(1);
    expect(noteCreates[0].body).toEqual({
      parentId: pending.id,
      title: "page-1 (+1 file)",
      body: `![page-1.png](:/${res1})\n\n[page-2.pdf](:/${res2})`,
    });
  });

  it("tags dropped notes automatically when dropping inside a tag view", async () => {
    const resId = id("e");
    const created = fullNote("f", "Dinner", pending, `[Dinner.pdf](:/${resId})`);
    const tagged = { ...created, tags: [receiptsTag] };

    const calls = mockApi([], (call) => {
      if (call.method === "POST" && call.path === "/api/resources") {
        return jsonResponse({ id: resId, title: "Dinner.pdf", mime: "application/pdf", size: 8 }, 201);
      }
      if (call.method === "POST" && call.path === "/api/notes") return jsonResponse(created, 201);
      if (call.method === "POST" && call.path === `/api/notes/${created.id}/tags`) return jsonResponse(tagged, 200);
      if (call.method === "GET" && call.path === `/api/notes/${created.id}`) return jsonResponse(tagged);
      return undefined;
    });

    renderPage(`/notes?tag=${receiptsTag.id}`);
    await screen.findByText("Old Receipt", { selector: "h3" });

    const pdf = new File(["%PDF-1.4"], "Dinner.pdf", { type: "application/pdf" });
    const dt = createFileDataTransfer([pdf]);
    const main = screen.getByRole("main");

    fireEvent.dragEnter(main, { dataTransfer: dt });
    const overlay = await screen.findByRole("region", { name: "Drop files to create a note" });
    expect(within(overlay).getByText("receipts")).toBeTruthy();

    fireEvent.drop(overlay, { dataTransfer: dt });

    await waitFor(() => expect(location()).toBe(`/notes/${created.id}?tag=${receiptsTag.id}`));
    expect(calls.find((c) => c.path === `/api/notes/${created.id}/tags`)?.body).toEqual({ title: "receipts" });
  });

  it("imports files picked from New -> From file…", async () => {
    const resId = id("e");
    const created = fullNote("f", "Contract", work, `[Contract.pdf](:/${resId})`);

    const calls = mockApi([], (call) => {
      if (call.method === "POST" && call.path === "/api/resources") {
        return jsonResponse({ id: resId, title: "Contract.pdf", mime: "application/pdf", size: 8 }, 201);
      }
      if (call.method === "POST" && call.path === "/api/notes") return jsonResponse(created, 201);
      if (call.method === "GET" && call.path === `/api/notes/${created.id}`) return jsonResponse(created);
      return undefined;
    });

    renderPage(`/notebooks/${work.id}`);
    await screen.findByText("Roadmap", { selector: "h3" });

    fireEvent.keyDown(screen.getByRole("button", { name: "Create new note" }), { key: "Enter" });
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "From file…" }));

    const fileInput = screen.getByLabelText("Import files as notes") as HTMLInputElement;
    const pdf = new File(["%PDF-1.4"], "Contract.pdf", { type: "application/pdf" });
    fireEvent.change(fileInput, { target: { files: [pdf] } });

    await waitFor(() => expect(location()).toBe(`/notebooks/${work.id}/notes/${created.id}`));
    expect(calls.find((c) => c.method === "POST" && c.path === "/api/notes")?.body).toEqual({
      parentId: work.id,
      title: "Contract",
      body: `[Contract.pdf](:/${resId})`,
    });
  });

  it("does not intercept drops inside an active editor, while still allowing drops on the note list", async () => {
    const created = fullNote("e", "", work, "");
    const uploadedId = id("9");
    const droppedNote = fullNote("8", "Slip", work, `[Slip.pdf](:/${uploadedId})`);

    const calls = mockApi([], (call) => {
      if (call.method === "POST" && call.path === "/api/resources") {
        return jsonResponse({ id: uploadedId, title: "Slip.pdf", mime: "application/pdf", size: 8 }, 201);
      }
      if (call.method === "POST" && call.path === "/api/notes") {
        const body = call.body as { title?: string };
        return jsonResponse(body.title ? droppedNote : created, 201);
      }
      if (call.method === "GET" && call.path === `/api/notes/${created.id}`) return jsonResponse(created);
      if (call.method === "GET" && call.path === `/api/notes/${droppedNote.id}`) return jsonResponse(droppedNote);
      return undefined;
    });

    renderPage(`/notebooks/${work.id}`);
    await screen.findByText("Roadmap", { selector: "h3" });

    // Create a blank note so NoteEditor mounts
    fireEvent.keyDown(screen.getByRole("button", { name: "Create new note" }), { key: "Enter" });
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Note" }));
    const editor = await screen.findByTestId("mock-editor");

    // Dragging and dropping on the active editor goes to the editor, NOT new-note import
    const inlineFile = new File(["%PDF-1.4"], "Inline.pdf", { type: "application/pdf" });
    const inlineDt = createFileDataTransfer([inlineFile]);
    fireEvent.dragEnter(editor, { dataTransfer: inlineDt });
    expect(screen.queryByRole("region", { name: "Drop files to create a note" })).toBeNull();
    fireEvent.drop(editor, { dataTransfer: inlineDt });
    expect(editorDropSpy).toHaveBeenCalledWith(["Inline.pdf"]);
    expect(calls.filter((c) => c.path === "/api/resources")).toHaveLength(0);

    // Dragging over the NoteList column shows the compact new-note overlay and creates a note
    const noteListEl = document.querySelector('[data-file-drop-zone="notelist"]') as HTMLElement;
    const listFile = new File(["%PDF-1.4"], "Slip.pdf", { type: "application/pdf" });
    const listDt = createFileDataTransfer([listFile]);
    fireEvent.dragEnter(noteListEl, { dataTransfer: listDt });
    const overlay = await screen.findByRole("region", { name: "Drop files to create a note" });
    fireEvent.drop(overlay, { dataTransfer: listDt });

    await waitFor(() => expect(location()).toBe(`/notebooks/${work.id}/notes/${droppedNote.id}`));
  });

  it("ignores file drops on read-only (E2EE) accounts", async () => {
    const calls = mockApi([], undefined, { writable: false });

    renderPage(`/notebooks/${work.id}`);
    await screen.findByText("Roadmap", { selector: "h3" });

    const pdf = new File(["%PDF-1.4"], "blocked.pdf", { type: "application/pdf" });
    const dt = createFileDataTransfer([pdf]);
    const main = screen.getByRole("main");

    fireEvent.dragEnter(main, { dataTransfer: dt });
    expect(screen.queryByRole("region", { name: "Drop files to create a note" })).toBeNull();
    fireEvent.drop(main, { dataTransfer: dt });

    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });
});
