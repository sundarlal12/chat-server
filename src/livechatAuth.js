const crypto = require('crypto');
const cookie = require('cookie');
const cookieSignature = require('cookie-signature');
const { dbOne, dbExec } = require('./db');

/**
 * Minimal signed-cookie session layer for the /api/livechat/* + /api/
 * surface (see routes/livechat.js) - a separate, additive auth scheme
 * from the existing Bearer-token-delegated-to-PHP auth (auth.js) and the
 * admin JWT (adminAuth.js), neither of which this new surface uses.
 *
 * Cookie name/format ("chat_nexus_sid", value "s:<id>.<hmac>" before
 * percent-encoding) matches a real captured session exactly - this is
 * the express-session convention (the "s:" marker + cookie-signature's
 * own sign()), reproduced here with the two packages alone (both already
 * present as transitive deps of express) rather than adding the
 * express-session package itself, since nothing else in this service
 * needs full express-session (store, rolling expiry, etc).
 *
 * Sessions are stored in livechat_sessions (see migrate.js), not memory -
 * this service redeploys often, and an in-memory session store would log
 * every connected livechat user out on every deploy.
 */
const COOKIE_NAME = 'chat_nexus_sid';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days, generous for a "stay logged in" widget session
const SECRET = process.env.LIVECHAT_SESSION_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.LIVECHAT_SESSION_SECRET) {
  console.warn('LIVECHAT_SESSION_SECRET not set - using a random secret for this process only, livechat sessions will not survive a restart. Set LIVECHAT_SESSION_SECRET in production.');
}

function mysqlNow(ts = Date.now()) {
  return new Date(ts).toISOString().slice(0, 19).replace('T', ' ');
}

/** Create a new session row for this user and return the raw (unsigned) session id. */
async function createSession(userId) {
  const id = crypto.randomBytes(24).toString('base64url');
  const now = Date.now();
  await dbExec(
    'INSERT INTO livechat_sessions (id, user_id, created_at, expires_at) VALUES (:id, :uid, :c, :e)',
    { id, uid: userId, c: mysqlNow(now), e: mysqlNow(now + SESSION_TTL_MS) }
  );
  return id;
}

/** Sets the signed chat_nexus_sid cookie on the response for this session id. */
function setSessionCookie(res, sessionId) {
  const signed = 's:' + cookieSignature.sign(sessionId, SECRET);
  res.cookie(COOKIE_NAME, signed, {
    path: '/',
    httpOnly: true,
    secure: true,
    sameSite: 'none',
    maxAge: SESSION_TTL_MS,
  });
}

/** Reads+verifies the chat_nexus_sid cookie from a raw Cookie header (works for both Express requests and socket.io handshakes). Returns the raw session id, or null. */
function readSessionIdFromCookieHeader(cookieHeader) {
  if (!cookieHeader) { return null; }
  const parsed = cookie.parse(cookieHeader);
  const raw = parsed[COOKIE_NAME];
  if (!raw) { return null; }
  const val = raw.startsWith('s:') ? raw.slice(2) : raw;
  const unsigned = cookieSignature.unsign(val, SECRET);
  return unsigned || null;
}

/** Resolves a verified session id to its livechat_users row, or null if missing/expired. */
async function resolveSessionUser(sessionId) {
  if (!sessionId) { return null; }
  const session = await dbOne(
    'SELECT user_id, expires_at FROM livechat_sessions WHERE id = :id LIMIT 1',
    { id: sessionId }
  );
  if (!session) { return null; }
  if (new Date(session.expires_at).getTime() < Date.now()) { return null; }
  return dbOne('SELECT * FROM livechat_users WHERE id = :id LIMIT 1', { id: session.user_id });
}

/** Express middleware - attaches req.livechatUser (or null) from the cookie. Never rejects by itself; individual routes decide what to require. */
function attachLivechatUser(req, res, next) {
  const sessionId = readSessionIdFromCookieHeader(req.headers.cookie);
  resolveSessionUser(sessionId)
    .then((user) => { req.livechatUser = user; next(); })
    .catch((e) => { console.error('attachLivechatUser failed:', e); req.livechatUser = null; next(); });
}

function requireLivechatUser(req, res, next) {
  if (!req.livechatUser) {
    return res.status(401).json({ message: 'Please authenticate' });
  }
  next();
}

module.exports = {
  COOKIE_NAME, createSession, setSessionCookie, readSessionIdFromCookieHeader, resolveSessionUser,
  attachLivechatUser, requireLivechatUser,
};
