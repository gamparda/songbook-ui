'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const { DatabaseSync } = require('node:sqlite');

function loadEnvFile(filename) {
  if (!fs.existsSync(filename)) return;
  for (const rawLine of fs.readFileSync(filename, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadEnvFile(path.join(__dirname, '.env'));

const scrypt = promisify(crypto.scrypt);
const root = __dirname;
const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml; charset=utf-8', '.ico': 'image/x-icon'
};
const rateBuckets = new Map();

function createDatabase(filename) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE,
      display_name TEXT NOT NULL,
      password_hash TEXT,
      avatar_url TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_accounts (
      provider TEXT NOT NULL,
      provider_account_id TEXT NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (provider, provider_account_id)
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_states (
      state_hash TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      verifier TEXT,
      redirect_uri TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS songbooks (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      data TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  return db;
}

function json(res, status, body, headers = {}) {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': payload.length, 'Cache-Control': 'no-store', ...headers });
  res.end(payload);
}

function redirect(res, location, headers = {}) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', ...headers });
  res.end();
}

function parseCookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map(x => x.trim()).filter(Boolean).map(x => {
    const i = x.indexOf('=');
    return [decodeURIComponent(x.slice(0, i)), decodeURIComponent(x.slice(i + 1))];
  }));
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw Object.assign(new Error('요청이 너무 큽니다.'), { status: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('JSON 형식이 올바르지 않습니다.'), { status: 400 }); }
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function publicUser(row) {
  return row && { id: row.id, email: row.email, name: row.display_name, avatarUrl: row.avatar_url || null };
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('base64url')}$${Buffer.from(derived).toString('base64url')}`;
}

async function verifyPassword(password, encoded) {
  if (!encoded || !encoded.startsWith('scrypt$')) return false;
  const [, saltText, hashText] = encoded.split('$');
  const expected = Buffer.from(hashText, 'base64url');
  const actual = Buffer.from(await scrypt(password, Buffer.from(saltText, 'base64url'), expected.length));
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('base64url');
}

function requestBaseUrl(req) {
  if (process.env.BASE_URL) return process.env.BASE_URL.replace(/\/$/, '');
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${req.headers.host}`;
}

function cookieForSession(req, token, maxAge = 60 * 60 * 24 * 30) {
  const secure = requestBaseUrl(req).startsWith('https://') ? '; Secure' : '';
  return `songbook_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function createSession(db, req, userId) {
  const raw = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  db.prepare('INSERT INTO sessions (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)')
    .run(sha256(raw), userId, now + 30 * 24 * 60 * 60 * 1000, now);
  return cookieForSession(req, raw);
}

function currentUser(db, req) {
  const token = parseCookies(req).songbook_session;
  if (!token) return null;
  const row = db.prepare(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.expires_at>?`).get(sha256(token), Date.now());
  return row || null;
}

function enforceOrigin(req) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return true;
  const origin = req.headers.origin;
  if (!origin) return true;
  return origin === new URL(requestBaseUrl(req)).origin;
}

function rateLimit(req, key, limit, windowMs) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const bucketKey = `${key}:${ip}`;
  const now = Date.now();
  const recent = (rateBuckets.get(bucketKey) || []).filter(t => t > now - windowMs);
  recent.push(now);
  rateBuckets.set(bucketKey, recent);
  return recent.length <= limit;
}

function oauthProvider(name) {
  if (name === 'google') {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    return clientId && clientSecret && {
      name, clientId, clientSecret,
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      userUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
      scope: 'openid email profile', pkce: true
    };
  }
  if (name === 'naver') {
    const clientId = process.env.NAVER_CLIENT_ID;
    const clientSecret = process.env.NAVER_CLIENT_SECRET;
    return clientId && clientSecret && {
      name, clientId, clientSecret,
      authorizeUrl: 'https://nid.naver.com/oauth2.0/authorize',
      tokenUrl: 'https://nid.naver.com/oauth2.0/token',
      userUrl: 'https://openapi.naver.com/v1/nid/me', scope: '', pkce: false
    };
  }
  return null;
}

async function exchangeOAuth(provider, code, stateRow) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code', code,
    client_id: provider.clientId, client_secret: provider.clientSecret,
    redirect_uri: stateRow.redirect_uri
  });
  if (stateRow.verifier) body.set('code_verifier', stateRow.verifier);
  if (provider.name === 'naver') body.set('state', stateRow.rawState || '');
  const response = await fetch(provider.tokenUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  const token = await response.json();
  if (!response.ok || !token.access_token) throw new Error('OAuth token exchange failed');
  const profileResponse = await fetch(provider.userUrl, { headers: { Authorization: `Bearer ${token.access_token}` } });
  const profile = await profileResponse.json();
  if (!profileResponse.ok) throw new Error('OAuth profile request failed');
  if (provider.name === 'google') {
    if (!profile.sub) throw new Error('Google profile missing subject');
    return { accountId: profile.sub, email: profile.email_verified ? normalizeEmail(profile.email) : null, name: profile.name || profile.email || 'Google 사용자', avatar: profile.picture || null };
  }
  const naver = profile.response || {};
  if (!naver.id) throw new Error('Naver profile missing id');
  return { accountId: naver.id, email: normalizeEmail(naver.email) || null, name: naver.nickname || naver.name || naver.email || '네이버 사용자', avatar: naver.profile_image || null };
}

function findOrCreateOAuthUser(db, providerName, profile) {
  const account = db.prepare('SELECT user_id FROM oauth_accounts WHERE provider=? AND provider_account_id=?').get(providerName, profile.accountId);
  if (account) {
    db.prepare('UPDATE users SET display_name=?, avatar_url=COALESCE(?,avatar_url) WHERE id=?').run(profile.name, profile.avatar, account.user_id);
    return db.prepare('SELECT * FROM users WHERE id=?').get(account.user_id);
  }
  let user = profile.email ? db.prepare('SELECT * FROM users WHERE email=?').get(profile.email) : null;
  if (!user) {
    const result = db.prepare('INSERT INTO users (email,display_name,password_hash,avatar_url,created_at) VALUES (?,?,?,?,?)')
      .run(profile.email, profile.name, null, profile.avatar, Date.now());
    user = db.prepare('SELECT * FROM users WHERE id=?').get(Number(result.lastInsertRowid));
  }
  db.prepare('INSERT INTO oauth_accounts (provider,provider_account_id,user_id,created_at) VALUES (?,?,?,?)')
    .run(providerName, profile.accountId, user.id, Date.now());
  return user;
}

function validateSongbook(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (typeof value.name !== 'string' || value.name.length < 1 || value.name.length > 100) return false;
  if (typeof value.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(value.color)) return false;
  if (typeof value.request !== 'boolean') return false;
  if (typeof value.requestText !== 'string' || value.requestText.length > 500) return false;
  if (typeof value.notice !== 'string' || value.notice.length > 5000) return false;
  if (!Array.isArray(value.categories) || value.categories.length > 100 || !value.categories.every(x => typeof x === 'string' && x.length > 0 && x.length <= 50)) return false;
  if (!Array.isArray(value.songs) || value.songs.length > 5000) return false;
  return value.songs.every(song => Array.isArray(song) && song.length >= 4 && song.length <= 5
    && song.slice(0, 3).every(x => typeof x === 'string' && x.length > 0 && x.length <= 200)
    && Number.isInteger(Number(song[3])) && Number(song[3]) >= 1 && Number(song[3]) <= 5
    && (song.length === 4 || (typeof song[4] === 'string' && song[4].length <= 2048)));
}

function serveStatic(req, res, pathname) {
  const relative = pathname === '/' ? '/index.html' : pathname;
  const target = path.resolve(root, `.${relative}`);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.stat(target, (error, stat) => {
    if (error || !stat.isFile()) { res.writeHead(404); return res.end('Not Found'); }
    res.writeHead(200, { 'Content-Type': mime[path.extname(target).toLowerCase()] || 'application/octet-stream', 'Content-Length': stat.size, 'Cache-Control': 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(target).pipe(res);
  });
}

function createApp(options = {}) {
  const dbFile = options.dbFile || process.env.DATABASE_PATH || path.join(root, 'data', 'songbook.db');
  const db = createDatabase(dbFile);
  db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(Date.now());
  db.prepare('DELETE FROM oauth_states WHERE expires_at<=?').run(Date.now());

  const server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url, requestBaseUrl(req)); }
    catch { return json(res, 400, { error: '잘못된 요청입니다.' }); }

    try {
      if (!enforceOrigin(req)) return json(res, 403, { error: '허용되지 않은 출처입니다.' });

      if (url.pathname === '/api/config' && req.method === 'GET') {
        return json(res, 200, { oauth: { google: Boolean(oauthProvider('google')), naver: Boolean(oauthProvider('naver')) } });
      }

      if (url.pathname === '/api/auth/me' && req.method === 'GET') {
        return json(res, 200, { user: publicUser(currentUser(db, req)) });
      }

      if (url.pathname === '/api/auth/register' && req.method === 'POST') {
        if (!rateLimit(req, 'register', 10, 15 * 60 * 1000)) return json(res, 429, { error: '잠시 후 다시 시도해 주세요.' });
        const body = await readJson(req);
        const email = normalizeEmail(body.email);
        const name = String(body.name || '').trim();
        const password = String(body.password || '');
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json(res, 400, { error: '올바른 이메일을 입력해 주세요.' });
        if (name.length < 2 || name.length > 40) return json(res, 400, { error: '이름은 2~40자로 입력해 주세요.' });
        if (password.length < 8 || password.length > 128) return json(res, 400, { error: '비밀번호는 8자 이상이어야 합니다.' });
        if (db.prepare('SELECT id FROM users WHERE email=?').get(email)) return json(res, 409, { error: '이미 가입된 이메일입니다.' });
        const passwordHash = await hashPassword(password);
        const result = db.prepare('INSERT INTO users (email,display_name,password_hash,avatar_url,created_at) VALUES (?,?,?,?,?)')
          .run(email, name, passwordHash, null, Date.now());
        const user = db.prepare('SELECT * FROM users WHERE id=?').get(Number(result.lastInsertRowid));
        return json(res, 201, { user: publicUser(user) }, { 'Set-Cookie': createSession(db, req, user.id) });
      }

      if (url.pathname === '/api/auth/login' && req.method === 'POST') {
        if (!rateLimit(req, 'login', 20, 15 * 60 * 1000)) return json(res, 429, { error: '잠시 후 다시 시도해 주세요.' });
        const body = await readJson(req);
        const user = db.prepare('SELECT * FROM users WHERE email=?').get(normalizeEmail(body.email));
        if (!user || !(await verifyPassword(String(body.password || ''), user.password_hash))) return json(res, 401, { error: '이메일 또는 비밀번호가 올바르지 않습니다.' });
        return json(res, 200, { user: publicUser(user) }, { 'Set-Cookie': createSession(db, req, user.id) });
      }

      if (url.pathname === '/api/auth/logout' && req.method === 'POST') {
        const token = parseCookies(req).songbook_session;
        if (token) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha256(token));
        return json(res, 200, { ok: true }, { 'Set-Cookie': cookieForSession(req, '', 0) });
      }

      const oauthMatch = url.pathname.match(/^\/api\/auth\/oauth\/(google|naver)(\/callback)?$/);
      if (oauthMatch && req.method === 'GET') {
        const providerName = oauthMatch[1];
        const callback = Boolean(oauthMatch[2]);
        const provider = oauthProvider(providerName);
        if (!provider) return json(res, 503, { error: `${providerName} 로그인이 아직 설정되지 않았습니다.` });
        if (!callback) {
          const rawState = crypto.randomBytes(32).toString('base64url');
          const verifier = provider.pkce ? crypto.randomBytes(48).toString('base64url') : null;
          const redirectUri = `${requestBaseUrl(req)}/api/auth/oauth/${providerName}/callback`;
          db.prepare('INSERT INTO oauth_states (state_hash,provider,verifier,redirect_uri,expires_at) VALUES (?,?,?,?,?)')
            .run(sha256(rawState), providerName, verifier, redirectUri, Date.now() + 10 * 60 * 1000);
          const params = new URLSearchParams({ response_type: 'code', client_id: provider.clientId, redirect_uri: redirectUri, state: rawState });
          if (provider.scope) params.set('scope', provider.scope);
          if (verifier) { params.set('code_challenge_method', 'S256'); params.set('code_challenge', sha256(verifier)); }
          return redirect(res, `${provider.authorizeUrl}?${params}`);
        }
        const rawState = url.searchParams.get('state') || '';
        const code = url.searchParams.get('code') || '';
        const stateRow = db.prepare('SELECT * FROM oauth_states WHERE state_hash=? AND provider=? AND expires_at>?').get(sha256(rawState), providerName, Date.now());
        if (!stateRow || !code) return redirect(res, '/?auth_error=invalid_state');
        db.prepare('DELETE FROM oauth_states WHERE state_hash=?').run(sha256(rawState));
        stateRow.rawState = rawState;
        try {
          const profile = await exchangeOAuth(provider, code, stateRow);
          const user = findOrCreateOAuthUser(db, providerName, profile);
          return redirect(res, '/?auth=success', { 'Set-Cookie': createSession(db, req, user.id) });
        } catch (error) {
          console.error(`${providerName} OAuth callback failed:`, error.message);
          return redirect(res, '/?auth_error=provider_failed');
        }
      }

      if (url.pathname === '/api/songbook' && req.method === 'GET') {
        const user = currentUser(db, req);
        if (!user) return json(res, 401, { error: '로그인이 필요합니다.' });
        const row = db.prepare('SELECT data,updated_at FROM songbooks WHERE user_id=?').get(user.id);
        return json(res, 200, { data: row ? JSON.parse(row.data) : null, updatedAt: row?.updated_at || null });
      }

      if (url.pathname === '/api/songbook' && req.method === 'PUT') {
        const user = currentUser(db, req);
        if (!user) return json(res, 401, { error: '로그인이 필요합니다.' });
        const body = await readJson(req);
        if (!validateSongbook(body.data)) return json(res, 400, { error: '노래책 데이터 형식이 올바르지 않습니다.' });
        const serialized = JSON.stringify(body.data);
        if (Buffer.byteLength(serialized) > 2 * 1024 * 1024) return json(res, 413, { error: '노래책 데이터가 너무 큽니다.' });
        const now = Date.now();
        db.prepare(`INSERT INTO songbooks (user_id,data,updated_at) VALUES (?,?,?)
          ON CONFLICT(user_id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at`).run(user.id, serialized, now);
        return json(res, 200, { ok: true, updatedAt: now });
      }

      if (url.pathname.startsWith('/api/')) return json(res, 404, { error: 'API를 찾을 수 없습니다.' });
      if (!['GET', 'HEAD'].includes(req.method)) return json(res, 405, { error: '허용되지 않은 메서드입니다.' }, { Allow: 'GET, HEAD' });
      return serveStatic(req, res, url.pathname);
    } catch (error) {
      console.error(error);
      return json(res, error.status || 500, { error: error.status ? error.message : '서버 오류가 발생했습니다.' });
    }
  });

  server.on('close', () => db.close());
  return { server, db };
}

if (require.main === module) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 4173);
  const { server } = createApp();
  server.on('error', error => {
    if (error.code === 'EADDRINUSE') console.error(`포트 ${port}가 이미 사용 중입니다. PORT 환경변수로 다른 포트를 지정하세요.`);
    else console.error(error);
    process.exitCode = 1;
  });
  server.listen(port, host, () => {
    console.log(`노래책: http://${host}:${port}`);
    console.log(`Google 로그인: ${oauthProvider('google') ? '사용' : '환경변수 필요'}`);
    console.log(`네이버 로그인: ${oauthProvider('naver') ? '사용' : '환경변수 필요'}`);
    console.log('종료하려면 Ctrl+C를 누르세요.');
  });
}

module.exports = { createApp, hashPassword, verifyPassword, validateSongbook };
