'use-strict';
const fs = require('fs');
const path = require('path');
const dataDirectory = __dirname+'/..';
const dataFile = path.join(dataDirectory, 'oAuth.json');
const tokensFile = path.join(dataDirectory, 'tokens.json');

// fs.writeFileSync는 파일을 먼저 비운 뒤 순차적으로 채우므로, 그 사이에 다른 프로세스가
// 읽으면 잘린 JSON을 받는다(실측: 297바이트 파일에서 동시 읽기의 약 4%가 JSON.parse 실패).
// 임시 파일에 다 쓴 뒤 rename으로 갈아끼우면, 읽는 쪽은 항상 이전 내용 아니면 새 내용
// 둘 중 하나만 보게 된다(같은 파일시스템 안에서 rename은 원자적이다).
// 임시 파일명에 PID를 넣어 여러 프로세스가 서로의 임시 파일을 덮어쓰지 않게 한다.
function writeFileAtomicSync(file, contents) {
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, contents, 'utf-8');
	fs.renameSync(tmp, file);
}

module.exports = {
	save(data) {
		writeFileAtomicSync(dataFile, JSON.stringify(data, null, 2));
	},
	remove() {
		try {
			fs.unlinkSync(dataFile);
		} catch (err) {
			console.error(err);
		}
	},
	load() {
		try {
			const json = fs.readFileSync(dataFile, 'utf-8');
			return JSON.parse(json);
		} catch (err) {
			return {
				code:{},
				refreshData:{},
				redirectUri:''
			};
		}
	},
	// issuedTokens는 코드/세션 상태(resetSession)와 무관하게 발급된 access_token을
	// 영구 보관하는 별도 저장소다. 웹훅 서버가 이 파일을 읽어 authentication.token을 검증한다.
	saveTokens(tokens) {
		writeFileAtomicSync(tokensFile, JSON.stringify(tokens, null, 2));
	},
	loadTokens() {
		try {
			return JSON.parse(fs.readFileSync(tokensFile, 'utf-8'));
		} catch (err) {
			return {};
		}
	},
	// 만료된 토큰을 파일에서 정리한다. 발급 시점(createToken)에도 정리하지만, 로그인이
	// 한동안 없으면 만료된 항목이 계속 쌓이므로 프로세스가 뜰 때도 한 번 훑는다.
	// 값은 만료 타임스탬프(ms)여야 한다. 그 외의 값(만료 시각이 없던 구버전 형식 `true`,
	// 손상된 값 등)은 유효 기간을 알 수 없으므로 유효하지 않은 것으로 보고 지운다.
	pruneExpiredTokens() {
		const tokens = this.loadTokens();
		const now = Date.now();
		let pruned = 0;
		for (const key of Object.keys(tokens)) {
			if (!(Number(tokens[key]) > now)) {
				delete tokens[key];
				pruned++;
			}
		}
		if (pruned) {
			this.saveTokens(tokens);
			console.log(`[${new Date().toISOString()}] [TOKENS] 만료된 토큰 ${pruned}개 정리`);
		}
		return tokens;
	}
}
