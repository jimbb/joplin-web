import type { DocumentInitParameters, PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist/types/src/display/api";
import { fetchResourceBytes, onClearResourceCache } from "./api";

/** Rendered width in CSS pixels (times devicePixelRatio): note-list cards show it at 56 px */
const THUMBNAIL_TARGET_WIDTH = 120;
const MAX_CANVAS_DIMENSION = 4096;
const MAX_DEVICE_PIXEL_RATIO = 3;

export interface PdfThumbnail {
  url: string;
  pageCount: number;
  width: number;
  height: number;
}

type PdfJs = typeof import("pdfjs-dist");

let pdfjsPromise: Promise<PdfJs> | null = null;
/** Directory of pdf.js's no-WASM image decoders (JBIG2/CCITT scans, JPEG 2000), see vite.config.ts */
let wasmUrl = "";
const resolvedThumbnails = new Map<string, PdfThumbnail>();
const pendingThumbnails = new Map<string, Promise<PdfThumbnail>>();
let cacheGeneration = 0;

/**
 * Lazily loads pdf.js and wires its Vite-bundled module worker on first PDF render so notes
 * without PDFs never download the library.
 */
function loadPdfJs(): Promise<PdfJs> {
  if (!pdfjsPromise) {
    pdfjsPromise = Promise.all([
      import("pdfjs-dist"),
      import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
      // Not imported by pdf.js itself: its worker loads them by name from `wasmUrl`. Without them
      // scanned (1-bit CCITT/JBIG2) pages render blank.
      import("pdfjs-dist/wasm/jbig2_nowasm_fallback.js?url"),
      import("pdfjs-dist/wasm/openjpeg_nowasm_fallback.js?url"),
    ])
      .then(([pdfjs, worker, jbig2]) => {
        pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
        wasmUrl = new URL(".", new URL(jbig2.default, window.location.href)).href;
        return pdfjs;
      })
      .catch((err) => {
        pdfjsPromise = null;
        throw err;
      });
  }
  return pdfjsPromise;
}

/**
 * Revokes and forgets all rendered PDF thumbnail `blob:` URLs (called on logout via `clearResourceCache`).
 */
export function clearPdfThumbnailCache(): void {
  cacheGeneration += 1;
  for (const thumb of resolvedThumbnails.values()) {
    if (thumb.url.startsWith("blob:")) URL.revokeObjectURL(thumb.url);
  }
  resolvedThumbnails.clear();
  pendingThumbnails.clear();
}

onClearResourceCache(clearPdfThumbnailCache);

/**
 * Returns a cached PDF thumbnail synchronously when already rendered during this session.
 */
export function getCachedPdfThumbnail(resourceId: string): PdfThumbnail | null {
  return resolvedThumbnails.get(resourceId) ?? null;
}

// ponytail: FIFO limit, cards scrolled past still render; prioritise visible ones if a long scroll feels slow
const MAX_CONCURRENT_RENDERS = 2;
let activeRenders = 0;
const renderQueue: Array<() => void> = [];

/** Runs `task` once fewer than MAX_CONCURRENT_RENDERS renders are in flight (each downloads a whole PDF) */
async function limited<T>(task: () => Promise<T>): Promise<T> {
  if (activeRenders >= MAX_CONCURRENT_RENDERS) {
    await new Promise<void>((resolve) => renderQueue.push(resolve));
  }
  activeRenders += 1;
  try {
    return await task();
  } finally {
    activeRenders -= 1;
    renderQueue.shift()?.();
  }
}

/** Downloads a PDF resource and opens it with pdf.js; the caller destroys the returned task */
async function openPdf(resourceId: string) {
  const [pdfjs, data] = await Promise.all([
    loadPdfJs(),
    // Same `?view=pdf` URL as the iframe so the browser HTTP cache can reuse the response
    fetchResourceBytes(resourceId, "?view=pdf"),
  ]);

  const initParams = {
    data,
    // Keep pdf.js free of dynamic eval / runtime Wasm compilation under strict `script-src 'self'` CSP
    isEvalSupported: false,
    useWasm: false,
    wasmUrl,
    verbosity: pdfjs.VerbosityLevel?.ERRORS ?? 0,
  } as DocumentInitParameters & { isEvalSupported: boolean };

  return pdfjs.getDocument(initParams);
}

/** Draws `page` on a white `canvas` `cssWidth` CSS pixels wide at device pixel ratio; returns its size at scale 1 */
async function drawPage(page: PDFPageProxy, cssWidth: number, canvas: HTMLCanvasElement) {
  const baseViewport = page.getViewport({ scale: 1 });
  if (!baseViewport.width || !baseViewport.height) {
    throw new Error("PDF page has invalid dimensions");
  }

  const dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), MAX_DEVICE_PIXEL_RATIO);
  const scale = Math.min(
    (cssWidth * dpr) / baseViewport.width,
    MAX_CANVAS_DIMENSION / baseViewport.width,
    MAX_CANVAS_DIMENSION / baseViewport.height
  );
  const viewport = page.getViewport({ scale });

  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Could not create 2D canvas context");
  }

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  await page.render({
    canvas,
    canvasContext: ctx,
    viewport,
    background: "#ffffff",
  }).promise;
  page.cleanup?.();
  return baseViewport;
}

async function canvasBlob(canvas: HTMLCanvasElement, type: string): Promise<Blob> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type));
  if (!blob) {
    throw new Error("Could not encode PDF page");
  }
  return blob;
}

async function renderFirstPage(resourceId: string): Promise<PdfThumbnail> {
  const loadingTask = await openPdf(resourceId);
  let pdfDoc: PDFDocumentProxy | null = null;
  const canvas = document.createElement("canvas");

  try {
    pdfDoc = await loadingTask.promise;
    const pageCount = pdfDoc.numPages;
    const base = await drawPage(await pdfDoc.getPage(1), THUMBNAIL_TARGET_WIDTH, canvas);
    const blob = await canvasBlob(canvas, "image/png");

    return {
      url: URL.createObjectURL(blob),
      pageCount,
      width: base.width,
      height: base.height,
    };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    await pdfDoc?.cleanup?.().catch(() => undefined);
    await loadingTask.destroy?.().catch(() => undefined);
  }
}

/**
 * Renders every page of a PDF resource in order as `blob:` JPEG URLs `cssWidth` CSS pixels wide
 * (at device pixel ratio), handing each to `onPage` as soon as it is ready. Stops once `signal`
 * aborts; the caller revokes the URLs it received.
 */
// shortcut: renders all pages up front, one at a time; render only pages near the viewport if long scans feel slow
export async function renderPdfPages(
  resourceId: string,
  cssWidth: number,
  onPage: (url: string) => void,
  signal: AbortSignal
): Promise<void> {
  const loadingTask = await openPdf(resourceId);
  let pdfDoc: PDFDocumentProxy | null = null;
  const canvas = document.createElement("canvas");

  try {
    pdfDoc = await loadingTask.promise;
    for (let n = 1; n <= pdfDoc.numPages && !signal.aborted; n++) {
      await drawPage(await pdfDoc.getPage(n), cssWidth, canvas);
      const blob = await canvasBlob(canvas, "image/jpeg");
      if (signal.aborted) break;
      onPage(URL.createObjectURL(blob));
    }
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    await pdfDoc?.cleanup?.().catch(() => undefined);
    await loadingTask.destroy?.().catch(() => undefined);
  }
}

/**
 * Fetches a PDF resource, renders its first page to a `blob:` image URL at device pixel ratio,
 * and memoizes the result per resource id for the current session.
 */
export function getPdfThumbnail(resourceId: string): Promise<PdfThumbnail> {
  const cached = resolvedThumbnails.get(resourceId);
  if (cached) return Promise.resolve(cached);

  let pending = pendingThumbnails.get(resourceId);
  if (!pending) {
    const generation = cacheGeneration;
    pending = limited(() => renderFirstPage(resourceId))
      .then((thumb) => {
        if (generation !== cacheGeneration) {
          if (thumb.url.startsWith("blob:")) URL.revokeObjectURL(thumb.url);
          throw new Error("Resource cache cleared");
        }
        resolvedThumbnails.set(resourceId, thumb);
        pendingThumbnails.delete(resourceId);
        return thumb;
      })
      .catch((err) => {
        pendingThumbnails.delete(resourceId);
        throw err;
      });
    pendingThumbnails.set(resourceId, pending);
  }
  return pending;
}
