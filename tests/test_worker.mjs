import assert from 'node:assert/strict';
import test from 'node:test';
import * as Y from 'yjs';
import { hashPassword, hasRole, sanitizeText, signJwt, verifyJwt, verifyPassword } from '../worker/security.js';

test('RBAC role hierarchy enforces VIEWER < MEMBER < ADMIN < OWNER', () => {
    assert.equal(hasRole('OWNER', 'ADMIN'), true);
    assert.equal(hasRole('ADMIN', 'MEMBER'), true);
    assert.equal(hasRole('MEMBER', 'MEMBER'), true);
    assert.equal(hasRole('VIEWER', 'MEMBER'), false);
    assert.equal(hasRole('MEMBER', 'ADMIN'), false);
});

test('WebCrypto PBKDF2 hashing and HS256 JWT roundtrip reject tampered tokens', async () => {
    const hash = await hashPassword('SyncEngine!2026');
    assert.equal(await verifyPassword('SyncEngine!2026', hash), true);
    assert.equal(await verifyPassword('wrong', hash), false);

    const env = { JWT_SECRET: 'syncengine-test-signing-secret-32-chars' };
    const token = await signJwt({ sub: 'usr-1', email: 'a@b.com', name: 'Alice' }, env);
    const decoded = await verifyJwt(token, env);
    assert.equal(decoded.sub, 'usr-1');
    assert.equal(await verifyJwt(token + 'x', env), null);
    assert.equal(await verifyJwt('invalid.jwt.token', env), null);
    assert.equal(sanitizeText('<script>alert(1)</script><b>Hello</b>'), 'Hello');
});

test('Yjs CRDT offline divergence converges identically upon merge', () => {
    const doc1 = new Y.Doc();
    doc1.getText('content').insert(0, 'Base');
    const init = Y.encodeStateAsUpdate(doc1);

    const doc2 = new Y.Doc();
    Y.applyUpdate(doc2, init);

    doc1.getText('content').insert(0, '[Peer1] ');
    doc2.getText('content').insert(doc2.getText('content').length, ' [Peer2]');

    const u1 = Y.encodeStateAsUpdate(doc1);
    const u2 = Y.encodeStateAsUpdate(doc2);
    Y.applyUpdate(doc1, u2);
    Y.applyUpdate(doc2, u1);

    assert.equal(doc1.getText('content').toString(), doc2.getText('content').toString());
    assert.ok(doc1.getText('content').toString().includes('[Peer1]'));
    assert.ok(doc1.getText('content').toString().includes('[Peer2]'));
});
