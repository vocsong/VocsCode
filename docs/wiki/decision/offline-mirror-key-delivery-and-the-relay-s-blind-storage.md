---
id: decision/offline-mirror-key-delivery-and-the-relay-s-blind-storage
title: "Offline mirror: key delivery and the relay's blind storage"
kind: decision
status: current
scope: branch
branch: vocscode/eremote-acces-p4
claim: "The offline transcript mirror is sealed with one random per-host key that is generated on the desktop, kept in the OS keychain, and handed to each paired browser sealed inside its e2e session; the relay stores only IV, ciphertext and routing metadata."
keywords: [remote access, offline mirror, mirror key, relay, e2e]
sources:
  - type: commit
    ref: 08acf2d
  - type: file
    ref: docs/REMOTE-ACCESS.md
  - type: file
    ref: tests/remote-mirror.test.ts
anchors:
  - file: src/main/remote/mirror.ts
    symbol: RemoteMirror
  - file: src/main/remote/host.ts
    symbol: mirrorSecret
  - file: relay/src/web-client.ts
    symbol: RelayClient
created_at: 2026-09-14T16:14:24.417Z
updated_at: 2026-09-15T01:04:23.957Z
updated_by: agent:mcp
evidence_count: 1
review_state: reviewed
reviewed_by: human
reviewed_at: 2026-09-15T01:04:23.956Z
---
## What is true

The offline mirror (docs/REMOTE-ACCESS.md, P4) lets a paired browser read a session's history while the desktop is offline. `RemoteHost` generates one `mirrorKey` (`randomKeyB64`) on first enable and stores it in the `remote-host` secret-store credentials. On every handshake it sends `{ type: 'mirror.key', key }` sealed inside the already-encrypted session; `RelayClient` stores it in `WebCredentials` and buffers sealed frames that arrive before `clientFinish` resolves so the key is never dropped. `RemoteMirror` (`src/main/remote/mirror.ts`) seals an index and per-session snapshots with `sealBlob` and PUTs them to relay `/mirror` routes (host-write, browser-read); the relay keeps them as opaque blobs with a per-blob cap, a session budget and a TTL.

## Why

The relay must be able to serve history with the desktop gone, which rules out storing it on the desktop, and it must not be able to read it, which rules out deriving the key from anything the relay sees. A shared random key delivered over the existing e2e channel needs no protocol-visible key exchange and avoids one ciphertext copy per browser.

## How to apply

- The mirror key is secret key material: never log it, never put it in settings, and deliver it only inside an established e2e session.
- On the browser side, a sealed frame can arrive before the session key is derived — keep the early-frame buffer in `RelayClient` working; without it the mirror key is silently lost.
- Any new relay-side storage for the mirror must stay opaque and bounded (caps + TTL), and must return only public routing metadata.

