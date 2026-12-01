// GPU switch logic against a fake Proxmox. Nothing here talks to a real host.
// Run: npm test -w server
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Gpu, GpuError, type GpuDeps, type GpuGuest, type GpuOptions } from '../src/systems/gpu.js';

interface Sim {
  status: Record<number, 'running' | 'stopped'>;
  // How many status polls a guest takes to reach its new state; Infinity = never.
  stopAfter: Record<number, number>;
  startAfter: Record<number, number>;
}

function setup(opts: { ollama?: 'running' | 'stopped'; trainer?: 'running' | 'stopped' | 'missing'; stopAfter?: number; startAfter?: number; fetch?: GpuDeps['fetch'] } = {}) {
  const sim: Sim = { status: {}, stopAfter: {}, startAfter: {} };
  const guests: GpuGuest[] = [];
  const add = (vmid: number, name: string, s: 'running' | 'stopped') => {
    sim.status[vmid] = s;
    guests.push({ vmid, name, node: 'home', type: 'lxc', status: s, uptime: s === 'running' ? 100 : 0, mem: 1, maxmem: 2 });
  };
  add(202, 'ollama', opts.ollama ?? 'running');
  if (opts.trainer !== 'missing') add(203, 'forecast-trainer', opts.trainer ?? 'stopped');
  const calls: string[] = [];
  const audits: { action: string; ok: boolean; detail: unknown }[] = [];
  const pending: Record<number, { to: 'running' | 'stopped'; left: number }> = {};
  let clock = 1_000_000;
  const deps: GpuDeps = {
    state: () => ({ configured: true, connected: true, nodes: [{ node: 'home' }], guests: guests.map((g) => ({ ...g, status: sim.status[g.vmid] })) }),
    api: async (method, path) => {
      const m = /\/lxc\/(\d+)\/status\/current$/.exec(path);
      if (method === 'GET' && m) {
        const vmid = Number(m[1]);
        const p = pending[vmid];
        if (p && --p.left <= 0) {
          sim.status[vmid] = p.to;
          delete pending[vmid];
        }
        return { status: sim.status[vmid] } as any;
      }
      if (method === 'GET' && /\/lxc\/202\/interfaces$/.test(path)) return [{ name: 'lo', inet: '127.0.0.1/8' }, { name: 'eth0', inet: '10.9.9.9/24' }] as any;
      throw new Error(`unexpected api ${method} ${path}`);
    },
    power: async (vmid, action, params) => {
      calls.push(`${action} ${vmid}${params && Object.keys(params).length ? ' ' + JSON.stringify(params) : ''}`);
      if (action === 'start') pending[vmid] = { to: 'running', left: opts.startAfter ?? 2 };
      if (action === 'shutdown') pending[vmid] = { to: 'stopped', left: opts.stopAfter ?? 2 };
      return {};
    },
    fetch: opts.fetch ?? (async () => ({ ok: false, status: 404, json: async () => ({}) })),
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    audit: (_u, action, _t, ok, detail) => audits.push({ action, ok, detail }),
  };
  const options: GpuOptions = { ollamaVmid: 202, trainerVmid: 203, workerStatusUrl: 'https://example.invalid/w.json', stopTimeoutMs: 120_000, startTimeoutMs: 120_000, pollMs: 3000, workerCacheMs: 60_000, workerFreshMs: 900_000 };
  return { gpu: new Gpu(deps, options), sim, calls, audits, advance: (ms: number) => (clock += ms), now: () => clock };
}

test('turning training on shuts Ollama down cleanly first, then starts the trainer', async () => {
  const { gpu, sim, calls, audits } = setup({ ollama: 'running', trainer: 'stopped' });
  gpu.begin('training', 'on', 'dev');
  await gpu.settle();
  assert.deepEqual(calls, ['shutdown 202 {"timeout":120,"forceStop":0}', 'start 203']);
  assert.equal(sim.status[202], 'stopped');
  assert.equal(sim.status[203], 'running');
  assert.equal(gpu.last?.ok, true);
  assert.equal(gpu.switching, undefined);
  assert.deepEqual(audits.map((a) => [a.action, a.ok]), [['gpu.on.done', true]]);
});

test('if the other consumer does not stop in time, the target is NOT started and nothing is force-stopped', async () => {
  const { gpu, sim, calls } = setup({ ollama: 'running', trainer: 'stopped', stopAfter: Infinity });
  gpu.begin('training', 'on', 'dev');
  await gpu.settle();
  assert.deepEqual(calls, ['shutdown 202 {"timeout":120,"forceStop":0}']);
  assert.ok(!calls.some((c) => c.startsWith('stop ')));
  assert.equal(sim.status[203], 'stopped');
  assert.equal(gpu.last?.ok, false);
  assert.match(gpu.last!.message, /did not shut down within 120 s.*NOT started/);
});

test('turning on when the other is already off just starts the target', async () => {
  const { gpu, calls } = setup({ ollama: 'stopped', trainer: 'stopped' });
  gpu.begin('ollama', 'on', 'dev');
  await gpu.settle();
  assert.deepEqual(calls, ['start 202']);
  assert.equal(gpu.last?.ok, true);
});

test('both running: turning one on shuts the other down and keeps the target running', async () => {
  const { gpu, sim, calls } = setup({ ollama: 'running', trainer: 'running' });
  assert.equal((await gpu.view()).active, 'both');
  gpu.begin('ollama', 'on', 'dev');
  await gpu.settle();
  assert.deepEqual(calls, ['shutdown 203 {"timeout":120,"forceStop":0}']);
  assert.equal(sim.status[202], 'running');
  assert.equal(sim.status[203], 'stopped');
});

test('a target that never comes up reports an error after the start timeout', async () => {
  const { gpu, calls } = setup({ ollama: 'stopped', trainer: 'stopped', startAfter: Infinity });
  gpu.begin('training', 'on', 'dev');
  await gpu.settle();
  assert.deepEqual(calls, ['start 203']);
  assert.equal(gpu.last?.ok, false);
  assert.match(gpu.last!.message, /not running after 120 s/);
});

test('off shuts down only that consumer; already-off is a no-op', async () => {
  const a = setup({ ollama: 'running' });
  a.gpu.begin('ollama', 'off', 'dev');
  await a.gpu.settle();
  assert.deepEqual(a.calls, ['shutdown 202 {"timeout":120,"forceStop":0}']);
  assert.equal(a.sim.status[202], 'stopped');
  const b = setup({ ollama: 'stopped' });
  b.gpu.begin('ollama', 'off', 'dev');
  await b.gpu.settle();
  assert.deepEqual(b.calls, []);
  assert.match(b.gpu.last!.message, /already off/);
});

test('switches are serialized: a second request while switching gets 409', async () => {
  const { gpu } = setup({ ollama: 'running', trainer: 'stopped' });
  gpu.begin('training', 'on', 'dev');
  assert.throws(() => gpu.begin('ollama', 'on', 'dev'), (e: unknown) => e instanceof GpuError && e.status === 409);
  await gpu.settle();
  assert.doesNotThrow(() => gpu.begin('ollama', 'on', 'dev'));
  await gpu.settle();
});

test('a missing trainer LXC is reported, not thrown, and cannot be switched on', async () => {
  const { gpu, calls } = setup({ ollama: 'running', trainer: 'missing' });
  const v = await gpu.view();
  const t = v.consumers.find((c) => c.id === 'training')!;
  assert.equal(t.exists, false);
  assert.equal(t.status, 'missing');
  assert.equal(v.active, 'ollama');
  assert.throws(() => gpu.begin('training', 'on', 'dev'), (e: unknown) => e instanceof GpuError && e.status === 404 && /does not exist/.test(e.message));
  // Turning Ollama on with no trainer around must not try to touch 203.
  gpu.begin('ollama', 'on', 'dev');
  await gpu.settle();
  assert.deepEqual(calls, []);
});

test('view: Ollama models via the eth0 address, worker status freshness and caching', async () => {
  const urls: string[] = [];
  let seen = '';
  const { gpu, advance, now } = setup({
    ollama: 'running',
    fetch: async (url) => {
      urls.push(url);
      if (url.endsWith('/api/ps')) return { ok: true, status: 200, json: async () => ({ models: [{ name: 'qwen3:8b', size_vram: 6e9 }, { name: 'tiny', size_vram: 1e9 }] }) };
      return { ok: true, status: 200, json: async () => ({ device: 'cuda', gpu: 'RTX 3060', vram_free_gb: 11.2, vram_total_gb: 12, last: 'job ok', seen }) };
    },
  });
  seen = new Date(now() - 5 * 60_000).toISOString();
  const v = await gpu.view();
  const o = v.consumers.find((c) => c.id === 'ollama') as any;
  const t = v.consumers.find((c) => c.id === 'training') as any;
  assert.ok(urls.includes('http://10.9.9.9:11434/api/ps'));
  assert.equal(o.ollama.vramUsed, 7e9);
  assert.equal(o.ollama.models.length, 2);
  assert.equal(t.worker.gpu, 'RTX 3060');
  assert.equal(t.fresh, true);
  assert.equal(v.active, 'ollama');
  // Cached for 60 s: no second fetch of the worker file.
  await gpu.view();
  assert.equal(urls.filter((u) => u.endsWith('.json')).length, 1);
  advance(20 * 60_000);
  const v2 = await gpu.view();
  assert.equal(urls.filter((u) => u.endsWith('.json')).length, 2);
  assert.equal((v2.consumers.find((c) => c.id === 'training') as any).fresh, false);
});

test('view: unreachable Ollama and missing worker file are shown as errors, not thrown', async () => {
  const { gpu } = setup({
    ollama: 'running',
    fetch: async (url) => {
      if (url.endsWith('/api/ps')) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      return { ok: false, status: 404, json: async () => ({}) };
    },
  });
  const v = await gpu.view();
  const o = v.consumers.find((c) => c.id === 'ollama') as any;
  const t = v.consumers.find((c) => c.id === 'training') as any;
  assert.match(o.ollama.error, /ECONNREFUSED/);
  assert.match(t.workerError, /not published a status file/);
  assert.equal(t.fresh, false);
});
