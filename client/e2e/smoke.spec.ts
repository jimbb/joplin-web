import { readFile } from "node:fs/promises";
import { expect, Page, test } from "@playwright/test";
import { demoId, expandSidebar, signIn, uniqueWord } from "./helpers";

/** A note's row in the list (its title also shows in the open note on desktop) */
const listedNote = (page: Page, title: string) => page.getByRole("heading", { level: 3, name: title, exact: true });

/** Opens the Reading List notebook and waits until its notes are listed */
async function openReadingList(page: Page) {
  await page.getByRole("complementary").first().getByRole("button", { name: /^Reading List/ }).click();
  await expect(page).toHaveURL(new RegExp(`/notebooks/${demoId("nb-reading")}(/|$)`));
  // The previous list (All Notes) lists the same note until the new one renders
  await expect(page.getByRole("heading", { level: 2, name: "Reading List" })).toBeVisible();
  await expect(listedNote(page, "Book Notes: Deep Work")).toBeVisible();
}

/** Creates a note in the current list; it opens in the editor */
async function createNote(page: Page) {
  await page.getByRole("button", { name: "Create new note" }).click();
  await page.getByRole("menuitem", { name: "Note", exact: true }).click();
  await expect(page.getByLabel("Note title")).toBeVisible();
}

test.describe("sign-in", () => {
  test("rejects a wrong password and signs in with the demo account", async ({ page }) => {
    await page.goto("/notes");
    // Without a session the app sends you to the login page
    await expect(page).toHaveURL(/\/login$/);

    await page.getByLabel("Email Address").fill("demo@joplin-web.test");
    await page.getByLabel("Password").fill("wrong");
    await page.getByRole("button", { name: "Sign In" }).click();
    await expect(page.getByText("Invalid email or password", { exact: false })).toBeVisible();

    await signIn(page);
    await expect(page).toHaveURL(/\/notes(\/[0-9a-f]{32})?$/);
    await expect(page.getByRole("heading", { name: "All Notes" })).toBeVisible();
  });

  test("returns to the requested note after signing in, and signs out", async ({ page }) => {
    const roadmap = `/notebooks/${demoId("nb-projects")}/notes/${demoId("note-roadmap")}`;
    await page.goto(roadmap);
    await expect(page).toHaveURL(/\/login$/);

    await signIn(page, page.url());
    await expect(page).toHaveURL(new RegExp(`${roadmap}$`));
    await expect(page.getByRole("heading", { level: 1, name: "Website Relaunch Roadmap" })).toBeVisible();
    // Ancestors of the opened nested notebook stay expanded automatically
    await expect(page.getByRole("complementary").first().getByRole("button", { name: /^Projects\b/ })).toBeVisible();

    await page.getByRole("button", { name: "User account menu" }).click();
    await page.getByRole("menuitem", { name: "Sign Out" }).click();
    await expect(page).toHaveURL(/\/login/);
    await page.goto("/notes");
    await expect(page).toHaveURL(/\/login/);
  });
});

test("browses notebooks and tags of the demo data", async ({ page }) => {
  await signIn(page);
  const sidebar = page.getByRole("complementary").first();

  // Tree and Tags start collapsed (with the tag count badge visible)
  await expect(sidebar.getByRole("button", { name: /^Recipes/ })).toHaveCount(0);
  const tagsHeader = sidebar.getByRole("button", { name: /^Tags\b/i });
  await expect(tagsHeader).toHaveAttribute("aria-expanded", "false");
  await expect(tagsHeader).toContainText("6");
  await expect(sidebar.getByRole("button", { name: /^books\b/ })).toHaveCount(0);

  await sidebar.getByRole("button", { name: "Expand Personal" }).click();
  await sidebar.getByRole("button", { name: /^Recipes/ }).click();
  await expect(page).toHaveURL(new RegExp(`/notebooks/${demoId("nb-recipes")}/notes/[0-9a-f]{32}$`));
  await expect(listedNote(page, "Weeknight Miso Ramen")).toBeVisible();
  await expect(page.getByText("Website Relaunch Roadmap")).toHaveCount(0);

  // Keyboard toggle expands Tags; persisted Personal stays expanded after reload
  await tagsHeader.press("Enter");
  await expect(tagsHeader).toHaveAttribute("aria-expanded", "true");
  await sidebar.getByRole("button", { name: /^books\b/ }).click();
  await expect(page).toHaveURL(new RegExp(`/notes/[0-9a-f]{32}\\?tag=${demoId("tag-books")}$`));
  await expect(listedNote(page, "Book Notes: Deep Work")).toBeVisible();
  await expect(listedNote(page, "Books to Read in 2026")).toBeVisible();
  await expect(page.getByText("Weeknight Miso Ramen")).toHaveCount(0);

  // Direct /tags/:id URL auto-expands Tags even when collapsed in storage
  await page.evaluate(() => localStorage.removeItem("joplin-sidebar-tags-expanded"));
  await page.goto(`/tags/${demoId("tag-cooking")}`);
  await expect(page).toHaveURL(new RegExp(`/notes\\?tag=${demoId("tag-cooking")}$`));
  await expect(sidebar.getByRole("button", { name: /^Tags\b/i })).toHaveAttribute("aria-expanded", "true");
  await expect(sidebar.getByRole("button", { name: /^cooking\b/ })).toBeVisible();
});

test("shows the live scan queue in the demo", async ({ page }) => {
  await signIn(page);
  const queueButton = page.getByRole("button", { name: "Scan queue, 3 in progress" });
  await expect(queueButton).toBeVisible();
  await queueButton.click();
  await expect(page.getByText("OCR page 2 of 3", { exact: true })).toBeVisible();
  const recent = page.getByRole("region", { name: "Recent scans" });
  await expect(recent.getByText("Ready, 5 min ago", { exact: true })).toBeVisible();
  await recent.getByRole("link", { name: "Open" }).first().dispatchEvent("click");
  await expect(page).toHaveURL(new RegExp(`/notes/${demoId("note-scanned-invoice")}$`));
});

test("creates, edits, tags, finds, trashes and restores a note", async ({ page }) => {
  const word = uniqueWord("zebra");
  const tag = uniqueWord("tag");
  const title = `E2E note ${word}`;
  await signIn(page);
  const sidebar = page.getByRole("complementary").first();

  // Create in the Reading List notebook
  await openReadingList(page);
  await createNote(page);

  // The new note opens in the editor
  await page.getByLabel("Note title").fill(title);
  await page.locator(".cm-content").click();
  await page.keyboard.type(`Written by the smoke test: ${word}`);
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  await expect(page.locator(".prose-content").getByText(`Written by the smoke test: ${word}`)).toBeVisible();

  // Tag it
  await page.getByRole("button", { name: "Tag", exact: true }).click();
  await page.getByLabel("Add tag").fill(tag);
  await page.getByLabel("Add tag").press("Enter");
  await page.getByLabel("Add tag").press("Escape");
  await expect(page.getByRole("button", { name: `#${tag}` })).toBeVisible();
  await sidebar.getByRole("button", { name: /^Tags\b/i }).click();
  await expect(sidebar.getByRole("button", { name: new RegExp(`^${tag}\\s*, 1 note$`) })).toBeVisible();

  // Edits survive a reload, so they reached the (mock) Joplin Server
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  await expect(page.getByRole("button", { name: `#${tag}` })).toBeVisible();
  await expect(sidebar.getByRole("button", { name: new RegExp(`^${tag}\\s*, 1 note$`) })).toBeVisible();

  // Find it through search from another list
  await sidebar.getByRole("button", { name: "All Notes" }).click();
  await page.getByRole("searchbox", { name: "Search notes" }).fill(word);
  await expect(page.getByText("1 found")).toBeVisible();
  await page.getByRole("button", { name: new RegExp(title) }).click();
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  await page.getByRole("button", { name: "Clear search" }).first().click();

  // Trash it
  await page.getByRole("button", { name: "More note actions" }).click();
  await page.getByRole("menuitem", { name: "Move to trash" }).click();
  await expect(page.getByText("Note moved to trash")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: title })).toHaveCount(0);

  // Restore it from the trash
  await sidebar.getByRole("button", { name: "Trash" }).click();
  await page.getByText(title).first().click();
  await expect(page.getByText("In Trash")).toBeVisible();
  await page.getByRole("button", { name: "Restore" }).click();
  await expect(page.getByText("Note restored")).toBeVisible();

  await openReadingList(page);
  await expect(page.getByText(title).first()).toBeVisible();
});

test("selects multiple notes, moves them in bulk and undoes the move", async ({ page }) => {
  await expandSidebar(page.context());
  await signIn(page);
  const sidebar = page.getByRole("complementary").first();

  await sidebar.getByRole("button", { name: /^Recipes/ }).click();
  await expect(page).toHaveURL(new RegExp(`/notebooks/${demoId("nb-recipes")}(/|$)`));
  await expect(page.getByRole("heading", { level: 2, name: "Recipes" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 3, name: "Weeknight Miso Ramen", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Select", exact: true }).click();
  await page.getByRole("checkbox", { name: "Select Weeknight Miso Ramen" }).click();
  await page.getByRole("checkbox", { name: "Select Sourdough Starter Schedule" }).click();
  await expect(page.getByText("2 selected")).toBeVisible();

  await page.getByRole("button", { name: "Move to…" }).click();
  await page.getByRole("list", { name: "Destination" }).getByRole("button", { name: "Projects" }).click();

  await expect(page.getByText("Moved 2 notes")).toBeVisible();
  await expect(page.getByText("This notebook is empty")).toBeVisible();

  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByText("Moved back 2 notes")).toBeVisible();
  await expect(page.getByRole("heading", { level: 3, name: "Weeknight Miso Ramen", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { level: 3, name: "Sourdough Starter Schedule", exact: true })).toBeVisible();
  await expect(sidebar.getByRole("button", { name: /^Recipes\s*, 2 notes$/ })).toBeVisible();
});

test("selects multiple notes, runs Auto-organize, applies and undoes", async ({ page }) => {
  await expandSidebar(page.context());
  await signIn(page);
  const sidebar = page.getByRole("complementary").first();

  await sidebar.getByRole("button", { name: /^Work\s*, 2 notes$/ }).click();
  await expect(page).toHaveURL(new RegExp(`/notebooks/${demoId("nb-work")}(/|$)`));
  await expect(page.getByRole("heading", { level: 2, name: "Work" })).toBeVisible();

  await page.getByRole("button", { name: "Select", exact: true }).click();
  await page.getByRole("checkbox", { name: "Select 2024_03_11.pdf" }).click();
  await page.getByRole("checkbox", { name: "Select Markdown Extras: Math, Diagrams & More" }).click();
  await expect(page.getByText("2 selected")).toBeVisible();

  await page.getByRole("region", { name: "Bulk actions" }).getByRole("button", { name: "Auto-organize" }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Auto-organize 2 notes")).toBeVisible();
  await expect(dialog.getByRole("checkbox", { name: /Work/ })).toBeChecked();
  await expect(dialog.getByRole("group", { name: "Title length" }).getByRole("button", { name: "Standard" })).toHaveAttribute(
    "aria-pressed",
    "true"
  );
  await expect(dialog.getByRole("note")).toContainText("OCR text");
  await dialog.getByRole("button", { name: "Start organizing (2)" }).click();

  await expect(page).toHaveURL(/\/organize\/[0-9a-f]+$/);
  await expect(page.getByText("Standard titles")).toBeVisible();
  await expect(page.getByText("Analysed 2 / 2")).toBeVisible();
  await expect(page.getByRole("button", { name: "Very high (>= 0.85) (1)" })).toBeVisible();

  // Nothing starts ticked; Select all high-confidence ticks the OCR invoice, not the low-confidence note
  await expect(page.getByRole("checkbox", { name: "Select 2024_03_11.pdf" })).not.toBeChecked();
  await page.getByRole("button", { name: "Select all high-confidence" }).click();
  await expect(page.getByRole("checkbox", { name: "Select 2024_03_11.pdf" })).toBeChecked();
  await expect(page.getByLabel("Suggested title for 2024_03_11.pdf")).toHaveValue(
    "2024-03-11 Acme Cloud Services – Dedicated Backup Storage Invoice – INV-2024-0311"
  );
  await expect(page.getByRole("checkbox", { name: "Select Markdown Extras: Math, Diagrams & More" })).not.toBeChecked();

  await page.getByRole("button", { name: "Apply selected (1)" }).click();
  await expect(page.getByText("Applied changes to 1 note")).toBeVisible();
  await expect(page.getByText("Applied", { exact: true })).toBeVisible();
  await expect(sidebar.getByRole("button", { name: /^Work\s*, 1 note$/ })).toBeVisible();
  await expect(sidebar.getByRole("button", { name: /^Projects\s*, 3 notes$/ })).toBeVisible();

  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByText("Reverted 1 note")).toBeVisible();
  await expect(sidebar.getByRole("button", { name: /^Work\s*, 2 notes$/ })).toBeVisible();
  await expect(sidebar.getByRole("button", { name: /^Projects\s*, 2 notes$/ })).toBeVisible();

  await page.getByRole("link", { name: "All jobs" }).click();
  await expect(page).toHaveURL(/\/organize$/);
  await expect(page.getByRole("heading", { name: "Auto-organize jobs" })).toBeVisible();

  await sidebar.getByRole("button", { name: /^Work\s*, 2 notes$/ }).click();
  await expect(page.getByText("2024_03_11.pdf").first()).toBeVisible();

  // Editor Suggest title menu picks Detailed and remembers it
  await page.getByRole("heading", { level: 3, name: "2024_03_11.pdf", exact: true }).click();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("button", { name: "Title length" }).click();
  await page.getByRole("menuitemradio", { name: /Detailed/ }).click();
  await page.getByRole("button", { name: "Suggest title" }).click();
  await expect(
    page.getByText("2024-03-11 Acme Cloud Services – Dedicated Backup Storage Invoice – INV-2024-0311, Studio North Design")
  ).toBeVisible();
  await page.getByRole("button", { name: "Dismiss" }).click();
  await page.getByRole("button", { name: "Done", exact: true }).click();
});

test("finds a note via its attachment OCR text", async ({ page }) => {
  await signIn(page);
  await page.getByRole("searchbox", { name: "Search notes" }).fill("Backup Storage");
  await expect(page.getByText("1 found")).toBeVisible();
  await expect(page.getByText("Found in attachment:")).toBeVisible();
  await page.getByRole("button", { name: /2024_03_11\.pdf/ }).click();
  await expect(page.getByRole("heading", { level: 1, name: "2024_03_11.pdf" })).toBeVisible();
  await page.getByRole("button", { name: "Clear search" }).first().click();
});

test("attaches a file to a note", async ({ page }) => {
  const word = uniqueWord("attach");
  await signIn(page);
  await openReadingList(page);
  await createNote(page);
  await page.getByLabel("Note title").fill(`Attachment ${word}`);

  await page.locator('input[type="file"]').setInputFiles({
    name: `${word}.txt`,
    mimeType: "text/plain",
    buffer: Buffer.from("hello from the smoke test"),
  });
  // The placeholder becomes a link to the new resource
  await expect(page.locator(".cm-content")).toContainText(new RegExp(`\\[${word}\\.txt\\]\\(:/[0-9a-f]{32}\\)`));
  await page.getByRole("button", { name: "Done", exact: true }).click();

  // The rendered note links the attachment; clicking it downloads the uploaded file
  const download = page.waitForEvent("download");
  await page.locator(".prose-content").getByRole("button", { name: `${word}.txt` }).click();
  expect((await download).suggestedFilename()).toBe(`${word}.txt`);
  expect(await readFile(await (await download).path(), "utf8")).toBe("hello from the smoke test");
});

test("navigates on a phone between menu, list and note @phone", async ({ page }) => {
  await signIn(page);

  await page.getByRole("button", { name: "Toggle navigation menu" }).click();
  const menu = page.getByRole("dialog", { name: "Navigation Menu" });
  // iOS Safari zooms into a focused field under 16px
  await expect(menu.getByRole("searchbox", { name: "Search notes" })).toHaveCSS("font-size", "16px");
  await menu.getByRole("button", { name: "Expand Personal" }).click();
  await menu.getByRole("button", { name: /^Travel/ }).click();
  await expect(menu).toBeHidden();

  await page.getByText("Lisbon Long Weekend").click();
  await expect(page.getByRole("heading", { level: 1, name: "Lisbon Long Weekend" })).toBeVisible();
  // One pane at a time: the list is hidden while the note is open
  await expect(page.getByRole("textbox", { name: "Filter this list" })).toBeHidden();

  await page.getByRole("button", { name: "Close note view" }).click();
  await expect(page.getByRole("textbox", { name: "Filter this list" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Filter this list" })).toHaveCSS("font-size", "16px");
  await expect(page).toHaveURL(new RegExp(`/notebooks/${demoId("nb-travel")}$`));
});

test("searches from the phone menu on Enter, then changes the query above the results @phone", async ({ page }) => {
  await signIn(page);
  await page.goto("/home");
  await page.getByRole("button", { name: "Toggle navigation menu" }).click();
  const menu = page.getByRole("dialog", { name: "Navigation Menu" });
  const menuSearch = menu.getByRole("searchbox", { name: "Search notes" });

  // Typing stays in the menu (it used to jump to the results after two letters)
  await menuSearch.pressSequentially("Lisbon");
  await expect(menuSearch).toHaveValue("Lisbon");
  await expect(page).toHaveURL(/\/home$/);
  await menuSearch.press("Enter");
  await expect(menu).toBeHidden();
  await expect(page).toHaveURL(/\/notes\?q=Lisbon$/);
  await expect(page.getByText(/\d+ found/)).toBeVisible();

  // No need to reopen the menu to search again
  const resultsSearch = page.getByRole("searchbox", { name: "Search notes" });
  await expect(resultsSearch).toHaveValue("Lisbon");
  await resultsSearch.fill("Backup Storage");
  await expect(page.getByText("Found in attachment:")).toBeVisible();
});

test("opens a PDF in an in-app viewer with Back when installed as an app @phone", async ({ page }) => {
  // Playwright can't launch an installed app: report its display mode instead
  await page.addInitScript(`{
    const real = window.matchMedia.bind(window);
    window.matchMedia = (query) =>
      query.includes("display-mode: standalone") ? { matches: true, media: query } : real(query);
  }`);
  await signIn(page);
  await page.goto(`/notes/${demoId("note-scanned-invoice")}`);
  await expect(page.getByRole("heading", { level: 1, name: "2024_03_11.pdf" })).toBeVisible();

  await page.locator(".prose-content").getByRole("link", { name: "Open", exact: true }).click();
  const viewer = page.getByRole("dialog", { name: "2024_03_11.pdf" });
  // pdf.js and its worker load on first use
  await expect(viewer.getByRole("img", { name: "Page 1" })).toBeVisible({ timeout: 15_000 });
  await expect(page).toHaveURL(new RegExp(`/notes/${demoId("note-scanned-invoice")}$`));

  await viewer.getByRole("button", { name: "Back" }).click();
  await expect(viewer).toBeHidden();
  await expect(page.getByRole("heading", { level: 1, name: "2024_03_11.pdf" })).toBeVisible();
});

test("keeps to-dos out of Notes lists, opens a task in the Tasks Hub pane, toggles it complete, and goes back", async ({
  page,
}) => {
  await signIn(page);
  const sidebar = page.getByRole("complementary").first();

  // All Notes excludes Joplin to-do notes, while regular notes with checklists stay
  await expect(listedNote(page, "Website Relaunch Roadmap")).toBeVisible();
  await expect(listedNote(page, "Renew passport")).toHaveCount(0);
  await expect(listedNote(page, "Pay the electricity bill")).toHaveCount(0);
  await expect(listedNote(page, "Book train tickets to Porto")).toHaveCount(0);

  // Search still finds to-dos, opens them on /notes/:id, and shows an Open in Tasks link
  await page.getByRole("searchbox", { name: "Search notes" }).fill("Renew passport");
  await expect(page.getByText("1 found")).toBeVisible();
  await page.getByRole("button", { name: /Renew passport/ }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Renew passport" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open in Tasks" })).toBeVisible();
  await page.getByRole("button", { name: "Clear search" }).first().click();

  // Open Tasks Hub, select a task in the split pane, toggle it complete in the pane, and navigate back
  await sidebar.getByRole("button", { name: "Tasks", exact: true }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  await page.getByRole("link", { name: "Renew passport" }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${demoId("note-todo-passport")}$`));
  await expect(page.getByRole("heading", { level: 1, name: "Renew passport" })).toBeVisible();

  // Mark done in the pane -> list updates immediately
  await page.getByRole("button", { name: "To do: mark as done" }).click();
  await expect(page.getByRole("button", { name: "Done: mark as not done" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Renew passport" })).toHaveCount(0);

  // Restore to open so demo seed state stays clean
  await page.getByRole("button", { name: "Done: mark as not done" }).click();
  await expect(page.getByRole("button", { name: "To do: mark as done" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Renew passport" })).toBeVisible();

  await page.goBack();
  await expect(page).toHaveURL(/\/tasks$/);
});

test("opens a task in Tasks Hub on a phone, toggles it complete, and goes back @phone", async ({ page }) => {
  await signIn(page);

  await page.getByRole("button", { name: "Toggle navigation menu" }).click();
  const menu = page.getByRole("dialog", { name: "Navigation Menu" });
  await menu.getByRole("button", { name: "Tasks", exact: true }).click();
  await expect(menu).toBeHidden();
  await expect(page).toHaveURL(/\/tasks$/);

  await page.getByRole("link", { name: "Renew passport" }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${demoId("note-todo-passport")}$`));
  await expect(page.getByRole("heading", { level: 1, name: "Renew passport" })).toBeVisible();
  await expect(page.getByLabel("Filter tasks")).toBeHidden();

  await page.getByRole("button", { name: "To do: mark as done" }).click();
  await expect(page.getByRole("button", { name: "Done: mark as not done" })).toBeVisible();
  await page.getByRole("button", { name: "Done: mark as not done" }).click();
  await expect(page.getByRole("button", { name: "To do: mark as done" })).toBeVisible();

  await page.getByRole("button", { name: "Close note view" }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(page.getByLabel("Filter tasks")).toBeVisible();
});

test("a long notebook name truncates and keeps its note count inside the sidebar", async ({ page }) => {
  await signIn(page);
  // Cookie-authenticated writes need the page's Origin, like the browser sends (CSRF check)
  const headers = { Origin: new URL(page.url()).origin };
  const prefix = uniqueWord("long");
  const created = await page.request.post("/api/notebooks", {
    headers,
    data: { title: `${prefix} ${"with a very long notebook name ".repeat(4)}` },
  });
  expect(created.ok()).toBeTruthy();
  const { id } = await created.json();
  const note = await page.request.post("/api/notes", { headers, data: { title: "In a long notebook", parentId: id } });
  expect(note.ok()).toBeTruthy();
  await page.reload();

  const sidebar = page.locator("aside").first();
  const label = sidebar.getByRole("button", { name: new RegExp(`^${prefix}`) });
  const count = label.locator("xpath=..").locator(':scope > [aria-hidden="true"]');
  await expect(count).toHaveText("1");
  const [countBox, sidebarBox] = await Promise.all([count.boundingBox(), sidebar.boundingBox()]);
  // The count stays clear of the sidebar's padding and divider instead of being pushed under them
  expect(countBox!.x + countBox!.width).toBeLessThanOrEqual(sidebarBox!.x + sidebarBox!.width - 12);

  await page.request.delete(`/api/notebooks/${id}`, { headers });
});
