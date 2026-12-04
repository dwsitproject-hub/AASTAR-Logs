'use strict';

// One-click sign-in for a local Docker or development stack, where neither the
// corporate Google client nor a DWS Hub registration is available. It signs in
// exactly one seeded, approved account (LOCAL_DEV_LOGIN_EMAIL) and is refused in
// production: the server does not start instead.
//
// One exception, for an isolated HA pilot (docs/HA-READINESS.md §5) that runs the
// production image (NODE_ENV=production) on a copy of the staging database and cannot
// reach a DWS Hub: LOCAL_DEV_LOGIN_PILOT must carry the exact phrase below, and
// FRONTEND_URL must not be a production address. Remove both settings after the test.

const PILOT_PHRASE = 'isolated-pilot-not-production';
// Production's addresses (deploy/production): the pilot override never applies there.
const PRODUCTION_HOSTS = ['aastar-logs.kpndomain.com', '172.28.80.50'];

function frontendHost(env) {
  try {
    return new URL(String(env.FRONTEND_URL || '')).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function localDevLoginEmail(env = process.env) {
  const email = String(env.LOCAL_DEV_LOGIN_EMAIL || '').trim().toLowerCase();
  if (!email) return '';
  if (String(env.NODE_ENV || '').trim().toLowerCase() === 'production') {
    const pilot = String(env.LOCAL_DEV_LOGIN_PILOT || '').trim() === PILOT_PHRASE;
    if (!pilot) throw new Error('LOCAL_DEV_LOGIN_EMAIL must not be set when NODE_ENV=production');
    const host = frontendHost(env);
    if (!host || PRODUCTION_HOSTS.includes(host)) {
      throw new Error('LOCAL_DEV_LOGIN_PILOT is refused: FRONTEND_URL is missing or is a production address');
    }
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('LOCAL_DEV_LOGIN_EMAIL must be an email address');
  }
  return email;
}

async function findLocalDevUser(x, email) {
  if (!email) return null;
  return (await x.get('SELECT * FROM users WHERE LOWER(TRIM(email)) = ?', [email])) || null;
}

module.exports = { PILOT_PHRASE, findLocalDevUser, localDevLoginEmail };
