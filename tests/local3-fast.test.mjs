import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BROWSER_NAME, deviceConsent } from '../src/autonomy.mjs';
import { Store } from '../src/core.mjs';
import { buildServer } from '../src/server.mjs';
import { writeChunks } from '../src/snapshot.mjs';

const original = JSON.parse(await readFile(new URL('../src/browser-capabilities.json', import.meta.url), 'utf8'));
const previous = [...original,
  ...['browser_viewport_status', 'browser_full_page_scan', 'notes_folders'].map(name => ({ name, readOnly: true })),
  ...['browser_download_file', 'browser_click_when_enabled', 'browser_viewport', 'notes_folder_save',
    'notes_folder_delete', 'notes_move'].map(name => ({ name, readOnly: false }))];
const latest = [...previous, { name: 'files_render', readOnly: true }, { name: 'files_inspect', readOnly: true }];

async function tempFile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'chk-local3-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'server.json');
}
async function fixture(t) {
  const store = await new Store(await tempFile(t)).init();
  const app = await store.registerApp({ name: BROWSER_NAME, capabilities: original });
  return { store, app };
}

test('Browser manifests accept known revisions and preserve approval on new writes', async t => {
  const { store, app } = await fixture(t);
  await deviceConsent(store, app.id, { enabled: true });
  const put = capabilities => store.extendBrowserCapabilities(app.id, { capabilities });
  for (const caps of [original, previous, latest, latest]) {
    const reply = await put(caps);
    assert.equal(reply.capability_count, caps.length);
  }
  for (const caps of [
    [...latest, latest[0]], latest.slice(1), [...latest.slice(1), latest[1]],
    [...latest.slice(1), { name: 'unknown', readOnly: true }],
    latest.map(c => c.name === 'browser_viewport' ? { ...c, readOnly: true } : c)
  ]) await assert.rejects(put(caps), /invalid_browser_capabilities/);
  const submit = action => store.submit({ app_id: app.id, action });
  assert.equal((await submit('browser_viewport_status')).state, 'queued');
  assert.equal((await submit('browser_click')).state, 'queued');
  assert.equal((await submit('notes_folder_delete')).state, 'pending_approval');
  assert.equal((await submit('browser_click_when_enabled')).state, 'pending_approval');
});

async function httpFixture(t) {
  const file = await tempFile(t);
  const { store, server } = await buildServer({ host: '127.0.0.1', port: 0, file,
    base: 'http://localhost:8787', adminPassword: 'local3-test-password',
    jwtSecret: 'q'.repeat(64), ollamaUrl: '', legacyUrl: '' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const app = await store.registerApp({ name: BROWSER_NAME, capabilities: original });
  return { file, server, store, app, base: 'http://127.0.0.1:' + server.address().port };
}

test('Browser screenshot returns the image in one MCP request and supports wait_ms=0', async t => {
  const { base, app, store } = await httpFixture(t);
  const post = async (path, body, token) => (await fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify(body)
  })).json();
  const login = await post('/api/login', { password: 'local3-test-password' });
  const capture = async args => (await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'browser_screenshot', arguments: { app_id: app.id, ...args } }
  }, login.access_token)).result;
  const waiting = store.poll(app.id, 4000);
  const response = capture({});
  const lease = await waiting;
  assert.equal(lease.action, 'browser_capture');
  const jpeg = Buffer.from([255, 216, 255, 0, 0, 255, 217]).toString('base64');
  await store.result(app.id, lease.id, { ok: true, message: JSON.stringify({ jpeg_base64: jpeg, width: 1, height: 1 }) });
  const completed = await response;
  assert.equal(completed.structuredContent.state, 'completed');
  assert.equal(completed.content[1].data, jpeg);
  const queued = await capture({ wait_ms: 0 });
  assert.equal(queued.structuredContent.state, 'queued');
  assert.equal((await store.poll(app.id)).id, queued.structuredContent.id);
});

test('Local 3 opt-in reply is small and retains the complete authenticated result', async t => {
  const { file, base, app, store } = await httpFixture(t);
  const request = { app_id: app.id, action: 'browser_capture', request_id: 'test-capture-once' };
  const task = await store.submit(request);
  assert.equal((await store.poll(app.id)).id, task.id);
  const result = { ok: true, data: 'a'.repeat(320000) };
  const post = (prefer, token = app.secret) =>
    fetch(base + '/api/agent/' + app.id + '/result', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token,
        ...(prefer ? { prefer: 'return=minimal' } : {}) },
      body: JSON.stringify({ task_id: task.id, result })
    });
  assert.equal((await post(true, 'wrong')).status, 401);
  const reply = await post(true);
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('preference-applied'), 'return=minimal');
  const text = await reply.text();
  assert.ok(text.length < 100);
  assert.deepEqual(JSON.parse(text), { task: { id: task.id, state: 'completed' } });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).jobs[task.id].result, result);
  const before = await stat(file);
  const full = (await (await post(false)).json()).task;
  assert.deepEqual(full.result, result);
  assert.ok(full.timing.before_delivery_ms >= 0);
  assert.ok(full.timing.delivery_to_result_ms >= 0);
  assert.equal((await store.submit(request)).id, task.id);
  assert.equal(await store.poll(app.id), null);
  const after = await stat(file);
  assert.equal(before.ino, after.ino);
  assert.equal(before.mtimeMs, after.mtimeMs);
});

test('Queue snapshots retain large UTF-8 histories and interrupted leases across restarts', async t => {
  const { store, app } = await fixture(t);
  const jobs = {};
  for (let i = 0; i < 400; i++) {
    const id = 'é"'+i;
    jobs[id] = { id, app_id: app.id, action: 'browser_inspect', args: { x: i },
      created_at: i, updated_at: i+1, state: i % 2 ? 'completed' : 'failed',
      result: { ok: Boolean(i % 2), text: ('☎ Écran\n"test" '+i).repeat(256) } };
  }
  await store.change(s => { Object.assign(s.jobs, structuredClone(jobs)); });
  const first = Object.keys(jobs)[0];
  const output = store.getJob(first);
  output.args.x = -1;
  output.result.text = 'changed';
  assert.deepEqual(store.getJob(first).args, jobs[first].args);
  assert.deepEqual(store.getJob(first).result, jobs[first].result);
  await store.change(s => { s.version = 2; });
  assert.deepEqual(JSON.parse(await readFile(store.file, 'utf8')).jobs, jobs);
  const task = await store.submit({ app_id: app.id, action: 'browser_inspect' });
  assert.equal((await store.poll(app.id)).id, task.id);
  const restart = await new Store(store.file).init();
  assert.equal(restart.getJob(task.id).state, 'unknown');
  assert.deepEqual(restart.getJob(first).result, jobs[first].result);
  assert.equal(await restart.poll(app.id), null);
});

test('A repeated submission retries a failed snapshot without duplicating a task', async t => {
  const { store, app } = await fixture(t);
  const request = { app_id: app.id, action: 'browser_inspect', request_id: 'retry' };
  const target = store.file;
  store.file = target + '.blocked';
  await mkdir(store.file);
  await assert.rejects(store.submit(request));
  store.file = target;
  const task = await store.submit(request);
  const jobs = JSON.parse(await readFile(target, 'utf8')).jobs;
  assert.deepEqual(Object.keys(jobs), [task.id]);
});

test('Queue writer handles partial writes and aborts when no bytes are written', async () => {
  const chunks = [Buffer.from('éa'), Buffer.from('bc'), Buffer.from('人')];
  let out = Buffer.alloc(0);
  await writeChunks({ write(buffer, offset, length) {
    const bytesWritten = Math.min(2, length);
    out = Buffer.concat([out, buffer.subarray(offset, offset + bytesWritten)]);
    return { bytesWritten };
  } }, chunks);
  assert.deepEqual(out, Buffer.concat(chunks));
  await assert.rejects(writeChunks({ write: () => ({ bytesWritten: 0 }) }, chunks), /snapshot_write_failed/);
});
