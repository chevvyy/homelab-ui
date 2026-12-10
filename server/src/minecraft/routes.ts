// /api/minecraft/*: the Minecraft page. Wires the Minecraft service to the real cluster, RCON,
// playit.gg and the version catalogs. Secrets (RCON passwords, playit key, CurseForge key) are read
// server-side only and never returned.
import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { audit, getSetting, recentAudit, setSetting } from '../db.js';
import { cache } from '../k8s/cache.js';
import { K8sError, request } from '../k8s/client.js';
import { execPod } from '../k8s/exec.js';
import { metrics } from '../k8s/nodes.js';
import { CHUNK_MAX } from './modpack.js';
import { Playit } from './playit.js';
import { rconCommand } from './rcon.js';
import { Minecraft } from './service.js';
import { MC_TYPES, type McType } from './spec.js';
import { Catalog } from './versions.js';

type Req = FastifyRequest & { user: { login: string } };
type ErrorFn = (e: unknown) => { status: number; problem: unknown };

const timedFetch = (url: string, init: any = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(15_000) }) as any;

async function secretValue(name: string, key: string): Promise<string | undefined> {
  try {
    const s: any = await request('GET', `/api/v1/namespaces/${config.minecraft.namespace}/secrets/${name}`);
    const v = s?.data?.[key];
    return v ? Buffer.from(v, 'base64').toString('utf8') : undefined;
  } catch (e) {
    if (e instanceof K8sError && (e.status === 404 || e.status === 403)) return undefined;
    throw e;
  }
}

let playitKey: { at: number; value?: string } | undefined;
export const playit = new Playit({
  fetch: timedFetch,
  secret: async () => {
    if (playitKey && Date.now() - playitKey.at < 5 * 60_000) return playitKey.value;
    playitKey = { at: Date.now(), value: await secretValue('playit-agent', 'secretKey') };
    return playitKey.value;
  },
});

export const catalog = new Catalog(timedFetch);

export const minecraft = new Minecraft({
  namespace: config.minecraft.namespace,
  k8s: (method, path, init) => request(method, path, init),
  list: (kind, ns) => cache.list(kind, ns),
  exec: (ns, pod, container, cmd, opts) => execPod(ns, pod, container, cmd, opts),
  rcon: (t, cmd, timeout) => rconCommand(t, cmd, timeout),
  rconHost: config.minecraft.rconHost ? (id) => config.minecraft.rconHost.replace('{id}', id) : undefined,
  podMetrics: (ns, pod) => metrics.pods.get(`${ns}/${pod}`),
  catalog,
  playit,
  audit,
  recentAudit: (t, n) => recentAudit(t, n),
  getSetting,
  setSetting,
  randomPassword: () => randomBytes(24).toString('base64url'),
  now: () => Date.now(),
  node: config.minecraft.node,
  backupImage: config.minecraft.backupImage,
});

export function registerMinecraftRoutes(app: FastifyInstance, errorProblem: ErrorFn) {
  const fail = (reply: FastifyReply, e: unknown) => {
    const { status, problem } = errorProblem(e);
    return reply.code(status).send({ error: problem });
  };
  // Read route: errors become plain-language problems.
  const read = (fn: (req: Req) => Promise<unknown> | unknown) => async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      return await fn(req as Req);
    } catch (e) {
      return fail(reply, e);
    }
  };
  // Action route: audited (the service writes the detailed audit rows; failures are recorded here).
  const act = (action: string, fn: (req: Req, body: any) => Promise<unknown> | unknown) => async (req: FastifyRequest, reply: FastifyReply) => {
    const r = req as Req;
    try {
      return (await fn(r, r.body ?? {})) ?? { ok: true };
    } catch (e) {
      const { status, problem } = errorProblem(e);
      audit(r.user.login, action, `minecraft/${(r.params as any)?.id ?? (r.body as any)?.id ?? ''}`, false, (problem as any)?.title);
      return reply.code(status).send({ error: problem });
    }
  };
  const id = (req: Req) => String((req.params as any).id);
  const type = (req: Req) => {
    const t = String((req.query as any).type ?? '').toUpperCase() as McType;
    if (!MC_TYPES.includes(t)) throw Object.assign(new Error('Unknown server type'), { status: 400 });
    return t;
  };

  app.get('/api/minecraft', read(() => minecraft.list()));
  app.get('/api/minecraft/versions', read(async (req) => ({ versions: await catalog.gameVersions(type(req), (req.query as any).snapshots === 'true') })));
  app.get('/api/minecraft/loaders', read(async (req) => catalog.loaderVersions(type(req), String((req.query as any).mc ?? ''))));
  app.get('/api/minecraft/java', read(async (req) => catalog.java(String((req.query as any).mc ?? ''))));
  app.get('/api/minecraft/modrinth/search', read(async (req) => ({ hits: await catalog.modrinthSearch(String((req.query as any).q ?? '')) })));
  app.get('/api/minecraft/modrinth/:slug/versions', read(async (req) => ({ versions: await catalog.modrinthVersions(String((req.params as any).slug)) })));
  app.get('/api/minecraft/curseforge/search', read(async (req) => {
    const key = await minecraft.curseforgeKey();
    if (!key) return { needsKey: true, hits: [] };
    return { hits: await catalog.curseforgeSearch(key, String((req.query as any).q ?? '')) };
  }));
  app.get('/api/minecraft/curseforge/:mod/files', read(async (req) => {
    const key = await minecraft.curseforgeKey();
    if (!key) return { needsKey: true, files: [] };
    return { files: await catalog.curseforgeFiles(key, String((req.params as any).mod)) };
  }));
  app.get('/api/minecraft/tunnels', read(() => minecraft.tunnels()));

  // Drag-and-drop modpacks: chunked, resumable upload straight onto the server's volume.
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: CHUNK_MAX + 1024 }, (_req, body, done) => done(null, body));
  app.post('/api/minecraft/uploads/:id/start', act('mc.upload.start', (req, b) => minecraft.startUpload(id(req), b, req.user.login)));
  app.get('/api/minecraft/uploads/:id', read((req) => minecraft.uploadStatus(id(req), String((req.query as any).file ?? ''))));
  app.put('/api/minecraft/uploads/:id/chunk', { bodyLimit: CHUNK_MAX + 1024 }, read((req) => {
    const q = req.query as any;
    return minecraft.appendChunk(id(req), String(q.file ?? ''), Number(q.offset ?? -1), req.body as Buffer);
  }));
  app.post('/api/minecraft/uploads/:id/inspect', read((req) => minecraft.inspectUpload(id(req), String((req.body as any)?.file ?? ''))));
  app.delete('/api/minecraft/uploads/:id', act('mc.upload.cancel', (req) => minecraft.cancelUpload(id(req), req.user.login)));
  app.post('/api/minecraft/:id/modpack', act('mc.modpack', (req, b) => minecraft.applyModpack(id(req), b, req.user.login)));

  app.post('/api/minecraft', act('mc.create', async (req, b) => {
    const res = await minecraft.create(b, req.user.login);
    if (b.tunnel) {
      try {
        return { ...res, tunnel: await minecraft.createTunnel(res.id, req.user.login) };
      } catch (e: any) {
        return { ...res, tunnelError: e.message };
      }
    }
    return res;
  }));

  app.get('/api/minecraft/:id', read((req) => minecraft.detail(id(req))));
  for (const a of ['start', 'stop', 'restart'] as const) {
    app.post(`/api/minecraft/:id/${a}`, act(`mc.${a}`, async (req) => {
      const r = await minecraft.power(id(req), a);
      audit(req.user.login, `mc.${a}`, `minecraft/${id(req)}`, true);
      return r;
    }));
  }
  app.put('/api/minecraft/:id/spec', act('mc.spec', (req, b) => minecraft.updateSpec(id(req), b, req.user.login)));
  app.delete('/api/minecraft/:id', act('mc.delete', (req) => {
    const q = req.query as any;
    return minecraft.remove(id(req), { deleteWorld: q.deleteWorld === 'true', deleteTunnel: q.deleteTunnel !== 'false', confirm: String(q.confirm ?? '') }, req.user.login);
  }));

  app.post('/api/minecraft/:id/command', act('mc.command', (req, b) => minecraft.command(id(req), b.command, req.user.login)));
  app.get('/api/minecraft/:id/players', read((req) => minecraft.players(id(req))));
  app.post('/api/minecraft/:id/players', act('mc.player', (req, b) => minecraft.playerAction(id(req), b, req.user.login)));
  app.get('/api/minecraft/:id/properties', read((req) => minecraft.properties(id(req))));
  app.put('/api/minecraft/:id/properties', act('mc.properties', (req, b) => minecraft.setProperties(id(req), b.changes ?? {}, req.user.login)));
  app.get('/api/minecraft/:id/world', read((req) => minecraft.world(id(req))));
  app.post('/api/minecraft/:id/gamerule', act('mc.gamerule', (req, b) => minecraft.setGamerule(id(req), String(b.rule ?? ''), String(b.value ?? ''), req.user.login)));
  app.get('/api/minecraft/:id/performance', read((req) => minecraft.performance(id(req))));
  app.get('/api/minecraft/:id/addons', read((req) => minecraft.addons(id(req))));
  app.post('/api/minecraft/:id/addons/toggle', act('mc.addon.toggle', (req, b) => minecraft.toggleAddon(id(req), String(b.dir ?? ''), String(b.file ?? ''), req.user.login)));
  app.get('/api/minecraft/:id/files', read((req) => minecraft.listFiles(id(req), String((req.query as any).path ?? ''))));
  app.get('/api/minecraft/:id/files/content', read((req) => minecraft.readFile(id(req), String((req.query as any).path ?? ''))));
  app.put('/api/minecraft/:id/files/content', act('mc.file.write', (req, b) => minecraft.writeFile(id(req), String(b.path ?? ''), b.content, req.user.login)));
  app.post('/api/minecraft/:id/files/session', act('mc.files.open', (req) => minecraft.openFiles(id(req), req.user.login)));
  app.delete('/api/minecraft/:id/files/session', act('mc.files.close', (req) => minecraft.closeFiles(id(req))));
  app.get('/api/minecraft/:id/backups', read((req) => minecraft.backups(id(req), (req.query as any).refresh === 'true')));
  app.post('/api/minecraft/:id/backups', act('mc.backup', (req) => {
    const r = minecraft.startBackup(id(req), req.user.login);
    audit(req.user.login, 'mc.backup', `minecraft/${id(req)}`, true);
    return r;
  }));
  app.post('/api/minecraft/:id/restore', act('mc.restore', (req, b) => {
    const r = minecraft.restore(id(req), String(b.file ?? ''), req.user.login);
    audit(req.user.login, 'mc.restore', `minecraft/${id(req)}`, true, b.file);
    return r;
  }));
  app.post('/api/minecraft/:id/tunnel', act('mc.tunnel.create', (req) => minecraft.createTunnel(id(req), req.user.login)));
  app.post('/api/minecraft/:id/tunnel/retarget', act('mc.tunnel.retarget', (req) => minecraft.retargetTunnel(id(req), req.user.login)));
  app.delete('/api/minecraft/:id/tunnel', act('mc.tunnel.remove', (req) => minecraft.removeTunnel(id(req), (req.query as any).remote === 'true', req.user.login)));
}
