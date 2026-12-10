// Minecraft page logic against fake k8s / exec / RCON / playit. Never touches the cluster.
// Run: npm test -w server
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Playit } from '../src/minecraft/playit.js';
import { parseProperties, redactPropertiesText, restoreSecrets, updateProperties } from '../src/minecraft/properties.js';
import { McError, Minecraft, type McDeps } from '../src/minecraft/service.js';
import { ANN_SPEC, memoryResources, parseGamerule, parseList, parseTps, readSpec, renderServer, serverStatus, specPatch, suggestJava, validateCreate, type McSpec } from '../src/minecraft/spec.js';
import { Catalog, neoforgeToMc } from '../src/minecraft/versions.js';
import { detectPack, idFromFileName, memoryForMods, safeFileName } from '../src/minecraft/modpack.js';

// ---- pure helpers ---------------------------------------------------------------------------------

test('render follows the contract: names, labels, restricted pod, memory = heap / heap*1.3, digest image', () => {
  const spec = validateCreate({ id: 'test-a', type: 'PAPER', version: '1.21.11', memory: '1G', java: 21 });
  const { pvc, deployment, service } = renderServer('test-a', spec, { namespace: 'minecraft', settings: { motd: 'hi', maxPlayers: 5, bogus: 'x' } });
  assert.equal(pvc.metadata.name, 'mc-test-a-data');
  assert.equal(deployment.metadata.name, 'mc-test-a');
  assert.equal(service.metadata.name, 'mc-test-a');
  for (const o of [pvc, deployment, service, deployment.spec.template]) {
    assert.equal(o.metadata.labels['homelab.io/app'], 'minecraft');
    assert.equal(o.metadata.labels['homelab.io/mc-server'], 'test-a');
    assert.equal(o.metadata.labels['app.kubernetes.io/name'], 'mc-test-a');
  }
  assert.equal(deployment.spec.strategy.type, 'Recreate');
  assert.equal(deployment.spec.replicas, 0);
  assert.deepEqual(JSON.parse(deployment.metadata.annotations[ANN_SPEC]), spec);
  const pod = deployment.spec.template.spec;
  assert.deepEqual(pod.nodeSelector, { 'kubernetes.io/hostname': 'home' });
  assert.equal(pod.tolerations[0].key, 'gpu');
  assert.equal(pod.securityContext.runAsNonRoot, true);
  const c = pod.containers[0];
  assert.equal(c.name, 'mc');
  assert.match(c.image, /^itzg\/minecraft-server:2026\.12\.0-java21@sha256:b3f2/);
  assert.equal(c.securityContext.readOnlyRootFilesystem, true);
  assert.deepEqual(c.resources, { requests: { cpu: '1', memory: '1024Mi' }, limits: { cpu: '8', memory: '2Gi' } });
  const env = Object.fromEntries(c.env.map((e: any) => [e.name, e.value ?? e.valueFrom]));
  assert.equal(env.TYPE, 'PAPER');
  assert.equal(env.VERSION, '1.21.11');
  assert.equal(env.OVERRIDE_SERVER_PROPERTIES, 'false');
  assert.equal(env.MOTD, 'hi');
  assert.equal(env.MAX_PLAYERS, '5');
  assert.equal(env.bogus, undefined);
  assert.deepEqual(env.RCON_PASSWORD, { secretKeyRef: { name: 'mc-test-a-rcon', key: 'password' } });
  assert.deepEqual(service.spec.ports.map((p: any) => [p.name, p.port]), [['game', 25565], ['rcon', 25575]]);
  assert.equal(c.startupProbe.failureThreshold, 180);
});

test('memory limits and validation', () => {
  assert.deepEqual(memoryResources('10G'), { request: '10240Mi', limit: '13Gi' });
  assert.deepEqual(memoryResources('2048M'), { request: '2048Mi', limit: '3Gi' });
  assert.throws(() => validateCreate({ id: 'Bad_Id', type: 'PAPER', memory: '1G', java: 21 }), /Server id/);
  assert.throws(() => validateCreate({ id: 'ok', type: 'PAPER', memory: '13G', java: 21 }), /16Gi/);
  assert.throws(() => validateCreate({ id: 'ok', type: 'PAPER', memory: '1G', java: 11 }), /Java/);
  assert.throws(() => validateCreate({ id: 'ok', type: 'MODRINTH', memory: '4G', java: 21 }), /modpack/);
  const cf = validateCreate({ id: 'cf', type: 'AUTO_CURSEFORGE', memory: '6G', java: 21, modpack: { source: 'curseforge', ref: 'all-the-mods-10', fileId: '123' } });
  const env = renderServer('cf', cf, { namespace: 'minecraft' }).deployment.spec.template.spec.containers[0].env;
  assert.deepEqual(env.find((e: any) => e.name === 'CF_API_KEY').valueFrom, { secretKeyRef: { name: 'curseforge-api', key: 'apiKey' } });
  assert.equal(env.find((e: any) => e.name === 'CF_SLUG').value, 'all-the-mods-10');
  assert.equal(env.find((e: any) => e.name === 'VERSION'), undefined);
});

test('migrated shapes: TYPE=CUSTOM keeps CUSTOM_SERVER and no VERSION; SKIP_SERVER_PROPERTIES means the file wins', async () => {
  const dep = { metadata: { name: 'mc-prominence', labels: { 'homelab.io/mc-server': 'prominence' }, annotations: { [ANN_SPEC]: JSON.stringify({ displayName: 'Prominence', type: 'CUSTOM', version: '1.20.1', memory: '10G', java: 17, customServer: '/data/fabric-server-launch.jar' }) } }, spec: { template: { spec: { containers: [{ name: 'mc', env: [{ name: 'TYPE', value: 'CUSTOM' }, { name: 'CUSTOM_SERVER', value: '/data/fabric-server-launch.jar' }, { name: 'MEMORY', value: '10G' }, { name: 'SKIP_SERVER_PROPERTIES', value: 'true' }] }] } } } };
  const spec = readSpec(dep);
  assert.equal(spec.customServer, '/data/fabric-server-launch.jar');
  const p = specPatch(spec, { ...spec, memory: '11G' }, 'mc', undefined, { TYPE: 'CUSTOM', CUSTOM_SERVER: '/data/fabric-server-launch.jar', MEMORY: '10G' });
  assert.deepEqual(p.spec.template.spec.containers[0].env, [{ name: 'MEMORY', value: '11G' }]);
  const { propertiesFromEnv } = await import('../src/minecraft/spec.js');
  assert.equal(propertiesFromEnv(dep), false);
  assert.equal(propertiesFromEnv({ spec: { template: { spec: { containers: [{ name: 'mc', env: [] }] } } } }), true);
});

test('java suggestion by version', () => {
  assert.equal(suggestJava('1.20.4'), 17);
  assert.equal(suggestJava('1.20.6'), 21);
  assert.equal(suggestJava('1.21.11'), 21);
  assert.equal(suggestJava('26.4'), 25);
  assert.equal(suggestJava('x', 21), 21);
  assert.equal(suggestJava('x', 8), 17);
});

test('neoforge version -> minecraft version', () => {
  assert.equal(neoforgeToMc('21.1.77'), '1.21.1');
  assert.equal(neoforgeToMc('20.4.237'), '1.20.4');
  assert.equal(neoforgeToMc('21.0.1-beta'), '1.21');
  assert.equal(neoforgeToMc('26.3.0.118'), '26.3');
  assert.equal(neoforgeToMc('26.1.2.5'), '26.1.2');
  assert.equal(neoforgeToMc('0.25w14craftmine.3-beta'), undefined);
});

test('specPatch only touches spec env, keeps hand-added env, swaps image only on java change', () => {
  const old: McSpec = { displayName: 'ATM', type: 'NEOFORGE', version: '1.21.1', loaderVersion: '21.1.77', memory: '10G', java: 21 };
  const next: McSpec = { ...old, loaderVersion: '21.1.80', memory: '12G' };
  const p = specPatch(old, next, 'mc', undefined, { TYPE: 'NEOFORGE', VERSION: '1.21.1', NEOFORGE_VERSION: '21.1.77', MEMORY: '10G', JVM_XX_OPTS: '-XX:+X' });
  const c = p.spec.template.spec.containers[0];
  assert.deepEqual(c.env, [{ name: 'MEMORY', value: '12G' }, { name: 'NEOFORGE_VERSION', value: '21.1.80' }].sort((a, b) => (a.name === 'MEMORY' ? -1 : 1)));
  assert.equal(c.image, undefined);
  assert.deepEqual(c.resources, { requests: { memory: '12288Mi' }, limits: { memory: '16Gi' } });
  const p2 = specPatch(old, { ...old, type: 'NEOFORGE', java: 25 }, 'mc');
  assert.match(p2.spec.template.spec.containers[0].image, /java25@sha256/);
  assert.equal(p2.spec.template.spec.containers[0].env, undefined);
  // Display name only -> annotation only, no pod restart.
  const p3 = specPatch(old, { ...old, displayName: 'All the Mods' }, 'mc');
  assert.equal(p3.spec, undefined);
  assert.equal(JSON.parse(p3.metadata.annotations[ANN_SPEC]).displayName, 'All the Mods');
});

const running = (o: any = {}) => ({ metadata: { name: 'mc-a-1', labels: { 'app.kubernetes.io/name': 'mc-a' } }, spec: { nodeName: 'home' }, status: { phase: 'Running', containerStatuses: [{ name: 'mc', ready: true, started: true, restartCount: 0, state: { running: { startedAt: '2026-12-10T00:00:00Z' } }, ...o }] } });

test('status from replicas, phase and probes', () => {
  const dep = (r: number) => ({ metadata: { name: 'mc-a' }, spec: { replicas: r } });
  assert.equal(serverStatus(dep(0), []).state, 'stopped');
  assert.equal(serverStatus(dep(0), [running()]).state, 'stopping');
  assert.equal(serverStatus(dep(1), []).state, 'starting');
  assert.equal(serverStatus(dep(1), [], 'Namespace quota is full').state, 'crashed');
  assert.equal(serverStatus(dep(1), [running()]).state, 'running');
  assert.equal(serverStatus(dep(1), [running({ ready: false, started: false })]).state, 'starting');
  const oom = serverStatus(dep(1), [running({ ready: false, state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { reason: 'OOMKilled', exitCode: 137 } }, restartCount: 3 })]);
  assert.equal(oom.state, 'crashed');
  assert.match(oom.detail, /OOMKilled/);
  assert.equal(oom.restarts, 3);
  assert.equal(serverStatus(dep(1), [{ metadata: { name: 'p' }, spec: {}, status: { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', message: '0/4 nodes' }] } }]).detail, 'Waiting to be scheduled: 0/4 nodes');
});

test('RCON output parsing', () => {
  assert.deepEqual(parseList('There are 2 of a max of 20 players online: Steve, Alex'), { online: 2, max: 20, players: ['Steve', 'Alex'] });
  assert.deepEqual(parseList('§6There are §c0§6 of a max of §c10§6 players online: '), { online: 0, max: 10, players: [] });
  assert.equal(parseTps('§6TPS from last 1m, 5m, 15m: §a*20.0, §a19.97, §a20.0')?.tps, 20);
  assert.deepEqual(parseTps('Dim 0 (minecraft:overworld): Mean tick time: 3.2 ms. Mean TPS: 20.000\nOverall: Mean tick time: 4.120 ms. Mean TPS: 19.500'), { tps: 19.5, mspt: 4.12 });
  assert.deepEqual(parseTps('Target tick rate: 20.0 per second.\nAverage time per tick: 2.0ms (Target: 50.0ms)'), { tps: 20, mspt: 2 });
  assert.equal(parseTps('Average time per tick: 100.0ms')?.tps, 10);
  assert.equal(parseTps('Unknown or incomplete command'), undefined);
  assert.equal(parseGamerule('Gamerule keepInventory is currently set to: false'), 'false');
  assert.equal(parseGamerule('Incorrect argument for command'), undefined);
});

test('server.properties edits keep comments and hide the RCON password', () => {
  const text = '#Minecraft server properties\n#date\nmotd=Hello\nrcon.password=s3cret\nmax-players=20\n';
  const out = updateProperties(text, { 'max-players': '8', difficulty: 'hard', motd: null });
  assert.equal(out, '#Minecraft server properties\n#date\nrcon.password=s3cret\nmax-players=8\ndifficulty=hard\n');
  const red = redactPropertiesText(text);
  assert.ok(!red.includes('s3cret'));
  assert.match(red, /rcon\.password=<hidden>/);
  const back = restoreSecrets(red.replace('motd=Hello', 'motd=Bye'), text);
  assert.equal(parseProperties(back)['rcon.password'], 's3cret');
  assert.equal(parseProperties(back).motd, 'Bye');
});

// ---- service with fakes -----------------------------------------------------------------------------

function fakeCluster(opts: { playitFail?: string; quotaUsed?: string; jobFails?: boolean; pack?: any } = {}) {
  const uploads = new Map<string, number>();
  const execLog: string[] = [];
  const objs = new Map<string, any>(); // "<kind>/<name>"
  const calls: string[] = [];
  const audits: { action: string; ok: boolean; detail: unknown }[] = [];
  const rconLog: string[] = [];
  const files = new Map<string, string>([['/data/server.properties', '#props\nmotd=Old\nrcon.password=topsecret\nlevel-name=world\n']]);
  const settings = new Map<string, string>();
  const pods: any[] = [];
  const kindOf = (path: string) => {
    const m = /\/namespaces\/minecraft\/([a-z]+)(?:\/([^/?]+))?(?:\/([a-z]+))?/.exec(path)!;
    return { kind: m[1], name: m[2] ? decodeURIComponent(m[2]) : undefined, sub: m[3] };
  };
  const err = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
  const deps: McDeps = {
    namespace: 'minecraft',
    k8s: async (method: string, path: string, init: any = {}) => {
      const { kind, name, sub } = kindOf(path);
      calls.push(`${method} ${kind}${name ? `/${name}` : ''}${sub ? `/${sub}` : ''}${init.query?.fieldManager ? ` fm=${init.query.fieldManager}` : ''}`);
      if (kind === 'resourcequotas') return { items: [{ status: { hard: { 'requests.memory': '24Gi', 'limits.memory': '40Gi' }, used: { 'requests.memory': opts.quotaUsed ?? '2Gi', 'limits.memory': '4Gi' } } }] };
      if (kind === 'pods' && sub === 'log') return opts.jobFails ? 'tar: write error' : 'wrote /backup/mc-a/mc-a-20261210T120000Z.tar.gz (1.2G, 99 entries)\nmc-a-20261210T120000Z.tar.gz\t1288490188\t1765368000.0\n';
      if (kind === 'pods' && !name && method === 'GET') return { items: [{ metadata: { name: 'job-pod' } }] };
      if (kind === 'jobs' && method === 'GET') return { status: opts.jobFails ? { failed: 1 } : { succeeded: 1 } };
      const key = `${kind}/${name ?? init.body?.metadata?.name}`;
      if (method === 'GET') {
        if (!objs.has(key)) throw err(404);
        return objs.get(key);
      }
      if (method === 'DELETE') {
        if (!objs.delete(key)) throw err(404);
        return {};
      }
      if (method === 'POST') {
        const sd = init.body?.stringData;
        // like the API server: stringData is stored as base64 data
        objs.set(key, sd ? { ...init.body, data: Object.fromEntries(Object.entries<string>(sd).map(([k, v]) => [k, Buffer.from(v).toString('base64')])) } : init.body);
        return init.body;
      }
      if (method === 'PATCH') {
        if (sub === 'scale') {
          const d = objs.get(`deployments/${name}`);
          d.spec.replicas = init.body.spec.replicas;
          return {};
        }
        if (init.contentType === 'application/apply-patch+yaml') objs.set(key, structuredClone(init.body));
        else {
          const d = objs.get(key);
          if (init.body.metadata?.annotations) Object.assign((d.metadata.annotations ??= {}), init.body.metadata.annotations);
          (d.patches ??= []).push(init.body);
        }
        return objs.get(key);
      }
      return {};
    },
    list: (kind) => {
      if (kind === 'deployments') return [...objs.entries()].filter(([k]) => k.startsWith('deployments/')).map(([, v]) => ({ ...v, metadata: { uid: v.metadata.name, ...v.metadata } }));
      if (kind === 'services') return [...objs.entries()].filter(([k]) => k.startsWith('services/')).map(([, v]) => ({ ...v, spec: { ...v.spec, clusterIP: '10.43.1.2' } }));
      if (kind === 'pods') return pods;
      return [];
    },
    exec: async (_ns, _pod, _c, cmd, o = {}) => {
      const [, , script, , ...args] = cmd;
      const path = args[0];
      execLog.push(script.slice(0, 40));
      if (script.includes('OFFSET')) {
        const cur = uploads.get(path) ?? 0;
        if (String(cur) !== args[1]) return { stdout: Buffer.alloc(0), stderr: `OFFSET ${cur}`, code: 6 };
        uploads.set(path, cur + (o.stdin as Buffer).length);
        return { stdout: Buffer.from(String(uploads.get(path))), stderr: '', code: 0 };
      }
      if (script.startsWith('mkdir -p /data/.modpacks && stat')) return { stdout: Buffer.from(String(uploads.get(path) ?? 0)), stderr: '', code: 0 };
      if (script.includes('python3 -c "$2"')) return { stdout: Buffer.from(JSON.stringify(opts.pack ?? {})), stderr: `${uploads.get(path) ?? 0}\n`, code: 0 };
      if (script.includes('python3 -c "$1"')) return { stdout: Buffer.from('42'), stderr: '', code: 0 };
      if (path && path.startsWith('/') && !path.startsWith('/data')) return { stdout: Buffer.alloc(0), stderr: 'OUTSIDE', code: 3 };
      if (o.stdin !== undefined) {
        files.set(path, String(o.stdin));
        return { stdout: Buffer.alloc(0), stderr: '', code: 0 };
      }
      if (script.includes('stat -c') || script.includes('cat -- "$p"')) {
        if (!files.has(path)) return { stdout: Buffer.alloc(0), stderr: '', code: script.includes('stat') ? 4 : 1 };
        return { stdout: Buffer.from(files.get(path)!), stderr: '', code: 0 };
      }
      return { stdout: Buffer.alloc(0), stderr: '', code: 0 };
    },
    rcon: async (t, command) => {
      assert.equal(t.password, 'pw-from-secret');
      rconLog.push(command);
      if (command === 'list') return 'There are 1 of a max of 20 players online: Steve';
      if (command === 'save-all flush') return 'Saved the game';
      return `ran ${command}`;
    },
    podMetrics: () => ({ cpu: 0.5, memory: 900 * 2 ** 20 }),
    catalog: new Catalog(async () => ({ ok: false, status: 500, json: async () => ({}), text: async () => '' })),
    playit: new Playit({
      secret: async () => 'agent-secret',
      fetch: async (url, init) => {
        const path = new URL(url).pathname;
        assert.equal(init.headers.Authorization, 'Agent-Key agent-secret');
        if (path === '/v1/agents/rundata') return { ok: true, status: 200, json: async () => ({ status: 'success', data: { agent_id: 'agent-1', tunnels: [{ id: 't-manual', name: 'my mc', display_address: 'fun-cats.joinmc.link', port_type: 'tcp', tunnel_type: 'minecraft-java', agent_config: { fields: [{ name: 'local_ip', value: '10.43.9.9' }, { name: 'local_port', value: '25565' }] } }], pending: [], notices: [], permissions: { is_self_managed: false, account_status: 'verified' } } }), text: async () => '' } as any;
        if (path === '/v1/tunnels/create') return { ok: false, status: 403, json: async () => (opts.playitFail ? { status: 'error', data: { type: 'auth', message: opts.playitFail } } : { status: 'success', data: { id: 't-new' } }), text: async () => '' } as any;
        return { ok: true, status: 200, json: async () => ({ status: 'success', data: null }), text: async () => '' } as any;
      },
    }),
    audit: (_u, action, _t, ok, detail) => audits.push({ action, ok, detail }),
    recentAudit: () => [],
    getSetting: (k) => settings.get(k),
    setSetting: (k, v) => (v === null ? settings.delete(k) : settings.set(k, v)),
    randomPassword: () => 'pw-from-secret',
    now: () => 1_765_368_000_000,
    sleep: async () => undefined,
  };
  const mc = new Minecraft(deps);
  const runPod = (id: string) => pods.push({ ...running(), metadata: { name: `mc-${id}-abc`, labels: { 'app.kubernetes.io/name': `mc-${id}` } } });
  const putSecret = (id: string) => objs.set(`secrets/mc-${id}-rcon`, { data: { password: Buffer.from('pw-from-secret').toString('base64') } });
  const runFilesPod = (id: string) => pods.push({ metadata: { name: `mc-${id}-files`, labels: { 'homelab.io/mc-role': 'files' } }, spec: {}, status: { phase: 'Running', containerStatuses: [{ name: 'files', state: { running: {} } }] } });
  return { mc, objs, calls, audits, rconLog, files, settings, pods, runPod, putSecret, runFilesPod, uploads, execLog };
}

test('create: secret with generated password (never returned), then SSA PVC/Deployment/Service', async () => {
  const t = fakeCluster();
  const res = await t.mc.create({ id: 'a', type: 'PAPER', version: '1.21.11', memory: '1G', java: 21 }, 'dev');
  assert.ok(!JSON.stringify(res).includes('pw-from-secret'));
  assert.deepEqual(t.calls.filter((c) => !c.startsWith('GET')), ['POST secrets', 'PATCH persistentvolumeclaims/mc-a-data fm=homelab-ui', 'PATCH deployments/mc-a fm=homelab-ui', 'PATCH services/mc-a fm=homelab-ui']);
  assert.equal(Buffer.from(t.objs.get('secrets/mc-a-rcon').data.password, 'base64').toString(), 'pw-from-secret');
  assert.equal(t.objs.get('persistentvolumeclaims/mc-a-data').spec.storageClassName, 'local-path');
  await t.mc.create({ id: 'nas', type: 'PAPER', memory: '1G', java: 21, storageClass: 'nfs-bulk' }, 'dev');
  assert.equal(t.objs.get('persistentvolumeclaims/mc-nas-data').spec.storageClassName, 'nfs-bulk');
  await assert.rejects(t.mc.create({ id: 'x', type: 'PAPER', memory: '1G', java: 21, storageClass: 'fast' }, 'dev'), /Storage/);
  await assert.rejects(t.mc.create({ id: 'a', type: 'PAPER', memory: '1G', java: 21 }, 'dev'), /already exists/);
  await assert.rejects(t.mc.create({ id: 'b', type: 'AUTO_CURSEFORGE', memory: '4G', java: 21, modpack: { source: 'curseforge', ref: 'x' } }, 'dev'), /CurseForge API key/);
  assert.ok(!JSON.stringify(t.audits).includes('pw-from-secret'));
});

test('start refuses when the namespace quota cannot fit the server', async () => {
  const t = fakeCluster({ quotaUsed: '23.5Gi' });
  await t.mc.create({ id: 'a', type: 'PAPER', memory: '1G', java: 21 }, 'dev');
  await assert.rejects(t.mc.power('a', 'start'), /quota/);
  const ok = fakeCluster();
  await ok.mc.create({ id: 'a', type: 'PAPER', memory: '1G', java: 21 }, 'dev');
  await ok.mc.power('a', 'start');
  assert.equal(ok.objs.get('deployments/mc-a').spec.replicas, 1);
});

test('console commands go over RCON with the Secret password and are audited', async () => {
  const t = fakeCluster();
  await t.mc.create({ id: 'a', type: 'PAPER', memory: '1G', java: 21 }, 'dev');
  await assert.rejects(t.mc.command('a', 'say hi', 'dev'), /not running/);
  t.objs.get('deployments/mc-a').spec.replicas = 1;
  t.runPod('a');
  const r = await t.mc.command('a', '/say hi', 'dev');
  assert.equal(r.output, 'ran say hi');
  assert.equal(t.audits.at(-1)?.action, 'mc.command');
  await assert.rejects(t.mc.command('a', 'say a\nstop', 'dev'), /one command/);
  await assert.rejects(t.mc.playerAction('a', { action: 'ban', player: 'bad name; stop' }, 'dev'), /valid player/);
  await t.mc.playerAction('a', { action: 'whitelist-add', player: 'Steve' }, 'dev');
  assert.equal(t.rconLog.at(-1), 'whitelist add Steve');
});

test('settings + files: rcon.password hidden on read, kept on write, locked keys refused, /data only', async () => {
  const t = fakeCluster();
  await t.mc.create({ id: 'a', type: 'PAPER', memory: '1G', java: 21 }, 'dev');
  t.objs.get('deployments/mc-a').spec.replicas = 1;
  t.runPod('a');
  const p = await t.mc.properties('a');
  assert.equal(p.properties['rcon.password'], '<hidden>');
  assert.equal(p.overrideFromEnv, false);
  await assert.rejects(t.mc.setProperties('a', { 'rcon.password': 'x' }, 'dev'), McError);
  const r = await t.mc.setProperties('a', { motd: 'New', difficulty: 'hard' }, 'dev');
  assert.equal(r.restartNeeded, true);
  assert.match(t.files.get('/data/server.properties')!, /motd=New\nrcon\.password=topsecret/);
  const f: any = await t.mc.readFile('a', 'server.properties');
  assert.ok(!f.content.includes('topsecret'));
  await t.mc.writeFile('a', 'server.properties', f.content.replace('motd=New', 'motd=Edited'), 'dev');
  assert.match(t.files.get('/data/server.properties')!, /rcon\.password=topsecret/);
  assert.throws(() => Minecraft.resolve('../etc/passwd'), /under \/data/);
  await assert.rejects(t.mc.readFile('a', '.rcon-cli.env'), /RCON password/);
  await assert.rejects(t.mc.writeFile('a', 'big.txt', 'x'.repeat(1024 * 1024 + 1), 'dev'), /1 MB/);
});

test('stopped server: file access needs the helper pod', async () => {
  const t = fakeCluster();
  await t.mc.create({ id: 'a', type: 'PAPER', memory: '1G', java: 21 }, 'dev');
  await assert.rejects(t.mc.listFiles('a', ''), /stopped/);
  await t.mc.openFiles('a', 'dev');
  const pod = t.objs.get('pods/mc-a-files');
  assert.equal(pod.spec.containers[0].command[0], 'sleep');
  assert.equal(pod.metadata.labels['homelab.io/mc-role'], 'files');
  assert.equal(pod.spec.securityContext.runAsNonRoot, true);
});

test('backup: save-off, save-all flush, job, save-on (also when the job fails)', async () => {
  for (const jobFails of [false, true]) {
    const t = fakeCluster({ jobFails });
    await t.mc.create({ id: 'a', type: 'PAPER', memory: '1G', java: 21 }, 'dev');
    t.objs.get('deployments/mc-a').spec.replicas = 1;
    t.runPod('a');
    t.putSecret('a');
    t.mc.startBackup('a', 'dev');
    assert.throws(() => t.mc.startBackup('a', 'dev'), /already running/);
    await t.mc.pending;
    assert.deepEqual(t.rconLog, ['save-off', 'save-all flush', 'save-on']);
    assert.equal(t.settings.size, 0);
    const job = [...t.objs.entries()].find(([k]) => k.startsWith('jobs/mc-a-bk-'))![1];
    assert.equal(job.spec.template.spec.containers[0].image, 'ghcr.io/chevvyy/pvc-backup:0.1.3');
    assert.deepEqual(job.spec.template.spec.volumes.map((v: any) => v.persistentVolumeClaim?.claimName).filter(Boolean), ['minecraft-backup', 'mc-a-data']);
    assert.ok(t.objs.has('persistentvolumeclaims/minecraft-backup'));
    const last = t.mc.backupState('a').last!;
    assert.equal(last.ok, !jobFails, last.message);
    if (!jobFails) assert.match(last.message, /mc-a-20261210T120000Z\.tar\.gz \(1\.2G\)/);
  }
});

test('restore only while stopped and only this server\'s archives', async () => {
  const t = fakeCluster();
  await t.mc.create({ id: 'a', type: 'PAPER', memory: '1G', java: 21 }, 'dev');
  assert.throws(() => t.mc.restore('a', '../x.tar.gz', 'dev'), /backups/);
  t.objs.get('deployments/mc-a').spec.replicas = 1;
  t.runPod('a');
  assert.throws(() => t.mc.restore('a', 'mc-a-20261210T120000Z.tar.gz', 'dev'), /Stop the server/);
});

test('tunnels: a dashboard-made tunnel is matched by ClusterIP; agent keys that may not create get manual steps', async () => {
  const t = fakeCluster({ playitFail: 'AgentNotSelfManaged' });
  await t.mc.create({ id: 'a', type: 'PAPER', memory: '1G', java: 21 }, 'dev');
  // the fake Service ClusterIP is 10.43.1.2; the existing tunnel points elsewhere
  const r: any = await t.mc.createTunnel('a', 'dev');
  assert.equal(r.manual, true);
  assert.ok(r.steps.some((s: string) => s.includes('10.43.1.2')));
  const ok = fakeCluster();
  await ok.mc.create({ id: 'a', type: 'PAPER', memory: '1G', java: 21 }, 'dev');
  const c: any = await ok.mc.createTunnel('a', 'dev');
  assert.equal(c.created, true);
  assert.equal(readSpec(ok.objs.get('deployments/mc-a')).tunnel?.id, 't-new');
  const list = await ok.mc.tunnels();
  assert.equal(list.agentId, 'agent-1');
  assert.equal(list.tunnels[0].address, 'fun-cats.joinmc.link');
  assert.equal(list.tunnels[0].localIp, '10.43.9.9');
});

test('delete keeps the world unless asked, and needs the id typed', async () => {
  const t = fakeCluster();
  await t.mc.create({ id: 'a', type: 'PAPER', memory: '1G', java: 21 }, 'dev');
  await assert.rejects(t.mc.remove('a', { deleteWorld: false, deleteTunnel: false, confirm: 'b' }, 'dev'), /Type the server id/);
  const r = await t.mc.remove('a', { deleteWorld: false, deleteTunnel: false, confirm: 'a' }, 'dev');
  assert.ok(t.objs.has('persistentvolumeclaims/mc-a-data'));
  assert.ok(!t.objs.has('deployments/mc-a') && !t.objs.has('secrets/mc-a-rcon'));
  assert.match(r.warnings.join(), /World kept/);
  await t.mc.create({ id: 'c', type: 'PAPER', memory: '1G', java: 21 }, 'dev');
  await t.mc.remove('c', { deleteWorld: true, deleteTunnel: false, confirm: 'c' }, 'dev');
  assert.ok(!t.objs.has('persistentvolumeclaims/mc-c-data'));
});

test('monitor records players and state transitions', async () => {
  const t = fakeCluster();
  await t.mc.create({ id: 'a', type: 'PAPER', memory: '1G', java: 21 }, 'dev');
  await t.mc.sample();
  t.objs.get('deployments/mc-a').spec.replicas = 1;
  t.runPod('a');
  t.putSecret('a');
  await t.mc.sample();
  const s = t.mc.summary(t.objs.get('deployments/mc-a'));
  assert.deepEqual(s.players?.names, ['Steve']);
  assert.equal(t.mc.performance('a').history.length, 1);
  assert.ok(t.audits.some((a) => a.action === 'mc.state' && String(a.detail).startsWith('stopped → running')));
});

test('playit client maps the envelope and auth errors without leaking the key', async () => {
  const p = new Playit({
    secret: async () => 'k',
    fetch: async () => ({ ok: false, status: 401, json: async () => ({ status: 'error', data: { type: 'auth', message: 'InvalidAgentKey' } }), text: async () => '' }) as any,
  });
  const st = await p.state();
  assert.equal(st.configured, true);
  assert.match(st.error!, /InvalidAgentKey/);
  const none = new Playit({ secret: async () => undefined, fetch: async () => assert.fail('no call without a key') });
  const s2 = await none.state();
  assert.equal(s2.configured, false);
  assert.match(s2.error!, /playit-agent/);
});

// ---- drag-and-drop modpacks -------------------------------------------------------------------------

test('detect: ATM-style server pack (top folder, variables.txt, NeoForge installer)', () => {
  const names = ['ServerFiles-4.2/', 'ServerFiles-4.2/mods/a.jar', 'ServerFiles-4.2/mods/b.jar', 'ServerFiles-4.2/neoforge-21.1.77-installer.jar', 'ServerFiles-4.2/startserver.sh', 'ServerFiles-4.2/variables.txt'];
  const d = detectPack('ServerFiles-4.2.zip', names, { 'ServerFiles-4.2/variables.txt': 'MINECRAFT_VERSION=1.21.1\nMODLOADER=NeoForge\nMODLOADER_VERSION=21.1.77\n' });
  assert.equal(d.kind, 'serverpack');
  assert.equal(d.prefix, 'ServerFiles-4.2/');
  assert.deepEqual([d.type, d.mc, d.loader, d.loaderVersion, d.mods], ['NEOFORGE', '1.21.1', 'NEOFORGE', '21.1.77', 2]);
  assert.equal(d.problem, undefined);
});

test('detect: NeoForge installer only -> MC version from the NeoForge number; Forge installer; Fabric libraries', () => {
  const n = detectPack('x.zip', ['mods/a.jar', 'neoforge-21.1.200-installer.jar'], {});
  assert.deepEqual([n.type, n.mc, n.loaderVersion], ['NEOFORGE', '1.21.1', '21.1.200']);
  const f = detectPack('x.zip', ['mods/a.jar', 'forge-1.20.1-47.3.0-installer.jar'], {});
  assert.deepEqual([f.type, f.mc, f.loaderVersion], ['FORGE', '1.20.1', '47.3.0']);
  const fa = detectPack('x.zip', ['mods/a.jar', 'fabric-server-launch.jar', 'libraries/net/fabricmc/fabric-loader/0.16.9/fabric-loader-0.16.9.jar', '.fabric/server/1.20.1-server.jar'], {});
  assert.deepEqual([fa.type, fa.mc, fa.loader, fa.loaderVersion], ['FABRIC', '1.20.1', 'FABRIC', '0.16.9']);
  const custom = detectPack('x.zip', ['mods/a.jar', 'fabric-server-launch.jar'], {});
  assert.deepEqual([custom.type, custom.customServer], ['CUSTOM', '/data/fabric-server-launch.jar']);
  assert.match(custom.problem!, /Minecraft version/);
});

test('detect: .mrpack and CurseForge client export (explains the Server Pack download)', () => {
  const m = detectPack('Pack 1.0.mrpack', ['modrinth.index.json', 'overrides/config/x.toml'], { 'modrinth.index.json': JSON.stringify({ name: 'Cool Pack', versionId: '1.0', dependencies: { minecraft: '1.21.1', 'fabric-loader': '0.16.9' }, files: [{}, {}, {}] }) });
  assert.deepEqual([m.kind, m.type, m.mc, m.loader, m.loaderVersion, m.mods, m.title], ['mrpack', 'MODRINTH', '1.21.1', 'FABRIC', '0.16.9', 3, 'Cool Pack 1.0']);
  const cf = detectPack('ATM10-4.2.zip', ['manifest.json', 'modlist.html', 'overrides/config/a.toml'], { 'manifest.json': JSON.stringify({ manifestType: 'minecraftModpack', name: 'All the Mods 10', version: '4.2', minecraft: { version: '1.21.1', modLoaders: [{ id: 'neoforge-21.1.77', primary: true }] }, files: [] }) });
  assert.equal(cf.kind, 'curseforge-client');
  assert.match(cf.problem!, /Server Pack/);
  assert.equal(cf.mc, '1.21.1');
  assert.equal(detectPack('photos.zip', ['a.png'], {}).kind, 'unknown');
});

test('helpers: file names, id suggestion, memory by mod count', () => {
  assert.equal(safeFileName('C:\\Users\\dev\\Downloads\\ATM 10 Server Files.zip'), 'ATM_10_Server_Files.zip');
  assert.throws(() => safeFileName('evil.sh'), /zip/);
  assert.equal(idFromFileName('All the Mods 10-ServerFiles-4.2.zip'), 'all-the-mods-10');
  assert.equal(idFromFileName('Cobblemon Modpack 1.5.2.mrpack'), 'cobblemon-modpack');
  assert.deepEqual([memoryForMods(20), memoryForMods(100), memoryForMods(250), memoryForMods(400)], ['4G', '6G', '8G', '10G']);
});

test('upload flow: draft volume + helper pod, resumable chunks, inspect, create unpacks then starts', async () => {
  const pack = { count: 3, names: ['mods/a.jar', 'neoforge-21.1.77-installer.jar'], files: {} };
  const t = fakeCluster({ pack });
  const s0: any = await t.mc.startUpload('atm', { fileName: 'atm server.zip', size: 20 }, 'dev');
  assert.equal(s0.ready, false); // helper pod not running yet
  const pvc = t.objs.get('persistentvolumeclaims/mc-atm-data');
  assert.equal(pvc.metadata.labels['homelab.io/mc-draft'], 'true');
  assert.equal(pvc.spec.resources.requests.storage, '30Gi');
  assert.equal(t.objs.get('pods/mc-atm-files').spec.nodeSelector['kubernetes.io/hostname'], 'home');
  t.runFilesPod('atm');
  assert.deepEqual(await t.mc.uploadStatus('atm', 'atm server.zip'), { ready: true, received: 0 });
  assert.deepEqual(await t.mc.appendChunk('atm', 'atm server.zip', 0, Buffer.alloc(12)), { ok: true, received: 12 });
  // a retried chunk at a stale offset tells the browser where to resume
  assert.deepEqual(await t.mc.appendChunk('atm', 'atm server.zip', 0, Buffer.alloc(8)), { ok: false, received: 12 });
  await t.mc.appendChunk('atm', 'atm server.zip', 12, Buffer.alloc(8));
  const info = await t.mc.inspectUpload('atm', 'atm server.zip');
  assert.deepEqual([info.kind, info.type, info.mc, info.loaderVersion, info.size, info.memory], ['serverpack', 'NEOFORGE', '1.21.1', '21.1.77', 20, '4G']);
  // create from the upload: no new PVC, deployment at 0, unpack, helper gone, draft label cleared, start
  await t.mc.create({ id: 'atm', type: 'NEOFORGE', version: '1.21.1', loaderVersion: '21.1.77', memory: '4G', java: 21, start: true, modpack: { source: 'upload', ref: '/data/.modpacks/atm_server.zip' }, upload: { file: 'atm_server.zip', prefix: '', kind: 'serverpack' } }, 'dev');
  await t.mc.pending;
  assert.ok(t.execLog.some((x) => x.startsWith('python3 -c "$1"')));
  assert.ok(!t.objs.has('pods/mc-atm-files'));
  const dep = t.objs.get('deployments/mc-atm');
  assert.equal(dep.spec.replicas, 1);
  const env = Object.fromEntries(dep.spec.template.spec.containers[0].env.map((e: any) => [e.name, e.value]));
  assert.deepEqual([env.TYPE, env.VERSION, env.NEOFORGE_VERSION], ['NEOFORGE', '1.21.1', '21.1.77']);
  assert.deepEqual(dep.spec.template.spec.nodeSelector, { 'kubernetes.io/hostname': 'home' });
  assert.equal(t.mc.backupState('atm').last?.ok, true);
});

test('upload: mrpack server points MODRINTH_MODPACK at the uploaded file; cancel removes only a draft', async () => {
  const t = fakeCluster();
  await t.mc.startUpload('mr', { fileName: 'pack.mrpack', size: 5 }, 'dev');
  t.runFilesPod('mr');
  await t.mc.create({ id: 'mr', type: 'MODRINTH', memory: '6G', java: 21, modpack: { source: 'upload', ref: '/data/.modpacks/pack.mrpack', title: 'Pack' }, upload: { file: 'pack.mrpack', prefix: '', kind: 'mrpack' } }, 'dev');
  await t.mc.pending;
  const env = Object.fromEntries(t.objs.get('deployments/mc-mr').spec.template.spec.containers[0].env.map((e: any) => [e.name, e.value]));
  assert.equal(env.MODRINTH_MODPACK, '/data/.modpacks/pack.mrpack');
  assert.ok(!t.execLog.some((x) => x.startsWith('python3 -c "$1"')), 'mrpacks are not unpacked by us');
  await t.mc.startUpload('gone', { fileName: 'x.zip', size: 5 }, 'dev');
  await t.mc.cancelUpload('gone', 'dev');
  assert.ok(!t.objs.has('persistentvolumeclaims/mc-gone-data'));
  await t.mc.cancelUpload('mr', 'dev');
  assert.ok(t.objs.has('persistentvolumeclaims/mc-mr-data'), 'a real server keeps its volume');
  await assert.rejects(t.mc.create({ id: 'nodraft', type: 'MODRINTH', memory: '6G', java: 21, modpack: { source: 'upload', ref: '/data/.modpacks/p.mrpack' }, upload: { file: 'p.mrpack', prefix: '', kind: 'mrpack' } }, 'dev'), /Upload the pack first/);
});

test('replace modpack on a stopped server: replace-mode unpack + env patch to the new loader', async () => {
  const t = fakeCluster();
  await t.mc.create({ id: 'a', type: 'NEOFORGE', version: '1.21.1', loaderVersion: '21.1.77', memory: '6G', java: 21 }, 'dev');
  t.runFilesPod('a');
  await t.mc.startUpload('a', { fileName: 'new.zip', size: 5 }, 'dev');
  await t.mc.applyModpack('a', { file: 'new.zip', prefix: '', kind: 'serverpack', type: 'NEOFORGE', version: '1.21.1', loaderVersion: '21.1.90' }, 'dev');
  await t.mc.pending;
  const patch = t.objs.get('deployments/mc-a').patches.at(-1);
  assert.deepEqual(patch.spec.template.spec.containers[0].env, [{ name: 'NEOFORGE_VERSION', value: '21.1.90' }]);
  assert.equal(JSON.parse(patch.metadata.annotations['homelab.io/mc-spec']).modpack.ref, '/data/.modpacks/new.zip');
  t.objs.get('deployments/mc-a').spec.replicas = 1;
  t.runPod('a');
  await assert.rejects(t.mc.startUpload('a', { fileName: 'new.zip', size: 5 }, 'dev'), /Stop the server/);
});
