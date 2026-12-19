import { expect, Page, test } from "@playwright/test";
import { demoId, expandSidebar, signIn, uniqueWord } from "./helpers";

/** Minimal valid single-page PDF that Chrome's built-in viewer and pdf.js can render. */
const MINIMAL_PDF_BYTES = Buffer.from(
  "%PDF-1.4\n" +
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n" +
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n" +
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R >> endobj\n" +
    "4 0 obj << /Length 0 >> stream\nendstream endobj\n" +
    "xref\n0 5\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n0000000202 00000 n \n" +
    "trailer << /Size 5 /Root 1 0 R >>\nstartxref\n251\n%%EOF\n"
);

/** 1x1 valid PNG pixel. */
const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

interface DragFileSpec {
  name: string;
  type: string;
  contentBase64: string;
}

async function dispatchFileDrag(
  page: Page,
  target: ReturnType<Page["locator"]>,
  eventType: "dragenter" | "dragover" | "drop",
  files: DragFileSpec[]
) {
  const dataTransfer = await page.evaluateHandle((items) => {
    const win = globalThis as unknown as {
      DataTransfer: new () => { items: { add(file: unknown): void } };
      File: new (parts: Uint8Array[], name: string, opts: { type: string }) => unknown;
    };
    const dt = new win.DataTransfer();
    for (const item of items) {
      const bin = atob(item.contentBase64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      dt.items.add(new win.File([bytes], item.name, { type: item.type }));
    }
    return dt;
  }, files);

  await target.dispatchEvent(eventType, { dataTransfer });
  await dataTransfer.dispose();
}

test.describe("Drag and drop files to create notes", () => {
  const createdNoteIds: string[] = [];

  test.beforeEach(({ page }) => {
    createdNoteIds.length = 0;
    page.on("response", async (res) => {
      if (res.request().method() === "POST" && /\/api\/notes$/.test(res.url()) && res.status() === 201) {
        try {
          const data = (await res.json()) as { id?: string };
          if (data.id) createdNoteIds.push(data.id);
        } catch {
          // ignore non-JSON
        }
      }
    });
  });

  test.afterEach(async ({ page }) => {
    if (createdNoteIds.length === 0) return;
    const origin = new URL(page.url()).origin;
    const headers = { Origin: origin };
    for (const id of [...createdNoteIds]) {
      // Notes must be trashed before permanent deletion
      await page.request.delete(`${origin}/api/notes/${id}`, { headers }).catch(() => undefined);
      await page.request.delete(`${origin}/api/notes/${id}?permanent=true`, { headers }).catch(() => undefined);
    }
    createdNoteIds.length = 0;
  });

  test("drops a PDF onto the workspace to create a note with inline PDF preview", async ({ page }) => {
    await signIn(page);

    const workId = demoId("nb-work");
    await page.goto(`/notebooks/${workId}`);
    await expect(page.getByRole("heading", { level: 2, name: "Work" })).toBeVisible();

    const stem = uniqueWord("statement");
    const fileName = `${stem}.pdf`;
    const pdfSpec: DragFileSpec = {
      name: fileName,
      type: "application/pdf",
      contentBase64: MINIMAL_PDF_BYTES.toString("base64"),
    };

    const main = page.getByRole("main");
    await dispatchFileDrag(page, main, "dragenter", [pdfSpec]);

    const overlay = page.getByRole("region", { name: "Drop files to create a note" });
    await expect(overlay).toBeVisible();
    await expect(overlay).toContainText("Drop to create a new note");
    await expect(overlay).toContainText("Work");

    await dispatchFileDrag(page, overlay, "drop", [pdfSpec]);

    await expect(overlay).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`/notebooks/${workId}/notes/[0-9a-f]{32}$`));
    await expect(page.getByRole("heading", { level: 1, name: stem })).toBeVisible();
    // Inline PDF embed renders immediately in view mode
    await expect(page.locator(`iframe[title="${fileName}"]`)).toBeVisible();
  });

  test("drops a file directly onto a sidebar notebook and creates the note there", async ({ page, context }) => {
    await expandSidebar(context, ["nb-personal", "nb-work"], false);
    await signIn(page);

    const workId = demoId("nb-work");
    const personalId = demoId("nb-personal");
    await page.goto(`/notebooks/${workId}`);
    await expect(page.getByRole("heading", { level: 2, name: "Work" })).toBeVisible();

    const stem = uniqueWord("receipt");
    const fileName = `${stem}.pdf`;
    const pdfSpec: DragFileSpec = {
      name: fileName,
      type: "application/pdf",
      contentBase64: MINIMAL_PDF_BYTES.toString("base64"),
    };

    const personalRow = page.locator(`[data-notebook-drop-target="${personalId}"]`);
    await expect(personalRow).toBeVisible();

    await dispatchFileDrag(page, personalRow, "dragenter", [pdfSpec]);
    await expect(personalRow).toContainText("Drop");
    await expect(page.getByRole("region", { name: "Drop files to create a note" })).toBeHidden();

    await dispatchFileDrag(page, personalRow, "drop", [pdfSpec]);

    await expect(page).toHaveURL(new RegExp(`/notebooks/${personalId}/notes/[0-9a-f]{32}$`));
    await expect(page.getByRole("heading", { level: 1, name: stem })).toBeVisible();
    await expect(page.locator(`iframe[title="${fileName}"]`)).toBeVisible();
  });

  test("combines multiple dropped files (image + Markdown) into a single note", async ({ page }) => {
    await signIn(page);

    const workId = demoId("nb-work");
    await page.goto(`/notebooks/${workId}`);
    await expect(page.getByRole("heading", { level: 2, name: "Work" })).toBeVisible();

    const stem = uniqueWord("bundle");
    const files: DragFileSpec[] = [
      {
        name: `${stem}.png`,
        type: "image/png",
        contentBase64: ONE_PIXEL_PNG.toString("base64"),
      },
      {
        name: `${stem}-notes.md`,
        type: "text/markdown",
        contentBase64: Buffer.from(`Hello from ${stem} markdown!`).toString("base64"),
      },
    ];

    const main = page.getByRole("main");
    await dispatchFileDrag(page, main, "dragenter", files);

    const overlay = page.getByRole("region", { name: "Drop files to create a note" });
    await expect(overlay).toBeVisible();
    await expect(overlay).toContainText("Drop to create 2 notes");

    const combineZone = overlay.locator('[data-file-drop-mode="combined"]');
    await expect(combineZone).toBeVisible();
    await dispatchFileDrag(page, combineZone, "dragenter", files);
    await dispatchFileDrag(page, combineZone, "drop", files);

    await expect(page.getByRole("heading", { level: 1, name: `${stem} (+1 file)` })).toBeVisible();
    await expect(page.getByText(`Hello from ${stem} markdown!`, { exact: true })).toBeVisible();
    await expect(page.getByRole("img", { name: `${stem}.png` })).toBeVisible();
  });

  test("creates a note from New -> From file… picker and preserves editor drop", async ({ page }) => {
    await signIn(page);

    const workId = demoId("nb-work");
    await page.goto(`/notebooks/${workId}`);
    await expect(page.getByRole("heading", { level: 2, name: "Work" })).toBeVisible();

    const pickedStem = uniqueWord("picked");
    await page.getByRole("button", { name: "Create new note" }).click();
    const [fileChooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.getByRole("menuitem", { name: "From file…" }).click(),
    ]);
    await fileChooser.setFiles({
      name: `${pickedStem}.txt`,
      mimeType: "text/plain",
      buffer: Buffer.from(`Plain text content for ${pickedStem}`),
    });

    await expect(page.getByRole("heading", { level: 1, name: pickedStem })).toBeVisible();
    await expect(page.locator("article, .prose, main").getByText(`Plain text content for ${pickedStem}`).last()).toBeVisible();

    // Open the editor on this note and confirm dropping inside the editor attaches instead of creating a new note
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const editor = page.locator('[data-file-drop-zone="editor"] .cm-content').first();
    await expect(editor).toBeVisible();
    const currentUrl = page.url();

    const inlineName = `${uniqueWord("inline")}.pdf`;
    await dispatchFileDrag(page, editor, "drop", [
      {
        name: inlineName,
        type: "application/pdf",
        contentBase64: MINIMAL_PDF_BYTES.toString("base64"),
      },
    ]);

    await expect(page.getByRole("region", { name: "Drop files to create a note" })).toBeHidden();
    await expect(editor).toContainText(inlineName);
    expect(page.url()).toBe(currentUrl);
  });

  test("completes an in-flight editor upload on the previous note after creating another note", async ({ page }) => {
    await signIn(page);

    const workId = demoId("nb-work");
    await page.goto(`/notebooks/${workId}`);
    await expect(page.getByRole("heading", { level: 2, name: "Work" })).toBeVisible();

    // Create note A
    await page.getByRole("button", { name: "Create new note" }).click();
    await page.getByRole("menuitem", { name: "Note" }).click();
    await expect(page).toHaveURL(new RegExp(`/notebooks/${workId}/notes/[0-9a-f]{32}$`));
    const noteAUrl = page.url();

    const noteATitle = uniqueWord("first-note");
    await page.getByLabel("Note title").fill(noteATitle);

    // Hold POST /api/resources until after note B is created
    let releaseUpload!: () => void;
    const uploadHold = new Promise<void>((resolve) => (releaseUpload = resolve));
    let uploadStarted!: () => void;
    const uploadStartedPromise = new Promise<void>((resolve) => (uploadStarted = resolve));

    await page.route("**/api/resources", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      uploadStarted();
      await uploadHold;
      await route.continue();
    });

    const editor = page.locator('[data-file-drop-zone="editor"] .cm-content').first();
    await expect(editor).toBeVisible();

    const pdfName = `${uniqueWord("delayed")}.pdf`;
    await dispatchFileDrag(page, editor, "drop", [
      {
        name: pdfName,
        type: "application/pdf",
        contentBase64: MINIMAL_PDF_BYTES.toString("base64"),
      },
    ]);
    await uploadStartedPromise;

    // Immediately create note B while note A's upload is still in flight
    await page.getByRole("button", { name: "Create new note" }).click();
    await page.getByRole("menuitem", { name: "Note" }).click();
    await expect(page).not.toHaveURL(noteAUrl);
    // Wait for note B's fresh editor to commit so note A has definitely unmounted before releasing
    await expect(page.getByLabel("Note title")).toHaveValue("");

    // Now let note A's upload complete
    releaseUpload();
    await expect(page.getByText(`Attached file to "${noteATitle}"`)).toBeVisible({ timeout: 15_000 });

    // Revisit note A and verify the PDF is attached and renders inline
    await page.goto(noteAUrl);
    await expect(page.getByRole("heading", { level: 1, name: noteATitle })).toBeVisible();
    await expect(page.locator(`iframe[title="${pdfName}"]`)).toBeVisible();
  });
});
