import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {buildServer} from "../src/server.mjs";
import {createSecurity} from "../src/security.mjs";

test("power endpoint accepts only the owner's session and explicit JSON; respects dedicated opt-in",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"chk-power-http-"));
  const opts={host:"127.0.0.1",port:0,base:"http://localhost:8787",file:join(dir,"test.json"),
    adminPassword:"local-test-password-only",jwtSecret:"x".repeat(64),renderPowerKey:"", renderPowerDedicated:false,
    renderPowerFetch:()=>{throw Error("unexpected network operation")}};
  const {server,store,config}=await buildServer(opts);
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(async()=>{await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});});
  const base="http://127.0.0.1:"+server.address().port;
  const path=base+"/chk-power/v1/render";
  assert.equal((await fetch(path)).status,401);
  const credentials=await (await fetch(base+"/api/login",{method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({password:opts.adminPassword})})).json();
  const auth={authorization:"Bearer "+credentials.access_token};
  const get=await fetch(path,{headers:auth});
  assert.equal(get.status,200);
  assert.deepEqual(await get.json(),{state:"error",enabled:null,dedicated:false,code:"not_attested_dedicated"});
  await store.change(state=>{state.clients.fixture={enabled:true};});
  const oauth=createSecurity(config,store).token("owner","mcp:read mcp:write","fixture");
  assert.equal((await fetch(path,{headers:{authorization:"Bearer "+oauth}})).status,403);
  const post=(body,extra={})=>fetch(path,{method:"POST",headers:{...auth,"content-type":"application/json","x-chk-power":"1",...extra},body});
  assert.equal((await post('{"enabled":false}',{"x-chk-power":""})).status,415);
  assert.equal((await post('{"enabled":false}',{"content-type":"text/plain"})).status,415);
  assert.equal((await post('{"enabled":false}',{origin:"https://another.invalid"})).status,403);
  assert.equal((await post('{"enabled":"false"}')).status,400);
  assert.equal((await post('{"enabled":false,"id":"another"}')).status,400);
  assert.equal((await post('broken')).status,400);
  assert.equal((await post('{"enabled":false}')).status,403);
  assert.equal((await fetch(path+"?token=forbidden",{headers:auth})).status,403);
  assert.equal((await fetch(path,{method:"DELETE",headers:auth})).status,405);
  assert.equal((await fetch(base+"/health")).status,200);
});
