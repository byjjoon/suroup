const _ = require('lodash');
const { CLIENT_ID, PERMITTED_REDIRECT_URLS } = require('../config');

// 응답 작성은 호출부(validateAuthRequest / validateAccessTokenRequest)에서 한 곳에만 하도록
// 순수 판정 함수로 둔다. 이전에는 여기서 직접 response.writeHead를 호출했는데, 호출부가
// 실패 시 또 한 번 writeHead를 호출해 ERR_HTTP_HEADERS_SENT로 요청이 멈추는 버그가 있었다.
function validateClientId(actualClientId) {
    if (actualClientId === CLIENT_ID) {
        return true;
    }
    // 기대값(CLIENT_ID)은 로그에도 남기지 않는다 - server.js의 client_secret 로그와 같은
    // 이유이고, 기대값은 .env에서 확인하면 되므로 진단에 손해가 없다. 받은 값만 남긴다.
    console.log(`[${new Date().toISOString()}] [TOKEN] invalid client_id:`, actualClientId);
    return false;
}

function validateAuthRequest(request, response) {
    const actualClientId = request.query.client_id;
    if (!validateClientId(actualClientId)) {
      response.writeHead(401, {
        "X-Debug": "invalid client_id"
      });
      return false;
    }
    // X-Debug 응답 헤더에는 고정 문자열만 넣는다(server.js의 grant_type 처리와 같은 이유).
    // 받은 값은 로그에만, 개행이 섞이지 않게 JSON으로 감싸 남긴다.
    if (request.query.response_type !== "code") {
      console.log(`[${new Date().toISOString()}] [TOKEN] invalid response_type:`, JSON.stringify(request.query.response_type));
      response.writeHead(401, {
        "X-Debug": "invalid response_type"
      });
      return false;
    }
    if (request.query.redirect_uri && ! _.includes(PERMITTED_REDIRECT_URLS, request.query.redirect_uri)) {
      // 허용된 redirect_uri 목록 전체를 응답에 실어 보내지 않는다 - 인증 없이 서버
      // 설정을 통째로 읽어갈 수 있게 된다.
      console.log(`[${new Date().toISOString()}] [TOKEN] redirect_uri not permitted:`, JSON.stringify(request.query.redirect_uri));
      response.writeHead(401, {
        "X-Debug" : "invalid redirect_uri"
      });
      return false;
    }
    return true;
}

module.exports = {
  validateClientId,
  validateAuthRequest
};