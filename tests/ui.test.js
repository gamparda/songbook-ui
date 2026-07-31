'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

test('핵심 노래책 UI와 설정 패널이 포함된다', () => {
  for (const id of ['songs', 'openSettings', 'drawer', 'mobileCategory', 'mobileArtist', 'mobileLevel']) {
    assert.match(html, new RegExp(`id=["']${id}["']`));
  }
});

test('모바일 sticky 구조와 2열 카드 규칙이 포함된다', () => {
  assert.match(html, /\.page-head\{[^}]*position:sticky[^}]*top:76px/);
  assert.match(html, /\.filter-panel\{[^}]*position:sticky[^}]*top:152px/);
  assert.match(html, /\.grid\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
});

test('앨범 표지 검색과 저장 로직이 포함된다', () => {
  assert.match(html, /itunes\.apple\.com\/search/);
  assert.match(html, /function findArtwork/);
  assert.match(html, /songbook-config/);
});

test('회원가입·소셜 로그인 UI와 계정 동기화 로직이 포함된다', () => {
  for (const id of ['authOverlay', 'loginForm', 'registerForm', 'googleLogin', 'naverLogin', 'accountButton']) {
    assert.match(html, new RegExp(`id=["']${id}["']`));
  }
  assert.match(html, /function initAuth/);
  assert.match(html, /function syncSongbook/);
  assert.match(html, /\/api\/auth\/oauth\/google/);
  assert.match(html, /\/api\/auth\/oauth\/naver/);
});
