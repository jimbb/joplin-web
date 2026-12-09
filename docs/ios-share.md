# Share to Joplin from iPhone (iOS Shortcuts)

iOS Safari does not support the Web Share Target API, so Joplin Web exposes a dedicated inbox endpoint (`POST /api/inbox`) authenticated by a personal share token (`jw_…`). An iOS Shortcut in your Share Sheet can send webpages, links, plain text, photos, PDFs, and other files straight into your Joplin inbox notebook.

## Prerequisites

1. **Persistent storage enabled:** `CACHE_DIR` must be set on your Joplin Web server.
2. **Default inbox notebook (optional):** Set `INBOX_NOTEBOOK` to your preferred notebook title or 32-hex ID (for example `INBOX_NOTEBOOK=Pending to sort`). When unset or not found, Joplin Web falls back to `Inbox`, then `Pending to sort`, then the first writable notebook.
3. **Direct reachability from your phone:** Point the Shortcut at a URL your iPhone can reach directly (for example over Tailscale without an interactive sign-in proxy like Cloudflare Access in front of `/api/inbox`).

## 1. Create a personal share token

1. Open Joplin Web, click your avatar menu in the top-right corner, and open **Security**.
2. Scroll to **Share from iPhone** and click **Create token**.
3. Enter a device name (e.g. `iPhone`) and confirm your Joplin password (if two-factor authentication is enabled, complete the 5-minute step-up check first).
4. Copy the generated `jw_…` token — it is shown **once**.

### Security properties

- **Inbox-only scope:** A `jw_…` token can only create new notes through `POST /api/inbox`. Every other `/api/*` route rejects it immediately with `401`.
- **No cookies / no browser origin:** `POST /api/inbox` ignores browser cookies and `X-API-AUTH`; it only reads `Authorization: Bearer jw_…` and rejects requests carrying an `Origin` header or a `Sec-Fetch-Site` other than `none` up front with `403`.
- **Split-key storage:** Only a SHA-256 hash and your credentials encrypted with AES-256-GCM under a key derived from the token itself are stored in `CACHE_DIR/auth/share-tokens.json` (`0600`). The server alone cannot decrypt your Joplin password without the token from your phone.
- **Revocation:** You can hold up to 10 tokens per user and revoke any token individually in **Security**. Revoking all trusted devices or changing 2FA factors revokes all share tokens too. Logging out of a single browser does **not** revoke your share tokens. If you change your Joplin Server password, recreate the token in **Security**.

---

## 2. Endpoint reference (`POST /api/inbox`)

### Authentication

```http
Authorization: Bearer jw_<43-char base64url>
```

Failed lookups/decrypts for well-formed `jw_…` tokens are rate-limited per IP (`AUTH_RATE_LIMIT_MAX` per 15 minutes, default `30`). Browser requests (`Origin` or `Sec-Fetch-Site` other than `none`) are rejected up front with `403` before hitting the rate limiter.

### Content types & size limits

- `multipart/form-data` (up to **25 MB**, matching `POST /api/resources`) — standard for iOS Shortcuts **Get Contents of URL** with **Request Body: Form**.
- `application/json` (up to **10 MB**) — convenient for rendered Safari HTML captures or scripts.
- Individual text fields are capped at **5 MB** for `html` (and 25,000 DOM elements) and **1 MB** for every other text field (`413` with `message`).

### Fields

All fields are optional, but at least one of `url`, `html`, `text`, or a file part is required.

| Field | Format | Behavior |
| :--- | :--- | :--- |
| `url` + `html` | JSON or Form | Runs Readability on the captured page HTML, downloads public images as Joplin attachments (`:/id`, SSRF-guarded), converts to Markdown, and sets `source_url` (`kind: "article"`). |
| `url` alone, or `text` containing only a single `http(s)` URL | JSON or Form | Fetches the URL server-side with Readability + image attachments (`kind: "article"`). If fetching or extraction fails (403, paywall, PDF/non-HTML, timeout, private IP), saves a **bookmark** note instead (`kind: "bookmark"`, `title` = URL host + path, `source_url` set) so shares are never lost. |
| `text` | JSON or Form | Saves a Markdown note with `text` as the body (`kind: "text"`). Title defaults to the first non-empty line trimmed to 80 characters. |
| `file` (repeatable, or any other file part name) | Multipart Form | Uploads each file as a Joplin attachment (and triggers background OCR when `OCR_SERVICE_URL` is configured). Images are embedded inline as `![name](:/id)`; other files (PDFs, etc.) link as `[name](:/id)`. All files plus any `text` go into one note (`kind: "files"`). Title defaults to the first file name, or `Shared <kind> YYYY-MM-DD HH:mm` if unnamed. |
| `title` | Optional string | Explicit note title override. |
| `notebook` | Optional string | Target notebook override: either a 32-hex notebook ID or an exact notebook title. Returns `404` if not found or `422` if encrypted. |
| `tags` | Optional string or string array | Comma-separated tag names (e.g. `ios, reading`) or a JSON array of strings (up to 10 tags). |

### Responses

Every response — both success (`201`) and errors (`400`, `401`, `404`, `413`, `422`, `429`, `500`, `503`) — includes a top-level string `message` ready to display directly in an iOS Notification. Errors also include `error`.

**Success (`201 Created`):**

```json
{
  "id": "a1b2c3d4e5f60718293a4b5c6d7e8f90",
  "title": "IMG_0001.jpeg",
  "notebook": "Pending to sort",
  "kind": "files",
  "message": "Saved \"IMG_0001.jpeg\" to Pending to sort"
}
```

**Error (e.g. `401 Unauthorized`):**

```json
{
  "error": "Share token is invalid or was revoked",
  "message": "Not saved: share token was revoked or is invalid"
}
```

---

## 3. Generate the Shortcut (needs a Mac to sign it)

[`docs/ios-shortcut/build-shortcut.py`](ios-shortcut/build-shortcut.py) writes the whole Shortcut below (Safari pages → `url` + selection + title, links and text → `text`, everything else → `file` parts, then a notification with `message`). iOS only imports signed files, so sign it on any Mac:

```bash
python3 docs/ios-shortcut/build-shortcut.py unsigned.shortcut https://notes.example.ts.net/api/inbox
shortcuts sign --mode anyone --input unsigned.shortcut --output "Save to Joplin.shortcut"
```

Open the signed file on the iPhone (AirDrop, Files or a download link); iOS asks for the share token while adding it. Pass a file holding the token as a third argument to bake it in instead (then the signed file is a secret).

## 4. Build the "Save to Joplin" iOS Shortcut by hand

Open the **Shortcuts** app on your iPhone, tap **+**, and name it **Save to Joplin**.

### Configure Share Sheet input

1. Tap the **(i)** info button at the bottom and turn on **Show in Share Sheet**.
2. Tap **Receive** at the top of the editor and set it to **Receive Any input from Share Sheet**.

### Add actions

1. **Text** (store your token once):
   - Value: `jw_...` *(paste the token you created in Security settings)*
   - *(Optional: store your server base URL in a second Text action, e.g. `https://joplin.tailnet.ts.net`.)*
2. **If** `Shortcut Input` **Type** is **Safari web page**:
   - **Run JavaScript on Webpage** *(requires Settings → Shortcuts → Advanced → Allow Running Scripts)* on `Shortcut Input`:
     ```js
     completion({
       url: location.href,
       title: document.title,
       html: document.documentElement.outerHTML
     });
     ```
   - **Get Contents of URL**:
     - URL: `https://<your-joplin-web-host>/api/inbox`
     - Method: `POST`
     - Headers:
       - `Authorization`: `Bearer <Token Text>`
       - `Content-Type`: `application/json`
     - Request Body: **File** → select the **JavaScript Result** *(or **JSON** with keys `url`, `title`, `html` pulled from JavaScript Result)*
   - *(Simpler alternative without enabling JavaScript in Shortcuts: skip Run JavaScript on Webpage and POST a **Form** body with Text field `url` = `Shortcut Input` — the server will fetch and clip the page itself, falling back to a bookmark if blocked.)*
3. **Otherwise**:
   - **If** `Shortcut Input` **Type** is **URL** or **Text**:
     - **Get Contents of URL**:
       - URL: `https://<your-joplin-web-host>/api/inbox`
       - Method: `POST`
       - Headers:
         - `Authorization`: `Bearer <Token Text>`
       - Request Body: **Form**
         - Text field `text` = `Shortcut Input` *(single URLs are automatically clipped; multi-word text is saved as a Markdown note)*
   - **Otherwise** *(Photos, PDFs, Files, Screenshots)*:
     - **Get Contents of URL**:
       - URL: `https://<your-joplin-web-host>/api/inbox`
       - Method: `POST`
       - Headers:
         - `Authorization`: `Bearer <Token Text>`
       - Request Body: **Form**
         - File field `file` = `Shortcut Input` *(when you share multiple photos or files at once, iOS Shortcuts sends multiple `file` parts and Joplin Web puts all of them in a single note)*
   - **End If**
4. **End If**
5. **Get Dictionary Value**:
   - Get **Value** for key `message` in **If Result** *(the response from Get Contents of URL)*
6. **Show Notification**:
   - Title: `Joplin`
   - Body: **Dictionary Value** *(shows e.g. `Saved "IMG_0001.jpeg" to Pending to sort` or `Not saved: ...`)*

### Quick curl smoke test

```bash
curl -sS -X POST "https://<your-joplin-web-host>/api/inbox" \
  -H "Authorization: Bearer jw_..." \
  -F "text=Quick note from curl"
```
