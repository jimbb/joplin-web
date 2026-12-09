import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import * as webauthn from "@/lib/webauthn";
import { jsonResponse, mockFetch } from "@/test/fetch-mock";
import { renderWithProviders } from "@/test/render";
import { SecurityDialog } from "./SecurityDialog";

afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
});

describe("SecurityDialog", () => {
  it("hides add-passkey when WebAuthn is unsupported and supports TOTP setup", async () => {
    vi.spyOn(webauthn, "isWebAuthnSupported").mockReturnValue(false);
    let totpEnabled = false;
    mockFetch(({ method, path }) => {
      if (path === "/api/auth/2fa/status") {
        return jsonResponse({
          persistenceEnabled: true,
          require2fa: false,
          passkeysAvailable: true,
          enrolled: { totp: totpEnabled, passkeysCount: 0, recoveryCodesRemaining: totpEnabled ? 10 : 0 },
          methods: totpEnabled ? ["totp", "recovery"] : [],
          stepUpValid: true,
          stepUpExpiresAt: Date.now() + 300_000,
        });
      }
      if (path === "/api/auth/2fa/passkeys") return jsonResponse({ passkeys: [] });
      if (path === "/api/auth/2fa/trusted-devices") return jsonResponse({ devices: [] });
      if (method === "POST" && path === "/api/auth/2fa/totp/setup") {
        return jsonResponse({
          secret: "TESTSECRETKEY23456",
          otpauthUri: "otpauth://totp/Joplin%20Web:u1?secret=TESTSECRETKEY23456",
          qrDataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
        });
      }
      if (method === "POST" && path === "/api/auth/2fa/totp/confirm") {
        totpEnabled = true;
        return jsonResponse({
          enrolled: true,
          recoveryCodes: [
            "1111-1111-1111-1111",
            "2222-2222-2222-2222",
            "3333-3333-3333-3333",
            "4444-4444-4444-4444",
            "5555-5555-5555-5555",
            "6666-6666-6666-6666",
            "7777-7777-7777-7777",
            "8888-8888-8888-8888",
            "9999-9999-9999-9999",
            "AAAA-BBBB-CCCC-DDDD",
          ],
        });
      }
      return undefined;
    });

    renderWithProviders(<SecurityDialog open={true} onOpenChange={() => undefined} />);

    expect(await screen.findByText("Security settings")).toBeTruthy();
    expect(await screen.findByText("Authenticator app")).toBeTruthy();
    // Passkeys creation hidden cleanly when unsupported and zero enrolled
    expect(screen.queryByRole("button", { name: /Add passkey/i })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Set up" }));
    expect(await screen.findByText("TESTSECRETKEY23456")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Enter the 6-digit code"), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify & enable" }));

    expect(await screen.findByText("1111-1111-1111-1111")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(await screen.findByText("Enabled")).toBeTruthy();
  });

  it("handles passkeys, trusted device revocation, step-up authentication, and REQUIRE_2FA lock", async () => {
    vi.spyOn(webauthn, "isWebAuthnSupported").mockReturnValue(true);
    let stepUpValid = false;
    let passkeys = [
      { id: "pk1", name: "Laptop", createdAt: Date.now() - 86_400_000, lastUsedAt: Date.now() },
    ];
    let devices = [
      {
        id: "dev1",
        label: "Chrome on Linux",
        createdAt: Date.now() - 3600_000,
        lastUsedAt: Date.now(),
        expiresAt: Date.now() + 25 * 86_400_000,
        current: true,
      },
    ];

    const calls = mockFetch(({ method, path, body }) => {
      if (path === "/api/auth/2fa/status") {
        return jsonResponse({
          persistenceEnabled: true,
          require2fa: true,
          passkeysAvailable: true,
          enrolled: { totp: false, passkeysCount: passkeys.length, recoveryCodesRemaining: 10 },
          methods: ["passkey", "recovery"],
          stepUpValid,
          stepUpExpiresAt: stepUpValid ? Date.now() + 300_000 : null,
        });
      }
      if (path === "/api/auth/2fa/passkeys") return jsonResponse({ passkeys });
      if (path === "/api/auth/2fa/trusted-devices") {
        if (method === "DELETE") {
          if (!stepUpValid) {
            return jsonResponse({ error: "Step up", stepUpRequired: true, methods: ["passkey", "recovery"] }, 403);
          }
          devices = [];
          return jsonResponse({ revokedAll: true });
        }
        return jsonResponse({ devices });
      }
      if (method === "PUT" && path === "/api/auth/2fa/passkeys/pk1") {
        passkeys = [{ ...passkeys[0], name: (body as { name: string }).name }];
        return jsonResponse({ passkey: passkeys[0] });
      }
      if (method === "POST" && path === "/api/auth/2fa/step-up/recovery") {
        stepUpValid = true;
        return jsonResponse({ verified: true, stepUpExpiresAt: Date.now() + 300_000, recoveryCodesRemaining: 9 });
      }
      return undefined;
    });

    renderWithProviders(<SecurityDialog open={true} onOpenChange={() => undefined} />);

    expect(await screen.findByText("Laptop")).toBeTruthy();
    expect(screen.getByText("Chrome on Linux")).toBeTruthy();
    expect(screen.getByText("This device")).toBeTruthy();

    // Only 1 factor under REQUIRE_2FA=true -> remove button disabled
    expect((screen.getByRole("button", { name: "Remove passkey Laptop" }) as HTMLButtonElement).disabled).toBe(true);

    // Revoking all trusted devices without step-up triggers inline step-up verification
    fireEvent.click(screen.getByRole("button", { name: "Revoke all" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));

    expect(await screen.findByText("Identity verification required")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Recovery code"), { target: { value: "AAAA-BBBB-CCCC-DDDD" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    expect(await screen.findByText("Identity verified for 5 minutes.")).toBeTruthy();

    // Now revoke all succeeds
    fireEvent.click(screen.getByRole("button", { name: "Revoke all" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    expect(await screen.findByText("No trusted devices remembered.")).toBeTruthy();

    // Rename passkey
    fireEvent.click(screen.getByRole("button", { name: "Rename passkey Laptop" }));
    fireEvent.change(screen.getByLabelText("New passkey name"), { target: { value: "Work MacBook" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT" && c.path === "/api/auth/2fa/passkeys/pk1")).toBe(true));
    expect(await screen.findByText("Work MacBook")).toBeTruthy();
  });

  it("lists remembered sign-ins and supports revoking one and revoking all with step-up", async () => {
    vi.spyOn(webauthn, "isWebAuthnSupported").mockReturnValue(false);
    let stepUpValid = false;
    let entries = [
      {
        id: "rem1",
        userAgent: "Firefox on macOS",
        createdAt: Date.now() - 2 * 86_400_000,
        lastUsedAt: Date.now() - 3600_000,
        expiresAt: Date.now() + 28 * 86_400_000,
        current: true,
      },
      {
        id: "rem2",
        userAgent: "Chrome on Android",
        createdAt: Date.now() - 5 * 86_400_000,
        lastUsedAt: Date.now() - 86_400_000,
        expiresAt: Date.now() + 25 * 86_400_000,
        current: false,
      },
    ];

    const calls = mockFetch(({ method, path }) => {
      if (path === "/api/auth/2fa/status") {
        return jsonResponse({
          persistenceEnabled: true,
          require2fa: false,
          passkeysAvailable: false,
          enrolled: { totp: true, passkeysCount: 0, recoveryCodesRemaining: 10 },
          methods: ["totp", "recovery"],
          stepUpValid,
          stepUpExpiresAt: stepUpValid ? Date.now() + 300_000 : null,
        });
      }
      if (path === "/api/auth/2fa/passkeys") return jsonResponse({ passkeys: [] });
      if (path === "/api/auth/2fa/trusted-devices") return jsonResponse({ devices: [] });
      if (path === "/api/auth/remembered") {
        if (method === "DELETE") {
          if (!stepUpValid) {
            return jsonResponse({ error: "Step up", stepUpRequired: true, methods: ["totp", "recovery"] }, 403);
          }
          entries = [];
          return jsonResponse({ revokedAll: true });
        }
        return jsonResponse({ entries });
      }
      if (method === "DELETE" && path === "/api/auth/remembered/rem2") {
        if (!stepUpValid) {
          return jsonResponse({ error: "Step up", stepUpRequired: true, methods: ["totp", "recovery"] }, 403);
        }
        entries = entries.filter((e) => e.id !== "rem2");
        return jsonResponse({ removed: true });
      }
      if (method === "POST" && path === "/api/auth/2fa/step-up/totp") {
        stepUpValid = true;
        return jsonResponse({ verified: true, stepUpExpiresAt: Date.now() + 300_000 });
      }
      return undefined;
    });

    renderWithProviders(<SecurityDialog open={true} onOpenChange={() => undefined} />);

    const section = await screen.findByRole("region", { name: "Remembered sign-ins" });
    expect(await within(section).findByText("Firefox on macOS")).toBeTruthy();
    expect(within(section).getByText("Chrome on Android")).toBeTruthy();
    expect(within(section).getByText("This device")).toBeTruthy();

    // Revoking without step-up opens inline step-up verification
    fireEvent.click(within(section).getByRole("button", { name: "Revoke remembered sign-in Chrome on Android" }));
    expect(await screen.findByText("Identity verification required")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Authenticator 6-digit code"), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    expect(await screen.findByText("Identity verified for 5 minutes.")).toBeTruthy();

    // Revoke one now succeeds
    fireEvent.click(within(section).getByRole("button", { name: "Revoke remembered sign-in Chrome on Android" }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === "DELETE" && c.path === "/api/auth/remembered/rem2")).toBe(true)
    );
    await waitFor(() => expect(within(section).queryByText("Chrome on Android")).toBeNull());
    expect(within(section).getByText("Firefox on macOS")).toBeTruthy();

    // Revoke all with confirmation
    fireEvent.click(within(section).getByRole("button", { name: "Revoke all" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    expect(await within(section).findByText("No remembered sign-ins.")).toBeTruthy();
  });

  it("lists, creates (with step-up and password check), shows once with copy, and revokes share tokens via ConfirmDialog", async () => {
    vi.spyOn(webauthn, "isWebAuthnSupported").mockReturnValue(false);
    let stepUpValid = false;
    let tokens: Array<{ id: string; name: string; createdAt: number; lastUsedAt: number | null }> = [
      {
        id: "tok1",
        name: "Old iPad",
        createdAt: Date.now() - 10 * 86_400_000,
        lastUsedAt: Date.now() - 86_400_000,
      },
    ];

    const calls = mockFetch(({ method, path, body }) => {
      if (path === "/api/auth/2fa/status") {
        return jsonResponse({
          persistenceEnabled: true,
          require2fa: false,
          passkeysAvailable: false,
          enrolled: { totp: true, passkeysCount: 0, recoveryCodesRemaining: 10 },
          methods: ["totp", "recovery"],
          stepUpValid,
          stepUpExpiresAt: stepUpValid ? Date.now() + 300_000 : null,
        });
      }
      if (path === "/api/auth/2fa/passkeys") return jsonResponse({ passkeys: [] });
      if (path === "/api/auth/2fa/trusted-devices") return jsonResponse({ devices: [] });
      if (path === "/api/auth/remembered") return jsonResponse({ entries: [] });
      if (path === "/api/auth/share-tokens") {
        if (method === "POST") {
          if (!stepUpValid) {
            return jsonResponse({ error: "Step up", stepUpRequired: true, methods: ["totp", "recovery"] }, 403);
          }
          const payload = body as { name: string; password: string };
          if (payload.password !== "correct-pw") {
            return jsonResponse({ error: "Invalid Joplin password." }, 400);
          }
          const created = {
            id: "tok2",
            name: payload.name,
            createdAt: Date.now(),
            lastUsedAt: null,
          };
          tokens = [created, ...tokens];
          return jsonResponse({ token: "jw_TESTTOKEN123456789012345678901234567890123", entry: created }, 201);
        }
        return jsonResponse({ tokens });
      }
      if (method === "DELETE" && path === "/api/auth/share-tokens/tok1") {
        if (!stepUpValid) {
          return jsonResponse({ error: "Step up", stepUpRequired: true, methods: ["totp", "recovery"] }, 403);
        }
        tokens = tokens.filter((t) => t.id !== "tok1");
        return jsonResponse({ removed: true });
      }
      if (method === "POST" && path === "/api/auth/2fa/step-up/totp") {
        stepUpValid = true;
        return jsonResponse({ verified: true, stepUpExpiresAt: Date.now() + 300_000 });
      }
      return undefined;
    });

    renderWithProviders(<SecurityDialog open={true} onOpenChange={() => undefined} />);

    const section = await screen.findByRole("region", { name: "Share from iPhone" });
    expect(await within(section).findByText("Old iPad")).toBeTruthy();

    // Creating a token without step-up prompts for inline step-up verification
    fireEvent.click(within(section).getByRole("button", { name: "Create token" }));
    fireEvent.change(within(section).getByLabelText("Token name"), { target: { value: "My iPhone" } });
    fireEvent.change(within(section).getByLabelText("Joplin password"), { target: { value: "wrong-pw" } });
    fireEvent.click(within(section).getByRole("button", { name: "Create" }));
    expect(await screen.findByText("Identity verification required")).toBeTruthy();

    // Complete step-up
    fireEvent.change(screen.getByLabelText("Authenticator 6-digit code"), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    expect(await screen.findByText("Identity verified for 5 minutes.")).toBeTruthy();

    // Wrong Joplin password shows error inline without clearing the form
    fireEvent.click(within(section).getByRole("button", { name: "Create" }));
    expect(await screen.findByText("Invalid Joplin password.")).toBeTruthy();

    // Correct Joplin password creates token and shows it once with setup text + Copy button
    fireEvent.change(within(section).getByLabelText("Joplin password"), { target: { value: "correct-pw" } });
    fireEvent.click(within(section).getByRole("button", { name: "Create" }));

    const tokenBox = await within(section).findByRole("status", { name: "New share token" });
    expect(within(tokenBox).getByText("jw_TESTTOKEN123456789012345678901234567890123")).toBeTruthy();
    expect(within(tokenBox).getByText(/paste this token when it asks/i)).toBeTruthy();
    expect(within(tokenBox).getByRole("button", { name: "Copy" })).toBeTruthy();
    expect(await within(section).findByText("My iPhone")).toBeTruthy();
    expect(within(section).getByText(/Last used Never/)).toBeTruthy();

    // Dismiss one-time display
    fireEvent.click(within(tokenBox).getByRole("button", { name: "Done" }));
    expect(within(section).queryByText("jw_TESTTOKEN123456789012345678901234567890123")).toBeNull();

    // Revoke "Old iPad" opens ConfirmDialog; confirming revokes it
    fireEvent.click(within(section).getByRole("button", { name: "Revoke share token Old iPad" }));
    const confirmDialog = await screen.findByRole("dialog", { name: /Revoke share token "Old iPad"/i });
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Revoke" }));

    await waitFor(() =>
      expect(calls.some((c) => c.method === "DELETE" && c.path === "/api/auth/share-tokens/tok1")).toBe(true)
    );
    await waitFor(() => expect(within(section).queryByText("Old iPad")).toBeNull());
    expect(within(section).getByText("My iPhone")).toBeTruthy();
  });
});
