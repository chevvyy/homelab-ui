// GPU switch logic against a fake Ollama + gpu-gate. Nothing here talks to a real cluster.
// Run: npm test -w server
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Gpu, GPU_APPS, GpuError, type GpuDeps, type GpuOptions } from '../src/systems/gpu.js';

const GB = 1024 ** 3;

function setup(opts: { installed?: string[]; loaded?: string[]; gateDown?: boolean; loadFails?: boolean; owner?: string; engineDown?: boolean; engineFails?: boolean; engineOn?: boolean } = {}) {
  const installed = opts.installed ?? ['qwen3:8b', 'qwen2.5vl:7b', 'nomic-embed-text:latest'];
  let engineOn = !!opts.engineOn;
  const tokens: string[] = [];
  let loaded = [...(opts.loaded ?? ['qwen3:8b'])];
  let gateOwner: string | null = null;
  const settings = new Map<string, string>();
  if (opts.owner) settings.set('gpu.owner', opts.owner);
  const calls: string[] = [];
  const audits: { action: string; ok: boolean; detail: unknown }[] = [];
  const res = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });

  const deps: GpuDeps = {
    fetch: async (url, init) => {
      const u = new URL(url);
      const body = init.body ? JSON.parse(init.body) : undefined;
      calls.push(`${init.method ?? 'GET'} ${u.host}${u.pathname}${body ? ' ' + JSON.stringify(body) : ''}`);
      if (u.host === 'engine:8000') {
        if (opts.engineDown) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
        const st = () => ({ active: engineOn, run: 'b6-nano', since: null, error: null, calls: 0, last_ms: null, vram_mb: engineOn ? 300 : null });
        if (init.method === 'POST') {
          tokens.push(init.headers?.['x-engine-token'] ?? '');
          if (body.on && opts.engineFails) return res(502, { detail: 'GPU start failed: CUDA provider did not load' });
          engineOn = body.on;
        }
        return res(200, st());
      }
      if (u.host === 'gate:8081') {
        if (opts.gateDown) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
        if (init.method === 'PUT') gateOwner = body.owner;
        return res(200, { owner: gateOwner, stats: {} });
      }
      if (u.pathname === '/api/tags') return res(200, { models: installed.map((name) => ({ name, size: 5 * GB, details: { families: name.includes('embed') ? ['nomic-bert'] : ['qwen'] } })) });
      if (u.pathname === '/api/ps') return res(200, { models: loaded.map((name) => ({ name, size: 6 * GB, size_vram: 6 * GB })) });
      if (u.pathname === '/api/generate') {
        if (body.keep_alive === 0) loaded = loaded.filter((m) => m !== body.model);
        else if (opts.loadFails) return res(500, { error: 'out of memory' });
        else loaded = [body.model];
        return res(200, { done: true });
      }
      return res(404, {});
    },
    getSetting: (k) => settings.get(k),
    setSetting: (k, v) => (v === null ? settings.delete(k) : settings.set(k, v)),
    node: () => ({ name: 'home', ready: true, gpus: 1 }),
    now: () => 1_000_000,
    audit: (_u, action, _t, ok, detail) => audits.push({ action, ok, detail }),
  };
  const options: GpuOptions = { ollamaUrl: 'http://ollama:11434', gateUrl: 'http://gate:8081', engineUrl: 'http://engine:8000', engineToken: 'tok', nodeName: 'home', vramBytes: 12 * GB, apps: [...GPU_APPS, { id: 'lab', label: 'Lab box', description: '', defaultModel: 'qwen3:8b', wired: false, wiredHint: 'not on the network yet' }], loadTimeoutMs: 1000, reconcileMs: 60_000 };
  const gpu = new Gpu(deps, options);
  return { gpu, calls, audits, settings, gate: () => gateOwner, loaded: () => loaded, engine: () => engineOn, tokens };
}

test('giving the GPU to an Ollama app: gate first, unload the others, then load and pin its model', async () => {
  const t = setup({ loaded: ['qwen3:8b'] });
  t.gpu.begin('quiz', 'dev');
  await t.gpu.settle();
  assert.equal(t.gpu.last?.ok, true, t.gpu.last?.message);
  assert.equal(t.gate(), 'quiz');
  assert.equal(t.settings.get('gpu.owner'), 'quiz');
  assert.deepEqual(t.loaded(), ['qwen2.5vl:7b']);
  const order = t.calls.filter((c) => c.startsWith('PUT') || c.includes('/api/generate'));
  assert.deepEqual(order, [
    'PUT gate:8081/state {"owner":"quiz"}',
    'POST ollama:11434/api/generate {"model":"qwen3:8b","keep_alive":0}',
    'POST ollama:11434/api/generate {"model":"qwen2.5vl:7b","keep_alive":-1}',
  ]);
  assert.match(t.gpu.last!.message, /100% on the GPU/);
  assert.deepEqual(t.audits.map((a) => [a.action, a.ok]), [['gpu.switch.done', true]]);
});

test('a missing model changes nothing (no gate change, no unload)', async () => {
  const t = setup({ installed: ['qwen3:8b'] });
  t.gpu.begin('quiz', 'dev');
  await t.gpu.settle();
  assert.equal(t.gpu.last?.ok, false);
  assert.match(t.gpu.last!.message, /not installed/);
  assert.equal(t.gate(), null);
  assert.equal(t.settings.get('gpu.owner'), undefined);
  assert.deepEqual(t.loaded(), ['qwen3:8b']);
});

test('gate unreachable: nothing unloaded, owner unchanged', async () => {
  const t = setup({ gateDown: true });
  t.gpu.begin('quiz', 'dev');
  await t.gpu.settle();
  assert.equal(t.gpu.last?.ok, false);
  assert.match(t.gpu.last!.message, /gpu-gate.*nothing changed.*ECONNREFUSED/);
  assert.deepEqual(t.loaded(), ['qwen3:8b']);
  assert.equal(t.settings.get('gpu.owner'), undefined);
});

test('load failure is reported but the new owner stays (old model may be gone)', async () => {
  const t = setup({ loadFails: true });
  t.gpu.begin('quiz', 'dev');
  await t.gpu.settle();
  assert.equal(t.gpu.last?.ok, false);
  assert.match(t.gpu.last!.message, /now owns the GPU, but loading .* failed: HTTP 500: out of memory/);
  assert.equal(t.gate(), 'quiz');
});

test('shared clears the owner and unloads nothing', async () => {
  const t = setup({ owner: 'reminder' });
  t.gpu.begin(null, 'dev');
  await t.gpu.settle();
  assert.equal(t.gpu.last?.ok, true);
  assert.equal(t.gate(), null);
  assert.equal(t.settings.get('gpu.owner'), undefined);
  assert.deepEqual(t.loaded(), ['qwen3:8b']);
});

test('refuses unknown apps, unwired apps and concurrent switches', async () => {
  const t = setup();
  assert.throws(() => t.gpu.begin('nope', 'dev'), (e: unknown) => e instanceof GpuError && e.status === 404);
  assert.throws(() => t.gpu.begin('lab', 'dev'), /can't reach the GPU yet/);
  t.gpu.begin('reminder', 'dev');
  assert.throws(() => t.gpu.begin('quiz', 'dev'), (e: unknown) => e instanceof GpuError && e.status === 409);
  await t.gpu.settle();
});

test('setModel: only installed models, not for fixed-model apps, never for Forecast', () => {
  const t = setup();
  assert.deepEqual(t.gpu.setModel('quiz', 'qwen3:8b', 'dev', ['qwen3:8b']), { id: 'quiz', model: 'qwen3:8b' });
  assert.equal(t.gpu.model('quiz'), 'qwen3:8b');
  assert.throws(() => t.gpu.setModel('quiz', 'llama9', 'dev', ['qwen3:8b']), /not installed/);
  assert.throws(() => t.gpu.setModel('reminder', 'qwen3:8b', 'dev', ['qwen3:8b']), /own config/);
  assert.throws(() => t.gpu.setModel('forecast', 'qwen3:8b', 'dev', ['qwen3:8b']), /can't be changed/);
  assert.equal(t.settings.get('gpu.model.forecast'), undefined);
});

test('reconcile re-pushes the owner after a gate restart', async () => {
  const t = setup({ owner: 'quiz' });
  await t.gpu.reconcile();
  assert.equal(t.gate(), 'quiz');
  const n = t.calls.length;
  await t.gpu.reconcile(); // already in sync: read only
  assert.equal(t.calls.slice(n).filter((c) => c.startsWith('PUT')).length, 0);
});

test('view: apps, loaded model attribution, embedding models hidden', async () => {
  const t = setup({ owner: 'quiz', loaded: ['qwen3:8b'], installed: ['qwen3:8b', 'nomic-embed-text:latest'] });
  await t.gpu.reconcile();
  const v = await t.gpu.view();
  assert.equal(v.owner, 'quiz');
  assert.deepEqual(v.apps.map((a) => [a.id, a.owner, !!a.loaded, a.installed]), [
    ['reminder', false, true, true],
    ['forecast', false, false, true], // engine reachable, on CPU
    ['quiz', true, false, false], // qwen2.5vl:7b is not in the fake Ollama
    ['lab', false, false, true], // not wired: never shown as loaded although qwen3:8b is
  ]);
  assert.equal(v.loaded[0].app, 'reminder'); // qwen3:8b is the reminder app's model
  assert.ok(!v.installed.some((m) => m.name.includes('embed')));
  assert.equal(v.vramUsed, 6 * GB);
});

// ---- Forecast: its own engine, one fixed model, one active model on the card --------------------

test('giving the GPU to Forecast: gate, unload every Ollama model, engine on (with the token)', async () => {
  const t = setup({ loaded: ['qwen3:8b'] });
  t.gpu.begin('forecast', 'dev');
  await t.gpu.settle();
  assert.equal(t.gpu.last?.ok, true, t.gpu.last?.message);
  assert.equal(t.gate(), 'forecast');
  assert.deepEqual(t.loaded(), [], 'no Ollama model left on the card');
  assert.equal(t.engine(), true);
  assert.deepEqual(t.tokens, ['tok']);
  const order = t.calls.filter((c) => c.startsWith('PUT') || c.startsWith('POST'));
  assert.deepEqual(order, [
    'PUT gate:8081/state {"owner":"forecast"}',
    'POST ollama:11434/api/generate {"model":"qwen3:8b","keep_alive":0}',
    'POST engine:8000/gpu {"on":true}',
  ]);
  assert.match(t.gpu.last!.message, /model b6-nano runs on it \(the only model on the card, 300 MiB/);
  const v = await t.gpu.view();
  const f = v.apps.find((a) => a.id === 'forecast')!;
  assert.equal(f.model, 'b6-nano');
  assert.equal(f.fixedModel, true);
  assert.ok(f.loaded);
  assert.deepEqual(v.loaded.map((m) => [m.name, m.app]), [['b6-nano', 'forecast']]);
  assert.equal(v.vramUsed, 300 * 1024 * 1024);
});

test('taking the GPU from Forecast switches the engine off (Ollama app and shared)', async () => {
  for (const to of ['reminder', null]) {
    const t = setup({ owner: 'forecast', engineOn: true, loaded: [] });
    t.gpu.begin(to, 'dev');
    await t.gpu.settle();
    assert.equal(t.gpu.last?.ok, true, t.gpu.last?.message);
    assert.equal(t.engine(), false, `engine off after switching to ${to ?? 'shared'}`);
  }
});

test('engine unreachable: giving Forecast the GPU changes nothing', async () => {
  const t = setup({ engineDown: true, loaded: ['qwen3:8b'] });
  t.gpu.begin('forecast', 'dev');
  await t.gpu.settle();
  assert.equal(t.gpu.last?.ok, false);
  assert.match(t.gpu.last!.message, /Forecast engine, nothing changed/);
  assert.equal(t.gate(), null);
  assert.deepEqual(t.loaded(), ['qwen3:8b']);
});

test('CUDA failure is reported; Forecast keeps the GPU slot and forecasts on CPU', async () => {
  const t = setup({ engineFails: true });
  t.gpu.begin('forecast', 'dev');
  await t.gpu.settle();
  assert.equal(t.gpu.last?.ok, false);
  assert.match(t.gpu.last!.message, /starting its model on the GPU failed: HTTP 502: GPU start failed.*on CPU/);
  assert.equal(t.engine(), false);
});

test('reconcile brings the engine in line with the owner (after an engine restart, or a stray on)', async () => {
  const a = setup({ owner: 'forecast' });
  await a.gpu.reconcile();
  assert.equal(a.engine(), true);
  const b = setup({ owner: 'reminder', engineOn: true });
  await b.gpu.reconcile();
  assert.equal(b.engine(), false);
  const c = setup({ owner: 'reminder', engineDown: true });
  await c.gpu.reconcile();
  assert.match((await c.gpu.view()).engineError ?? '', /Forecast engine: ECONNREFUSED/);
});
