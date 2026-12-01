import { afterEach, describe, expect, it, vi } from "vitest";
import {
  UPDATE_CHECK_MIN_INTERVAL_MS,
  checkForAppUpdate,
  dismissAppUpdate,
  getAppUpdateSnapshot,
  isAppUpdateVisible,
  notifyServiceWorkerUpdated,
  resetAppUpdate,
  setServiceWorkerRegistration,
  startAppUpdateCheck,
} from "./app-update";

function jsonResponse(body: unknown, status = 200, contentType = "application/json; charset=utf-8"): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": contentType },
  });
}

afterEach(() => {
  resetAppUpdate();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("app-update", () => {
  it("flags an update when /version.json reports a different buildId", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ version: "1.1.1", gitSha: "abcdef1", buildId: "1.1.1-abcdef1-new" }));
    vi.stubGlobal("fetch", fetchMock);

    const found = await checkForAppUpdate({ force: true, currentBuildId: "1.1.1-1111111-old" });
    expect(found).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith("/version.json", { cache: "no-store", credentials: "same-origin" });
    expect(getAppUpdateSnapshot()).toMatchObject({
      updateAvailable: true,
      availableBuildId: "1.1.1-abcdef1-new",
      availableVersion: "1.1.1",
    });
    expect(isAppUpdateVisible()).toBe(true);
  });

  it("stays quiet when /version.json matches the running buildId", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ version: "1.1.1", buildId: "same-build" })));

    const found = await checkForAppUpdate({ force: true, currentBuildId: "same-build" });
    expect(found).toBe(false);
    expect(getAppUpdateSnapshot().updateAvailable).toBe(false);
    expect(isAppUpdateVisible()).toBe(false);
  });

  it("ignores non-JSON responses such as sign-in proxy HTML login pages and HTTP errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse("<html>Cloudflare Access</html>", 200, "text/html")));
    expect(await checkForAppUpdate({ force: true, currentBuildId: "cur" })).toBe(false);
    expect(getAppUpdateSnapshot().updateAvailable).toBe(false);

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ buildId: "new" }, 503)));
    expect(await checkForAppUpdate({ force: true, currentBuildId: "cur" })).toBe(false);

    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("network down"))));
    expect(await checkForAppUpdate({ force: true, currentBuildId: "cur" })).toBe(false);
  });

  it("throttles automatic checks until the minimum interval elapses", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ buildId: "same" }));
    vi.stubGlobal("fetch", fetchMock);

    await checkForAppUpdate({ currentBuildId: "same", now: 100_000 });
    await checkForAppUpdate({ currentBuildId: "same", now: 100_000 + UPDATE_CHECK_MIN_INTERVAL_MS - 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await checkForAppUpdate({ currentBuildId: "same", now: 100_000 + UPDATE_CHECK_MIN_INTERVAL_MS });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("hides the dismissed build and shows the prompt again when an even newer build deploys", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ buildId: "build-2" })));
    await checkForAppUpdate({ force: true, currentBuildId: "build-1" });
    expect(isAppUpdateVisible()).toBe(true);

    dismissAppUpdate();
    expect(isAppUpdateVisible()).toBe(false);

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ buildId: "build-3" })));
    await checkForAppUpdate({ force: true, currentBuildId: "build-1" });
    expect(isAppUpdateVisible()).toBe(true);
    expect(getAppUpdateSnapshot().availableBuildId).toBe("build-3");
  });

  it("also triggers service worker registration.update() and handles controllerchange updates", async () => {
    const update = vi.fn(async () => undefined);
    setServiceWorkerRegistration({ update } as unknown as ServiceWorkerRegistration);
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ buildId: "same" })));

    await checkForAppUpdate({ force: true, currentBuildId: "same" });
    expect(update).toHaveBeenCalledTimes(1);

    notifyServiceWorkerUpdated();
    expect(isAppUpdateVisible()).toBe(true);
  });

  it("does nothing in development builds and checks on visibility/online in production", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ buildId: "new-build" }));
    vi.stubGlobal("fetch", fetchMock);

    vi.stubEnv("PROD", false);
    const stopDev = startAppUpdateCheck();
    window.dispatchEvent(new Event("online"));
    expect(fetchMock).not.toHaveBeenCalled();
    stopDev();

    vi.stubEnv("PROD", true);
    const stopProd = startAppUpdateCheck();
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    stopProd();
  });
});
