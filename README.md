# suroup

RS485 홈네트워크(EW11 게이트웨이)를 SmartThings와 연동하는 프로그램이다.

이 저장소는 [taijipp/suroup](https://github.com/taijipp/suroup/tree/0.2.0)의 `0.2.0` 브랜치를 바탕으로, 직접 수정한 내용을 반영한 것이다.
이 문서는 원본 `0.2.0`과 비교해 무엇이 바뀌었는지 정리한다.

- `0.2.0` 브랜치: 원본과 같은 상태(비교 기준)
- `0.2.1` 브랜치: 수정 내용을 반영한 상태

전체 차이는 다음 명령으로 볼 수 있다.

```bash
git diff 0.2.0 0.2.1
```

## 구성

`pm2.json`이 아래 세 프로세스를 함께 띄운다.

| 프로세스 | 파일 | 포트 | 역할 |
|---|---|---|---|
| `main` | `index.js` | `.env`의 `port` (기본 30110) | 외부에서 들어오는 유일한 입구. `/oauth`는 7000, 나머지는 3000으로 넘기는 리버스 프록시 |
| `oauth` | `oauth_server/main.js` | 7000 | SmartThings가 인증할 때 쓰는 OAuth2 서버 |
| `api` | `web_hook/main.js` | 3000 | SmartThings Schema Connector 웹훅과 EW11(RS485) 연결 |

## 설치와 실행

```bash
npm install
cp .env.example .env   # 값을 채운다. 항목별 설명은 .env.example 안에 있다.
npm start              # pm2 start pm2.json
```

## 원본에서 업그레이드할 때 꼭 알아야 할 점

기존 설치본을 그대로 바꿔 끼우면 동작이 달라지는 부분이다.

1. **SmartThings를 다시 연동해야 한다.**
   원본은 웹훅 요청의 `authentication.token`이 비어 있지만 않으면 모두 받아들였다.
   이제는 OAuth 서버가 `oauth_server/tokens.json`에 기록한 토큰만 받는다.
   원본이 발급한 토큰은 이 파일에 없으므로, SmartThings 앱에서 연동을 지웠다가 다시 추가(재로그인)해야 새 토큰이 발급된다.
2. **`.env`는 프로젝트 루트 하나만 쓴다.**
   원본의 `oauth_server/.env`, `web_hook/.env`는 `../.env`를 가리키는 심볼릭 링크였다.
   이제 각 프로세스가 루트 `.env`를 절대 경로로 읽으므로 링크를 지웠다.
   `.env`는 git에서 제외했고, 양식은 `.env.example`에 있다.
3. **OAuth 서버는 필수 값이 없으면 뜨지 않는다.**
   `oauth_id`, `oauth_secret`, `oauth_session_secret` 중 하나라도 없으면 `Missing required environment variable: ...`를 남기고 종료한다.
   (원본은 이때 조용히 기본값 `"12345"`를 썼다.)
4. **로그인 폼 전송 방식이 `GET`에서 `POST`로 바뀌었다.**
   원본은 `GET /oauth/auth`의 쿼리 문자열에 이메일과 비밀번호를 실어 보내서 URL과 로그에 남았다.
5. **프록시 기본 포트가 30100에서 30110으로 바뀌었다.**
   실제 운영 포트에 맞춘 것이다. `.env`에 `port`가 없을 때만 해당하며, 그때는 경고 로그를 남긴다.
6. **ESV 장치 지원을 제거했다.**
   `web_hook/lib/esv/ezville.js`를 지웠고, `esv_host`, `esv_port`, `deviceESV` 설정과 `fanSpeed` 명령, `bypass` 컴포넌트 처리 코드도 지웠다.
7. **기기 주소 화이트리스트에 있는 기기만 인식한다.**
   `web_hook/lib/ezville.js`의 `KNOWN_ADDRESSES`에 우리 집에 실제로 설치된 기기 주소를 적어 두었다.
   다른 집에 설치하거나 기기를 새로 달면 여기에 주소를 추가해야 인식된다.

## 변경 내역

### 보안

- **토큰 검증**: `web_hook/lib/tokenStore.js`를 추가했다. 웹훅은 OAuth 서버가 발급했고 아직 만료되지 않은 access token만 받으며, 아니면 `401`로 응답한다.
- **토큰 발급과 보관** (`oauth_server/lib/server.js`, `db.js`)
  - 코드와 토큰을 훨씬 길게 만든다(코드 3자 → 16자, 각 토큰 6자 → 32자).
  - authorization code는 10분 뒤 만료되고, 한 번 교환하면 다시 쓸 수 없다.
  - access token은 만료 시각과 함께 `tokens.json`에 저장하고, 기동할 때와 발급할 때 만료된 항목을 정리한다.
  - 토큰 유효 기간은 `expires_in`을 따르되 60초~30일 사이로 제한한다.
  - 쓰이지 않던 `authHeaderData`, `tokenIdData`를 없앴다.
- **인증 우회 수정**: `refresh_token=__proto__` 같은 요청만으로 로그인 없이 토큰이 발급되던 버그를 막았다. 조회할 때 객체가 직접 가진 키인지만 확인한다(`hasOwn`).
- **자격 증명 비교**: 로그인 이메일·비밀번호와 `client_secret`을 `crypto.timingSafeEqual`로 비교한다.
- **redirect_uri 확인**: 원본에서 주석 처리돼 있던 확인을 다시 켰다. 공유 필드가 아니라 코드마다 저장한 `redirect_uri`와 비교한다.
- **요청 횟수 제한**: IP마다 15분 기준으로 로그인 10회, 토큰 발급 60회로 버킷을 나눠 제한한다. 넘으면 `429`와 `Retry-After`로 응답한다.
- **응답과 로그에 비밀값을 남기지 않음**: 원본의 `X-Debug` 응답 헤더에는 기대하는 `client_id`, `client_secret`, 허용된 redirect_uri 목록이 그대로 실렸다. 이제 고정 문자열만 넣고, 받은 값은 JSON으로 감싸 로그에만 남긴다. `generateErrorMsg`는 없앴다.
- **프록시 헤더 위조 차단** (`index.js`): 클라이언트가 보낸 `X-Forwarded-*` 헤더를 지우고, 실제 소켓 주소를 보고 새로 채운다(`xfwd`). OAuth 서버는 루프백 프록시만 신뢰한다(`trust proxy: 'loopback'`). IP를 위조해 요청 횟수 제한을 피하는 것을 막기 위해서다.
- **절대 URI 요청 거절**: `GET http://...`나 `OPTIONS *` 같은 오픈 프록시 스캐너 요청은 스택 트레이스를 남기며 500으로 끝났는데, 이제 프록시에 닿기 전에 `400`으로 거절한다.
- **세션**: HTTPS 요청일 때만 쿠키에 `Secure`를 붙이고(`secure: 'auto'`), 아무것도 저장하지 않은 요청에는 세션을 만들지 않는다(`saveUninitialized: false`).
- **로그인 페이지** (`login.html`): Bootstrap jsdelivr CDN을 빼고 필요한 스타일만 페이지 안에 넣었다. 비밀번호를 입력하는 페이지가 외부 스크립트·스타일에 의존하지 않게 하기 위해서다. 다크 모드도 지원한다.
- **콜백 파일명** (`web_hook/lib/db.js`): 파일명으로 쓰는 `accessToken`은 영문자·숫자·`_`·`-`만 허용해 경로 조작을 막는다.

### 안정성

- **원자적 파일 쓰기**: `oAuth.json`, `tokens.json`, `sessions.json`, 콜백 파일은 임시 파일에 다 쓴 뒤 `rename`으로 바꿔 끼운다. 쓰는 도중에 다른 프로세스가 잘린 JSON을 읽지 않게 하기 위해서다.
- **파일 기반 세션**: `oauth_server/lib/fileSessionStore.js`를 추가했다. 메모리 저장소를 대신하므로, 로그인 도중 프로세스가 재시작돼도 로그인 흐름이 깨지지 않는다. 세션은 1시간 동안 유지된다.
- **EW11 자동 재접속** (`web_hook/lib/suroup.js`): 원본은 소켓 오류가 나면 프로세스를 끝냈다(`process.exit(0)`). 이제 `socket_reconnect_delay`(기본 5000ms) 뒤에 다시 접속한다. 타임아웃은 10초에서 90초로 늘렸고, 스트림 오류가 나도 다시 접속한다. 설정이 빠졌으면 어떤 값이 비었는지 로그로 남긴다.
- **기동 실패 로그** (`index.js`): 포트 바인딩에 실패하면 원인을 한 줄로 남기고 종료한다.
- **명령 처리**: 명령을 하나씩 따로 감싸서, 하나가 실패해도 같은 배치의 나머지는 유실되지 않는다. 알 수 없는 기기나 형식이 잘못된 명령은 로그를 남기고 건너뛴다.
- **콜백 등록**: 다시 등록하면 가장 최신 콜백 하나만 남기고 이전 것은 지운다. 패킷마다 디렉터리를 읽지 않도록 콜백 목록을 캐시한다. `data` 디렉터리가 없으면 자동으로 만든다.

### RS485 패킷 처리 (`web_hook/lib/ezville.js`)

- **패킷 자르기(`chop`)를 새로 작성**: 청크를 넘나드는 버퍼를 유지하고, 길이 필드를 보고 패킷 하나를 정확히 잘라낸 뒤 체크섬이 맞을 때만 넘긴다. 헤더(`f7`)는 짝수 위치(바이트 경계)에서만 찾아서 파싱이 반 바이트씩 어긋나지 않는다. 잡음이 만든 가짜 헤더 때문에 뒤따르는 패킷이 막히지 않는다.
- **ACK 매칭**: ACK 키에 원래 명령을 포함해서, 같은 기기에 명령 두 개가 겹쳐도 서로의 ACK를 가로채지 않는다.
- **유령 기기 차단**: 잡음으로 손상된 데이터가 우연히 체크섬을 통과해 없는 기기가 생기는 것을 `KNOWN_ADDRESSES` 화이트리스트로 막는다. 콘센트는 그룹 단위로 확인한다.
- **콘센트**
  - 켜짐·꺼짐 상태를 16진수로 읽는다.
  - 전력값이 올바른 BCD가 아니면 값을 지어내지 않고 직전 값을 유지한다.
  - 스위치 변화는 바로 반영하고, 전력값 변화만 15초 간격으로 제한한다.
  - 주소를 알 수 없는 비그룹 패킷의 추가 콘센트는 건너뛴다.
- **온도조절기**: 숫자가 아니거나 5~40°C를 벗어난 설정 온도 명령은 무시한다(전에는 숫자가 아닌 값이 오면 0°C 설정 명령이 나갈 수 있었다). 16진수 값은 2자리로 맞춘다.
- **보내기 전 명령 검증**: 헤더, 바이트 경계, 선언한 길이가 맞는지 확인한 뒤에만 보낸다. 소켓이 끊겨 있으면 보내지 않는다.

### SmartThings 연동 (`web_hook/lib/connector.js`)

- **상태 푸시 대기열**: 기기마다 동시에 진행하는 푸시는 최대 하나이고, 그사이 쌓인 변화는 하나로 합친다. 응답 순서가 뒤바뀌어 옛 상태가 최종값으로 남는 일이 없다. 30초 타임아웃을 둬서 응답 없는 요청 때문에 대기열이 막히지 않는다.
- **토큰 갱신 뒤 재시도**: 24시간짜리 토큰이 만료되는 순간 여러 기기가 동시에 푸시하면 하나만 빼고 `401`로 실패했다. 그때 저장소에 이미 갱신된 토큰이 있으면 그 토큰으로 한 번 다시 보낸다.
- **상태 조회**: `property`에서 상태를 만든다. `ezville.js`에 중복으로 있던 `Events` 함수를 없애고 `connector.js`의 `createEvent` 하나로 통일했다.
- 성공한 푸시도 로그로 남겨서 실패 로그와 대조할 수 있다.

### 설정, 의존성, 정리

- `.env.example`: 항목마다 설명, 필수 여부, 빠졌을 때 나타나는 증상을 적었다.
- `.gitignore`: `.env`와 실행 중에 생기는 `oAuth.json`, `tokens.json`, `sessions.json`을 추가했다.
- `package.json`: `name`, `version`, `scripts`(`npm start`) 등을 추가했다. `underscore`를 `lodash`로 바꾸고 `uuid`를 추가했다(현재 코드에서 직접 쓰지는 않는다). `package-lock.json`도 추가했다.
- OAuth 서버(7000)와 웹훅(3000) 포트는 `index.js`의 프록시 대상과 맞도록 코드에 고정했다.
- 프록시 대상을 `127.0.0.1`에서 `localhost`로 바꿨다.
- `web_hook/lib/checksum.js`: 쓰이지 않던 `byteToHexString`, `orsum`을 없앴다.
- `web_hook/lib/dth.js`: ESV 기기 프로파일을 없앴다.

## 파일별 변경 요약

| 파일 | 변경 내용 |
|---|---|
| `index.js` | 절대 URI 거절, 위조된 `X-Forwarded-*` 제거 후 다시 채움, 기본 포트 30110, 바인딩 실패 로그 |
| `.env.example` | 새 파일. 설정 항목별 설명 |
| `.env`, `oauth_server/.env`, `web_hook/.env` | 삭제(`.env.example`로 대체) |
| `.gitignore` | `.env`와 실행 중 생성 파일 제외 |
| `package.json`, `package-lock.json` | 메타데이터·스크립트 추가, `underscore` → `lodash`, `uuid` 추가 |
| `oauth_server/config.js` | 필수 환경변수가 없으면 종료 |
| `oauth_server/main.js` | 루트 `.env`를 읽음 |
| `oauth_server/lib/server.js` | 토큰 만료·길이, 인증 우회 수정, 타이밍 안전 비교, 요청 횟수 제한, 파일 세션, 로그인 `POST` |
| `oauth_server/lib/db.js` | 원자적 쓰기, `tokens.json` 저장과 정리 |
| `oauth_server/lib/fileSessionStore.js` | 새 파일. 파일 기반 세션 저장소 |
| `oauth_server/lib/util.js` | 응답에서 비밀값 제거, `validateClientId`를 판정만 하는 함수로 변경 |
| `oauth_server/lib/login.html` | 외부 CDN 제거, `POST` 전송, 다크 모드 |
| `web_hook/lib/server.js` | 실제 토큰 검증, `401` 응답, 루트 `.env`를 읽음 |
| `web_hook/lib/tokenStore.js` | 새 파일. `tokens.json`에서 토큰 확인 |
| `web_hook/lib/connector.js` | 상태 푸시 대기열, 토큰 갱신 뒤 재시도, 명령별 예외 처리 |
| `web_hook/lib/db.js` | 원자적 쓰기, 캐시, 파일명 검증, 최신 콜백 하나만 유지 |
| `web_hook/lib/suroup.js` | EW11 자동 재접속, ESV 연결 제거 |
| `web_hook/lib/ezville.js` | 패킷 자르기 새로 작성, ACK 매칭, 주소 화이트리스트, 값 검증 |
| `web_hook/lib/checksum.js` | 쓰지 않는 함수 제거 |
| `web_hook/lib/dth.js` | ESV 프로파일 제거 |
| `web_hook/lib/esv/ezville.js` | 삭제 |
