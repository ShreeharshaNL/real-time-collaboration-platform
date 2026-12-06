const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { createClient } = require('redis');
const { createAdapter } = require('@socket.io/redis-adapter');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const Y = require('yjs');
require('dotenv').config();

const { hasRole, hashPassword, sanitizeText, signToken, verifyPassword, verifyToken } = require('./security');
const { createStore } = require('./store');
const setupSockets = require('./sockets/collabSocket');

function createCollabServer(opts = {}) {
    const store = createStore();
    const app = express();
    const server = http.createServer(app);

    const apiLimiter = rateLimit({
        windowMs: 60 * 1000,
        max: opts.rateLimitMax || 120,
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: 'Rate limit exceeded, retry shortly.' },
    });

    app.use(cors());
    app.use(express.json());
    app.use('/api/', apiLimiter);

    const io = new Server(server, {
        cors: { origin: '*', methods: ['GET', 'POST', 'PUT', 'DELETE'] },
    });
    const socketCtrl = setupSockets(io, store, opts);

    function optionalAuth(req) {
        const hdr = req.headers.authorization || '';
        if (!hdr.startsWith('Bearer ')) return null;
        try {
            const claims = verifyToken(hdr.slice(7).trim());
            return store.getUserById(claims.sub) || { id: claims.sub, name: claims.name, email: claims.email };
        } catch {
            return null;
        }
    }

    function requireAuth(req, res) {
        const user = optionalAuth(req);
        if (!user) {
            res.status(401).json({ error: 'Authentication required' });
            return null;
        }
        return user;
    }

    function requireMembership(wsId, userId, minRole, res) {
        const ws = store.getWorkspace(wsId);
        if (!ws) { res.status(404).json({ error: 'Workspace not found' }); return null; }
        const role = userId ? store.getMemberRole(wsId, userId) : (ws.visibility === 'public_demo' ? 'VIEWER' : null);
        if (!role) { res.status(404).json({ error: 'Workspace not found' }); return null; }
        if (minRole && !hasRole(role, minRole)) { res.status(403).json({ error: `Requires ${minRole} role` }); return null; }
        return role;
    }

    app.get('/health', (req, res) => {
        res.json({
            status: 'UP',
            service: 'SyncEngine Local Real-Time Collaboration Server',
            storageMode: store.isMongoActive() ? 'MONGODB_7' : 'IN_MEMORY_STORE',
            redisAdapter: Boolean(process.env.REDIS_URL),
            telemetry: socketCtrl.getTelemetry(),
            timestamp: new Date().toISOString(),
        });
    });

    // -------- AUTHENTICATION --------
    app.post('/api/auth/register', async (req, res) => {
        const { name, email, password } = req.body || {};
        if (!email || !password || String(password).length < 8) {
            return res.status(400).json({ error: 'Valid email and password (min 8 chars) required' });
        }
        if (store.getUserByEmail(email)) {
            return res.status(409).json({ error: 'Email already registered' });
        }
        const passwordHash = await hashPassword(password);
        const user = store.createUser({ name: sanitizeText(name || email.split('@')[0], 80), email, passwordHash });
        const token = signToken(user);
        return res.status(201).json({ access_token: token, token_type: 'bearer', user: { id: user.id, name: user.name, email: user.email } });
    });

    app.post('/api/auth/login', async (req, res) => {
        const { email, password } = req.body || {};
        const user = email ? store.getUserByEmail(email) : null;
        if (!user || !(await verifyPassword(password, user.passwordHash))) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }
        return res.json({ access_token: signToken(user), token_type: 'bearer', user: { id: user.id, name: user.name, email: user.email } });
    });

    app.post('/api/auth/demo', (req, res) => {
        const user = store.getUserById('usr-demo');
        return res.json({ access_token: signToken(user), token_type: 'bearer', user });
    });

    app.get('/api/auth/me', (req, res) => {
        const user = requireAuth(req, res);
        if (!user) return;
        const wsId = req.query.workspaceId || 'ws-core';
        const role = store.getMemberRole(wsId, user.id) || 'NONE';
        res.json({ user: { id: user.id, name: user.name, email: user.email }, role });
    });

    // -------- WORKSPACES & INVITES --------
    app.get('/api/workspaces', (req, res) => {
        const user = optionalAuth(req);
        res.json({ success: true, workspaces: store.listWorkspacesForUser(user?.id) });
    });

    app.post('/api/workspaces', (req, res) => {
        const user = requireAuth(req, res);
        if (!user) return;
        const name = sanitizeText(req.body?.name, 80);
        if (!name) return res.status(400).json({ error: 'Workspace name required' });
        const ws = store.createWorkspace({ name, ownerId: user.id });
        store.addAudit(ws.id, user.id, user.name, 'WORKSPACE_CREATED', 'workspace', ws.id, { name });
        res.status(201).json({ success: true, workspace: ws });
    });

    app.post('/api/workspaces/:id/invites', (req, res) => {
        const user = requireAuth(req, res);
        if (!user) return;
        const role = requireMembership(req.params.id, user.id, 'ADMIN', res);
        if (!role) return;
        const inviteRole = ['ADMIN', 'MEMBER', 'VIEWER'].includes(req.body?.role) ? req.body.role : 'MEMBER';
        const invite = store.createInvite({ workspaceId: req.params.id, role: inviteRole, createdBy: user.id });
        store.addAudit(req.params.id, user.id, user.name, 'INVITE_CREATED', 'invite', invite.id, { role: inviteRole });
        res.status(201).json({ success: true, invite });
    });

    app.post('/api/invites/accept', (req, res) => {
        const user = requireAuth(req, res);
        if (!user) return;
        const inv = store.acceptInvite(req.body?.inviteCode, user.id);
        if (!inv) return res.status(404).json({ error: 'Invalid or already used invite code' });
        store.addAudit(inv.workspaceId, user.id, user.name, 'INVITE_ACCEPTED', 'member', user.id, { role: inv.role });
        res.json({ success: true, workspaceId: inv.workspaceId, role: inv.role });
    });

    // -------- TASKS (WITH OCC CONFLICT DETECTION) --------
    app.get('/api/tasks', (req, res) => {
        const user = optionalAuth(req);
        const wsId = req.query.workspaceId || 'ws-core';
        const role = requireMembership(wsId, user?.id, 'VIEWER', res);
        if (!role) return;
        res.json({ success: true, tasks: store.listTasks(req.query.boardId || 'bd-sprint-42', wsId) });
    });

    app.post('/api/tasks', (req, res) => {
        const user = requireAuth(req, res);
        if (!user) return;
        const wsId = req.body?.workspaceId || 'ws-core';
        if (!requireMembership(wsId, user.id, 'MEMBER', res)) return;
        const title = sanitizeText(req.body?.title, 180);
        if (!title) return res.status(400).json({ error: 'Task title required' });
        const task = store.createTask({
            workspaceId: wsId,
            boardId: req.body?.boardId || `bd-${wsId}`,
            title,
            description: sanitizeText(req.body?.description || '', 1000),
            status: ['TODO', 'IN_PROGRESS', 'REVIEW', 'DONE'].includes(req.body?.status) ? req.body.status : 'TODO',
            priority: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'].includes(req.body?.priority) ? req.body.priority : 'MEDIUM',
            assignedTo: sanitizeText(req.body?.assignedTo || user.name, 80),
            storyPoints: Number(req.body?.storyPoints) || 3,
        });
        const rec = store.recordWorkspaceEvent(wsId, 'task:created', { id: user.id, name: user.name }, task);
        store.addAudit(wsId, user.id, user.name, 'TASK_CREATED', 'task', task.id, { title: task.title });
        io.to(`workspace:${wsId}`).emit('task:created', { ...task, seq: rec.event.seq });
        res.status(201).json({ success: true, task });
    });

    app.put('/api/tasks/:id/status', (req, res) => {
        const user = requireAuth(req, res);
        if (!user) return;
        const existing = store.getTask(req.params.id);
        if (!existing) return res.status(404).json({ error: 'Task not found' });
        if (!requireMembership(existing.workspaceId, user.id, 'MEMBER', res)) return;

        const { status, expectedVersion } = req.body || {};
        if (!['TODO', 'IN_PROGRESS', 'REVIEW', 'DONE'].includes(status)) {
            return res.status(400).json({ error: 'Invalid status' });
        }
        const upd = store.updateTaskStatusOcc({ taskId: existing.id, status, expectedVersion, actorId: user.id });
        if (upd.conflict) {
            store.addAudit(existing.workspaceId, user.id, user.name, 'TASK_CONFLICT', 'task', existing.id, { expectedVersion, actualVersion: upd.currentTask.version });
            return res.status(409).json({ error: 'Version conflict', conflict: true, currentTask: upd.currentTask });
        }
        const rec = store.recordWorkspaceEvent(existing.workspaceId, 'task:moved', { id: user.id, name: user.name }, upd.updated);
        store.addAudit(existing.workspaceId, user.id, user.name, 'TASK_MOVED', 'task', existing.id, { fromStatus: upd.fromStatus, toStatus: status, version: upd.updated.version });
        io.to(`workspace:${existing.workspaceId}`).emit('task:moved', { ...upd.updated, seq: rec.event.seq });
        res.json({ success: true, task: upd.updated });
    });

    // -------- CURSOR-PAGINATED MESSAGES & DOC / AUDIT / TELEMETRY --------
    app.get('/api/messages', (req, res) => {
        const user = optionalAuth(req);
        const wsId = req.query.workspaceId || 'ws-core';
        if (!requireMembership(wsId, user?.id, 'VIEWER', res)) return;
        const limit = Math.max(1, Math.min(50, Number(req.query.limit || 20)));
        const beforeSeq = req.query.beforeSeq ? Number(req.query.beforeSeq) : null;
        res.json({ success: true, ...store.listMessagesCursor({ workspaceId: wsId, channel: req.query.channel || 'architecture', beforeSeq, limit }) });
    });

    app.get('/api/doc', (req, res) => {
        const user = optionalAuth(req);
        const wsId = req.query.workspaceId || 'ws-core';
        if (!requireMembership(wsId, user?.id, 'VIEWER', res)) return;
        const doc = store.getOrCreateDoc(wsId);
        res.json({
            success: true,
            doc: {
                id: doc.id, workspaceId: wsId, title: doc.title,
                contentText: doc.ydoc.getText('content').toString(),
                stateB64: Buffer.from(Y.encodeStateAsUpdate(doc.ydoc)).toString('base64'),
                version: doc.version, updatedAt: doc.updatedAt,
            },
            versions: store.listDocVersions(wsId),
        });
    });

    app.post('/api/doc/snapshot', (req, res) => {
        const user = requireAuth(req, res);
        if (!user) return;
        const wsId = req.body?.workspaceId || 'ws-core';
        if (!requireMembership(wsId, user.id, 'MEMBER', res)) return;
        const snap = store.saveDocSnapshot(wsId, user);
        store.addAudit(wsId, user.id, user.name, 'DOC_SNAPSHOT_SAVED', 'document', snap.id, { version: snap.version });
        res.status(201).json({ success: true, snapshot: snap });
    });

    app.get('/api/audit-logs', (req, res) => {
        const user = optionalAuth(req);
        const wsId = req.query.workspaceId || 'ws-core';
        if (!requireMembership(wsId, user?.id, 'VIEWER', res)) return;
        res.json({ success: true, logs: store.listAuditLogs(wsId) });
    });

    app.get('/api/telemetry', (req, res) => {
        const user = optionalAuth(req);
        const wsId = req.query.workspaceId || 'ws-core';
        if (!requireMembership(wsId, user?.id, 'VIEWER', res)) return;
        res.json({
            success: true,
            runtime: 'NODE_SOCKET_IO',
            seq: store.getCurrentSeq(wsId),
            ...socketCtrl.getTelemetry(),
        });
    });

    return { app, server, io, store, socketCtrl };
}

async function attachRedis(io) {
    if (!process.env.REDIS_URL) return null;
    const pubClient = createClient({ url: process.env.REDIS_URL });
    const subClient = pubClient.duplicate();
    await Promise.all([pubClient.connect(), subClient.connect()]);
    io.adapter(createAdapter(pubClient, subClient));
    return { pubClient, subClient };
}

if (require.main === module) {
    const inst = createCollabServer();
    if (process.env.MONGO_URI) {
        inst.store.connectMongo(process.env.MONGO_URI).catch(err => console.error('Mongo error:', err.message));
    }
    attachRedis(inst.io).catch(err => console.log('Redis optional local mode:', err.message));
    const PORT = process.env.PORT || 5000;
    inst.server.listen(PORT, () => console.log(`SyncEngine Server running on :${PORT}`));
}

module.exports = { createCollabServer, attachRedis };
