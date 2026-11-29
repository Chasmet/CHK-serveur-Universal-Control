import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {runInNewContext} from "node:vm";

const script=await readFile(new URL("../public/oauth-login.js",import.meta.url),"utf8");
const origin="https://chk.example.test";
const code="chkc_"+"a".repeat(36);
async function submit(callback, mutate = x=>x){
  const query=new URLSearchParams({redirect_uri:callback,state:"test+state"});
  const href=origin+"/oauth/authorize?"+query;
  const target=new URL(callback);
  target.searchParams.set("code",code);
  target.searchParams.set("state","test+state");
  target.searchParams.set("iss",origin);
  let handler,nav,fetchUrl;
  const form={action:href,elements:{namedItem:()=>({value:"password-test"})},addEventListener:(event,cb)=>{handler=cb;}};
  const feedback={textContent:""}, button={disabled:false};
  runInNewContext(script,{document:{getElementById:id=>({"chk-oauth-form":form,"chk-oauth-button":button,feedback})[id]},
    URL,URLSearchParams,AbortController,setTimeout,clearTimeout,
    FormData:class {constructor(){return [["password","password-test"]];}},
    location:{href,origin},window:{location:{assign:v=>{nav=v;}}},
    fetch:async (url)=>{fetchUrl=url;return {ok:true,json:async()=>({redirect_to:mutate(target.href)})};}});
  await handler({preventDefault(){}});
  assert.equal(fetchUrl,href);
  return {nav,feedback:feedback.textContent,target:target.href};
}
test("Browser authorization accepts exact Grok, ChatGPT, Claude and owner-approved callback",async()=>{
  for(const callback of ["https://grok.com/connectors-oauth-exchange-code/","https://chatgpt.com/connector_platform_oauth_redirect","https://claude.ai/api/mcp/auth_callback","https://example.test/oauth/callback","http://127.0.0.1:7777/oauth/callback","fr.sync30.lesfaits://oauth/callback"]){
    const result=await submit(callback);
    assert.equal(result.nav,result.target,callback);
  }
});
test("Browser authorization refuses substituted host, path, state, issuer and unsafe scheme",async()=>{
  const callback="https://grok.com/connectors-oauth-exchange-code/";
  for(const mutate of [v=>v.replace("grok.com","evil.test"),v=>v.replace("connectors-oauth-exchange-code","another"),v=>v.replace("test%2Bstate","wrong"),v=>v.replace("chk.example.test","evil.test"),v=>"javascript:alert(1)",v=>v+"&extra=1"]){
    const result=await submit(callback,mutate);assert.equal(result.nav,undefined);
  }
});
