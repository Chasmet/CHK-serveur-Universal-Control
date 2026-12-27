import test from "node:test";
import assert from "node:assert/strict";
import {createRenderPower} from "../src/render-power.mjs";
const id = "srv-da4l58gjo6nc73db9j00";
const url = "https://api.render.com/v1/services/" + id;
function fixture(ext = {}) {
  const calls = [], service = {id, name:"chk-binance-workspace-mcp", type:"web_service",
    repo:"https://github.com/Chasmet/APK-Installer-Web-CHK", branch:"binance-portfolio-app",
    rootDir:"", serviceDetails:{envSpecificDetails:{startCommand:"cd chk-binance-workspace-mcp && npm start"}},
    suspended:"not_suspended", suspenders:[], ...ext};
  const request = async (target, options) => {
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.authorization, "Bearer fixture-key");
    calls.push([options.method, target]);
    if (options.method === "GET") { assert.equal(target, url); return Response.json(service); }
    assert.ok([url+"/suspend",url+"/resume"].includes(target));
    service.suspended = target.endsWith("/suspend") ? "suspended" : "not_suspended";
    service.suspenders = service.suspended === "suspended" ? ["user"] : [];
    return new Response(null, {status:204});
  };
  return {calls, service, request, power:createRenderPower({key:"fixture-key", dedicated:true, request})};
}
test("default/shared, missing key and identity drift are never actionable", async () => {
  const {request, calls} = fixture();
  for (const opt of [{}, {key:"fixture-key"}, {dedicated:true}]) {
    const power = createRenderPower({...opt, request});
    assert.equal((await power())[1].dedicated,false);
    assert.ok((await power(false))[0] >= 400);
  }
  assert.equal(calls.length, 0);
  for (const change of [{name:"other"}, {id:"srv-other"}, {type:"worker"}, {branch:"other"}, {repo:"other"},
    {rootDir:"other"}, {serviceDetails:{}}, {suspended:"new_unknown_state"}]) {
    const f = fixture(change);
    assert.equal((await f.power(false))[0],502);
    assert.deepEqual(f.calls,[["GET",url]]);
  }
});
test("verify provider status, suspend and resume exactly one dedicated target; duplicate request is a no-op", async () => {
  const f = fixture();
  assert.deepEqual(await f.power(),[200,{state:"enabled",enabled:true,dedicated:true}]);
  assert.deepEqual(await f.power(false),[200,{state:"off",enabled:false,dedicated:true}]);
  assert.equal((await f.power(false))[0],200);
  assert.deepEqual(await f.power(true),[200,{state:"enabled",enabled:true,dedicated:true}]);
  assert.deepEqual(f.calls.filter(c=>c[0]==="POST"),[["POST",url+"/suspend"],["POST",url+"/resume"]]);
});
test("do not attempt to override non-user suspension", async () => {
  for (const reasons of [[],["billing"],["user","admin"],null]) {
    const f=fixture({suspended:"suspended",suspenders:reasons});
    assert.equal((await f.power(true))[0],409);
    assert.deepEqual(f.calls,[["GET",url]]);
  }
});
test("a lost reply or delayed state never triggers an automatic resend", async () => {
  for (const throws of [true,false]) {
    const f=fixture(); let writes=0, time=0;
    const power=createRenderPower({key:"fixture-key",dedicated:true,now:()=>time,request:(u,o)=>{
      if(o.method==="POST"){writes++;if(throws)throw Error("transport");return new Response(null,{status:204});}
      return f.request(u,o);
    }});
    assert.equal((await power(false))[0],throws ? 502 : 202);
    assert.equal((await power())[1].state,"stopping");
    assert.equal((await power(true))[0],409);
    assert.equal((await power(false))[0],202);
    time=31000;
    assert.equal((await power())[1].state,"enabled");
    assert.equal(writes,1);
  }
});
