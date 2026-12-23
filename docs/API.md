# API Documentation

Chatterbox API reference for all endpoints.

## Base URL

```
http://localhost:3000/api
```

## Authentication

Browser endpoints require a valid session cookie set by Better Auth.

Automation endpoints under `/api/v1/` also accept API keys:

```http
Authorization: Bearer op_...
```

Keys are created from Settings -> API Keys. The raw key is shown once,
stored as an HMAC-SHA256 hash, and can be revoked at any time. Hashing uses
`API_TOKEN_HASH_SECRET` when set, otherwise `BETTER_AUTH_SECRET`; the dedicated
secret is optional and lets operators rotate auth/session secrets independently
from API key hashes. `API_TOKEN_HASH_SECRET` must be at least as strong as
`BETTER_AUTH_SECRET`.

## Endpoints

### Health

#### GET `/health`

Health check endpoint.

**Response:**
```json
{
  "status": "ok",
  "timestamp": "2025-01-22T12:00:00.000Z"
}
```

---

### Authentication

#### POST `/auth/sign-up`

Create a new user account.

**Body:**
```json
{
  "email": "user@example.com",
  "password": "securepassword",
  "name": "John Doe"
}
```

#### POST `/auth/sign-in`

Sign in to existing account.

**Body:**
```json
{
  "email": "user@example.com",
  "password": "securepassword"
}
```

#### POST `/auth/sign-out`

Sign out current user.

---

### Plaud Integration

#### POST `/plaud/auth/send-code`

Send a one-time verification code to the user's Plaud email. Handles regional redirects automatically — if the account lives on a different regional server, the correct `apiBase` is returned.

**Body:**
```json
{
  "email": "user@example.com"
}
```

**Response:**
```json
{
  "success": true,
  "otpToken": "eyJhbGc...",
  "apiBase": "https://api-euc1.plaud.ai"
}
```

#### POST `/plaud/auth/verify`

Verify the OTP code and store the encrypted Plaud access and refresh tokens. Both tokens from an email-code sign-in last 30 days.

**Body:**
```json
{
  "code": "123456",
  "otpToken": "eyJhbGc...",
  "apiBase": "https://api-euc1.plaud.ai",
  "email": "user@example.com"
}
```

**Response:**
```json
{
  "success": true,
  "devices": [...]
}
```

#### POST `/plaud/auth/connect-token`

Connect using the Plaud web app's `pld_ut` cookie, which lasts up to 24 hours.
Connector 0.2.4 or newer can also send an optional `refreshToken` from `pld_urt` to renew access until the original 30-day session ends.
An invalid refresh token is dropped. The access token can still connect, and the response includes a `warning`.

**Body:**
```json
{
  "accessToken": "eyJhbGc...",
  "apiBase": "https://api-euc1.plaud.ai",
  "method": "token"
}
```

`method` is optional: `connector`, `email` or `token`. Reconnecting opens the method used last.

#### GET `/plaud/connection`

Get current Plaud connection status. Expiries may be null. `autoRenews` indicates a refresh token is available and the connection has neither ended nor been flagged for reconnect.

**Response:**
```json
{
  "connected": true,
  "server": "eu",
  "plaudEmail": "user@example.com",
  "connectMethod": "email",
  "needsReconnect": false,
  "accessExpiresAt": "2025-01-23T12:00:00.000Z",
  "sessionExpiresAt": "2025-02-21T12:00:00.000Z",
  "autoRenews": true,
  "createdAt": "2025-01-22T12:00:00.000Z",
  "updatedAt": "2025-01-22T12:00:00.000Z"
}
```

#### DELETE `/plaud/connection`

Disconnect the current Plaud account. Deletes the stored connection and device records; synced recordings are preserved in Chatterbox storage.

**Response:**
```json
{
  "success": true
}
```

#### POST `/plaud/sync`

Manually trigger sync of recordings from Plaud device.

**Response:**
```json
{
  "success": true,
  "newRecordings": 5,
  "updatedRecordings": 2,
  "errors": []
}
```

---

### Recordings

#### GET `/recordings`

List all recordings for current user.

**Query Parameters:**
- `limit` (optional): Number of results (default: 50)
- `offset` (optional): Pagination offset (default: 0)

**Response:**
```json
{
  "recordings": [
    {
      "id": "abc123",
      "filename": "Meeting Notes",
      "duration": 3600000,
      "startTime": "2025-01-22T10:00:00.000Z",
      "filesize": 15728640,
      "deviceSn": "888317426694681884"
    }
  ],
  "total": 100
}
```

#### GET `/recordings/[id]`

Get single recording by ID.

**Response:**
```json
{
  "id": "abc123",
  "filename": "Meeting Notes",
  "duration": 3600000,
  "startTime": "2025-01-22T10:00:00.000Z",
  "transcription": {...},
  "aiEnhancements": {...}
}
```

#### GET `/recordings/[id]/audio`

Stream audio file, or download the original when `download=1` is set.

**Query Parameters:**
- `download` (optional): `1` / `true` / `yes` returns `Content-Disposition: attachment` with a filename derived from the recording title and the stored file extension. Range requests are ignored so the saved file is complete.

**Headers:**
- `Range`: Optional byte range (e.g., `bytes=0-1023`). Ignored when `download` is set.

**Response:**
- Content-Type: audio/mpeg, audio/mp4, audio/wav, etc.
- Supports HTTP range requests (206 Partial Content) for playback
- `Content-Disposition: attachment` when downloading

#### PATCH `/recordings/[id]`

Rename a recording. The new title is encrypted at rest. Does not rename the file on Plaud.

**Body:**
```json
{
  "filename": "Q4 planning"
}
```

**Response:**
```json
{
  "filename": "Q4 planning"
}
```

#### POST `/recordings/[id]/transcribe`

Transcribe a recording.

**Body:**
```json
{
  "provider": "openai",
  "model": "whisper-1"
}
```

**Response:**
```json
{
  "success": true,
  "transcriptionId": "xyz789",
  "text": "Transcribed text...",
  "detectedLanguage": "en"
}
```

---

### Settings

#### GET `/settings/api-keys`

List API keys for the signed-in user. Requires a session cookie; API keys cannot
manage API keys.

#### POST `/settings/api-keys`

Create a read-only API key. The raw `key` field is returned once.

**Body:**
```json
{
  "name": "Hermes Agent",
  "expiresAt": "2026-12-31T23:59:59.000Z",
  "scopes": ["read"]
}
```

Scopes use string identifiers. v1 supports only `"read"` today; future scopes
may be added without invalidating existing read keys.

#### DELETE `/settings/api-keys/[id]`

Revoke an API key.

#### GET `/settings/user`

Get user settings.

**Response:**
```json
{
  "autoTranscribe": false,
  "emailNotifications": true,
  "notificationEmail": "user@example.com",
  "syncInterval": 300000,
  "defaultPlaybackSpeed": 1.0
}
```

#### PUT `/settings/user`

Update user settings.

**Body:**
```json
{
  "autoTranscribe": true,
  "emailNotifications": true
}
```

#### PUT `/settings/storage`

Configure storage provider.

**Body:**
```json
{
  "storageType": "s3",
  "s3Config": {
    "endpoint": "https://...",
    "bucket": "riffado",
    "region": "us-east-1",
    "accessKeyId": "...",
    "secretAccessKey": "..."
  }
}
```

#### GET `/settings/ai/providers`

List AI providers.

**Response:**
```json
{
  "providers": [
    {
      "id": "xyz",
      "provider": "openai",
      "baseUrl": null,
      "defaultModel": "whisper-1",
      "isDefaultTranscription": true
    }
  ]
}
```

#### POST `/settings/ai/providers`

Add new AI provider.

**Body:**
```json
{
  "provider": "groq",
  "apiKey": "gsk_...",
  "baseUrl": "https://api.groq.com/openai/v1",
  "defaultModel": "whisper-large-v3",
  "isDefaultTranscription": true
}
```

#### PUT `/settings/ai/providers/[id]`

Update AI provider.

#### DELETE `/settings/ai/providers/[id]`

Delete AI provider.

#### POST `/settings/test-email`

Send test email to verify SMTP configuration.

**Body:**
```json
{
  "email": "user@example.com"
}
```

---

### Automation API v1

All v1 endpoints accept either a browser session cookie or
`Authorization: Bearer op_...`.

#### GET `/v1/recordings`

List recordings with cursor pagination and incremental filters.

**Query Parameters:**
- `cursor`: base64url cursor from `next_cursor`
- `limit`: 1-100, default 50
- `created_since`: ISO timestamp
- `updated_since`: ISO timestamp; includes recording metadata, transcript,
  summary, and generated-title changes
- `has_transcription`: `true` or `false`

**Response:**
```json
{
  "data": [
    {
      "id": "abc123",
      "title": "Meeting Notes",
      "created_at": "2026-05-06T12:00:00.000Z",
      "updated_at": "2026-05-06T12:05:00.000Z",
      "recorded_at": "2026-05-06T11:30:00.000Z",
      "duration_ms": 3600000,
      "filesize_bytes": 15728640,
      "device": {
        "serial_number": "888317426694681884",
        "name": "Plaud Note",
        "model": "Note"
      },
      "has_transcription": true,
      "has_summary": false,
      "links": {
        "self": "/api/v1/recordings/abc123",
        "transcript": "/api/v1/recordings/abc123/transcript",
        "audio": "/api/v1/recordings/abc123/audio"
      }
    }
  ],
  "next_cursor": null,
  "has_more": false
}
```

`updated_at` is the recording resource timestamp for v1 clients. It changes
when the recording metadata changes and when transcript, summary, or generated
title state changes.

#### GET `/v1/recordings/[id]`

Return the stable recording shape plus inline `transcript` and `summary`
objects when present.

#### GET `/v1/recordings/[id]/transcript`

Return transcript text and provider metadata, or `404` when the recording has
not been transcribed.

#### GET `/v1/recordings/[id]/audio`

Stream the audio on every storage backend: `200` with the whole file, or `206`
with `Content-Range` for a single `Range` request. A range starting at or past
the end, or the empty suffix `bytes=-0`, returns `416` with
`Content-Range: bytes */<size>`, `Cache-Control: private, no-store` and an
`INVALID_INPUT` error body. A reversed range (`bytes=500-100`), a malformed
header, several ranges or `If-Range` get `200` with the whole file. `HEAD`
returns the headers with the full `Content-Length` and ignores `Range`. Audio
missing from storage returns `404 RECORDING_NOT_FOUND`.
`Cache-Control: private, max-age=300`.

Earlier releases redirected (`302`) to a presigned S3 URL for S3 storage; the
endpoint no longer redirects. This shipped without the deprecation cycle the
public API promises. A client that followed the redirect still gets the audio,
but without S3's `ETag`, `Last-Modified` and `304` answers to conditional
requests.

---

### Export & Backup

#### GET `/export`

Export recordings in various formats.

**Query Parameters:**
- `format`: json | txt | srt | vtt

**Response:**
- File download

#### POST `/backup`

Create backup of all user data.

**Response:**
```json
{
  "success": true,
  "backupUrl": "/backups/user_20250122_120000.zip"
}
```

---

## Error Responses

All errors follow this format:

```json
{
  "error": "Error message",
  "code": "ERROR_CODE"
}
```

### Error Codes

- `UNAUTHORIZED`: Not authenticated
- `FORBIDDEN`: Insufficient permissions
- `NOT_FOUND`: Resource not found
- `INVALID_INPUT`: Validation failed
- `PLAUD_API_ERROR`: Plaud API failure
- `TRANSCRIPTION_FAILED`: Transcription error
- `STORAGE_ERROR`: Storage operation failed
- `EMAIL_SEND_FAILED`: Email notification failed
- `INTERNAL_ERROR`: Server error

---

## Rate Limiting

Automation endpoints under `/api/v1/*` are rate limited with shared server-side
fixed windows:

- 1,200 requests per minute per client IP.
- 600 requests per minute per authenticated identity (`op_...` key, or user
  session for browser-authenticated calls).

Rate-limited requests return `429` with `Retry-After`,
`X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset`
headers.

Forwarding headers such as `X-Forwarded-For` are ignored unless
`RATE_LIMIT_TRUST_PROXY_HEADERS=true`; only enable it behind a trusted reverse
proxy that strips or overwrites client-supplied forwarding headers.

When `RATE_LIMIT_TRUST_PROXY_HEADERS=false` or unset, Chatterbox cannot derive a
trusted client IP from the request. The unauthenticated IP limiter therefore
uses one shared `"unknown"` bucket of 1,200 requests per minute for the whole
instance. Authenticated identity limits still apply per API key/session at 600
requests per minute.

## Webhooks

Webhooks are configured from Settings -> Webhooks. Target validation is
controlled by `WEBHOOKS_REQUIRE_PUBLIC_TARGETS`, which is off by default.

When strict public targets are required, endpoint URLs must use HTTPS, must not
include credentials, must use public hostnames/IPs, and are delivered with DNS
pinning to the resolved public addresses. When strict public targets are not
required, self-host instances may use HTTP, private IPs, loopback addresses,
`.local` names, and Docker service hostnames such as
`http://n8n:5678/webhook`.

Supported events:
- `recording.synced`
- `recording.updated`
- `recording.deleted`
- `transcription.completed`
- `transcription.failed`

With automatic Learn on, `transcription.completed` fires before the title is
generated: the title, summary and topics wait for Learn's review (72 hours at
most), and the new title follows as `recording.updated`.

Chatterbox signs each request with HMAC-SHA256:

```http
X-Riffado-Event: transcription.completed
X-Riffado-Delivery: <delivery-id>
X-Riffado-Timestamp: 1778078610
X-Riffado-Signature: t=1778078610,v1=<hex hmac>
```

The signature input is:

```
<unix_timestamp>.<raw_json_body>
```

Verify with the endpoint secret returned on creation. Reject old timestamps
(five minutes is a reasonable default) and compare signatures in constant time.

Delivery uses an in-process worker started by Next.js `instrumentation.ts`.
This matches the Docker deployment model. Stateless serverless deployments need
an external process or cron to run deliveries reliably.

Delivery history stores only minimal event metadata. Recording, transcript, and
summary data are hydrated at delivery time. Retries and manual redelivery also
hydrate data at retry/redelivery time, not at original event time. Consumers
should order events by `delivered_at` and treat `data` as the latest observed
state at delivery time.

Webhook recording links are absolute API URLs built from `APP_URL`. Normal v1
API responses keep their documented relative links.

Webhook transcript payloads include a bounded preview instead of the full text:

```json
{
  "transcript": {
    "preview": "first 500 characters...",
    "truncated": true,
    "length": 24837,
    "language": "en",
    "provider": "openai",
    "model": "whisper-1",
    "created_at": "2026-05-06T12:05:00.000Z"
  },
  "links": {
    "transcript": "https://chatterbox.example/api/v1/recordings/abc123/transcript"
  }
}
```

`recording.deleted` is the exception to normal latest-state hydration because
normal v1 recording reads exclude tombstoned rows. Deleted recording payloads
use tombstoned metadata that is still available, include `deleted_at`, set
`transcript` and `summary` to `null`, and keep absolute resource/API URLs for
identity and follow-up handling.

Retries use exponential backoff: 30 seconds, 2 minutes, 10 minutes, 1 hour,
then 6 hours. After six failed attempts, the delivery is marked `dead`.

## SDK / Client Libraries

Currently, no official SDK is available. The API is RESTful and can be consumed by any HTTP client.

Example with JavaScript:

```javascript
// Fetch recordings
const response = await fetch('/api/recordings', {
  credentials: 'include'  // Include session cookie
});
const data = await response.json();
```

---

For more details, see the source code in `src/app/api/`.
