const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const ROLES = ['VIEWER', 'MEMBER', 'ADMIN', 'OWNER'];
const ROLE_RANK = { VIEWER: 1, MEMBER: 2, ADMIN: 3, OWNER: 4 };

function getJwtSecret() {
    if (process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 16) {
        return process.env.JWT_SECRET;
    }
    if (process.env.NODE_ENV === 'production') {
        throw new Error('JWT_SECRET must be configured in production');
    }
    return 'syncengine-local-dev-secret-change-in-prod-2026';
}

function hasRole(actualRole, requiredRole) {
    return (ROLE_RANK[actualRole] || 0) >= (ROLE_RANK[requiredRole] || 99);
}

function signToken(user) {
    return jwt.sign(
        { sub: user.id, email: user.email, name: user.name },
        getJwtSecret(),
        { expiresIn: '24h' }
    );
}

function verifyToken(token) {
    return jwt.verify(token, getJwtSecret());
}

async function hashPassword(pw) {
    return bcrypt.hash(String(pw), 10);
}

async function verifyPassword(pw, hash) {
    if (!hash) return false;
    return bcrypt.compare(String(pw), String(hash));
}

function sanitizeText(str, maxLen = 2000) {
    return String(str ?? '')
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<\/?[a-zA-Z!][^>]*>/g, '')
        .trim()
        .slice(0, maxLen);
}

module.exports = {
    ROLES,
    hasRole,
    signToken,
    verifyToken,
    hashPassword,
    verifyPassword,
    sanitizeText,
};
