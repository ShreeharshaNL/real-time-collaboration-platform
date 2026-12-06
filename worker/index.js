import {
    authenticateRequest,
    checkRateLimit,
    hasRole,
    hashPassword,
    sanitizeText,
    signJwt,
    VALID_PRIORITIES,
    VALID_STATUSES,
    verifyJwt,
    verifyPassword,
} from './security.js';
import { WorkspaceRoom } from './WorkspaceRoom.js';

export { WorkspaceRoom };

function jsonResp(data, status = 200, extra = {}) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
            'Content-Type': 'application/json',
            ...extra,
        },
    });
}

async function resolveMembership(db, workspaceId, userId) {
    const ws = await db.prepare('SELECT id, name, visibility, created_by FROM workspaces WHERE id = ?').bind(workspaceId).first();
    if (!ws) return { ws: null, role: null };
    if (userId) {
        const mem = await db.prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
            .bind(workspaceId, userId).first();
        if (mem) return { ws, role: mem.role };
    }
    if (ws.visibility === 'public_demo') {
        return { ws, role: 'VIEWER' };
    }
    return { ws, role: null };
}

async function resolveWorkspaceForBoard(db, boardId) {
    const row = await db.prepare('SELECT workspace_id FROM boards WHERE id = ?').bind(boardId).first();
    return row?.workspace_id || null;
}

async function notifyRoomBroadcast(env, workspaceId, event) {
    if (!env.WORKSPACE_ROOM) return;
    const stub = env.WORKSPACE_ROOM.get(env.WORKSPACE_ROOM.idFromName(workspaceId));
    await stub.fetch('https://room.internal/internal/broadcast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(event),
    });
}

async function writeAudit(db, { workspaceId, actorId, actorName, action, targetType, targetId, metadata = {} }) {
    await db.prepare(
        'INSERT INTO audit_logs (id, workspace_id, actor_id, actor_name, action, target_type, target_id, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(`aud-${crypto.randomUUID().slice(0, 10)}`, workspaceId, actorId, actorName, action, targetType, targetId || null, JSON.stringify(metadata)).run();
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const path = url.pathname;
        const method = request.method;

        if (method === 'OPTIONS') {
            return new Response(null, {
                headers: {
                    'Access-Control-Allow-Origin': '*',
                    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
                    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
                },
            });
        }

        if (!path.startsWith('/api/')) {
            return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not Found', { status: 404 });
        }

        const apiPath = path.replace(/^\/api/, '');
        const db = env.DB;
        if (!db) return jsonResp({ error: "D1 database 'DB' not bound" }, 500);

        try {
            let authUser = null;
            try { authUser = await authenticateRequest(request, env); } catch { authUser = null; }
            const userId = authUser?.sub || null;

            // -------- NATIVE WEBSOCKET UPGRADE (AUTH + MEMBERSHIP BEFORE 101) --------
            if (apiPath === '/ws') {
                if (request.headers.get('Upgrade') !== 'websocket') {
                    return jsonResp({ error: 'Expected WebSocket upgrade' }, 426);
                }
                const token = url.searchParams.get('token') || (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
                const claims = await verifyJwt(token, env);
                if (!claims) return jsonResp({ error: 'Unauthorized: invalid WebSocket JWT' }, 401);

                const wsId = url.searchParams.get('workspaceId') || 'ws-core';
                const { ws, role } = await resolveMembership(db, wsId, claims.sub);
                if (!ws || !role) return jsonResp({ error: 'Forbidden: not a workspace member' }, 403);

                const uRow = await db.prepare('SELECT id, name, avatar FROM users WHERE id = ?').bind(claims.sub).first();
                const stub = env.WORKSPACE_ROOM.get(env.WORKSPACE_ROOM.idFromName(wsId));
                const fwd = new Request(request, {
                    headers: new Headers({
                        Upgrade: 'websocket',
                        'X-User-Id': claims.sub,
                        'X-User-Name': uRow?.name || claims.name || 'Engineer',
                        'X-User-Avatar': uRow?.avatar || `https://api.dicebear.com/7.x/identicon/svg?seed=${encodeURIComponent(claims.sub)}`,
                        'X-User-Role': role,
                        'X-Workspace-Id': wsId,
                    }),
                });
                return stub.fetch(fwd);
            }

            const rlKey = userId || `ip:${request.headers.get('CF-Connecting-IP') || 'anon'}`;
            const rl = await checkRateLimit(db, rlKey, 90);
            if (!rl.allowed) {
                return jsonResp({ error: 'Rate limit exceeded (90 req/min)' }, 429, { 'Retry-After': String(rl.retryAfter || 60) });
            }

            // -------- HEALTH & REAL DO TELEMETRY --------
            if (apiPath === '/health' && method === 'GET') {
                await db.prepare('SELECT 1').first();
                let doTelemetry = null;
                if (env.WORKSPACE_ROOM) {
                    const stub = env.WORKSPACE_ROOM.get(env.WORKSPACE_ROOM.idFromName('ws-core'));
                    const r = await stub.fetch('https://room.internal/internal/telemetry');
                    if (r.ok) doTelemetry = await r.json();
                }
                return jsonResp({
                    status: 'HEALTHY',
                    service: 'SyncEngine Real-Time Durable Objects Platform',
                    architecture: 'CLOUDFLARE_DURABLE_OBJECTS_SQLITE_AND_D1',
                    note: 'Edge coordinates WebSockets & Yjs CRDTs in SQLite-backed Durable Objects; local repo uses Socket.IO + Redis Pub/Sub + MongoDB.',
                    durableObjectBound: Boolean(env.WORKSPACE_ROOM),
                    telemetry: doTelemetry,
                    timestamp: new Date().toISOString(),
                });
            }

            if (apiPath === '/telemetry' && method === 'GET') {
                const wsId = url.searchParams.get('workspaceId') || 'ws-core';
                const { ws, role } = await resolveMembership(db, wsId, userId);
                if (!ws || !role) return jsonResp({ error: 'Workspace not found' }, 404);
                const stub = env.WORKSPACE_ROOM.get(env.WORKSPACE_ROOM.idFromName(wsId));
                const r = await stub.fetch('https://room.internal/internal/telemetry');
                const telemetry = await r.json();
                return jsonResp({ success: true, workspaceId: wsId, ...telemetry });
            }

            // -------- AUTHENTICATION --------
            if (apiPath === '/auth/register' && method === 'POST') {
                const body = await request.json().catch(() => null);
                if (!body || !body.email || !body.password || body.password.length < 8) {
                    return jsonResp({ error: 'Valid email and password (min 8 chars) required' }, 400);
                }
                const email = String(body.email).trim().toLowerCase();
                const name = sanitizeText(body.name || email.split('@')[0], 80);
                const exists = await db.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
                if (exists) return jsonResp({ error: 'Email already registered' }, 409);

                const id = `usr-${crypto.randomUUID().slice(0, 12)}`;
                const avatar = `https://api.dicebear.com/7.x/identicon/svg?seed=${encodeURIComponent(name)}`;
                const pwHash = await hashPassword(body.password);
                await db.batch([
                    db.prepare("INSERT INTO users (id, name, email, avatar, title, role, password_hash) VALUES (?, ?, ?, ?, 'Engineer', 'ENGINEER', ?)").bind(id, name, email, avatar, pwHash),
                    db.prepare("INSERT OR IGNORE INTO workspace_members (id, workspace_id, user_id, role) VALUES (?, 'ws-core', ?, 'MEMBER')").bind(`wm-${id.slice(4)}`, id),
                ]);
                const token = await signJwt({ sub: id, email, name }, env);
                return jsonResp({ access_token: token, token_type: 'bearer', user: { id, name, email, avatar } }, 201);
            }

            if (apiPath === '/auth/login' && method === 'POST') {
                const body = await request.json().catch(() => null);
                if (!body || !body.email || !body.password) return jsonResp({ error: 'Email and password required' }, 400);
                const user = await db.prepare('SELECT id, name, email, avatar, password_hash FROM users WHERE email = ?')
                    .bind(String(body.email).trim().toLowerCase()).first();
                if (!user || !(await verifyPassword(body.password, user.password_hash))) {
                    return jsonResp({ error: 'Invalid credentials' }, 401);
                }
                const token = await signJwt({ sub: user.id, email: user.email, name: user.name }, env);
                return jsonResp({ access_token: token, token_type: 'bearer', user: { id: user.id, name: user.name, email: user.email, avatar: user.avatar } });
            }

            if (apiPath === '/auth/demo' && method === 'POST') {
                const demo = { id: 'usr-demo', email: 'demo@shreeharsha.online', name: 'Portfolio Demo Reviewer', avatar: 'https://api.dicebear.com/7.x/identicon/svg?seed=demo' };
                const token = await signJwt({ sub: demo.id, email: demo.email, name: demo.name }, env);
                return jsonResp({ access_token: token, token_type: 'bearer', user: demo });
            }

            if (apiPath === '/auth/me' && method === 'GET') {
                if (!userId) return jsonResp({ error: 'Authentication required' }, 401);
                const wsId = url.searchParams.get('workspaceId') || 'ws-core';
                const { role } = await resolveMembership(db, wsId, userId);
                return jsonResp({ user: { id: userId, email: authUser.email, name: authUser.name }, workspaceRole: role || 'NONE' });
            }

            // -------- WORKSPACES & INVITATIONS --------
            if (apiPath === '/workspaces' && method === 'GET') {
                const where = userId
                    ? "w.visibility = 'public_demo' OR wm.user_id = ?"
                    : "w.visibility = 'public_demo'";
                const binds = userId ? [userId] : [];
                const { results } = await db.prepare(
                    `SELECT w.*, COALESCE(wm.role, 'VIEWER') AS role
                     FROM workspaces w
                     LEFT JOIN workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = ?
                     WHERE ${where} ORDER BY w.created_at ASC`
                ).bind(userId || '', ...binds).all();
                return jsonResp({ success: true, workspaces: results || [] });
            }

            if (apiPath === '/workspaces' && method === 'POST') {
                if (!userId) return jsonResp({ error: 'Authentication required' }, 401);
                const body = await request.json().catch(() => null);
                const name = sanitizeText(body?.name, 80);
                if (!name) return jsonResp({ error: 'Workspace name required' }, 400);
                const wsId = `ws-${crypto.randomUUID().slice(0, 8)}`;
                const boardId = `bd-${wsId}`;
                await db.batch([
                    db.prepare("INSERT INTO workspaces (id, name, slug, description, tier, created_by, visibility) VALUES (?, ?, ?, 'Private Engineering Workspace', 'PRIVATE', ?, 'private')").bind(wsId, name, wsId, userId),
                    db.prepare("INSERT INTO workspace_members (id, workspace_id, user_id, role) VALUES (?, ?, ?, 'OWNER')").bind(`wm-${crypto.randomUUID().slice(0, 8)}`, wsId, userId),
                    db.prepare("INSERT INTO boards (id, workspace_id, name, sprint_cycle) VALUES (?, ?, 'Sprint Board', 'Current')").bind(boardId, wsId),
                ]);
                await writeAudit(db, { workspaceId: wsId, actorId: userId, actorName: authUser.name, action: 'WORKSPACE_CREATED', targetType: 'workspace', targetId: wsId, metadata: { name } });
                return jsonResp({ success: true, workspace: { id: wsId, name, boardId, role: 'OWNER', visibility: 'private' } }, 201);
            }

            const inviteCreateMatch = apiPath.match(/^\/workspaces\/([^/]+)\/invites$/);
            if (inviteCreateMatch && method === 'POST') {
                if (!userId) return jsonResp({ error: 'Authentication required' }, 401);
                const wsId = decodeURIComponent(inviteCreateMatch[1]);
                const { ws, role } = await resolveMembership(db, wsId, userId);
                if (!ws || !role) return jsonResp({ error: 'Workspace not found' }, 404);
                if (!hasRole(role, 'ADMIN')) return jsonResp({ error: 'Requires ADMIN or OWNER role to invite members' }, 403);
                const body = await request.json().catch(() => ({}));
                const inviteRole = ['ADMIN', 'MEMBER', 'VIEWER'].includes(body?.role) ? body.role : 'MEMBER';
                const inviteCode = `inv-${crypto.randomUUID().slice(0, 12)}`;
                await db.prepare(
                    'INSERT INTO workspace_invites (id, workspace_id, invite_code, email, role, created_by) VALUES (?, ?, ?, ?, ?, ?)'
                ).bind(inviteCode, wsId, inviteCode, body?.email || null, inviteRole, userId).run();
                await writeAudit(db, { workspaceId: wsId, actorId: userId, actorName: authUser.name, action: 'INVITE_CREATED', targetType: 'invite', targetId: inviteCode, metadata: { role: inviteRole } });
                return jsonResp({ success: true, invite: { id: inviteCode, workspaceId: wsId, inviteCode, role: inviteRole } }, 201);
            }

            if (apiPath === '/invites/accept' && method === 'POST') {
                if (!userId) return jsonResp({ error: 'Authentication required' }, 401);
                const body = await request.json().catch(() => null);
                const code = sanitizeText(body?.inviteCode, 64);
                if (!code) return jsonResp({ error: 'inviteCode is required' }, 400);
                const inv = await db.prepare('SELECT * FROM workspace_invites WHERE invite_code = ? AND accepted_by IS NULL').bind(code).first();
                if (!inv) return jsonResp({ error: 'Invite code invalid or already redeemed' }, 404);
                await db.batch([
                    db.prepare("INSERT OR REPLACE INTO workspace_members (id, workspace_id, user_id, role) VALUES (?, ?, ?, ?)").bind(`wm-${crypto.randomUUID().slice(0, 8)}`, inv.workspace_id, userId, inv.role),
                    db.prepare('UPDATE workspace_invites SET accepted_by = ?, accepted_at = CURRENT_TIMESTAMP WHERE id = ?').bind(userId, inv.id),
                ]);
                await writeAudit(db, { workspaceId: inv.workspace_id, actorId: userId, actorName: authUser.name, action: 'INVITE_ACCEPTED', targetType: 'member', targetId: userId, metadata: { role: inv.role } });
                return jsonResp({ success: true, workspaceId: inv.workspace_id, role: inv.role });
            }

            // -------- BOARDS --------
            if (apiPath.startsWith('/boards') && method === 'GET') {
                const wsId = url.searchParams.get('workspaceId') || 'ws-core';
                const { ws, role } = await resolveMembership(db, wsId, userId);
                if (!ws || !role) return jsonResp({ error: 'Workspace not found' }, 404);
                const { results } = await db.prepare('SELECT * FROM boards WHERE workspace_id = ?').bind(wsId).all();
                return jsonResp({ success: true, boards: results || [] });
            }

            // -------- TASKS ACTIVITY READER (POSTMAN + RBAC COMPATIBLE) --------
            const detail = apiPath.match(/^\/tasks\/([^/]+)\/activity$/);
            if (detail && method === 'GET') {
                const rawOffset = url.searchParams.get('offset') ?? '0';
                const offset = Number(rawOffset);
                if (!/^\d+$/.test(rawOffset) || !Number.isSafeInteger(offset)) {
                    return jsonResp({ error: 'Invalid offset' }, 400);
                }
                const id = decodeURIComponent(detail[1]);
                const parent = await db.prepare(
                    `SELECT t.id, b.workspace_id FROM tasks t JOIN boards b ON t.board_id = b.id WHERE t.id = ?`
                ).bind(id).first();
                if (!parent) return jsonResp({ error: 'Record not found' }, 404);
                const { ws, role } = await resolveMembership(db, parent.workspace_id, userId);
                if (!ws || !role) return jsonResp({ error: 'Record not found' }, 404);

                const page = await db.prepare(
                    'SELECT from_status, to_status, created_at FROM task_activity WHERE task_id = ? ORDER BY sequence LIMIT 9 OFFSET ?'
                ).bind(id, offset).all();
                return jsonResp({
                    entries: (page.results || []).slice(0, 8),
                    nextOffset: (page.results || []).length > 8 ? offset + 8 : null,
                });
            }

            // -------- TASKS (OCC VERSION LOCK + RBAC) --------
            if (apiPath.startsWith('/tasks') && method === 'GET') {
                const boardId = url.searchParams.get('boardId') || 'bd-sprint-42';
                const wsId = await resolveWorkspaceForBoard(db, boardId);
                if (!wsId) return jsonResp({ error: 'Board not found' }, 404);
                const { ws, role } = await resolveMembership(db, wsId, userId);
                if (!ws || !role) return jsonResp({ error: 'Board not found' }, 404);
                const { results } = await db.prepare('SELECT * FROM tasks WHERE board_id = ? ORDER BY position ASC, created_at ASC').bind(boardId).all();
                return jsonResp({ success: true, tasks: results || [] });
            }

            if (apiPath === '/tasks' && method === 'POST') {
                if (!userId) return jsonResp({ error: 'Authentication required' }, 401);
                const body = await request.json().catch(() => null);
                if (!body || typeof body.title !== 'string' || !body.title.trim()) {
                    return jsonResp({ error: 'Task title is required' }, 400);
                }
                const boardId = body.boardId || 'bd-sprint-42';
                const wsId = await resolveWorkspaceForBoard(db, boardId);
                if (!wsId) return jsonResp({ error: 'Board not found' }, 404);
                const { ws, role } = await resolveMembership(db, wsId, userId);
                if (!ws || !role) return jsonResp({ error: 'Workspace not found' }, 404);
                if (!hasRole(role, 'MEMBER')) return jsonResp({ error: 'VIEWER role cannot create tasks' }, 403);

                const status = VALID_STATUSES.has(body.status) ? body.status : 'TODO';
                const priority = VALID_PRIORITIES.has(body.priority) ? body.priority : 'MEDIUM';
                const assignedTo = sanitizeText(body.assignedTo || authUser.name, 80);
                const title = sanitizeText(body.title, 180);
                const desc = sanitizeText(body.description || '', 1000);
                const points = Math.max(1, Math.min(21, Number(body.storyPoints) || 3));
                const taskId = `tsk-${crypto.randomUUID().slice(0, 8)}`;
                const ticketId = `ENG-${Math.floor(4300 + Math.random() * 590)}`;

                await db.prepare(
                    'INSERT INTO tasks (id, board_id, ticket_id, title, description, status, priority, assigned_to, story_points, position, version, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)'
                ).bind(taskId, boardId, ticketId, title, desc, status, priority, assignedTo, points, Date.now() % 1000, userId).run();

                const created = await db.prepare('SELECT * FROM tasks WHERE id = ?').bind(taskId).first();
                await writeAudit(db, { workspaceId: wsId, actorId: userId, actorName: authUser.name, action: 'TASK_CREATED', targetType: 'task', targetId: taskId, metadata: { title } });
                await notifyRoomBroadcast(env, wsId, { type: 'task:created', payload: created, actorId: userId, actorName: authUser.name });
                return jsonResp({ success: true, task: created }, 201);
            }

            const statusMatch = apiPath.match(/^\/tasks\/([^/]+)\/status$/);
            if (statusMatch && method === 'PUT') {
                if (!userId) return jsonResp({ error: 'Authentication required' }, 401);
                const taskId = decodeURIComponent(statusMatch[1]);
                const body = await request.json().catch(() => null);
                if (!body || !VALID_STATUSES.has(body.status)) return jsonResp({ error: 'Invalid task status' }, 400);

                const existing = await db.prepare(
                    'SELECT t.*, b.workspace_id FROM tasks t JOIN boards b ON t.board_id = b.id WHERE t.id = ?'
                ).bind(taskId).first();
                if (!existing) return jsonResp({ error: 'Task not found' }, 404);
                const { ws, role } = await resolveMembership(db, existing.workspace_id, userId);
                if (!ws || !role) return jsonResp({ error: 'Task not found' }, 404);
                if (!hasRole(role, 'MEMBER')) return jsonResp({ error: 'VIEWER role cannot update tasks' }, 403);

                let upd;
                if (body.expectedVersion != null) {
                    upd = await db.prepare(
                        'UPDATE tasks SET status = ?, version = version + 1, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND version = ?'
                    ).bind(body.status, userId, taskId, Number(body.expectedVersion)).run();
                } else {
                    upd = await db.prepare(
                        'UPDATE tasks SET status = ?, version = version + 1, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?'
                    ).bind(body.status, userId, taskId).run();
                }

                const latest = await db.prepare('SELECT * FROM tasks WHERE id = ?').bind(taskId).first();
                if (!upd?.meta?.changes) {
                    await writeAudit(db, { workspaceId: existing.workspace_id, actorId: userId, actorName: authUser.name, action: 'TASK_CONFLICT', targetType: 'task', targetId: taskId, metadata: { expectedVersion: body.expectedVersion, actualVersion: latest.version } });
                    return jsonResp({ error: 'Version conflict: task was updated concurrently', conflict: true, currentTask: latest }, 409);
                }
                await writeAudit(db, { workspaceId: existing.workspace_id, actorId: userId, actorName: authUser.name, action: 'TASK_MOVED', targetType: 'task', targetId: taskId, metadata: { from: existing.status, to: body.status, version: latest.version } });
                await notifyRoomBroadcast(env, existing.workspace_id, { type: 'task:moved', payload: latest, actorId: userId, actorName: authUser.name });
                return jsonResp({ success: true, task: latest });
            }

            // -------- CURSOR-PAGINATED MESSAGES (DERIVES SERVER IDENTITY) --------
            if (apiPath.startsWith('/messages') && method === 'GET') {
                const wsId = url.searchParams.get('workspaceId') || 'ws-core';
                const { ws, role } = await resolveMembership(db, wsId, userId);
                if (!ws || !role) return jsonResp({ error: 'Workspace not found' }, 404);
                const channel = sanitizeText(url.searchParams.get('channel') || 'architecture', 40);
                const limit = Math.max(1, Math.min(50, Number(url.searchParams.get('limit') || 20)));
                const beforeSeq = url.searchParams.get('beforeSeq');

                const sql = beforeSeq
                    ? 'SELECT * FROM messages WHERE workspace_id = ? AND channel = ? AND seq < ? ORDER BY seq DESC LIMIT ?'
                    : 'SELECT * FROM messages WHERE workspace_id = ? AND channel = ? ORDER BY seq DESC LIMIT ?';
                const binds = beforeSeq ? [wsId, channel, Number(beforeSeq), limit + 1] : [wsId, channel, limit + 1];
                const { results } = await db.prepare(sql).bind(...binds).all();
                const rows = results || [];
                const hasMore = rows.length > limit;
                const pageRows = rows.slice(0, limit).reverse();
                const nextCursor = hasMore && pageRows.length ? pageRows[0].seq : null;
                return jsonResp({ success: true, messages: pageRows, nextCursor });
            }

            if (apiPath === '/messages' && method === 'POST') {
                if (!userId) return jsonResp({ error: 'Authentication required' }, 401);
                const body = await request.json().catch(() => null);
                const wsId = body?.workspaceId || 'ws-core';
                const { ws, role } = await resolveMembership(db, wsId, userId);
                if (!ws || !role) return jsonResp({ error: 'Workspace not found' }, 404);
                if (!hasRole(role, 'MEMBER')) return jsonResp({ error: 'VIEWER role cannot post messages' }, 403);

                const clean = sanitizeText(body?.content, 2000);
                if (!clean) return jsonResp({ error: 'Content required' }, 400);
                const channel = sanitizeText(body?.channel || 'architecture', 40);
                const uRow = await db.prepare('SELECT name, avatar FROM users WHERE id = ?').bind(userId).first();
                const msgId = `msg-${crypto.randomUUID().slice(0, 10)}`;
                const seqRow = await db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next_s FROM messages').first();
                const seq = Number(seqRow?.next_s || 1);

                await db.prepare(
                    'INSERT INTO messages (id, workspace_id, channel, user_id, user_name, avatar, content, seq, client_event_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
                ).bind(msgId, wsId, channel, userId, uRow?.name || authUser.name, uRow?.avatar || '', clean, seq, body?.clientEventId || null).run();

                const saved = await db.prepare('SELECT * FROM messages WHERE id = ?').bind(msgId).first();
                await notifyRoomBroadcast(env, wsId, { type: 'chat:received', payload: saved, actorId: userId, actorName: authUser.name });
                return jsonResp({ success: true, message: saved }, 201);
            }

            // -------- YJS DOC SNAPSHOT & VERSION HISTORY & AUDIT LOGS --------
            if (apiPath === '/doc' && method === 'GET') {
                const wsId = url.searchParams.get('workspaceId') || 'ws-core';
                const { ws, role } = await resolveMembership(db, wsId, userId);
                if (!ws || !role) return jsonResp({ error: 'Workspace not found' }, 404);
                const stub = env.WORKSPACE_ROOM.get(env.WORKSPACE_ROOM.idFromName(wsId));
                const docData = await (await stub.fetch('https://room.internal/internal/doc')).json();
                const versions = await db.prepare(
                    'SELECT id, version, content_text, saved_by_name, created_at FROM collab_doc_versions WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 20'
                ).bind(wsId).all();
                return jsonResp({ success: true, doc: { workspaceId: wsId, ...docData }, versions: versions.results || [] });
            }

            if (apiPath === '/doc/snapshot' && method === 'POST') {
                if (!userId) return jsonResp({ error: 'Authentication required' }, 401);
                const body = await request.json().catch(() => ({}));
                const wsId = body?.workspaceId || 'ws-core';
                const { ws, role } = await resolveMembership(db, wsId, userId);
                if (!ws || !role) return jsonResp({ error: 'Workspace not found' }, 404);
                if (!hasRole(role, 'MEMBER')) return jsonResp({ error: 'VIEWER role cannot snapshot doc' }, 403);
                const stub = env.WORKSPACE_ROOM.get(env.WORKSPACE_ROOM.idFromName(wsId));
                const docData = await (await stub.fetch('https://room.internal/internal/doc')).json();
                const snapId = `dv-${crypto.randomUUID().slice(0, 10)}`;
                await db.prepare(
                    'INSERT INTO collab_doc_versions (id, doc_id, workspace_id, version, content_text, yjs_state_b64, saved_by, saved_by_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
                ).bind(snapId, `doc-${wsId}`, wsId, docData.version, docData.contentText, docData.stateB64, userId, authUser.name || 'Member').run();
                await writeAudit(db, { workspaceId: wsId, actorId: userId, actorName: authUser.name, action: 'DOC_SNAPSHOT_SAVED', targetType: 'document', targetId: snapId, metadata: { version: docData.version } });
                return jsonResp({ success: true, snapshotId: snapId, version: docData.version }, 201);
            }

            if (apiPath === '/audit-logs' && method === 'GET') {
                const wsId = url.searchParams.get('workspaceId') || 'ws-core';
                const { ws, role } = await resolveMembership(db, wsId, userId);
                if (!ws || !role) return jsonResp({ error: 'Workspace not found' }, 404);
                const { results } = await db.prepare('SELECT * FROM audit_logs WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 40').bind(wsId).all();
                return jsonResp({ success: true, logs: results || [] });
            }

            return jsonResp({ error: `Endpoint not found: ${apiPath}` }, 404);
        } catch (err) {
            return jsonResp({ error: 'Internal server error' }, 500);
        }
    },
};
