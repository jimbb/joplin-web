import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { DEMO_EMAIL, DEMO_PASSWORD } from "./helpers";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SERVER_DIR = path.join(REPO_ROOT, "server");
const CLIENT_DIR = path.join(REPO_ROOT, "client");

async function getFreePort(avoid = new Set<number>()): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = net.createServer();
      server.unref();
      server.on("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        const allocated = typeof addr === "object" && addr ? addr.port : 0;
        server.close((err) => (err ? reject(err) : resolve(allocated)));
      });
    });
    if (!avoid.has(port)) {
      avoid.add(port);
      return port;
    }
  }
  throw new Error("Could not allocate unique free port");
}

function attachLogTail(proc: ChildProcess): () => string {
  let output = "";
  const append = (chunk: Buffer) => {
    output = (output + chunk.toString("utf8")).slice(-4000);
  };
  proc.stdout?.on("data", append);
  proc.stderr?.on("data", append);
  return () => output;
}

async function killProcessGroup(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null || !proc.pid) return;
  const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
  try {
    process.kill(-proc.pid, "SIGTERM");
  } catch {
    return;
  }
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
  if (proc.exitCode === null && proc.signalCode === null) {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      // ignore if already gone
    }
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1000))]);
  }
}

async function waitForHttpReady(url: string, proc: ChildProcess, getLogs: () => string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Process exited early (${proc.exitCode}) waiting for ${url}:\n${getLogs()}`);
    }
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // keep polling until deadline
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for ${url}:\n${getLogs()}`);
}

async function startIsolatedDemo(): Promise<{ baseUrl: string; apiUrl: string; stop: () => Promise<void> }> {
  const usedPorts = new Set<number>();
  const apiPort = await getFreePort(usedPorts);
  const mockPort = await getFreePort(usedPorts);
  const clientPort = await getFreePort(usedPorts);
  const cacheDir = await mkdtemp(path.join(tmpdir(), "joplin-web-share-e2e-"));

  const serverEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(apiPort),
    MOCK_JOPLIN_PORT: String(mockPort),
    CACHE_DIR: cacheDir,
    CACHE_TTL_MS: "0",
    INBOX_NOTEBOOK: "Work",
    REQUIRE_2FA: "false",
    CORS_ORIGIN: `http://localhost:${clientPort}`,
    NODE_ENV: "development",
  };
  delete serverEnv.PUBLIC_URL;

  const serverProc = spawn("npm", ["--prefix", SERVER_DIR, "run", "demo"], {
    env: serverEnv,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const getServerLogs = attachLogTail(serverProc);

  const clientProc = spawn(
    "npm",
    ["--prefix", CLIENT_DIR, "run", "dev", "--", "--port", String(clientPort), "--strictPort"],
    {
      env: { ...process.env, API_PROXY_TARGET: `http://localhost:${apiPort}` },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    }
  );
  const getClientLogs = attachLogTail(clientProc);

  const apiUrl = `http://localhost:${apiPort}`;
  const baseUrl = `http://localhost:${clientPort}`;

  const stop = async () => {
    await Promise.allSettled([killProcessGroup(clientProc), killProcessGroup(serverProc)]);
    await rm(cacheDir, { recursive: true, force: true });
  };

  try {
    await waitForHttpReady(`${apiUrl}/api/health`, serverProc, getServerLogs);
    await waitForHttpReady(`${baseUrl}/login`, clientProc, getClientLogs);
  } catch (err) {
    await stop();
    throw err;
  }

  return { baseUrl, apiUrl, stop };
}

test.describe("Share from iPhone tokens", () => {
  test("creates a token in Security settings, saves via POST /api/inbox, and revokes via ConfirmDialog", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const server = await startIsolatedDemo();
    try {
      await page.goto(`${server.baseUrl}/login`);
      await page.getByLabel("Email Address").fill(DEMO_EMAIL);
      await page.getByLabel("Password").fill(DEMO_PASSWORD);
      await page.getByRole("button", { name: "Sign In" }).click();
      await expect(page).toHaveURL(/\/notes(\/[0-9a-f]{32})?$/);

      // Open Security settings
      await page.getByRole("button", { name: "User account menu" }).click();
      await page.getByRole("menuitem", { name: "Security" }).click();
      const dialog = page.getByRole("dialog", { name: /Security settings/i });
      await expect(dialog).toBeVisible();

      const section = dialog.getByRole("region", { name: "Share from iPhone" });
      await expect(section).toBeVisible();
      await expect(section.getByText("No share tokens created yet.")).toBeVisible();

      // Create a new share token
      await section.getByRole("button", { name: "Create token" }).click();
      await section.getByLabel("Token name").fill("My iPhone");
      await section.getByLabel("Joplin password").fill(DEMO_PASSWORD);
      await section.getByRole("button", { name: "Create" }).click();

      const tokenBox = section.getByRole("status", { name: "New share token" });
      await expect(tokenBox).toBeVisible();
      const rawToken = (await tokenBox.locator("code").textContent())?.trim() ?? "";
      expect(rawToken).toMatch(/^jw_[A-Za-z0-9_-]{43}$/);
      await expect(tokenBox.getByRole("button", { name: "Copy" })).toBeVisible();
      await expect(tokenBox.getByText(/Save to Joplin shortcut/i)).toBeVisible();

      // Dismiss one-time token panel
      await tokenBox.getByRole("button", { name: "Done" }).click();
      await expect(tokenBox).toHaveCount(0);
      await expect(section.getByText("My iPhone")).toBeVisible();
      await expect(section.getByText(/Last used Never/)).toBeVisible();

      // Use the token against POST /api/inbox (multipart text, as iOS Shortcuts sends it)
      const form = new FormData();
      form.append("text", "Shared from E2E Shortcut\n\nBody saved via iPhone share token.");
      const inboxRes = await fetch(`${server.apiUrl}/api/inbox`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rawToken}` },
        body: form,
      });
      expect(inboxRes.status).toBe(201);
      const inboxData = (await inboxRes.json()) as {
        id: string;
        title: string;
        notebook: string;
        kind: string;
        message: string;
      };
      expect(inboxData.kind).toBe("text");
      expect(inboxData.notebook).toBe("Work");
      expect(inboxData.message).toBe('Saved "Shared from E2E Shortcut" to Work');

      // Revoke the token via ConfirmDialog
      await section.getByRole("button", { name: "Revoke share token My iPhone" }).click();
      const confirmDialog = page.getByRole("dialog", { name: /Revoke share token "My iPhone"/i });
      await expect(confirmDialog).toBeVisible();
      await confirmDialog.getByRole("button", { name: "Revoke" }).click();

      await expect(section.getByText("No share tokens created yet.")).toBeVisible();

      // Revoked token is immediately rejected on /api/inbox with top-level message
      const revokedRes = await fetch(`${server.apiUrl}/api/inbox`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: "Should fail after revoke" }),
      });
      expect(revokedRes.status).toBe(401);
      const revokedData = (await revokedRes.json()) as { error: string; message: string };
      expect(revokedData.message).toMatch(/^Not saved:/);
    } finally {
      await server.stop();
    }
  });

  test("renders Share from iPhone cleanly at phone width in light and dark mode @phone", async ({ page }) => {
    test.setTimeout(60_000);
    const server = await startIsolatedDemo();
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${server.baseUrl}/login`);
      await page.getByLabel("Email Address").fill(DEMO_EMAIL);
      await page.getByLabel("Password").fill(DEMO_PASSWORD);
      await page.getByRole("button", { name: "Sign In" }).click();
      await expect(page).toHaveURL(/\/notes(\/[0-9a-f]{32})?$/);

      await page.getByRole("button", { name: "User account menu" }).click();
      await page.getByRole("menuitem", { name: "Security" }).click();
      const dialog = page.getByRole("dialog", { name: /Security settings/i });
      await expect(dialog).toBeVisible();

      const section = dialog.getByRole("region", { name: "Share from iPhone" });
      await section.scrollIntoViewIfNeeded();
      await expect(section).toBeVisible();

      // Create a token on mobile width and verify no horizontal overflow in light and dark themes
      await section.getByRole("button", { name: "Create token" }).click();
      await section.getByLabel("Token name").fill("iPhone Mini");
      await section.getByLabel("Joplin password").fill(DEMO_PASSWORD);
      await section.getByRole("button", { name: "Create" }).click();
      await expect(section.getByRole("status", { name: "New share token" })).toBeVisible();

      const lightOverflow = await dialog.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
      expect(lightOverflow).toBe(false);

      // Switch to dark mode and verify layout still fits cleanly
      await page.locator("html").evaluate((el) => el.classList.add("dark"));
      const darkOverflow = await dialog.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
      expect(darkOverflow).toBe(false);
    } finally {
      await server.stop();
    }
  });
});
