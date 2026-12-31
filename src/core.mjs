import { writeQueueSnapshot } from "./snapshot.mjs";
import {sanitizeSchema,validateArguments} from "./dynamic-tools.mjs";
import { permitted } from "./autonomy.mjs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes, createHash, timingSafeEqual } from "node:crypto";

export const uid = () => randomBytes(18).toString("hex");
export const hash = value => createHash("sha256").update(value).digest("hex");
export const now = () => Date.now();
export const safeEqual = (a, b) => {
  const aa = Buffer.from(hash(String(a)));
  const bb = Buffer.from(hash(String(b)));
  return timingSafeEqual(aa, bb);
};
export const clean = (value, max = 120) => String(value ?? "").trim().slice(0, max);
const browserCapabilities = JSON.parse(readFileSync(new URL("./browser-capabilities.json", import.meta.url), "utf8"));
const browserName = "CHK Agent Browser Android · Local 3";
const jobStates = new Set(["pending_approval", "queued", "leased", "completed", "failed", "unknown", "cancelled"]);
const MAX_RESULT = 350000;
const heartbeatOnly = Symbol("browser heartbeat");
const noChange = Symbol("no change");

async function writeSnapshot(file, value) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + uid() + ".tmp";
  await writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
  await rename(temp, file);
}

// A heartbeat is evidence of recent contact, not of a command's execution.
function browserConnection(app, checkedAt = now()) {
  if (app?.name !== browserName) return null;
  const seen = Number.isFinite(app.last_seen) && app.last_seen > 0 ? app.last_seen : null;
  const age = seen === null ? null : Math.max(0, checkedAt - seen);
  const state = age === null || age >= 90000 ? "offline" : age >= 20000 ? "reconnecting" : "reachable";
  return {
    state, last_seen: seen, age_ms: age,
    message: state === "reachable" ? "Android joignable" : state === "reconnecting" ?
      "En attente de reconnexion : plus de contact récent" : "Android hors ligne : aucun contact récent"
  };
}


export class Store {
  constructor(file) {
    this.file = file;
    this.heartbeatFile = file + ".browser-heartbeats.json";
    this.state = { apps: {}, jobs: {}, clients: {}, connectors: {}, codes: {}, refresh: {}, invites: {}, version: 1 };
    this.lock = Promise.resolve();
    this.waiters = new Set();
    this.snapshotPending = false;
  }
  async init() {
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8"));
      this.state = { ...this.state, ...parsed };
      // The queue snapshot remains authoritative. The optional presence file
      // holds newer timestamps from idle polls since its last durable change.
      let seen = {};
      try { seen = JSON.parse(await readFile(this.heartbeatFile, "utf8")); }
      catch (err) { if (err.code !== "ENOENT" && !(err instanceof SyntaxError)) throw err; }
      for (const app of Object.values(this.state.apps)) {
        const timestamp = seen?.[app.id];
        if (app.name === browserName && Number.isSafeInteger(timestamp) && timestamp > (app.last_seen || 0))
          app.last_seen = timestamp;
      }
      // Never execute an action again after a process crash with an uncertain outcome.
      for (const job of Object.values(this.state.jobs)) {
        if (job.state === "leased") job.state = "unknown";
      }
      await this.change(() => true);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      await this.change(() => true);
    }
    await this.ensureGodotApp();
    return this;
  }
  async ensureGodotApp() {
    if (this.state.apps["godot-local"]) return;
    await this.change(state => { state.apps["godot-local"] = {
      id: "godot-local", name: "Pirate Warrior 2 (Godot local)",
      capabilities: [
        { name: "godot_status", readOnly: true, description: "État de l’éditeur local" },
        { name: "godot_run", readOnly: false, description: "Commande Godot avec approbation" },
        { name: "godot_batch", readOnly: false, description: "Lot de commandes Godot avec approbation" }
      ],
      system: true, registered_at: now(), last_seen: null
    }; });
  }
  async change(fn) {
    const operation = this.lock.then(async () => {
      const result = fn(this.state);
      if (result === noChange && !this.snapshotPending) return;
      if (result === heartbeatOnly) {
        const seen = {};
        for (const app of Object.values(this.state.apps)) {
          if (app.name === browserName) seen[app.id] = app.last_seen;
        }
        await writeSnapshot(this.heartbeatFile, seen);
        return;
      }
      // Only skip duplicate writes when the last commit actually succeeded.
      this.snapshotPending = true;
      await writeQueueSnapshot(this.file, this.state, browserName);
      this.snapshotPending = false;
      for (const check of this.waiters) check();
      return result;
    });
    this.lock = operation.catch(() => {});
    return operation;
  }
  // Subscribe and check in the same turn: a commit between the first read and
  // registration must not leave a ready client asleep until its deadline.
  waitUntil(ready, timeoutMs, signal) {
    if (signal?.aborted || timeoutMs === 0) return Promise.resolve(false);
    if (ready()) return Promise.resolve(true);
    return new Promise(resolve => {
      const finish = value => {
        clearTimeout(timer);
        this.waiters.delete(check);
        signal?.removeEventListener("abort", cancel);
        resolve(value);
      };
      const cancel = () => finish(false);
      const check = () => { if (ready()) finish(true); };
      const timer = setTimeout(cancel, timeoutMs);
      this.waiters.add(check);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }
  async waitForJob(id, timeoutMs) {
    await this.waitUntil(() => {
      const state = this.state.jobs[id]?.state;
      return state !== "queued" && state !== "leased";
    }, timeoutMs);
    return this.getJob(id);
  }
  listApps(legacy = false) {
    const apps = Object.values(this.state.apps).map(app => ({
      id: app.id, name: app.name, diagnostic: app.diagnostic, capabilities: app.capabilities, registered_at: app.registered_at,
      last_seen: app.last_seen, online: app.system ? null : Boolean(app.last_seen && now() - app.last_seen < 90000),
      connection: app.system ? "first_party_local" : "worker",
      ...(app.name === browserName ? { android_connection: browserConnection(app) } : {})
    }));
    if (legacy) apps.push({ id: "chk-legacy", name: "CHK Agent Browser (MCP existant)", capabilities: [{ name: "android_command", readOnly: false }], online: null, connection: "legacy" });
    return apps;
  }
  appsPage({ offset = 0, limit = 25, query = "", include_capabilities = true } = {}, allowed = null, legacy = false) {
    const page = this.page(this.listApps(legacy).filter(app => allowed === null || allowed.includes(app.id)), { offset, limit, query });
    if (include_capabilities === false) page.items = page.items.map(({ capabilities, ...app }) => ({ ...app, capability_count: capabilities.length }));
    const { items, ...meta } = page;
    return { apps: items, ...meta };
  }
  page(rows, { offset = 0, limit = 25, query = "" } = {}) {
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100)
      throw Error("invalid_pagination");
    const needle = clean(query, 100).toLowerCase();
    const filtered = needle ? rows.filter(row => (row.id + " " + (row.name || "")).toLowerCase().includes(needle)) : rows;
    return { items: filtered.slice(offset, offset + limit), total: filtered.length, offset, limit,
      next_offset: offset + limit < filtered.length ? offset + limit : null };
  }
  connectorsPage(options = {}) {
    const rows = Object.entries(this.state.connectors).map(([id, c]) => ({ id, client_id: c.client_id, name: c.label || c.client_name,
      enabled: c.enabled !== false, app_ids: c.app_ids ?? null, automatic_operations: c.automatic_operations === true, created_at: c.created_at }));
    const { items, ...meta } = this.page(rows, options);
    return { connectors: items, ...meta, max_registered: null };
  }
  async configureConnector(id, input) {
    const client = this.state.connectors[id] || this.state.clients[id];
    if (!client) throw Error("unknown_connector");
    if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw Error("invalid_connector_config");
    if (input.app_ids !== undefined && input.app_ids !== null && (!Array.isArray(input.app_ids) || input.app_ids.length > 100
        || input.app_ids.some(id => typeof id !== "string" || !this.state.apps[id]))) throw Error("invalid_connector_apps");
    await this.change(state => {
      const c = state.connectors[id] || state.clients[id];
      if (input.name !== undefined) c.label = clean(input.name, 80);
      if (input.enabled !== undefined) c.enabled = input.enabled;
      if (input.app_ids !== undefined) c.app_ids = input.app_ids === null ? null : [...new Set(input.app_ids)];
    });
    const c = this.state.connectors[id] || this.state.clients[id];
    return { id, name: c.label || c.client_name, enabled: c.enabled !== false, app_ids: c.app_ids ?? null };
  }
  async narrowConnector(id,appId) {
    if(typeof id!=="string"||!id.startsWith("conn_")||typeof appId!=="string")throw Error("identified_connector_required");
    await this.change(s=>{
      const conn=s.connectors[id],client=conn&&s.clients[conn.client_id],app=s.apps[appId];
      if(!conn||conn.enabled===false||!client||client.enabled===false||!app)throw Error("connector_app_not_allowed");
      if((conn.app_ids!==null&&conn.app_ids!==undefined&&!conn.app_ids.includes(appId))||(client.app_ids!==null&&client.app_ids!==undefined&&!client.app_ids.includes(appId)))throw Error("connector_app_not_allowed");
      conn.app_ids=[appId];conn.label=clean(app.name,80);
      // Cancel only unexecuted jobs that are no longer authorized.
      for(const j of Object.values(s.jobs))if(j.connector_id===id&&j.app_id!==appId&&["queued","pending_approval"].includes(j.state)){j.state="cancelled";j.updated_at=now();}
    });
    return {connector_id:id,app_ids:[appId],name:this.state.apps[appId].name,restricted:true};
  }
  async registerApp(input) {
    const name = clean(input.name, 80);
    if (!name) throw Error("app_name_required");
    const capabilities = input.capabilities;
    if (!Array.isArray(capabilities) || capabilities.some(c => !c || typeof c.name !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(c.name) || typeof c.readOnly !== "boolean")) {
      throw Error("invalid_capabilities");
    }
    const secret = "chkapp_" + randomBytes(32).toString("base64url");
    const app = { id: uid(), name, capabilities: capabilities.map(c => ({ name: c.name, readOnly: c.readOnly, description: clean(c.description, 150), ...(c.inputSchema!==undefined?{inputSchema:sanitizeSchema(c.inputSchema)}:{}), ...(c.automationSafe === true && !c.readOnly ? {automationSafe:true} : {}) })), secret_hash: hash(secret), registered_at: now(), last_seen: null };
    await this.change(s => {
      s.apps[app.id] = app;
    });
    return { id: app.id, name, secret, capabilities: app.capabilities };
  }
  async createInvite() {
    const secret = "chkinvite_" + randomBytes(24).toString("base64url");
    const expires = now() + 15 * 60000;
    await this.change(s => {
      for (const [key, value] of Object.entries(s.invites)) if (value.expires < now()) delete s.invites[key];
      s.invites[hash(secret)] = { expires };
    });
    return { invite: secret, expires_at: new Date(expires).toISOString(), one_time: true };
  }
  async joinApp(input) {
    const name = clean(input.name, 80);
    const capabilities = input.capabilities;
    if (!name || !Array.isArray(capabilities) ||
        capabilities.some(c => !c || typeof c.name !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(c.name) || typeof c.readOnly !== "boolean")) throw Error("invalid_registration");
    const secret = "chkapp_" + randomBytes(32).toString("base64url");
    const app = { id: uid(), name, capabilities: capabilities.map(c => ({ name: c.name, readOnly: c.readOnly, description: clean(c.description, 150), ...(c.inputSchema!==undefined?{inputSchema:sanitizeSchema(c.inputSchema)}:{}), ...(c.automationSafe === true && !c.readOnly ? {automationSafe:true} : {}) })), secret_hash: hash(secret), registered_at: now(), last_seen: null };
    await this.change(s => {
      const invite = s.invites[hash(String(input.invite || ""))];
      if (!invite || invite.expires < now()) throw Error("invalid_invite");
      delete s.invites[hash(input.invite)];
      s.apps[app.id] = app;
    });
    return { id: app.id, name, secret, capabilities: app.capabilities };
  }
  async extendCapabilities(id, input) {
    const source = input?.capabilities;
    if (!Array.isArray(source)
        || new Set(source.map(c => c?.name)).size !== source.length
        || source.some(c => !c || typeof c.name !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(c.name)
          || typeof c.readOnly !== "boolean")) throw Error("invalid_capabilities");
    const normalized=source.map(c=>({...c,...(c.inputSchema!==undefined?{inputSchema:sanitizeSchema(c.inputSchema)}:{})}));
    let count;
    await this.change(state => {
      const app = state.apps[id];
      if (!app || app.system) throw Error("unknown_app");
      const existing = new Map(app.capabilities.map(c => [c.name, c]));
      for (const c of source) if (existing.has(c.name) && existing.get(c.name).readOnly !== c.readOnly)
        throw Error("invalid_capability_policy");
      for (const c of normalized) existing.set(c.name, {name:c.name,readOnly:c.readOnly,description:clean(c.description,150), ...(c.inputSchema?{inputSchema:c.inputSchema}:existing.get(c.name)?.inputSchema?{inputSchema:existing.get(c.name).inputSchema}:{}), ...(existing.get(c.name)?.automationSafe === true ? {automationSafe:true} : {})});
      app.capabilities=[...existing.values()];count=app.capabilities.length;
    });
    return {ok:true,id,capability_count:count};
  }
  /** Only the explicitly reviewed CHK Crypto read capabilities may be added by a paired agent.
   * Keep the legacy nine-tool manifest supported for existing APKs.
   * No arbitrary capabilities or privilege changes, no new registration.
   */
  async extendCryptoCapabilities(id, input) {
    const app = this.state.apps[id];
    if (!app || app.system || app.name !== "CHK Crypto Analyse 2") throw Error("invalid_crypto_app");
    const visualRead = ["ui_status","ui_inspect","ui_capture"];
    const visualWrite = ["ui_click","ui_tap","ui_long_press","ui_swipe","ui_type","ui_back"];
    const read = ["portfolio_snapshot","tracking_status","app_diagnostics","market_watch_status","bot_rules_summary","bybit_spot_universe","bybit_spot_tickers","bybit_market_scan","bybit_kline","bybit_orderbook","bybit_indicators","bybit_exchange_time","bybit_live_wallet","bybit_live_permissions","bybit_live_orders","bybit_order_history","bybit_live_executions","binance_live_wallet","binance_live_orders","binance_live_executions","local_accounting_snapshot","local_alerts","local_bot_details","local_chart_state","local_tracking_walls","local_tracking_history","local_tracking_notes","bybit_instrument_rules"];
    const legacy = new Map([...visualRead.map(n => [n,true]),...visualWrite.map(n => [n,false])]);
    const full = new Map([...legacy,...read.map(n => [n,true])]);
    const source = input?.capabilities;
    if (!Array.isArray(source)) throw Error("invalid_crypto_capabilities");
    const expected = source.length === legacy.size ? legacy : full;
    if (source.length !== expected.size || new Set(source.map(c=>c?.name)).size !== expected.size ||
        source.some(c=>!c || !expected.has(c.name) || c.readOnly !== expected.get(c.name)))
      throw Error("invalid_crypto_capabilities");
    // Discard extra metadata, schemas and automation flags supplied by the device.
    return this.extendCapabilities(id, {capabilities: source.map(c=>({
      name:c.name,readOnly:c.readOnly,description:clean(c.description,150)
    }))});
  }
  async extendVisualCapabilities(id, input) {
    const allowed = new Set(["ui_status", "ui_inspect", "ui_capture",
      "ui_click", "ui_tap", "ui_long_press", "ui_swipe", "ui_type", "ui_back"]);
    const source = input?.capabilities;
    if (!Array.isArray(source) || source.length !== allowed.size
        || source.some(c => !c || !allowed.has(c.name)
          || typeof c.readOnly !== "boolean"
          || c.readOnly !== ["ui_status", "ui_inspect", "ui_capture"].includes(c.name))
        || new Set(source.map(c => c.name)).size !== allowed.size) throw Error("invalid_visual_capabilities");
    let updated;
    await this.change(state => {
      const app = state.apps[id];
      if (!app) throw Error("unknown_app");
      const existing = new Map(app.capabilities.map(c => [c.name, c]));
      for (const c of source) existing.set(c.name, {
        name: c.name, readOnly: c.readOnly, description: clean(c.description, 150)
      });
      app.capabilities = [...existing.values()];
      updated = { ok: true, id: app.id, capability_count: app.capabilities.length };
    });
    return updated;
  }
  async extendBrowserCapabilities(id, input) {
    // Android advertises one of three reviewed protocol-2 manifests. Reject
    // unknown or duplicate operations and changes to a read/write policy.
    const expected = new Map(browserCapabilities.map(c => [c.name, c.readOnly]));
    const source = input?.capabilities;
    if (!Array.isArray(source)) throw Error("invalid_browser_capabilities");
    if (source.length > expected.size) {
      for (const name of ["browser_viewport_status", "browser_full_page_scan", "notes_folders"])
        expected.set(name, true);
      for (const name of ["browser_download_file", "browser_click_when_enabled", "browser_viewport",
                          "notes_folder_save", "notes_folder_delete", "notes_move"])
        expected.set(name, false);
      if (source.length > expected.size) {
        expected.set("files_render", true);
        expected.set("files_inspect", true);
      }
    }
    if (source.length !== expected.size || new Set(source.map(c => c?.name)).size !== expected.size
        || source.some(c => !c || !expected.has(c.name) || c.readOnly !== expected.get(c.name)))
      throw Error("invalid_browser_capabilities");
    let updated;
    await this.change(state => {
      const app = state.apps[id];
      if (!app || app.name !== browserName) throw Error("invalid_browser_app");
      const existing = new Map(app.capabilities.map(c => [c.name, c]));
      for (const c of source) {
        if (existing.has(c.name) && existing.get(c.name).readOnly !== c.readOnly)
          throw Error("invalid_browser_policy");
      }
      // Negotiating a newer APK must not widen existing write permissions.
      // Newly declared optional write actions still require per-task approval.
      const legacy = new Set(browserCapabilities.map(c => c.name));
      for (const c of source) {
        const previous = existing.get(c.name);
        const manual = !c.readOnly && !legacy.has(c.name) && (!previous || previous.approvalRequired);
        existing.set(c.name, {
          name: c.name, readOnly: c.readOnly, description: clean(c.description, 150),
          ...(manual ? { approvalRequired: true } : {})
        });
      }
      app.capabilities = [...existing.values()];
      const d = input.diagnostic || {};
      app.diagnostic = {
        protocol_version: 2, version: clean(d.version, 40),
        autonomous: d.autonomous === true, previews_allowed: d.previews_allowed === true,
        reported_at: now()
      };
      updated = { ok: true, id, capability_count: app.capabilities.length };
    });
    return updated;
  }
  appAuthorized(id, token) {
    const app = this.state.apps[id];
    return Boolean(app && typeof token === "string" && safeEqual(app.secret_hash, hash(token)));
  }
  async submit({ app_id, action, args = {}, request_id = "", source = "api", legacy = false, connector_id = null }) {
    if (typeof args !== "object" || !args || Array.isArray(args) || Buffer.byteLength(JSON.stringify(args), "utf8") > 96000) throw Error("invalid_arguments");
    const app = this.state.apps[app_id];
    const capability = app?.capabilities.find(c => c.name === action);
    if (!capability && !(legacy && app_id === "chk-legacy" && action === "android_command")) throw Error("capability_not_registered");
    validateArguments(args,capability?.inputSchema);
    const rid = clean(request_id, 100);
    let result;
    await this.change(s => {
      if (rid) {
        const existing = Object.values(s.jobs).find(job => job.source === source && job.request_id === rid);
        if (existing) {
          if (existing.app_id !== app_id || existing.action !== action || JSON.stringify(existing.args) !== JSON.stringify(args)) throw Error("idempotency_conflict");
          result = existing;
          return noChange;
        }
      }
      // The Android owner opts into this restricted CHK-only accessibility session.
      // The APK enforces the on-device switch and rejects orders/secret fields.
      // Other app actions and all trading capabilities still require approval.
      const delegatedVisual = app?.name === "CHK Crypto Analyse 2"
        && /^ui_(?:click|tap|long_press|swipe|type|back)$/.test(action)
        && capability?.readOnly === false;
      const delegatedBrowser = !capability?.readOnly && permitted(s, app, action, connector_id);
      const approval = !capability?.readOnly && !delegatedVisual && !delegatedBrowser;
      const task = { id: uid(), app_id, action, args, request_id: rid, source, connector_id, authorization: delegatedBrowser ? "persistent" : capability?.readOnly ? "read_only" : "per_task", state: approval ? "pending_approval" : "queued", created_at: now(), updated_at: now(), attempts: 0, result: null };
      s.jobs[task.id] = task;
      result = task;
    });
    return this.publicJob(result);
  }
  publicJob(job) {
    if (!job || !jobStates.has(job.state)) return null;
    const connection = browserConnection(this.state.apps[job.app_id]);
    const delivery = connection && job.state === "queued" ? {
      state: connection.state === "reachable" ? "waiting_for_android" : "waiting_for_reconnect",
      message: connection.state === "reachable" ? "Commande en attente de réception par Android." :
        "Commande non reçue. Ouvrir CHK Browser ou rétablir sa connexion ; ne pas la soumettre une seconde fois."
    } : null;
    const timing = connection && Number.isSafeInteger(job.leased_at) ? {
      before_delivery_ms: Math.max(0, job.leased_at - job.created_at),
      ...(["completed", "failed"].includes(job.state) ?
        { delivery_to_result_ms: Math.max(0, job.updated_at - job.leased_at) } : {})
    } : null;
    return { ...(connection ? { android_connection: connection } : {}), ...(timing ? { timing } : {}), ...(delivery ? { delivery } : {}), id: job.id, app_id: job.app_id, connector_id: job.connector_id || null, action: job.action, args: job.args, state: job.state, created_at: job.created_at, updated_at: job.updated_at, result: job.result, authorization: job.authorization || "per_task", request_id: job.request_id };
  }
  getJob(id) { return this.publicJob(this.state.jobs[id]); }
  listJobs() { return Object.values(this.state.jobs).sort((a,b) => b.created_at-a.created_at).slice(0,100).map(job => this.publicJob(job)); }
  async approve(id) {
    let job;
    await this.change(s => {
      job = s.jobs[id];
      if (!job || job.state !== "pending_approval") throw Error("not_approvable");
      job.state = "queued";
      job.updated_at = now();
    });
    return this.publicJob(job);
  }
  async cancel(id) {
    let job;
    await this.change(s => {
      job = s.jobs[id];
      if (!job || !["queued", "pending_approval"].includes(job.state)) throw Error("cannot_cancel");
      job.state = "cancelled";
      job.updated_at = now();
    });
    return this.publicJob(job);
  }
  async poll(appId, waitMs = 0, signal) {
    const task = await this.leaseNext(appId, signal);
    if (task || !waitMs) return task;
    const ready = await this.waitUntil(() => Object.values(this.state.jobs)
      .some(job => job.app_id === appId && job.state === "queued"), waitMs, signal);
    // Concurrent pollers always contend through the original serialized lease.
    return ready ? this.leaseNext(appId, signal) : null;
  }
  async leaseNext(appId, signal) {
    let result = null;
    await this.change(s => {
      if (signal?.aborted) return noChange;
      const app = s.apps[appId];
      if (!app || app.system) throw Error("unknown_app");
      app.last_seen = now();
      let awaitingApproval = false;
      const job = Object.values(s.jobs).find(j => {
        if (j.app_id !== appId || j.state !== "queued") return false;
        if (j.authorization === "persistent" && !permitted(s, app, j.action, j.connector_id)) {
          j.state = "pending_approval"; j.updated_at = now(); awaitingApproval = true; return false;
        }
        return true;
      });
      if (job) {
        job.state = "leased";
        job.attempts += 1;
        job.updated_at = now();
        if (app.name === browserName) job.leased_at = job.updated_at;
        result = { id: job.id, action: job.action, args: job.args };
      } else if (!awaitingApproval && app.name === browserName) return heartbeatOnly;
    });
    return result;
  }
  async result(appId, id, payload) {
    let job;
    await this.change(s => {
      job = s.jobs[id];
      if (!job || job.app_id !== appId) throw Error("invalid_job_result");
      if (["completed", "failed"].includes(job.state)
          && JSON.stringify(job.result) === JSON.stringify(payload)) return noChange;
      if (!["leased", "unknown"].includes(job.state)) throw Error("invalid_job_result");
      if (Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_RESULT) throw Error("result_too_large");
      job.result = payload;
      job.state = payload?.ok === false ? "failed" : "completed";
      job.updated_at = now();
      s.apps[appId].last_seen = now();
    });
    return this.publicJob(job);
  }
  async markLegacy(id, value, state) {
    await this.change(s => {
      const job = s.jobs[id];
      if (!job || !["chk-legacy", "godot-local"].includes(job.app_id)) throw Error("not_builtin_job");
      if (job.state !== "queued" && !(job.state === "leased" && ["completed", "failed", "unknown"].includes(state))) throw Error("invalid_legacy_state");
      job.state = state;
      job.result = value;
      job.updated_at = now();
    });
    return this.getJob(id);
  }
}
