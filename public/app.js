import * as Y from './vendor/yjs.mjs';

function escapeText(value) {
    const span = document.createElement('span');
    span.textContent = value ?? '';
    return span.innerHTML.replaceAll('"', '&quot;');
}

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

let authToken = localStorage.getItem('sync_jwt') || null;
let currentUser = null;
let currentRole = 'VIEWER';
let currentWorkspaceId = 'ws-core';
let currentBoardId = 'bd-sprint-42';
let workspaces = [];
let tasks = [];
let messages = [];
let nextMsgCursor = null;
let taskFilter = 'ALL';
let isOfflineSimulated = false;
let ws = null;
let heartbeatTimer = null;
let lastSeq = Number(localStorage.getItem('sync_last_seq_ws-core') || 0);
let offlineQueue = JSON.parse(localStorage.getItem('sync_offline_ops') || '[]');
let measuredClientRtts = [];

let ydoc = new Y.Doc();
let docVersion = 1;
let applyingRemoteYjs = false;
const remoteCursorsMap = new Map();

function authHeaders(extra = {}) {
    return authToken ? { ...extra, Authorization: `Bearer ${authToken}` } : extra;
}

function updateOfflineBadge() {
    const badge = document.getElementById('offlineQueueBadge');
    if (offlineQueue.length > 0) {
        badge.textContent = `${offlineQueue.length} buffered offline ops awaiting reconnect`;
        badge.classList.remove('hidden');
    } else {
        badge.classList.add('hidden');
    }
    localStorage.setItem('sync_offline_ops', JSON.stringify(offlineQueue));
}

function renderAuthStatus() {
    const badge = document.getElementById('authStatusBadge');
    const logoutBtn = document.getElementById('logoutBtn');
    const openBtn = document.getElementById('openAuthModalBtn');
    const editor = document.getElementById('collabDocEditor');
    const assignee = document.getElementById('taskAssigneeInput');
    if (currentUser) {
        badge.textContent = `${currentUser.name} [${currentRole}]`;
        badge.className = 'chip bg-[#c8f07a]/15 text-[#c8f07a] border border-[#c8f07a]/40';
        logoutBtn.classList.remove('hidden');
        openBtn.textContent = 'Switch User';
        editor.readOnly = currentRole === 'VIEWER';
        if (assignee && !assignee.value) assignee.value = currentUser.name;
    } else {
        badge.textContent = 'Guest (Sign in or Demo Session)';
        badge.className = 'chip bg-white/10 text-[#8e8e96]';
        logoutBtn.classList.add('hidden');
        openBtn.textContent = 'Sign In';
        editor.readOnly = true;
    }
}

async function restoreSession() {
    if (!authToken) { renderAuthStatus(); return; }
    try {
        const res = await fetch(`/api/auth/me?workspaceId=${encodeURIComponent(currentWorkspaceId)}`, { headers: authHeaders() });
        if (!res.ok) throw new Error();
        const data = await res.json();
        currentUser = data.user;
        currentRole = data.workspaceRole || 'VIEWER';
    } catch {
        authToken = null;
        currentUser = null;
        localStorage.removeItem('sync_jwt');
    }
    renderAuthStatus();
}

async function startDemoSession() {
    const res = await fetch('/api/auth/demo', { method: 'POST' });
    const data = await res.json();
    if (res.ok && data.access_token) {
        authToken = data.access_token;
        currentUser = data.user;
        currentRole = 'MEMBER';
        localStorage.setItem('sync_jwt', authToken);
        renderAuthStatus();
        await loadAllWorkspaceData();
        connectWebSocket();
    }
}

async function fetchWorkspacesAndBoards() {
    const res = await fetch('/api/workspaces', { headers: authHeaders() });
    const data = await res.json();
    if (data.success) {
        workspaces = data.workspaces || [];
        const sel = document.getElementById('workspaceSelect');
        sel.innerHTML = workspaces.map(w =>
            `<option value="${escapeText(w.id)}" ${w.id === currentWorkspaceId ? 'selected' : ''}>${escapeText(w.name)} (${escapeText(w.role)})</option>`
        ).join('');
        const activeWs = workspaces.find(w => w.id === currentWorkspaceId);
        if (activeWs && currentUser) currentRole = activeWs.role || currentRole;
        renderAuthStatus();
    }
    const bRes = await fetch(`/api/boards?workspaceId=${encodeURIComponent(currentWorkspaceId)}`, { headers: authHeaders() });
    const bData = await bRes.json();
    if (bData.success && bData.boards?.length) {
        currentBoardId = bData.boards[0].id;
    }
}

async function fetchTasks() {
    const res = await fetch(`/api/tasks?boardId=${encodeURIComponent(currentBoardId)}`, { headers: authHeaders() });
    const data = await res.json();
    if (data.success) {
        tasks = data.tasks || [];
        renderTasks();
    }
}

function renderTasks() {
    const columns = ['TODO', 'IN_PROGRESS', 'REVIEW', 'DONE'];
    const priorityChips = { URGENT: 'chip-pink', HIGH: 'chip-tangerine', MEDIUM: 'chip-lavender', LOW: 'chip-sky' };
    let filtered = tasks;
    if (taskFilter === 'MY' && currentUser) {
        filtered = tasks.filter(t => (t.assigned_to || '').toLowerCase() === currentUser.name.toLowerCase());
    } else if (taskFilter === 'HIGH') {
        filtered = tasks.filter(t => t.priority === 'URGENT' || t.priority === 'HIGH');
    }
    const q = document.getElementById('listQuery').value.trim().toLowerCase();
    filtered = filtered.filter(t => [t.ticket_id, t.title, t.assigned_to].some(v => String(v ?? '').toLowerCase().includes(q)));
    document.getElementById('matchCount').textContent = `${filtered.length} of ${tasks.length} tasks`;

    const prevMap = { IN_PROGRESS: 'TODO', REVIEW: 'IN_PROGRESS', DONE: 'REVIEW' };
    const nextMap = { TODO: 'IN_PROGRESS', IN_PROGRESS: 'REVIEW', REVIEW: 'DONE' };

    columns.forEach(col => {
        const colTasks = filtered.filter(t => t.status === col);
        document.getElementById(`count-${col}`).innerText = colTasks.length;
        const container = document.getElementById(`col-${col}`);
        if (!colTasks.length) {
            container.innerHTML = `<div class="text-center py-10 text-[#8e8e96] font-mono text-xs border border-dashed border-white/10 rounded-2xl">Empty</div>`;
            return;
        }
        container.innerHTML = colTasks.map(t => `
            <div class="card-task p-5 space-y-3">
                <div class="flex items-center justify-between font-mono text-xs">
                    <span class="text-white font-bold">${escapeText(t.ticket_id)} <span class="text-[#8e8e96]">v${t.version || 1}</span></span>
                    <span class="chip ${priorityChips[t.priority] || 'chip-lavender'}">${escapeText(t.priority)}</span>
                </div>
                <button class="record-link" type="button" data-record="${escapeText(t.id)}" data-name="${escapeText(t.title)}">View activity</button>
                <h4 class="font-extrabold text-base text-white leading-snug tracking-tight">${escapeText(t.title)}</h4>
                ${t.description ? `<p class="text-sm text-[#8e8e96] leading-relaxed">${escapeText(t.description)}</p>` : ''}
                <div class="flex items-center justify-between pt-3 border-t border-white/10 text-xs font-mono">
                    <span class="font-medium text-[#f4f2ec]">${escapeText(t.assigned_to || 'Unassigned')}</span>
                    <div class="flex items-center space-x-1.5">
                        ${prevMap[col] ? `<button type="button" data-move-task="${escapeText(t.id)}" data-next-status="${prevMap[col]}" data-version="${t.version || 1}" class="px-2.5 py-1 bg-[#27272e] hover:bg-white/20 text-[#f4f2ec] rounded-lg border border-white/10 cursor-pointer">&larr;</button>` : ''}
                        ${nextMap[col] ? `<button type="button" data-move-task="${escapeText(t.id)}" data-next-status="${nextMap[col]}" data-version="${t.version || 1}" class="px-2.5 py-1 bg-[#27272e] hover:bg-[#c8f07a] hover:text-[#0a0a0c] text-[#f4f2ec] rounded-lg border border-white/10 font-bold cursor-pointer">&rarr;</button>` : ''}
                    </div>
                </div>
            </div>
        `).join('');
    });
}

document.getElementById('listQuery').addEventListener('input', renderTasks);
document.getElementById('taskFilterButtons').addEventListener('click', e => {
    const btn = e.target.closest('[data-filter]');
    if (!btn) return;
    taskFilter = btn.dataset.filter;
    document.querySelectorAll('.task-filter-btn').forEach(b => {
        const active = b.dataset.filter === taskFilter;
        b.setAttribute('aria-pressed', String(active));
        b.className = active ? 'task-filter-btn active chip chip-lime cursor-pointer' : 'task-filter-btn chip bg-white/10 text-white cursor-pointer';
    });
    renderTasks();
});

// Safe delegated listener for task moves (Zero inline onclick XSS!)
document.getElementById('board').addEventListener('click', async e => {
    const btn = e.target.closest('[data-move-task]');
    if (!btn) return;
    const taskId = btn.dataset.moveTask;
    const status = btn.dataset.nextStatus;
    const expectedVersion = Number(btn.dataset.version || 1);

    if (isOfflineSimulated || !ws || ws.readyState !== WebSocket.OPEN) {
        if (!authToken) { alert('Sign in or click Demo Session first.'); return; }
        if (isOfflineSimulated) {
            offlineQueue.push({ type: 'task:move', taskId, status, expectedVersion, clientEventId: `off-${crypto.randomUUID().slice(0, 8)}` });
            updateOfflineBadge();
            return;
        }
        const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/status`, {
            method: 'PUT',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ status, expectedVersion }),
        });
        if (res.status === 409) {
            const c = await res.json();
            showConflictBanner(`OCC Conflict on ${c.currentTask?.ticket_id}: refreshed to server v${c.currentTask?.version}`);
        }
        await fetchTasks();
        return;
    }

    ws.send(JSON.stringify({
        type: 'task:move',
        taskId,
        status,
        expectedVersion,
        clientEventId: `mv-${crypto.randomUUID().slice(0, 10)}`,
        clientTs: Date.now(),
    }));
});

function showConflictBanner(msg) {
    const el = document.getElementById('conflictAlert');
    el.textContent = msg;
    el.classList.remove('hidden');
    setTimeout(() => el.classList.add('hidden'), 6000);
}

// -------- MESSAGES (CURSOR PAGINATION) --------
async function fetchMessages(beforeSeq = null) {
    const qs = new URLSearchParams({ workspaceId: currentWorkspaceId, channel: 'architecture', limit: '20' });
    if (beforeSeq) qs.set('beforeSeq', String(beforeSeq));
    const res = await fetch(`/api/messages?${qs}`, { headers: authHeaders() });
    const data = await res.json();
    if (data.success) {
        if (beforeSeq) {
            messages = [...(data.messages || []), ...messages];
        } else {
            messages = data.messages || [];
        }
        nextMsgCursor = data.nextCursor;
        document.getElementById('loadOlderMsgsBtn').classList.toggle('hidden', !nextMsgCursor);
        renderMessages();
    }
}

function renderMessages() {
    const container = document.getElementById('chatMessages');
    if (!messages.length) {
        container.innerHTML = `<div class="text-center py-6 text-[#8e8e96] font-mono text-xs">No messages yet.</div>`;
        return;
    }
    container.innerHTML = messages.map(m => `
        <div class="space-y-1">
            <div class="flex items-center space-x-2 font-mono text-xs">
                <span class="font-bold text-[#c8f07a]">${escapeText(m.user_name)}</span>
                <span class="text-[#8e8e96] text-[10px]">seq #${m.seq || '-'} · ${new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
            </div>
            <div class="text-[#f4f2ec] text-sm bg-[#1a1a1f] p-3 rounded-2xl border border-white/10 font-sans">${escapeText(m.content)}</div>
        </div>
    `).join('');
    container.scrollTop = container.scrollHeight;
}

document.getElementById('loadOlderMsgsBtn').onclick = () => {
    if (nextMsgCursor) fetchMessages(nextMsgCursor);
};

let typingTimeout = null;
document.getElementById('chatInput').addEventListener('input', () => {
    if (ws && ws.readyState === WebSocket.OPEN && !isOfflineSimulated) {
        ws.send(JSON.stringify({ type: 'chat:typing', isTyping: true }));
        clearTimeout(typingTimeout);
        typingTimeout = setTimeout(() => {
            if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'chat:typing', isTyping: false }));
        }, 1200);
    }
});

document.getElementById('chatForm').addEventListener('submit', async e => {
    e.preventDefault();
    if (!authToken) { alert('Sign in or click Demo Session to message.'); return; }
    const input = document.getElementById('chatInput');
    const content = input.value.trim();
    if (!content) return;
    if (ws && ws.readyState === WebSocket.OPEN && !isOfflineSimulated) {
        ws.send(JSON.stringify({
            type: 'chat:message',
            channel: 'architecture',
            content,
            clientEventId: `msg-${crypto.randomUUID().slice(0, 10)}`,
            clientTs: Date.now(),
        }));
        input.value = '';
        return;
    }
    const res = await fetch('/api/messages', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ workspaceId: currentWorkspaceId, channel: 'architecture', content }),
    });
    if (res.ok) {
        input.value = '';
        await fetchMessages();
    }
});

// -------- YJS COLLABORATIVE CRDT EDITOR + OFFLINE SYNC --------
async function loadCrdtDoc() {
    const res = await fetch(`/api/doc?workspaceId=${encodeURIComponent(currentWorkspaceId)}`, { headers: authHeaders() });
    const data = await res.json();
    if (data.success && data.doc) {
        const offlineSaved = localStorage.getItem(`sync_yjs_${currentWorkspaceId}`);
        ydoc = new Y.Doc();
        Y.applyUpdate(ydoc, b64ToU8(data.doc.stateB64));
        if (offlineSaved) {
            Y.applyUpdate(ydoc, b64ToU8(offlineSaved));
        }
        docVersion = data.doc.version || 1;
        document.getElementById('docVersionBadge').textContent = `CRDT v${docVersion}`;
        const editor = document.getElementById('collabDocEditor');
        applyingRemoteYjs = true;
        editor.value = ydoc.getText('content').toString();
        applyingRemoteYjs = false;

        ydoc.on('update', (update, origin) => {
            localStorage.setItem(`sync_yjs_${currentWorkspaceId}`, u8ToB64(Y.encodeStateAsUpdate(ydoc)));
            if (origin === 'local') {
                if (ws && ws.readyState === WebSocket.OPEN && !isOfflineSimulated) {
                    ws.send(JSON.stringify({
                        type: 'doc:update',
                        updateB64: u8ToB64(update),
                        clientEventId: `doc-${crypto.randomUUID().slice(0, 10)}`,
                    }));
                }
            }
        });

        renderDocVersions(data.versions || []);
    }
}

function renderDocVersions(versions) {
    const el = document.getElementById('docVersionsList');
    el.innerHTML = versions.length ? versions.map(v => `
        <div class="p-3 rounded-xl bg-[#1a1a1f] border border-white/10">
            <div class="flex justify-between text-[#c8f07a] font-bold"><span>v${v.version}</span><span>${escapeText(v.saved_by_name)}</span></div>
            <div class="text-[#8e8e96] mt-1 truncate">${escapeText((v.content_text || '').slice(0, 75))}</div>
        </div>
    `).join('') : '<div class="text-[#8e8e96]">No snapshots saved yet.</div>';
}

const docEditor = document.getElementById('collabDocEditor');
docEditor.addEventListener('input', () => {
    if (applyingRemoteYjs || docEditor.readOnly) return;
    const ytext = ydoc.getText('content');
    const prev = ytext.toString();
    const next = docEditor.value;
    if (prev === next) return;

    ydoc.transact(() => {
        let start = 0;
        while (start < prev.length && start < next.length && prev[start] === next[start]) start++;
        let endPrev = prev.length;
        let endNext = next.length;
        while (endPrev > start && endNext > start && prev[endPrev - 1] === next[endNext - 1]) {
            endPrev--;
            endNext--;
        }
        if (endPrev > start) ytext.delete(start, endPrev - start);
        if (endNext > start) ytext.insert(start, next.slice(start, endNext));
    }, 'local');

    if (ws && ws.readyState === WebSocket.OPEN && !isOfflineSimulated) {
        ws.send(JSON.stringify({ type: 'doc:awareness', cursor: { pos: docEditor.selectionStart } }));
    }
});

document.getElementById('saveSnapshotBtn').onclick = async () => {
    if (!authToken) { alert('Sign in first.'); return; }
    const res = await fetch('/api/doc/snapshot', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ workspaceId: currentWorkspaceId }),
    });
    if (res.ok) await loadCrdtDoc();
};
document.getElementById('refreshDocBtn').onclick = loadCrdtDoc;

function renderPresence(users = []) {
    const el = document.getElementById('presenceList');
    el.innerHTML = users.length ? users.map(u =>
        `<span class="chip bg-[#1a1a1f] border border-white/15 text-white">${escapeText(u.user_name || u.name)} <span class="text-[#c8f07a]">(${escapeText(u.role)})</span></span>`
    ).join('') : '<span class="text-[#8e8e96]">No active WebSocket clients connected.</span>';
}

function renderRemoteCursors() {
    const el = document.getElementById('remoteCursors');
    el.innerHTML = Array.from(remoteCursorsMap.values()).map(c =>
        `<span class="chip bg-[#c8f07a]/15 text-[#c8f07a] border border-[#c8f07a]/30">${escapeText(c.name)} @ char ${c.cursor?.pos ?? 0}</span>`
    ).join('');
}

// -------- REAL NATIVE WEBSOCKET TO DURABLE OBJECT --------
function setWsBadge(text, cls) {
    const el = document.getElementById('wsConnBadge');
    el.textContent = text;
    el.className = `chip ${cls}`;
}

function connectWebSocket() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (ws) { try { ws.close(); } catch {} ws = null; }
    if (!authToken || isOfflineSimulated) {
        setWsBadge(isOfflineSimulated ? 'OFFLINE (SIMULATED)' : 'OFFLINE', 'bg-amber-500/20 text-amber-300');
        return;
    }

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${location.host}/api/ws?workspaceId=${encodeURIComponent(currentWorkspaceId)}&token=${encodeURIComponent(authToken)}`;
    setWsBadge('CONNECTING…', 'bg-white/10 text-white');
    ws = new WebSocket(wsUrl);

    ws.onopen = () => {
        setWsBadge('LIVE DO WEBSOCKET', 'chip-lime');
        // Send reconnect missed-event catchup
        ws.send(JSON.stringify({ type: 'sync:resume', lastSeq }));
        // Merge buffered offline CRDT state immediately on reconnect
        const offState = localStorage.getItem(`sync_yjs_${currentWorkspaceId}`);
        if (offState) {
            ws.send(JSON.stringify({ type: 'doc:update', updateB64: offState, clientEventId: `rec-${crypto.randomUUID().slice(0, 8)}` }));
        }
        // Flush buffered offline task updates
        while (offlineQueue.length > 0) {
            const op = offlineQueue.shift();
            ws.send(JSON.stringify(op));
        }
        updateOfflineBadge();

        heartbeatTimer = setInterval(() => {
            if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'presence:heartbeat', clientTs: Date.now() }));
            }
        }, 12000);
    };

    ws.onmessage = ev => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.clientTs && msg.emittedAt) {
            measuredClientRtts.push(Math.max(1, Date.now() - msg.clientTs));
            if (measuredClientRtts.length > 50) measuredClientRtts.shift();
        }
        if (msg.seq) {
            lastSeq = Math.max(lastSeq, msg.seq);
            localStorage.setItem(`sync_last_seq_${currentWorkspaceId}`, String(lastSeq));
        }
        if (msg.type === 'sync:hello') {
            renderPresence(msg.presence || []);
            if (msg.docStateB64) {
                applyingRemoteYjs = true;
                Y.applyUpdate(ydoc, b64ToU8(msg.docStateB64));
                docEditor.value = ydoc.getText('content').toString();
                applyingRemoteYjs = false;
                docVersion = msg.docVersion || docVersion;
                document.getElementById('docVersionBadge').textContent = `CRDT v${docVersion}`;
            }
        } else if (msg.type === 'presence:update') {
            renderPresence(msg.users || []);
        } else if (msg.type === 'chat:userTyping') {
            document.getElementById('typingIndicator').textContent = msg.isTyping ? `${msg.user.name} is typing…` : '';
        } else if (msg.type === 'chat:received') {
            const row = msg.message || msg.payload;
            if (row && !messages.some(m => m.id === row.id)) {
                messages.push(row);
                renderMessages();
            }
        } else if (msg.type === 'task:created' || msg.type === 'task:moved') {
            fetchTasks();
            fetchTelemetryAndAudit();
        } else if (msg.type === 'task:conflict') {
            showConflictBanner(`Conflict: server holds v${msg.currentTask?.version}; board refreshed.`);
            fetchTasks();
        } else if (msg.type === 'doc:updated') {
            applyingRemoteYjs = true;
            Y.applyUpdate(ydoc, b64ToU8(msg.updateB64));
            const cur = docEditor.selectionStart;
            docEditor.value = ydoc.getText('content').toString();
            try { docEditor.setSelectionRange(cur, cur); } catch {}
            applyingRemoteYjs = false;
            if (msg.docVersion) document.getElementById('docVersionBadge').textContent = `CRDT v${msg.docVersion}`;
        } else if (msg.type === 'doc:awareness') {
            remoteCursorsMap.set(msg.userId, msg);
            renderRemoteCursors();
        } else if (msg.type === 'sync:missed' && msg.events?.length) {
            fetchTasks();
            fetchMessages();
            fetchTelemetryAndAudit();
        } else if (msg.type === 'error:forbidden') {
            showConflictBanner(msg.message || 'Forbidden for your role');
        }
    };

    ws.onclose = () => {
        if (!isOfflineSimulated) {
            setWsBadge('RECONNECTING…', 'bg-amber-500/20 text-amber-300');
            setTimeout(() => { if (!isOfflineSimulated && authToken) connectWebSocket(); }, 2500);
        }
    };
}

// -------- REAL ENGINEERING TELEMETRY & AUDIT LOG --------
async function fetchTelemetryAndAudit() {
    try {
        const [telRes, audRes] = await Promise.all([
            fetch(`/api/telemetry?workspaceId=${encodeURIComponent(currentWorkspaceId)}`, { headers: authHeaders() }),
            fetch(`/api/audit-logs?workspaceId=${encodeURIComponent(currentWorkspaceId)}`, { headers: authHeaders() }),
        ]);
        const tel = await telRes.json();
        const aud = await audRes.json();
        if (tel.success) {
            const cards = [
                { k: 'DO Live Sockets', v: tel.activeSockets ?? 0 },
                { k: 'Event Seq', v: `#${tel.currentSeq ?? 0}` },
                { k: 'DO Broadcast p50 / p95', v: `${tel.broadcastLatencyMs?.p50 || 0} / ${tel.broadcastLatencyMs?.p95 || 0} ms` },
                { k: 'OCC Conflicts Caught', v: tel.conflictsDetected ?? 0 },
                { k: 'Dedup / Replays', v: `${tel.duplicatesSkipped || 0} / ${tel.replaysServed || 0}` },
                { k: 'Yjs CRDT Size', v: `${tel.docStateBytes || 0} B (v${tel.docVersion || 1})` },
            ];
            document.getElementById('telemetryGrid').innerHTML = cards.map(c => `
                <div class="p-3.5 rounded-2xl bg-[#1a1a1f] border border-white/10">
                    <div class="text-[10px] text-[#8e8e96] uppercase">${escapeText(c.k)}</div>
                    <div class="text-sm font-extrabold text-white mt-1">${escapeText(String(c.v))}</div>
                </div>
            `).join('');
            renderPresence(tel.onlineUsers || []);
        }
        if (aud.success) {
            const logs = aud.logs || [];
            document.getElementById('auditLogList').innerHTML = logs.length ? logs.map(l => `
                <div class="p-2.5 rounded-xl bg-[#1a1a1f] border border-white/10 flex justify-between gap-2">
                    <span><strong class="text-[#c8f07a]">${escapeText(l.action)}</strong> by ${escapeText(l.actor_name)} (${escapeText(l.target_type)})</span>
                    <span class="text-[#8e8e96]">${escapeText(l.created_at)}</span>
                </div>
            `).join('') : '<div class="text-[#8e8e96]">No audit events recorded yet.</div>';
        }
    } catch (e) { console.error(e); }
}

async function loadAllWorkspaceData() {
    await fetchWorkspacesAndBoards();
    await Promise.all([fetchTasks(), fetchMessages(), loadCrdtDoc(), fetchTelemetryAndAudit()]);
}

// Button/modal bindings
document.getElementById('demoLoginBtn').onclick = startDemoSession;
document.getElementById('logoutBtn').onclick = () => {
    authToken = null; currentUser = null; currentRole = 'VIEWER';
    localStorage.removeItem('sync_jwt');
    renderAuthStatus();
    if (ws) ws.close();
    loadAllWorkspaceData();
};
document.getElementById('refreshTelemetryBtn').onclick = fetchTelemetryAndAudit;

document.getElementById('workspaceSelect').addEventListener('change', async e => {
    currentWorkspaceId = e.target.value;
    await loadAllWorkspaceData();
    connectWebSocket();
});

document.getElementById('newWsBtn').onclick = async () => {
    if (!authToken) { alert('Sign in first to create a private workspace.'); return; }
    const name = prompt('Enter private workspace name:');
    if (!name || !name.trim()) return;
    const res = await fetch('/api/workspaces', {
        method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ name: name.trim() }),
    });
    const d = await res.json();
    if (res.ok && d.workspace) {
        currentWorkspaceId = d.workspace.id;
        await loadAllWorkspaceData();
        connectWebSocket();
    }
};

document.getElementById('offlineToggleBtn').onclick = () => {
    isOfflineSimulated = !isOfflineSimulated;
    const btn = document.getElementById('offlineToggleBtn');
    btn.textContent = isOfflineSimulated ? 'Go Online & Sync' : 'Simulate Offline';
    if (isOfflineSimulated) {
        if (ws) ws.close();
        setWsBadge('OFFLINE (BUFFERED)', 'bg-amber-500/20 text-amber-300');
    } else {
        connectWebSocket();
    }
};

const authModal = document.getElementById('authModal');
let isRegisterMode = false;
document.getElementById('openAuthModalBtn').onclick = () => authModal.showModal();
document.getElementById('closeAuthModalBtn').onclick = () => authModal.close();
document.getElementById('toggleAuthModeBtn').onclick = () => {
    isRegisterMode = !isRegisterMode;
    document.getElementById('authNameWrap').classList.toggle('hidden', !isRegisterMode);
    document.getElementById('toggleAuthModeBtn').textContent = isRegisterMode ? 'Already registered? Sign In' : 'Need an account? Register';
};
document.getElementById('authForm').addEventListener('submit', async e => {
    e.preventDefault();
    const errEl = document.getElementById('authErrorMsg');
    errEl.classList.add('hidden');
    const endpoint = isRegisterMode ? '/api/auth/register' : '/api/auth/login';
    const payload = { email: document.getElementById('authEmailInput').value.trim(), password: document.getElementById('authPasswordInput').value };
    if (isRegisterMode) payload.name = document.getElementById('authNameInput').value.trim();
    const res = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const data = await res.json();
    if (!res.ok) { errEl.textContent = data.error || 'Failed'; errEl.classList.remove('hidden'); return; }
    authToken = data.access_token;
    currentUser = data.user;
    localStorage.setItem('sync_jwt', authToken);
    authModal.close();
    await loadAllWorkspaceData();
    connectWebSocket();
});

const inviteModal = document.getElementById('inviteModal');
document.getElementById('inviteBtn').onclick = () => inviteModal.showModal();
document.getElementById('closeInviteModalBtn').onclick = () => inviteModal.close();
document.getElementById('createInviteBtn').onclick = async () => {
    const role = document.getElementById('inviteRoleSelect').value;
    const res = await fetch(`/api/workspaces/${encodeURIComponent(currentWorkspaceId)}/invites`, {
        method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ role }),
    });
    const d = await res.json();
    document.getElementById('generatedInviteCode').textContent = res.ok ? `Invite Code (${d.invite.role}): ${d.invite.inviteCode}` : (d.error || 'Invite failed');
};
document.getElementById('acceptInviteForm').addEventListener('submit', async e => {
    e.preventDefault();
    const code = document.getElementById('acceptInviteInput').value.trim();
    const res = await fetch('/api/invites/accept', { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ inviteCode: code }) });
    const d = await res.json();
    document.getElementById('inviteFeedback').textContent = res.ok ? `Joined ${d.workspaceId} as ${d.role}` : (d.error || 'Failed');
    if (res.ok) {
        currentWorkspaceId = d.workspaceId;
        await loadAllWorkspaceData();
        connectWebSocket();
    }
});

const modal = document.getElementById('newTaskModal');
document.getElementById('openNewTaskModalBtn').onclick = () => modal.showModal();
document.getElementById('closeModalBtn').onclick = () => modal.close();
document.getElementById('cancelModalBtn').onclick = () => modal.close();
document.getElementById('createTaskForm').addEventListener('submit', async e => {
    e.preventDefault();
    if (!authToken) { alert('Sign in or click Demo Session first.'); return; }
    const res = await fetch('/api/tasks', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
            boardId: currentBoardId,
            title: document.getElementById('taskTitleInput').value.trim(),
            description: document.getElementById('taskDescInput').value.trim(),
            priority: document.getElementById('taskPriorityInput').value,
            assignedTo: document.getElementById('taskAssigneeInput').value.trim() || currentUser?.name,
        }),
    });
    const data = await res.json();
    if (res.ok && data.success) {
        modal.close();
        e.currentTarget.reset();
        await fetchTasks();
    } else {
        alert(data.error || 'Could not create task');
    }
});

document.addEventListener('DOMContentLoaded', async () => {
    updateOfflineBadge();
    await restoreSession();
    await loadAllWorkspaceData();
    connectWebSocket();
});
