// Reproducible, disposable fixture. Never loads a user's configuration or data.
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const dirs = process.argv.length > 2 ? process.argv.slice(2) : ['.'];
const payload = JSON.stringify({
  name: "Chargement de l’application",
  controls: Array.from({ length: 63 }, (_, i) => ({
    label: 'Bouton ' + i, enabled: true, x: '321.32px', h: 23, selector: 'input[aria-label="Liste des applications"]'
  }))
});
for (const path of dirs) {
  const { Store } = await import(pathToFileURL(resolve(path, 'src/core.mjs')));
  const dir = await mkdtemp(join(tmpdir(), 'bench-local3-'));
  try {
    const store = await new Store(join(dir, 'server.json')).init();
    const app = await store.registerApp({ name: 'CHK Agent Browser Android · Local 3',
      capabilities: [{ name: 'browser_inspect', readOnly: true }] });
    await store.change(s => {
      for (let i = 0; i < 5000; i++) {
        const id = i.toString(16).padStart(36, '0');
        s.jobs[id] = { id, action: 'browser_inspect', app_id: app.id, connector_id: null,
          args: { target: 'web' }, state: 'completed', created_at: i, updated_at: i + 3,
          result: { ok: true, message: payload + i }, authorization: 'read_only',
          request_id: '', source: 'mcp', attempts: 1 };
      }
    });
    const bytes = (await stat(store.file)).size;
    const times = [];
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      const job = await store.submit({ action: 'browser_inspect', app_id: app.id });
      const lease = await store.poll(app.id);
      assert.equal(lease.id, job.id);
      const result = await store.result(app.id, lease.id, { ok: true, message: payload });
      assert.equal(result.state, 'completed');
      times.push(Math.round(performance.now() - start));
    }
    const median = [...times].sort((a, b) => a - b)[2];
    console.log({ path, bytes, times_ms: times, median_ms: median });
  } finally { await rm(dir, { recursive: true, force: true }); }
}
