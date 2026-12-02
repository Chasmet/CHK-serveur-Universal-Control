import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { buildServer } from "../src/server.mjs";
import { Store } from "../src/core.mjs";

async function setup(t, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), "chk-universal-test-"));
  const file = join(dir, "db.json");
  const options = { host: "127.0.0.1", port: 0, base: "http://localhost:8787",
    adminPassword: "strong-test-password-123456", jwtSecret: "a".repeat(64),
    file, ollamaUrl: "", legacyUrl: "", ...extra };
  const { server } = await buildServer(options);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const request = async (path, { method = "GET", bearer = "", body, form = false, redirect = "follow", accept = "", basic = "" } = {}) => {
    const headers = {};
    if (accept) headers.accept = accept;
    if (bearer) headers.authorization = "Bearer " + bearer;
    if (basic) headers.authorization = "Basic " + basic;
    if (body) headers["content-type"] = form ? "application/x-www-form-urlencoded" : "application/json";
    return fetch(url + path, { method, headers, body: body ? (form ? new URLSearchParams(body) : JSON.stringify(body)) : undefined, redirect });
  };
  const login = await request("/api/login", { method: "POST", body: { password: options.adminPassword } });
  assert.equal(login.status, 200);
  const { access_token } = await login.json();
  return { request, access_token, options, file };
}
test("health, protected MCP, JSON-RPC discovery", async t => {
  const { request, access_token } = await setup(t);
  assert.equal((await request("/health")).status, 200);
  const anon = await request("/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  assert.equal(anon.status, 401);
  assert.match(anon.headers.get("www-authenticate"), /oauth-protected-resource/);
  const rpc = async (method, params = {}) => (await (await request("/mcp", { method: "POST", bearer: access_token, body: { jsonrpc: "2.0", id: 1, method, params } })).json()).result;
  assert.equal((await rpc("initialize", { protocolVersion: "2025-06-18" })).serverInfo.name, "CHK Universal Control");
  const list = await rpc("tools/list");
  assert.ok(list.tools.some(tool => tool.name === "app_invite"));
  assert.ok(!list.tools.some(tool => tool.name === "task_approve"));
  assert.ok(list.tools.every(tool => tool.securitySchemes?.length));
  assert.equal((await request("/mcp")).status, 405);
});
test("auto-onboarding invitation, queue, approval, delivery", async t => {
  const { request, access_token } = await setup(t);
  const authed = (path, method, body) => request(path, { method, bearer: access_token, body });
  const inviteRes = await authed("/api/invites", "POST", {});
  assert.equal(inviteRes.status, 201);
  const invite = await inviteRes.json();
  const newApp = { name: "Test Android", invite: invite.invite,
    capabilities: [{ name: "list_files", readOnly: true }, { name: "delete_file", readOnly: false }] };
  const joined = await request("/api/onboard", { method: "POST", body: newApp });
  assert.equal(joined.status, 201);
  const app = await joined.json();
  assert.ok(app.secret.startsWith("chkapp_"));
  assert.equal((await request("/api/onboard", { method: "POST", body: newApp })).status, 400);
  assert.equal((await request("/api/agent/" + app.id + "/poll", { bearer: "bad" })).status, 401);
  const read = await (await authed("/api/tasks", "POST", { app_id: app.id, action: "list_files", args: { directory: "videos" }, request_id: "read-id" })).json();
  assert.equal(read.task.state, "queued");
  const repeated = await (await authed("/api/tasks", "POST", { app_id: app.id, action: "list_files", args: { directory: "videos" }, request_id: "read-id" })).json();
  assert.equal(repeated.task.id, read.task.id);
  const leased = await (await request("/api/agent/" + app.id + "/poll", { bearer: app.secret })).json();
  assert.equal(leased.task.id, read.task.id);
  assert.equal((await (await request("/api/agent/" + app.id + "/poll", { bearer: app.secret })).json()).task, null);
  const done = await request("/api/agent/" + app.id + "/result", { method: "POST", bearer: app.secret, body: { task_id: read.task.id, result: { ok: true, files: ["a.mp4"] } } });
  assert.equal((await done.json()).task.state, "completed");
  const destructive = await (await authed("/api/tasks", "POST", { app_id: app.id, action: "delete_file", args: { name: "a.mp4" } })).json();
  assert.equal(destructive.task.state, "pending_approval");
  assert.equal((await (await request("/api/agent/" + app.id + "/poll", { bearer: app.secret })).json()).task, null);
  assert.equal((await (await authed("/api/tasks/" + destructive.task.id + "/approve", "POST", {})).json()).task.state, "queued");
  assert.equal((await (await request("/api/agent/" + app.id + "/poll", { bearer: app.secret })).json()).task.id, destructive.task.id);
});
test("OAuth2.1 PKCE + issuer + audience for ChatGPT", async t => {
  const { request, options } = await setup(t);
  const metadata = await (await request("/.well-known/oauth-protected-resource")).json();
  assert.equal(metadata.resource, options.base + "/mcp");
  const redirect_uri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const clientResp = await request("/oauth/register", { method: "POST", body: { client_name: "ChatGPT", redirect_uris: [redirect_uri], token_endpoint_auth_method: "none" } });
  assert.equal(clientResp.status, 201);
  const client = await clientResp.json();
  const verifier = randomBytes(40).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri, code_challenge_method: "S256", code_challenge: challenge, resource: options.base + "/mcp", scope: "mcp:read mcp:write", state: "hello" });
  assert.equal((await request("/oauth/authorize?" + query)).status, 200);
  const approved = await request("/oauth/authorize?" + query, { method: "POST", form: true, body: { password: options.adminPassword }, redirect: "manual" });
  assert.equal(approved.status, 302);
  const callback = new URL(approved.headers.get("location"));
  assert.equal(callback.searchParams.get("iss"), options.base);
  assert.equal(callback.searchParams.get("state"), "hello");
  const payload = { grant_type: "authorization_code", client_id: client.client_id, code: callback.searchParams.get("code"), redirect_uri, resource: options.base + "/mcp", code_verifier: verifier };
  assert.equal((await request("/oauth/token", { method: "POST", form: true, body: { ...payload, code_verifier: "x".repeat(43) } })).status, 400);
  const exchanged = await request("/oauth/token", { method: "POST", form: true, body: payload });
  assert.equal(exchanged.status, 200);
  const access = await exchanged.json();
  assert.equal((await request("/mcp", { method: "POST", bearer: access.access_token, body: { jsonrpc: "2.0", id: 5, method: "tools/list" } })).status, 200);
  assert.equal((await request("/oauth/token", { method: "POST", form: true, body: { grant_type: "refresh_token", client_id: client.client_id, resource: options.base + "/mcp", refresh_token: access.refresh_token } })).status, 200);
  assert.equal((await request("/oauth/register", { method: "POST", body: { redirect_uris: ["https://evil.test/steal"] } })).status, 400);
});

test("Grok DCR and PKCE coexist with ChatGPT; foreign redirects denied", async t => {
  const { request, options } = await setup(t);
  const register = async (name, uri) => {
    const response = await request("/oauth/register", { method: "POST", body: {client_name:name, redirect_uris:[uri], token_endpoint_auth_method:"none", grant_types:["authorization_code","refresh_token"], response_types:["code"]} });
    assert.equal(response.status, 201);
    return response.json();
  };
  const chatUri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const grokUri = "https://grok.com/connectors-oauth-exchange-code/";
  const chat = await register("ChatGPT", chatUri);
  const grok = await register("Grok", grokUri);
  assert.notEqual(chat.client_id, grok.client_id);
  assert.deepEqual(grok.grant_types, ["authorization_code","refresh_token"]);
  for (const [client, redirect_uri, label] of [[grok,grokUri,"Grok"],[chat,chatUri,"ChatGPT"]]) {
    const code_verifier = randomBytes(40).toString("base64url");
    const code_challenge = createHash("sha256").update(code_verifier).digest("base64url");
    const resource = options.base + "/mcp";
    const query = new URLSearchParams({response_type:"code",client_id:client.client_id,redirect_uri,code_challenge,code_challenge_method:"S256",resource,state:"test"});
    const url = "/oauth/authorize?" + query;
    const page = await request(url);
    assert.equal(page.status,200);
    assert.match(await page.text(),new RegExp("Autoriser " + label));
    const denied = await request(url,{method:"POST",form:true,body:{password:"incorrect"},redirect:"manual"});
    assert.equal(denied.status,403);
    const approved = await request(url,{method:"POST",form:true,body:{password:options.adminPassword},redirect:"manual"});
    assert.equal(approved.status,302);
    const callback = new URL(approved.headers.get("location"));
    assert.equal(callback.origin+callback.pathname,redirect_uri);
    assert.equal(callback.searchParams.get("state"),"test");
    const payload = {grant_type:"authorization_code",client_id:client.client_id,redirect_uri,resource,code_verifier,code:callback.searchParams.get("code")};
    assert.equal((await request("/oauth/token",{method:"POST",form:true,body:{...payload,client_id:client.client_id===grok.client_id?chat.client_id:grok.client_id}})).status,400);
    const exchange = await request("/oauth/token",{method:"POST",form:true,body:payload});
    assert.equal(exchange.status,200);
    const access = await exchange.json();
    assert.equal((await request("/mcp",{method:"POST",bearer:access.access_token,body:{jsonrpc:"2.0",id:1,method:"tools/list"}})).status,200);
    assert.equal((await request("/oauth/token",{method:"POST",form:true,body:{grant_type:"refresh_token",client_id:client.client_id,resource,refresh_token:access.refresh_token}})).status,200);
  }
  for(const uri of ["https://grok.com.evil.test/connectors-oauth-exchange-code/","https://grok.com/other","http://grok.com/connectors-oauth-exchange-code/","https://grok.com/connectors-oauth-exchange-code/?next=https://evil.test"]){
    assert.equal((await request("/oauth/register",{method:"POST",body:{redirect_uris:[uri]}})).status,400);
  }
});

test("OAuth login on Android is interactive and returns JSON redirect or a clear error", async t => {
  const { request, options } = await setup(t);
  const redirect_uri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const registered = await request("/oauth/register", { method: "POST",
    body: { client_name: "ChatGPT Android", redirect_uris: [redirect_uri], token_endpoint_auth_method: "none" } });
  assert.equal(registered.status, 201);
  const client = await registered.json();
  const verifier = randomBytes(40).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({ response_type: "code", client_id: client.client_id,
    redirect_uri, code_challenge: challenge, code_challenge_method: "S256",
    resource: options.base + "/mcp", state: "mobile-check" });
  const path = "/oauth/authorize?" + query;
  const page = await request(path);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /id="chk-oauth-form"/);
  assert.match(html, /id="feedback"/);
  assert.match(html, /oauth-login.js/);
  const csp = page.headers.get("content-security-policy");
  assert.match(csp, /script-src 'self'/);
  // Regression for Android Chrome: default-src 'none' blocks fetch()
  // unless connect-src explicitly allows sending OAuth POST to the same PC.
  const directives = csp.split(";").map(part => part.trim());
  assert.ok(directives.includes("connect-src 'self'"), "Browser fetch to PC must be permitted");
  assert.ok(directives.includes("form-action 'self'"), "Form POST stays on user's own PC");
  assert.ok(!directives.includes("connect-src *"), "Do not allow external network destinations");
  const script = await request("/oauth-login.js");
  assert.equal(script.status, 200);
  assert.match(await script.text(), /Vérification du mot de passe/);
  const post = password => request(path, { method: "POST", form: true,
    body: { password }, redirect: "manual", accept: "application/json" });
  const bad = await post("incorrect-password");
  assert.equal(bad.status, 403);
  assert.deepEqual(await bad.json(), { error: "invalid_password" });
  const accepted = await post(options.adminPassword);
  assert.equal(accepted.status, 200);
  const answer = await accepted.json();
  const callback = new URL(answer.redirect_to);
  assert.equal(callback.origin, "https://chatgpt.com");
  assert.equal(callback.searchParams.get("state"), "mobile-check");
  const exchanged = await request("/oauth/token", { method: "POST", form: true,
    body: { grant_type: "authorization_code", client_id: client.client_id,
      code: callback.searchParams.get("code"), redirect_uri,
      resource: options.base + "/mcp", code_verifier: verifier } });
  assert.equal(exchanged.status, 200);
  assert.ok((await exchanged.json()).access_token);
});
test("crash leaves leased tasks UNKNOWN without re-execution", async t => {
  const { request, access_token, file } = await setup(t);
  const invite = await (await request("/api/invites", { method: "POST", bearer: access_token, body: {} })).json();
  const app = await (await request("/api/onboard", { method: "POST", body: { name: "Worker", invite: invite.invite, capabilities: [{ name: "read", readOnly: true }] } })).json();
  const job = await (await request("/api/tasks", { method: "POST", bearer: access_token, body: { app_id: app.id, action: "read", args: {} } })).json();
  await request("/api/agent/" + app.id + "/poll", { bearer: app.secret });
  const reloaded = await new Store(file).init();
  assert.equal(reloaded.getJob(job.task.id).state, "unknown");
});

test("Local 3 upgrades paired tools, returns actual screenshots, and acknowledges results idempotently", async t => {
  const { request, access_token } = await setup(t);
  const { readFile } = await import('node:fs/promises');
  const capabilities = JSON.parse(await readFile(new URL('../src/browser-capabilities.json', import.meta.url), 'utf8'));
  const app = await (await request('/api/apps', {method:'POST', bearer:access_token,
    body:{name:'CHK Agent Browser Android · Local 3',capabilities:[{name:'browser_status',readOnly:true}]}})).json();
  const route = '/api/agent/' + app.id;
  assert.equal((await request(route+'/capabilities', {method:'PUT',bearer:'wrong',body:{capabilities}})).status,401);
  const bad = capabilities.map(c => c.name === 'desktop' ? {...c,readOnly:true} : c);
  assert.equal((await request(route+'/capabilities', {method:'PUT',bearer:app.secret,body:{capabilities:bad}})).status,400);
  const synced = await request(route+'/capabilities', {method:'PUT',bearer:app.secret,
    body:{capabilities,diagnostic:{version:'1.0.999',autonomous:true,previews_allowed:true,secret:'never expose'}}});
  assert.equal(synced.status,200);
  const rpc = async (name,args={}) => (await (await request('/mcp',{method:'POST',bearer:access_token,
    body:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}})).json()).result;
  const listing=await rpc('apps_list');
  assert.equal(Array.isArray(listing.structuredContent),false);
  assert.equal(listing.structuredContent.apps.find(a=>a.id===app.id).diagnostic.version,'1.0.999');
  assert.equal(JSON.stringify(listing).includes('never expose'),false);
  assert.ok(listing.structuredContent.apps.find(a=>a.id===app.id).capabilities.some(c=>c.name==='files_transfer_read'));
  assert.equal((await rpc('chk_read',{name:'android_status'})).structuredContent.legacy_required,false);
  const task=(await rpc('task_submit',{app_id:app.id,action:'browser_capture'})).structuredContent;
  assert.equal(task.state,'queued');
  assert.equal((await (await request(route+'/poll',{bearer:app.secret})).json()).task.id,task.id);
  // Valid JPEG marker and a payload exceeding the old 32 KiB HTTP body limit.
  const jpeg=Buffer.concat([Buffer.from([255,216,255]),Buffer.alloc(45000),Buffer.from([255,217])]).toString('base64');
  const result={task_id:task.id,result:{ok:true,message:JSON.stringify({jpeg_base64:jpeg,width:720,height:960})}};
  for(let i=0;i<2;i++)assert.equal((await request(route+'/result',{method:'POST',bearer:app.secret,body:result})).status,200);
  const completed=await rpc('task_get',{task_id:task.id});
  assert.equal(completed.structuredContent.state,'completed');
  assert.equal(completed.content[1].type,'image');
  assert.equal(completed.content[1].data,jpeg);
  assert.equal(JSON.stringify(completed.structuredContent).includes(jpeg),false);
  result.result.message='different result';
  assert.equal((await request(route+'/result',{method:'POST',bearer:app.secret,body:result})).status,400);
  const write=(await rpc('task_submit',{app_id:app.id,action:'files_transfer_write',args:{base64:'a'.repeat(65000)}})).structuredContent;
  assert.equal(write.state,'pending_approval');
});

test("Multi-assistant CIMD, DCR and owner-managed redirect coexist without bypassing consent", async t => {
  const docs = {
    "https://claude.ai/oauth/mcp-oauth-client-metadata": {client_id:"https://claude.ai/oauth/mcp-oauth-client-metadata",redirect_uris:["https://claude.ai/api/mcp/auth_callback"],token_endpoint_auth_method:"none"},
    "https://grok.com/oauth/mcp-client.json": {client_id:"https://grok.com/oauth/mcp-client.json",redirect_uris:["https://grok.com/connectors-oauth-exchange-code/"],token_endpoint_auth_method:"none"},
    "https://chatgpt.com/oauth/client.json": {client_id:"https://chatgpt.com/oauth/client.json",redirect_uris:["https://chatgpt.com/connector_platform_oauth_redirect"],token_endpoint_auth_method:"private_key_jwt",token_endpoint_auth_methods_supported:["none","private_key_jwt"]}
  };
  const seen=[];
  const {request,access_token,options}=await setup(t,{oauthMetadataFetch:async (id,opts)=>{
    seen.push(id);assert.equal(opts.redirect,"error");
    return new Response(JSON.stringify(docs[id] || {}),{status:docs[id]?200:404,headers:{"content-type":"application/json"}});
  }});
  assert.equal((await (await request("/.well-known/oauth-authorization-server")).json()).client_id_metadata_document_supported,true);
  const resource=options.base+"/mcp";
  async function connect(client_id, redirect_uri) {
    const code_verifier=randomBytes(40).toString("base64url");
    const code_challenge=createHash("sha256").update(code_verifier).digest("base64url");
    const q=new URLSearchParams({response_type:"code",client_id,redirect_uri,resource,code_challenge,code_challenge_method:"S256",state:"test"});
    const page=await request("/oauth/authorize?"+q);
    assert.equal(page.status,200);
    const approved=await request("/oauth/authorize?"+q,{method:"POST",form:true,body:{password:options.adminPassword},redirect:"manual"});
    assert.equal(approved.status,302);
    const callback=new URL(approved.headers.get("location"));
    assert.equal(callback.origin+callback.pathname,redirect_uri);
    assert.equal(callback.searchParams.get("state"),"test");
    const response=await request("/oauth/token",{method:"POST",form:true,body:{grant_type:"authorization_code",client_id,redirect_uri,resource,code_verifier,code:callback.searchParams.get("code")}});
    assert.equal(response.status,200);
    const tokens=await response.json();
    assert.equal((await request("/mcp",{method:"POST",bearer:tokens.access_token,body:{jsonrpc:"2.0",id:1,method:"tools/list"}})).status,200);
    return tokens;
  }
  const claude=await connect(Object.keys(docs)[0],docs[Object.keys(docs)[0]].redirect_uris[0]);
  await connect(Object.keys(docs)[1],docs[Object.keys(docs)[1]].redirect_uris[0]);
  await connect(Object.keys(docs)[2],docs[Object.keys(docs)[2]].redirect_uris[0]);
  assert.equal(seen.length,3);
  assert.equal((await request("/oauth/authorize?client_id="+encodeURIComponent("https://127.0.0.1/private"))).status,400);
  assert.equal(seen.length,3);
  const uri="http://127.0.0.1:7777/oauth/callback";
  const register=redirect_uri=>request("/oauth/register",{method:"POST",body:{client_name:"Native MCP client",redirect_uris:[redirect_uri]}});
  assert.equal((await register(uri)).status,400);
  assert.equal((await request("/api/oauth-redirects",{method:"PUT",bearer:claude.access_token,body:{uri,enabled:true}})).status,403);
  assert.equal((await request("/api/oauth-redirects",{method:"PUT",bearer:access_token,body:{uri,enabled:true}})).status,200);
  assert.equal((await request("/api/oauth-redirects",{method:"PUT",bearer:access_token,body:{uri:"http://evil.test/callback",enabled:true}})).status,400);
  const reg=await register(uri);assert.equal(reg.status,201);
  await connect((await reg.json()).client_id,uri);
  assert.equal((await request("/api/oauth-redirects",{method:"PUT",bearer:access_token,body:{uri,enabled:false}})).status,200);
  assert.equal((await register(uri)).status,400);
});

test("Gemini confidential DCR is isolated, exact callback consent and PKCE enforced", async t => {
  const {request, options, access_token, file} = await setup(t);
  const redirect_uri = "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-test123";
  const extraUri = "https://oauth-redirect-test.googleusercontent.com/r/user_bound_custom-mcp-test123";
  const sandboxUri = "https://oauth-redirect-sandbox.googleusercontent.com/a/user_bound_custom-mcp-test123";
  const uris = [redirect_uri, extraUri, sandboxUri,
    "https://oauth-redirect.googleusercontent.com/a/user_bound_custom-mcp-test123",
    "https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-test123",
    "https://oauth-redirect-test.googleusercontent.com/a/user_bound_custom-mcp-test123"];
  const resource = options.base + "/mcp";
  const register = (method, redirect_uris=uris) => request("/oauth/register",{method:"POST",body:{
    client_name:"Google",redirect_uris,token_endpoint_auth_method:method}});
  assert.equal((await register("client_secret_post")).status,400);
  assert.equal((await request("/api/oauth-redirects",{method:"PUT",bearer:access_token,body:{uri:redirect_uri,enabled:true}})).status,200);
  assert.equal((await register("client_secret_post",[redirect_uri,"https://evil.example/r/abc"])).status,400);
  assert.equal((await register("client_secret_post",["https://claude.ai/api/mcp/auth_callback"])).status,400);
  const reg = await register("client_secret_post");
  assert.equal(reg.status,201);
  const client = await reg.json();
  assert.equal(client.token_endpoint_auth_method,"client_secret_post");
  assert.ok(client.client_secret.length>=43);
  assert.equal(client.client_secret_expires_at,0);
  const disk = await readFile(file,"utf8");
  assert.ok(!disk.includes(client.client_secret));
  assert.equal(JSON.parse(disk).clients[client.client_id].client_secret_hash,createHash("sha256").update(client.client_secret).digest("hex"));
  const verifier = randomBytes(40).toString("base64url");
  const query = new URLSearchParams({response_type:"code",client_id:client.client_id,redirect_uri,
    code_challenge_method:"S256",code_challenge:createHash("sha256").update(verifier).digest("base64url"),state:"state",scope:"mcp:read"});
  const wrong = new URLSearchParams(query); wrong.set("redirect_uri",extraUri);
  assert.equal((await request("/oauth/authorize?"+wrong)).status,400);
  const wrongResource = new URLSearchParams(query); wrongResource.set("resource","https://other.example/mcp");
  assert.equal((await request("/oauth/authorize?"+wrongResource)).status,400);
  assert.equal((await request("/oauth/authorize?"+query)).status,200);
  const approved = await request("/oauth/authorize?"+query,{method:"POST",form:true,body:{password:options.adminPassword},redirect:"manual"});
  assert.equal(approved.status,302);
  const callback = new URL(approved.headers.get("location"));
  assert.equal(callback.searchParams.get("state"),"state");
  const payload = {grant_type:"authorization_code",client_id:client.client_id,code:callback.searchParams.get("code"),redirect_uri,code_verifier:verifier};
  const exchange = body => request("/oauth/token",{method:"POST",form:true,body});
  assert.equal((await exchange(payload)).status,400);
  assert.equal((await exchange({...payload,client_secret:"wrong"})).status,400);
  assert.equal((await exchange({...payload,client_secret:client.client_secret,resource:"https://evil.example/mcp"})).status,400);
  assert.equal((await exchange({...payload,client_secret:client.client_secret,code_verifier:"x".repeat(43)})).status,400);
  const exchanged = await exchange({...payload,client_secret:client.client_secret});
  assert.equal(exchanged.status,200);
  const tokens = await exchanged.json();
  const claims = JSON.parse(Buffer.from(tokens.access_token.split(".")[1],"base64url"));
  assert.equal(claims.aud,resource);
  assert.equal(claims.scope,"mcp:read");
  assert.equal((await exchange({...payload,client_secret:client.client_secret})).status,400);
  const refresh = {grant_type:"refresh_token",client_id:client.client_id,refresh_token:tokens.refresh_token};
  assert.equal((await exchange(refresh)).status,400);
  const renewed = await exchange({...refresh,client_secret:client.client_secret});
  assert.equal(renewed.status,200);
  assert.equal((await renewed.json()).refresh_token,tokens.refresh_token);
  const basicReg = await register("client_secret_basic",[redirect_uri]);
  assert.equal(basicReg.status,201);
  const basicClient = await basicReg.json();
  const basicQuery = new URLSearchParams(query); basicQuery.set("client_id",basicClient.client_id);
  const basicApproved = await request("/oauth/authorize?"+basicQuery,{method:"POST",form:true,body:{password:options.adminPassword},redirect:"manual"});
  assert.equal(basicApproved.status,302);
  const basicCode = new URL(basicApproved.headers.get("location")).searchParams.get("code");
  const basicPayload = {grant_type:"authorization_code",code:basicCode,redirect_uri,code_verifier:verifier};
  const basic = Buffer.from(basicClient.client_id+":"+basicClient.client_secret).toString("base64");
  assert.equal((await request("/oauth/token",{method:"POST",form:true,basic,body:basicPayload})).status,200);
  const legacy = await register("none",["https://chatgpt.com/connector_platform_oauth_redirect"]);
  assert.equal(legacy.status,201);
  const publicClient = await legacy.json();
  assert.equal(publicClient.client_secret,undefined);
  const legacyQuery = new URLSearchParams(query);
  legacyQuery.set("client_id",publicClient.client_id);
  legacyQuery.set("redirect_uri","https://chatgpt.com/connector_platform_oauth_redirect");
  assert.equal((await request("/oauth/authorize?"+legacyQuery)).status,400);
  legacyQuery.set("resource",resource);
  assert.equal((await request("/oauth/authorize?"+legacyQuery)).status,200);
});
