import { deviceConsent, permissionView, connectorPermission, ownerReportPermission, ownerReportPermissionView, ownerAutomaticOperations } from "./autonomy.mjs";
import { SERVER_VERSION } from "./version.mjs";
import { createServer as httpServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Store, clean, safeEqual } from "./core.mjs";
import { createRenderPower } from "./render-power.mjs";
import { createSecurity } from "./security.mjs";
import { createAI } from "./ai.mjs";
import { createMCP } from "./mcp.mjs";
import { createGodotBridge } from "./godot.mjs";
import { createCryptoModule } from "./crypto.mjs";
import { createMarketResearch } from "./crypto-markets.mjs";
import { createCryptoMarket } from "./crypto-market.mjs";
import { createCryptoMonitor } from "./crypto-monitor.mjs";
import { createApplicationRouter } from "./app-router.mjs";

const baseConfig = () => ({
  port: Number(process.env.PORT || 8787), host: process.env.HOST || "127.0.0.1",
  base: (process.env.PUBLIC_BASE_URL || "http://localhost:8787").replace(/\/$/, ""),
  adminPassword: process.env.ADMIN_PASSWORD || "",
  jwtSecret: process.env.JWT_SECRET || "",
  file: process.env.DATA_FILE || "./data/server.json",
  xdebtFile: process.env.XDEBT_DATA_FILE || "",
  legacyUrl: process.env.CHK_LEGACY_MCP_URL || "",
  ollamaUrl: process.env.OLLAMA_URL || "",
  ollamaModel: process.env.OLLAMA_MODEL || "qwen3:1.7b",
  allowLocalOAuth: process.env.ALLOW_LOCAL_OAUTH === "true",
  lesfaitsToken: process.env.LESFAITS_TOKEN || "",
  lesfaitsConnectorIds: process.env.LESFAITS_CONNECTOR_IDS || ""
});
async function readBody(req, limit = 32768) {
  const pieces = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > limit) throw Error("body_too_large");
    pieces.push(part);
  }
  const str = Buffer.concat(pieces).toString("utf8");
  if (!str) return {};
  if ((req.headers["content-type"] || "").startsWith("application/x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(str));
  return JSON.parse(str);
}
export async function buildServer(opts = {}) {
  const config = { ...baseConfig(), ...opts };
  if (config.adminPassword.length < 16 || config.jwtSecret.length < 32 || !/^https?:\/\/[^/]+$/.test(config.base)) throw Error("Configurez ADMIN_PASSWORD (16+), JWT_SECRET (32+) et PUBLIC_BASE_URL");
  if (!config.base.startsWith("https://") && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(config.base)) throw Error("HTTPS requis en production");
  const store = await new Store(config.file).init();
  const security = createSecurity(config, store);
  const renderPower = createRenderPower({
    key: opts.renderPowerKey ?? process.env.CHK_RENDER_POWER_TOKEN ?? "",
    dedicated: opts.renderPowerDedicated ?? (process.env.CHK_RENDER_DEDICATED_SERVICE === "srv-da4l58gjo6nc73db9j00"),
    request: opts.renderPowerFetch
  });
  const ai = createAI(config, store);
  const godot = createGodotBridge();
  const crypto = createCryptoModule(store);
  const markets = createMarketResearch();
  const advancedMarket = createCryptoMarket();
  const monitor = createCryptoMonitor(store, crypto);
  const appRouter = await createApplicationRouter(config);
  appRouter.lesfaits.setOAuthVerifier(accessToken => {
    if (!security.verify(accessToken,"mcp:write")) return false;
    const identity=security.identity(accessToken,"mcp:write");
    return Boolean(identity?.identified && identity?.name==="LES FAITS — SYNC 30");
  });
  const loginFailures = new Map();
  async function legacyCall(tool, args) {
    if (!config.legacyUrl) throw Error("legacy_not_configured");
    if (!["server_info", "android_status", "android_command"].includes(tool)) throw Error("legacy_tool_forbidden");
    const ctrl = new AbortController();
    const timeout = setTimeout(() => ctrl.abort(), 50000);
    try {
      const reply = await fetch(config.legacyUrl, {
        method: "POST", redirect: "error", signal: ctrl.signal,
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } })
      });
      if (!reply.ok) throw Error("legacy_http_" + reply.status);
      const packet = await reply.json();
      if (packet.error || packet.result?.isError) throw Error("legacy_tool_error");
      const value = packet.result?.content?.find(c => c.type === "text")?.text;
      try { return JSON.parse(value); } catch { return { text: String(value || "").slice(0, 4000) }; }
    } finally { clearTimeout(timeout); }
  }
  async function approveTask(id) {
    const job = await store.approve(id);
    if (job.app_id === "godot-local") {
      // A write never repeats silently after a lost or timed-out response.
      await store.markLegacy(id, null, "leased");
      try {
        const result = await godot.execute(job.action, job.args);
        return await store.markLegacy(id, result, result.ok === false ? "failed" : "completed");
      } catch (error) {
        return await store.markLegacy(id, { error: String(error.message).slice(0, 160), execution_state: "unknown", retry_command: false }, "unknown");
      }
    }
    if (job.app_id !== "chk-legacy") return job;
    // Mark as executing before outbound call: timeout/crash must NOT auto-repeat a write.
    await store.markLegacy(id, null, "leased");
    try {
      const reply = await legacyCall("android_command", job.args);
      return await store.markLegacy(id, reply, "completed");
    } catch (e) {
      return await store.markLegacy(id, { error: e.message, execution_state: "unknown", retry_command: false }, "unknown");
    }
  }
  const mcp = createMCP(config, store, security, ai, legacyCall, approveTask, godot, crypto, markets, advancedMarket, monitor, appRouter.lesfaits, appRouter.subtitles);
  const json = security.json;
  const server = httpServer(async (req, res) => {
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-frame-options", "DENY");
    const url = new URL(req.url, config.base);
    try {
      if (url.pathname === "/chk-power/v1/render") {
        const denied = (code, reason) => json(res, code, {state:"error", enabled:null, dedicated:false, code:reason});
        if (!["GET", "POST"].includes(req.method)) return denied(405, "method_not_allowed");
        const identity = security.identity(security.bearer(req), "mcp:write");
        if (!identity) return denied(401, "owner_login_required");
        if (identity.client_id || identity.connector_id) return denied(403, "owner_login_required");
        if (url.search || (req.headers.origin && req.headers.origin !== config.base)) return denied(403, "invalid_origin_or_query");
        let target;
        if (req.method === "POST") {
          if (req.headers["x-chk-power"] !== "1" || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] || ""))
            return denied(415, "explicit_json_required");
          let body;
          try { body = await readBody(req, 256); } catch { return denied(400, "invalid_body"); }
          if (!body || typeof body !== "object" || Object.keys(body).length !== 1 || typeof body.enabled !== "boolean")
            return denied(400, "expected_enabled_boolean");
          target = body.enabled;
        }
        const [code, snapshot] = await renderPower(target);
        return json(res, code, snapshot);
      }
      if (req.method === "GET" && url.pathname === "/health") return json(res, 200, { status: "ok", service: "CHK Universal Control", version: SERVER_VERSION, browser_protocol: 2 });
      if (req.method === "GET" && url.pathname === "/") { res.writeHead(302, { location: "/chat" }); return res.end(); }
      if (req.method === "GET" && url.pathname === "/chat") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'" });
        return res.end(await readFile(fileURLToPath(new URL("../public/chat.html", import.meta.url)), "utf8"));
      }
      if (req.method === "GET" && url.pathname === "/oauth-login.js") {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
        return res.end(await readFile(fileURLToPath(new URL("../public/oauth-login.js", import.meta.url)), "utf8"));
      }
      if (req.method === "GET" && url.pathname === "/chat.js") {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
        return res.end(await readFile(fileURLToPath(new URL("../public/chat.js", import.meta.url)), "utf8"));
      }
      const body = ["POST", "PUT", "PATCH"].includes(req.method) ? await readBody(req, appRouter.isApplicationPath(url.pathname) ? appRouter.bodyLimit(url.pathname) : /^\/api\/agent\/[a-f0-9-]{36}\/result$/.test(url.pathname) ? 350000
        : ["/mcp", "/api/tasks"].includes(url.pathname) ? 100000 : 32768) : {};
      if (appRouter.isApplicationPath(url.pathname)) return appRouter.handle(req, res, url, body, json);
      const oauth = await security.route(req, res, url, body);
      if (oauth !== false) return;
      if (req.method === "POST" && url.pathname === "/api/login") {
        const ip = req.socket.remoteAddress || "unknown";
        const fail = loginFailures.get(ip) || { count: 0, until: 0 };
        if (fail.until > Date.now()) return json(res, 429, { error: "too_many_attempts" });
        if (!safeEqual(body.password || "", config.adminPassword)) {
          fail.count++;
          if (fail.count >= 5) fail.until = Date.now() + 600000;
          loginFailures.set(ip, fail);
          return json(res, 401, { error: "invalid_credentials" });
        }
        loginFailures.delete(ip);
        return json(res, 200, { access_token: security.token() });
      }
      if (url.pathname === "/mcp") {
        if (req.method !== "POST") return json(res, 405, { error: "POST_required" }, { allow: "POST" });
        return mcp(body, req, res);
      }
      if (req.method === "POST" && url.pathname === "/api/onboard") return json(res, 201, await store.joinApp(body));
      if (url.pathname.startsWith("/api/agent/")) {
        const bits = url.pathname.split("/");
        const id = bits[3];
        const credential = security.bearer(req);
        if (!store.appAuthorized(id, credential)) return json(res, 401, { error: "app_auth_required" });
        if (bits[4] === "permissions" && req.method === "PUT")
          return json(res, 200, await deviceConsent(store, id, body));
        if (bits[4] === "capabilities" && req.method === "PUT")
          return json(res, 200, store.state.apps[id]?.name === "CHK Agent Browser Android · Local 3"
            ? await store.extendBrowserCapabilities(id, body)
            : store.state.apps[id]?.name === "CHK Crypto Analyse 2"
              ? await store.extendCryptoCapabilities(id, body)
              : await store.extendCapabilities(id, body));
        if (bits[4] === "poll" && req.method === "GET") {
          if (store.state.apps[id]?.name !== "CHK Agent Browser Android · Local 3" || !url.searchParams.has("wait_ms"))
            return json(res, 200, { task: await store.poll(id) });
          const requested = url.searchParams.get("wait_ms");
          if (!/^\d{1,6}$/.test(requested)) throw Error("invalid_wait_ms");
          const waitMs = Math.min(Number(requested), 5500);
          const disconnected = new AbortController();
          const close = () => disconnected.abort();
          res.once("close", close);
          try {
            const task = await store.poll(id, waitMs, disconnected.signal);
            if (!res.destroyed) return json(res, 200, { task, wait_supported: true });
            return;
          } finally { res.off("close", close); }
        }
        if (bits[4] === "result" && req.method === "POST") return json(res, 200, { task: await store.result(id, body.task_id, body.result) });
        return json(res, 404, { error: "unknown_agent_endpoint" });
      }
      const needed = req.method === "GET" ? "mcp:read" : "mcp:write";
      if (url.pathname.startsWith("/api/") && !security.verify(security.bearer(req), needed)) return security.unauthorized(res, needed);
      // The local owner dashboard manages bindings; ordinary connectors use their scoped MCP tools.
      if (url.pathname.startsWith("/api/") && security.identity(security.bearer(req))?.client_id)
        return json(res, 403, { error: "owner_dashboard_required" });
      const pageOptions = () => ({ offset: Number(url.searchParams.get("offset") || 0),
        limit: Number(url.searchParams.get("limit") || 25), query: url.searchParams.get("query") || "" });
      if (req.method === "GET" && url.pathname === "/api/maintenance") {
        const apps=store.listApps(false), jobs=Object.values(store.state.jobs), counts={};
        for(const j of jobs)counts[j.state]=(counts[j.state]||0)+1;
        return json(res,200,{version:SERVER_VERSION,uptime_seconds:Math.round(process.uptime()),apps:apps.length,online:apps.filter(a=>a.online===true).length,connectors:Object.keys(store.state.connectors).length,tools:apps.reduce((n,a)=>n+a.capabilities.length,0),jobs:counts,active_jobs:(counts.queued||0)+(counts.leased||0),memory_mb:Math.round(process.memoryUsage().rss/1048576)});
      }
      if (req.method === "GET" && url.pathname === "/api/apps") return json(res, 200, store.appsPage(pageOptions(), null, Boolean(config.legacyUrl)));
      if (req.method === "GET" && url.pathname === "/api/permissions") return json(res, 200, permissionView(store, null));
      if (req.method === "GET" && url.pathname === "/api/report-permissions") return json(res, 200, ownerReportPermissionView(store));
      if (req.method === "PUT" && url.pathname === "/api/report-permissions") {
        if (typeof body.app_id !== "string" || typeof body.connector_id !== "string") throw Error("invalid_report_permission");
        return json(res, 200, await ownerReportPermission(store, body.app_id, body.connector_id, body));
      }
      if (req.method === "GET" && url.pathname === "/api/activity") {
        const { items, ...meta } = store.page(Object.values(store.state.jobs).reverse().map(j => ({ id:j.id, name:j.action, app_id:j.app_id, connector_id:j.connector_id, state:j.state, authorization:j.authorization, created_at:j.created_at, updated_at:j.updated_at })), pageOptions());
        return json(res, 200, { activity:items, ...meta });
      }
      // Owner-only exact callback registrations for additional MCP clients; no wildcard or anonymous access.
      if (url.pathname === "/api/oauth-redirects" && req.method === "GET")
        return json(res, 200, { redirects: store.state.oauth_redirects || [] });
      if (url.pathname === "/api/oauth-redirects" && req.method === "PUT") {
        const uri = body.uri;
        let parsed;
        try { parsed = new URL(uri); } catch { throw Error("invalid_oauth_redirect"); }
        const loopback = parsed.protocol === "http:" && ["localhost","127.0.0.1","[::1]"].includes(parsed.hostname) && Boolean(parsed.port);
        if (typeof uri !== "string" || uri.length > 1024 || parsed.href !== uri ||
            (parsed.protocol !== "https:" && !loopback) || parsed.username || parsed.password ||
            parsed.hash || parsed.search || parsed.pathname === "/" || typeof body.enabled !== "boolean")
          throw Error("invalid_oauth_redirect");
        await store.change(state => {
          const values = new Set(state.oauth_redirects || []);
          if (body.enabled) { if (values.size >= 100 && !values.has(uri)) throw Error("invalid_oauth_redirect_limit"); values.add(uri); }
          else values.delete(uri);
          state.oauth_redirects = [...values];
        });
        return json(res, 200, { redirects: store.state.oauth_redirects });
      }
      if (req.method === "GET" && url.pathname === "/api/connectors") return json(res, 200, store.connectorsPage(pageOptions()));
      const connectorMatch = /^\/api\/connectors\/((?:chk|conn)_[a-f0-9]{36})$/.exec(url.pathname);
      if (connectorMatch && req.method === "PUT") return json(res, 200, await store.configureConnector(connectorMatch[1], body));
      const automaticMatch = /^\/api\/connectors\/(conn_[a-f0-9]{36})\/automatic-operations$/.exec(url.pathname);
      if (automaticMatch && req.method === "PUT") return json(res, 200, await ownerAutomaticOperations(store, automaticMatch[1], body));

      if (req.method === "POST" && url.pathname === "/api/apps") return json(res, 201, await store.registerApp(body));
      if (req.method === "POST" && url.pathname === "/api/invites") return json(res, 201, await store.createInvite());
      if (req.method === "GET" && url.pathname === "/api/tasks") return json(res, 200, { tasks: store.listJobs() });
      if (req.method === "POST" && url.pathname === "/api/tasks") return json(res, 201, { task: await store.submit({ ...body, source: "api", legacy: Boolean(config.legacyUrl) }) });
      if (req.method === "POST" && url.pathname === "/api/chat") return json(res, 200, await ai.chat(body.message));
      const taskMatch = /^\/api\/tasks\/([a-f0-9]{36})(?:\/(approve|cancel))?$/.exec(url.pathname);
      if (taskMatch) {
        const id = taskMatch[1];
        if (req.method === "GET" && !taskMatch[2]) return json(res, 200, { task: store.getJob(id) });
        if (req.method === "POST" && taskMatch[2] === "approve") return json(res, 200, { task: await approveTask(id) });
        if (req.method === "POST" && taskMatch[2] === "cancel") return json(res, 200, { task: await store.cancel(id) });
      }
      return json(res, 404, { error: "not_found" });
    } catch (err) {
      const ordinary = /^(invalid_|app_|capability_|job_|unknown_|not_|cannot_|empty_|body_|client_|result_|legacy_|ollama_|idempotency_)/.test(err.message);
      return json(res, ordinary ? 400 : 500, { error: ordinary ? err.message : "internal_error" });
    }
  });
  server.requestTimeout = 60000;
  server.headersTimeout = 15000;
  return { server, store, config };
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { server, config } = await buildServer();
  server.listen(config.port, config.host, () => console.log("CHK Universal Control listening on " + config.host + ":" + config.port));
}
