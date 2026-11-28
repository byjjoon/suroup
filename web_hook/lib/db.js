'use-strict';

const fs = require('fs');
const path = require('path');
const dataDirectory = __dirname+'/../../'+(process.env.data_directory || 'data');

// git은 빈 디렉터리를 추적하지 않으므로, 새로 배포된 환경엔 data 디렉터리 자체가 없을 수 있다.
// 없으면 readdirSync/writeFileSync가 그대로 예외를 던지므로(특히 최초 SmartThings 설치 시
// callbackAccessHandler → addCallback 경로에 try/catch가 없어 그대로 죽는다), 미리 보장한다.
fs.mkdirSync(dataDirectory, { recursive: true });

// RS485 패킷이 들어올 때마다(초당 수십 회) getCallbacks()가 호출되므로
// 디렉터리를 매번 읽지 않도록 캐시하고, add/remove 시에만 무효화한다.
let callbacksCache = null;

function readCallbacks() {
    return fs.readdirSync(dataDirectory)
        .filter(file => file.endsWith('.json'))
        .map(file => {
            try {
                return JSON.parse(fs.readFileSync(path.join(dataDirectory, file), 'utf-8'));
            } catch (err) {
                console.error('bad callback file', file, err.message);
                return null;
            }
        })
        .filter(Boolean)
}

module.exports = {
    addCallback(accessToken, data) {
        // 이 앱은 .env의 계정 하나로만 로그인하는 단일 설치 구조라, 콜백 등록도 항상
        // 최신 것 하나만 유효하다. 재로그인할 때마다 예전 등록이 지워지지 않고 계속 쌓여
        // 매번 실패하는 상태 푸시 요청을 만드는 문제가 있었다. 새 콜백을 등록할 때 그 외의
        // 등록은 전부 정리해서 이 문제가 다시 쌓이지 않게 한다.
        const target = filePath(accessToken); // 형식이 잘못됐으면 기존 파일을 건드리기 전에 먼저 예외를 던진다.
        for (const file of fs.readdirSync(dataDirectory)) {
            if (!file.endsWith('.json') || file === `${accessToken}.json`) continue;
            try {
                fs.unlinkSync(path.join(dataDirectory, file));
            } catch (err) {
                if (err.code !== 'ENOENT') throw err;
            }
        }
        // 비원자적 쓰기 중에 읽히면 잘린 JSON이 되므로(readCallbacks의 'bad callback file'
        // 로그 원인), 임시 파일에 쓴 뒤 rename으로 갈아끼운다.
        const tmp = `${target}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({accessToken, ...data}, null, 2), 'utf-8');
        fs.renameSync(tmp, target);
        callbacksCache = null;
    },

    removeCallback(accessToken) {
        try {
            fs.unlinkSync(filePath(accessToken))
        } catch (err) {
            if (err.code !== 'ENOENT') throw err;
        }
        callbacksCache = null;
    },

    getCallbacks() {
        if( !callbacksCache ) callbacksCache = readCallbacks();
        return callbacksCache;
    }
}

// accessToken은 SmartThings가 보내는 값을 그대로 파일명에 쓰므로, 우리가 발급하는
// 형식(ACCT-/REFT- 등 + 영숫자)을 벗어나는 값은 거부해 경로 조작(../ 등)을 막는다.
const SAFE_TOKEN = /^[A-Za-z0-9_-]+$/;

function filePath(accessToken) {
    if (typeof accessToken !== 'string' || !SAFE_TOKEN.test(accessToken)) {
        throw new Error(`invalid accessToken for callback file path: ${accessToken}`);
    }
    return path.join(dataDirectory, `${accessToken}.json`)
}
