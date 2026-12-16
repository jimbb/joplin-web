import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NoteListItem } from "./NoteListItem";
import { formatRelativeTime } from "@/lib/format";

const pdfThumbnail = vi.hoisted(() => ({
  getCachedPdfThumbnail: vi.fn(() => null),
  getPdfThumbnail: vi.fn(async () => ({ url: "blob:page1", pageCount: 2, width: 612, height: 792 })),
}));
vi.mock("@/lib/pdf-thumbnail", () => pdfThumbnail);

const NOW = new Date("2026-06-15T12:00:00Z").getTime();

const baseNote = {
  id: "0123456789abcdef0123456789abcdef",
  title: "Shopping list",
  preview: "Milk, eggs",
  createdTime: NOW - 3 * 3600 * 1000,
  updatedTime: NOW - 2 * 3600 * 1000,
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("NoteListItem", () => {
  it("shows title, preview, relative time and up to three tags", () => {
    const tags = ["a", "b", "c", "d", "e"].map((title, i) => ({ id: `tag${i}`, title, noteCount: 1 }));
    render(<NoteListItem note={{ ...baseNote, tags }} />);
    expect(screen.getByRole("heading", { name: "Shopping list" })).toBeTruthy();
    expect(screen.getByText("Milk, eggs")).toBeTruthy();
    expect(screen.getByText("2 hours ago")).toBeTruthy();
    expect(screen.getByText("#a")).toBeTruthy();
    expect(screen.getByText("#c")).toBeTruthy();
    expect(screen.queryByText("#d")).toBeNull();
    expect(screen.getByText("+2")).toBeTruthy();
  });

  it("displays userUpdatedTime instead of sync updatedTime and falls back when userUpdatedTime is 0", () => {
    const { rerender } = render(
      <NoteListItem
        note={{
          ...baseNote,
          updatedTime: NOW - 10_000, // "just now" (sync)
          userUpdatedTime: NOW - 3 * 86400_000, // "3 days ago" (user)
        }}
      />
    );
    expect(screen.getByText("3 days ago")).toBeTruthy();
    expect(screen.queryByText("just now")).toBeNull();

    rerender(
      <NoteListItem
        note={{
          ...baseNote,
          updatedTime: NOW - 2 * 3600_000, // "2 hours ago" (sync fallback)
          userUpdatedTime: 0,
        }}
      />
    );
    expect(screen.getByText("2 hours ago")).toBeTruthy();
  });

  it("falls back for an empty title and body", () => {
    render(<NoteListItem note={{ ...baseNote, title: "", preview: "" }} />);
    expect(screen.getByRole("heading", { name: "Untitled Note" })).toBeTruthy();
    expect(screen.getByText("Empty note")).toBeTruthy();
  });

  it("marks an end-to-end encrypted note instead of showing an empty one", () => {
    render(<NoteListItem note={{ ...baseNote, title: "", preview: "", encrypted: true }} />);
    expect(screen.getByRole("heading", { name: "Encrypted note" })).toBeTruthy();
    expect(screen.getByText(/End-to-end encrypted/)).toBeTruthy();
    expect(screen.queryByText("Empty note")).toBeNull();
    expect(screen.queryByText("Untitled Note")).toBeNull();
  });

  it("opens the note on click, Enter and Space", () => {
    const onClick = vi.fn();
    render(<NoteListItem note={baseNote} onClick={onClick} />);
    const item = screen.getByRole("button");
    fireEvent.click(item);
    fireEvent.keyDown(item, { key: "Enter" });
    fireEvent.keyDown(item, { key: " " });
    fireEvent.keyDown(item, { key: "a" });
    expect(onClick).toHaveBeenCalledTimes(3);
  });

  it("toggles a to-do without opening the note", () => {
    const onClick = vi.fn();
    const onToggleTodo = vi.fn();
    render(<NoteListItem note={{ ...baseNote, isTodo: true }} onClick={onClick} onToggleTodo={onToggleTodo} />);
    const checkbox = screen.getByRole("checkbox", { name: "Done: Shopping list" });
    expect(checkbox.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(checkbox);
    fireEvent.keyDown(checkbox, { key: "Enter" });
    expect(onToggleTodo).toHaveBeenCalledTimes(1);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("strikes through a completed to-do and disables the checkbox without a handler", () => {
    render(<NoteListItem note={{ ...baseNote, isTodo: true, todoCompleted: true }} />);
    const checkbox = screen.getByRole("checkbox", { name: "Done: Shopping list" }) as HTMLButtonElement;
    expect(checkbox.getAttribute("aria-checked")).toBe("true");
    expect(checkbox.disabled).toBe(true);
    expect(screen.getByRole("heading").className).toContain("line-through");
  });

  it("shows the due date of an open to-do", () => {
    render(<NoteListItem note={{ ...baseNote, isTodo: true, todoDue: NOW + 2 * 86400_000 }} />);
    expect(screen.getByText(/^Due /).parentElement!.className).toContain("text-muted-foreground");
  });

  it("highlights an overdue open to-do", () => {
    render(<NoteListItem note={{ ...baseNote, isTodo: true, todoDue: NOW - 3600_000 }} />);
    expect(screen.getByText(/^Overdue /).parentElement!.className).toContain("text-destructive");
  });

  it("does not flag a completed to-do as overdue and ignores todoDue on plain notes", () => {
    const { rerender } = render(
      <NoteListItem note={{ ...baseNote, isTodo: true, todoCompleted: true, todoDue: NOW - 3600_000 }} />
    );
    expect(screen.getByText(/^Due /)).toBeTruthy();
    expect(screen.queryByText(/^Overdue/)).toBeNull();
    rerender(<NoteListItem note={{ ...baseNote, todoDue: NOW - 3600_000 }} />);
    expect(screen.queryByText(/Due|Overdue/)).toBeNull();
  });
});

describe("formatRelativeTime", () => {
  it("accepts milliseconds, seconds and date strings", () => {
    expect(formatRelativeTime(NOW - 10_000)).toBe("just now");
    expect(formatRelativeTime(Math.floor((NOW - 5 * 60_000) / 1000))).toBe("5 mins ago");
    expect(formatRelativeTime(new Date(NOW - 26 * 3600_000).toISOString())).toBe("yesterday");
    expect(formatRelativeTime(NOW - 3 * 86400_000)).toBe("3 days ago");
  });

  it("returns an empty string for missing or invalid timestamps", () => {
    expect(formatRelativeTime(undefined)).toBe("");
    expect(formatRelativeTime(0)).toBe("");
    expect(formatRelativeTime("not a date")).toBe("");
  });

  describe("thumbnail", () => {
    const RES = "fedcba9876543210fedcba9876543210";
    const thumb = (container: HTMLElement) => container.querySelector("img");

    it("shows an image attachment straight from the API, and hides it when it fails to load", () => {
      const { container } = render(<NoteListItem note={{ ...baseNote, thumbnail: { resourceId: RES, kind: "image" } }} />);
      expect(thumb(container)?.getAttribute("src")).toBe(`/api/resources/${RES}`);
      expect(thumb(container)?.getAttribute("loading")).toBe("lazy");
      fireEvent.error(thumb(container)!);
      expect(thumb(container)).toBeNull();
    });

    it("renders a PDF's first page", async () => {
      vi.useRealTimers();
      const { container } = render(<NoteListItem note={{ ...baseNote, thumbnail: { resourceId: RES, kind: "pdf" } }} />);
      await vi.waitFor(() => expect(thumb(container)?.getAttribute("src")).toBe("blob:page1"));
      expect(pdfThumbnail.getPdfThumbnail).toHaveBeenCalledWith(RES);
    });

    it("shows none for an encrypted note", () => {
      const note = { ...baseNote, encrypted: true, thumbnail: { resourceId: RES, kind: "image" as const } };
      const { container } = render(<NoteListItem note={note} />);
      expect(thumb(container)).toBeNull();
    });
  });
});
