'use strict'
const _ = require('lodash');
const { connect } = require('net');

const type = process.env.type;
const reconnectDelay = Number(process.env.socket_reconnect_delay || 5000);

const connectSocket = ({ name, socketKey, options, modulePath, handlerKeys }) => {
	// 설정이 빠지면 예전에는 아무 로그 없이 조용히 돌아갔다. 그러면 "왜 기기가 하나도
	// 안 보이는지" 진단할 단서가 전혀 없으므로, 무엇이 비었는지 남기고 끝낸다.
	const missing = [];
	if( !options.host ) missing.push('ew11_host');
	if( !options.port ) missing.push('ew11_port');
	if( !type ) missing.push('type');
	if( missing.length ) {
		console.error(`[${new Date().toISOString()}] ${name} - .env 설정이 없어 연결하지 않습니다: ${missing.join(', ')}`);
		return;
	}

	let reconnectTimer = null;

	const scheduleReconnect = () => {
		if( reconnectTimer ) {
			return;
		}

		Socket[socketKey] = null;
		console.log(`[${new Date().toISOString()}] ${name} - reconnecting in ${reconnectDelay}ms.`);
		reconnectTimer = setTimeout(() => {
			reconnectTimer = null;
			openSocket();
		}, reconnectDelay);
	};

	const openSocket = () => {
		const resolvedPath = require.resolve(modulePath);
		delete require.cache[resolvedPath];

		const lib = require(modulePath);
		const { chop, parsing, save, setup } = lib;

		_.assign( Handler, _.pick( lib , handlerKeys));

		const socket = connect(options);
		Socket[socketKey] = socket;

		socket.on('connect', () => console.log(`[${new Date().toISOString()}] ${name} - connected [${options.host}:${options.port}]`));
		socket.on('end', () => console.log(`[${new Date().toISOString()}] ${name} - disconnected. [end]`));
		socket.on('close', hadError => {
			console.log(`[${new Date().toISOString()}] ${name} - disconnected. [close${hadError?':error':''}]`);
			scheduleReconnect();
		});
		socket.on('error', err => {
			console.log(`[${new Date().toISOString()}] ${name} - error`);
			console.error(`[${new Date().toISOString()}]`, err);
		});
		socket.on('timeout', () => {
			console.log(`[${new Date().toISOString()}] ${name} - connection timeout.`);
			socket.destroy(new Error(`${name} connection timeout`));
		});
		socket.setTimeout(90000);
		socket.setKeepAlive(true, 9000);

		[chop, parsing, save, setup].forEach(stream => {
			stream.on('error', err => {
				console.log(`[${new Date().toISOString()}] ${name} - stream error`);
				console.error(`[${new Date().toISOString()}]`, err);
				socket.destroy(err);
			});
		});

		socket
			.pipe(chop)
			.pipe(parsing)
			.pipe(save)
			.pipe(setup);
	};

	Socket[socketKey] = null;
	openSocket();
};

const EW11 = {
	host:process.env.ew11_host,
	port:process.env.ew11_port
};
connectSocket({
	name:'EW11',
	socketKey:'ew11',
	options:EW11,
	modulePath:'./'+type+'.js',
	handlerKeys:['light', 'thermostat', 'outlet', 'gas', 'breaker']
});
