import { AnchorHTMLAttributes, useEffect, useState, useSyncExternalStore } from "react";
import { ChevronLeft, Loader2 } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { getResourceUrl } from "@/lib/api";
import { renderPdfPages } from "@/lib/pdf-thumbnail";

/** Pages are rendered this wide at most (CSS pixels), like a document column on a large screen */
const MAX_PAGE_WIDTH = 1024;

/** Whether Joplin Web runs as an installed app (home screen / PWA window) rather than in a browser tab */
function isInstalledApp(): boolean {
  return (
    window.matchMedia?.("(display-mode: standalone)").matches === true ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

/**
 * Full-screen in-app PDF viewer: every page rendered with pdf.js, a Back button on top.
 */
export function PdfViewerDialog({
  resourceId,
  fileName,
  onClose,
}: {
  resourceId: string;
  fileName: string;
  onClose: () => void;
}) {
  const [pages, setPages] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const urls: string[] = [];
    renderPdfPages(
      resourceId,
      Math.min(window.innerWidth, MAX_PAGE_WIDTH),
      (url) => {
        urls.push(url);
        setPages([...urls]);
      },
      controller.signal
    )
      .then(() => setDone(true))
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      controller.abort();
      urls.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [resourceId]);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        aria-describedby={undefined}
        // Full screen; the header's Back button replaces the dialog's small corner X (its last child)
        className="left-0 top-0 translate-x-0 translate-y-0 flex flex-col gap-0 w-screen max-w-none h-dvh rounded-none border-0 p-0 bg-background [&>button:last-child]:hidden"
      >
        <div className="flex items-center gap-2 h-12 shrink-0 border-b border-border px-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose} className="h-9 gap-1 px-2 shrink-0">
            <ChevronLeft className="h-4 w-4" aria-hidden="true" />
            Back
          </Button>
          <DialogTitle className="min-w-0 truncate text-sm font-semibold">{fileName}</DialogTitle>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto bg-muted/40 p-2 space-y-2">
          {pages.map((url, i) => (
            <img
              key={url}
              src={url}
              alt={`Page ${i + 1}`}
              className="block mx-auto w-full max-w-[1024px] bg-white shadow-sm"
            />
          ))}
          {error ? (
            <p role="alert" className="p-4 text-center text-sm text-destructive">
              Could not show this PDF: {error}
            </p>
          ) : (
            !done && (
              <p className="flex items-center justify-center gap-2 p-4 text-xs text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                {pages.length ? `Loading page ${pages.length + 1}…` : "Loading PDF…"}
              </p>
            )
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** The PDF in the viewer. Kept outside the links: a note's Markdown remounts its embeds when it re-renders. */
let openPdf: { resourceId: string; fileName: string } | null = null;
const listeners = new Set<() => void>();
function setOpenPdf(next: typeof openPdf) {
  openPdf = next;
  listeners.forEach((listener) => listener());
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Shows the PDF a {@link PdfOpenLink} opened; mounted once by AppLayout (closes when the page changes) */
export function PdfViewerHost() {
  const pdf = useSyncExternalStore(subscribe, () => openPdf);
  useEffect(() => () => setOpenPdf(null), []);
  return pdf && <PdfViewerDialog key={pdf.resourceId} {...pdf} onClose={() => setOpenPdf(null)} />;
}

/**
 * "Open" link for a PDF attachment: a new browser tab, or the in-app viewer when Joplin Web is
 * installed as an app (an iPhone home-screen app opens its own links in its window, which has no Back).
 */
export function PdfOpenLink({
  resourceId,
  fileName,
  children,
  ...props
}: AnchorHTMLAttributes<HTMLAnchorElement> & { resourceId: string; fileName: string }) {
  return (
    <a
      {...props}
      href={`${getResourceUrl(resourceId)}?view=pdf`}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => {
        if (!isInstalledApp()) return;
        e.preventDefault();
        setOpenPdf({ resourceId, fileName });
      }}
    >
      {children}
    </a>
  );
}
