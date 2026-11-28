require('dotenv').config({ path: __dirname + '/../../.env' });
require('./global.js');
require('./suroup.js');

const { connector } = require('./connector');
const tokenStore = require('./tokenStore');
const express = require('express');
const bodyParser = require('body-parser');

class Webhook {
	constructor(options = {}) {
		this.config =  options;
		this.expressApp = express();
		this.setMiddleWare();
		this.setRoutes();
	}
	setMiddleWare() {
		this.expressApp.use(bodyParser.json({type: 'application/json'}));
	}
	setRoutes() {
		this.expressApp
			.post('/', (req, res) => {
				if(this.isValidToken(req.body.authentication)) {
					connector.handleHttpCallback(req, res)
				} else {
					res.status(401).end();
				}
			});
	}
	isValidToken(authentication) {
		return !!(authentication && authentication.token && tokenStore.isValid(authentication.token));
	}
	launch() {
		const port = 3000; // must match index.js's proxy target for '/'
		const hostname = this.config && this.config.hostname || 'localhost';
		this.expressApp.listen(port, hostname, (err) => {
			if (err) {
				return console.log(err);
			} else {
				return console.log(`Server is running at port ${port}`);
			}
		});
	}
}
module.exports = { Webhook };
