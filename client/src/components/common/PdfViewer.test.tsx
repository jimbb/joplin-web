import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PdfOpenLink, PdfViewerHost } from "./PdfViewer";

const renderPdfPages = vi.hoisted(() =>
  vi.fn(async (_id: string, _width: number, onPage: (url: string) => void) => {
    onPage("blob:p1");
    onPage("blob:p2");
  })
);
vi.mock("@/lib/pdf-thumbnail", () => ({ renderPdfPages }));

const RES_ID = "a".repeat(32);

function stubStandalone(standalone: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: standalone && query.includes("standalone") }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  renderPdfPages.mockClear();
});

describe("PdfOpenLink", () => {
  it("opens a new tab in the browser", () => {
    stubStandalone(false);
    render(<PdfOpenLink resourceId={RES_ID} fileName="scan.pdf">Open</PdfOpenLink>);

    const link = screen.getByRole("link", { name: "Open" });
    expect(link.getAttribute("href")).toBe(`/api/resources/${RES_ID}?view=pdf`);
    expect(link.getAttribute("target")).toBe("_blank");
    // A click is left to the browser
    expect(fireEvent.click(link)).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows every page in an in-app viewer with Back when installed as an app", async () => {
    stubStandalone(true);
    const page = (key: string) => (
      <>
        <PdfOpenLink key={key} resourceId={RES_ID} fileName="scan.pdf">
          Open
        </PdfOpenLink>
        <PdfViewerHost />
      </>
    );
    const { rerender } = render(page("a"));

    expect(fireEvent.click(screen.getByRole("link", { name: "Open" }))).toBe(false);
    const dialog = await screen.findByRole("dialog", { name: "scan.pdf" });
    await waitFor(() => expect(screen.getAllByRole("img").map((img) => img.getAttribute("alt"))).toEqual(["Page 1", "Page 2"]));
    expect(renderPdfPages).toHaveBeenCalledWith(RES_ID, expect.any(Number), expect.any(Function), expect.any(AbortSignal));
    expect(dialog.textContent).not.toContain("Loading");
    // The note's Markdown remounts its PDF embed when it re-renders; the viewer stays
    rerender(page("b"));
    expect(screen.getByRole("dialog", { name: "scan.pdf" })).toBe(dialog);
    expect(renderPdfPages).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
