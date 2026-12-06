import { DurableObject } from 'cloudflare:workers';
import * as Y from 'yjs';
import { hasRole, sanitizeText, VALID_STATUSES } from './security.js';

const DEFAULT_DOC_TEXT =
    '# SyncEngine Architecture & Runbook\n' +
    'Real-time CRDT collaboration powered by SQLite-backed Durable Objects,\n' +
    'optimistic task concurrency locks, sequence replay, and strict workspace RBAC.\n';

function u8ToB64(u8) {
    let bin = '';
    for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
    return btoa(bin);
}

function b64ToU8(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

export class WorkspaceRoom extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        this.ctx = ctx;
        this.env = env;
        this.sql = ctx.storage.sql;
        this.ctx.blockConcurrencyWhile(async () => {
            this.sql.exec(`
                CREATE TABLE IF NOT EXISTS room_events (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT,
                    event_id TEXT UNIQUE,
                    type TEXT NOT NULL,
                    actor_id TEXT NOT NULL,
                    actor_name TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS room_yjs (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    state_b64 TEXT NOT NULL,
                    version INTEGER NOT NULL DEFAULT 1
                );
                CREATE TABLE IF NOT EXISTS room_stats (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    conflicts_detected INTEGER NOT NULL DEFAULT 0,
                    duplicates_skipped INTEGER NOT NULL DEFAULT 0,
                    replays_served INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS room_latencies (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    duration_ms INTEGER NOT NULL,
                    created_at INTEGER NOT NULL
                );
                INSERT OR IGNORE INTO room_stats (id, conflicts_detected, duplicates_skipped, replays_served) VALUES (1, 0, 0, 0);
            `);
            const docRow = this.sql.exec('SELECT state_b64 FROM room_yjs WHERE id = 1').toArray();
            if (!docRow.length) {
                const ydoc = new Y.Doc();
                ydoc.getText('content').insert(0, DEFAULT_DOC_TEXT);
                const stateB64 = u8ToB64(Y.encodeStateAsUpdate(ydoc));
                this.sql.exec('INSERT INTO room_yjs (id, state_b64, version) VALUES (1, ?, 1)', stateB64);
            }
        });
    }

    getActivePresence() {
        const now = Date.now();
        const byUser = new Map();
        for (const ws of this.ctx.getWebSockets()) {
            const att = ws.deserializeAttachment();
            if (!att) continue;
            if (now - (att.lastHeartbeatAt || 0) > 45_000) continue;
            byUser.set(att.userId, {
                user_id: att.userId,
                user_name: att.userName,
                avatar: att.avatar,
                role: att.role,
                status: 'ONLINE',
                lastHeartbeatAt: att.lastHeartbeatAt,
            });
        }
        return Array.from(byUser.values());
    }

    getCurrentSeq() {
        const row = this.sql.exec('SELECT COALESCE(MAX(seq), 0) AS s FROM room_events').one();
        return Number(row?.s || 0);
    }

    recordEvent(eventId, type, actorId, actorName, payload) {
        if (eventId) {
            const dup = this.sql.exec('SELECT seq FROM room_events WHERE event_id = ?', eventId).toArray();
            if (dup.length) {
                this.sql.exec('UPDATE room_stats SET duplicates_skipped = duplicates_skipped + 1 WHERE id = 1');
                return { duplicated: true, seq: Number(dup[0].seq) };
            }
        }
        const eid = eventId || `evt-${crypto.randomUUID().slice(0, 12)}`;
        const now = Date.now();
        this.sql.exec(
            'INSERT INTO room_events (event_id, type, actor_id, actor_name, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            eid, type, actorId, actorName, JSON.stringify(payload), now
        );
        const seq = this.getCurrentSeq();
        return { duplicated: false, seq, eventId: eid, ts: now };
    }

    recordLatency(ms) {
        this.sql.exec('INSERT INTO room_latencies (duration_ms, created_at) VALUES (?, ?)', Math.max(0, Math.round(ms)), Date.now());
        this.sql.exec('DELETE FROM room_latencies WHERE id NOT IN (SELECT id FROM room_latencies ORDER BY id DESC LIMIT 100)');
    }

    broadcast(msgObj, excludeWs = null) {
        const raw = JSON.stringify(msgObj);
        for (const client of this.ctx.getWebSockets()) {
            if (excludeWs && client === excludeWs) continue;
            try { client.send(raw); } catch { /* Closed socket cleaned on close/alarm */ }
        }
    }

    async alarm() {
        const now = Date.now();
        let closedAny = false;
        for (const ws of this.ctx.getWebSockets()) {
            const att = ws.deserializeAttachment();
            if (att && now - (att.lastHeartbeatAt || 0) > 45_000) {
                try { ws.close(1001, 'Heartbeat timeout'); } catch {}
                closedAny = true;
            }
        }
        if (closedAny) {
            this.broadcast({ type: 'presence:update', users: this.getActivePresence() });
        }
        if (this.ctx.getWebSockets().length > 0) {
            await this.ctx.storage.setAlarm(Date.now() + 20_000);
        }
    }

    async fetch(request) {
        const url = new URL(request.url);

        if (request.headers.get('Upgrade') === 'websocket') {
            const userId = request.headers.get('X-User-Id') || 'usr-demo';
            const userName = request.headers.get('X-User-Name') || 'Reviewer';
            const avatar = request.headers.get('X-User-Avatar') || '';
            const role = request.headers.get('X-User-Role') || 'VIEWER';
            const workspaceId = request.headers.get('X-Workspace-Id') || 'ws-core';

            const pair = new WebSocketPair();
            const [client, server] = Object.values(pair);
            this.ctx.acceptWebSocket(server);
            server.serializeAttachment({
                userId, userName, avatar, role, workspaceId,
                connectedAt: Date.now(), lastHeartbeatAt: Date.now(),
            });

            await this.ctx.storage.setAlarm(Date.now() + 20_000);

            const docRow = this.sql.exec('SELECT state_b64, version FROM room_yjs WHERE id = 1').one();
            server.send(JSON.stringify({
                type: 'sync:hello',
                workspaceId,
                role,
                userId,
                userName,
                seq: this.getCurrentSeq(),
                docStateB64: docRow.state_b64,
                docVersion: Number(docRow.version),
                presence: this.getActivePresence(),
            }));

            this.broadcast({ type: 'presence:update', users: this.getActivePresence() }, server);
            return new Response(null, { status: 101, webSocket: client });
        }

        if (url.pathname === '/internal/broadcast' && request.method === 'POST') {
            const body = await request.json();
            const t0 = Date.now();
            const rec = this.recordEvent(body.eventId, body.type, body.actorId || 'system', body.actorName || 'System', body.payload);
            if (!rec.duplicated) {
                this.broadcast({ type: body.type, payload: body.payload, seq: rec.seq, actorId: body.actorId, emittedAt: Date.now() });
                this.recordLatency(Date.now() - t0);
            }
            return Response.json({ ok: true, seq: rec.seq });
        }

        if (url.pathname === '/internal/doc' && request.method === 'GET') {
            const row = this.sql.exec('SELECT state_b64, version FROM room_yjs WHERE id = 1').one();
            const ydoc = new Y.Doc();
            Y.applyUpdate(ydoc, b64ToU8(row.state_b64));
            return Response.json({
                stateB64: row.state_b64,
                version: Number(row.version),
                contentText: ydoc.getText('content').toString(),
            });
        }

        if (url.pathname === '/internal/telemetry' && request.method === 'GET') {
            const stats = this.sql.exec('SELECT * FROM room_stats WHERE id = 1').one();
            const docRow = this.sql.exec('SELECT LENGTH(state_b64) AS bytes, version FROM room_yjs WHERE id = 1').one();
            const lats = this.sql.exec('SELECT duration_ms FROM room_latencies ORDER BY id DESC LIMIT 100').toArray()
                .map(r => Number(r.duration_ms)).sort((a, b) => a - b);
            const p50 = lats.length ? lats[Math.floor(lats.length * 0.5)] : 0;
            const p95 = lats.length ? lats[Math.min(lats.length - 1, Math.floor(lats.length * 0.95))] : 0;
            return Response.json({
                runtime: 'CLOUDFLARE_DURABLE_OBJECT_SQLITE',
                activeSockets: this.ctx.getWebSockets().length,
                onlineUsers: this.getActivePresence(),
                currentSeq: this.getCurrentSeq(),
                conflictsDetected: Number(stats.conflicts_detected),
                duplicatesSkipped: Number(stats.duplicates_skipped),
                replaysServed: Number(stats.replays_served),
                docStateBytes: Number(docRow?.bytes || 0),
                docVersion: Number(docRow?.version || 1),
                broadcastLatencyMs: { p50, p95, samples: lats.length },
            });
        }

        return new Response('Not Found', { status: 404 });
    }

    async webSocketMessage(ws, raw) {
        const att = ws.deserializeAttachment();
        if (!att) return;
        let msg;
        try { msg = JSON.parse(raw); } catch { return; }
        const t0 = Date.now();
        const type = msg?.type;

        if (type === 'presence:heartbeat') {
            att.lastHeartbeatAt = Date.now();
            ws.serializeAttachment(att);
            ws.send(JSON.stringify({ type: 'presence:pong', serverTs: Date.now(), clientTs: msg.clientTs || null }));
            return;
        }

        if (type === 'sync:resume') {
            const lastSeq = Number(msg.lastSeq || 0);
            const missed = this.sql.exec(
                'SELECT seq, event_id, type, actor_id, actor_name, payload_json, created_at FROM room_events WHERE seq > ? ORDER BY seq ASC LIMIT 100',
                lastSeq
            ).toArray().map(r => ({
                seq: Number(r.seq),
                eventId: r.event_id,
                type: r.type,
                actorId: r.actor_id,
                actorName: r.actor_name,
                payload: JSON.parse(r.payload_json),
                ts: Number(r.created_at),
            }));
            if (missed.length) {
                this.sql.exec('UPDATE room_stats SET replays_served = replays_served + ? WHERE id = 1', missed.length);
            }
            ws.send(JSON.stringify({ type: 'sync:missed', events: missed, currentSeq: this.getCurrentSeq() }));
            return;
        }

        if (type === 'chat:typing') {
            this.broadcast({ type: 'chat:userTyping', user: { id: att.userId, name: att.userName }, isTyping: Boolean(msg.isTyping) }, ws);
            return;
        }

        if (type === 'doc:awareness') {
            this.broadcast({ type: 'doc:awareness', userId: att.userId, name: att.userName, cursor: msg.cursor || null }, ws);
            return;
        }

        // Write mutations require at least MEMBER role
        if (!hasRole(att.role, 'MEMBER')) {
            ws.send(JSON.stringify({ type: 'error:forbidden', action: type, message: 'VIEWER role is read-only' }));
            return;
        }

        if (type === 'task:move') {
            const { taskId, status, expectedVersion, clientEventId } = msg;
            if (!taskId || !VALID_STATUSES.has(status)) return;
            const db = this.env.DB;
            let upd;
            if (expectedVersion != null) {
                upd = await db.prepare(
                    'UPDATE tasks SET status = ?, version = version + 1, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND version = ?'
                ).bind(status, att.userId, taskId, Number(expectedVersion)).run();
            } else {
                upd = await db.prepare(
                    'UPDATE tasks SET status = ?, version = version + 1, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?'
                ).bind(status, att.userId, taskId).run();
            }
            const latest = await db.prepare('SELECT * FROM tasks WHERE id = ?').bind(taskId).first();
            if (!latest) return;

            if (!upd?.meta?.changes) {
                this.sql.exec('UPDATE room_stats SET conflicts_detected = conflicts_detected + 1 WHERE id = 1');
                await db.prepare(
                    'INSERT INTO audit_logs (id, workspace_id, actor_id, actor_name, action, target_type, target_id, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
                ).bind(`aud-${crypto.randomUUID().slice(0, 10)}`, att.workspaceId, att.userId, att.userName, 'TASK_CONFLICT', 'task', taskId, JSON.stringify({ expectedVersion, actualVersion: latest.version })).run();
                ws.send(JSON.stringify({ type: 'task:conflict', taskId, currentTask: latest }));
                return;
            }

            const rec = this.recordEvent(clientEventId, 'task:moved', att.userId, att.userName, latest);
            await db.prepare(
                'INSERT INTO audit_logs (id, workspace_id, actor_id, actor_name, action, target_type, target_id, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
            ).bind(`aud-${crypto.randomUUID().slice(0, 10)}`, att.workspaceId, att.userId, att.userName, 'TASK_MOVED', 'task', taskId, JSON.stringify({ toStatus: status, version: latest.version })).run();
            this.broadcast({ type: 'task:moved', task: latest, seq: rec.seq, emittedAt: Date.now(), clientTs: msg.clientTs || null });
            this.recordLatency(Date.now() - t0);
            return;
        }

        if (type === 'chat:message') {
            const clean = sanitizeText(msg.content, 2000);
            if (!clean) return;
            const channel = sanitizeText(msg.channel || 'architecture', 40);
            const rec = this.recordEvent(msg.clientEventId, 'chat:received', att.userId, att.userName, { channel, content: clean });
            if (rec.duplicated) return;

            const db = this.env.DB;
            const msgId = `msg-${crypto.randomUUID().slice(0, 10)}`;
            await db.prepare(
                'INSERT INTO messages (id, workspace_id, channel, user_id, user_name, avatar, content, seq, client_event_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
            ).bind(msgId, att.workspaceId, channel, att.userId, att.userName, att.avatar, clean, rec.seq, msg.clientEventId || null).run();
            const saved = await db.prepare('SELECT * FROM messages WHERE id = ?').bind(msgId).first();
            this.broadcast({ type: 'chat:received', message: saved, seq: rec.seq, emittedAt: Date.now(), clientTs: msg.clientTs || null });
            this.recordLatency(Date.now() - t0);
            return;
        }

        if (type === 'doc:update') {
            if (!msg.updateB64) return;
            const rec = this.recordEvent(msg.clientEventId, 'doc:updated', att.userId, att.userName, { updateB64: msg.updateB64 });
            if (rec.duplicated) return;

            const docRow = this.sql.exec('SELECT state_b64, version FROM room_yjs WHERE id = 1').one();
            const ydoc = new Y.Doc();
            Y.applyUpdate(ydoc, b64ToU8(docRow.state_b64));
            Y.applyUpdate(ydoc, b64ToU8(msg.updateB64));
            const nextStateB64 = u8ToB64(Y.encodeStateAsUpdate(ydoc));
            const nextVersion = Number(docRow.version) + 1;
            const contentText = ydoc.getText('content').toString();

            this.sql.exec('UPDATE room_yjs SET state_b64 = ?, version = ? WHERE id = 1', nextStateB64, nextVersion);
            await this.env.DB.prepare(
                `INSERT INTO collab_documents (id, workspace_id, content_text, yjs_state_b64, version, updated_by, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                 ON CONFLICT(workspace_id) DO UPDATE SET content_text = excluded.content_text, yjs_state_b64 = excluded.yjs_state_b64, version = excluded.version, updated_by = excluded.updated_by, updated_at = CURRENT_TIMESTAMP`
            ).bind(`doc-${att.workspaceId}`, att.workspaceId, contentText, nextStateB64, nextVersion, att.userId).run();

            this.broadcast({
                type: 'doc:updated',
                updateB64: msg.updateB64,
                docVersion: nextVersion,
                seq: rec.seq,
                actorId: att.userId,
                actorName: att.userName,
                emittedAt: Date.now(),
            }, ws);
            this.recordLatency(Date.now() - t0);
        }
    }

    async webSocketClose(ws) {
        try { ws.close(); } catch {}
        this.broadcast({ type: 'presence:update', users: this.getActivePresence() });
    }

    async webSocketError(ws) {
        try { ws.close(); } catch {}
        this.broadcast({ type: 'presence:update', users: this.getActivePresence() });
    }
}
