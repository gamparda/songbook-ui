'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');

async function setup() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'songbook-auth-'));
  const { server } = createApp({ dbFile: path.join(directory, 'test.db') });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    async close() {
      await new Promise(resolve => server.close(resolve));
      fs.rmSync(directory, { recursive: true, force: true });
    }
  };
}

async function request(base, pathname, options = {}) {
  const response = await fetch(`${base}${pathname}`, {
    ...options,
    headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) }
  });
  let body = null;
  try { body = await response.json(); } catch {}
  return { response, body };
}

test('회원가입, 세션, 노래책 저장, 로그아웃과 재로그인이 동작한다', async () => {
  const app = await setup();
  try {
    const config = await request(app.base, '/api/config');
    assert.equal(config.response.status, 200);
    assert.deepEqual(config.body.oauth, { google: false, naver: false });

    const register = await request(app.base, '/api/auth/register', {
      method: 'POST', body: JSON.stringify({ name: '테스트 사용자', email: 'USER@example.com', password: 'correct-horse' })
    });
    assert.equal(register.response.status, 201);
    assert.equal(register.body.user.email, 'user@example.com');
    const cookie = register.response.headers.get('set-cookie').split(';')[0];
    assert.match(cookie, /^songbook_session=/);

    const duplicate = await request(app.base, '/api/auth/register', {
      method: 'POST', body: JSON.stringify({ name: '다른 사용자', email: 'user@example.com', password: 'another-pass' })
    });
    assert.equal(duplicate.response.status, 409);

    const me = await request(app.base, '/api/auth/me', { headers: { Cookie: cookie } });
    assert.equal(me.body.user.name, '테스트 사용자');

    const initial = await request(app.base, '/api/songbook', { headers: { Cookie: cookie } });
    assert.equal(initial.response.status, 200);
    assert.equal(initial.body.data, null);

    const songbook = { name: '내 노래책', color: '#6557ff', request: false, requestText: '', notice: '', categories: ['K-POP'], songs: [['밤편지', '아이유', 'K-POP', 4, 'https://example.com/cover.jpg']] };
    const saved = await request(app.base, '/api/songbook', {
      method: 'PUT', headers: { Cookie: cookie }, body: JSON.stringify({ data: songbook })
    });
    assert.equal(saved.response.status, 200);

    const loaded = await request(app.base, '/api/songbook', { headers: { Cookie: cookie } });
    assert.deepEqual(loaded.body.data, songbook);

    const logout = await request(app.base, '/api/auth/logout', { method: 'POST', headers: { Cookie: cookie } });
    assert.equal(logout.response.status, 200);
    const denied = await request(app.base, '/api/songbook', { headers: { Cookie: cookie } });
    assert.equal(denied.response.status, 401);

    const wrong = await request(app.base, '/api/auth/login', {
      method: 'POST', body: JSON.stringify({ email: 'user@example.com', password: 'wrong-password' })
    });
    assert.equal(wrong.response.status, 401);

    const login = await request(app.base, '/api/auth/login', {
      method: 'POST', body: JSON.stringify({ email: 'user@example.com', password: 'correct-horse' })
    });
    assert.equal(login.response.status, 200);
    const newCookie = login.response.headers.get('set-cookie').split(';')[0];
    const restored = await request(app.base, '/api/songbook', { headers: { Cookie: newCookie } });
    assert.deepEqual(restored.body.data, songbook);
  } finally { await app.close(); }
});

test('인증되지 않은 저장, 잘못된 데이터와 교차 출처 요청을 거부한다', async () => {
  const app = await setup();
  try {
    const unauthenticated = await request(app.base, '/api/songbook', { method: 'PUT', body: JSON.stringify({ data: {} }) });
    assert.equal(unauthenticated.response.status, 401);

    const badOrigin = await request(app.base, '/api/auth/register', {
      method: 'POST', headers: { Origin: 'https://evil.example' },
      body: JSON.stringify({ name: '사용자', email: 'safe@example.com', password: 'correct-horse' })
    });
    assert.equal(badOrigin.response.status, 403);

    const register = await request(app.base, '/api/auth/register', {
      method: 'POST', body: JSON.stringify({ name: '안전 사용자', email: 'safe@example.com', password: 'correct-horse' })
    });
    const cookie = register.response.headers.get('set-cookie').split(';')[0];
    const invalidSongbook = await request(app.base, '/api/songbook', {
      method: 'PUT', headers: { Cookie: cookie }, body: JSON.stringify({ data: { name: '불완전한 데이터' } })
    });
    assert.equal(invalidSongbook.response.status, 400);

    const oauth = await request(app.base, '/api/auth/oauth/google');
    assert.equal(oauth.response.status, 503);
  } finally { await app.close(); }
});
