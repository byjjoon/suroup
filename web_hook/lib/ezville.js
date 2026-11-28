'use strict';
const _ = require('lodash');
const { Transform } = require("stream");
const { xorsum, addsum, hex2bin, hexStringToByte } = require("./checksum.js");

const DEBUG = true;
const HEADER = 'f7';
const TYPE = { LIGHT:'0e', GAS:'12', ELECMETER:'30', DOOR:'31', BREAKER:'33', THERMOSTAT:'36', POWEROUTLET:'39', UNKNOWN1:'40', UNKNOWN2:'60' };

const REQ_STATE='01', REQ_ATTR='0f', CMD_ONE='41', CMD_ALL='42', CMD_THERMOSTAT=['43','44','45','46','47'], CMD_BREAKER='43', CMD_ELEVATOR='44',
      ACK_STATE='81', ACK_ATTR='8f', ACK_CMD='c1', ACK_THERMOSTAT = ['c3','c4','c5','c6','c7'], ACK_BREAKER='c3', ACK_ELEVATOR='c4';

let ratelimit = {};
// 주소를 만들 수 없는 콘센트 경고를 프로세스당 한 번만 남기기 위한 플래그
// (RS485 패킷은 초당 수십 개라 매번 찍으면 로그가 폭주한다).
let unaddressableOutletWarned = false;
// BCD가 아닌 전력값 경고도 같은 이유로 프로세스당 한 번만 남긴다.
let badPowerWarned = false;

// 실제로 댁에 설치된 기기 주소만 인정한다(집마다 고정이라 바뀔 일이 거의 없다).
// RS485는 여러 기기가 공유하는 버스라 노이즈로 손상된 데이터가 우연히 체크섬(16비트,
// 1/65536)을 통과하면 존재하지 않는 유령 기기가 devices 목록에 생길 수 있다
// (실제 사례: 2026-09-19 devId=12/subId=15 오탐으로 가스밸브가 하나 더 없는데 "1215_f"가 생성됨).
// 기기를 실제로 새로 설치했다면 여기에 주소를 추가해야 인식된다.
// 콘센트는 개별 기기가 아니라 그룹(subId[0]) 단위로만 화이트리스트를 둔다. 그룹 패킷 안의
// 몇 번째 콘센트까지 실려 있는지는 EW11이 보내는 패킷 길이가 곧 근거라, 그룹 안의 콘센트가
// 스위치 변화가 한 번도 없어 로그에 찍히지 않았다는 이유로 개별 화이트리스트에 빠지면
// 실재하는 기기를 차단하게 된다(실제로 2026-09-20 배포 직후 3921_f/3931_f/3941_f/3992_f/3993_f가
// 이렇게 막혔다). 그룹 번호 자체가 화이트리스트를 통과했다면 그 안의 인덱스는 신뢰한다.
const KNOWN_ADDRESSES = {
	[TYPE.LIGHT]: new Set(['11', '12', '13', '14', '15']),
	[TYPE.THERMOSTAT]: new Set(['1f']),
	[TYPE.GAS]: new Set(['01']),
	[TYPE.BREAKER]: new Set(['01']),
	[TYPE.POWEROUTLET]: new Set(['1', '2', '3', '4', '5', '9']),
};

// 화이트리스트에 없는 주소 경고도 종류당 한 번만 남긴다(노이즈가 반복되면 로그가 폭주할 수 있다).
const unknownAddressWarned = new Set();
const warnUnknownAddress = (label, addr) => {
	const key = label + ':' + addr;
	if( !unknownAddressWarned.has(key) ) {
		unknownAddressWarned.add(key);
		console.warn(`EW11 - 화이트리스트에 없는 ${label} 주소라 무시함(노이즈로 인한 유령 기기 의심):`, addr);
	}
};
const isSocketWritable = socket => socket && !socket.destroyed && socket.writable;

const hexStringToPacket = (hexString) => {
	let header =  hexString.substring(0, 2);
	let devId =   hexString.substring(2, 4);
	let subId =   hexString.substring(4, 6);
	let command = hexString.substring(6, 8);

	let len =  parseInt(hexString.substring(8, 10), 16);
	let end =  10+(2*len);
	let data = hexString.substring(10, end);

	let src = hexString.substring(0, end);
	let xor = hexString.substring(end, end+2);
	let add = hexString.substring(end+2, end+4);
	if( add.length < 2 ) add = '';

	let checksum = {};
	    checksum.xor = xorsum(src);
	    checksum.add = addsum(src + checksum.xor);
	
	let parity = xor==checksum.xor && add==checksum.add;
		
	return { header, devId, subId, command, len, data, xor, add, size:hexString.length, hexString, checksum, parity };
}

const packetToThermostat = (packet) => {
	const { data } = packet;
	let err = data.substring(0,2);
	let heating =  data.substring(2,4);
	let outing =   data.substring(4,6);
	let reservation = data.substring(6,8);
	let hotwater = data.substring(8,10);
	let temperature = data.substring(10, data.length);

	let table = []
		table.push(hex2bin(heating));
		table.push(hex2bin(outing));
		table.push(hex2bin(reservation));
		table.push(hex2bin(hotwater));

	const thermostats = [];
	const count = table.length;
	for( let i=0, pad=8; i < pad; i++ ){
		let check='';
		for ( let j=0; j < count; j++ ) {
			check+=table[j].substr(pad-i-1, 1);
		}
		if( parseInt(check) > 0 ){
			let mode;
			switch (check) {
				case '1000': default: 
					//mode='heating'; break;
					mode='heat'; break;
				case '0100': 
					//mode='outing'; break;
					mode='off'; break;
				case '0010': 
					mode='reservation'; break;
				case '0001': 
					mode='hotwater'; break;
			}

			let setTemp = parseInt(temperature.substr(i*4, 2), 16);
			let curTemp = parseInt(temperature.substr((i*4)+2, 2), 16);

			thermostats.push({mode, setTemp, curTemp});
		}
	}

	return { err, heating, outing, reservation, hotwater, temperature, thermostats };
}

const packetToOutlet = (packet) => {
	const err_size = 2;
	const dev_size = 6;

	const { data } = packet;
	const sub_length = (data.length-err_size)/dev_size;

	let err = data.substring(0, err_size);
	let outlets = [];
	for( let i=0; i<sub_length; i++ ) {
		let dev = data.substr(err_size+(i*dev_size), dev_size );
		let state = parseInt(dev.substr(0,1), 16) % 2;
		// 전력값은 BCD라 10진으로 읽는다(의도된 동작). 다만 radix 없는 parseInt는 a~f를
		// 만나면 거기서 조용히 멈춰 엉뚱하게 작은 값을 돌려준다(예: '12a45' -> 12).
		// 유효한 BCD가 아니면 값을 지어내지 않고 null로 두어 호출부가 판단하게 한다.
		const raw = dev.substr(1,5);
		let power = /^\d{5}$/.test(raw) ? parseInt(raw, 10) / 10 : null;
		outlets.push({ state, power });
	}

	return { err, outlets };
}

let chopBuffer = '';
// 한 번의 transform 호출에서 헤더 후보를 시도할 수 있는 최대 횟수. 잡음이 심해 유효한
// 패킷을 계속 못 찾는 극단적인 경우에도 이 상한 덕분에 한 청크 처리가 무한정 길어지지
// 않는다 - 남은 버퍼는 다음 청크가 도착하면 이어서 처리된다.
const CHOP_MAX_ITERATIONS = 1000;

// chopBuffer는 hex 문자열이라 한 바이트가 2글자다. String#indexOf는 홀수 위치에서도
// 매치되는데(예: 0x1f 0x7a -> "1f7a"에서 인덱스 1), 그 위치를 헤더로 삼아 잘라내면
// 이후 모든 바이트가 반바이트씩 밀려 파싱이 계속 어긋난다. 짝수 위치에서만 찾는다.
const findHeader = (buf, from) => {
	for( let i = from + (from % 2); i + 1 < buf.length; i += 2 ) {
		if( buf[i] === 'f' && buf[i + 1] === '7' ) return i;
	}
	return -1;
};

const chop = new Transform({
	readableObjectMode: true,
	transform(chunk, encoding, callback) {
		chopBuffer += chunk.toString('hex');

		let searchFrom = 0;
		let pending = -1;   // 데이터가 모자라 판단을 미룬 첫 헤더 후보 위치
		let iterations = 0;

		while( true ) {
			if( ++iterations > CHOP_MAX_ITERATIONS ) {
				break;
			}

			const headerIndex = findHeader(chopBuffer, searchFrom);
			if( headerIndex < 0 ) {
				// 더 시도할 후보가 없다. 보류해 둔 후보가 있으면 그 앞은 잡음이므로
				// 버리고 거기서부터 다음 청크를 기다린다.
				chopBuffer = pending >= 0 ? chopBuffer.substring(pending) : '';
				break;
			}

			// 길이 필드까지 읽으려면 header+devId+subId+command+len = 10글자가 필요하다
			if( chopBuffer.length - headerIndex < 10 ) {
				if( pending < 0 ) pending = headerIndex;
				chopBuffer = chopBuffer.substring(pending);
				break;
			}

			const len = parseInt(chopBuffer.substring(headerIndex + 8, headerIndex + 10), 16);
			const end = headerIndex + 10 + (2 * len) + 4; // + data + xor(2) + add(2)

			if( chopBuffer.length < end ) {
				// 이 후보를 완성할 데이터가 아직 없다. 예전에는 여기서 그냥 멈췄는데,
				// 잡음이 만든 가짜 헤더 뒤에 큰 길이 바이트가 오면(예: f7 00 00 00 ff)
				// 524글자가 쌓일 때까지 뒤따르는 진짜 패킷들이 전부 대기했다.
				// 뒤쪽 후보를 먼저 시도해 보고, 그래도 없으면 그때 기다린다.
				if( pending < 0 ) pending = headerIndex;
				searchFrom = headerIndex + 2;
				continue;
			}

			const candidate = chopBuffer.substring(headerIndex, end);
			if( hexStringToPacket(candidate).parity ) {
				this.push( candidate );
				chopBuffer = chopBuffer.substring(end);
				searchFrom = 0;
				pending = -1;
			} else {
				// 여기의 'f7'은 진짜 헤더가 아니다(페이로드 안의 바이트) - 한 바이트 전진
				searchFrom = headerIndex + 2;
			}
		}

		callback();
	}
});

const parsing = new Transform({
	readableObjectMode: true,
	transform(chunk, encoding, callback) {
		let packet = hexStringToPacket(chunk.toString());
		if( packet.parity ){
			this.push( packet );
		} else {
			console.error('parity error :: ', packet);
		}

		callback();
	}
});

const save = new Transform({
	readableObjectMode: true,
	writableObjectMode: true,
	transform(packet, encoding, callback) {
		// ACK의 command는 원래 요청 command의 최상위 비트만 켠 값(예: 41→c1, 43→c3)이므로
		// 최상위 비트를 꺼서 원래 요청 command로 되돌려 addr 키에 포함시킨다.
		// devId+subId만으로 키를 잡으면 같은 장치에 명령 2개가 겹칠 때 서로의 ACK를 가로챈다.
		const requestCommand = _.padStart((parseInt(packet.command, 16) & 0x7f).toString(16), 2, '0');
		const addr = packet.devId + packet.subId + requestCommand;
		if( packet.command == ACK_CMD ) {
			if( packet.devId == TYPE.LIGHT ) {
				_.set(ack, addr, packet);
			} else
			if( packet.devId == TYPE.POWEROUTLET ) {
				_.set(ack, addr, packet);
			} else
			if( packet.devId == TYPE.GAS ) {
				_.set(ack, addr, packet);
			}
			if( packet.devId == TYPE.BREAKER ) {
				_.set(ack, addr, packet);
			}

		} else
		if( ACK_THERMOSTAT.indexOf( packet.command ) > -1 ) {
			if( packet.devId == TYPE.THERMOSTAT ) {
				_.set(ack, addr, packet);
			}
		}

		this.push( packet );
		callback();
	}
});

const setup = new Transform({
	writableObjectMode: true,
	transform(packet, encoding, callback) {
		if( packet.command == ACK_STATE ) {
			if( packet.devId == TYPE.LIGHT ) {
				if( !KNOWN_ADDRESSES[TYPE.LIGHT].has(packet.subId) ) {
					warnUnknownAddress('조명', packet.devId + packet.subId);
				} else {
					for(let i=1, max=packet.len; i<max; i++){
						const id = packet.devId+packet.subId+'_'+i;
						const state = packet.data.substr(i*2, 2);
						const device = {
							type: 'light',
							id,
							property: {
								switch:parseInt(state, 16)?'on':'off'
							}
						}

						_.set(devices, device.id, device);
					}
				}
			} else
			if( packet.devId == TYPE.THERMOSTAT ) {
				if( !KNOWN_ADDRESSES[TYPE.THERMOSTAT].has(packet.subId) ) {
					warnUnknownAddress('온도조절기', packet.devId + packet.subId);
				} else {
					const { thermostats } = packetToThermostat(packet);
					for(let i=0, max=thermostats.length; i<max; i++){
						const { mode, setTemp, curTemp } = thermostats[i];
						const id = packet.devId+packet.subId+'_'+(i+1);
						const device = {
							type: 'thermostat',
							id,
							property: {
								switch:mode=='heat'?'on':'off',
								mode, setTemp, curTemp
							}
						};

						_.set(devices, device.id, device);
					}
				}
			} else
			if( packet.devId == TYPE.POWEROUTLET ) {
				// 그룹 패킷(subId[1]=='f')은 그룹 번호(subId[0])만 화이트리스트로 검증한다.
				// 그룹 안에 콘센트가 몇 개나 실려 있는지는 EW11이 보내는 패킷 길이 자체가
				// 근거이므로, 개별 콘센트 단위로 화이트리스트를 두면 스위치 변화가 한 번도
				// 없었던(로그에 안 찍힌) 실재 콘센트까지 차단하게 된다. 비그룹 패킷은 subId
				// 전체를 그 기기 자신의 주소로 검증한다.
				const outletGroupKey = packet.subId[1] == 'f' ? packet.subId[0] : packet.subId;
				if( !KNOWN_ADDRESSES[TYPE.POWEROUTLET].has(outletGroupKey) ) {
					warnUnknownAddress('콘센트 그룹', packet.devId + packet.subId);
				} else {
					const { outlets } = packetToOutlet(packet);
					for(let i=0, max=outlets.length; i<max; i++){
						const { state, power: rawPower } = outlets[i];
						let id = packet.devId;
						if( packet.subId[1] == 'f'){
							// 그룹 패킷: i번째 콘센트는 개별 기기 subId[0]+(i+1) 에 해당한다.
							id += ( packet.subId[0]+(i+1)+'_f' );
						} else if( i > 0 ) {
							// 비그룹(개별 기기) 패킷에 콘센트가 2개 이상 실린 경우. 두 번째 이후
							// 콘센트를 가리키는 주소 규칙을 알 수 없어서, 예전에는 subId 뒤에 인덱스를
							// 덧붙여(예: 39112_f) ID를 만들었다. 그러면 outlet()이 그 ID로 명령을
							// 조립할 때 devId가 2바이트를 넘어 필드가 전부 밀린 패킷이 나간다.
							// 주소를 지어내는 대신 건너뛴다(관측되면 로그로 알 수 있게 남긴다).
							if( !unaddressableOutletWarned ) {
								unaddressableOutletWarned = true;
								console.warn('EW11 - 비그룹 콘센트 패킷에 예상치 못한 추가 콘센트(주소 규칙 불명, 건너뜀):', packet.hexString);
							}
							continue;
						} else {
							// 개별 기기 패킷의 첫 콘센트는 그 기기 자신(devId+subId)이다.
							id += ( packet.subId+'_f' );
						}
						// power가 null이면 이번 패킷의 전력값을 신뢰할 수 없다는 뜻이다.
						// 0으로 보고하면 "꺼져 있음"처럼 보이므로, 직전에 알던 값을 유지한다.
						const prevPower = _.get(devices, id + '.property.power');
						let power = rawPower;
						if( power === null ) {
							power = (typeof prevPower === 'number') ? prevPower : 0;
							if( !badPowerWarned ) {
								badPowerWarned = true;
								console.warn('EW11 - 콘센트 전력값이 BCD 형식이 아니라 직전 값을 유지:', packet.hexString);
							}
						}

						const device = {
							type: 'outlet',
							id,
							property: {
								switch:parseInt(state, 16)?'on':'off',
								power
							}
						};

						// switch 변화는 즉시 반영하고, power 변동만 있을 때만 15초로 스로틀.
						const prev = _.get(devices, id);
						const switchChanged = !prev || prev.property.switch !== device.property.switch;
						const throttled = _.get(ratelimit, id, 0) > Number(Date.now());

						if( switchChanged || !throttled ) {
							ratelimit[id] = Number(Date.now()) + 15000;
							_.set(devices, device.id, device);
						}
					}
				}

			} else
			if( packet.devId == TYPE.GAS ) {
				if( !KNOWN_ADDRESSES[TYPE.GAS].has(packet.subId) ) {
					warnUnknownAddress('가스밸브', packet.devId + packet.subId);
				} else {
					const id = packet.devId+packet.subId+'_f';
					const state = packet.data[3] == '1';
					const device = {
						type: 'gas',
						id,
						property: {
							switch:state?'on':'off'
						}
					};

					_.set(devices, device.id, device);
				}
			} else
			if( packet.devId == TYPE.BREAKER ) {
				if( !KNOWN_ADDRESSES[TYPE.BREAKER].has(packet.subId) ) {
					warnUnknownAddress('차단기', packet.devId + packet.subId);
				} else {
					const id = packet.devId+packet.subId+'_f';
					const flag = hex2bin(packet.data[3], 4);
					const state = flag[1] == '1';

					const device = {
						type: 'breaker',
						id,
						property: {
							switch:state?'on':'off'
						}
					};

					_.set(devices, device.id, device);
				}
			}

		}

		callback();
	}
});

const light = (id, socket) => {
	const [devId, idx] = id.split('_');
	let src = HEADER+devId+CMD_ONE+'03'+_.padStart(idx, 2, '0');

	return {
		set switch(value) {
			send(socket)(src + (value=='on'?'0100':'0000'));
		}
	}
}

const thermostat = (id, socket) => {
	const [devId, idx] = id.split('_');
	let src = HEADER;
	if( devId[3] == 'f' ) { //device group
		let groupId = devId[2];
		src += (TYPE.THERMOSTAT+groupId+idx);
	} else { //device one
		src += devId;
	}

	return {
		set switch(value) {
			send(socket)(src + (value=='on'?'430101':'450101'));
		},
		set setTemp(temp) {
			// SmartThings에서 온 값이 숫자가 아니면 `temp & 0xff`가 조용히 0이 되어(JS 비트연산
			// 규칙) 의도치 않게 난방을 0도로 설정하는 명령이 나갈 수 있다. 합리적인 난방 설정
			// 범위를 벗어나면 에러 없이 명령 자체를 무시한다.
			const value = Number(temp);
			if( !Number.isFinite(value) || value < 5 || value > 40 ) {
				console.warn('EW11 - setTemp 무시(범위를 벗어난 값):', temp);
				return;
			}
			send(socket)(src + '4401' + _.padStart((value & 0xff).toString(16), 2, '0'));
		}
	}
}

const outlet = (id, socket) => {
	const [ devId ] = id.split('_');
	let src = HEADER+devId+CMD_ONE+'01';

	return {
		set switch(value) {
			send(socket)(src + (value=='on'?'11':'10'));
		}
	}
}

const gas = (id, socket) => {
	const [ devId ] = id.split('_');
	let src = HEADER+devId+CMD_ONE+'0100';

	return {
		set switch(value) {
			if( value=='off' ){
				send(socket)(src);
			}
		}
	}
}

const breaker = (id, socket) => {
	const [ devId ] = id.split('_');
	let src = HEADER+devId+CMD_ONE+'01';

	return {
		set switch(value) {
			send(socket)(src + (value=='on'?'01':'00'));
		}
	}
}


// 조립된 명령이 온전한 패킷인지 확인한다. 기기 ID 형식이 어긋나면(예: devId가 2바이트가
// 아닌 경우) 필드가 한 칸씩 밀린 패킷이 만들어져 EW11이 전혀 다른 명령으로 해석할 수 있다.
// 조명·난방·콘센트·가스밸브·차단기 명령이 모두 이 함수를 지나므로 여기서 한 번에 막는다.
// 인자는 체크섬을 붙이기 전의 본문이다: HEADER + devId + subId + command + len + data
const isWellFormedCommand = (hexString) => {
	if( typeof hexString !== 'string' || !/^[0-9a-f]+$/.test(hexString) ) return false;
	if( hexString.length % 2 !== 0 ) return false;   // 바이트 경계가 맞아야 한다
	if( hexString.length < 10 ) return false;        // header+devId+subId+command+len 최소 길이
	if( hexString.substring(0, 2) !== HEADER ) return false;
	const len = parseInt(hexString.substring(8, 10), 16);
	return hexString.length === 10 + (2 * len);      // 선언한 길이와 실제 데이터 길이가 일치
};

const send = (socket) => (hexString, checksum=true) => {
	if( !isSocketWritable(socket) ) {
		console.log('EW11 - command skipped because socket is not connected.');
		return;
	}

	// 실기기로 나가는 경로이므로, 형식이 어긋나면 보내지 않고 로그만 남긴다
	// (온도 범위 검증과 같은 방침 - 조용히 잘못된 명령을 내보내지 않는다).
	if( checksum && !isWellFormedCommand(hexString) ) {
		console.warn('EW11 - 형식이 잘못된 명령이라 전송하지 않음:', hexString);
		return;
	}

	if( checksum ) {
			let xor = xorsum(hexString);
			let add = addsum(hexString+xor);

			hexString = hexString+xor+add;
	}

	const packet = hexStringToPacket(hexString);
	const addr = packet.devId+packet.subId+packet.command;

	_.unset(ack, addr);
	let count = 0;

	function intervalFunc() {
		let response = _.get(ack, addr);
		if( !isSocketWritable(socket) || !_.isEmpty(response) || count >= 7) {
			_.unset(ack, addr);
			clearInterval(this);
		} else {
			count++;
			socket.write(hexStringToByte(hexString));
		}
	}
	setInterval(intervalFunc, 100);
}

// send는 이 모듈 안에서만 쓰인다(각 기기 setter가 호출). suroup.js는 chop/parsing/save/setup과
// handlerKeys(light/thermostat/outlet/gas/breaker)만 가져가므로 export에서 뺀다.
module.exports = {chop, parsing, save, setup, light, thermostat, outlet, gas, breaker};
