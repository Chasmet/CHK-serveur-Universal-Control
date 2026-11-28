// Dedicated capabilities for an OAuth connector explicitly scoped to one Fond Vert worker.
const ms={type:"integer",minimum:0}, index={type:"integer",minimum:0}, revision={type:"string"}, text={type:"string",maxLength:12000};
const page={offset:index,limit:{type:"integer",minimum:1,maximum:25}};
const edit={index,start_ms:ms,end_ms:ms,text,revision};
const definitions=[
 ["prompter_status",true,"État du morceau et du prompteur",{},[]],
 ["mcp_diagnostics",true,"État du service MCP Android",{},[]],
 ["analysis_status",true,"Progression réelle de la transcription locale",{},[]],
 ["analysis_start",false,"Lancer une transcription locale avec contrôle de révision",{revision,engine:{type:"string",enum:["whisper","qwen"]},isolate:{type:"boolean"},replace:{type:"boolean"}},["revision"]],
 ["analysis_cancel",false,"Annuler la transcription locale sans perdre les paroles précédentes",{},[]],
 ["lyrics_list",true,"Lire les paroles et leurs horaires",page,[]],
 ["lyrics_search",true,"Rechercher un mot ou une phrase",{...page,query:{type:"string"}},["query"]],
 ["lyrics_audit",true,"Détecter trous, chevauchements et horaires invalides",{},[]],
 ["lyrics_text",true,"Lire le texte intégral",{timestamps:{type:"boolean"}},[]],
 ["lyrics_add",false,"Ajouter un passage",{...edit},["start_ms","end_ms","text","revision"]],
 ["lyrics_update",false,"Corriger un passage",{...edit},["index","revision"]],
 ["lyrics_delete",false,"Supprimer un passage",{index,revision},["index","revision"]],
 ["lyrics_restore",false,"Restaurer la sauvegarde précédant la dernière correction",{revision},["revision"]],
 ["lyrics_batch",false,"Appliquer un lot de corrections atomique",{revision,operations:{type:"array",minItems:1,maxItems:100,items:{type:"object",required:["action"],properties:{action:{type:"string",enum:["lyrics_add","lyrics_update","lyrics_delete"]},...edit}}}},["revision","operations"]],
 ["prompter_seek",false,"Déplacer la position de lecture",{position_ms:ms},["position_ms"]],
 ["prompter_play",false,"Lire ou mettre en pause",{play:{type:"boolean"},position_ms:ms},["play"]],
 ["prompter_open_camera",false,"Demander l'ouverture caméra avec confirmation locale",{},[]],
 ["lyrics_export_pdf",false,"Demander l'export PDF interactif",{},[]],
 ["lyrics_export_local",false,"Créer un PDF dans le stockage privé",{timestamps:{type:"boolean"}},[]]
];
export const fondVertWrite=new Set(definitions.filter(d=>!d[1]).map(d=>d[0]));
export const fondVertShared=new Set(["connector_identity","apps_list","server_status","activity_list","task_submit","task_get","task_cancel"]);
export function fondVertApp(store,allowedApps){
 if(!Array.isArray(allowedApps)||allowedApps.length!==1)return null;
 const app=store.state.apps[allowedApps[0]];
 return app?.name==="Fond Vert Studio"?app:null;
}
export function fondVertTools(app){
 if(!app)return [];
 return definitions.filter(([name,read])=>app.capabilities.some(c=>c.name===name&&c.readOnly===read)).map(([name,read,description,properties,required])=>({
 name,description:description+" ; consulter task_get pour le résultat réel.",
 inputSchema:{type:"object",properties:{...properties,request_id:{type:"string"}},required,additionalProperties:false},
 annotations:{readOnlyHint:read,destructiveHint:!read,openWorldHint:false},
 securitySchemes:[{type:"oauth2",scopes:[read?"mcp:read":"mcp:write"]}]
 }));
}
