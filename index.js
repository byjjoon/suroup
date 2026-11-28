const express = require('express');
const { createProxyMiddleware:proxy } = require('http-proxy-middleware');
require('dotenv').config({ path: __dirname + '/.env' });
const { port } = process.env;

const app = express();

// 이 프록시는 origin-form 요청 대상(`/path`)만 다룬다. 오픈 프록시 스캐너가 흔히 보내는
// 절대 URI(`GET http://example.com/ HTTP/1.1`)나 `OPTIONS *`는 router가 target을 찾지 못해
// 예외가 나는데, http-proxy-middleware는 이 오류를 req/res 없이 emit한다. 그러면 내부
// logError가 req.headers를 읽다 터져서(dist/http-proxy-middleware.js) 요청 하나마다
// 스택 트레이스가 쌓이고 500이 응답된다. onError 옵션으로도 막을 수 없어(logError는
// 별도로 등록되어 그대로 실행된다), 프록시에 닿기 전에 걸러 400으로 거절한다.
app.use((req, res, next) => {
	if (!req.url.startsWith('/')) {
		return res.status(400).end();
	}
	next();
});

// 이 프로세스가 유일한 외부 진입점이므로, 클라이언트가 직접 보낸 X-Forwarded-* 헤더는
// 전부 신뢰할 수 없다. 그대로 흘려보내면 뒷단(oauth_server)이 req.ip / req.secure 를
// 공격자가 지정한 값으로 계산하게 되어 rate limit 우회로 이어진다.
// 여기서 지우고, 아래 xfwd 가 실제 소켓 주소를 보고 새로 채우게 한다.
app.use((req, res, next) => {
	// Node는 수신 헤더명을 소문자로 정규화하지만, 대소문자에 의존하지 않도록 비교한다.
	for (const name of Object.keys(req.headers)) {
		if (name.toLowerCase().startsWith('x-forwarded-')) delete req.headers[name];
	}
	next();
});

app.use(proxy({
	router: {
		'/oauth': 'http://localhost:7000',
		'/': 'http://localhost:3000',
	},
	changeOrigin: true,
	// 뒷단이 실제 클라이언트 IP를 알 수 있도록 X-Forwarded-For 등을 붙인다.
	// 이게 없으면 모든 요청이 127.0.0.1 로 보여 rate limit 예산을 전원이 공유하게 된다.
	xfwd: true,
}));
// 기본값은 실제 운영 포트(30110)와 맞춘다. 예전에는 30100이라 .env가 없거나 손상되면
// 조용히 다른 포트로 떠서 SmartThings 연동이 끊기고 원인을 찾기 어려웠다.
// 어떤 포트로 떴는지 로그로 남겨, 다음에 같은 상황이 생기면 바로 알 수 있게 한다.
const listenPort = port || 30110;
const server = app.listen(listenPort, () => {
	if( !port ) {
		console.warn(`[MAIN] .env에 port가 없어 기본값 ${listenPort}을 사용합니다.`);
	}
	console.log(`[MAIN] 프록시 대기 중 - 포트 ${listenPort}`);
});
// 바인딩 실패(포트 사용 중 등)는 기본적으로 처리되지 않은 'error' 이벤트라 스택
// 트레이스와 함께 죽는다. 원인을 한 줄로 알 수 있게 바꾼다(pm2가 재시작은 하지만,
// 로그만 봐서는 왜 안 뜨는지 알기 어려웠다).
server.on('error', (err) => {
	console.error(`[MAIN] 포트 ${listenPort} 바인딩 실패: ${err.code || err.message}`);
	process.exit(1);
});


