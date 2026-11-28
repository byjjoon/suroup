'use strict';
const fs = require('fs');
const path = require('path');
const session = require('express-session');

const sessionFile = path.join(__dirname, '..', 'sessions.json');
// 로그인 흐름(GET /oauth/login → POST /oauth/auth)은 길어야 몇 분 안에 끝나지만,
// 재시작 유예를 위해 여유 있게 1시간을 세션 유효 기간으로 둔다. 로그인 페이지만
// 열어보고 완료하지 않는 경우에도 세션이 남으므로, set()마다 오래된 항목을 함께
// 청소해 sessions.json이 무한정 늘어나지 않게 한다.
const SESSION_TTL_MS = 60 * 60 * 1000;

function readAll() {
	try {
		return JSON.parse(fs.readFileSync(sessionFile, 'utf-8'));
	} catch (err) {
		return {};
	}
}

// db.js와 같은 이유로 원자적으로 쓴다(비원자적 쓰기 중에 읽히면 잘린 JSON이 나온다).
function writeAll(sessions) {
	const tmp = `${sessionFile}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(sessions, null, 2), 'utf-8');
	fs.renameSync(tmp, sessionFile);
}

function pruneExpired(sessions) {
	const now = Date.now();
	for (const sid of Object.keys(sessions)) {
		const entry = sessions[sid];
		const savedAt = entry && entry.savedAt;
		if (!savedAt || now - savedAt > SESSION_TTL_MS) {
			delete sessions[sid];
		}
	}
	return sessions;
}

// 로그인 도중(/oauth/login → /oauth/auth) 프로세스가 재시작되면 MemoryStore는
// request.session.redirect_uri를 잃어버려 로그인 흐름이 400으로 끝난다. db.js와
// 같은 파일 기반 패턴으로 세션을 디스크에 저장해 재시작에도 살아남게 한다.
class FileSessionStore extends session.Store {
	get(sid, callback) {
		const entry = readAll()[sid];
		// entry.data가 있으면 새 형식, 없으면 이전 버전이 저장한 레거시 형식이므로 그대로 반환한다.
		callback(null, entry ? (entry.data || entry) : null);
	}

	set(sid, sessionData, callback) {
		const sessions = pruneExpired(readAll());
		sessions[sid] = { data: sessionData, savedAt: Date.now() };
		writeAll(sessions);
		callback && callback(null);
	}

	destroy(sid, callback) {
		const sessions = readAll();
		delete sessions[sid];
		writeAll(sessions);
		callback && callback(null);
	}
}

module.exports = FileSessionStore;
