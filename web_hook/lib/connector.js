"use strict";
const { SchemaConnector, StateUpdateRequest } = require("st-schema");

const _ = require('lodash');
const DTH = require('./dth');
const db = require('./db')

const { client_id, client_secret } = process.env;

const createEvent = (key, value, component='main') => {
	let event;
	switch(key) {
		case 'switch':
			event = {
				component,
				capability:'st.switch',
				attribute:'switch',
				value:value||'off'
			};
			break;
		case 'fanSpeed':
			event = {
				component,
				capability:'st.fanSpeed',
				attribute:'fanSpeed',
				value:value||0
			};
			break;
		case 'power':
			event = {
				component,
				capability:'st.powerMeter',
				attribute:'power',
				value:value||0
			};
			break;
		case 'setTemp':
			event = {
				component,
				capability:'st.thermostatHeatingSetpoint',
				attribute:'heatingSetpoint',
				value:value||0,
				unit:'C'
			};
			break;
		case 'curTemp':
			event = {
				component,
				capability:'st.temperatureMeasurement',
				attribute:'temperature',
				value:value||0,
				unit:'C'
			};
			break;
	}
	return event;
}

const notifyStateChange = async (externalId, original, changed, value) => {
	for (const item of db.getCallbacks()) {
		const deviceState = {
			externalDeviceId: externalId,
			states:[]
			};

		const { property } = value;
		_.map(property, (val, key) => {
			if( _.get(original, key) != _.get(changed, key) ){
				const ev = createEvent(key, val);
				if( ev ) deviceState.states.push(ev);
			}
		});

		if( !deviceState.states.length ) continue;

		let { accessToken, callbackAuthentication, callbackUrls } = item;
		const states = deviceState.states;

		// 요청마다 새 인스턴스를 만든다(STBase가 요청 ID를 새로 발급하므로 재시도가 원래
		// 요청과 구분된다). 실패는 던져서 호출부가 판단하게 한다.
		const push = async (auth) => {
			const request = new StateUpdateRequest(client_id, client_secret);
			const res = await request.updateState(callbackUrls, auth, [deviceState], async(refreshCallbackAuthentication) => {
				callbackAuthentication = refreshCallbackAuthentication;
				db.addCallback(accessToken, {callbackAuthentication, callbackUrls});
			});
			const text = await res.text();
			return text ? JSON.parse(text) : { success: true };
		};

		try {
			await push(callbackAuthentication);
			// 실패 로그만 남기던 예전엔, 401이 그 뒤로 저절로 풀렸는지 로그만으로 확인할
			// 방법이 없었다. 성공도 남겨서 다음 조사 때 대조할 수 있게 한다.
			console.log(`[${new Date().toISOString()}] Update State Success:`, externalId, states);
		} catch (err) {
			// 토큰(expiresIn 24시간)이 만료되는 순간 여러 기기가 동시에 푸시하면, 먼저 갱신에
			// 성공한 요청이 refreshToken을 회수시켜 나머지 요청의 갱신이 401로 실패한다.
			// 그 시점엔 저장소에 이미 새 토큰이 들어와 있으므로, 그것으로 한 번만 다시 보내면
			// 다음 푸시 주기(약 15초)를 기다리지 않고 즉시 복구된다.
			const stored = _.get(err, 'statusCode') === 401
				? db.getCallbacks().find(c => c.accessToken === accessToken)
				: null;
			const renewed = _.get(stored, 'callbackAuthentication');
			if( renewed && renewed.accessToken !== _.get(callbackAuthentication, 'accessToken') ){
				try {
					await push(renewed);
					console.log(`[${new Date().toISOString()}] Update State Success(갱신된 토큰으로 재시도):`, externalId, states);
					continue;
				} catch (retryErr) {
					console.error(`[${new Date().toISOString()}] Update State Fetch Error(재시도도 실패):`, externalId, states, retryErr);
					continue;
				}
			}
			// 시각과 대상 기기·속성을 같이 남겨야 시스템 로그와 대조해 원인을 조사할 수 있다.
			console.error(`[${new Date().toISOString()}] Update State Fetch Error:`, externalId, states, err);
		}
	}
};

// 상태 푸시가 응답 없이 매달려 있어도 그 기기의 다음 푸시가 영영 막히지 않도록 상한을 둔다.
// (Promise.race는 진행 중인 fetch를 취소하지는 못하지만, 큐는 다시 흐르게 된다.)
const STATE_PUSH_TIMEOUT_MS = 30000;
const withTimeout = (promise) => Promise.race([
	promise,
	new Promise((_resolve, reject) => {
		const t = setTimeout(() => reject(new Error(`state push timeout after ${STATE_PUSH_TIMEOUT_MS}ms`)), STATE_PUSH_TIMEOUT_MS);
		if( t.unref ) t.unref();   // 이 타이머 때문에 프로세스가 살아있지 않도록
	})
]);

// 기기별 상태 푸시 직렬화 + 병합.
// Proxy의 set 트랩은 동기라 await할 수 없어서, 예전에는 상태가 바뀔 때마다 fetch가
// 제한 없이 쌓였다(SmartThings가 느려지면 요청이 계속 누적). 또 같은 기기의 연속된
// 변화가 병렬로 나가면 도착 순서가 뒤바뀌어 옛 상태가 최종값으로 남을 수 있었다.
// 기기당 진행 중인 요청은 최대 1개로 두고, 그 사이에 쌓인 변화는 하나로 합친다
// (SmartThings에는 어차피 최신 상태만 전달되면 된다).
const stateDraining = new Set();   // 진행 중인 기기
const stateQueued = new Map();     // externalId -> { original, changed, value }

const scheduleStateChange = (externalId, original, changed, value) => {
	const pending = stateQueued.get(externalId);
	if( pending ) {
		// 아직 보내지 못한 변화가 있다. 시작점(original)은 그대로 두고 최신 값만 갱신해
		// 하나의 diff로 합친다 - 그래야 그동안의 변화가 빠짐없이 전달된다.
		pending.changed = changed;
		pending.value = value;
		return;
	}
	stateQueued.set(externalId, { original, changed, value });
	if( stateDraining.has(externalId) ) {
		return;   // 진행 중인 요청이 끝나면 이어서 처리된다
	}

	stateDraining.add(externalId);
	(async () => {
		try {
			while( stateQueued.has(externalId) ) {
				const job = stateQueued.get(externalId);
				stateQueued.delete(externalId);
				try {
					await withTimeout(notifyStateChange(externalId, job.original, job.changed, job.value));
				} catch (err) {
					console.error(`[${new Date().toISOString()}] Set Devices Error`, externalId, err.message);
				}
			}
		} finally {
			stateDraining.delete(externalId);
		}
	})();
};

devices = new Proxy({}, {
    set: function(target, externalId, value, receiver) {
        const previous = target[externalId];
        target[externalId] = value;

        const type = _.get(previous, 'type');
        if(type && client_id && client_secret){
            const original = _.get(previous, 'property');
            const changed = _.get(value, 'property');

            if( !_.isEqual(original, changed) ){
                scheduleStateChange(externalId, original, changed, value);
            }
        }
        return true;
    }
});

const connector = new SchemaConnector()
	.clientId(client_id)
	.clientSecret(client_secret)
	.discoveryHandler((accessToken, response) =>{
		_.map(devices, device => {
			if(DTH[device.type]){
				response
					.addDevice(device.id, device.id, DTH[device.type])
					.manufacturerName('Suroup')
					.modelName('Suroup '+device.type);
			} else {
				console.log('deviceprofile not found : '+device.type);
			}
		});	
	})
	.stateRefreshHandler((accessToken, response) => {
		_.map(devices, device => {
			const { id, property } = device;
			const states = _.compact(_.map(property, (val, key) => createEvent(key, val)));
			response.addDevice(id, states);
		});
	})
	.commandHandler((accessToken, response, st_devices) => {
		st_devices.map(({ externalDeviceId, deviceCookie, commands }) => {
			const { type=null } = _.get(devices, externalDeviceId, {});
			const sock = Socket.ew11;
			if( !type || !Handler[type] || !sock ){
				console.warn('unknown device or socket unavailable:', externalDeviceId, type);
				return;
			}

			_.map(commands, cmd=>{
				// 명령 하나가 실패해도 같은 배치의 다른 기기·명령까지 함께 유실되지
				// 않도록 개별로 감싼다(예전에는 여기서 예외가 나면 핸들러 전체가 중단됐다).
				try {
					let attribute, value, attr, unit;
					switch(cmd.capability) {
						case 'st.switch':
							attribute = 'switch';
							attr = 'switch';
							value = cmd.command;
						break;
						case 'st.thermostatHeatingSetpoint':
							attribute = 'setTemp';
							attr = 'heatingSetpoint';
							// arguments가 없거나 배열이 아닌 명령이 오면 예전에는 여기서
							// TypeError가 나면서 배치 전체가 날아갔다. 값이 없으면 아래
							// 조건에서 조용히 건너뛰도록 undefined로 둔다.
							value = Array.isArray(cmd.arguments) ? cmd.arguments[0] : undefined;
							if( typeof value === 'undefined' ){
								console.warn('setTemp 명령에 arguments가 없어 건너뜀:', externalDeviceId);
							}
							unit = 'C';
						break;
					}
					if( attribute && typeof value !== 'undefined' ){
						_.set(Handler[type](externalDeviceId, sock), attribute, value);

						let device = response.addDevice(externalDeviceId);
							device.addState(cmd.component, cmd.capability, attr, value, unit);
					}
				} catch (err) {
					console.error('명령 처리 실패:', externalDeviceId, cmd && cmd.capability, err.message);
				}
			});
	
		});
	})
	.callbackAccessHandler((accessToken, callbackAuthentication, callbackUrls) => {
		try {
			db.addCallback(accessToken, {callbackAuthentication, callbackUrls});
		} catch (err) {
			console.error('callbackAccessHandler - rejected:', err.message);
		}
	})
	.integrationDeletedHandler(accessToken => {
		try {
			db.removeCallback(accessToken);
		} catch (err) {
			console.error('integrationDeletedHandler - rejected:', err.message);
		}
	})

module.exports = {
	connector,
	createEvent,
	// 상태 푸시 큐 진단용. 상태 반영이 늦다고 느껴질 때 SmartThings 쪽이 밀리는 중인지
	// (draining이 오래 유지되는지) 확인할 수 있다.
	stateQueueSize: () => stateQueued.size,
	stateDrainingSize: () => stateDraining.size
};
