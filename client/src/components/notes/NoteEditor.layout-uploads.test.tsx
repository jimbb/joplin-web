import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { Note } from "@/lib/types";
import { draftOwner, findRestorableDraft, setDraftOwner } from "@/lib/drafts";
import { resetConnection } from "@/lib/connection";
import { FetchCall, jsonResponse, mockFetch } from "@/test/fetch-mock";
import { NoteEditor } from "./NoteEditor";
import { toast } from "sonner";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn(), dismiss: vi.fn() },
}));
// Desktop width, so Split is available
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

const NOTE_ID = "0123456789abcdef0123456789abcdef";
const RESOURCE_ID = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4";

const newNote: Note = {
  id: NOTE_ID,
  title: "",
  body: "",
  updatedTime: 1000,
  createdTime: 1000,
  parentId: "f".repeat(32),
  notebookId: "f".repeat(32),
  notebookTitle: "Work",
  tags: [],
  isTodo: false,
  todoCompleted: false,
  markupLanguage: 1,
};

/** Upload and save endpoints; the upload answers only once `release` is called */
function mockServer(note: Note) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const calls = mockFetch(async (call: FetchCall) => {
    if (call.method === "POST" && call.path === "/api/resources") {
      await gate;
      return jsonResponse({ id: RESOURCE_ID, title: "report.pdf", mime: "application/pdf", size: 8 }, 201);
    }
    if (call.method === "PUT" && call.path === `/api/notes/${NOTE_ID}`) {
      return jsonResponse({ ...note, ...(call.body as object), updatedTime: 2000 });
    }
    return undefined;
  });
  return { calls, release };
}

function renderEditor(note: Note) {
  const onDone = vi.fn();
  const result = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <NoteEditor note={note} focusTitle onDone={onDone} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  return { onDone, unmount: result.unmount };
}

function attachPdf() {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File(["%PDF-1.4"], "report.pdf", { type: "application/pdf" })] } });
}

const richContent = () =>
  waitFor(() => {
    const el = document.querySelector(".rich-editor-content");
    expect(el).toBeTruthy();
    return el as HTMLElement;
  });

async function savedBody(calls: FetchCall[]) {
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
  // TipTap ends its Markdown with blank lines
  return (calls.find((c) => c.method === "PUT")!.body as { body: string }).body.trimEnd();
}

// CodeMirror and ProseMirror measure text; jsdom has no layout
beforeAll(() => {
  const empty = { length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] } as unknown as DOMRectList;
  Range.prototype.getClientRects = () => empty;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  Element.prototype.scrollIntoView = vi.fn();
  if (!("elementFromPoint" in document)) {
    Object.defineProperty(document, "elementFromPoint", { value: () => null, configurable: true });
  }
});

beforeEach(() => {
  localStorage.clear();
  resetConnection();
  setDraftOwner(draftOwner("me@example.com", "notes.example.com"));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("NoteEditor uploads across a layout switch", () => {
  it("links a file still uploading in Split once Rich has taken over", async () => {
    localStorage.setItem("joplin-editor-mode", "split");
    const { calls, release } = mockServer(newNote);
    renderEditor(newNote);

    attachPdf();
    await waitFor(() => expect(document.querySelector(".cm-content")?.textContent).toContain("Uploading report.pdf…"));
    fireEvent.click(screen.getByRole("button", { name: "Rich" }));
    const rich = await richContent();
    expect(rich.textContent).toContain("Uploading report.pdf…");
    // Formatting in Rich rewrites the whole text; the placeholder has to survive that
    fireEvent.click(screen.getByRole("button", { name: "Heading 2" }));
    expect(screen.getByRole("button", { name: "Done" })).toHaveProperty("disabled", true);

    release();
    await waitFor(() => expect(rich.querySelector("a")?.textContent).toBe("report.pdf"));
    expect(rich.querySelector("a")?.getAttribute("href")).toBe(`/joplin-item/${RESOURCE_ID}`);
    expect(rich.textContent).not.toContain("Uploading");

    await waitFor(() => expect(screen.getByRole("button", { name: "Done" })).toHaveProperty("disabled", false));
    expect(await savedBody(calls)).toBe(`## [report.pdf](:/${RESOURCE_ID})`);
  });

  it("drops the placeholder of a failed upload after the switch", async () => {
    localStorage.setItem("joplin-editor-mode", "split");
    const note = { ...newNote, body: "Intro" };
    let fail!: () => void;
    const gate = new Promise<void>((resolve) => (fail = resolve));
    const calls = mockFetch(async (call) => {
      if (call.path === "/api/resources") {
        await gate;
        return jsonResponse({ error: "Upload too large" }, 413);
      }
      if (call.method === "PUT") return jsonResponse({ ...note, ...(call.body as object), updatedTime: 2000 });
      return undefined;
    });
    const { onDone } = renderEditor(note);

    attachPdf();
    await waitFor(() => expect(document.querySelector(".cm-content")?.textContent).toContain("Uploading report.pdf…"));
    fireEvent.click(screen.getByRole("button", { name: "Rich" }));
    const rich = await richContent();

    fail();
    await waitFor(() => expect(rich.textContent).toBe("Intro"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Done" })).toHaveProperty("disabled", false));
    // Back to the text the server has: nothing to save
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("links a file still uploading in Rich at the end of the text after switching to Edit", async () => {
    localStorage.setItem("joplin-editor-mode", "rich");
    const note = { ...newNote, title: "Report", body: "Intro" };
    const { calls, release } = mockServer(note);
    renderEditor(note);

    await richContent();
    attachPdf();
    await waitFor(() => expect(calls.some((c) => c.path === "/api/resources")).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(document.querySelector(".cm-content")).toBeTruthy());
    expect(screen.getByRole("button", { name: "Done" })).toHaveProperty("disabled", true);

    release();
    await waitFor(() => expect(document.querySelector(".cm-content")?.textContent).toContain(`[report.pdf](:/${RESOURCE_ID})`));
    await waitFor(() => expect(screen.getByRole("button", { name: "Done" })).toHaveProperty("disabled", false));
    expect(await savedBody(calls)).toBe(`Intro\n\n[report.pdf](:/${RESOURCE_ID})`);
  });
});

describe("NoteEditor uploads completing after switching to another note", () => {
  it("saves an in-flight Markdown upload onto the previous note after unmount", async () => {
    localStorage.setItem("joplin-editor-mode", "split");
    const { calls, release } = mockServer(newNote);
    const { unmount } = renderEditor(newNote);

    attachPdf();
    await waitFor(() => expect(document.querySelector(".cm-content")?.textContent).toContain("Uploading report.pdf…"));

    // User switches away or creates another note before the upload finishes
    unmount();
    expect(calls.some((c) => c.method === "PUT")).toBe(false);

    release();
    await waitFor(() => expect(calls.some((c) => c.method === "PUT" && c.path === `/api/notes/${NOTE_ID}`)).toBe(true));
    const put = calls.find((c) => c.method === "PUT" && c.path === `/api/notes/${NOTE_ID}`)!;
    expect(put.body).toEqual({
      title: "",
      body: `[report.pdf](:/${RESOURCE_ID})`,
      baseUpdatedTime: 1000,
    });
    expect(findRestorableDraft(newNote)).toBeNull();
    expect(toast.success).toHaveBeenCalledWith('Attached file to "Untitled"');
  });

  it("chains an in-flight Rich upload after the unmount text flush without conflict", async () => {
    localStorage.setItem("joplin-editor-mode", "rich");
    let releaseUpload!: () => void;
    const uploadGate = new Promise<void>((resolve) => (releaseUpload = resolve));
    let version = 1000;

    const calls = mockFetch(async (call) => {
      if (call.method === "POST" && call.path === "/api/resources") {
        await uploadGate;
        return jsonResponse({ id: RESOURCE_ID, title: "report.pdf", mime: "application/pdf", size: 8 }, 201);
      }
      if (call.method === "PUT" && call.path === `/api/notes/${NOTE_ID}`) {
        version += 1000;
        return jsonResponse({ ...newNote, ...(call.body as object), updatedTime: version });
      }
      return undefined;
    });

    const { unmount } = renderEditor(newNote);
    await richContent();

    fireEvent.change(screen.getByLabelText("Note title"), { target: { value: "Statement" } });
    attachPdf();
    await waitFor(() => expect(calls.some((c) => c.path === "/api/resources")).toBe(true));

    // Unmount flushes the title first (PUT #1); upload finishes afterwards (PUT #2)
    unmount();
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1));

    releaseUpload();
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(2));

    const puts = calls.filter((c) => c.method === "PUT");
    expect(puts[0].body).toEqual({ title: "Statement", body: "", baseUpdatedTime: 1000 });
    expect(puts[1].body).toEqual({
      title: "Statement",
      body: `[report.pdf](:/${RESOURCE_ID})`,
      baseUpdatedTime: 2000,
    });
  });

  it("saves both attachments when two uploads finish after unmount", async () => {
    localStorage.setItem("joplin-editor-mode", "split");
    const res1 = "1".repeat(32);
    const res2 = "2".repeat(32);
    let release1!: () => void;
    let release2!: () => void;
    const gate1 = new Promise<void>((r) => (release1 = r));
    const gate2 = new Promise<void>((r) => (release2 = r));
    let uploadNum = 0;
    let version = 1000;

    const calls = mockFetch(async (call) => {
      if (call.method === "POST" && call.path === "/api/resources") {
        const idx = ++uploadNum;
        if (idx === 1) {
          await gate1;
          return jsonResponse({ id: res1, title: "one.pdf", mime: "application/pdf", size: 8 }, 201);
        }
        await gate2;
        return jsonResponse({ id: res2, title: "two.pdf", mime: "application/pdf", size: 8 }, 201);
      }
      if (call.method === "PUT" && call.path === `/api/notes/${NOTE_ID}`) {
        version += 1000;
        return jsonResponse({ ...newNote, ...(call.body as object), updatedTime: version });
      }
      return undefined;
    });

    const { unmount } = renderEditor(newNote);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, {
      target: {
        files: [
          new File(["%PDF-1.4"], "one.pdf", { type: "application/pdf" }),
          new File(["%PDF-1.4"], "two.pdf", { type: "application/pdf" }),
        ],
      },
    });
    await waitFor(() => expect(document.querySelector(".cm-content")?.textContent).toContain("Uploading two.pdf…"));

    unmount();
    release1();
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1));
    expect((calls.filter((c) => c.method === "PUT")[0].body as { body: string }).body.trim()).toBe(`[one.pdf](:/${res1})`);

    release2();
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(2));
    expect((calls.filter((c) => c.method === "PUT")[1].body as { body: string }).body.trim()).toBe(
      `[one.pdf](:/${res1})\n[two.pdf](:/${res2})`
    );
  });

  it("clears the stored draft and does not save when an upload fails after unmount", async () => {
    localStorage.setItem("joplin-editor-mode", "split");
    let fail!: () => void;
    const gate = new Promise<void>((resolve) => (fail = resolve));
    const calls = mockFetch(async (call) => {
      if (call.path === "/api/resources") {
        await gate;
        return jsonResponse({ error: "Server error" }, 500);
      }
      return undefined;
    });

    const { unmount } = renderEditor(newNote);
    attachPdf();
    await waitFor(() => expect(document.querySelector(".cm-content")?.textContent).toContain("Uploading report.pdf…"));

    unmount();
    fail();
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    expect(findRestorableDraft(newNote)).toBeNull();
  });
});
