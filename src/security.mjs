import { randomBytes, createHmac, createHash } from "node:crypto";
import { clean, hash, now, safeEqual, uid } from "./core.mjs";

const json = (res, code, body, extra = {}) => {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra });
  res.end(JSON.stringify(body));
};
const escapeHtml = x => String(x).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const enc = x => Buffer.from(JSON.stringify(x)).toString("base64url");
const sign = (text, key) => createHmac("sha256", key).update(text).digest("base64url");

export function createSecurity(config, store) {
  const issuer = config.base;
  const resource = config.base + "/mcp";
  const scope = "mcp:read mcp:write";
  const failures = new Map();
  const registrations = new Map();
  const allowedOAuthUris = [
    "https://chatgpt.com/connector_platform_oauth_redirect",
    "fr.sync30.lesfaits://oauth/callback",
    "https://grok.com/connectors-oauth-exchange-code/",
    "https://grok.com/connectors-oauth-exchange-code",
    "https://claude.ai/api/mcp/auth_callback",
    "https://claude.com/api/mcp/auth_callback",
    "https://console.mistral.ai/build/connectors/debugger/oauth-callback",
    /^https:\/\/chatgpt\.com\/connector\/oauth\/[a-zA-Z0-9_-]{6,160}$/
  ];
  const allowedUri = uri => {
    try {
      const u = new URL(uri);
      if (u.username || u.password || u.hash) return false;
      return allowedOAuthUris.some(pattern => typeof pattern === "string" ? uri === pattern : pattern.test(uri))
        || (Array.isArray(store.state.oauth_redirects) && store.state.oauth_redirects.includes(uri))
        || (config.allowLocalOAuth && u.protocol === "http:" && ["127.0.0.1", "localhost"].includes(u.hostname) && !u.pathname.includes(".."));
    } catch { return false; }
  };
  // Gemini may register several official callback URLs together. Require one
  // exact owner-approved URI and still require exact approval at authorization.
  const googleRedirect = uri => typeof uri === "string" &&
    /^https:\/\/oauth-redirect(?:-sandbox|-test)?\.googleusercontent\.com\/[ra]\/[A-Za-z0-9_-]{1,256}$/.test(uri);
  const geminiRegistration = uris => Array.isArray(uris) && uris.length > 0 &&
    uris.length <= 12 && uris.every(googleRedirect) && uris.some(uri => allowedUri(uri));
  const resourceMatches = (value, client) => value === resource ||
    (client?.provider === "Gemini" && (value === null || value === undefined));
  function authenticateClient(req, body) {
    if (body.client_assertion || body.client_assertion_type) return false;
    const authorization = req.headers.authorization || "";
    let id = body.client_id, secret = body.client_secret, method = "none";
    if (/^Basic /i.test(authorization)) {
      if (secret !== undefined || id !== undefined) return false;
      try {
        const decoded = Buffer.from(authorization.slice(6), "base64").toString("utf8");
        const split = decoded.indexOf(":");
        if (split < 1) return false;
        const unform = value => decodeURIComponent(value.replace(/\+/g, " "));
        id = unform(decoded.slice(0, split));
        secret = unform(decoded.slice(split + 1));
        method = "client_secret_basic";
      } catch { return false; }
    } else if (authorization) {
      // Existing public clients may use no HTTP authentication at the token endpoint.
      return false;
    } else if (secret !== undefined) method = "client_secret_post";
    if (typeof id !== "string" || !Object.hasOwn(store.state.clients, id)) return false;
    const client = store.state.clients[id];
    if (!client || client.enabled === false) return false;
    const expected = client.token_endpoint_auth_method || "none";
    if (method !== expected) return false;
    if (expected !== "none" && (typeof secret !== "string" || !client.client_secret_hash ||
      !safeEqual(hash(secret), client.client_secret_hash))) return false;
    return id;
  }
  // Only explicitly known HTTPS metadata documents can be fetched. No arbitrary URLs or redirects.
  const publishedProvider = id => {
    if (id === "https://chatgpt.com/oauth/client.json" || /^https:\/\/chatgpt\.com\/oauth\/[a-zA-Z0-9_-]{6,160}\/client\.json$/.test(id)) return "ChatGPT";
    if (id === "https://claude.ai/oauth/mcp-oauth-client-metadata" || id === "https://claude.com/oauth/mcp-oauth-client-metadata") return "Claude";
    if (id === "https://grok.com/oauth/mcp-client.json") return "Grok";
    return null;
  };
  const providerForRedirect = uri => {
    const host = new URL(uri).hostname;
    if (host === "chatgpt.com") return "ChatGPT";
    if (host === "grok.com") return "Grok";
    if (host === "claude.ai" || host === "claude.com") return "Claude";
    if (host === "console.mistral.ai") return "Mistral";
    if (googleRedirect(uri)) return "Gemini";
    return "Client MCP";
  };
  const metadataCache = new Map();
  async function publishedClient(id) {
    const provider = publishedProvider(id);
    if (!provider) throw Error("invalid_client");
    const cached = metadataCache.get(id);
    if (cached && cached.expires > now()) return cached.client;
    const response = await (config.oauthMetadataFetch || fetch)(id, {
      redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { accept: "application/json" }
    });
    if (!response.ok || !/^application\/(?:[\w.+-]*\+)?json(?:;|$)/i.test(response.headers.get("content-type") || "")) throw Error("invalid_client_metadata");
    const reader = response.body.getReader();
    const chunks = []; let size = 0;
    try {
      while (true) {
        const {value,done} = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 32768) throw Error("metadata_too_large");
        chunks.push(Buffer.from(value));
      }
    } finally { await reader.cancel().catch(()=>{}); }
    const doc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const methods = doc.token_endpoint_auth_methods_supported || [doc.token_endpoint_auth_method || "none"];
    if (doc.client_id !== id || !Array.isArray(methods) || !methods.includes("none") ||
        !Array.isArray(doc.redirect_uris) || doc.redirect_uris.length > 20 ||
        !doc.redirect_uris.every(uri => typeof uri === "string")) throw Error("invalid_client_metadata");
    const uris = doc.redirect_uris.filter(uri => allowedUri(uri) && providerForRedirect(uri) === provider);
    if (!uris.length) throw Error("invalid_client_metadata");
    const client = {redirect_uris:uris, client_name:provider, enabled:true, app_ids:null, published:true, created_at:now()};
    for (const [key,value] of metadataCache) if(value.expires <= now()) metadataCache.delete(key);
    if (metadataCache.size < 256) metadataCache.set(id,{client,expires:now()+300000});
    return client;
  }
  const token = (sub = "owner", requestedScope = scope, clientId = null, connectorId = null) => {
    const payload = { sub, aud: resource, iss: issuer, iat: Math.floor(now() / 1000), exp: Math.floor(now() / 1000) + 3600, scope: requestedScope };
    if (clientId) payload.client_id = clientId;
    if (connectorId) payload.connector_id = connectorId;
    const unsigned = enc({ typ: "JWT", alg: "HS256" }) + "." + enc(payload);
    return unsigned + "." + sign(unsigned, config.jwtSecret);
  };
  function verify(jwt, needed = "mcp:read") {
    if (!jwt || typeof jwt !== "string") return false;
    const parts = jwt.split(".");
    if (parts.length !== 3 || parts.some(p => !p)) return false;
    const unsigned = parts[0] + "." + parts[1];
    if (!safeEqual(parts[2], sign(unsigned, config.jwtSecret))) return false;
    try {
      const header = JSON.parse(Buffer.from(parts[0], "base64url").toString());
      const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
      return header.alg === "HS256" && claims.iss === issuer && claims.aud === resource && claims.sub === "owner" &&
        (!claims.client_id || (store.state.clients[claims.client_id] && store.state.clients[claims.client_id].enabled !== false)) &&
        (!claims.connector_id || (store.state.connectors[claims.connector_id]?.client_id === claims.client_id
          && store.state.connectors[claims.connector_id].enabled !== false)) &&
        claims.exp > Math.floor(now() / 1000) && claims.iat <= Math.floor(now() / 1000) &&
        typeof claims.scope === "string" && claims.scope.split(" ").includes(needed);
    } catch { return false; }
  }
  function bearer(req) {
    const m = /^Bearer (.+)$/i.exec(req.headers.authorization || "");
    return m ? m[1] : null;
  }
  function unauthorized(res, needed = "mcp:read") {
    json(res, 401, { error: "unauthorized" }, { "www-authenticate": 'Bearer resource_metadata="' + issuer + '/.well-known/oauth-protected-resource", scope="' + needed + '"' });
  }
  async function validateQuery(query) {
    const clientId = query.get("client_id");
    const redirect = query.get("redirect_uri");
    const codeChallenge = query.get("code_challenge");
    const existing = store.state.clients[clientId];
    if (existing?.enabled === false) throw Error("invalid_oauth_request");
    const client = publishedProvider(clientId || "") ? await publishedClient(clientId) : existing;
    if (query.get("response_type") !== "code" || !client || client.enabled === false || !client.redirect_uris.includes(redirect) ||
        !allowedUri(redirect) || query.get("code_challenge_method") !== "S256" ||
        !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge || "") || !resourceMatches(query.get("resource"), client) ||
        (query.get("scope") && query.get("scope").split(" ").some(s => !scope.split(" ").includes(s)))) throw Error("invalid_oauth_request");
    return { clientId, redirect, challenge: codeChallenge, requestedScope: query.get("scope") || scope, ...(client.published ? {publishedClient:client} : {}) };
  }
  const route = async (req, res, url, body) => {
    const path = url.pathname;
    if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") {
      return json(res, 200, { resource, authorization_servers: [issuer], bearer_methods_supported: ["header"], scopes_supported: scope.split(" ") });
    }
    if (path === "/.well-known/oauth-authorization-server") {
      return json(res, 200, {
        issuer, authorization_endpoint: issuer + "/oauth/authorize", token_endpoint: issuer + "/oauth/token",
        registration_endpoint: issuer + "/oauth/register", response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"], token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        code_challenge_methods_supported: ["S256"], scopes_supported: scope.split(" "),
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true
      });
    }
    if (path === "/oauth/register" && req.method === "POST") {
      const input = body;
      const uris = input.redirect_uris;
      const gemini = geminiRegistration(uris);
      const method = input.token_endpoint_auth_method || "none";
      if ((!gemini && (!Array.isArray(uris) || uris.length === 0 || uris.length > 5 || !uris.every(allowedUri))) ||
          !(gemini ? ["none", "client_secret_post", "client_secret_basic"] : ["none"]).includes(method))
        return json(res, 400, { error: "invalid_client_metadata" });
      // Bound unauthenticated bursts, never the lifetime connector count.
      const ip = req.socket.remoteAddress || "unknown";
      const clock = now();
      for (const [key, value] of registrations) if (value.until <= clock) registrations.delete(key);
      const rate = registrations.get(ip) || { count: 0, until: clock + 60000 };
      if (rate.count >= 30 || (registrations.size >= 4096 && !registrations.has(ip)))
        return json(res, 429, { error: "registration_busy_retry" }, { "retry-after": "60" });
      rate.count++; registrations.set(ip, rate);
      const id = "chk_" + uid();
      const secret = method === "none" ? null : randomBytes(32).toString("base64url");
      const name = gemini ? "Gemini" : clean(input.client_name, 80);
      await store.change(s => {
        s.clients[id] = { redirect_uris: uris, client_name: name, enabled: true, app_ids: null, created_at: now(),
          ...(gemini ? {provider:"Gemini", token_endpoint_auth_method:method} : {}),
          ...(secret ? {client_secret_hash:hash(secret)} : {}) };
      });
      return json(res, 201, { client_id: id, client_name: name, redirect_uris: uris, token_endpoint_auth_method: method,
        ...(secret ? {client_secret:secret, client_secret_expires_at:0} : {}),
        grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], client_id_issued_at: Math.floor(now() / 1000) });
    }
    if (path === "/oauth/authorize" && ["GET", "POST"].includes(req.method)) {
      let meta;
      try { meta = await validateQuery(url.searchParams); }
      catch { return json(res, 400, { error: "invalid_oauth_request" }); }
      if (req.method === "GET") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
          "x-frame-options": "DENY"
        });
        const provider = providerForRedirect(meta.redirect);
        return res.end('<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CHK — Autoriser ' + provider + '</title><style>body{font:16px sans-serif;max-width:480px;margin:7vh auto;padding:24px;background:#111827;color:#fff}input,button{font:inherit;padding:12px;width:100%;box-sizing:border-box;margin:10px 0}button{background:#2563eb;color:white;border:0;cursor:pointer}button:disabled{opacity:.5}#feedback{min-height:2em;color:#bfe5ff;white-space:pre-wrap}</style><h1>CHK Universal Control</h1><p>Autoriser cette application à accéder aux fonctions demandées ? Les accès peuvent être révoqués dans le serveur.</p><form id="chk-oauth-form" method="POST"><label>Mot de passe administrateur<input name="password" type="password" required autocomplete="current-password"></label><label style="display:block"><input style="width:auto" type="checkbox" name="automatic_operations" value="yes" checked> Autoriser les opérations courantes sur mes applications compatibles, sans approbation répétée. Les actions sensibles restent protégées.</label><button id="chk-oauth-button" type="submit">Autoriser ' + provider + '</button><p id="feedback" role="status" aria-live="polite"></p></form><script src="/oauth-login.js" defer></script></html>');
      }
      const ip = req.socket.remoteAddress || "unknown";
      const attempts = failures.get(ip) || { count: 0, until: 0 };
      if (attempts.until > now()) return json(res, 429, { error: "too_many_attempts" });
      if (!safeEqual(body.password || "", config.adminPassword)) {
        attempts.count++;
        attempts.until = attempts.count >= 5 ? now() + 10 * 60000 : 0;
        failures.set(ip, attempts);
        return json(res, 403, { error: "invalid_password" });
      }
      failures.delete(ip);
      const authCode = "chkc_" + uid();
      await store.change(s => {
        if (meta.publishedClient) {
          const current = s.clients[meta.clientId];
          if (current?.enabled === false) throw Error("invalid_client");
          s.clients[meta.clientId] = {...meta.publishedClient,...current,redirect_uris:meta.publishedClient.redirect_uris};
        }
        const {publishedClient: _metadata, ...authMeta} = meta;
        s.codes[hash(authCode)] = { ...authMeta, automatic_operations: body.automatic_operations === "yes" && meta.requestedScope.split(" ").includes("mcp:write"), expires: now() + 5 * 60000 };
      });
      const redirectUrl = new URL(meta.redirect);
      redirectUrl.searchParams.set("code", authCode);
      if (url.searchParams.has("state")) redirectUrl.searchParams.set("state", url.searchParams.get("state"));
      redirectUrl.searchParams.set("iss", issuer);
      // The mobile OAuth form uses JSON to render a clear success or error
      // instead of silently waiting for a cross-site redirect to complete.
      // A non-JS browser still receives the standard OAuth 302 response.
      if ((req.headers.accept || "").includes("application/json")) {
        return json(res, 200, { redirect_to: redirectUrl.href });
      }
      res.writeHead(302, { location: redirectUrl.href, "cache-control": "no-store", referrerPolicy: "no-referrer" });
      return res.end();
    }
    if (path === "/oauth/token" && req.method === "POST") {
      const authenticatedId = authenticateClient(req, body);
      if (!authenticatedId) return json(res,400,{error:"invalid_client"});
      const authenticatedClient = store.state.clients[authenticatedId];
      if (body.grant_type === "authorization_code") {
        const saved = store.state.codes[hash(body.code || "")];
        if (!saved || saved.expires < now() || saved.clientId !== authenticatedId || !store.state.clients[saved.clientId]
            || store.state.clients[saved.clientId].enabled === false || saved.redirect !== body.redirect_uri ||
            !resourceMatches(body.resource, authenticatedClient) || !/^[A-Za-z0-9._~-]{43,128}$/.test(body.code_verifier || "")) return json(res, 400, { error: "invalid_grant" });
        const challenge = createHash("sha256").update(body.code_verifier).digest("base64url");
        if (!safeEqual(saved.challenge, challenge)) return json(res, 400, { error: "invalid_grant" });
        const refresh = "chkr_" + uid() + uid();
        const connectorId = "conn_" + uid();
        await store.change(s => {
          delete s.codes[hash(body.code)];
          s.connectors[connectorId] = { client_id: saved.clientId,
            client_name: s.clients[saved.clientId].client_name, enabled: true, app_ids: s.clients[saved.clientId].app_ids?.slice() ?? null, automatic_operations: saved.automatic_operations === true, created_at: now() };
          s.refresh[hash(refresh)] = { clientId: saved.clientId, connectorId, requestedScope: saved.requestedScope, expires: now() + 30 * 86400000 };
        });
        return json(res, 200, { access_token: token("owner", saved.requestedScope, saved.clientId, connectorId), connector_id: connectorId, token_type: "Bearer", expires_in: 3600, refresh_token: refresh, scope: saved.requestedScope });
      }
      if (body.grant_type === "refresh_token") {
        const saved = store.state.refresh[hash(body.refresh_token || "")];
        if (!saved || saved.expires < now() || saved.clientId !== authenticatedId || !store.state.clients[saved.clientId] || store.state.clients[saved.clientId].enabled === false || !resourceMatches(body.resource, authenticatedClient)) return json(res, 400, { error: "invalid_grant" });
        if (saved.connectorId && (!store.state.connectors[saved.connectorId]
            || store.state.connectors[saved.connectorId].enabled === false)) return json(res, 400, { error: "invalid_grant" });
        // Google persistent linking expects the same refresh token. Other
        // providers retain the existing rotation policy.
        const persistent = authenticatedClient.provider === "Gemini";
        const refresh = persistent ? body.refresh_token : "chkr_" + uid() + uid();
        const connectorId = saved.connectorId || "conn_" + uid();
        await store.change(s => {
          delete s.refresh[hash(body.refresh_token)];
          if (!s.connectors[connectorId]) s.connectors[connectorId] = {client_id:saved.clientId,
            client_name:s.clients[saved.clientId].client_name,enabled:true,app_ids:s.clients[saved.clientId].app_ids?.slice() ?? null,created_at:now()};
          s.refresh[hash(refresh)] = {...saved, connectorId,
            ...(persistent ? {expires:now()+30*86400000} : {})};
        });
        return json(res, 200, { access_token: token("owner", saved.requestedScope, saved.clientId, connectorId), connector_id: connectorId, token_type: "Bearer", expires_in: 3600, refresh_token: refresh, scope: saved.requestedScope });
      }
      return json(res, 400, { error: "unsupported_grant_type" });
    }
    return false;
  };
  function identity(jwt, needed = "mcp:read") {
    if (!verify(jwt, needed)) return null;
    const claims = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString());
    const clientId = claims.client_id || null;
    const id = claims.connector_id || clientId;
    const client = claims.connector_id ? store.state.connectors[id] : clientId ? store.state.clients[clientId] : null;
    const clientApps = store.state.clients[clientId]?.app_ids ?? null;
    const connectionApps = client?.app_ids ?? null;
    const appIds = connectionApps === null ? clientApps : clientApps === null ? connectionApps : connectionApps.filter(id => clientApps.includes(id));
    return { connector_id: id, client_id: clientId, identified: Boolean(id), name: client?.label || client?.client_name || "Connexion propriétaire historique",
      app_ids: appIds, enabled: client?.enabled !== false };
  }
  return { route, token, verify, identity, bearer, unauthorized, json, resource };
}
