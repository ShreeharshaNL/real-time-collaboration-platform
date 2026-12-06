const Y = require('yjs');
const { hasRole, sanitizeText, verifyToken } = require('../security');

module.exports = function setupSockets(io, store, opts = {}) {
    const heartbeatTtlMs = opts.heartbeatTtlMs || 25_000;
    const activePresence = new Map(); // socketId -> { userId, name, avatar, role, workspaceId, status, lastHeartbeatAt }
    const metrics = {
        activeSockets: 0,
        conflictsDetected: 0,
        duplicatesSkipped: 0,
        replaysServed: 0,
        broadcastLatenciesMs: [],
    };

    function getWorkspacePresence(workspaceId) {
        const now = Date.now();
        const byUser = new Map();
        for (const [sid, p] of activePresence.entries()) {
            if (now - p.lastHeartbeatAt > heartbeatTtlMs) {
                activePresence.delete(sid);
                continue;
            }
            if (p.workspaceId === workspaceId) {
                byUser.set(p.userId, p);
            }
        }
        return Array.from(byUser.values());
    }

    const sweepTimer = setInterval(() => {
        const touched = new Set();
        const now = Date.now();
        for (const [sid, p] of activePresence.entries()) {
            if (now - p.lastHeartbeatAt > heartbeatTtlMs) {
                touched.add(p.workspaceId);
                activePresence.delete(sid);
            }
        }
        for (const wsId of touched) {
            io.to(`workspace:${wsId}`).emit('presence:update', getWorkspacePresence(wsId));
        }
    }, Math.min(heartbeatTtlMs, 10_000));
    if (sweepTimer.unref) sweepTimer.unref();

    // Strict server-side JWT handshake middleware
    if (typeof io.use === 'function') {
        io.use((socket, next) => {
            try {
                const token = socket.handshake?.auth?.token || socket.handshake?.query?.token;
                const workspaceId = socket.handshake?.auth?.workspaceId || socket.handshake?.query?.workspaceId || 'ws-core';
                if (!token) return next(new Error('Unauthorized: Bearer token required'));

                const claims = verifyToken(token);
                const role = store.getMemberRole(workspaceId, claims.sub);
                if (!role) return next(new Error('Forbidden: not a member of workspace'));

                const user = store.getUserById(claims.sub) || { id: claims.sub, name: claims.name, email: claims.email };
                socket.data = {
                    userId: user.id,
                    name: user.name,
                    email: user.email,
                    avatar: user.avatar || `https://api.dicebear.com/7.x/identicon/svg?seed=${encodeURIComponent(user.name)}`,
                    role,
                    workspaceId,
                };
                return next();
            } catch (err) {
                return next(new Error('Unauthorized: invalid or expired JWT'));
            }
        });
    }

    function recordBroadcastDuration(ms) {
        metrics.broadcastLatenciesMs.push(ms);
        if (metrics.broadcastLatenciesMs.length > 200) metrics.broadcastLatenciesMs.shift();
    }

    io.on('connection', socket => {
        metrics.activeSockets += 1;
        const identity = socket.data && socket.data.userId ? socket.data : null;

        function registerPresence(wsId, userObj) {
            const room = `workspace:${wsId}`;
            socket.join(room);
            activePresence.set(socket.id, {
                userId: userObj.userId,
                name: userObj.name,
                avatar: userObj.avatar,
                role: userObj.role,
                workspaceId: wsId,
                status: 'ONLINE',
                lastHeartbeatAt: Date.now(),
            });
            io.to(room).emit('presence:update', getWorkspacePresence(wsId));
        }

        if (identity) {
            registerPresence(identity.workspaceId, identity);
            const doc = store.getOrCreateDoc(identity.workspaceId);
            socket.emit('sync:hello', {
                workspaceId: identity.workspaceId,
                role: identity.role,
                seq: store.getCurrentSeq(identity.workspaceId),
                docStateB64: Buffer.from(Y.encodeStateAsUpdate(doc.ydoc)).toString('base64'),
                docVersion: doc.version,
            });
        }

        // Legacy compatibility when unit tests call mock sockets directly without handshake
        socket.on('user:join', (payload = {}) => {
            if (identity) {
                registerPresence(identity.workspaceId, identity);
                return;
            }
            const { user, workspaceId } = payload || {};
            if (!user || !workspaceId) return;
            registerPresence(workspaceId, {
                userId: user.id,
                name: user.name,
                avatar: user.avatar || '',
                role: 'MEMBER',
            });
        });

        socket.on('presence:heartbeat', () => {
            const p = activePresence.get(socket.id);
            if (p) p.lastHeartbeatAt = Date.now();
        });

        socket.on('sync:resume', (payload = {}) => {
            const wsId = identity?.workspaceId || payload?.workspaceId || 'ws-core';
            const missed = store.getMissedEvents(wsId, payload?.lastSeq || 0);
            metrics.replaysServed += missed.length;
            socket.emit('sync:missed', { workspaceId: wsId, events: missed, currentSeq: store.getCurrentSeq(wsId) });
        });

        socket.on('task:move', (data = {}) => {
            if (!data || !data.taskId) return;
            const t0 = Date.now();
            const wsId = identity?.workspaceId || data.workspaceId || 'ws-core';
            const role = identity?.role || 'MEMBER';
            if (!hasRole(role, 'MEMBER')) {
                socket.emit('error:forbidden', { action: 'task:move', message: 'VIEWER role is read-only' });
                return;
            }
            const actor = identity ? { id: identity.userId, name: identity.name } : { id: 'usr-test', name: 'Test' };
            const res = store.updateTaskStatusOcc({
                taskId: data.taskId,
                status: data.status,
                expectedVersion: data.expectedVersion,
                actorId: actor.id,
            });
            if (res.notFound) return;
            if (res.conflict) {
                metrics.conflictsDetected += 1;
                store.addAudit(wsId, actor.id, actor.name, 'TASK_CONFLICT', 'task', data.taskId, { expectedVersion: data.expectedVersion, actualVersion: res.currentTask.version });
                socket.emit('task:conflict', { taskId: data.taskId, currentTask: res.currentTask });
                return;
            }
            const rec = store.recordWorkspaceEvent(wsId, 'task:moved', actor, res.updated, data.clientEventId);
            if (rec.duplicated) {
                metrics.duplicatesSkipped += 1;
                return;
            }
            store.addAudit(wsId, actor.id, actor.name, 'TASK_MOVED', 'task', data.taskId, { fromStatus: res.fromStatus, toStatus: res.updated.status, version: res.updated.version });
            io.to(`workspace:${wsId}`).emit('task:moved', { ...res.updated, seq: rec.event.seq, emittedAt: Date.now() });
            recordBroadcastDuration(Date.now() - t0);
        });

        socket.on('chat:message', (data = {}) => {
            if (!data || typeof data.content !== 'string' || !data.content.trim()) return;
            const t0 = Date.now();
            const wsId = identity?.workspaceId || data.workspaceId || 'ws-core';
            const role = identity?.role || 'MEMBER';
            if (!hasRole(role, 'MEMBER')) {
                socket.emit('error:forbidden', { action: 'chat:message', message: 'VIEWER role cannot post messages' });
                return;
            }
            const actorId = identity ? identity.userId : (data.userId || 'usr-test');
            const actorName = identity ? identity.name : (data.userName || 'Anonymous');
            const avatar = identity ? identity.avatar : '';
            const rec = store.recordWorkspaceEvent(wsId, 'chat:received', { id: actorId, name: actorName }, { content: sanitizeText(data.content) }, data.clientEventId);
            if (rec.duplicated) {
                metrics.duplicatesSkipped += 1;
                return;
            }
            const msg = store.addMessage({
                workspaceId: wsId,
                channel: data.channel || 'architecture',
                userId: actorId,
                userName: actorName,
                avatar,
                content: sanitizeText(data.content),
                clientEventId: data.clientEventId,
            });
            io.to(`workspace:${wsId}`).emit('chat:received', { ...msg, wsSeq: rec.event.seq, emittedAt: Date.now() });
            recordBroadcastDuration(Date.now() - t0);
        });

        socket.on('chat:typing', (payload = {}) => {
            const wsId = identity?.workspaceId || payload?.workspaceId;
            if (!wsId) return;
            const user = identity ? { id: identity.userId, name: identity.name } : payload?.user;
            if (!user) return;
            socket.to(`workspace:${wsId}`).emit('chat:userTyping', { user, isTyping: Boolean(payload?.isTyping) });
        });

        socket.on('doc:update', (payload = {}) => {
            if (!payload || !payload.updateB64) return;
            const t0 = Date.now();
            const wsId = identity?.workspaceId || payload.workspaceId || 'ws-core';
            const role = identity?.role || 'MEMBER';
            if (!hasRole(role, 'MEMBER')) {
                socket.emit('error:forbidden', { action: 'doc:update', message: 'VIEWER role cannot edit document' });
                return;
            }
            const actorId = identity ? identity.userId : 'usr-test';
            const rec = store.recordWorkspaceEvent(wsId, 'doc:updated', { id: actorId }, { updateB64: payload.updateB64 }, payload.clientEventId);
            if (rec.duplicated) {
                metrics.duplicatesSkipped += 1;
                return;
            }
            const updated = store.applyYjsUpdate(wsId, payload.updateB64, actorId);
            if (!updated) return;
            socket.to(`workspace:${wsId}`).emit('doc:updated', {
                workspaceId: wsId,
                updateB64: payload.updateB64,
                docVersion: updated.version,
                seq: rec.event.seq,
                actorId,
                emittedAt: Date.now(),
            });
            recordBroadcastDuration(Date.now() - t0);
        });

        socket.on('doc:awareness', (payload = {}) => {
            const wsId = identity?.workspaceId || payload?.workspaceId || 'ws-core';
            if (!identity) return;
            socket.to(`workspace:${wsId}`).emit('doc:awareness', {
                userId: identity.userId,
                name: identity.name,
                cursor: payload.cursor || null,
            });
        });

        socket.on('disconnect', () => {
            metrics.activeSockets = Math.max(0, metrics.activeSockets - 1);
            const p = activePresence.get(socket.id);
            if (p) {
                activePresence.delete(socket.id);
                io.to(`workspace:${p.workspaceId}`).emit('presence:update', getWorkspacePresence(p.workspaceId));
            }
        });
    });

    return {
        getTelemetry: () => {
            const lats = [...metrics.broadcastLatenciesMs].sort((a, b) => a - b);
            const p50 = lats.length ? lats[Math.floor(lats.length * 0.5)] : 0;
            const p95 = lats.length ? lats[Math.min(lats.length - 1, Math.floor(lats.length * 0.95))] : 0;
            return {
                activeSockets: metrics.activeSockets,
                conflictsDetected: metrics.conflictsDetected,
                duplicatesSkipped: metrics.duplicatesSkipped,
                replaysServed: metrics.replaysServed,
                broadcastLatencyMs: { p50, p95, samples: lats.length },
            };
        },
        close: () => clearInterval(sweepTimer),
    };
};
