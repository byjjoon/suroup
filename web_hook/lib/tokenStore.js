'use strict';
const fs = require('fs');
const path = require('path');
const tokensFile = path.join(__dirname, '../../oauth_server/tokens.json');

module.exports = {
	isValid(token) {
		try {
			const tokens = JSON.parse(fs.readFileSync(tokensFile, 'utf-8'));
			// tokens는 JSON.parse가 만든 객체라 Object.prototype을 상속한다. '__proto__'·
			// 'constructor' 같은 프로토타입 멤버 이름이 토큰으로 들어와도 조회 결과가
			// undefined가 아니므로, 자기 자신이 가진 키인지 먼저 확인한다.
			if (typeof token !== 'string' || !Object.prototype.hasOwnProperty.call(tokens, token)) {
				return false;
			}
			// 값은 만료 타임스탬프(ms)다. 그 외의 값(만료 시각이 없던 구버전 형식 `true`,
			// 손상된 값 등)은 유효 기간을 알 수 없으므로 유효하지 않은 것으로 본다.
			return Number(tokens[token]) > Date.now();
		} catch (err) {
			// 파일이 없는 것(설정/배포 문제)과 내용이 깨진 것(쓰기 도중 읽힘·수동 편집 실수)은
			// 원인이 전혀 다르므로 로그에서 구분한다. 정상 요청이 401로 거부되는 원인을
			// 추적할 때 이 구분이 없으면 진단이 어렵다.
			if (err.code === 'ENOENT') {
				console.error('token store missing:', tokensFile);
			} else {
				console.error('token store unreadable:', err.message);
			}
			return false;
		}
	}
};
