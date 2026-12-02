import test from "node:test";
import assert from "node:assert/strict";
import { waitForJob, validateWaitMs } from "../src/browser-wait.mjs";
import { browserRoutes, browserTools } from "../src/browser-tools.mjs";
test("wait_ms validates and preserves asynchronous behavior", async () => {
  for (const v of [-1,10001,1.5,"1000",null]) assert.throws(()=>validateWaitMs(v),/invalid_wait_ms/);
  assert.equal(validateWaitMs(undefined),0);
  const job={id:"test",state:"queued"};
  assert.equal(await waitForJob({getJob(){throw Error("unexpected poll")}},job,0),job);
});
test("wait returns final result, but never resubmits", async () => {
  const job={id:"test",state:"leased"};let reads=0;
  const result=await waitForJob({getJob(id){assert.equal(id,job.id);reads++;return {...job,state:"completed",result:{ok:true}};}},job,500);
  assert.equal(result.state,"completed");assert.equal(reads,1);
});
test("wait timeout preserves leased state and approval is immediate", async () => {
  const job={id:"test",state:"leased"};
  const result=await waitForJob({getJob(){return job}},job,5);
  assert.equal(result.state,"leased");assert.equal(result.wait_timed_out,true);assert.equal(result.next_action,"task_get");
  const pending={id:"test",state:"pending_approval"};
  assert.equal(await waitForJob({getJob(){throw Error("unexpected poll")}},pending,500),pending);
});
test("scroll exposes the existing Android action and wait schema", () => {
  assert.equal(browserRoutes.browser_scroll.action,"browser_scroll");
  assert.equal(browserRoutes.browser_scroll.write,true);
  const tool=browserTools.find(t=>t.name==="browser_scroll");
  assert.equal(tool.inputSchema.properties.wait_ms.maximum,10000);
  assert.equal(tool.inputSchema.properties.max_steps.maximum,20);
});
