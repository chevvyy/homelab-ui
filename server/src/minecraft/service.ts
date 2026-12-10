// Minecraft page backend: every server in the namespace (label homelab.io/app=minecraft), shaped
// per homelab-ops platform/minecraft/CONTRACT.md, including servers the controller did not create.
// All cluster/RCON/HTTP access goes through injected deps so tests can run against fakes.
import { posix } from 'node:path';
import { CHUNK_MAX, DETECT_PY, detectPack, MAX_UPLOAD, memoryForMods, PACK_DIR, type PackInfo, safeFileName, UNPACK_PY } from './modpack.js';
import type { Playit, PlayitState, PlayitTunnel } from './playit.js';
import { HIDDEN, isSecretFile, parseProperties, redactProperties, redactPropertiesText, restoreSecrets, updateProperties } from './properties.js';
import type { RconTarget } from './rcon.js';
import {
  ANN_SPEC,
  CONTAINER_SECURITY,
  type CreateInput,
  propertiesFromEnv,
  GAMERULES_CAMEL,
  GAMERULES_SNAKE_EXTRA,
  ID_RE,
  imageFor,
  LABEL_ROLE,
  LABEL_SERVER,
  LOCKED_PROPS,
  mainContainer,
  type McSpec,
  type McStatus,
  memoryResources,
  labels,
  names,
  parseGamerule,
  parseList,
  parseTps,
  POD_SECURITY,
  podPlacement,
  readSpec,
  RESERVED_IDS,
  renderServer,
  serverStatus,
  snakeCase,
  SpecError,
  specEnv,
  specPatch,
  stripColors,
  tpsCommands,
  validateCreate,
} from './spec.js';
import type { Catalog } from './versions.js';

export class McError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

type Kind = 'deployments' | 'pods' | 'services' | 'events' | 'replicasets' | 'jobs' | 'pvcs';

export interface ExecOut {
  stdout: Buffer;
  stderr: string;
  code: number;
}

export interface McDeps {
  namespace: string;
  k8s: <T = any>(method: string, path: string, init?: { body?: unknown; contentType?: string; query?: Record<string, string | number | boolean | undefined> }) => Promise<T>;
  list: (kind: Kind, namespace: string) => any[];
  exec: (namespace: string, pod: string, container: string, command: string[], opts?: { stdin?: Buffer | string; timeoutMs?: number; maxBytes?: number }) => Promise<ExecOut>;
  rcon: (t: RconTarget, command: string, timeoutMs?: number) => Promise<string>;
  rconHost?: (id: string) => string;
  podMetrics: (namespace: string, pod: string) => { cpu: number; memory: number } | undefined;
  catalog: Catalog;
  playit: Playit;
  audit: (user: string, action: string, target: string, ok: boolean, detail?: unknown) => void;
  recentAudit: (target: string, limit: number) => any[];
  getSetting: (k: string) => string | undefined;
  setSetting: (k: string, v: string | null) => void;
  randomPassword: () => string;
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
  node?: string;
  storageClass?: string;
  images?: Record<number, string>;
  backupImage?: string;
  backupPvc?: string;
}

interface Sample {
  t: number;
  cpu?: number;
  memory?: number;
  players?: number;
  tps?: number;
  mspt?: number;
}

interface Live {
  players?: { online: number; max: number; names: string[]; at: number };
  tps?: { tps: number; mspt?: number; at: number; command: string };
  tpsCommand?: string | null; // null = none works for this server
  history: Sample[];
  lastState?: string;
}

interface JobRun {
  kind: 'backup' | 'restore' | 'install';
  step: string;
  startedAt: number;
  job?: string;
}

const HISTORY_MAX = 24 * 60; // one sample a minute for 24 h
const FILE_MAX = 1024 * 1024;
const PLAYER_RE = /^[A-Za-z0-9_]{1,16}$/;
const IP_RE = /^[0-9a-fA-F:.]{2,45}$/;
const BACKUP_FILE = (id: string) => new RegExp(`^mc-${id.replace(/-/g, '\\-')}-\\d{8}T\\d{6}Z\\.tar\\.gz$`);

export class Minecraft {
  private live = new Map<string, Live>();
  private passwords = new Map<string, { at: number; value: string }>();
  private runs = new Map<string, JobRun>();
  private lastRun = new Map<string, { kind: string; ok: boolean; message: string; at: number }>();
  private backupList = new Map<string, { at: number; items: { file: string; size: number; at: number }[]; error?: string }>();
  private listing = new Set<string>();
  private timer?: NodeJS.Timeout;
  private tick = 0;

  constructor(private d: McDeps) {}

  get ns() {
    return this.d.namespace;
  }

  private sleep(ms: number) {
    return this.d.sleep ? this.d.sleep(ms) : new Promise<void>((r) => setTimeout(r, ms));
  }

  // ---- Paths -----------------------------------------------------------------------------------

  private path(kind: 'pods' | 'services' | 'secrets' | 'persistentvolumeclaims' | 'events' | 'resourcequotas' | 'configmaps' | 'deployments' | 'jobs', name?: string, sub?: string) {
    const grp = kind === 'deployments' ? '/apis/apps/v1' : kind === 'jobs' ? '/apis/batch/v1' : '/api/v1';
    return `${grp}/namespaces/${this.ns}/${kind}${name ? `/${encodeURIComponent(name)}` : ''}${sub ? `/${sub}` : ''}`;
  }

  private async apply(kind: 'pods' | 'services' | 'persistentvolumeclaims' | 'deployments' | 'jobs', obj: any) {
    return this.d.k8s('PATCH', this.path(kind, obj.metadata.name), { contentType: 'application/apply-patch+yaml', query: { fieldManager: 'homelab-ui', force: true }, body: obj });
  }

  private async exists(kind: Parameters<Minecraft['path']>[0], name: string): Promise<any | undefined> {
    try {
      return await this.d.k8s('GET', this.path(kind, name));
    } catch (e: any) {
      if (e?.status === 404) return undefined;
      throw e;
    }
  }

  private async del(kind: Parameters<Minecraft['path']>[0], name: string): Promise<boolean> {
    try {
      await this.d.k8s('DELETE', this.path(kind, name), { body: { propagationPolicy: 'Background' } });
      return true;
    } catch (e: any) {
      if (e?.status === 404) return false;
      throw e;
    }
  }

  // ---- Reading servers ----------------------------------------------------------------------------

  private deployments(): any[] {
    return this.d.list('deployments', this.ns).filter((x) => x.metadata.labels?.['homelab.io/app'] === 'minecraft' && x.metadata.name.startsWith('mc-'));
  }

  private idOf(dep: any): string {
    return dep.metadata.labels?.[LABEL_SERVER] ?? dep.metadata.name.replace(/^mc-/, '');
  }

  private dep(id: string): any {
    if (!ID_RE.test(id)) throw new McError('Unknown server', 404);
    const dep = this.deployments().find((x) => this.idOf(x) === id);
    if (!dep) throw new McError(`Server "${id}" not found`, 404);
    return dep;
  }

  private serverPods(dep: any): any[] {
    const sel = dep.spec?.selector?.matchLabels ?? { 'app.kubernetes.io/name': dep.metadata.name };
    return this.d.list('pods', this.ns).filter((p) => Object.entries(sel).every(([k, v]) => p.metadata.labels?.[k] === v) && !p.metadata.labels?.[LABEL_ROLE]);
  }

  private filesPod(id: string): any | undefined {
    return this.d.list('pods', this.ns).find((p) => p.metadata.name === names(id).files);
  }

  private rsProblem(dep: any): string | undefined {
    const rss = this.d.list('replicasets', this.ns).filter((r) => r.metadata.ownerReferences?.some((o: any) => o.uid === dep.metadata.uid));
    rss.sort((a, b) => Number(b.metadata.annotations?.['deployment.kubernetes.io/revision'] ?? 0) - Number(a.metadata.annotations?.['deployment.kubernetes.io/revision'] ?? 0));
    const cond = rss[0]?.status?.conditions?.find((c: any) => c.type === 'ReplicaFailure' && c.status === 'True');
    if (!cond) return undefined;
    const msg: string = cond.message ?? '';
    if (/exceeded quota/i.test(msg)) return `Namespace quota is full: ${msg.replace(/^.*exceeded quota: [^,]+, /, '')}. Stop another server or lower this one's memory.`;
    return msg;
  }

  status(dep: any): McStatus {
    return serverStatus(dep, this.serverPods(dep), (dep.spec?.replicas ?? 0) > 0 ? this.rsProblem(dep) : undefined);
  }

  private service(id: string): any | undefined {
    return this.d.list('services', this.ns).find((s) => s.metadata.name === names(id).service);
  }

  private tunnelFor(id: string, spec: McSpec, ps?: PlayitState): { address: string; id?: string; live: boolean; missing?: boolean; localIp?: string; stale?: boolean } | undefined {
    const ip = this.service(id)?.spec?.clusterIP;
    const tunnels = ps?.tunnels ?? [];
    const t: PlayitTunnel | undefined =
      (spec.tunnel?.id ? tunnels.find((x) => x.id === spec.tunnel!.id) : undefined) ??
      (ip ? tunnels.find((x) => x.localIp === ip && (x.localPort ?? 25565) === 25565) : undefined) ??
      tunnels.find((x) => x.name === `mc-${id}` || x.localIp === `mc-${id}.${this.ns}.svc.cluster.local`);
    if (t) return { address: t.address, id: t.id, live: true, localIp: t.localIp, stale: !!ip && !!t.localIp && t.localIp !== ip && !t.localIp.includes('.svc') };
    if (spec.tunnel) return { address: spec.tunnel.address, id: spec.tunnel.id, live: false, missing: !!ps?.configured && !ps.error };
    return undefined;
  }

  summary(dep: any, ps?: PlayitState) {
    const id = this.idOf(dep);
    const spec = readSpec(dep);
    const st = this.status(dep);
    const live = this.live.get(id);
    const m = st.pod ? this.d.podMetrics(this.ns, st.pod) : undefined;
    const c = mainContainer(dep);
    return {
      id,
      name: dep.metadata.name,
      spec,
      status: st,
      replicas: dep.spec?.replicas ?? 0,
      players: st.state === 'running' ? live?.players : undefined,
      tps: st.state === 'running' ? live?.tps : undefined,
      cpu: m?.cpu,
      memory: m?.memory,
      memoryLimit: c?.resources?.limits?.memory,
      image: c?.image,
      tunnel: this.tunnelFor(id, spec, ps),
      overrideProperties: propertiesFromEnv(dep),
      created: dep.metadata.creationTimestamp,
      busy: this.runs.get(id),
    };
  }

  async list() {
    const [ps, quota, cf] = await Promise.all([this.d.playit.state().catch(() => undefined), this.quota().catch(() => undefined), this.curseforgeKey().then((k) => !!k).catch(() => false)]);
    return {
      namespace: this.ns,
      servers: this.deployments().map((x) => this.summary(x, ps)).sort((a, b) => a.id.localeCompare(b.id)),
      quota,
      playit: ps ? { configured: ps.configured, error: ps.error, accountStatus: ps.accountStatus, tunnels: ps.tunnels.length, selfManaged: ps.selfManaged } : { configured: false, error: 'not checked' },
      curseforge: cf,
    };
  }

  async quota() {
    const q: any = await this.d.k8s('GET', this.path('resourcequotas'));
    const item = (q.items ?? [])[0];
    if (!item) return undefined;
    return { hard: item.status?.hard ?? {}, used: item.status?.used ?? {} };
  }

  async detail(id: string) {
    const dep = this.dep(id);
    const ps = await this.d.playit.state().catch(() => undefined);
    const s = this.summary(dep, ps);
    const pods = this.serverPods(dep);
    const objNames = new Set<string>([dep.metadata.name, names(id).pvc, names(id).files, ...pods.map((p) => p.metadata.name)]);
    for (const rs of this.d.list('replicasets', this.ns)) if (rs.metadata.ownerReferences?.some((o: any) => o.uid === dep.metadata.uid)) objNames.add(rs.metadata.name);
    for (const j of this.d.list('jobs', this.ns)) if (j.metadata.labels?.[LABEL_SERVER] === id) objNames.add(j.metadata.name);
    for (const p of this.d.list('pods', this.ns)) if (p.metadata.labels?.[LABEL_SERVER] === id) objNames.add(p.metadata.name);
    const events = this.d
      .list('events', this.ns)
      .filter((e) => objNames.has(e.involvedObject?.name))
      .map((e) => ({ type: e.type, reason: e.reason, message: e.message, object: `${e.involvedObject?.kind}/${e.involvedObject?.name}`, count: e.count ?? 1, last: e.lastTimestamp ?? e.eventTime ?? e.metadata.creationTimestamp }))
      .sort((a, b) => Date.parse(b.last ?? '') - Date.parse(a.last ?? ''))
      .slice(0, 100);
    const restarts = pods.flatMap((p) =>
      (p.status?.containerStatuses ?? []).map((c: any) => ({ pod: p.metadata.name, container: c.name, restartCount: c.restartCount ?? 0, lastTermination: c.lastState?.terminated ? { reason: c.lastState.terminated.reason, exitCode: c.lastState.terminated.exitCode, finishedAt: c.lastState.terminated.finishedAt } : undefined, startedAt: c.state?.running?.startedAt })),
    );
    const svc = this.service(id);
    const pvc = this.d.list('pvcs', this.ns).find((p) => p.metadata.name === names(id).pvc);
    const c = mainContainer(dep);
    return {
      ...s,
      pods: pods.map((p) => ({ name: p.metadata.name, phase: p.status?.phase, node: p.spec?.nodeName, ip: p.status?.podIP, started: p.status?.startTime })),
      filesPod: this.filesPod(id) ? { name: names(id).files, phase: this.filesPod(id)?.status?.phase } : undefined,
      service: svc ? { name: svc.metadata.name, clusterIP: svc.spec?.clusterIP, ports: svc.spec?.ports } : undefined,
      pvc: pvc ? { name: pvc.metadata.name, storageClass: pvc.spec?.storageClassName, size: pvc.status?.capacity?.storage ?? pvc.spec?.resources?.requests?.storage, phase: pvc.status?.phase } : undefined,
      // Env without secret refs' values (valueFrom shows only the reference).
      env: (c?.env ?? []).map((e: any) => (e.valueFrom ? { name: e.name, from: e.valueFrom.secretKeyRef ? `secret ${e.valueFrom.secretKeyRef.name}/${e.valueFrom.secretKeyRef.key}` : 'ref' } : { name: e.name, value: e.value })),
      resources: c?.resources,
      events,
      restarts,
      history: this.d.recentAudit(`minecraft/${id}`, 60),
      lastRun: this.lastRun.get(id),
    };
  }

  // ---- Create / edit / delete -------------------------------------------------------------------

  async curseforgeKey(): Promise<string | undefined> {
    const s: any = await this.exists('secrets', 'curseforge-api');
    const v = s?.data?.apiKey;
    return v ? Buffer.from(v, 'base64').toString('utf8').trim() || undefined : undefined;
  }

  async create(input: CreateInput, user: string) {
    const spec = validateCreate(input);
    const id = input.id.trim();
    const n = names(id);
    if (this.deployments().some((x) => this.idOf(x) === id) || (await this.exists('deployments', n.deployment))) throw new McError(`A server "${id}" already exists.`, 409);
    const existingPvc = await this.exists('persistentvolumeclaims', n.pvc);
    const draft = existingPvc?.metadata?.labels?.['homelab.io/mc-draft'] === 'true';
    if (input.upload && !draft) throw new McError('Upload the pack first (no upload found for this id).', 409);
    if (existingPvc && !draft) throw new McError(`The world volume ${n.pvc} still exists (kept from a deleted server). Pick another id, or delete that volume first.`, 409);
    if (input.upload) {
      if (!['mrpack', 'serverpack'].includes(input.upload.kind) || !/^([\w .()+-]{1,120}\/)?$/.test(input.upload.prefix ?? '')) throw new McError('Bad upload details.', 422);
      safeFileName(input.upload.file);
    }
    if (spec.type === 'AUTO_CURSEFORGE' && !(await this.curseforgeKey())) throw new McError('CurseForge modpacks need Dev\'s CurseForge API key in Secret minecraft/curseforge-api (key apiKey).', 422);
    const disk = Math.max(2, Math.min(200, Math.round(Number(input.diskGi ?? (spec.modpack ? 30 : 10)))));
    const sc = input.storageClass ?? this.d.storageClass ?? 'local-path';
    if (!['local-path', 'nfs-bulk'].includes(sc)) throw new McError('Storage must be local-path (node disk) or nfs-bulk (NAS).', 422);
    const objs = renderServer(id, spec, { namespace: this.ns, images: this.d.images, node: this.d.node, storageClass: sc, diskGi: disk, settings: input.settings, replicas: input.start && !input.upload ? 1 : 0 });
    // Secret first (password generated here, never returned), then PVC, Deployment, Service.
    if (!(await this.exists('secrets', n.secret))) {
      await this.d.k8s('POST', this.path('secrets'), { body: { apiVersion: 'v1', kind: 'Secret', type: 'Opaque', metadata: { name: n.secret, namespace: this.ns, labels: { ...objs.service.metadata.labels } }, stringData: { password: this.d.randomPassword() } } });
    }
    if (!draft) await this.apply('persistentvolumeclaims', objs.pvc);
    await this.apply('deployments', objs.deployment);
    await this.apply('services', objs.service);
    if (input.upload) this.install(id, input.upload, 'create', !!input.start, user);
    this.d.audit(user, 'mc.create', `minecraft/${id}`, true, { type: spec.type, version: spec.version, modpack: spec.modpack?.ref, memory: spec.memory, java: spec.java, disk, storageClass: sc });
    return { id, spec, started: !!input.start };
  }

  async power(id: string, action: 'start' | 'stop' | 'restart') {
    const dep = this.dep(id);
    const st = this.status(dep);
    if (action === 'start' || (action === 'restart' && (dep.spec?.replicas ?? 0) === 0)) {
      if (this.runs.get(id)?.kind === 'restore') throw new McError('A restore is running; wait for it to finish.', 409);
      await this.checkQuota(dep);
      if (this.filesPod(id)) await this.del('pods', names(id).files);
      await this.scale(dep.metadata.name, 1);
      return { state: 'starting' };
    }
    if (action === 'stop') {
      await this.scale(dep.metadata.name, 0);
      return { state: 'stopping' };
    }
    if (st.state === 'stopping') throw new McError('The server is still stopping.', 409);
    await this.d.k8s('PATCH', this.path('deployments', dep.metadata.name), { contentType: 'application/strategic-merge-patch+json', body: { spec: { template: { metadata: { annotations: { 'homelab.io/restartedAt': new Date(this.d.now()).toISOString() } } } } } });
    return { state: 'restarting' };
  }

  private async scale(name: string, replicas: number) {
    await this.d.k8s('PATCH', this.path('deployments', name, 'scale'), { contentType: 'application/merge-patch+json', body: { spec: { replicas } } });
  }

  // Refuses to start a server whose memory would not fit the namespace quota, with a clear message
  // instead of a silent FailedCreate.
  private async checkQuota(dep: any) {
    const q = await this.quota().catch(() => undefined);
    if (!q) return;
    const c = mainContainer(dep);
    const toBytes = (v?: string) => {
      if (!v) return 0;
      const m = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti|K|M|G|T)?$/.exec(v);
      if (!m) return 0;
      const u: Record<string, number> = { Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, K: 1e3, M: 1e6, G: 1e9, T: 1e12 };
      return Number(m[1]) * (m[2] ? u[m[2]] : 1);
    };
    for (const [key, need] of [['requests.memory', c?.resources?.requests?.memory], ['limits.memory', c?.resources?.limits?.memory]] as const) {
      const hard = toBytes(q.hard[key]);
      const used = toBytes(q.used[key]);
      const n = toBytes(need);
      if (hard && n && used + n > hard) {
        const gi = (b: number) => `${(b / 2 ** 30).toFixed(1)}Gi`;
        throw new McError(`Not enough room in the namespace quota (${key}: ${gi(used)} of ${gi(hard)} used, this server needs ${gi(n)}). Stop another server or lower this one's memory first.`, 409);
      }
    }
  }

  async updateSpec(id: string, changes: { displayName?: string; version?: string; loaderVersion?: string; memory?: string; java?: number; modpackVersionId?: string; modpackFileId?: string }, user: string) {
    const dep = this.dep(id);
    const old = readSpec(dep);
    const next: McSpec = { ...old };
    if (changes.displayName !== undefined) next.displayName = String(changes.displayName).trim() || id;
    if (changes.version) next.version = String(changes.version).trim();
    if (changes.loaderVersion !== undefined) next.loaderVersion = String(changes.loaderVersion).trim() || undefined;
    if (changes.memory) next.memory = String(changes.memory).trim().toUpperCase();
    if (changes.java) next.java = Number(changes.java) as McSpec['java'];
    if (next.modpack && changes.modpackVersionId) next.modpack = { ...next.modpack, versionId: changes.modpackVersionId };
    if (next.modpack && changes.modpackFileId) next.modpack = { ...next.modpack, fileId: changes.modpackFileId };
    // Same checks as create (id is fixed).
    validateCreate({ id, type: next.type === 'CUSTOM' ? 'VANILLA' : next.type, version: next.version, loaderVersion: next.loaderVersion, memory: next.memory, java: next.java, modpack: next.modpack ?? (next.type === 'MODRINTH' || next.type === 'AUTO_CURSEFORGE' ? { source: '', ref: 'x' } : undefined) });
    const c = mainContainer(dep);
    const current = Object.fromEntries((c?.env ?? []).filter((e: any) => e.value !== undefined).map((e: any) => [e.name, String(e.value)]));
    const patch = specPatch(old, next, c?.name ?? 'mc', this.d.images, current);
    await this.d.k8s('PATCH', this.path('deployments', dep.metadata.name), { contentType: 'application/strategic-merge-patch+json', body: patch });
    this.d.audit(user, 'mc.spec', `minecraft/${id}`, true, { from: { version: old.version, loader: old.loaderVersion, memory: old.memory, java: old.java }, to: { version: next.version, loader: next.loaderVersion, memory: next.memory, java: next.java } });
    return { spec: next, restarts: !!patch.spec && (dep.spec?.replicas ?? 0) > 0 };
  }

  private async setTunnelAnnotation(dep: any, tunnel: McSpec['tunnel'] | null) {
    const spec = readSpec(dep);
    const raw = dep.metadata.annotations?.[ANN_SPEC];
    let obj: any = {};
    try {
      obj = raw ? JSON.parse(raw) : { ...spec };
    } catch {
      obj = { ...spec };
    }
    if (tunnel) obj.tunnel = tunnel;
    else delete obj.tunnel;
    await this.d.k8s('PATCH', this.path('deployments', dep.metadata.name), { contentType: 'application/merge-patch+json', body: { metadata: { annotations: { [ANN_SPEC]: JSON.stringify(obj) } } } });
  }

  async remove(id: string, opts: { deleteWorld: boolean; deleteTunnel: boolean; confirm: string }, user: string) {
    const dep = this.dep(id);
    if (opts.confirm !== id) throw new McError(`Type the server id (${id}) to confirm.`, 422);
    if (this.runs.get(id)) throw new McError('A backup or restore is running for this server.', 409);
    const n = names(id);
    const done: string[] = [];
    const warnings: string[] = [];
    if (opts.deleteTunnel) {
      const ps = await this.d.playit.state(0).catch(() => undefined);
      const t = this.tunnelFor(id, readSpec(dep), ps);
      if (t?.id && t.live) {
        try {
          await this.d.playit.remove(t.id);
          done.push(`playit tunnel ${t.address}`);
        } catch (e: any) {
          warnings.push(`The playit tunnel ${t.address} was not deleted (${e.message}); remove it on playit.gg.`);
        }
      }
    }
    if (await this.del('deployments', n.deployment)) done.push(`Deployment/${n.deployment}`);
    if (await this.del('services', n.service)) done.push(`Service/${n.service}`);
    if (await this.del('pods', n.files)) done.push(`Pod/${n.files}`);
    for (const j of this.d.list('jobs', this.ns).filter((x) => x.metadata.labels?.[LABEL_SERVER] === id)) if (await this.del('jobs', j.metadata.name)) done.push(`Job/${j.metadata.name}`);
    if (await this.del('secrets', n.secret)) done.push(`Secret/${n.secret}`);
    if (opts.deleteWorld) {
      if (await this.del('persistentvolumeclaims', n.pvc)) done.push(`PersistentVolumeClaim/${n.pvc} (world deleted)`);
    } else warnings.push(`World kept on volume ${n.pvc}. Delete it later from here by recreating nothing, or with kubectl.`);
    this.live.delete(id);
    this.passwords.delete(id);
    this.d.audit(user, 'mc.delete', `minecraft/${id}`, true, { deleted: done, deleteWorld: opts.deleteWorld });
    return { deleted: done, warnings };
  }

  // ---- RCON ---------------------------------------------------------------------------------------

  private async password(id: string): Promise<string> {
    const hit = this.passwords.get(id);
    if (hit && this.d.now() - hit.at < 5 * 60_000) return hit.value;
    const s: any = await this.exists('secrets', names(id).secret);
    const v = s?.data?.password;
    if (!v) throw new McError(`Secret ${names(id).secret} (key password) is missing, so the console is unavailable.`, 503);
    const value = Buffer.from(v, 'base64').toString('utf8');
    this.passwords.set(id, { at: this.d.now(), value });
    return value;
  }

  async rcon(id: string, command: string, timeoutMs = 10_000): Promise<string> {
    const dep = this.dep(id);
    const st = this.status(dep);
    if (st.state !== 'running' && st.state !== 'starting') throw new McError('The server is not running.', 409);
    const host = this.d.rconHost?.(id) ?? `${names(id).service}.${this.ns}.svc.cluster.local`;
    const out = await this.d.rcon({ host, port: 25575, password: await this.password(id) }, command, timeoutMs);
    return stripColors(out);
  }

  async command(id: string, raw: string, user: string) {
    const cmd = String(raw ?? '').trim().replace(/^\//, '');
    if (!cmd || cmd.length > 1000 || /[\r\n]/.test(cmd)) throw new McError('Enter one command (no line breaks, up to 1000 characters).');
    try {
      const out = await this.rcon(id, cmd, 15_000);
      this.d.audit(user, 'mc.command', `minecraft/${id}`, true, cmd);
      return { output: out };
    } catch (e: any) {
      this.d.audit(user, 'mc.command', `minecraft/${id}`, false, `${cmd}: ${e.message}`);
      throw e;
    }
  }

  // ---- Exec helpers -------------------------------------------------------------------------------

  private target(id: string): { pod: string; container: string } | undefined {
    if (!ID_RE.test(id)) throw new McError('Unknown server', 404);
    const dep = this.deployments().find((x) => this.idOf(x) === id);
    const pod = dep && this.serverPods(dep).find((p) => !p.metadata.deletionTimestamp && p.status?.phase === 'Running' && (p.status?.containerStatuses ?? []).some((c: any) => c.state?.running));
    if (pod) return { pod: pod.metadata.name, container: mainContainer(dep)?.name ?? 'mc' };
    const fp = this.filesPod(id);
    if (fp && fp.status?.phase === 'Running' && !fp.metadata.deletionTimestamp) return { pod: fp.metadata.name, container: 'files' };
    return undefined;
  }

  private async sh(id: string, script: string, args: string[], opts: { stdin?: Buffer | string; timeoutMs?: number; maxBytes?: number } = {}): Promise<ExecOut> {
    const t = this.target(id);
    if (!t) throw new McError('The server is stopped. Start it, or open file access (a small helper pod that mounts the world) to read and edit files.', 409);
    return this.d.exec(this.ns, t.pod, t.container, ['sh', '-c', script, 'sh', ...args], opts);
  }

  // Starts a helper pod mounting the server's volume so files and settings can be edited while it
  // is stopped. Deleted automatically on start, or after an hour.
  async openFiles(id: string, user: string) {
    const dep = this.dep(id);
    if (this.status(dep).state !== 'stopped') throw new McError('Files are available directly while the server runs; this is only for stopped servers.', 409);
    const pvc = dep.spec?.template?.spec?.volumes?.find((v: any) => v.persistentVolumeClaim)?.persistentVolumeClaim?.claimName ?? names(id).pvc;
    await this.ensureFilesPod(id, mainContainer(dep)?.image ?? imageFor(readSpec(dep).java, this.d.images), pvc);
    this.d.audit(user, 'mc.files.open', `minecraft/${id}`, true);
    return { pod: names(id).files };
  }

  private async ensureFilesPod(id: string, image: string, pvc: string) {
    if (this.filesPod(id) || (await this.exists('pods', names(id).files))) return;
    const n = names(id);
    const lbl = { 'app.kubernetes.io/name': n.files, 'homelab.io/app': 'minecraft', [LABEL_SERVER]: id, [LABEL_ROLE]: 'files' };
    await this.apply('pods', {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name: n.files, namespace: this.ns, labels: lbl },
      spec: {
        ...podPlacement(this.d.node),
        restartPolicy: 'Never',
        activeDeadlineSeconds: 3600,
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        terminationGracePeriodSeconds: 2,
        securityContext: POD_SECURITY,
        containers: [
          {
            name: 'files',
            image,
            command: ['sleep', '3600'],
            resources: { requests: { cpu: '10m', memory: '32Mi' }, limits: { memory: '256Mi' } },
            securityContext: CONTAINER_SECURITY,
            volumeMounts: [
              { name: 'data', mountPath: '/data' },
              { name: 'tmp', mountPath: '/tmp' },
            ],
          },
        ],
        volumes: [
          { name: 'data', persistentVolumeClaim: { claimName: pvc } },
          { name: 'tmp', emptyDir: {} },
        ],
      },
    });
  }

  async closeFiles(id: string) {
    this.dep(id);
    await this.del('pods', names(id).files);
  }

  // ---- Uploaded modpacks (drag and drop) ------------------------------------------------------------

  // Prepares a place to upload to: for a new server a draft volume (PVC labelled mc-draft) + the
  // files helper pod; for an existing (stopped) server just the helper pod. Idempotent (resume).
  async startUpload(id: string, b: { fileName: string; size: number; storageClass?: string; diskGi?: number }, user: string) {
    if (!ID_RE.test(id) || RESERVED_IDS.includes(id)) throw new McError('Server id: 1-20 lowercase letters, digits or dashes, starting and ending with a letter or digit.', 422);
    const file = safeFileName(b.fileName);
    const size = Number(b.size);
    if (!Number.isFinite(size) || size <= 0) throw new McError('Empty file.', 422);
    if (size > MAX_UPLOAD) throw new McError('Packs over 4 GB are not supported here.', 413);
    const n = names(id);
    const dep = this.deployments().find((x) => this.idOf(x) === id);
    if (dep) {
      if (this.status(dep).state !== 'stopped') throw new McError('Stop the server before uploading a new pack.', 409);
      if (this.runs.get(id)) throw new McError('A backup, restore or install is running for this server.', 409);
      const pvc = dep.spec?.template?.spec?.volumes?.find((v: any) => v.persistentVolumeClaim)?.persistentVolumeClaim?.claimName ?? n.pvc;
      await this.ensureFilesPod(id, mainContainer(dep)?.image ?? imageFor(readSpec(dep).java, this.d.images), pvc);
    } else {
      const pvc = await this.exists('persistentvolumeclaims', n.pvc);
      if (pvc && pvc.metadata?.labels?.['homelab.io/mc-draft'] !== 'true') throw new McError(`The world volume ${n.pvc} still exists (kept from a deleted server). Pick another id.`, 409);
      if (!pvc) {
        const sc = b.storageClass ?? this.d.storageClass ?? 'local-path';
        if (!['local-path', 'nfs-bulk'].includes(sc)) throw new McError('Storage must be local-path or nfs-bulk.', 422);
        // Room for the archive, the unpacked server and the world.
        const disk = Math.max(Number(b.diskGi) || 0, 30, Math.ceil((size * 3) / 1024 ** 3) + 20);
        await this.apply('persistentvolumeclaims', {
          apiVersion: 'v1',
          kind: 'PersistentVolumeClaim',
          metadata: { name: n.pvc, namespace: this.ns, labels: { ...labels(id), 'homelab.io/managed': 'true', 'app.kubernetes.io/part-of': this.ns, 'homelab.io/mc-draft': 'true' } },
          spec: { storageClassName: sc, accessModes: ['ReadWriteOnce'], resources: { requests: { storage: `${Math.min(disk, 400)}Gi` } } },
        });
        this.d.audit(user, 'mc.upload.start', `minecraft/${id}`, true, { file, size, storageClass: sc });
      }
      await this.ensureFilesPod(id, imageFor(21, this.d.images), n.pvc);
    }
    return { id, file, ...(await this.uploadStatus(id, file).catch(() => ({ ready: false, received: 0 }))) };
  }

  async uploadStatus(id: string, fileName: string): Promise<{ ready: boolean; received: number }> {
    const file = safeFileName(fileName);
    if (!this.target(id)) return { ready: false, received: 0 };
    const r = await this.sh(id, `mkdir -p ${PACK_DIR} && stat -c %s -- "$1" 2>/dev/null || echo 0`, [`${PACK_DIR}/${file}`]);
    return { ready: true, received: Number(r.stdout.toString().trim()) || 0 };
  }

  // Appends one chunk at `offset`; a mismatch returns the size on disk so the browser resumes there.
  async appendChunk(id: string, fileName: string, offset: number, chunk: Buffer) {
    const file = safeFileName(fileName);
    if (!Buffer.isBuffer(chunk) || !chunk.length) throw new McError('Empty chunk.', 400);
    if (chunk.length > CHUNK_MAX) throw new McError('Chunk too large.', 413);
    if (offset + chunk.length > MAX_UPLOAD) throw new McError('Packs over 4 GB are not supported here.', 413);
    const r = await this.sh(id, `mkdir -p ${PACK_DIR}; s=$(stat -c %s -- "$1" 2>/dev/null || echo 0); [ "$s" = "$2" ] || { echo "OFFSET $s" >&2; exit 6; }; cat >> "$1" && stat -c %s -- "$1"`, [`${PACK_DIR}/${file}`, String(offset)], { stdin: chunk, timeoutMs: 120_000 });
    if (r.code === 6) return { ok: false, received: Number(/OFFSET (\d+)/.exec(r.stderr)?.[1] ?? 0) };
    if (r.code !== 0) throw new McError(`Writing the upload failed: ${r.stderr.trim() || r.code}`, 502);
    return { ok: true, received: Number(r.stdout.toString().trim()) };
  }

  // Reads the uploaded archive in the pod and works out what it is and what it needs.
  async inspectUpload(id: string, fileName: string): Promise<PackInfo & { file: string; size: number; java?: number; javaSource?: string; memory: string }> {
    const file = safeFileName(fileName);
    const r = await this.sh(id, 'stat -c %s -- "$1" >&2; python3 -c "$2" "$1"', [`${PACK_DIR}/${file}`, DETECT_PY], { timeoutMs: 120_000, maxBytes: 32 * 1024 * 1024 });
    if (r.code !== 0) throw new McError(`Could not read the uploaded file: ${r.stderr.trim().split('\n').pop() || r.code}`, 502);
    const size = Number(r.stderr.trim().split('\n')[0]) || 0;
    let raw: any;
    try {
      raw = JSON.parse(r.stdout.toString('utf8'));
    } catch {
      throw new McError('Could not read the uploaded file.', 502);
    }
    if (raw.error) return { kind: 'unknown', prefix: '', mods: 0, evidence: [], problem: `That file is not a zip archive (${raw.error}). Download it again; it may be incomplete.`, file, size, memory: '4G' };
    const info = detectPack(file, raw.names ?? [], raw.files ?? {});
    let java: number | undefined;
    let javaSource: string | undefined;
    if (info.mc) {
      const j = await this.d.catalog.java(info.mc).catch(() => undefined);
      java = j?.java;
      javaSource = j?.source;
    }
    return { ...info, file, size, java, javaSource, memory: memoryForMods(info.mods) };
  }

  // Abandon a new-server upload: helper pod + draft volume go away (never a real server's volume).
  async cancelUpload(id: string, user: string) {
    if (!ID_RE.test(id)) throw new McError('Unknown server', 404);
    const n = names(id);
    if (this.deployments().some((x) => this.idOf(x) === id)) {
      await this.del('pods', n.files);
      return { ok: true };
    }
    const pvc = await this.exists('persistentvolumeclaims', n.pvc);
    await this.del('pods', n.files);
    if (pvc?.metadata?.labels?.['homelab.io/mc-draft'] === 'true') await this.del('persistentvolumeclaims', n.pvc);
    this.d.audit(user, 'mc.upload.cancel', `minecraft/${id}`, true);
    return { ok: true };
  }

  // Replace/Update the modpack of an existing (stopped) server with an uploaded archive.
  async applyModpack(id: string, b: { file: string; prefix: string; kind: 'mrpack' | 'serverpack'; type: string; version?: string; loaderVersion?: string; customServer?: string; java?: number; title?: string; start?: boolean }, user: string) {
    const dep = this.dep(id);
    if (this.status(dep).state !== 'stopped') throw new McError('Stop the server first.', 409);
    if (this.runs.get(id)) throw new McError('A backup, restore or install is running for this server.', 409);
    const file = safeFileName(b.file);
    const old = readSpec(dep);
    const type = String(b.type).toUpperCase() as McSpec['type'];
    const next: McSpec = { ...old, type, version: b.version || old.version, loaderVersion: b.loaderVersion || undefined, customServer: type === 'CUSTOM' ? b.customServer : undefined, java: (Number(b.java) || old.java) as McSpec['java'], modpack: { source: 'upload', ref: `${PACK_DIR}/${file}`, ...(b.title ? { title: b.title } : {}) } };
    validateCreate({ id, type: next.type, version: next.version, loaderVersion: next.loaderVersion, memory: next.memory, java: next.java, modpack: next.modpack, customServer: next.customServer });
    if (!['mrpack', 'serverpack'].includes(b.kind) || !/^([\w .()+-]{1,120}\/)?$/.test(b.prefix ?? '')) throw new McError('Bad upload details.', 422);
    const c = mainContainer(dep);
    const current = Object.fromEntries((c?.env ?? []).filter((e: any) => e.value !== undefined).map((e: any) => [e.name, String(e.value)]));
    const patch = specPatch(old, next, c?.name ?? 'mc', this.d.images, current);
    this.install(id, { file, prefix: b.prefix ?? '', kind: b.kind }, 'replace', !!b.start, user, patch);
    return { started: true };
  }

  // Background: unpack a server pack into /data (mrpacks are installed by the image itself), then
  // apply the spec patch (replace), drop the helper pod and start if asked.
  private install(id: string, up: { file: string; prefix: string; kind: string }, mode: 'create' | 'replace', start: boolean, user: string, patch?: any) {
    const run: JobRun = { kind: 'install', step: 'preparing', startedAt: this.d.now() };
    this.runs.set(id, run);
    const p = (async () => {
      try {
        if (up.kind === 'serverpack') {
          run.step = `unpacking ${up.file} into /data`;
          const r = await this.sh(id, 'python3 -c "$1" "$2" "$3" "$4"', [UNPACK_PY, `${PACK_DIR}/${safeFileName(up.file)}`, up.prefix, mode], { timeoutMs: 30 * 60_000 });
          if (r.code !== 0) throw new McError(`Unpacking failed: ${r.stderr.trim().split('\n').pop() || r.code}`, 502);
          run.step = `unpacked ${r.stdout.toString().trim()} files`;
        } else if (mode === 'replace') {
          // The image installs the .mrpack on start; clear the previous pack's mods so none linger.
          run.step = 'clearing the old mods folder';
          await this.sh(id, 'rm -rf /data/mods', []);
        }
        if (patch) await this.d.k8s('PATCH', this.path('deployments', names(id).deployment), { contentType: 'application/strategic-merge-patch+json', body: patch });
        await this.del('pods', names(id).files);
        if (mode === 'create') await this.d.k8s('PATCH', this.path('persistentvolumeclaims', names(id).pvc), { contentType: 'application/merge-patch+json', body: { metadata: { labels: { 'homelab.io/mc-draft': null } } } });
        if (start) {
          run.step = 'starting';
          await this.checkQuota(this.dep(id));
          await this.scale(names(id).deployment, 1);
        }
        this.finish(id, 'install', true, `Modpack ${up.file} installed${start ? '; the server is starting (first start installs the loader and can take several minutes)' : '; start the server when ready'}.`, user);
      } catch (e: any) {
        this.finish(id, 'install', false, `Install failed: ${e.message}`, user);
      } finally {
        this.runs.delete(id);
      }
    })();
    this.pending = p;
  }

  // ---- Files --------------------------------------------------------------------------------------

  static resolve(rel: string): string {
    const p = posix.normalize(posix.join('/data', String(rel ?? '').replace(/\\/g, '/')));
    if (p !== '/data' && !p.startsWith('/data/')) throw new McError('Only files under /data can be opened.', 403);
    return p;
  }

  private static GUARD = 'p=$(realpath -m -- "$1"); case "$p" in /data|/data/*) ;; *) echo OUTSIDE >&2; exit 3;; esac;';

  async listFiles(id: string, rel: string) {
    const path = Minecraft.resolve(rel);
    const r = await this.sh(id, `${Minecraft.GUARD} [ -d "$p" ] || { echo NOTDIR >&2; exit 4; }; cd -- "$p" && find . -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%P\\n' | head -n 3000`, [path]);
    if (r.code === 3) throw new McError('That path leaves /data.', 403);
    if (r.code === 4) throw new McError('Not a folder.', 404);
    if (r.code !== 0) throw new McError(r.stderr || `listing failed (${r.code})`, 502);
    const entries = r.stdout
      .toString('utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [t, size, mtime, ...rest] = l.split('\t');
        const name = rest.join('\t');
        return { name, type: t === 'd' ? 'dir' : t === 'l' ? 'link' : t === 'f' ? 'file' : 'other', size: Number(size), mtime: Math.round(Number(mtime) * 1000), secret: isSecretFile(name) };
      })
      .sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name));
    return { path, entries };
  }

  async readFile(id: string, rel: string) {
    const path = Minecraft.resolve(rel);
    if (isSecretFile(path)) throw new McError('This file holds the RCON password and is not shown.', 403);
    const r = await this.sh(id, `${Minecraft.GUARD} [ -f "$p" ] || { echo NOTFILE >&2; exit 4; }; s=$(stat -c %s -- "$p"); [ "$s" -le ${FILE_MAX} ] || { echo "TOOBIG $s" >&2; exit 5; }; cat -- "$p"`, [path], { maxBytes: FILE_MAX + 1024 });
    if (r.code === 3) throw new McError('That path leaves /data.', 403);
    if (r.code === 4) throw new McError('Not a file.', 404);
    if (r.code === 5) return { path, tooLarge: true, size: Number(/TOOBIG (\d+)/.exec(r.stderr)?.[1] ?? 0) };
    if (r.code !== 0) throw new McError(r.stderr || `read failed (${r.code})`, 502);
    const text = decodeText(r.stdout);
    if (text === undefined) return { path, binary: true, size: r.stdout.length };
    return { path, size: r.stdout.length, content: path.endsWith('/server.properties') ? redactPropertiesText(text) : text };
  }

  async writeFile(id: string, rel: string, content: string, user: string) {
    const path = Minecraft.resolve(rel);
    if (isSecretFile(path)) throw new McError('This file holds the RCON password and cannot be edited here.', 403);
    if (typeof content !== 'string') throw new McError('content must be text');
    if (Buffer.byteLength(content) > FILE_MAX) throw new McError('Files over 1 MB cannot be edited here.', 413);
    if (content.includes('\u0000')) throw new McError('Binary content cannot be saved.', 422);
    let text = content;
    if (path.endsWith('/server.properties')) {
      const cur = await this.readRaw(id, path).catch(() => '');
      text = restoreSecrets(content, cur);
    }
    await this.writeRaw(id, path, text);
    this.d.audit(user, 'mc.file.write', `minecraft/${id}`, true, { path, bytes: Buffer.byteLength(text) });
    return { path, bytes: Buffer.byteLength(text) };
  }

  private async readRaw(id: string, path: string): Promise<string> {
    const r = await this.sh(id, `${Minecraft.GUARD} cat -- "$p"`, [path], { maxBytes: FILE_MAX + 1024 });
    if (r.code !== 0) throw new McError(r.stderr || 'read failed', r.code === 1 ? 404 : 502);
    return r.stdout.toString('utf8');
  }

  private async writeRaw(id: string, path: string, text: string) {
    const r = await this.sh(id, `${Minecraft.GUARD} [ ! -e "$p" ] || [ -f "$p" ] || { echo NOTFILE >&2; exit 4; }; cat > "$p.hlui-tmp" && mv -f -- "$p.hlui-tmp" "$p"`, [path], { stdin: text });
    if (r.code === 3) throw new McError('That path leaves /data.', 403);
    if (r.code === 4) throw new McError('Not a regular file.', 422);
    if (r.code !== 0) throw new McError(r.stderr || `write failed (${r.code})`, 502);
  }

  // ---- Settings (server.properties) ----------------------------------------------------------------

  async properties(id: string) {
    const dep = this.dep(id);
    const text = await this.readRaw(id, '/data/server.properties').catch((e) => {
      if (e instanceof McError && e.status === 404) return '';
      throw e;
    });
    return {
      exists: !!text,
      properties: redactProperties(parseProperties(text)),
      locked: LOCKED_PROPS,
      // When itzg rewrites server.properties from env on every start, file edits to those keys are
      // overwritten; the UI warns about it.
      overrideFromEnv: propertiesFromEnv(dep),
      running: this.status(dep).state === 'running',
    };
  }

  async setProperties(id: string, changes: Record<string, string | null>, user: string) {
    this.dep(id);
    const clean: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(changes ?? {})) {
      if (!/^[a-zA-Z0-9._-]{1,80}$/.test(k)) throw new McError(`"${k}" is not a valid property name.`);
      if (LOCKED_PROPS.includes(k)) throw new McError(`${k} is managed by the controller (RCON) and can't be changed here.`, 403);
      if (v !== null && (typeof v !== 'string' || /[\r\n]/.test(v) || v === HIDDEN)) throw new McError(`Bad value for ${k}.`);
      clean[k] = v;
    }
    const cur = await this.readRaw(id, '/data/server.properties').catch(() => '');
    await this.writeRaw(id, '/data/server.properties', updateProperties(cur, clean));
    this.d.audit(user, 'mc.properties', `minecraft/${id}`, true, clean);
    return { changed: Object.keys(clean), restartNeeded: this.status(this.dep(id)).state === 'running' };
  }

  // ---- Players --------------------------------------------------------------------------------------

  async players(id: string) {
    const dep = this.dep(id);
    const running = this.status(dep).state === 'running';
    const files = ['whitelist.json', 'ops.json', 'banned-players.json', 'banned-ips.json', 'usercache.json'];
    const lists: Record<string, any[]> = {};
    let fileError: string | undefined;
    try {
      const r = await this.sh(id, 'cd /data && for f in "$@"; do printf "\\n=====%s\\n" "$f"; cat -- "$f" 2>/dev/null; done; true', files, { maxBytes: 4 * 1024 * 1024 });
      const parts = r.stdout.toString('utf8').split(/\n=====/).slice(1);
      for (const part of parts) {
        const nl = part.indexOf('\n');
        const name = part.slice(0, nl);
        try {
          lists[name] = JSON.parse(part.slice(nl + 1) || '[]');
        } catch {
          lists[name] = [];
        }
      }
    } catch (e: any) {
      fileError = e.message;
    }
    let online: { online: number; max: number; names: string[] } | undefined;
    let rconError: string | undefined;
    if (running) {
      try {
        const p = parseList(await this.rcon(id, 'list', 5000));
        if (p) online = { online: p.online, max: p.max, names: p.players };
      } catch (e: any) {
        rconError = e.message;
      }
    }
    const pick = (f: string) => (lists[f] ?? []).map((x: any) => ({ name: x.name, uuid: x.uuid, ip: x.ip, level: x.level, reason: x.reason, source: x.source, created: x.created, expires: x.expires }));
    return {
      running,
      online,
      whitelist: pick('whitelist.json'),
      ops: pick('ops.json'),
      bannedPlayers: pick('banned-players.json'),
      bannedIps: pick('banned-ips.json'),
      known: (lists['usercache.json'] ?? []).map((x: any) => ({ name: x.name, uuid: x.uuid, expiresOn: x.expiresOn })).slice(0, 500),
      fileError,
      rconError,
    };
  }

  async playerAction(id: string, b: { action: string; player?: string; reason?: string }, user: string) {
    const player = String(b.player ?? '').trim();
    const reason = String(b.reason ?? '').replace(/[\r\n]/g, ' ').trim().slice(0, 200);
    const needsPlayer = !['whitelist-on', 'whitelist-off', 'whitelist-reload'].includes(b.action);
    const ipAction = b.action === 'ban-ip' || b.action === 'pardon-ip';
    if (needsPlayer && !(ipAction ? IP_RE.test(player) || PLAYER_RE.test(player) : PLAYER_RE.test(player))) throw new McError('Enter a valid player name (letters, digits, underscore; up to 16).');
    const cmds: Record<string, string> = {
      kick: `kick ${player}${reason ? ` ${reason}` : ''}`,
      ban: `ban ${player}${reason ? ` ${reason}` : ''}`,
      pardon: `pardon ${player}`,
      'ban-ip': `ban-ip ${player}${reason ? ` ${reason}` : ''}`,
      'pardon-ip': `pardon-ip ${player}`,
      op: `op ${player}`,
      deop: `deop ${player}`,
      'whitelist-add': `whitelist add ${player}`,
      'whitelist-remove': `whitelist remove ${player}`,
      'whitelist-on': 'whitelist on',
      'whitelist-off': 'whitelist off',
      'whitelist-reload': 'whitelist reload',
    };
    const cmd = cmds[b.action];
    if (!cmd) throw new McError(`Unknown action "${b.action}".`);
    const out = await this.rcon(id, cmd, 10_000);
    this.d.audit(user, `mc.player.${b.action}`, `minecraft/${id}`, true, { player, reason: reason || undefined, output: out.slice(0, 300) });
    return { output: out };
  }

  // ---- World -------------------------------------------------------------------------------------------

  async world(id: string) {
    const dep = this.dep(id);
    const running = this.status(dep).state === 'running';
    const props = parseProperties(await this.readRaw(id, '/data/server.properties').catch(() => ''));
    const level = props['level-name'] || 'world';
    const r = await this.sh(
      id,
      'cd /data || exit 4; L="$1"; for d in "$L" "${L}_nether" "${L}_the_end"; do [ -d "$d" ] && printf "dir\\t%s\\t%s\\n" "$d" "$(du -sb -- "$d" 2>/dev/null | cut -f1)"; done; [ -d "$L/dimensions" ] && find "$L/dimensions" -mindepth 2 -maxdepth 2 -type d -printf "dim\\t%P\\n"; for d in DIM-1 DIM1; do [ -d "$L/$d" ] && printf "dim\\tlegacy/%s\\n" "$d"; done; printf "total\\t%s\\n" "$(du -sb /data 2>/dev/null | cut -f1)"; true',
      [level],
      { timeoutMs: 120_000 },
    );
    const dirs: { name: string; bytes: number }[] = [];
    const dims: string[] = [];
    let total = 0;
    for (const l of r.stdout.toString('utf8').split('\n')) {
      const [k, a, b2] = l.split('\t');
      if (k === 'dir') dirs.push({ name: a, bytes: Number(b2) });
      else if (k === 'dim') dims.push(a);
      else if (k === 'total') total = Number(a);
    }
    let seed: string | undefined = props['level-seed'] || undefined;
    let gamerules: { name: string; value: string }[] = [];
    let rconError: string | undefined;
    if (running) {
      try {
        seed = /\[(-?\d+)\]/.exec(await this.rcon(id, 'seed', 5000))?.[1] ?? seed;
        gamerules = await this.gamerules(id);
      } catch (e: any) {
        rconError = e.message;
      }
    }
    return { level, levelType: props['level-type'], difficulty: props.difficulty, hardcore: props.hardcore, dirs, dimensions: dims, totalBytes: total, seed, gamerules, running, rconError };
  }

  private async gamerules(id: string) {
    const probe = parseGamerule(await this.rcon(id, 'gamerule keepInventory', 5000));
    const rules = probe !== undefined ? GAMERULES_CAMEL : [...new Set([...GAMERULES_CAMEL.map(snakeCase), ...GAMERULES_SNAKE_EXTRA])];
    const out: { name: string; value: string }[] = [];
    for (let i = 0; i < rules.length; i += 8) {
      const batch = rules.slice(i, i + 8);
      const vals = await Promise.all(batch.map((r) => this.rcon(id, `gamerule ${r}`, 5000).then(parseGamerule).catch(() => undefined)));
      batch.forEach((name, j) => vals[j] !== undefined && out.push({ name, value: vals[j]! }));
    }
    return out;
  }

  async setGamerule(id: string, rule: string, value: string, user: string) {
    if (!/^[a-zA-Z_:]{2,64}$/.test(rule) || !/^(true|false|-?\d{1,9}(\.\d+)?)$/.test(String(value))) throw new McError('Game rule values are true, false or a number.');
    const out = await this.rcon(id, `gamerule ${rule} ${value}`, 5000);
    this.d.audit(user, 'mc.gamerule', `minecraft/${id}`, true, { rule, value, output: out.slice(0, 200) });
    return { output: out };
  }

  // ---- Mods / plugins ----------------------------------------------------------------------------------

  async addons(id: string) {
    const r = await this.sh(id, 'for d in mods plugins; do [ -d "/data/$d" ] && find "/data/$d" -maxdepth 1 -type f -printf "$d\\t%s\\t%T@\\t%f\\n"; done; true', [], { maxBytes: 2 * 1024 * 1024 });
    const items = r.stdout
      .toString('utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [dir, size, mtime, ...rest] = l.split('\t');
        const file = rest.join('\t');
        return { dir, file, size: Number(size), mtime: Math.round(Number(mtime) * 1000), enabled: file.endsWith('.jar'), jar: /\.jar(\.disabled)?$/.test(file) };
      })
      .sort((a, b) => a.dir.localeCompare(b.dir) || a.file.localeCompare(b.file));
    return { mods: items.filter((x) => x.dir === 'mods'), plugins: items.filter((x) => x.dir === 'plugins') };
  }

  // Enable/disable by renaming foo.jar <-> foo.jar.disabled (applies on the next restart).
  async toggleAddon(id: string, dir: string, file: string, user: string) {
    if (!['mods', 'plugins'].includes(dir) || !/^[^/\0]+\.jar(\.disabled)?$/.test(file)) throw new McError('Bad file');
    const from = `/data/${dir}/${file}`;
    const to = file.endsWith('.disabled') ? from.slice(0, -'.disabled'.length) : `${from}.disabled`;
    const r = await this.sh(id, '[ -f "$1" ] && [ ! -e "$2" ] && mv -- "$1" "$2"', [from, to]);
    if (r.code !== 0) throw new McError('Could not rename the file (missing, or the other name exists).', 409);
    this.d.audit(user, 'mc.addon.toggle', `minecraft/${id}`, true, { from, to });
    return { file: to.split('/').pop(), enabled: to.endsWith('.jar') };
  }

  // ---- Performance --------------------------------------------------------------------------------------

  performance(id: string) {
    const dep = this.dep(id);
    const live = this.live.get(id);
    const st = this.status(dep);
    const c = mainContainer(dep);
    return { history: live?.history ?? [], tps: live?.tps, tpsSupported: live?.tpsCommand !== null, players: live?.players, current: st.pod ? this.d.podMetrics(this.ns, st.pod) : undefined, limits: c?.resources?.limits, requests: c?.resources?.requests, heap: readSpec(dep).memory };
  }

  // ---- Backups ----------------------------------------------------------------------------------------------

  private backupPvc() {
    return this.d.backupPvc ?? `${this.ns}-backup`;
  }

  private async ensureBackupPvc() {
    if (await this.exists('persistentvolumeclaims', this.backupPvc())) return;
    await this.apply('persistentvolumeclaims', {
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: { name: this.backupPvc(), namespace: this.ns, labels: { 'app.kubernetes.io/name': this.backupPvc(), 'app.kubernetes.io/component': 'backup', 'homelab.io/app': 'backups' } },
      spec: { storageClassName: 'nfs-bulk', accessModes: ['ReadWriteMany'], resources: { requests: { storage: '50Gi' } } },
    });
  }

  private jobFor(id: string, role: 'backup' | 'restore' | 'list', jobName: string, command: string[] | undefined, env: Record<string, string>, dataPvc: string | undefined, dataMount: string) {
    const lbl = { 'app.kubernetes.io/name': `mc-${id}-${role}`, 'homelab.io/app': 'minecraft', [LABEL_SERVER]: id, [LABEL_ROLE]: role };
    const mounts: any[] = [
      { name: 'backup', mountPath: '/backup' },
      { name: 'tmp', mountPath: '/tmp' },
    ];
    const vols: any[] = [
      { name: 'backup', persistentVolumeClaim: { claimName: this.backupPvc() } },
      { name: 'tmp', emptyDir: { sizeLimit: '1Gi' } },
    ];
    if (dataPvc) {
      mounts.push({ name: 'data', mountPath: dataMount });
      vols.push({ name: 'data', persistentVolumeClaim: { claimName: dataPvc } });
    }
    return {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: { name: jobName, namespace: this.ns, labels: lbl },
      spec: {
        backoffLimit: 0,
        activeDeadlineSeconds: role === 'list' ? 300 : 7200,
        ttlSecondsAfterFinished: role === 'list' ? 120 : 86400,
        template: {
          metadata: { labels: lbl },
          spec: {
            ...podPlacement(this.d.node),
            restartPolicy: 'Never',
            automountServiceAccountToken: false,
            enableServiceLinks: false,
            imagePullSecrets: [{ name: 'ghcr' }],
            securityContext: { ...POD_SECURITY, supplementalGroups: [1000] },
            containers: [
              {
                name: role,
                image: this.d.backupImage ?? 'ghcr.io/chevvyy/pvc-backup:0.1.3',
                ...(command ? { command } : {}),
                env: [...Object.entries(env).map(([name, value]) => ({ name, value })), { name: 'TMPDIR', value: '/tmp' }],
                resources: { requests: { cpu: '100m', memory: '64Mi' }, limits: { memory: '512Mi' } },
                securityContext: CONTAINER_SECURITY,
                volumeMounts: mounts,
              },
            ],
            volumes: vols,
          },
        },
      },
    };
  }

  private async runJob(job: any, timeoutMs: number): Promise<{ ok: boolean; logs: string }> {
    await this.d.k8s('POST', this.path('jobs'), { body: job });
    const start = this.d.now();
    let j: any;
    for (;;) {
      await this.sleep(3000);
      j = await this.d.k8s('GET', this.path('jobs', job.metadata.name));
      if ((j.status?.succeeded ?? 0) > 0 || (j.status?.failed ?? 0) > 0 || j.status?.conditions?.some((c: any) => (c.type === 'Failed' || c.type === 'Complete') && c.status === 'True')) break;
      if (this.d.now() - start > timeoutMs) throw new McError(`Job ${job.metadata.name} did not finish in time.`, 504);
    }
    const ok = (j.status?.succeeded ?? 0) > 0;
    let logs = '';
    try {
      const pods: any = await this.d.k8s('GET', this.path('pods'), { query: { labelSelector: `job-name=${job.metadata.name}` } });
      const pod = pods.items?.[0]?.metadata?.name;
      if (pod) logs = String(await this.d.k8s('GET', this.path('pods', pod, 'log'), { query: { tailLines: 200 } }));
    } catch {
      /* logs are best effort */
    }
    return { ok, logs };
  }

  private stamp() {
    return Math.floor(this.d.now() / 1000).toString(36);
  }

  backupState(id: string) {
    return { running: this.runs.get(id), last: this.lastRun.get(id), list: this.backupList.get(id), listing: this.listing.has(id) };
  }

  // Lists archives on the backup volume with a short-lived Job (the volume is not mounted anywhere
  // else). Non-blocking: returns the cached list and refreshes in the background when stale.
  backups(id: string, refresh = false) {
    this.dep(id);
    const cached = this.backupList.get(id);
    if ((refresh || !cached || this.d.now() - cached.at > 5 * 60_000) && !this.listing.has(id)) void this.refreshBackups(id);
    return this.backupState(id);
  }

  async refreshBackups(id: string) {
    this.listing.add(id);
    try {
      await this.ensureBackupPvc();
      const dir = `/backup/mc-${id}`;
      const job = this.jobFor(id, 'list', `mc-${id}-ls-${this.stamp()}`, ['sh', '-c', `mkdir -p "${dir}"; find "${dir}" -maxdepth 1 -name 'mc-${id}-*.tar.gz' -printf '%f\\t%s\\t%T@\\n'; true`], {}, undefined, '');
      const r = await this.runJob(job, 180_000);
      const items = r.logs
        .split('\n')
        .map((l) => l.split('\t'))
        .filter((p) => p.length === 3 && BACKUP_FILE(id).test(p[0]))
        .map(([file, size, t]) => ({ file, size: Number(size), at: Math.round(Number(t) * 1000) }))
        .sort((a, b) => b.at - a.at);
      this.backupList.set(id, { at: this.d.now(), items, error: r.ok ? undefined : 'listing job failed' });
    } catch (e: any) {
      this.backupList.set(id, { at: this.d.now(), items: this.backupList.get(id)?.items ?? [], error: e.message });
    } finally {
      this.listing.delete(id);
    }
  }

  // save-off + save-all flush -> backup Job (tar of /data to <ns>-backup/mc-<id>/) -> save-on.
  // Returns at once; progress via backupState(). save-on is recorded in settings so a controller
  // restart mid-backup still turns saving back on (see recoverSaves).
  startBackup(id: string, user: string) {
    const dep = this.dep(id);
    if (this.runs.get(id)) throw new McError('A backup or restore is already running for this server.', 409);
    const pvc = dep.spec?.template?.spec?.volumes?.find((v: any) => v.persistentVolumeClaim)?.persistentVolumeClaim?.claimName ?? names(id).pvc;
    const run: JobRun = { kind: 'backup', step: 'preparing', startedAt: this.d.now() };
    this.runs.set(id, run);
    const p = (async () => {
      const running = this.status(dep).state === 'running';
      let savesOff = false;
      try {
        await this.ensureBackupPvc();
        if (running) {
          run.step = 'pausing world saves (save-off, save-all flush)';
          this.d.setSetting(`mc.saveoff.${id}`, String(this.d.now()));
          savesOff = true;
          await this.rcon(id, 'save-off', 10_000);
          await this.rcon(id, 'save-all flush', 120_000);
        }
        run.step = 'archiving /data';
        const job = this.jobFor(id, 'backup', `mc-${id}-bk-${this.stamp()}`, undefined, { SRC: '/src', DEST: `/backup/mc-${id}`, NAME: `mc-${id}`, KEEP: '10', EXCLUDE: './logs ./crash-reports ./.cache ./cache' }, pvc, '/src');
        run.job = job.metadata.name;
        const r = await this.runJob(job, 2 * 3600_000);
        const wrote = /wrote (\S+) \(([^,]+),/.exec(r.logs);
        if (!r.ok) throw new McError(`Backup job failed: ${r.logs.split('\n').filter(Boolean).slice(-3).join(' | ') || 'see the Job logs'}`, 502);
        this.finish(id, 'backup', true, wrote ? `Backup written: ${wrote[1].split('/').pop()} (${wrote[2]})` : 'Backup finished', user);
      } catch (e: any) {
        this.finish(id, 'backup', false, `Backup failed: ${e.message}`, user);
      } finally {
        if (savesOff) {
          try {
            await this.rcon(id, 'save-on', 10_000);
            this.d.setSetting(`mc.saveoff.${id}`, null);
          } catch {
            /* recoverSaves retries */
          }
        }
        this.runs.delete(id);
        void this.refreshBackups(id);
      }
    })();
    this.pending = p;
    return { started: true };
  }

  pending?: Promise<void>;

  restore(id: string, file: string, user: string) {
    const dep = this.dep(id);
    if (!BACKUP_FILE(id).test(file)) throw new McError('Pick one of this server\'s backups.', 422);
    if (this.runs.get(id)) throw new McError('A backup or restore is already running for this server.', 409);
    if (this.status(dep).state !== 'stopped' || this.serverPods(dep).length) throw new McError('Stop the server first; a restore replaces the whole world volume.', 409);
    const pvc = dep.spec?.template?.spec?.volumes?.find((v: any) => v.persistentVolumeClaim)?.persistentVolumeClaim?.claimName ?? names(id).pvc;
    const run: JobRun = { kind: 'restore', step: 'preparing', startedAt: this.d.now() };
    this.runs.set(id, run);
    const p = (async () => {
      try {
        if (this.filesPod(id)) await this.del('pods', names(id).files);
        run.step = `restoring ${file}`;
        const job = this.jobFor(id, 'restore', `mc-${id}-rs-${this.stamp()}`, ['sh', '-c', 'set -e; find /restore -mindepth 1 -maxdepth 1 -exec rm -rf {} +; restore.sh "$ARCHIVE" /restore'], { ARCHIVE: `/backup/mc-${id}/${file}` }, pvc, '/restore');
        run.job = job.metadata.name;
        const r = await this.runJob(job, 2 * 3600_000);
        if (!r.ok) throw new McError(`Restore job failed: ${r.logs.split('\n').filter(Boolean).slice(-3).join(' | ') || 'see the Job logs'}`, 502);
        this.finish(id, 'restore', true, `Restored ${file}. Start the server to play it.`, user);
      } catch (e: any) {
        this.finish(id, 'restore', false, `Restore failed: ${e.message}`, user);
      } finally {
        this.runs.delete(id);
      }
    })();
    this.pending = p;
    return { started: true };
  }

  private finish(id: string, kind: string, ok: boolean, message: string, user: string) {
    this.lastRun.set(id, { kind, ok, message, at: this.d.now() });
    this.d.audit(user, `mc.${kind}.done`, `minecraft/${id}`, ok, message);
  }

  // After a controller restart: any server left with saving paused gets save-on.
  async recoverSaves() {
    for (const dep of this.deployments()) {
      const id = this.idOf(dep);
      if (!this.d.getSetting(`mc.saveoff.${id}`) || this.runs.get(id)) continue;
      try {
        await this.rcon(id, 'save-on', 5000);
        this.d.setSetting(`mc.saveoff.${id}`, null);
        this.d.audit('system', 'mc.save-on.recovered', `minecraft/${id}`, true);
      } catch {
        /* server not running: nothing to recover until it is (itzg starts with saving on anyway) */
        if (this.status(dep).state === 'stopped') this.d.setSetting(`mc.saveoff.${id}`, null);
      }
    }
  }

  // ---- Tunnels ------------------------------------------------------------------------------------------

  async tunnels() {
    const ps = await this.d.playit.state();
    const servers = this.deployments().map((dep) => {
      const id = this.idOf(dep);
      return { id, clusterIP: this.service(id)?.spec?.clusterIP, tunnel: this.tunnelFor(id, readSpec(dep), ps) };
    });
    return { ...ps, servers };
  }

  async createTunnel(id: string, user: string) {
    const dep = this.dep(id);
    const ip = this.service(id)?.spec?.clusterIP;
    if (!ip || ip === 'None') throw new McError(`Service ${names(id).service} has no ClusterIP yet.`, 409);
    const ps = await this.d.playit.state(0);
    const existing = this.tunnelFor(id, readSpec(dep), ps);
    if (existing?.live && existing.id) {
      await this.setTunnelAnnotation(dep, { provider: 'playit', id: existing.id, address: existing.address });
      this.d.audit(user, 'mc.tunnel.link', `minecraft/${id}`, true, existing.address);
      return { linked: true, address: existing.address };
    }
    const r = await this.d.playit.create(`mc-${id}`, ip, 25565);
    if ('manual' in r) {
      this.d.audit(user, 'mc.tunnel.create', `minecraft/${id}`, false, `manual: ${r.reason}`);
      return r;
    }
    // The address is assigned asynchronously; poll the agent's run data briefly.
    let address = '';
    for (let i = 0; i < 10 && !address; i++) {
      const st = await this.d.playit.state(0);
      address = st.tunnels.find((t) => t.id === r.id)?.address ?? '';
      if (!address) await this.sleep(2000);
    }
    await this.setTunnelAnnotation(this.dep(id), { provider: 'playit', id: r.id, address });
    this.d.audit(user, 'mc.tunnel.create', `minecraft/${id}`, true, address || r.id);
    return { created: true, id: r.id, address };
  }

  async retargetTunnel(id: string, user: string) {
    const dep = this.dep(id);
    const ip = this.service(id)?.spec?.clusterIP;
    const t = this.tunnelFor(id, readSpec(dep), await this.d.playit.state(0));
    if (!t?.id || !ip) throw new McError('No tunnel linked to this server.', 404);
    await this.d.playit.retarget(t.id, ip, 25565);
    this.d.audit(user, 'mc.tunnel.retarget', `minecraft/${id}`, true, ip);
    return { ok: true };
  }

  async removeTunnel(id: string, remote: boolean, user: string) {
    const dep = this.dep(id);
    const t = this.tunnelFor(id, readSpec(dep), await this.d.playit.state(0).catch(() => undefined));
    if (remote && t?.id && t.live) await this.d.playit.remove(t.id);
    if (readSpec(dep).tunnel) await this.setTunnelAnnotation(dep, null);
    this.d.audit(user, 'mc.tunnel.remove', `minecraft/${id}`, true, { remote, address: t?.address });
    return { ok: true };
  }

  // ---- Monitor -------------------------------------------------------------------------------------------

  start(intervalMs = 20_000) {
    void this.recoverSaves();
    this.timer = setInterval(() => void this.sample().catch(() => undefined), intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  // Every tick: state transitions (recorded in the audit log), players; every 3rd tick TPS;
  // a history sample once a minute.
  async sample() {
    this.tick++;
    const now = this.d.now();
    for (const dep of this.deployments()) {
      const id = this.idOf(dep);
      const live = this.live.get(id) ?? { history: [] };
      this.live.set(id, live);
      const st = this.status(dep);
      if (live.lastState && live.lastState !== st.state) this.d.audit('system', 'mc.state', `minecraft/${id}`, st.state !== 'crashed', `${live.lastState} → ${st.state}: ${st.detail}`);
      live.lastState = st.state;
      if (st.state !== 'running') {
        live.players = undefined;
        continue;
      }
      try {
        const p = parseList(await this.rcon(id, 'list', 5000));
        if (p) live.players = { online: p.online, max: p.max, names: p.players, at: now };
      } catch {
        /* console not reachable this tick */
      }
      if (this.tick % 3 === 1 && live.tpsCommand !== null) {
        const cands = live.tpsCommand ? [live.tpsCommand] : tpsCommands(readSpec(dep));
        let found = false;
        for (const cmd of cands) {
          try {
            const t = parseTps(await this.rcon(id, cmd, 8000));
            if (t) {
              live.tps = { ...t, at: now, command: cmd };
              live.tpsCommand = cmd;
              found = true;
              break;
            }
          } catch {
            /* try the next */
          }
        }
        if (!found && !live.tpsCommand) live.tpsCommand = null;
      }
      const last = live.history[live.history.length - 1];
      if (!last || now - last.t >= 55_000) {
        const m = st.pod ? this.d.podMetrics(this.ns, st.pod) : undefined;
        live.history.push({ t: now, cpu: m?.cpu, memory: m?.memory, players: live.players?.online, tps: live.tps && now - live.tps.at < 120_000 ? live.tps.tps : undefined, mspt: live.tps?.mspt });
        if (live.history.length > HISTORY_MAX) live.history.splice(0, live.history.length - HISTORY_MAX);
      }
    }
  }
}

function decodeText(b: Buffer): string | undefined {
  if (b.includes(0)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    return undefined;
  }
}

export { SpecError, specEnv, memoryResources };
