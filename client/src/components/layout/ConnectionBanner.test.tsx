import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { recordResponse, recordSignInRedirect, resetConnection } from "@/lib/connection";
import { notifyServiceWorkerUpdated, resetAppUpdate } from "@/lib/app-update";
import { ConnectionBanner } from "./ConnectionBanner";

afterEach(() => {
  cleanup();
  resetConnection();
  resetAppUpdate();
});

describe("ConnectionBanner", () => {
  it("offers a reload while a sign-in proxy wants its login page", () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    render(<ConnectionBanner />);
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();

    act(() => recordSignInRedirect());
    expect(screen.getByText(/Your sign-in to this site has expired/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(reload).toHaveBeenCalledTimes(1);

    act(() => recordResponse(200, true, ""));
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
  });

  it("prompts for a one-click refresh when a new version is deployed and lets the user dismiss it", () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    render(<ConnectionBanner />);
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();

    act(() => notifyServiceWorkerUpdated());
    expect(screen.getByText(/New version available/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(reload).toHaveBeenCalledTimes(1);

    // Sign-in redirect takes precedence over the update prompt
    act(() => recordSignInRedirect());
    expect(screen.getByText(/Your sign-in to this site has expired/)).toBeTruthy();
    expect(screen.queryByText(/New version available/)).toBeNull();

    act(() => recordResponse(200, true, ""));
    expect(screen.getByText(/New version available/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss update notice" }));
    expect(screen.queryByText(/New version available/)).toBeNull();
  });
});
