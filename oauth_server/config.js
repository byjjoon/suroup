function required(name, value) {
    if (!value) {
        console.error(`Missing required environment variable: ${name}`);
        process.exit(1);
    }
    return value;
}

module.exports = {
    CLIENT_ID: required('oauth_id', process.env.oauth_id),
    CLIENT_SECRET: required('oauth_secret', process.env.oauth_secret),
    PERMITTED_REDIRECT_URLS: process.env.oauth_redirect_url ? process.env.oauth_redirect_url.split(",") :
      ["https://c2c-us.smartthings.com/oauth/callback",
      "https://c2c-eu.smartthings.com/oauth/callback",
      "https://c2c-ap.smartthings.com/oauth/callback",
      "https://c2c-globald.stacceptance.com/oauth/callback",
      "https://c2c-globals.smartthingsgdev.com/oauth/callback",
      "https://c2c-globald.smartthingsgdev.com/oauth/callback",
      "https://c2c-globala.stacceptance.com/oauth/callback",
      "https://api.smartthings.com/oauth/callback"],
    SESSION_SECRET: required('oauth_session_secret', process.env.oauth_session_secret)
};
