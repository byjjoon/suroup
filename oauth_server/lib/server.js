// External Dependencies
const express = require('express');
const session = require('express-session');
const bodyParser = require('body-parser');
const _ = require('lodash');
const fs = require('fs');
const crypto = require('crypto');
const randomstring = require('randomstring');
const db = require('./db');
const FileSessionStore = require('./fileSessionStore');
// Internal Dependencies
const { CLIENT_SECRET, SESSION_SECRET } = require('../config');
const { validateAuthRequest, validateClientId } = require('./util');
const view = _.template(fs.readFileSync(`${__dirname}/login.html`).toString());
// authorization code는 OAuth2 관례상 단명해야 한다(교환되지 않은 채 무기한 남아있으면 안 됨).
const CODE_TTL_MS = 10 * 60 * 1000; // 10분
// access token 만료는 로그인 폼이 보낸 expires_in(기본 3600초)을 따르되, 터무니없는 값은 클램프한다.
const MIN_TOKEN_TTL_SEC = 60;
const MAX_TOKEN_TTL_SEC = 30 * 24 * 60 * 60; // 30일
const tokenTtlMs = (expiresIn) => {
    const sec = Number(expiresIn) || 3600;
    return Math.min(Math.max(sec, MIN_TOKEN_TTL_SEC), MAX_TOKEN_TTL_SEC) * 1000;
};

// 길이가 다르면 crypto.timingSafeEqual이 예외를 던지므로 먼저 길이를 맞춘 뒤 비교한다.
// (길이 자체가 새는 건 감수한다 - 비밀번호 길이보다 값 추측이 실질적 위협이다.)
function timingSafeEqualStr(a, b) {
    const bufA = Buffer.from(String(a));
    const bufB = Buffer.from(String(b));
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

// db.load()/loadTokens()가 돌려주는 객체는 JSON.parse가 만든 평범한 객체라 Object.prototype을
// 상속한다. 따라서 `obj[key] !== undefined`로 존재를 판정하면 '__proto__'·'constructor'·
// 'toString' 같은 프로토타입 멤버 이름이 그대로 통과해버린다. 실제로 이 때문에
// refresh_token=__proto__ 요청만으로 로그인 없이 access token이 발급되는 인증 우회가 있었다.
// 자기 자신이 실제로 가진 키인지만 확인한다.
function hasOwn(obj, key) {
    return typeof key === 'string' && Object.prototype.hasOwnProperty.call(obj, key);
}

// 매우 단순한 고정 윈도우 rate limiter. 별도 패키지 의존성 없이(web_hook/lib/ezville.js의
// in-memory throttle과 같은 스타일) 로그인/토큰 엔드포인트 무차별 대입을 늦춘다.
// 프로세스 재시작 시 초기화되는 건 감수한다 - 재시작 자체가 드물고, 이 앱은 단일 인스턴스다.
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15분
// 로그인(/oauth/auth)은 사람이, 토큰 발급(/oauth/token)은 SmartThings 클라우드가 호출한다.
// 예산을 공유하면 한쪽의 재시도가 다른 쪽을 막아버리므로(SmartThings 갱신이 몰리면 사용자가
// 로그인을 못 하고, 그 반대도 마찬가지) 버킷을 나눈다.
const RATE_LIMIT_MAX = { login: 10, token: 60 };
// 위조된 IP가 들어와도 메모리가 무한정 늘지 않도록 버킷당 항목 수에 상한을 둔다.
const RATE_LIMIT_MAX_ENTRIES = 10000;
// Map은 삽입 순서를 유지하므로 상한을 넘으면 가장 먼저 들어온 항목부터 버릴 수 있다.
// (이전 구현은 요청마다 전체 키를 순회해서, 항목이 늘수록 비용이 제곱으로 커졌다.)
const rateLimitState = { login: new Map(), token: new Map() };

function isRateLimited(bucket, ip) {
    const now = Date.now();
    const state = rateLimitState[bucket];
    const key = String(ip);

    const entry = state.get(key);
    if (entry && now - entry.windowStart <= RATE_LIMIT_WINDOW_MS) {
        entry.count++;
        return entry.count > RATE_LIMIT_MAX[bucket];
    }

    // 항목이 없거나 윈도우가 지났으면 새 윈도우를 시작한다.
    state.delete(key);
    state.set(key, { count: 1, windowStart: now });
    while (state.size > RATE_LIMIT_MAX_ENTRIES) {
        state.delete(state.keys().next().value);
    }
    return false;
}

const RETRY_AFTER_SEC = String(Math.ceil(RATE_LIMIT_WINDOW_MS / 1000));

// Custom OAuth Server
class OauthServer {

    constructor(config = {}) {
        this.config = config;

		const { code={}, refreshData={}, redirectUri='', codeRedirectUri={}, codeExpiresAt={} } = db.load();
        this.code = code;
        this.refreshData = refreshData;
        this.redirectUri = redirectUri;
        this.codeRedirectUri = codeRedirectUri;
        this.codeExpiresAt = codeExpiresAt;
        // 기동 시 만료된 토큰을 한 번 정리한다(로그인이 없으면 발급 시점 정리가 돌지 않으므로).
        this.issuedTokens = db.pruneExpiredTokens();

        this.expressApp = express();
        this.setMiddleWare();
        this.setRoutes();
    }

    setMiddleWare() {
        // 이 서버는 항상 index.js(같은 호스트의 리버스 프록시)를 통해서만 요청을 받는다.
        // 'loopback'으로 두면 루프백 주소에서 온 홉만 신뢰하므로, X-Forwarded-For에 값을
        // 끼워넣어 req.ip를 위조하는 시도가 통하지 않는다(숫자 1은 헤더의 마지막 값을 그대로
        // 믿기 때문에 위조가 가능했다). index.js가 클라이언트발 X-Forwarded-*를 지우고
        // xfwd로 새로 채우므로, 여기 도달하는 헤더에는 실제 클라이언트 IP 하나만 들어있다.
        this.expressApp.set('trust proxy', 'loopback');
        this.expressApp.use(bodyParser.urlencoded({
            extended: false
        }));
        this.expressApp.use(session({
            store: new FileSessionStore(),
            secret: SESSION_SECRET,
            resave: false,
            // false: 세션에 아무것도 쓰지 않은 요청(예: client_id/redirect_uri가 잘못된
            // /oauth/login 요청)은 세션 파일을 만들지 않는다. redirect_uri를 세션에 저장하는
            // 정상 로그인 플로우는 그 시점에 세션이 "수정"되므로 이 설정과 무관하게 계속 저장된다.
            saveUninitialized: false,
            cookie: {
                // 'auto': 요청이 실제 HTTPS(또는 신뢰된 프록시를 통한 HTTPS)일 때만 Secure를 붙인다.
                // 지금처럼 TLS 종단이 없는 평문 HTTP 환경에서는 false와 동일하게 동작해
                // 기존 로그인 플로우를 깨지 않으면서, 나중에 HTTPS가 추가되면 자동으로 안전해진다.
                secure: 'auto'
            }
        }));
    }
    setRoutes() {
        this.expressApp
            .get('/oauth/login', this.authenticationCallback.bind(this))
            .post('/oauth/auth', this.loginAsCallback.bind(this))
            .post('/oauth/token', this.tokenCallback.bind(this));

    }
	saveSession() {
		db.save({
			code: this.code,
			refreshData: this.refreshData,
			redirectUri: this.redirectUri,
			codeRedirectUri: this.codeRedirectUri,
			codeExpiresAt: this.codeExpiresAt
		});
	}
	resetSession() {
		this.code = {};
		this.refreshData = {};
		this.redirectUri = '';
		this.codeRedirectUri = {};
		this.codeExpiresAt = {};

		db.remove();
	}
	// 교환되지 않은 채 만료된 authorization code를 정리한다. 로그인/발급이 일어날 때만
	// 호출되므로(RS485 트래픽과 무관하게 드묾) 매번 전체 스캔해도 비용이 크지 않다.
	pruneExpiredCodes() {
		const now = Date.now();
		for (const code of Object.keys(this.codeExpiresAt)) {
			if (this.codeExpiresAt[code] <= now) {
				delete this.code[code];
				delete this.codeRedirectUri[code];
				delete this.codeExpiresAt[code];
			}
		}
	}
    authenticationCallback(request, response) {
        if (validateAuthRequest(request, response)) {
            const { redirect_uri, state } = request.query;
            request.session.redirect_uri = redirect_uri;
            this.redirectUri = redirect_uri;
            if (state) {
                request.session.client_state = state ;
            }
            response.send(view({
                query: request.query
            })).end();
        } else {
            response.status(400).end();
        }
    }
    tokenCallback(request, response) {
        if (isRateLimited('token', request.ip)) {
            return response.status(429).set('Retry-After', RETRY_AFTER_SEC).end();
        }
        if (!this.validateAccessTokenRequest(request, response)) {
            return response.end();
        }

        let code = null;
        const { body: { grant_type, refresh_token } } = request;
        if (grant_type === "refresh_token") {
            const refresh = refresh_token;
            const personData = this.refreshData[refresh];
            code = this.createToken(personData.name, personData.email, personData.expires_in, null);
            delete this.refreshData[refresh];
        } else {
            code = request.body.code;
        }

        const token = hasOwn(this.code, code) ? this.code[code] : undefined;
        const expiresAt = hasOwn(this.codeExpiresAt, code) ? this.codeExpiresAt[code] : undefined;
        const expired = expiresAt !== undefined && Date.now() > expiresAt;
        if (token === undefined || expired) {
            delete this.code[code];
            delete this.codeRedirectUri[code];
            delete this.codeExpiresAt[code];
            this.saveSession();
            return response.status(400).json({ error: 'invalid_grant' });
        }

        delete this.code[code];
        delete this.codeRedirectUri[code];
        delete this.codeExpiresAt[code];
        this.saveSession();
        console.log(`[${new Date().toISOString()}] [TOKEN] issued token, access_token=`, token.access_token, 'grant_type=', grant_type);
        response.send(token);
    }
    loginAsCallback(request, response) {
        if (isRateLimited('login', request.ip)) {
            return response.status(429).set('Retry-After', RETRY_AFTER_SEC).end();
        }
        const { body: { name, email, expires_in }, session: { client_state, redirect_uri } } = request;
		const { account_email, account_pass } = process.env;
		if( !account_pass || !timingSafeEqualStr(name, account_pass) ||
			!account_email || !timingSafeEqualStr(email, account_email) ){
            response.sendStatus(401);
		} else if (!redirect_uri) {
			response.status(400).end();
		} else {
			this.resetSession();

	        const code = this.createToken(name, email, expires_in, client_state, redirect_uri);
			let location = `${redirect_uri}${redirect_uri.includes('?') ? '&' : '?'}code=${code}`;
            if (client_state) {
	            location += "&state=" + client_state;
		    }
			response.writeHead(307, {
				"Location": location
            });
	        response.end();
		}
    }
    createToken(name, email, expires_in, client_state, redirectUri) {
        const code = "C-" + randomstring.generate(16);
        const accesstoken = "ACCT-" + randomstring.generate(32);
        const refreshtoken = "REFT-" + randomstring.generate(32);
        const id_token = "IDT-" + randomstring.generate(32);
        const token = {
            access_token: accesstoken,
            expires_in: expires_in,
            refresh_token: refreshtoken,
            id_token: id_token,
            state: client_state,
            token_type: "Bearer"
        };
        this.code[code] = token;
        this.codeRedirectUri[code] = redirectUri;
        this.codeExpiresAt[code] = Date.now() + CODE_TTL_MS;
        this.refreshData[refreshtoken] = {
            name: name,
            email: email,
            expires_in: expires_in
        };
        this.pruneExpiredCodes();

		// 메모리의 this.issuedTokens는 프로세스 시작 시점 스냅샷이라, 그 사이 파일이
		// 수동으로 수정됐으면(예: 죽은 토큰 정리) 여기서 그대로 덮어써서 되살릴 수 있다.
		// 매번 디스크에서 다시 읽어 병합한 뒤 저장해 이 문제를 막는다.
		this.issuedTokens = db.loadTokens();
		// 값 형식: 만료 타임스탬프(ms). 그 외의 값은 유효 기간을 알 수 없으므로 정리한다
		// (db.js의 pruneExpiredTokens, web_hook/lib/tokenStore.js와 같은 판정 기준).
		const now = Date.now();
		for (const key of Object.keys(this.issuedTokens)) {
			if (!(Number(this.issuedTokens[key]) > now)) {
				delete this.issuedTokens[key];
			}
		}
		this.issuedTokens[accesstoken] = now + tokenTtlMs(expires_in);
		db.saveTokens(this.issuedTokens);

		this.saveSession();
        return code;
    }
    validateAccessTokenRequest(request, response) {
        let success = true;
        let msg;
        const { body: { grant_type, client_id, client_secret, redirect_uri, refresh_token, code } }  = request;
        if (grant_type !== "authorization_code" && grant_type !== "refresh_token") {
            success = false;
            // X-Debug 응답 헤더에는 고정 문자열만 넣는다. 사용자 입력을 헤더 값에 그대로
            // 실으면 CR/LF가 섞였을 때 Node가 ERR_INVALID_CHAR를 던져 응답 없이 연결이
            // 끊기고(인증 없이 유발 가능), 서버 내부 값까지 노출된다.
            // 받은 값은 로그에만 남기되, 로그에 개행이 섞이지 않게 JSON으로 감싼다.
            console.log(`[${new Date().toISOString()}] [TOKEN] invalid grant_type:`, JSON.stringify(grant_type));
            msg = "invalid grant_type";
        }
        if (grant_type === "refresh_token") {
            if (!hasOwn(this.refreshData, refresh_token)) {
                success = false;
                msg = "invalid refresh token";
            }
        }
        if (!validateClientId(client_id)) {
            success = false;
            // validateClientId는 이제 응답을 직접 쓰지 않는 순수 판정 함수다(중복 writeHead로
            // 요청이 멈추는 버그를 없애기 위함). 응답은 아래 공통 처리부에서 한 번만 쓴다.
            msg = "invalid client_id";
        }
        // 단순 !== 비교는 조기 종료 특성상 타이밍 사이드채널에 노출된다. 로그인 자격
        // 증명과 같은 방식으로 맞춘다(길이가 다르면 즉시 false - 길이 노출은 감수).
        if (!timingSafeEqualStr(client_secret, CLIENT_SECRET)) {
            success = false;
            // 정답 client_secret은 응답에도, 로그에도 남기지 않는다. pm2 로그 파일은 기본
            // 권한이 644라 같은 호스트의 다른 사용자·프로세스가 읽을 수 있고, 잘못된 요청이
            // 올 때마다(스캐너 포함) 실제 시크릿이 계속 기록되어 사실상 평문 보관이 된다.
            // 진단에 필요한 최소 정보(값이 전달됐는지, 길이가 얼마인지)만 남긴다.
            const secretLen = String(client_secret == null ? '' : client_secret).length;
            console.log(`[${new Date().toISOString()}] [TOKEN] invalid client_secret (전달됨:${client_secret === undefined ? 'no' : 'yes'}, 길이:${secretLen})`);
            msg = "invalid client_secret";
        }
        // redirect_uri는 공유 필드(this.redirectUri)가 아니라 코드별로 저장된 값과 비교한다.
        // refresh_token 요청에는 보통 redirect_uri가 실리지 않으므로 authorization_code 교환에만 적용.
        const storedRedirectUri = hasOwn(this.codeRedirectUri, code) ? this.codeRedirectUri[code] : undefined;
        if (grant_type === "authorization_code" && storedRedirectUri !== redirect_uri) {
            success = false;
            // 서버가 기대하는 값(코드 발급 시 저장된 redirect_uri)을 응답으로 알려주지
            // 않는다 - 인증 없이 서버 설정을 캐낼 수 있게 된다.
            console.log(`[${new Date().toISOString()}] [TOKEN] redirect_uri mismatch: expected`, JSON.stringify(storedRedirectUri),
                'actual', JSON.stringify(redirect_uri));
            msg = "invalid redirect_uri";
        }
        if (!success) {
            console.log(`[${new Date().toISOString()}] [TOKEN] validation failed:`, msg);
            const params = {};
            if (msg) {
                params["X-Debug"] = msg;
            }
            response.writeHead(401, params);
        }
        return success;
    }
    launch() {
        const port = 7000; // must match index.js's proxy target for '/oauth'
        const hostname = this.config && this.config.hostname || 'localhost';
        this.expressApp.listen(port, hostname, (err) => {
            if (err) {
                return console.log(err);
            } else {
                return console.log(`Server is running at port ${port}`);
            }
        });
    }
};

module.exports = {
    OauthServer
};
