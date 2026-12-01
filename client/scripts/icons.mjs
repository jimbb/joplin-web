/**
 * Renders the PWA and Chrome extension icons (PNG) from their SVG sources:
 * - public/icon.svg (favicon & standard PWA icons, transparent squircle corners)
 * - scripts/icon-maskable.svg (full-bleed, for maskable icons and Apple touch icon)
 * - ../extension/icons/icon.svg (Clip to Joplin Web Chrome extension toolbar icons)
 *
 * Run after changing an icon: `npm --prefix client run icons`
 * Uses a locally installed Chrome through Playwright, like the screenshots script.
 *   ICONS_CHANNEL   "chrome" (default) or "msedge"
 */
import { chromium } from "playwright";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CLIENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ICONS = [
  { source: "public/icon.svg", size: 192, out: "public/icons/icon-192.png" },
  { source: "public/icon.svg", size: 512, out: "public/icons/icon-512.png" },
  { source: "scripts/icon-maskable.svg", size: 512, out: "public/icons/icon-maskable-512.png" },
  { source: "scripts/icon-maskable.svg", size: 180, out: "public/apple-touch-icon.png" },
  { source: "../extension/icons/icon.svg", size: 16, out: "../extension/icons/icon16.png" },
  { source: "../extension/icons/icon.svg", size: 32, out: "../extension/icons/icon32.png" },
  { source: "../extension/icons/icon.svg", size: 48, out: "../extension/icons/icon48.png" },
  { source: "../extension/icons/icon.svg", size: 128, out: "../extension/icons/icon128.png" },
];

const browser = await chromium.launch({ channel: process.env.ICONS_CHANNEL || "chrome" });
try {
  for (const { source, size, out } of ICONS) {
    const svg = await readFile(path.join(CLIENT_DIR, source), "utf8");
    const page = await browser.newPage({ viewport: { width: size, height: size } });
    await page.setContent(
      `<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`
    );
    await mkdir(path.dirname(path.join(CLIENT_DIR, out)), { recursive: true });
    await page.screenshot({ path: path.join(CLIENT_DIR, out), omitBackground: true });
    await page.close();
    console.log(`saved ${out}`);
  }
} finally {
  await browser.close();
}
