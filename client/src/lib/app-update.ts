/**
 * Detects newly deployed client builds by comparing this bundle's BUILD_ID against /version.json
 * (served with Cache-Control: no-cache) and service worker controller updates.
 *
 * A tiny external store read with useSyncExternalStore, matching lib/connection.ts.
 */
import { BUILD_ID } from "./version";

/** Minimum gap between automatic version checks on focus/visibility events. */
export const UPDATE_CHECK_MIN_INTERVAL_MS = 60 * 1000;
/** Periodic check interval while the app stays open in the foreground. */
export const UPDATE_CHECK_POLL_INTERVAL_MS = 10 * 60 * 1000;

export interface AppUpdateSnapshot {
  /** A newer client build or service worker is live on the server. */
  updateAvailable: boolean;
  /** Identifier of the newer build (used so dismissing one build still shows later builds). */
  availableBuildId: string | null;
  /** Human-readable version from /version.json, if present. */
  availableVersion: string | null;
  /** Build id the user dismissed in this session. */
  dismissedBuildId: string | null;
}

const initialSnapshot: AppUpdateSnapshot = {
  updateAvailable: false,
  availableBuildId: null,
  availableVersion: null,
  dismissedBuildId: null,
};

let snapshot: AppUpdateSnapshot = initialSnapshot;
const listeners = new Set<() => void>();
let lastCheckedAt = 0;
let inFlightCheck: Promise<boolean> | null = null;
let swRegistration: ServiceWorkerRegistration | null = null;

function emit(changes: Partial<AppUpdateSnapshot>): void {
  snapshot = { ...snapshot, ...changes };
  listeners.forEach((listener) => listener());
}

/** Subscribes to app update state changes; returns the unsubscribe function. */
export function subscribeAppUpdate(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Current app update state (a new object after every change). */
export function getAppUpdateSnapshot(): AppUpdateSnapshot {
  return snapshot;
}

/** Whether the update prompt should be shown to the user. */
export function isAppUpdateVisible(state: AppUpdateSnapshot = snapshot): boolean {
  return state.updateAvailable && state.availableBuildId !== state.dismissedBuildId;
}

/** Hides the update prompt for the currently detected build until a newer one arrives. */
export function dismissAppUpdate(): void {
  if (!snapshot.updateAvailable) return;
  emit({ dismissedBuildId: snapshot.availableBuildId });
}

/** Stores the active ServiceWorkerRegistration so update checks also refresh sw.js. */
export function setServiceWorkerRegistration(registration: ServiceWorkerRegistration | null): void {
  swRegistration = registration;
}

/** Flags an update when a new service worker takes control after initial load. */
export function notifyServiceWorkerUpdated(): void {
  if (snapshot.updateAvailable) return;
  emit({
    updateAvailable: true,
    availableBuildId: "sw-update",
    availableVersion: null,
  });
}

/** Resets module state (for tests). */
export function resetAppUpdate(): void {
  snapshot = initialSnapshot;
  lastCheckedAt = 0;
  inFlightCheck = null;
  swRegistration = null;
  listeners.forEach((listener) => listener());
}

/**
 * Fetches /version.json (bypassing HTTP cache) and compares its buildId to this bundle's BUILD_ID.
 * Silently ignores offline errors, non-JSON sign-in proxy redirects (e.g. Cloudflare Access), and
 * malformed payloads.
 */
export function checkForAppUpdate(options?: {
  force?: boolean;
  currentBuildId?: string;
  now?: number;
}): Promise<boolean> {
  if (inFlightCheck) return inFlightCheck;

  const force = options?.force ?? false;
  const now = options?.now ?? Date.now();
  const currentBuildId = options?.currentBuildId ?? BUILD_ID;

  if (typeof navigator !== "undefined" && !navigator.onLine) {
    return Promise.resolve(false);
  }
  if (!force && lastCheckedAt > 0 && now - lastCheckedAt < UPDATE_CHECK_MIN_INTERVAL_MS) {
    return Promise.resolve(false);
  }

  lastCheckedAt = now;

  if (swRegistration && typeof swRegistration.update === "function") {
    void swRegistration.update().catch(() => {});
  }

  inFlightCheck = (async () => {
    try {
      const response = await fetch("/version.json", {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!response.ok) return false;

      const contentType = response.headers?.get?.("content-type") ?? "";
      if (!contentType.toLowerCase().includes("application/json")) return false;

      const payload = (await response.json()) as {
        buildId?: unknown;
        version?: unknown;
      };
      if (typeof payload?.buildId !== "string" || payload.buildId.length === 0) return false;

      if (payload.buildId !== currentBuildId) {
        if (snapshot.availableBuildId !== payload.buildId || !snapshot.updateAvailable) {
          emit({
            updateAvailable: true,
            availableBuildId: payload.buildId,
            availableVersion: typeof payload.version === "string" ? payload.version : null,
          });
        }
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      inFlightCheck = null;
    }
  })();

  return inFlightCheck;
}

/**
 * Starts checking for newly deployed builds in production when the app regains focus, returns to
 * the foreground, reconnects, or stays open across the polling interval. Returns a cleanup hook.
 */
export function startAppUpdateCheck(): () => void {
  if (!import.meta.env.PROD || typeof window === "undefined") return () => {};

  // Avoid an immediate redundant request right after page load
  lastCheckedAt = Date.now();

  const onVisible = () => {
    if (document.visibilityState === "visible") void checkForAppUpdate();
  };
  const onFocus = () => {
    if (document.visibilityState === "visible") void checkForAppUpdate();
  };
  const onOnline = () => {
    if (document.visibilityState === "visible") void checkForAppUpdate({ force: true });
  };

  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onFocus);
  window.addEventListener("online", onOnline);
  const timerId = window.setInterval(() => {
    if (document.visibilityState === "visible") void checkForAppUpdate();
  }, UPDATE_CHECK_POLL_INTERVAL_MS);

  return () => {
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("online", onOnline);
    window.clearInterval(timerId);
  };
}
