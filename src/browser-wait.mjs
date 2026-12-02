import { setTimeout as sleep } from "node:timers/promises";
import { performance } from "node:perf_hooks";

export function validateWaitMs(value) {
  if (value === undefined) return 0;
  if (!Number.isInteger(value) || value < 0 || value > 10000) throw Error("invalid_wait_ms");
  return value;
}

// No re-submit, no automatic retry and no claim that a timed-out action failed.
// Pending approval returns immediately to avoid waiting on a user decision.
export async function waitForJob(store, job, waitMs) {
  if (!job || !waitMs) return job;
  const deadline = performance.now() + waitMs;
  let current = job;
  while (["queued","leased"].includes(current.state)) {
    const left = deadline - performance.now();
    if (left <= 0) return {...current,wait_timed_out:true,wait_ms:waitMs,next_action:"task_get"};
    await sleep(Math.min(125,left));
    current = store.getJob(job.id);
    if (!current) return {error:"task_not_found"};
  }
  return current;
}
