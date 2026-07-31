# 스트리머 노래책

스트리머가 노래 목록과 공지를 관리하고, 회원 계정에 노래책을 저장할 수 있는 반응형 웹 서비스입니다. 데스크톱과 모바일을 하나의 주소에서 지원합니다.

## 구현된 기능

### 계정

- 이메일 회원가입·로그인·로그아웃
- `scrypt` 비밀번호 해시
- 30일 HttpOnly·SameSite 세션 쿠키
- Google OAuth 2.0 로그인
- 네이버 로그인 OAuth 2.0
- 동일 이메일의 로컬·소셜 계정 연결
- 로그인 시 브라우저의 기존 노래책을 계정으로 최초 이전
- 사용자별 노래책을 SQLite에 저장하고 다른 기기에서 복원
- 요청 크기 제한, 로그인·가입 속도 제한, Origin 검사, OAuth state 검증
- Google 로그인에 PKCE(S256) 적용

### 노래책

- 데스크톱·모바일 반응형 레이아웃
- 모바일 다크 테마 및 2열 앨범 카드
- 모바일에서 헤더·제목·필터 고정
- 제목·가수 검색과 카테고리·가수·난이도 필터
- 정렬, 랜덤 배열, 즐겨찾기
- 이름·대표 색상·공지·신청곡 상태 관리
- 노래와 카테고리 추가·수정·삭제
- iTunes Search API 기반 앨범 표지 검색
- JSON 설정 백업·복원

## 요구 사항

- Node.js 22.5 이상
- 외부 패키지 설치는 필요하지 않습니다.

SQLite는 Node.js 내장 `node:sqlite`를 사용합니다. 현재 Node 22에서는 실행할 때 experimental 경고가 한 줄 출력될 수 있습니다.

## 로컬 실행

```bash
cp .env.example .env
npm start
```

브라우저에서 <http://127.0.0.1:4173>을 엽니다. OAuth 값을 입력하지 않아도 이메일 회원가입과 로그인은 작동합니다.

Windows PowerShell에서는 다음과 같이 실행할 수 있습니다.

```powershell
Copy-Item .env.example .env
npm.cmd start
```

기본 데이터베이스는 `data/songbook.db`에 생성되며 Git에 포함되지 않습니다.

## OAuth 설정

`.env`에 실제 자격 증명을 넣습니다. `.env`는 Git에서 제외됩니다.

```dotenv
BASE_URL=https://songbook.example.com
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
NAVER_CLIENT_ID=...
NAVER_CLIENT_SECRET=...
```

`BASE_URL`에는 사용자가 실제로 접속하는 HTTPS 주소를 입력하고 끝에 `/`를 붙이지 않습니다. Cloudflare Tunnel을 사용한다면 터널의 고정 도메인을 입력합니다.

### Google Cloud Console

OAuth 2.0 웹 애플리케이션에 다음 값을 등록합니다.

- 승인된 JavaScript 원본: `${BASE_URL}`
- 승인된 리디렉션 URI: `${BASE_URL}/api/auth/oauth/google/callback`

동의 화면에서 `openid`, `email`, `profile` 범위를 사용할 수 있어야 합니다.

### 네이버 개발자센터

네이버 로그인 애플리케이션에 다음 값을 등록합니다.

- 서비스 URL: `${BASE_URL}`
- Callback URL: `${BASE_URL}/api/auth/oauth/naver/callback`
- 제공 정보: 이메일 주소, 별명 또는 이름, 프로필 이미지

등록한 Client ID와 Client Secret을 `.env`에 넣고 서버를 다시 시작합니다. 로그인 화면의 소셜 버튼은 해당 제공자의 두 환경변수가 모두 있을 때만 활성화됩니다.

## Cloudflare Tunnel 예시

서버는 프록시의 `X-Forwarded-Proto`를 처리합니다. 고정 도메인 터널을 연결한 뒤 `.env`의 `BASE_URL`을 그 HTTPS 주소로 맞춥니다.

```bash
npm start
cloudflared tunnel --url http://127.0.0.1:4173
```

임시 `trycloudflare.com` 주소는 실행할 때마다 바뀌므로 OAuth 앱의 Callback URL도 매번 바꿔야 합니다. 실제 사용에는 고정 도메인 터널이 적합합니다.

## 테스트

```bash
npm test
```

테스트는 다음을 확인합니다.

- 회원가입과 이메일 정규화
- 중복 가입 방지
- 로그인·로그아웃과 세션 복구
- 인증되지 않은 노래책 저장 거부
- 사용자별 노래책 저장·복원
- 교차 출처 변경 요청 거부
- OAuth 미설정 상태 처리
- 기존 노래책 UI와 모바일 레이아웃

## 배포 주의 사항

GitHub Pages는 정적 파일만 제공하므로 회원가입·OAuth·SQLite API를 실행할 수 없습니다. 실제 계정 기능은 이 저장소의 `server.js`를 실행할 수 있는 Node.js 서버에 배포해야 합니다. GitHub Pages 주소에서는 UI 미리보기와 브라우저 로컬 저장만 사용할 수 있습니다.

SQLite는 한 대의 소규모 서버에 적합합니다. 여러 인스턴스로 확장하거나 서버리스 플랫폼에 배포할 때는 PostgreSQL 등 공유 데이터베이스로 교체해야 합니다.

현재 구현에는 이메일 인증과 비밀번호 재설정 메일이 포함되지 않았습니다. 공개 서비스 출시 전에는 메일 발송 서비스와 계정 복구 절차를 추가하는 것을 권장합니다.

## 데이터 저장

- 비로그인 사용자: `localStorage`의 `songbook-config`
- 로그인 사용자: SQLite `songbooks` 테이블과 로컬 캐시
- 즐겨찾기: 현재 브라우저의 `songbook-favs`
- OAuth 비밀값: 서버의 `.env`에만 저장
