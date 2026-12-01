import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/core.mjs";

const ui = ["ui_status","ui_inspect","ui_capture","ui_click","ui_tap",
  "ui_long_press","ui_swipe","ui_type","ui_back"];
const caps = ui.map(name => ({name, readOnly: ["ui_status","ui_inspect","ui_capture"].includes(name)}));

test("visual tools need paired worker, are scoped to CHK, and keep trading approvals", async t => {
  const dir = await mkdtemp(join(tmpdir(), "chk-visual-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const store = new Store(join(dir, "db.json"));
  await store.init();
  const crypto = await store.registerApp({name:"CHK Crypto Analyse 2",
    capabilities:[{name:"portfolio_snapshot",readOnly:true},{name:"trade",readOnly:false}]});
  const other = await store.registerApp({name:"Other app",
    capabilities:[{name:"ui_tap",readOnly:false}]});
  await assert.rejects(() => store.extendVisualCapabilities(crypto.id,
    [{name:"ui_tap",readOnly:true}]), /invalid_visual_capabilities/);
  const update = await store.extendVisualCapabilities(crypto.id, {capabilities:caps});
  assert.equal(update.ok, true);
  assert.equal(update.capability_count, 11);
  const screenshot = await store.submit({app_id:crypto.id,action:"ui_capture",args:{}});
  assert.equal(screenshot.state,"queued");
  const tap = await store.submit({app_id:crypto.id,action:"ui_tap",args:{x:200,y:300}});
  assert.equal(tap.state,"queued");
  const forbidden = await store.submit({app_id:crypto.id,action:"trade",args:{}});
  assert.equal(forbidden.state,"pending_approval");
  const otherTap = await store.submit({app_id:other.id,action:"ui_tap",args:{x:100,y:100}});
  assert.equal(otherTap.state,"pending_approval");
  assert.equal((await store.poll(crypto.id)).action, "ui_capture");
  await store.result(crypto.id,screenshot.id, {ok:true,type:"image/jpeg",
    jpegBase64:"a".repeat(20000)});
  assert.equal(store.getJob(screenshot.id).state, "completed");
  assert.equal(store.getJob(screenshot.id).result.jpegBase64.length,20000);
});

test("CHK Crypto full 37-tool upgrade preserves identity and rejects privilege escalation", async t => {
  const dir = await mkdtemp(join(tmpdir(),"chk-crypto-upgrade-"));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const store = await new Store(join(dir,"db.json")).init();
  const read = ["portfolio_snapshot","tracking_status","app_diagnostics","market_watch_status","bot_rules_summary","bybit_spot_universe","bybit_spot_tickers","bybit_market_scan","bybit_kline","bybit_orderbook","bybit_indicators","bybit_exchange_time","bybit_live_wallet","bybit_live_permissions","bybit_live_orders","bybit_order_history","bybit_live_executions","binance_live_wallet","binance_live_orders","binance_live_executions","local_accounting_snapshot","local_alerts","local_bot_details","local_chart_state","local_tracking_walls","local_tracking_history","local_tracking_notes","bybit_instrument_rules"];
  const full = [...caps,...read.map(name=>({name,readOnly:true}))];
  const crypto = await store.registerApp({name:"CHK Crypto Analyse 2",
    capabilities:[...caps,...read.slice(0,12).map(name=>({name,readOnly:true}))]});
  const other = await store.registerApp({name:"Other app",capabilities:[]});
  assert.equal(crypto.capabilities.length,21);
  await assert.rejects(()=>store.extendCryptoCapabilities(other.id,{capabilities:full}),/invalid_crypto_app/);
  await assert.rejects(()=>store.extendCryptoCapabilities(crypto.id,{capabilities:full.map(c=>c.name==="bybit_live_wallet"?{...c,readOnly:false}:c)}),/invalid_crypto_capabilities/);
  await assert.rejects(()=>store.extendCryptoCapabilities(crypto.id,{capabilities:full.map(c=>c.name==="bybit_live_wallet"?{name:"withdraw",readOnly:true}:c)}),/invalid_crypto_capabilities/);
  assert.equal((await store.extendCryptoCapabilities(crypto.id,{capabilities:caps})).capability_count,21);
  const updated=await store.extendCryptoCapabilities(crypto.id,{capabilities:full});
  assert.equal(updated.capability_count,37);
  assert.equal(updated.id,crypto.id);
  assert.equal(store.appAuthorized(crypto.id,crypto.secret),true);
  assert.equal((await store.extendCryptoCapabilities(crypto.id,{capabilities:full})).capability_count,37);
  const job=await store.submit({app_id:crypto.id,action:"bybit_live_wallet",args:{}});
  assert.equal(job.state,"queued");
  assert.equal((await store.poll(crypto.id)).id,job.id);
  await store.result(crypto.id,job.id,{ok:true,accounts:[]});
  assert.equal(store.getJob(job.id).state,"completed");
  await assert.rejects(()=>store.submit({app_id:crypto.id,action:"withdraw"}),/capability_not_registered/);
});
