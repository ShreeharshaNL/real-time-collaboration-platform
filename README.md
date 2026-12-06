# SyncEngine — Real-Time Collaboration Platform

[![Live App](https://img.shields.io/badge/Live%20App-collab.shreeharsha.online-blue?style=for-the-badge&logo=cloudflare)](https://collab.shreeharsha.online)
[![Build Status](https://img.shields.io/badge/CI-Node%20%2B%20Worker%20Tests-brightgreen?style=for-the-badge&logo=githubactions)](https://github.com/ShreeharshaNL/real-time-collaboration-platform)
[![Stack](https://img.shields.io/badge/Local-Node.js%20%7C%20Socket.IO%20%7C%20Redis%20%7C%20MongoDB-purple?style=for-the-badge)](#local-architecture-socketio--redis-pubsub--mongodb)
[![Edge](https://img.shields.io/badge/Edge-Cloudflare%20Durable%20Objects%20%2B%20Yjs%20%2B%20D1-orange?style=for-the-badge)](#production-edge-architecture-durable-objects--yjs--d1)

A real-time, concurrency-safe engineering collaboration platform combining Kanban sprint boards, cursor-paginated discussion channels, shared CRDT collaborative documents (**Yjs**), optimistic task concurrency locks, private workspaces with RBAC invitations, and live synchronization telemetry.

Deployed live on Cloudflare Edge (`Worker` + SQLite-backed Hibernatable `Durable Object` + `D1` SQLite) at **[https://collab.shreeharsha.online](https://collab.shreeharsha.online)**.

---

## Local vs. Production Architecture

The repository intentionally maintains **two distinct real-time synchronization topologies** suited to each runtime rather than simulating one as the other:

1. **Local / Self-Hosted (`server/`):** Express 4 + Socket.IO 4.7 horizontally scaled across processes via `@socket.io/redis-adapter` (Redis 7 Pub/Sub) with MongoDB 7 (Mongoose) or fallback in-memory state (`CollabStore`).
2. **Production Edge (`worker/`):** Native WebSocket Hibernation terminated inside a **Cloudflare SQLite-backed Durable Object (`WorkspaceRoom`)**, partitioned cleanly one Durable Object instance per `workspaceId` (`idFromName(wsId)`), paired with Cloudflare D1 for relational queries and audit history.

### Local Architecture (Socket.IO + Redis Pub/Sub + MongoDB)

```mermaid
graph TD
    C1[Browser / Client A] <-->|Socket.IO + JWT Auth| N1[Express + Socket.IO Pod 1]
    C2[Browser / Client B] <-->|Socket.IO + JWT Auth| N2[Express + Socket.IO Pod 2]

    subgraph Horizontal Fan-Out
        N1 <-->|@socket.io/redis-adapter| Redis[(Redis 7 Pub/Sub)]
        N2 <-->|@socket.io/redis-adapter| Redis
    end

    subgraph State & Concurrency
        N1 -->|OCC Task Locks + Yjs State + Audit| Store[CollabStore + MongoDB 7]
        N2 -->|Sequence Replay + Dedup| Store
    end
```

### Production Edge Architecture (Durable Objects + Yjs + D1)

```mermaid
graph TD
    B1[Browser A · vendor/yjs.mjs + Offline Queue] <-->|wss://.../api/ws?token=JWT| Worker[Cloudflare Worker Entry<br/>JWT + RBAC + Rate Limit]
    B2[Browser B · vendor/yjs.mjs + Offline Queue] <-->|wss://.../api/ws?token=JWT| Worker

    Worker -->|HTTP & WebSocket Forward| DO[Durable Object: WorkspaceRoom<br/>SQLite-backed Hibernation + Alarm 20s/45s]
    Worker <-->|REST Queries, Auth, Invites, Cursor Chat| D1[(Cloudflare D1 SQLite)]

    subgraph WorkspaceRoom SQLite Storage
        DO --> R1[room_events seq + UNIQUE event_id]
        DO --> R2[room_yjs Binary CRDT State + Version]
        DO --> R3[room_stats + room_latencies]
    end

    DO <-->|Persist OCC Tasks, Chat, Docs, Audits| D1
```

### Architectural Differences (Redis Pub/Sub vs. Durable Objects)

| Concern | Local Backend (`server/`) | Production Edge (`worker/`) |
| :--- | :--- | :--- |
| **Transport & Framing** | Socket.IO 4.7 over Engine.IO (auto-reconnect + rooms) | Native browser `WebSocket` (`wss://.../api/ws`) with WebSocket Hibernation (`WebSocketPair`) |
| **Fan-Out Coordination** | `@socket.io/redis-adapter` Pub/Sub across multi-pod Node processes | Single-writer per-workspace `WorkspaceRoom` Durable Object (`ctx.getWebSockets()`) |
| **Presence & Heartbeat** | `Map` + `setInterval` sweep (`heartbeatTtlMs`, default `25s`) | `ws.serializeAttachment()` + Durable Object `alarm()` (`20s` tick / `45s` timeout) |
| **Identity & Auth** | `jsonwebtoken` HS256 + `bcryptjs` + Express middleware / `io.use` | WebCrypto HS256 (`JWT_SECRET`) + PBKDF2-SHA256 (`100k` iters); verified before `101 Switching Protocols` |
| **Document Sync** | Server `Y.Doc` per workspace in `CollabStore` + MongoDB snapshots | Shared `Y.Doc` binary state stored in DO SQLite `room_yjs` + mirrored to D1 `collab_documents` |
| **Task Concurrency** | In-memory / Mongoose `version` OCC check -> HTTP `409` / `task:conflict` | Atomic SQLite `UPDATE tasks SET ..., version = version + 1 WHERE id = ? AND version = ?` |

---

## Core Engineering Features

- **Strict Server-Derived Auth & RBAC:** HS256 JWT + salted password hashes (`bcryptjs` locally, PBKDF2-SHA256 on Edge). WebSocket handshakes reject unauthenticated or non-member upgrades (`401`/`403`) before establishing a socket; role hierarchy (`VIEWER < MEMBER < ADMIN < OWNER`) blocks read-only users both over REST (`403`) and WebSocket (`error:forbidden`). Actor IDs and names are always derived from verified JWT claims rather than client payloads.
- **Private Workspaces & Invite Codes:** `workspaces.visibility` isolates `private` workspaces (`404` for non-members) while keeping `ws-core` (`public_demo`) browseable; `OWNER`/`ADMIN` members generate single-use invite codes (`POST /api/workspaces/:id/invites`, redeemed via `POST /api/invites/accept`).
- **Optimistic Concurrency Control (OCC):** Every task carries a monotonically increasing `version`. Moving a card sends `expectedVersion`; concurrent stale updates fail cleanly with HTTP `409` or WebSocket `task:conflict` containing the latest task state.
- **Yjs CRDT Shared Document Editor:** Both clients and servers merge concurrent document edits via **Yjs** (`public/vendor/yjs.mjs`, locally bundled `91.1 KiB`), broadcast cursor/awareness updates (`doc:awareness`), and save immutable version snapshots (`POST /api/doc/snapshot`).
- **Offline Buffering & Sequence Recovery:** Simulated/real offline edits are queued locally (`localStorage` `sync_offline_ops`) alongside local `Y.Doc` state. Upon reconnect, clients send `sync:resume` (`lastSeq`) to replay missed `room_events` and flush buffered mutations with deterministic `clientEventId` deduplication (`UNIQUE(event_id)`).
- **Cursor-Based Chat Pagination & Sanitization:** `GET /api/messages?beforeSeq=...&limit=20` avoids offset drift during active broadcasts. Inputs pass HTML/script stripping (`sanitizeText`) on write and DOM encoding (`escapeText`) on render.
- **Live Engineering Telemetry & Audit Logs:** `GET /api/telemetry` reports actual connected sockets, active heartbeats, `currentSeq`, `conflictsDetected`, `duplicatesSkipped`, `replaysServed`, `docStateBytes`, and empirical `p50`/`p95` broadcast durations (zero synthetic/hardcoded metrics). `GET /api/audit-logs` records workspace creation, invites, task creation/moves/conflicts, and snapshots.

---

## Verified Tests & Reproducible Benchmarks

| Suite / Environment | Command / Verification Scope | Measured Results |
| :--- | :--- | :--- |
| **Local Node + Socket.IO Integration** | `cd server && npm test` (`Jest --detectOpenHandles`) | **3 passed, 0 failed** (`auth + private RBAC`, `OCC 409 / task:conflict + seq replay + cursor pagination`, `offline Yjs convergence + heartbeat expiry`) |
| **Local WS Broadcast Benchmark** | 20 concurrent/sequential Socket.IO chat broadcasts (`collabSocket.test.js`) | **`p50 = 3–4 ms`, `p95 = 13 ms`** |
| **Cloudflare Worker Security & Yjs Unit Tests** | `node --test tests/test_worker.mjs` | **3 passed, 0 failed** (RBAC rank, PBKDF2 + HS256 JWT + malformed token null + XSS strip, offline Yjs convergence) |
| **Live Production Edge (`wss://collab.shreeharsha.online`)** | End-to-end 3-client WebSocket (`Alice OWNER`, `Bob MEMBER`, `Carol VIEWER`) + D1 private isolation + OCC + Yjs + sequence replay + Postman contract | **All checks passed**: `401` malformed WS JWT, `404`/`403` non-member & `VIEWER` block, OCC REST `409` + WS `task:conflict`, Yjs divergence converged (`docVersion = 3`, `384 B`), `26` missed events replayed, `1` duplicate skipped; **DO processing latency `p50 = 17 ms`, `p95 = 20 ms`** (`27` samples); **client-to-client WAN RTT across 22 messages `p50 = 224 ms`, `p95 = 230 ms`** |

---

## Getting Started Locally & Deploying

### Prerequisites
- **Local:** Node.js 20+, Docker & Docker Compose
- **Edge Deployment:** Cloudflare account + `npx wrangler`

### 1. Local Development (Node + Socket.IO + Redis 7 + MongoDB 7)
```bash
git clone https://github.com/ShreeharshaNL/real-time-collaboration-platform.git
cd real-time-collaboration-platform

# Option A: Full Compose stack (App :5000, Redis :6379, MongoDB :27017)
docker compose up --build

# Option B: Server & Automated Tests directly
cd server
npm ci
npm test
```

### 2. Cloudflare Edge Deployment (Free Tier Compatible)
Uses free-tier Cloudflare **D1** + **SQLite-backed Durable Objects** (`new_sqlite_classes: ["WorkspaceRoom"]`, zero paid services required).
```bash
npx wrangler d1 migrations apply collab-platform-db --remote
npx wrangler secret put JWT_SECRET
node --test tests/test_worker.mjs
npx wrangler deploy
```

---

## Limitations & Trade-Offs

- **Single Durable Object Placement Per Workspace:** Routing all connections for one workspace through `idFromName(wsId)` guarantees linearizable sequence numbers and single-writer `Y.Doc` consistency, but concentrates CPU load for a massive single workspace onto one Cloudflare location unless sharded by board/channel.
- **Hybrid D1 + DO State Split:** In Edge mode, ephemeral presence, event sequence logs (`room_events`), and live Yjs binaries reside inside the Durable Object's local SQLite storage, while relational users, invites, tasks, and chat history persist in D1. Under extreme multi-region network partitions between DO and D1 writes, clients rely on OCC version numbers (`version`) and `clientEventId` idempotency to reconcile state safely.
- **Free-Tier Limits:** Cloudflare Workers Free plan limits subrequests and DO duration per request; large workspaces should periodically compact old `room_events` and rely on D1 snapshots (`collab_doc_versions`).

---

## Task activity

A task card opens its recorded creation and status changes. D1 triggers write task creation and subsequent status changes in the same database transaction as the task write. Updating a task to its current status does not add a row.

| Request | Result |
| --- | --- |
| `GET /api/tasks/:id/activity?offset=0` | Up to eight events ordered by the activity sequence. Entries include `from_status`, `to_status`, and `created_at`. |
| Next page | Pass the previous `nextOffset` as `offset`. The last page returns `nextOffset: null`. |
| Invalid offset | HTTP 400. |
| Unknown task ID | HTTP 404. |

Apply the migration with `npx wrangler d1 migrations apply collab-platform-db --remote`. History begins when this migration was applied. Existing tasks remain in place and aren't represented by synthetic historical events. The visible field-change timeline takes inspiration from [GitHub issue field timelines](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/adding-and-managing-issue-fields).
