const crypto = require('crypto');

function hasValidApiKey(req) {
    const expected = process.env.API_KEY || '';
    const received = req.get('x-api-key') || '';
    if (!expected || !received) return false;

    const expectedBuffer = Buffer.from(expected);
    const receivedBuffer = Buffer.from(received);
    if (expectedBuffer.length !== receivedBuffer.length) return false;

    return crypto.timingSafeEqual(expectedBuffer, receivedBuffer);
}

function requireApiKey(req, res, next) {
    if (!process.env.API_KEY) {
        return res.status(503).json({ error: 'API authentication is not configured' });
    }
    if (!hasValidApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized: Invalid API key' });
    }
    next();
}

function requireAuth(req, res, next) {
    if (!req.session?.user) {
        return res.status(401).json({
            success: false,
            error: 'Authentication required'
        });
    }

    next();
}

function requireRole(...allowedRoles) {
    return (req, res, next) => {
        if (!req.session?.user) {
            return res.status(401).json({
                success: false,
                error: 'Authentication required'
            });
        }

        if (!allowedRoles.includes(req.session.user.role)) {
            return res.status(403).json({
                success: false,
                error: 'Insufficient permissions'
            });
        }

        next();
    };
}

function requireAuthOrApiKey(req, res, next) {
    if (hasValidApiKey(req) || req.session?.user) {
        return next();
    }
    return res.status(401).json({
        success: false,
        error: 'Authentication required'
    });
}

function requireRoleOrApiKey(...allowedRoles) {
    return (req, res, next) => {
        if (hasValidApiKey(req)) {
            return next();
        }
        if (!req.session?.user) {
            return res.status(401).json({
                success: false,
                error: 'Authentication required'
            });
        }
        if (!allowedRoles.includes(req.session.user.role)) {
            return res.status(403).json({
                success: false,
                error: 'Insufficient permissions'
            });
        }
        return next();
    };
}

function requireAstronautOwnership(req, res, next) {
    if (!req.session?.user) {
        return res.status(401).json({
            success: false,
            error: 'Authentication required'
        });
    }

    const user = req.session.user;

    if (user.role === 'admin' || user.role === 'doctor') {
        return next();
    }

    if (
        user.role === 'astronaut' &&
        req.params.astronaut_id === user.astronaut_id
    ) {
        return next();
    }

    return res.status(403).json({
        success: false,
        error: 'Access to this astronaut data is forbidden'
    });
}

function requireAstronautAccessOrApiKey(req, res, next) {
    if (hasValidApiKey(req)) {
        return next();
    }
    return requireAstronautOwnership(req, res, next);
}

module.exports = {
    hasValidApiKey,
    requireApiKey,
    requireAuth,
    requireRole,
    requireAuthOrApiKey,
    requireRoleOrApiKey,
    requireAstronautOwnership,
    requireAstronautAccessOrApiKey
};
