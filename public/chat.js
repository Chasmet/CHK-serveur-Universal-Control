let token = "";
const $ = id => document.getElementById(id);
const notice = message => { $("notice").textContent = message; };
function line(role, content) {
  const el = document.createElement("div");
  el.className = "line";
  const title = document.createElement("div");
  title.className = "role";
  title.textContent = role;
  const text = document.createElement("div");
  text.textContent = typeof content === "string" ? content : JSON.stringify(content, null, 2);
  el.append(title, text);
  $("messages").appendChild(el);
  $("messages").scrollTop = $("messages").scrollHeight;
}
async function request(path, body, method) {
  const res = await fetch(path, { method: method || (body ? "POST" : "GET"),
    headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  const data = await res.json();
  if (!res.ok) throw Error(data.error || "HTTP " + res.status);
  return data;
}
$("loginform").onsubmit = async event => {
  event.preventDefault();
  try {
    const data = await request("/api/login", { password: $("password").value });
    token = data.access_token;
    $("password").value = "";
    $("loginpanel").hidden = true;
    $("chatpanel").hidden = false;
    $("status").textContent = "Connecté";
    notice("");refreshDash();loadAppCards(0);
  } catch (error) { notice(error.message); }
};
$("chatform").onsubmit = async event => {
  event.preventDefault();
  const msg = $("message").value.trim();
  if (!msg) return;
  $("message").value = "";
  line("Vous", msg);
  $("chatform").querySelector("button").disabled = true;
  try {
    const result = await request("/api/chat", { message: msg });
    line("CHK AI", result.reply);
    if (result.tools?.length) line("Outils utilisés", result.tools);
    notice("");
  } catch (error) { line("Erreur", error.message); }
  finally { $("chatform").querySelector("button").disabled = false; }
};
$("apps").onclick = async () => {
  try {
    const response = await request("/api/apps"); line("Applications enregistrées", response.apps);
    if(response.next_offset !== null) {
      const more=document.createElement("button");more.textContent="Applications suivantes";
      let offset=response.next_offset;
      more.onclick=async()=>{try{
        const page=await request("/api/apps?offset="+offset);line("Applications enregistrées",page.apps);
        offset=page.next_offset;more.disabled=offset===null;
      }catch(e){notice(e.message);}};
      $("messages").appendChild(more);
    }
  }
  catch (error) { notice(error.message); }
};

$("tasks").onclick = async () => {
  try {
    const tasks = (await request("/api/tasks")).tasks;
    line("Tâches et statuts", tasks);
    for (const task of tasks.filter(item => item.state === "pending_approval")) {
      const btn = document.createElement("button");
      btn.textContent = "Approuver " + task.action + " / " + task.app_id + " (" + task.id.slice(0, 8) + ")";
      btn.style.margin = "8px";
      btn.onclick = async () => {
        if (!window.confirm("Autoriser cette action ?\n" + JSON.stringify({ app_id: task.app_id, action: task.action, args: (task.args || "non affichés") }, null, 2))) return;
        try {
          const outcome = await request("/api/tasks/" + task.id + "/approve", {});
          line("Validation effectuée", outcome.task);
          btn.disabled = true;
        } catch (e) { notice(e.message); }
      };
      $("messages").appendChild(btn);
    }
  } catch (error) { notice(error.message); }
};

let connectorOffset=0,connectorNext=null;
function node(tag,text){const e=document.createElement(tag);if(text)e.textContent=text;return e;}
async function loadConnectors(offset=0){
  try{
    const data=await request('/api/connectors?offset='+offset+'&query='+encodeURIComponent($("connectorquery").value));
    connectorOffset=offset;connectorNext=data.next_offset;$("connectorrows").replaceChildren();
    $("connectorpage").textContent=data.total?`${offset+1}–${offset+data.connectors.length} / ${data.total}`:'Aucun connecteur';
    $("connectorprev").disabled=offset===0;$("connectornext").disabled=connectorNext===null;
    const extras=node('details');extras.className='line';
    extras.append(node('summary','Compatibilité OAuth — autres assistants IA'));
    extras.append(node('p','Ajoutez uniquement une URI de retour OAuth exacte, fournie par un assistant MCP de confiance. Une connexion exige toujours votre accord. Retirer une URI bloque les nouvelles autorisations ; désactivez aussi le connecteur existant si nécessaire.'));
    const uris=await request('/api/oauth-redirects');
    for(const uri of uris.redirects){
      const row=node('div');row.append(node('p',uri));
      const remove=node('button','Retirer cette URI');remove.type='button';
      remove.onclick=async()=>{try{if(!window.confirm('Retirer cette URI OAuth ?'))return;await request('/api/oauth-redirects',{uri,enabled:false},'PUT');await loadConnectors(connectorOffset);}catch(e){notice(e.message);}};
      row.append(remove);extras.append(row);
    }
    const field=node('input');field.type='url';field.placeholder='https://assistant.example/oauth/callback';field.setAttribute('aria-label','URI de redirection OAuth exacte');
    const add=node('button','Autoriser cette URI');add.type='button';
    add.onclick=async()=>{try{const uri=field.value.trim();if(!window.confirm('Faire confiance à cette URI de retour OAuth : '+uri+' ?'))return;await request('/api/oauth-redirects',{uri,enabled:true},'PUT');await loadConnectors(connectorOffset);}catch(e){notice(e.message);}};
    extras.append(field,add);$("connectorrows").append(extras);
    for(const c of data.connectors){
      const card=node('details');card.className='line';
      card.append(node('summary',`${c.name||'ChatGPT'} · ${c.enabled?'activé':'désactivé'} · ${c.id.slice(-8)}`));
      const label=node('label','Nom du connecteur');const name=node('input');name.value=c.name||'';name.maxLength=80;label.append(name);card.append(label);
      card.append(node('p','Identifiant : '+c.id));
      const auto=node('button',c.automatic_operations?'Désactiver les opérations courantes automatiques':'Autoriser les opérations courantes sur toutes les applications compatibles');
      auto.type='button';
      auto.onclick=async()=>{try{
        const enabled=!c.automatic_operations;
        if(!window.confirm(enabled?'Autoriser une seule fois les opérations ordinaires des applications compatibles pour ce connecteur ? Les opérations sensibles restent soumises aux protections.':'Désactiver ce mode pour ce connecteur ?'))return;
        const resume=enabled&&window.confirm('Libérer aussi les demandes ordinaires déjà en attente pour ce connecteur ?');
        await request('/api/connectors/'+c.id+'/automatic-operations',{enabled,resume_pending:resume},'PUT');
        notice('Mode automatique enregistré.');await loadConnectors(connectorOffset);
      }catch(e){notice(e.message);}};
      card.append(auto);

      const enabled=node('input');enabled.type='checkbox';enabled.checked=c.enabled;enabled.style.width='auto';
      const enabledLabel=node('label',' Activer ce connecteur');enabledLabel.prepend(enabled);card.append(enabledLabel);
      const all=node('input');all.type='checkbox';all.checked=c.app_ids===null;all.style.width='auto';
      const allLabel=node('label',' Autoriser toutes mes applications');allLabel.prepend(all);card.append(node('br'),allLabel);
      const selection=new Set(c.app_ids||[]);const count=node('p');const updateCount=()=>{count.textContent=all.checked?'Toutes les applications sont autorisées':selection.size+' application(s) autorisée(s)';};
      all.onchange=updateCount;updateCount();card.append(count);
      const search=node('input');search.type='search';search.placeholder='Chercher une application par son nom';search.setAttribute('aria-label','Chercher une application');
      const results=node('div');const searchButton=node('button','Chercher les applications');searchButton.type='button';
      searchButton.onclick=async()=>{try{
        const page=await request('/api/apps?limit=25&query='+encodeURIComponent(search.value));results.replaceChildren();
        for(const app of page.apps){
          const box=node('input');box.type='checkbox';box.style.width='auto';box.checked=selection.has(app.id);
          box.onchange=()=>{all.checked=false;if(box.checked)selection.add(app.id);else selection.delete(app.id);updateCount();};
          const row=node('label',' '+app.name);row.prepend(box);results.append(row,node('br'));
        }
        if(page.next_offset!==null)results.append(node('p','Affinez la recherche pour retrouver les autres applications.'));
      }catch(e){notice(e.message);}};
      card.append(search,searchButton,results);
      const save=node('button','Enregistrer');save.type='button';save.onclick=async()=>{try{
        await request('/api/connectors/'+c.id,{name:name.value,enabled:enabled.checked,app_ids:all.checked?null:[...selection]},'PUT');
        notice('Connecteur enregistré.');await loadConnectors(connectorOffset);
      }catch(e){notice(e.message);}};card.append(save);$("connectorrows").append(card);
    }
  }catch(e){notice(e.message);}
}
$("connectors").onclick=()=>{$("connectorpanel").hidden=false;loadConnectors();};
$("connectorsearch").onclick=()=>loadConnectors();
$("connectorprev").onclick=()=>loadConnectors(Math.max(0,connectorOffset-25));
$("connectornext").onclick=()=>{if(connectorNext!==null)loadConnectors(connectorNext);};

$("permissions").onclick=async()=>{try{
  const data=await request('/api/report-permissions');
  const oldPanel=$("reportpermissions");if(oldPanel)oldPanel.remove();
  const panel=node('section');panel.id='reportpermissions';panel.className='line';
  panel.append(node('h2','Applications — Autorisation permanente'));
  panel.append(node('p','Autorisez uniquement le connecteur et le téléphone souhaités. Les actions autorisées sont listées pour chaque application.'));
  for(const app of data.apps.sort((a,b)=>b.registered_at-a.registered_at)){
    const card=node('div');card.className='line';
    card.append(node('p',app.name+' · '+app.id.slice(-8)+' · associé le '+new Date(app.registered_at).toLocaleString()));
    card.append(node('p','Actions : '+(app.actions||[]).join(', ')));
    for(const c of app.connectors){
      const row=node('div');
      row.append(node('p',c.name+' · '+c.id.slice(-8)+' · '+(c.grant?.enabled?'Autorisé':'Non autorisé')));
      const btn=node('button',c.grant?.enabled?'Révoquer':'Autoriser durablement');btn.type='button';
      btn.onclick=async()=>{try{
        const enabled=!c.grant?.enabled;
        if(!window.confirm((enabled?'Autoriser durablement ':'Révoquer ')+c.name+' ('+c.id.slice(-8)+') pour '+app.name+' ('+app.id.slice(-8)+') ?'))return;
        const resume=enabled&&window.confirm('Autoriser également les tâches '+app.name+' déjà en attente pour ce téléphone et ce connecteur ?');
        await request('/api/report-permissions',{app_id:app.id,connector_id:c.id,enabled,resume_pending:resume},'PUT');
        notice(enabled?'Autorisation enregistrée pour '+app.name+'.':'Autorisation révoquée pour '+app.name+'.');
        await $("permissions").onclick();
      }catch(e){notice(e.message);}};
      row.append(btn);card.append(row);
    }
    panel.append(card);
  }
  if(!data.apps.length)panel.append(node('p','Aucune application compatible.'));
  $("messages").append(panel);panel.scrollIntoView({block:'start'});
  line("Autorisations Android CHK Browser",await request('/api/permissions'));
}catch(e){notice(e.message);}};
$("activity").onclick=async()=>{try{
  const page=await request('/api/activity');line("Journal d’activité",page);
  if(page.next_offset!==null){let offset=page.next_offset;const more=node('button','Activités suivantes');more.onclick=async()=>{try{const p=await request('/api/activity?offset='+offset);line('Journal d’activité',p);offset=p.next_offset;more.disabled=offset===null;}catch(e){notice(e.message);}};$("messages").append(more);}
}catch(e){notice(e.message);}};

let appOffset=0,appNext=null,refreshing=false;
async function refreshDash(){
 if(!token||refreshing)return;refreshing=true;
 try{const d=await request('/api/maintenance');$("metrics").replaceChildren();
 for(const [label,value] of [["Moteur",d.version],["Applications",d.apps],["En ligne",d.online],["Connecteurs",d.connectors],["Capacités",d.tools],["Tâches actives",d.active_jobs],["À approuver",d.jobs.pending_approval||0],["RAM (Mo)",d.memory_mb]]){
 const card=node("div");card.className="metric";card.append(node("small",label),node("strong",String(value)));$("metrics").append(card);}
 $("maintenanceinfo").textContent="Moteur actif depuis "+Math.floor(d.uptime_seconds/60)+" min · les mises à jour automatiques sont gérées par le lanceur Windows · tâches persistantes.";
 }catch(e){notice(e.message);}finally{refreshing=false;}
}
async function loadAppCards(offset){
 try{const d=await request('/api/apps?limit=12&offset='+offset+'&query='+encodeURIComponent($("appquery").value));appOffset=offset;appNext=d.next_offset;$("appgrid").replaceChildren();
 for(const a of d.apps){const card=node("article");card.className="appcard";card.append(node("h3",a.name));
 const status=node("p",a.online===true?"En ligne":a.online===false?"Hors ligne":"Module local");status.className=a.online?"online":"offline";card.append(status,node("p",a.capabilities.length+" outils"));
 const details=node("details");details.append(node("summary","Catalogue des commandes"));for(const c of a.capabilities)details.append(node("p",c.name+" · "+(c.readOnly?"Lecture":"Action")+" — "+(c.description||"")));card.append(details);$("appgrid").append(card);}
 $("apppage").textContent=d.total?String(offset+1)+"–"+String(offset+d.apps.length)+" / "+d.total:"Aucune application";$("appprev").disabled=offset===0;$("appnext").disabled=appNext===null;
 }catch(e){notice(e.message);}
}
$("refreshdash").onclick=()=>{refreshDash();loadAppCards(appOffset);};
$("appsearch").onclick=()=>loadAppCards(0);
$("appprev").onclick=()=>loadAppCards(Math.max(0,appOffset-12));
$("appnext").onclick=()=>{if(appNext!==null)loadAppCards(appNext);};
$("invite").onclick=async()=>{try{if(!confirm("Créer une invitation à usage unique pour une application de confiance ?"))return;const r=await request('/api/invites',{});$("inviteout").textContent=r.invite+" · expire à "+new Date(r.expires_at).toLocaleTimeString();}catch(e){notice(e.message);}};
$("logout").onclick=()=>{token="";$("inviteout").textContent="";$("metrics").replaceChildren();$("appgrid").replaceChildren();$("messages").replaceChildren();$("connectorrows").replaceChildren();$("chatpanel").hidden=true;$("loginpanel").hidden=false;$("status").textContent="Non connecté";};
setInterval(()=>{if(token&&!document.hidden)refreshDash();},15000);
