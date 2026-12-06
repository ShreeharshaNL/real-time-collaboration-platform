const crypto = require('crypto');
const mongoose = require('mongoose');
const Y = require('yjs');

const DEFAULT_DOC_TEXT =
    '# SyncEngine Architecture & Runbook\n' +
    'Collaborate safely with Yjs CRDT state synchronization, optimistic task version locks,\n' +
    'sequence-based reconnect replay, and strict role-based workspace access.\n';

// ---- Mongoose Schemas (Used when MONGO_URI is connected) ----
const UserSchema = new mongoose.Schema({
    _id: String, name: String, email: { type: String, unique: true }, passwordHash: String,
    avatar: String, createdAt: { type: Date, default: Date.now },
});
const WorkspaceSchema = new mongoose.Schema({
    _id: String, name: String, slug: String, visibility: { type: String, default: 'private' },
    createdBy: String, createdAt: { type: Date, default: Date.now },
});
const MemberSchema = new mongoose.Schema({
    workspaceId: String, userId: String, role: String,
    joinedAt: { type: Date, default: Date.now },
});
MemberSchema.index({ workspaceId: 1, userId: 1 }, { unique: true });

const InviteSchema = new mongoose.Schema({
    _id: String, workspaceId: String, inviteCode: { type: String, unique: true },
    role: String, createdBy: String, acceptedBy: String,
    createdAt: { type: Date, default: Date.now },
});
const TaskSchema = new mongoose.Schema({
    _id: String, workspaceId: String, boardId: String, ticketId: String, title: String,
    description: String, status: String, priority: String, assignedTo: String,
    storyPoints: Number, position: Number, version: { type: Number, default: 1 },
    updatedBy: String, updatedAt: { type: Date, default: Date.now },
});
const MessageSchema = new mongoose.Schema({
    _id: String, workspaceId: String, channel: String, userId: String, userName: String,
    avatar: String, content: String, seq: Number, clientEventId: String,
    createdAt: { type: Date, default: Date.now },
});
const DocSchema = new mongoose.Schema({
    _id: String, workspaceId: { type: String, unique: true }, title: String,
    contentText: String, yjsStateB64: String, version: { type: Number, default: 1 },
    updatedBy: String, updatedAt: { type: Date, default: Date.now },
});
const DocVersionSchema = new mongoose.Schema({
    _id: String, workspaceId: String, version: Number, contentText: String,
    yjsStateB64: String, savedBy: String, savedByName: String,
    createdAt: { type: Date, default: Date.now },
});
const AuditSchema = new mongoose.Schema({
    _id: String, workspaceId: String, actorId: String, actorName: String, action: String,
    targetType: String, targetId: String, metadata: Object,
    createdAt: { type: Date, default: Date.now },
});

function createStore() {
    const users = new Map();
    const usersByEmail = new Map();
    const workspaces = new Map();
    const members = new Map(); // `${wsId}:${userId}` -> role
    const invites = new Map();
    const tasks = new Map();
    const messages = [];
    const docs = new Map(); // wsId -> { id, workspaceId, title, ydoc, version, updatedBy, updatedAt }
    const docVersions = [];
    const auditLogs = [];
    const wsEvents = new Map(); // wsId -> Array<{ seq, eventId, type, actor, payload, ts }>
    const wsSeq = new Map(); // wsId -> number
    const dedupIds = new Map(); // wsId -> Set<string>
    let msgSeq = 0;

    let mongoModels = null;

    function initYDocFromText(text) {
        const ydoc = new Y.Doc();
        ydoc.getText('content').insert(0, text);
        return ydoc;
    }

    function nextSeq(wsId) {
        const s = (wsSeq.get(wsId) || 0) + 1;
        wsSeq.set(wsId, s);
        return s;
    }

    function recordWorkspaceEvent(wsId, type, actor, payload, clientEventId = null) {
        const dedup = dedupIds.get(wsId) || new Set();
        dedupIds.set(wsId, dedup);
        if (clientEventId && dedup.has(clientEventId)) {
            return { duplicated: true, seq: wsSeq.get(wsId) || 0 };
        }
        if (clientEventId) {
            dedup.add(clientEventId);
            if (dedup.size > 500) {
                const first = dedup.values().next().value;
                dedup.delete(first);
            }
        }
        const seq = nextSeq(wsId);
        const evt = {
            seq,
            eventId: clientEventId || `evt-${crypto.randomUUID().slice(0, 10)}`,
            type,
            actor,
            payload,
            ts: Date.now(),
        };
        const list = wsEvents.get(wsId) || [];
        list.push(evt);
        if (list.length > 500) list.shift();
        wsEvents.set(wsId, list);
        return { duplicated: false, event: evt };
    }

    function addAudit(workspaceId, actorId, actorName, action, targetType, targetId, metadata = {}) {
        const entry = {
            id: `aud-${crypto.randomUUID().slice(0, 10)}`,
            workspaceId, actorId, actorName, action, targetType, targetId, metadata,
            createdAt: new Date().toISOString(),
        };
        auditLogs.unshift(entry);
        if (auditLogs.length > 400) auditLogs.pop();
        if (mongoModels) {
            mongoModels.Audit.create({ _id: entry.id, ...entry }).catch(() => {});
        }
        return entry;
    }

    function seed() {
        users.set('usr-demo', { id: 'usr-demo', name: 'Portfolio Demo Reviewer', email: 'demo@shreeharsha.online', avatar: 'https://api.dicebear.com/7.x/identicon/svg?seed=demo' });
        usersByEmail.set('demo@shreeharsha.online', 'usr-demo');
        workspaces.set('ws-core', { id: 'ws-core', name: 'Core Sprint Workspace', slug: 'ws-core', visibility: 'public_demo', createdBy: 'usr-demo' });
        members.set('ws-core:usr-demo', 'MEMBER');

        if (!docs.has('ws-core')) {
            docs.set('ws-core', {
                id: 'doc-core',
                workspaceId: 'ws-core',
                title: 'Sprint Architecture Spec',
                ydoc: initYDocFromText(DEFAULT_DOC_TEXT),
                version: 1,
                updatedBy: 'usr-demo',
                updatedAt: new Date().toISOString(),
            });
        }

        const sampleTasks = [
            { id: 'tsk-4201', workspaceId: 'ws-core', boardId: 'bd-sprint-42', ticketId: 'ENG-4201', title: 'Add Yjs CRDT state vector sync over WebSockets', description: 'Converge offline document edits cleanly upon reconnect.', status: 'IN_PROGRESS', priority: 'HIGH', assignedTo: 'Portfolio Demo Reviewer', storyPoints: 5, position: 1, version: 1 },
            { id: 'tsk-4202', workspaceId: 'ws-core', boardId: 'bd-sprint-42', ticketId: 'ENG-4202', title: 'Enforce optimistic task locking with HTTP 409', description: 'Reject stale concurrent board moves without silent overwrites.', status: 'TODO', priority: 'URGENT', assignedTo: 'Portfolio Demo Reviewer', storyPoints: 3, position: 2, version: 1 },
        ];
        for (const t of sampleTasks) tasks.set(t.id, { ...t, updatedAt: new Date().toISOString() });
    }

    seed();

    async function connectMongo(uri) {
        if (!uri) return false;
        await mongoose.connect(uri);
        mongoModels = {
            User: mongoose.model('User', UserSchema),
            Workspace: mongoose.model('Workspace', WorkspaceSchema),
            Member: mongoose.model('Member', MemberSchema),
            Invite: mongoose.model('Invite', InviteSchema),
            Task: mongoose.model('Task', TaskSchema),
            Message: mongoose.model('Message', MessageSchema),
            Doc: mongoose.model('CollabDoc', DocSchema),
            DocVersion: mongoose.model('DocVersion', DocVersionSchema),
            Audit: mongoose.model('AuditLog', AuditSchema),
        };
        return true;
    }

    return {
        connectMongo,
        isMongoActive: () => Boolean(mongoModels),
        getUserById: id => users.get(id) || null,
        getUserByEmail: email => {
            const id = usersByEmail.get(String(email).toLowerCase());
            return id ? users.get(id) : null;
        },
        createUser: ({ id, name, email, passwordHash }) => {
            const cleanEmail = String(email).trim().toLowerCase();
            if (usersByEmail.has(cleanEmail)) return null;
            const user = {
                id: id || `usr-${crypto.randomUUID().slice(0, 10)}`,
                name,
                email: cleanEmail,
                passwordHash,
                avatar: `https://api.dicebear.com/7.x/identicon/svg?seed=${encodeURIComponent(name)}`,
            };
            users.set(user.id, user);
            usersByEmail.set(cleanEmail, user.id);
            members.set(`ws-core:${user.id}`, 'MEMBER');
            if (mongoModels) mongoModels.User.create({ _id: user.id, ...user }).catch(() => {});
            return user;
        },
        getMemberRole: (wsId, userId) => members.get(`${wsId}:${userId}`) || null,
        getWorkspace: wsId => workspaces.get(wsId) || null,
        listWorkspacesForUser: userId => {
            const list = [];
            for (const ws of workspaces.values()) {
                const role = userId ? members.get(`${ws.id}:${userId}`) : (ws.visibility === 'public_demo' ? 'VIEWER' : null);
                if (role) list.push({ ...ws, role });
            }
            return list;
        },
        createWorkspace: ({ name, ownerId }) => {
            const id = `ws-${crypto.randomUUID().slice(0, 8)}`;
            const ws = { id, name, slug: id, visibility: 'private', createdBy: ownerId };
            workspaces.set(id, ws);
            members.set(`${id}:${ownerId}`, 'OWNER');
            docs.set(id, { id: `doc-${id}`, workspaceId: id, title: `${name} Spec`, ydoc: initYDocFromText(`# ${name}\n`), version: 1, updatedBy: ownerId, updatedAt: new Date().toISOString() });
            return { ...ws, role: 'OWNER' };
        },
        createInvite: ({ workspaceId, role, createdBy }) => {
            const code = `inv-${crypto.randomUUID().slice(0, 10)}`;
            const inv = { id: code, workspaceId, inviteCode: code, role, createdBy, acceptedBy: null, createdAt: new Date().toISOString() };
            invites.set(code, inv);
            return inv;
        },
        acceptInvite: (inviteCode, userId) => {
            const inv = invites.get(inviteCode);
            if (!inv || inv.acceptedBy) return null;
            inv.acceptedBy = userId;
            members.set(`${inv.workspaceId}:${userId}`, inv.role);
            return inv;
        },
        listTasks: (boardId = 'bd-sprint-42', wsId = 'ws-core') => {
            return Array.from(tasks.values()).filter(t => t.boardId === boardId || t.workspaceId === wsId);
        },
        getTask: taskId => tasks.get(taskId) || null,
        createTask: ({ workspaceId = 'ws-core', boardId = 'bd-sprint-42', title, description = '', status = 'TODO', priority = 'MEDIUM', assignedTo, storyPoints = 3 }) => {
            const id = `tsk-${crypto.randomUUID().slice(0, 8)}`;
            const t = {
                id, workspaceId, boardId,
                ticketId: `ENG-${Math.floor(4300 + Math.random() * 600)}`,
                title, description, status, priority, assignedTo, storyPoints,
                position: tasks.size + 1, version: 1, updatedAt: new Date().toISOString(),
            };
            tasks.set(id, t);
            return t;
        },
        updateTaskStatusOcc: ({ taskId, status, expectedVersion, actorId }) => {
            const t = tasks.get(taskId);
            if (!t) return { notFound: true };
            if (expectedVersion != null && Number(t.version) !== Number(expectedVersion)) {
                return { conflict: true, currentTask: t };
            }
            const fromStatus = t.status;
            t.status = status;
            t.version = Number(t.version) + 1;
            t.updatedBy = actorId;
            t.updatedAt = new Date().toISOString();
            return { updated: t, fromStatus };
        },
        addMessage: ({ workspaceId = 'ws-core', channel = 'architecture', userId, userName, avatar, content, clientEventId }) => {
            msgSeq += 1;
            const msg = {
                id: `msg-${crypto.randomUUID().slice(0, 8)}`,
                workspaceId, channel, userId, userName, avatar, content,
                seq: msgSeq, clientEventId: clientEventId || null,
                createdAt: new Date().toISOString(),
            };
            messages.push(msg);
            return msg;
        },
        listMessagesCursor: ({ workspaceId = 'ws-core', channel = 'architecture', beforeSeq = null, limit = 20 }) => {
            let rows = messages.filter(m => m.workspaceId === workspaceId && m.channel === channel);
            if (beforeSeq != null) rows = rows.filter(m => m.seq < Number(beforeSeq));
            const sortedDesc = [...rows].sort((a, b) => b.seq - a.seq);
            const slice = sortedDesc.slice(0, limit);
            const hasMore = sortedDesc.length > limit;
            const ordered = slice.reverse();
            const nextCursor = hasMore && ordered.length ? ordered[0].seq : null;
            return { messages: ordered, nextCursor };
        },
        getOrCreateDoc: wsId => {
            if (!docs.has(wsId)) {
                docs.set(wsId, { id: `doc-${wsId}`, workspaceId: wsId, title: 'Shared CRDT Document', ydoc: initYDocFromText(DEFAULT_DOC_TEXT), version: 1, updatedBy: 'system', updatedAt: new Date().toISOString() });
            }
            return docs.get(wsId);
        },
        applyYjsUpdate: (wsId, updateB64, actorId) => {
            const doc = docs.get(wsId);
            if (!doc) return null;
            const bytes = Uint8Array.from(Buffer.from(updateB64, 'base64'));
            Y.applyUpdate(doc.ydoc, bytes, 'remote');
            doc.version += 1;
            doc.updatedBy = actorId;
            doc.updatedAt = new Date().toISOString();
            return {
                version: doc.version,
                contentText: doc.ydoc.getText('content').toString(),
                stateB64: Buffer.from(Y.encodeStateAsUpdate(doc.ydoc)).toString('base64'),
            };
        },
        saveDocSnapshot: (wsId, actor) => {
            const doc = docs.get(wsId);
            if (!doc) return null;
            const snap = {
                id: `dv-${crypto.randomUUID().slice(0, 8)}`,
                workspaceId: wsId,
                version: doc.version,
                contentText: doc.ydoc.getText('content').toString(),
                yjsStateB64: Buffer.from(Y.encodeStateAsUpdate(doc.ydoc)).toString('base64'),
                savedBy: actor.id,
                savedByName: actor.name,
                createdAt: new Date().toISOString(),
            };
            docVersions.unshift(snap);
            return snap;
        },
        listDocVersions: wsId => docVersions.filter(v => v.workspaceId === wsId).slice(0, 20),
        recordWorkspaceEvent,
        getMissedEvents: (wsId, lastSeq) => (wsEvents.get(wsId) || []).filter(e => e.seq > Number(lastSeq || 0)),
        getCurrentSeq: wsId => wsSeq.get(wsId) || 0,
        addAudit,
        listAuditLogs: wsId => auditLogs.filter(a => a.workspaceId === wsId).slice(0, 50),
    };
}

module.exports = { createStore };
