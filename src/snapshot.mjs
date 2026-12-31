import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

// Terminal browser replies are immutable. Reuse their encoded bytes when committing
// the queue instead of escaping the entire DOM/screenshot history on every lease.
// The file remains a single ordinary JSON document, readable by older versions.
const encoded = new WeakMap();
const comma = Buffer.from(",");
const end = Buffer.from("}}");

function sealedJob(metadata, record, offset) {
  // Avoid retaining a second copy of the large request and reply in memory.
  const read = () => JSON.parse(record.toString("utf8", offset));
  const job = Object.freeze({ ...metadata, get args() { return read().args; },
    get result() { return read().result; } });
  encoded.set(job, record);
  return job;
}

function encodeSnapshot(state, browserName) {
  const { jobs, ...rest } = state;
  const chunks = [Buffer.from(JSON.stringify(rest).slice(0, -1) + ',"jobs":{')];
  let first = true;
  for (const [id, job] of Object.entries(jobs)) {
    if (!first) chunks.push(comma);
    first = false;
    let record = encoded.get(job);
    if (!record) {
      const prefix = JSON.stringify(id) + ":";
      record = Buffer.from(prefix + JSON.stringify(job));
      if (state.apps[job.app_id]?.name === browserName &&
          (job.state === "completed" || job.state === "failed")) {
        const { args, result, ...metadata } = job;
        jobs[id] = sealedJob(metadata, record, Buffer.byteLength(prefix));
      }
    }
    chunks.push(record);
  }
  chunks.push(end);
  return chunks;
}

// Group tiny records so platforms that perform one filesystem operation per
// buffer do not issue a separate write for every comma and row. Keep an upper
// bound on extra memory when an installation has a large history.
export async function writeChunks(handle, chunks) {
  for (let i = 0; i < chunks.length;) {
    const start = i;
    let size = 0;
    while (i < chunks.length && size < 1024 * 1024) size += chunks[i++].length;
    const block = i === start + 1 ? chunks[start] : Buffer.concat(chunks.slice(start, i), size);
    for (let offset = 0; offset < block.length;) {
      const { bytesWritten } = await handle.write(block, offset, block.length - offset);
      if (bytesWritten <= 0) throw Error("snapshot_write_failed");
      offset += bytesWritten;
    }
  }
}

export async function writeQueueSnapshot(file, state, browserName) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID() + ".tmp";
  const handle = await open(temp, "wx", 0o600);
  try {
    try { await writeChunks(handle, encodeSnapshot(state, browserName)); }
    finally { await handle.close(); }
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}
