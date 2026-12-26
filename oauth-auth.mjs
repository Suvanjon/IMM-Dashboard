import fs from "fs";
import http from "http";
import path from "path";

const DIR = import.meta.dirname || process.cwd();
const CRED = JSON.parse(fs.readFileSync("C:/Users/user/.google-mcp/credentials.json", "utf8")).installed;
const PORT = 8789;
const REDIRECT = `http://localhost:${PORT}`;
const TOKEN_FILE = path.join(DIR, "google-token.json");
const AUTH_URL_FILE = path.join(DIR, "auth-url.txt");

const SCOPES = "https://www.googleapis.com/auth/spreadsheets";

const authUrl =
  "https://accounts.google.com/o/oauth2/auth?" +
  new URLSearchParams({
    client_id: CRED.client_id,
    redirect_uri: REDIRECT,
    response_type: "code",
    scope: SCOPES,
    access_type: "offline",
    prompt: "consent",
  }).toString();

fs.writeFileSync(AUTH_URL_FILE, authUrl);
console.log("AUTH_URL_START");
console.log(authUrl);
console.log("AUTH_URL_END");

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, REDIRECT);
  const code = u.searchParams.get("code");
  if (!code) {
    res.writeHead(400, { "Content-Type": "text/html" });
    res.end("<h1>No authorization code received</h1>");
    return;
  }
  try {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: CRED.client_id,
        client_secret: CRED.client_secret,
        redirect_uri: REDIRECT,
        grant_type: "authorization_code",
      }),
    });
    const tokens = await tokenRes.json();
    if (!tokens.refresh_token) {
      throw new Error("No refresh token returned: " + JSON.stringify(tokens));
    }
    fs.writeFileSync(
      TOKEN_FILE,
      JSON.stringify(
        {
          client_id: CRED.client_id,
          client_secret: CRED.client_secret,
          refresh_token: tokens.refresh_token,
        },
        null,
        2
      )
    );
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<h1>Authorization successful!</h1><p>You can close this window now.</p>");
    console.log("TOKEN_SAVED");
    setTimeout(() => {
      server.close();
      process.exit(0);
    }, 500);
  } catch (e) {
    res.writeHead(500, { "Content-Type": "text/html" });
    res.end("<h1>Authorization failed</h1><p>" + (e.message || String(e)) + "</p>");
    console.error("ERROR", e.message || String(e));
  }
});

server.listen(PORT, () => {
  console.error("OAuth callback listening on port " + PORT);
});
