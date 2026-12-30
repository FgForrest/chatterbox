---
title: Recording audio is encrypted by the app in 64 KiB segments, readers ship before writers
date: 2026-12-22
updated: 2026-12-30 18:52
status: accepted
kind: feature
issues: [548]
prs: [556, 558, 600, 624, 625]
areas: [src/lib/encryption/segmented.ts, src/lib/storage/media-storage.ts, src/lib/storage/factory.ts, src/lib/recordings/audio-encryption.ts, scripts/audio-encryption.ts, scripts/decrypt-audio-file.ts, src/lib/env.ts, docker-compose.yml]
supersedes: []
superseded-by: []
relates: [2026-10-07-backup-scope]
---

# Recording audio is encrypted by the app in 64 KiB segments, readers ship before writers

Recording audio, recorder chunks, uploaded video sources and the results of a cut are encrypted
before they reach local or S3 storage. Each object has its own random AES-256-GCM key, wrapped
under `ENCRYPTION_KEY` in the object's header, and is sealed in 64 KiB segments. `AUDIO_ENCRYPTION`
(`all`, `new`, `off`) is on by default. The reader of the format went out first; writing follows in
a later release, and under `all` a background job converts audio stored earlier.

## Why

Transcripts, summaries and mail were encrypted at rest while the audio they came from was not, so a
copied disk or bucket still gave away the conversation. Audio is unlike the other fields: files
reach hundreds of megabytes, the player asks for byte ranges, imports write files of a length not
known in advance, and the same bytes move between keys when a recording is renamed.

### Previous state

Audio was stored as received. The S3 guide recommended encryption by the bucket.

## Options considered

### Option A: our own segmented format in the storage layer (chosen)

A 96-byte header (magic, version, key ID, wrapped data key) followed by AES-256-GCM segments whose
nonce and additional data hold the segment's index and whether it is the last.

- **Pros:** a range decrypts only the segments it needs; nothing unverified is ever sent; reordered,
  shortened and extended objects are refused; works the same on local storage and S3; needs only
  `node:crypto`; an object can be decrypted with the key alone, without the database.
- **Cons:** a format to maintain; files in the storage folder no longer play directly; changing the
  key means rewriting objects.

### Option B: `encryptBuffer` over the whole file (declined)

- **Pros:** exists and is used for raw mail and screenshots.
- **Cons:** one tag for the whole file.
- **Rejected because:** every seek would decrypt the whole file, and a stream could not send
  anything before it had buffered and verified everything.

### Option C: encryption by the bucket, SSE-S3 or SSE-KMS (declined)

- **Pros:** no code.
- **Cons:** S3 only.
- **Rejected because:** it does not cover local storage and gives no protection once bucket
  credentials leak. It is still recommended beside this, for sidecars and older audio.

### Smaller forks

| Rejected | Because |
|---|---|
| One factory that encrypts everything | Raw mail and screenshots are sealed already, and sidecars and renames need exact bytes; hence `createMediaStorage()` and `createPlainStorage()` |
| Binding an object to its key or recording ID | Objects are copied byte for byte to new keys, two rows can share one object, and offline decryption has no database |
| The wrapped data key in the database | Cheaper key rotation, but a file could not be decrypted without the database |
| A key derived with HKDF | `ENCRYPTION_KEY` is reserved for AES-GCM (`.claude/rules/public-api.md`); wrapping the data key directly keeps that |
| `AES(K, 0)` as the key ID | That block is the GHASH key of every GCM use of the same key; a labelled SHA-256 prefix gives nothing away |
| Segments of 1 MiB or 16 KiB | 1 MiB reads up to 2 MiB extra per seek; 16 KiB has four times the calls and 0.1 % overhead |
| age, Tink, libsodium | A new dependency for a construction `node:crypto` can do in both runtimes |
| Telling converted audio by the object's header alone | Every start would open every object, one request each over S3; `recordings.audio_encryption` remembers what was seen |
| A mark for "given up" on missing or unreadable audio | One start with an unmounted volume would exclude the whole library; such rows stay unmarked and are looked at again on each pass |
| Converting in place, without the copy | A crash would leave a damaged recording |
| A redirect to a presigned object URL in `/api/v1` | It would hand out ciphertext; the route streams instead |

## Decision

**Chosen: Option A,** because seeking and streaming rule out a single tag and local storage rules
out the bucket. A need for separate keys per person or for frequent key rotation would reopen the
place of the wrapped key.

**Two releases.** The format is recognized by its magic, so an app that knows it reads both forms,
but an older app would send ciphertext as audio. Every process must therefore run a reading release
before any process writes. This also sets how far back a deployment can roll.

**On by default.** A setting that must be found protects few installations, and `ENCRYPTION_KEY` is
required already. `off` stays for people who read the storage folder with other tools.

**Archives and exports stay readable.** They are how a person leaves with their data
([backup scope](2026-10-07-backup-scope.md)).

## Key technical details

- `src/lib/storage/factory.ts` is the only place where `AUDIO_ENCRYPTION` decides how media is
  written; `MediaStorage` reads both forms in every mode. `all` also converts older audio.
- The magic with an unknown version or a foreign key is an error, never passed through as audio.
- Every write makes a new data key, also when it overwrites the same object: nonces are counters, so
  a data key must never be used twice.
- A backend must make an object visible only when it is complete. Two writes of the same plaintext
  are no longer the same bytes, so writing in place would mix segments of two keys, for example when
  the recorder sends a chunk again while the first request is still writing. `LocalStorage` writes to
  a temporary file beside the target and renames it; S3 behaves that way itself.
- `fileMd5` and `filesize` describe the plaintext. Compare neither with the stored object.
- `recordings.audio_encryption` is a hint for the conversion only. Whatever writes other bytes to a
  recording's audio, or points the row at another object, must set it to null.
- The conversion replaces an object only under the row's lock, after it has compared the row and the
  object's version with what it read. Deletion, retention and erasure mark the row under the same lock, so a
  late copy cannot bring removed audio back. One gap: S3 may finish a copy after the connection
  that asked for it, and with it the lock, is gone.
- The conversion waits while a backup is being made (a local read ends when its file is replaced) and
  while the user's files are being renamed (the renaming would interrupt it or clear the mark). The wait for a backup is as long as
  the backup worker takes one for running, also one whose process died (3.5 hours).
- Someone who can write to the storage can swap two whole objects of the same instance unnoticed.

## Verification

- `src/tests/storage/encrypted-write-paths.integration.test.ts` runs every writing path (sync, sync
  over existing audio, restore from Plaud, both upload paths, recorder chunk, video source, cut)
  against the real factory and checks the bytes on disk. Most other tests mock the factory.
- `src/tests/recordings/audio-encryption.integration.test.ts` converts real files against PostgreSQL:
  a crash before, during and after the replacement, and a deletion, retention, sync, cut and rename
  while a recording is being converted.
- Memory under Bun 1.4, local storage, growth of the process during one write: from a stream
  22 MiB plaintext and 29 MiB encrypted for a 200 MiB file, 30 MiB encrypted for 800 MiB; three at
  once 35 and 33 MiB. From a buffer 0 MiB plaintext and 50 to 194 MiB encrypted; the growth does not
  follow the size (116 to 130 MiB at 800 MiB), so it is garbage awaiting collection, not a second
  copy. Encrypting takes about 4 ms per MiB including the write. S3 was not measured.
- Reading a 200 MiB object: one stream 27 to 32 MiB, three at once 36 MiB, plaintext 17 to 18 MiB.

- 2026-12-27, the built image with local storage: upload, seeking, waveform, a converted video, a recorder session
  with one chunk sent twice at once, a cut, a backup, audio stored before in plaintext, and encrypted audio read with
  `off`; playback and seeking also in Chromium. Over an S3-compatible
  store (SeaweedFS) the same, except the browser and reading with `off`.
- 2026-12-30, the built image, plaintext uploads of 60 MB converted after a restart with `all`, the process killed after
  two of them: 12 recordings on local storage and 8 on SeaweedFS all converted and read back byte for
  byte; 1,489 and 1,355 range reads during the conversion, none wrong or cut off.

- 2026-12-30, the command in the built image, 6 recordings of 40 MB on local storage and 5 on SeaweedFS: encrypted with an
  interruption in the middle, run again, decrypted; all read back byte for byte. `decrypt-audio-file.js` opened a 20 MB
  file in a container with the key only.

## Consequences & open follow-ups

- Losing `ENCRYPTION_KEY` loses the audio too, under `all` the older audio as well. The startup log names the key's ID, and so does
  the error for an object written under another key.
- Audio that is missing or sealed under another key is tried again every few hours and only logged.
- 2026.45 and 2026.46 do not know the column. Plaintext they write over a marked recording is not
  converted by the job; `audio-encryption.js encrypt` goes by the header and finds it.
- The conversion of one user's audio is one job, and one job runs at a time per process; a large
  library takes hours.
- `audio-encryption.js` converts in both directions by the objects' headers. `decrypt` runs only under `off`,
  because the app would encrypt again. `decrypt-audio-file.js` is a separate bundle: it must start without a
  database and without the app's settings, which importing `@/db` or `@/lib/env` demands.
- A rename copies the file before it locks the row, so one that began before a conversion can put the old form back.
  The command therefore waits for the renaming jobs, reads every header again at the end and fails if one is wrong.
- Bucket versioning keeps the plaintext of an object that is replaced; the S3 guide says so.
- Cutting, joining chunks, converting video and preparing audio for transcription or a waveform still
  use plaintext temporary files.
- A process killed while writing to local storage leaves a hidden `.<uuid>.tmp` file, removed at the
  first start a day or more later.

## Related work

- [Backup scope](2026-10-07-backup-scope.md): archives are not encrypted, and audio in them is
  decrypted on the way in.

## Timeline

- **2026-12-14**: format and rollout decided
- **2026-12-22**: writing implemented, waiting for a release that reads the format
- **2026-12-23**: 2026.45, the first release that reads the format
- **2026-12-30**: conversion of audio stored earlier implemented, then the administrator's command
