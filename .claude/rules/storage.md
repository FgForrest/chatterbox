---
paths:
  - "src/lib/storage/**"
---

# Storage adapters

Storage is pluggable behind `StorageProvider` (`src/lib/storage/types.ts`) and configured at the
**instance level** (env vars), not per user. Don't branch on storage type anywhere outside
`src/lib/storage/factory.ts`.

## Which factory

- `createMediaStorage()` for recording media: audio, recorder chunks, uploaded video sources and
  prepared cuts. It wraps the backend in `MediaStorage` (`media-storage.ts`), which writes the
  segmented encrypted format (`src/lib/encryption/segmented.ts`) unless `AUDIO_ENCRYPTION=off`,
  reads it and plaintext alike in every mode and never hands out a direct object URL. A new place
  that writes media gets a case in `src/tests/storage/encrypted-write-paths.integration.test.ts`:
  other tests mock the factory and pass with encryption on or off.
- `createPlainStorage()` for objects whose bytes must stay exactly as written: raw mail and
  screenshots (each sealed with `encryptBuffer`), Markdown sidecars, byte-for-byte copies. Its
  callers are an allowlist in `src/tests/storage/plain-storage-allowlist.test.ts`, with how often
  each module refers to it; adding one means adding it there with the reason.
- `createBackupStorageProvider()` for backup archives.

## Adding a storage adapter

1. Implement `StorageProvider`: reads (`openRead`, `downloadFile`, `downloadStream`,
   `getObjectSize`), writes (`uploadFile`, `uploadStream`), `exists`, `getSignedUrl`,
   `deleteFile`, `testConnection`. An `openRead` body holds exactly the interval it reports in
   `range`, or the whole object when `range` is null. `openRead` returns the `version` it opened
   and compares `ifMatch` with that version after opening, rejecting a mismatch, or an opened
   object without a version, with `StorageObjectChangedError`. With `ifMatch`, an empty answer or
   a `StorageRangeNotSatisfiableError` also needs the version checked first. Report a version only
   if it changes with every change of the content: an S3-style tag only as a strong entity tag as
   RFC 9110 defines it (`strongEntityTag()` in `version.ts`), for files inode, size, mtime and
   ctime. `MediaStorage` trusts any other non-empty token as opaque. Do not send
   `ifMatch` as a request precondition: S3-compatible services differ in how they honour one.
   A write becomes visible only when complete, also over an existing object: overlapping writes of
   one key must never mix, because each encrypted write has its own key.
   Implement the optional `getObjectInfo` when the backend can report a size with the same
   version.
2. Add your adapter class in `src/lib/storage/<name>.ts`.
3. Add the new type to the `StorageType` union in `types.ts`.
4. Add a branch in `createBackend()` in `factory.ts`.
5. Add any new env vars following `.claude/rules/deploy-surface.md` (`src/lib/env.ts`,
   `.env.example`, `docker-compose.yml`, docs).
6. Validate required env vars in the factory and throw a helpful error if missing (see the S3
   branch for the pattern).
7. Add a settings UI section if the adapter has per-user-visible config (S3 does; Local doesn't).

S3 credentials are encrypted at rest (`AGENTS.md`, Encryption at rest).
