require('dotenv').config({ path: __dirname + '/../.env' });
const { OauthServer } = require('./lib/server');
const app = new OauthServer();
app.launch();