const { recordAuthenticatedRequest, recordSessionCookieEvent } = require('../services/userActivity');
const { verifySessionToken } = require('../services/sessionAuth');
const {
  clearSessionCookie,
  csrfValidForRequest,
  sessionTokenFromRequest,
} = require('../services/sessionCookie');
const MATTHEW_EMAIL = String(process.env.MATTHEW_EMAIL || 'matthew.chiu@kpn-corp.com').trim().toLowerCase();

async function requireAuth(req, res, next) {
  const session = sessionTokenFromRequest(req);
  if (!session.token) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  let verified;
  try {
    verified = await verifySessionToken(session.token);
  } catch (error) {
    // The account store did not answer: a server problem, not a reason to sign the user out.
    if (error?.code === 'SESSION_STORE_UNAVAILABLE') {
      console.error('Session check failed:', error.cause?.message || error.message);
      return res.status(503).json({ error: 'Sign-in check is temporarily unavailable' });
    }
    return rejectSession(req, res, session, error);
  }
  if (!csrfValidForRequest(req, verified.claims, session.transport)) {
    return res.status(403).json({ code: 'CSRF_INVALID', error: 'Request verification failed' });
  }
  req.user = verified.user;
  req.sessionClaims = verified.claims;
  req.sessionToken = session.token;
  req.sessionTransport = session.transport;
  try {
    recordAuthenticatedRequest(req, res);
  } catch (error) {
    console.error('Activity record failed:', error.message);
  }
  return next();
}

function rejectSession(req, res, session, error) {
  if (session.transport === 'cookie') {
    recordSessionCookieEvent(req, {
      token: session.token,
      eventType: 'rejected',
      authMethod: 'session-validation',
      transport: 'cookie',
    });
    clearSessionCookie(res);
  }
  if (error?.code === 'ACCOUNT_PENDING') {
    return res.status(403).json({ code: 'ACCOUNT_PENDING', error: error.message });
  }
  return res.status(401).json({ error: 'Invalid or expired token' });
}

function requireAdmin(req, res, next) {
  if (!req.user || !req.user.is_admin) {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
}

function requireMatthew(req, res, next) {
  if (String(req.user?.email || '').trim().toLowerCase() !== MATTHEW_EMAIL) {
    return res.status(403).json({ error: 'This action is only available to Matthew' });
  }
  next();
}

function hasPageAccess(user, pagePath) {
  if (!user || typeof pagePath !== 'string' || !pagePath.startsWith('/')) return false;
  if (user.is_admin) return true;
  const department = pagePath.split('/')[1];
  if ((user.permissions || []).includes(department)) return true;
  return (user.tab_permissions || []).includes(pagePath);
}

function requireAnyPage(...pagePaths) {
  return (req, res, next) => {
    if (!pagePaths.some(pagePath => hasPageAccess(req.user, pagePath))) {
      return res.status(403).json({ error: 'Page access required' });
    }
    next();
  };
}

module.exports = { hasPageAccess, requireAnyPage, requireAuth, requireAdmin, requireMatthew };
