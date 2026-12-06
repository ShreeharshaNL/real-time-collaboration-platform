const encoder = new TextEncoder();

export const ROLE_RANK = { VIEWER: 1, MEMBER: 2, ADMIN: 3, OWNER: 4 };
export const VALID_STATUSES = new Set(['TODO', 'IN_PROGRESS', 'REVIEW', 'DONE']);
export const VALID_PRIORITIES = new Set(['LOW', 'MEDIUM', 'HIGH', 'URGENT']);

export function hasRole(actualRole, requiredRole) {
    return (ROLE_RANK[actualRole] || 0) >= (ROLE_RANK[requiredRole] || 99);
}

export function sanitizeText(val, maxLen = 2000) {
    return String(val ?? '')
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<\/?[a-zA-Z!][^>]*>/g, '')
        .trim()
        .slice(0, maxLen);
}

function b64urlEncode(bytes) {
    let bin = '';
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
    const pad = '='.repeat((4 - (str.length % 4)) % 4);
    const b64 = (str + pad).replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

function timingSafeEqual(a, b) {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
}

export async function hashPassword(password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, key, 256);
    const saltHex = Array.from(salt).map(b => b.toString(16).padStart(2, '0')).join('');
    const digHex = Array.from(new Uint8Array(bits)).map(b => b.toString(16).padStart(2, '0')).join('');
    return `pbkdf2_sha256$100000$${saltHex}$${digHex}`;
}

export async function verifyPassword(password, storedHash) {
    if (!storedHash) return false;
    const parts = storedHash.split('$');
    if (parts.length !== 4 || parts[0] !== 'pbkdf2_sha256') return false;
    const iterations = Number(parts[1]);
    if (!Number.isFinite(iterations) || iterations < 10000) return false;
    const salt = new Uint8Array(parts[2].match(/.{2}/g).map(h => parseInt(h, 16)));
    const expected = new Uint8Array(parts[3].match(/.{2}/g).map(h => parseInt(h, 16)));
    const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256);
    return timingSafeEqual(new Uint8Array(bits), expected);
}

function getSecret(env) {
    if (env.JWT_SECRET && env.JWT_SECRET.length >= 16) return env.JWT_SECRET;
    if (env.ENVIRONMENT === 'development') return 'syncengine-local-wrangler-dev-secret-2026';
    throw new Error('JWT_SECRET secret is not configured');
}

export async function signJwt(payload, env, ttlSeconds = 86400) {
    const secret = getSecret(env);
    const now = Math.floor(Date.now() / 1000);
    const claims = { ...payload, iat: now, exp: now + ttlSeconds };
    const head = b64urlEncode(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
    const body = b64urlEncode(encoder.encode(JSON.stringify(claims)));
    const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(`${head}.${body}`));
    return `${head}.${body}.${b64urlEncode(sig)}`;
}

export async function verifyJwt(token, env) {
    try {
        if (!token) return null;
        const parts = token.split('.');
        if (parts.length !== 3) return null;
        const secret = getSecret(env);
        const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
        const sig = b64urlDecode(parts[2]);
        const valid = await crypto.subtle.verify('HMAC', key, sig, encoder.encode(`${parts[0]}.${parts[1]}`));
        if (!valid) return null;
        const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
        if (!claims.sub || (claims.exp && claims.exp < Math.floor(Date.now() / 1000))) return null;
        return claims;
    } catch {
        return null;
    }
}

export async function authenticateRequest(request, env) {
    const auth = request.headers.get('Authorization') || '';
    if (auth.startsWith('Bearer ')) return verifyJwt(auth.slice(7).trim(), env);
    return null;
}

export async function checkRateLimit(db, bucketKey, maxPerMinute = 90) {
    const winStart = Math.floor(Date.now() / 60000) * 60;
    const existing = await db.prepare('SELECT window_start, request_count FROM rate_limits WHERE bucket_key = ?')
        .bind(bucketKey).first();
    if (!existing || existing.window_start !== winStart) {
        await db.prepare(
            'INSERT INTO rate_limits (bucket_key, window_start, request_count) VALUES (?, ?, 1) ON CONFLICT(bucket_key) DO UPDATE SET window_start = ?, request_count = 1'
        ).bind(bucketKey, winStart, winStart).run();
        return { allowed: true, remaining: maxPerMinute - 1 };
    }
    if (existing.request_count >= maxPerMinute) {
        return { allowed: false, remaining: 0, retryAfter: 60 - (Math.floor(Date.now() / 1000) % 60) };
    }
    await db.prepare('UPDATE rate_limits SET request_count = request_count + 1 WHERE bucket_key = ?').bind(bucketKey).run();
    return { allowed: true, remaining: maxPerMinute - existing.request_count - 1 };
}
