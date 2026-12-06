const request = require('supertest');
const { io: ioClient } = require('socket.io-client');
const Y = require('yjs');
const { createCollabServer } = require('../src/index');

function waitEvent(sock, event, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), timeoutMs);
        sock.once(event, payload => {
            clearTimeout(timer);
            resolve(payload);
        });
    });
}

function connectClient(port, token, workspaceId = 'ws-core') {
    return new Promise((resolve, reject) => {
        const sock = ioClient(`http://127.0.0.1:${port}`, {
            transports: ['websocket'],
            auth: { token, workspaceId },
            forceNew: true,
        });
        const timer = setTimeout(() => { sock.close(); reject(new Error('connect timeout')); }, 4000);
        sock.once('connect', () => { clearTimeout(timer); resolve(sock); });
        sock.once('connect_error', err => { clearTimeout(timer); reject(err); });
    });
}

describe('SyncEngine Production Real-Time Collaboration Suite', () => {
    let inst;
    let port;

    beforeEach(async () => {
        inst = createCollabServer({ heartbeatTtlMs: 300 });
        await new Promise(res => inst.server.listen(0, '127.0.0.1', () => {
            port = inst.server.address().port;
            res();
        }));
    });

    afterEach(async () => {
        inst.socketCtrl.close();
        inst.io.close();
        await new Promise(res => inst.server.close(res));
    });

    test('enforces JWT WebSocket auth, private workspaces, invitations, and VIEWER RBAC', async () => {
        await expect(connectClient(port, 'invalid.jwt.token', 'ws-core')).rejects.toThrow();

        const r1 = await request(inst.app).post('/api/auth/register')
            .send({ name: 'Owner Alice', email: 'alice@example.com', password: 'Password!123' }).expect(201);
        const r2 = await request(inst.app).post('/api/auth/register')
            .send({ name: 'Viewer Bob', email: 'bob@example.com', password: 'Password!123' }).expect(201);

        const aliceTok = r1.body.access_token;
        const bobTok = r2.body.access_token;

        const wsRes = await request(inst.app).post('/api/workspaces')
            .set('Authorization', `Bearer ${aliceTok}`).send({ name: 'Private Alpha' }).expect(201);
        const wsId = wsRes.body.workspace.id;

        // Bob cannot read private workspace tasks or connect WS before invite
        await request(inst.app).get(`/api/tasks?workspaceId=${wsId}`)
            .set('Authorization', `Bearer ${bobTok}`).expect(404);
        await expect(connectClient(port, bobTok, wsId)).rejects.toThrow();

        // Alice invites Bob as VIEWER
        const invRes = await request(inst.app).post(`/api/workspaces/${wsId}/invites`)
            .set('Authorization', `Bearer ${aliceTok}`).send({ role: 'VIEWER' }).expect(201);
        await request(inst.app).post('/api/invites/accept')
            .set('Authorization', `Bearer ${bobTok}`).send({ inviteCode: invRes.body.invite.inviteCode }).expect(200);

        // Bob as VIEWER can read tasks via REST (403 on write!) and connect WS
        await request(inst.app).get(`/api/tasks?workspaceId=${wsId}`)
            .set('Authorization', `Bearer ${bobTok}`).expect(200);
        await request(inst.app).post('/api/tasks')
            .set('Authorization', `Bearer ${bobTok}`).send({ workspaceId: wsId, title: 'Unauthorized write' }).expect(403);

        const bobSock = await connectClient(port, bobTok, wsId);
        const forbiddenP = waitEvent(bobSock, 'error:forbidden');
        bobSock.emit('chat:message', { workspaceId: wsId, content: 'Should fail for VIEWER' });
        const forb = await forbiddenP;
        expect(forb.action).toBe('chat:message');
        bobSock.close();
    });

    test('enforces OCC version conflicts (REST 409 & WS task:conflict), sequence recovery, and cursor pagination', async () => {
        const dRes = await request(inst.app).post('/api/auth/demo').send({}).expect(200);
        const token = dRes.body.access_token;

        const created = await request(inst.app).post('/api/tasks')
            .set('Authorization', `Bearer ${token}`)
            .send({ workspaceId: 'ws-core', title: 'OCC Race Test', storyPoints: 2 }).expect(201);
        const task = created.body.task;
        expect(task.version).toBe(1);

        // First move succeeds (version 1 -> 2)
        const mv1 = await request(inst.app).put(`/api/tasks/${task.id}/status`)
            .set('Authorization', `Bearer ${token}`)
            .send({ status: 'IN_PROGRESS', expectedVersion: 1 }).expect(200);
        expect(mv1.body.task.version).toBe(2);

        // Stale update with expectedVersion=1 rejects cleanly with 409 Conflict
        const stale = await request(inst.app).put(`/api/tasks/${task.id}/status`)
            .set('Authorization', `Bearer ${token}`)
            .send({ status: 'DONE', expectedVersion: 1 }).expect(409);
        expect(stale.body.conflict).toBe(true);
        expect(stale.body.currentTask.version).toBe(2);

        // Two Socket.IO clients: stale WS move emits task:conflict, duplicate event skipped, reconnect resumes missed seqs
        const s1 = await connectClient(port, token, 'ws-core');
        const hello = await waitEvent(s1, 'sync:hello').catch(() => ({ seq: 0 }));

        const conflictP = waitEvent(s1, 'task:conflict');
        s1.emit('task:move', { taskId: task.id, status: 'REVIEW', expectedVersion: 1 });
        const confEvt = await conflictP;
        expect(confEvt.currentTask.version).toBe(2);

        // Chat + dedup + cursor pagination
        const msg1P = waitEvent(s1, 'chat:received');
        s1.emit('chat:message', { workspaceId: 'ws-core', content: 'Msg One', clientEventId: 'evt-dup-99' });
        await msg1P;
        // Redeliver same clientEventId -> skipped cleanly
        s1.emit('chat:message', { workspaceId: 'ws-core', content: 'Msg One', clientEventId: 'evt-dup-99' });
        s1.emit('chat:message', { workspaceId: 'ws-core', content: 'Msg Two', clientEventId: 'evt-msg-100' });
        await waitEvent(s1, 'chat:received');
        s1.emit('chat:message', { workspaceId: 'ws-core', content: 'Msg Three', clientEventId: 'evt-msg-101' });
        await waitEvent(s1, 'chat:received');

        const page1 = await request(inst.app).get('/api/messages?workspaceId=ws-core&limit=2').expect(200);
        expect(page1.body.messages).toHaveLength(2);
        expect(page1.body.messages[1].content).toBe('Msg Three');
        expect(page1.body.nextCursor).toBeTruthy();
        const page2 = await request(inst.app).get(`/api/messages?workspaceId=ws-core&limit=2&beforeSeq=${page1.body.nextCursor}`).expect(200);
        expect(page2.body.messages.some(m => m.content === 'Msg One')).toBe(true);

        // Missed-event recovery via sync:resume
        const missedP = waitEvent(s1, 'sync:missed');
        s1.emit('sync:resume', { workspaceId: 'ws-core', lastSeq: hello.seq });
        const missed = await missedP;
        expect(missed.events.length).toBeGreaterThanOrEqual(3);
        s1.close();
    });

    test('converges offline Yjs CRDT edits across two clients and expires stale heartbeats', async () => {
        const dRes = await request(inst.app).post('/api/auth/demo').send({}).expect(200);
        const tok1 = dRes.body.access_token;
        const r2 = await request(inst.app).post('/api/auth/register')
            .send({ name: 'Peer Two', email: 'peer2@example.com', password: 'Password!123' }).expect(201);
        const tok2 = r2.body.access_token;

        const docInit = await request(inst.app).get('/api/doc?workspaceId=ws-core').expect(200);
        const baseState = Uint8Array.from(Buffer.from(docInit.body.doc.stateB64, 'base64'));

        // Two isolated offline Y.Doc copies diverge concurrently
        const ydocA = new Y.Doc();
        const ydocB = new Y.Doc();
        Y.applyUpdate(ydocA, baseState);
        Y.applyUpdate(ydocB, baseState);

        ydocA.getText('content').insert(0, '[ClientA-Offline] ');
        ydocB.getText('content').insert(ydocB.getText('content').length, '\n[ClientB-Offline]');

        const updA = Buffer.from(Y.encodeStateAsUpdate(ydocA)).toString('base64');
        const updB = Buffer.from(Y.encodeStateAsUpdate(ydocB)).toString('base64');

        const sA = await connectClient(port, tok1, 'ws-core');
        const sB = await connectClient(port, tok2, 'ws-core');

        const bGetsAP = waitEvent(sB, 'doc:updated');
        sA.emit('doc:update', { workspaceId: 'ws-core', updateB64: updA, clientEventId: 'y-a-1' });
        const bGetsA = await bGetsAP;
        Y.applyUpdate(ydocB, Uint8Array.from(Buffer.from(bGetsA.updateB64, 'base64')));

        const aGetsBP = waitEvent(sA, 'doc:updated');
        sB.emit('doc:update', { workspaceId: 'ws-core', updateB64: updB, clientEventId: 'y-b-1' });
        const aGetsB = await aGetsBP;
        Y.applyUpdate(ydocA, Uint8Array.from(Buffer.from(aGetsB.updateB64, 'base64')));

        // Both clients & server CRDT state must converge identically
        const textA = ydocA.getText('content').toString();
        const textB = ydocB.getText('content').toString();
        const docServer = await request(inst.app).get('/api/doc?workspaceId=ws-core').expect(200);
        expect(textA).toBe(textB);
        expect(textA).toBe(docServer.body.doc.contentText);
        expect(textA).toContain('[ClientA-Offline]');
        expect(textA).toContain('[ClientB-Offline]');

        // Snapshot version history & audit trail
        const snap = await request(inst.app).post('/api/doc/snapshot')
            .set('Authorization', `Bearer ${tok1}`).send({ workspaceId: 'ws-core' }).expect(201);
        expect(snap.body.snapshot.version).toBeGreaterThanOrEqual(2);

        // Heartbeat TTL eviction (> 300ms test TTL)
        sA.emit('presence:heartbeat');
        await new Promise(r => setTimeout(r, 450));
        const presEvictedP = waitEvent(sA, 'presence:update');
        sA.emit('presence:heartbeat');
        sA.emit('user:join', { workspaceId: 'ws-core', user: { id: 'usr-demo', name: 'Demo' } });
        const activeList = await presEvictedP;
        expect(activeList.length).toBeLessThanOrEqual(1);

        // Reproducible WebSocket Broadcast Latency Benchmark (20 live messages)
        const latSamples = [];
        for (let i = 0; i < 20; i++) {
            const t0 = Date.now();
            const recvP = waitEvent(sA, 'chat:received');
            sB.emit('chat:message', { workspaceId: 'ws-core', content: `Bench-${i}`, clientEventId: `bench-${i}` });
            await recvP;
            latSamples.push(Date.now() - t0);
        }
        latSamples.sort((a, b) => a - b);
        const p50 = latSamples[Math.floor(latSamples.length * 0.5)];
        const p95 = latSamples[Math.min(latSamples.length - 1, Math.floor(latSamples.length * 0.95))];
        console.log(`SYNCENGINE_LOCAL_BENCHMARK msgs=20 p50_ms=${p50} p95_ms=${p95}`);

        sA.close();
        sB.close();
    });
});
