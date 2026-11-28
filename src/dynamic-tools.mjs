import {createHash} from "node:crypto";
import {fondVertTools} from "./fondvert-tools.mjs";

// Data-only, bounded JSON Schema subset. No references, code, URLs or custom validators.
const namePattern=/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const forbidden=new Set(["__proto__","constructor","prototype","request_id"]);
const types=new Set(["object","array","string","integer","number","boolean","null"]);
const own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
const validObject=o=>o!==null&&typeof o==="object"&&!Array.isArray(o);
const fail=()=>{throw Error("invalid_capability_schema");};
export function sanitizeSchema(value){
 if(!validObject(value)||Buffer.byteLength(JSON.stringify(value),"utf8")>16000||value.type!=="object")fail();
 let nodes=0;
 function visit(s,depth){
  if(!validObject(s)||depth>6||++nodes>180||!types.has(s.type))fail();
  const keys=new Set(["type","description","enum","properties","required","additionalProperties","items","minLength","maxLength","minimum","maximum","minItems","maxItems"]);
  if(Object.keys(s).some(k=>!keys.has(k)))fail();
  const out={type:s.type};
  if(s.description!==undefined){if(typeof s.description!=="string")fail();out.description=s.description.slice(0,300);}
  if(s.enum!==undefined){
   if(!Array.isArray(s.enum)||!s.enum.length||s.enum.length>50||s.enum.some(v=>v!==null&&!["string","number","boolean"].includes(typeof v)||typeof v==="string"&&v.length>300))fail();
   out.enum=[...s.enum];
  }
  if(s.type==="object"){
   const props=s.properties??{};
   if(!validObject(props)||Object.keys(props).length>50)fail();
   out.properties=Object.create(null);
   for(const [k,v] of Object.entries(props)){if(!namePattern.test(k)||forbidden.has(k))fail();out.properties[k]=visit(v,depth+1);}
   const required=s.required??[];
   if(!Array.isArray(required)||new Set(required).size!==required.length||required.some(k=>typeof k!=="string"||!own(out.properties,k)))fail();
   out.required=[...required];
   if(s.additionalProperties!==undefined&&typeof s.additionalProperties!=="boolean")fail();
   out.additionalProperties=s.additionalProperties??false;
  }else if(s.type==="array"){
   if(!s.items)fail();out.items=visit(s.items,depth+1);
  }
  for(const k of ["minLength","maxLength","minItems","maxItems","minimum","maximum"]){
   if(s[k]===undefined)continue;
   if(typeof s[k]!=="number"||!Number.isFinite(s[k])||(!["minimum","maximum"].includes(k)&&(!Number.isInteger(s[k])||s[k]<0||s[k]>96000)))fail();
   if((k.endsWith("Length")&&s.type!=="string")||(k.endsWith("Items")&&s.type!=="array")||(["minimum","maximum"].includes(k)&&!["integer","number"].includes(s.type)))fail();
   out[k]=s[k];
  }
  if(out.minLength>out.maxLength||out.minItems>out.maxItems||out.minimum>out.maximum)fail();
  return out;
 }
 return visit(value,0);
}
export function validateArguments(value,schema){
 if(!schema)return;
 function check(v,s){
  const ok=s.type==="object"?validObject(v):s.type==="array"?Array.isArray(v):s.type==="null"?v===null:s.type==="integer"?Number.isSafeInteger(v):s.type==="number"?typeof v==="number"&&Number.isFinite(v):typeof v===s.type;
  if(!ok||(s.enum&&!s.enum.includes(v)))throw Error("invalid_tool_arguments");
  if(s.type==="object"){
   for(const k of s.required||[])if(!own(v,k))throw Error("invalid_tool_arguments");
   for(const [k,x] of Object.entries(v)){if(forbidden.has(k))throw Error("invalid_tool_arguments");if(own(s.properties||{},k))check(x,s.properties[k]);else if(s.additionalProperties===false)throw Error("invalid_tool_arguments");}
  }else if(s.type==="array"){if(v.length<(s.minItems??0)||v.length>(s.maxItems??96000))throw Error("invalid_tool_arguments");for(const x of v)check(x,s.items);}
  else if(s.type==="string"){if(v.length<(s.minLength??0)||v.length>(s.maxLength??96000))throw Error("invalid_tool_arguments");}
  else if(["integer","number"].includes(s.type)){if(v<(s.minimum??-Infinity)||v>(s.maximum??Infinity))throw Error("invalid_tool_arguments");}
 }
 check(value,schema);
}
export const scopedShared=new Set(["connector_identity","connector_bind_app","apps_list","server_status","activity_list","task_submit","task_get","task_cancel"]);
export function customApp(store,allowed){
 if(!Array.isArray(allowed)||allowed.length!==1)return null;
 const a=store.state.apps[allowed[0]];
 // Preserve the existing special security policies and routes for built-in integrations.
 if(!a||a.system||a.name==="CHK Agent Browser Android · Local 3"||a.name.startsWith("CHK Crypto")||a.name.startsWith("LES FAITS"))return null;
 return a;
}
export function dynamicTools(app,reserved){
 if(!app)return [];
 const known=new Map(app.name==="Fond Vert Studio"?fondVertTools(app).map(t=>[t.name,t]):[]);
 const used=new Set(reserved);
 const entries=[];
 for(const cap of app.capabilities){
  if(!cap||!namePattern.test(cap.name)||typeof cap.readOnly!=="boolean")continue;
  let name=cap.name;
  if(used.has(name)){name="app_"+createHash("sha256").update(cap.name).digest("hex").slice(0,24);if(used.has(name))continue;}
  used.add(name);
  const old=known.get(cap.name);
  const schema=cap.inputSchema||null;
  const inputSchema=schema?{...schema,properties:{...schema.properties,request_id:{type:"string",maxLength:100}}}:old?.inputSchema??{type:"object",properties:{request_id:{type:"string",maxLength:100}},additionalProperties:true};
  entries.push({action:cap.name,readOnly:cap.readOnly,schema,tool:{name,description:(cap.description||old?.description||cap.name)+" — commande de l’application ; lire task_get pour confirmer le résultat.",inputSchema,
   annotations:{readOnlyHint:cap.readOnly,destructiveHint:!cap.readOnly,openWorldHint:false},
   securitySchemes:[{type:"oauth2",scopes:[cap.readOnly?"mcp:read":"mcp:write"]}]}});
 }
 return entries;
}
