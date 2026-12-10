// Minecraft servers: the object contract (homelab-ops platform/minecraft/CONTRACT.md) as code.
// Pure functions only (no cluster access) so they can be unit-tested: spec validation, status,
// rendering the four objects of a server, and the env patch used to edit an existing one.

export const MC_TYPES = ['VANILLA', 'PAPER', 'FABRIC', 'FORGE', 'NEOFORGE', 'QUILT', 'MODRINTH', 'AUTO_CURSEFORGE', 'CUSTOM'] as const;
export type McType = (typeof MC_TYPES)[number];
export const JAVA_VERSIONS = [17, 21, 25] as const;
export type JavaVersion = (typeof JAVA_VERSIONS)[number];

export interface McSpec {
  displayName: string;
  type: McType;
  version: string;
  loaderVersion?: string;
  // source "modrinth" (ref = project slug, versionId = Modrinth version id) or "curseforge"
  // (ref = slug, fileId = CurseForge file id). versionId/fileId/title are optional additions.
  modpack?: { source: 'modrinth' | 'curseforge' | string; ref: string; versionId?: string; fileId?: string; title?: string };
  memory: string; // heap, e.g. "10G"
  java: JavaVersion;
  tunnel?: { provider: 'playit'; id: string; address: string };
  migratedFrom?: string;
  customServer?: string; // TYPE=CUSTOM: CUSTOM_SERVER (e.g. /data/fabric-server-launch.jar)
}

export const ANN_SPEC = 'homelab.io/mc-spec';
export const LABEL_SERVER = 'homelab.io/mc-server';
export const LABEL_ROLE = 'homelab.io/mc-role';
export const RESERVED_IDS = ['tunnels', 'versions', 'loaders', 'java', 'modrinth', 'curseforge', 'uploads'];
export const ID_RE = /^[a-z0-9]([a-z0-9-]{0,18}[a-z0-9])?$/;

export function names(id: string) {
  return { deployment: `mc-${id}`, service: `mc-${id}`, pvc: `mc-${id}-data`, secret: `mc-${id}-rcon`, files: `mc-${id}-files` };
}

export function labels(id: string): Record<string, string> {
  return { 'app.kubernetes.io/name': `mc-${id}`, 'homelab.io/app': 'minecraft', [LABEL_SERVER]: id };
}

// itzg images per Java version, pinned by digest (homelab-ops platform/minecraft/images.txt).
export const DEFAULT_IMAGES: Record<JavaVersion, string> = {
  17: 'itzg/minecraft-server:2026.12.0-java17@sha256:149b8b187ebadb84fee4a53b973a6564bb1d87e678448a4adc547ad2de96d6b2',
  21: 'itzg/minecraft-server:2026.12.0-java21@sha256:b3f2444c7103216e6786d4bc4803881263e56a6820e2177db903fd2d7425a456',
  25: 'itzg/minecraft-server:2026.12.0-java25@sha256:a24eddcd8030a3d1debf24ab0a569203838481abf77bcf8225c9ee4254b066b1',
};

export class SpecError extends Error {
  status = 422;
}

// "10G" / "10240M" -> bytes. The JVM (and itzg's MEMORY) reads G/M as binary units.
export function heapBytes(mem: string): number {
  const m = /^(\d+(?:\.\d+)?)([MG])$/i.exec(mem.trim());
  if (!m) throw new SpecError(`Memory "${mem}" must look like 4G or 2048M.`);
  return Number(m[1]) * (m[2].toUpperCase() === 'G' ? 2 ** 30 : 2 ** 20);
}

// requests.memory = heap; limits.memory = heap * 1.3 rounded up to whole Gi (contract).
export function memoryResources(mem: string): { request: string; limit: string } {
  const b = heapBytes(mem);
  const mi = Math.ceil(b / 2 ** 20);
  return { request: `${mi}Mi`, limit: `${Math.ceil((b * 1.3) / 2 ** 30)}Gi` };
}

// Java to suggest for a Minecraft version: the Mojang manifest's javaVersion.majorVersion when
// known, otherwise by version number. Maps onto the images we have (17/21/25).
export function suggestJava(mcVersion: string, mojangMajor?: number): JavaVersion {
  if (mojangMajor) return mojangMajor <= 17 ? 17 : mojangMajor <= 21 ? 21 : 25;
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(mcVersion);
  if (!m) return 21;
  const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
  if (a >= 26) return 25; // year-based versions (26.x) need Java 25
  if (a === 1 && (b > 20 || (b === 20 && c >= 5))) return 21;
  return 17;
}

export interface CreateInput {
  id: string;
  displayName?: string;
  type: McType;
  version?: string;
  loaderVersion?: string;
  modpack?: McSpec['modpack'];
  memory: string;
  java: number;
  diskGi?: number;
  settings?: Record<string, string | number | boolean>;
  start?: boolean;
  storageClass?: string;
  customServer?: string;
  // From the drag-and-drop flow: the archive already sits in /data/.modpacks on the draft volume.
  upload?: { file: string; prefix: string; kind: 'mrpack' | 'serverpack' };
}

// Wizard settings -> itzg env names. Only these are accepted from the UI.
export const SETTING_ENV: Record<string, string> = {
  motd: 'MOTD',
  difficulty: 'DIFFICULTY',
  mode: 'MODE',
  maxPlayers: 'MAX_PLAYERS',
  viewDistance: 'VIEW_DISTANCE',
  onlineMode: 'ONLINE_MODE',
  whitelist: 'ENABLE_WHITELIST',
  pvp: 'PVP',
  seed: 'SEED',
  levelType: 'LEVEL_TYPE',
  allowFlight: 'ALLOW_FLIGHT',
  hardcore: 'HARDCORE',
  spawnProtection: 'SPAWN_PROTECTION',
};

const LOADER_ENV: Partial<Record<McType, string>> = {
  FABRIC: 'FABRIC_LOADER_VERSION',
  QUILT: 'QUILT_LOADER_VERSION',
  FORGE: 'FORGE_VERSION',
  NEOFORGE: 'NEOFORGE_VERSION',
};

// Env keys rendered from the spec. When the spec changes, these are set or removed; every other
// env var on the container (including ones the main session added by hand) is left alone.
export const SPEC_ENV_KEYS = ['TYPE', 'VERSION', 'MEMORY', ...Object.values(LOADER_ENV), 'MODRINTH_MODPACK', 'MODRINTH_VERSION', 'CF_SLUG', 'CF_FILE_ID', 'CUSTOM_SERVER'] as string[];

export function validateCreate(input: CreateInput): McSpec {
  const id = String(input.id ?? '').trim();
  if (RESERVED_IDS.includes(id)) throw new SpecError(`"${id}" is reserved; pick another id.`);
  if (!ID_RE.test(id)) throw new SpecError('Server id: 1-20 lowercase letters, digits or dashes, starting and ending with a letter or digit.');
  const uploaded = input.modpack?.source === 'upload';
  if (!MC_TYPES.includes(input.type) || (input.type === 'CUSTOM' && !(uploaded && input.customServer))) throw new SpecError(`Unsupported server type "${input.type}".`);
  const java = Number(input.java) as JavaVersion;
  if (!JAVA_VERSIONS.includes(java)) throw new SpecError('Java must be 17, 21 or 25.');
  heapBytes(input.memory);
  if (heapBytes(input.memory) < 512 * 2 ** 20) throw new SpecError('Give the server at least 512M of heap.');
  if (Number(memoryResources(input.memory).limit.replace('Gi', '')) > 16) throw new SpecError('Heap above 12G does not fit the namespace limit (16Gi per container, limit = heap x 1.3).');
  const spec: McSpec = { displayName: (input.displayName ?? '').trim() || id, type: input.type, version: (input.version ?? '').trim() || 'LATEST', memory: input.memory.trim().toUpperCase(), java };
  if (LOADER_ENV[input.type] && input.loaderVersion) spec.loaderVersion = input.loaderVersion.trim();
  if (input.type === 'CUSTOM') {
    if (!/^\/data\/[\w./-]+\.jar$/.test(input.customServer ?? '')) throw new SpecError('The launcher jar must be a .jar under /data.');
    spec.customServer = input.customServer;
  }
  if (uploaded) {
    const mp = input.modpack!;
    if (!/^\/data\/\.modpacks\/[\w.-]+\.(zip|mrpack)$/i.test(mp.ref)) throw new SpecError('Bad uploaded pack path.');
    spec.modpack = { source: 'upload', ref: mp.ref };
    if (mp.title) spec.modpack.title = String(mp.title).slice(0, 120);
  } else if (input.type === 'MODRINTH' || input.type === 'AUTO_CURSEFORGE') {
    const mp = input.modpack;
    if (!mp?.ref) throw new SpecError('Pick a modpack.');
    spec.modpack = { source: input.type === 'MODRINTH' ? 'modrinth' : 'curseforge', ref: mp.ref };
    if (mp.versionId) spec.modpack.versionId = mp.versionId;
    if (mp.fileId) spec.modpack.fileId = String(mp.fileId);
    if (mp.title) spec.modpack.title = mp.title;
  }
  if (!/^[\w.+-]{1,64}$/.test(spec.version)) throw new SpecError(`Version "${spec.version}" looks wrong.`);
  if (spec.loaderVersion && !/^[\w.+-]{1,64}$/.test(spec.loaderVersion)) throw new SpecError(`Loader version "${spec.loaderVersion}" looks wrong.`);
  return spec;
}

export function specEnv(spec: McSpec): Record<string, string> {
  const env: Record<string, string> = { TYPE: spec.type, MEMORY: spec.memory };
  if (spec.type === 'CUSTOM') {
    if (spec.customServer) env.CUSTOM_SERVER = spec.customServer;
    return env;
  }
  if (spec.type !== 'MODRINTH' && spec.type !== 'AUTO_CURSEFORGE') env.VERSION = spec.version;
  const loader = LOADER_ENV[spec.type];
  if (loader && spec.loaderVersion) env[loader] = spec.loaderVersion;
  if (spec.type === 'MODRINTH' && spec.modpack) {
    env.MODRINTH_MODPACK = spec.modpack.ref;
    if (spec.modpack.versionId) env.MODRINTH_VERSION = spec.modpack.versionId;
  }
  if (spec.type === 'AUTO_CURSEFORGE' && spec.modpack) {
    env.CF_SLUG = spec.modpack.ref;
    if (spec.modpack.fileId) env.CF_FILE_ID = spec.modpack.fileId;
  }
  return env;
}

export interface RenderOptions {
  namespace: string;
  images?: Record<number, string>;
  node?: string;
  storageClass?: string;
  diskGi?: number;
  settings?: Record<string, string | number | boolean>;
  replicas?: number;
}

export function podPlacement(node = 'home') {
  return {
    nodeSelector: { 'kubernetes.io/hostname': node },
    tolerations: [{ key: 'gpu', operator: 'Equal', value: 'nvidia', effect: 'NoSchedule' }],
  };
}

export const POD_SECURITY = { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, seccompProfile: { type: 'RuntimeDefault' } };
export const CONTAINER_SECURITY = { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } };

export function imageFor(java: number, images: Record<number, string> = DEFAULT_IMAGES): string {
  const img = images[java];
  if (!img) throw new SpecError(`No image for Java ${java}.`);
  return img;
}

// The four objects of a new server, in apply order (PVC, Secret is created separately so the
// password never passes through here, Deployment, Service).
export function renderServer(id: string, spec: McSpec, o: RenderOptions) {
  const n = names(id);
  const l = labels(id);
  const common = { ...l, 'homelab.io/managed': 'true', 'app.kubernetes.io/part-of': o.namespace };
  const mem = memoryResources(spec.memory);
  const env: { name: string; value?: string; valueFrom?: unknown }[] = [
    { name: 'EULA', value: 'TRUE' },
    ...Object.entries(specEnv(spec)).map(([name, value]) => ({ name, value })),
    { name: 'RCON_PASSWORD', valueFrom: { secretKeyRef: { name: n.secret, key: 'password' } } },
    { name: 'ENABLE_RCON', value: 'true' },
    { name: 'CREATE_CONSOLE_IN_PIPE', value: 'true' },
    // New servers: the env below seeds server.properties on first start only; afterwards the
    // file (edited from the Settings tab) is the source of truth, same as migrated servers.
    { name: 'OVERRIDE_SERVER_PROPERTIES', value: 'false' },
    { name: 'USE_AIKAR_FLAGS', value: 'true' },
    { name: 'TZ', value: 'America/Boise' },
  ];
  if (spec.type === 'AUTO_CURSEFORGE') env.push({ name: 'CF_API_KEY', valueFrom: { secretKeyRef: { name: 'curseforge-api', key: 'apiKey' } } });
  for (const [k, v] of Object.entries(o.settings ?? {})) {
    const envName = SETTING_ENV[k];
    if (!envName || v === '' || v === undefined || v === null) continue;
    env.push({ name: envName, value: String(v) });
  }
  const pvc = {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: { name: n.pvc, namespace: o.namespace, labels: common },
    spec: { storageClassName: o.storageClass ?? 'local-path', accessModes: ['ReadWriteOnce'], resources: { requests: { storage: `${o.diskGi ?? 10}Gi` } } },
  };
  const probe = (period: number, failure: number) => ({ exec: { command: ['mc-health'] }, periodSeconds: period, failureThreshold: failure, timeoutSeconds: 10 });
  const deployment = {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name: n.deployment, namespace: o.namespace, labels: common, annotations: { [ANN_SPEC]: JSON.stringify(spec) } },
    spec: {
      replicas: o.replicas ?? 0,
      strategy: { type: 'Recreate' },
      selector: { matchLabels: { 'app.kubernetes.io/name': n.deployment } },
      template: {
        metadata: { labels: common },
        spec: {
          ...podPlacement(o.node),
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          terminationGracePeriodSeconds: 60,
          securityContext: POD_SECURITY,
          containers: [
            {
              name: 'mc',
              image: imageFor(spec.java, o.images),
              env,
              ports: [
                { name: 'game', containerPort: 25565, protocol: 'TCP' },
                { name: 'rcon', containerPort: 25575, protocol: 'TCP' },
              ],
              // limits.cpu is required: the namespace LimitRange would otherwise inject 500m < request.
              resources: { requests: { cpu: '1', memory: mem.request }, limits: { cpu: '8', memory: mem.limit } },
              securityContext: CONTAINER_SECURITY,
              startupProbe: probe(10, 180),
              readinessProbe: probe(30, 3),
              livenessProbe: probe(30, 5),
              volumeMounts: [
                { name: 'data', mountPath: '/data' },
                { name: 'tmp', mountPath: '/tmp' },
              ],
            },
          ],
          volumes: [
            { name: 'data', persistentVolumeClaim: { claimName: n.pvc } },
            { name: 'tmp', emptyDir: {} },
          ],
        },
      },
    },
  };
  const service = {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name: n.service, namespace: o.namespace, labels: common },
    spec: {
      type: 'ClusterIP',
      selector: { 'app.kubernetes.io/name': n.deployment },
      ports: [
        { name: 'game', port: 25565, targetPort: 25565, protocol: 'TCP' },
        { name: 'rcon', port: 25575, targetPort: 25575, protocol: 'TCP' },
      ],
    },
  };
  return { pvc, deployment, service };
}

// Strategic-merge patch that moves an existing Deployment (possibly created by hand) to a new
// spec: annotation, spec-derived env (set or `$patch: delete`), image and memory. Other env vars,
// probes, volumes etc. are untouched.
// `current` = the container's actual plain env values (a hand-made Deployment may differ from its
// annotation); only keys the old spec rendered are ever removed.
export function specPatch(oldSpec: McSpec, next: McSpec, container: string, images: Record<number, string> = DEFAULT_IMAGES, current?: Record<string, string>) {
  const want = specEnv(next);
  const had = specEnv(oldSpec);
  const actual = current ?? had;
  const env: any[] = [];
  for (const [name, value] of Object.entries(want)) if (actual[name] !== value) env.push({ name, value });
  for (const name of Object.keys(had)) if (!(name in want) && name in actual) env.push({ name, $patch: 'delete' });
  const c: any = { name: container };
  if (env.length) c.env = env;
  if (oldSpec.java !== next.java) c.image = imageFor(next.java, images);
  if (oldSpec.memory !== next.memory) {
    const mem = memoryResources(next.memory);
    c.resources = { requests: { memory: mem.request }, limits: { memory: mem.limit } };
  }
  const patch: any = { metadata: { annotations: { [ANN_SPEC]: JSON.stringify(next) } } };
  if (Object.keys(c).length > 1) patch.spec = { template: { spec: { containers: [c] } } };
  return patch;
}

// Spec of an existing Deployment: the annotation (source of truth), else derived from env so a
// hand-made Deployment without the annotation still shows something sensible.
export function readSpec(dep: any): McSpec {
  const raw = dep?.metadata?.annotations?.[ANN_SPEC];
  const c = mainContainer(dep);
  const envMap = Object.fromEntries((c?.env ?? []).filter((e: any) => e.value !== undefined).map((e: any) => [e.name, String(e.value)]));
  let parsed: Partial<McSpec> = {};
  if (raw) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      /* fall through to env */
    }
  }
  const imgJava = /java(\d+)/.exec(c?.image ?? '')?.[1];
  const type = (parsed.type ?? envMap.TYPE ?? 'VANILLA').toUpperCase() as McType;
  const loaderKey = LOADER_ENV[type];
  return {
    displayName: parsed.displayName ?? dep?.metadata?.name?.replace(/^mc-/, '') ?? '',
    type: MC_TYPES.includes(type) ? type : 'CUSTOM',
    version: parsed.version ?? envMap.VERSION ?? 'LATEST',
    loaderVersion: parsed.loaderVersion ?? (loaderKey ? envMap[loaderKey] : undefined),
    modpack: parsed.modpack ?? (envMap.MODRINTH_MODPACK ? { source: 'modrinth', ref: envMap.MODRINTH_MODPACK, versionId: envMap.MODRINTH_VERSION } : envMap.CF_SLUG ? { source: 'curseforge', ref: envMap.CF_SLUG, fileId: envMap.CF_FILE_ID } : undefined),
    memory: parsed.memory ?? envMap.MEMORY ?? '1G',
    java: (parsed.java ?? (imgJava ? Number(imgJava) : 21)) as JavaVersion,
    tunnel: parsed.tunnel,
    migratedFrom: parsed.migratedFrom,
    customServer: parsed.customServer ?? envMap.CUSTOM_SERVER,
  };
}

export function mainContainer(dep: any): any {
  const cs: any[] = dep?.spec?.template?.spec?.containers ?? [];
  return cs.find((c) => c.name === 'mc') ?? cs[0];
}

export function envValue(dep: any, name: string): string | undefined {
  return mainContainer(dep)?.env?.find((e: any) => e.name === name)?.value;
}

// True when itzg rewrites server.properties from env on every start (file edits to those keys
// would be lost). SKIP_SERVER_PROPERTIES=true or OVERRIDE_SERVER_PROPERTIES=false keep the file.
export function propertiesFromEnv(dep: any): boolean {
  return envValue(dep, 'SKIP_SERVER_PROPERTIES') !== 'true' && envValue(dep, 'OVERRIDE_SERVER_PROPERTIES') !== 'false';
}

// ---- Status ---------------------------------------------------------------------------------

export type McState = 'stopped' | 'starting' | 'running' | 'crashed' | 'stopping' | 'unknown';

export interface McStatus {
  state: McState;
  detail: string;
  pod?: string;
  ready: boolean;
  restarts: number;
  startedAt?: string;
  node?: string;
}

// From replicas + pod phase + probes. `pods` are the server's own pods (label app.kubernetes.io/name
// = mc-<id>), `rsProblem` a ReplicaSet FailedCreate message (e.g. quota exceeded) if any.
export function serverStatus(dep: any, pods: any[], rsProblem?: string): McStatus {
  const want = dep?.spec?.replicas ?? 0;
  const live = pods.filter((p) => !['Succeeded', 'Failed'].includes(p.status?.phase) || p.metadata?.deletionTimestamp);
  const pod = live.find((p) => !p.metadata?.deletionTimestamp) ?? live[0];
  const restarts = pod ? (pod.status?.containerStatuses ?? []).reduce((n: number, c: any) => n + (c.restartCount ?? 0), 0) : 0;
  const base = { pod: pod?.metadata?.name, restarts, node: pod?.spec?.nodeName, ready: false };
  if (want === 0) {
    if (live.length) return { ...base, state: 'stopping', detail: 'Saving the world and shutting down' };
    return { ...base, state: 'stopped', detail: 'Stopped' };
  }
  if (!pod) return { ...base, state: rsProblem ? 'crashed' : 'starting', detail: rsProblem ?? 'Creating the pod' };
  if (pod.metadata?.deletionTimestamp) return { ...base, state: 'starting', detail: 'Restarting (old pod shutting down)' };
  const cs = (pod.status?.containerStatuses ?? []).find((c: any) => c.name === 'mc') ?? pod.status?.containerStatuses?.[0];
  const waiting = cs?.state?.waiting;
  const lastTerm = cs?.lastState?.terminated;
  if (waiting && ['CrashLoopBackOff', 'ImagePullBackOff', 'ErrImagePull', 'CreateContainerConfigError', 'InvalidImageName', 'RunContainerError'].includes(waiting.reason)) {
    const why = lastTerm?.reason === 'OOMKilled' ? 'Ran out of memory (OOMKilled): raise the heap/limit' : lastTerm ? `Exited with code ${lastTerm.exitCode}${lastTerm.reason ? ` (${lastTerm.reason})` : ''}` : waiting.message ?? '';
    return { ...base, state: 'crashed', detail: `${waiting.reason}${why ? `: ${why}` : ''}` };
  }
  if (pod.status?.phase === 'Pending') {
    const sched = (pod.status?.conditions ?? []).find((c: any) => c.type === 'PodScheduled' && c.status === 'False');
    return { ...base, state: 'starting', detail: sched?.message ? `Waiting to be scheduled: ${sched.message}` : waiting?.reason ?? 'Pulling the image / mounting the world' };
  }
  if (cs?.state?.running) {
    const startedAt = cs.state.running.startedAt;
    if (cs.ready) return { ...base, ready: true, startedAt, state: 'running', detail: restarts ? `Running (${restarts} restart${restarts === 1 ? '' : 's'})` : 'Running' };
    if (cs.started === false || cs.started === undefined) return { ...base, startedAt, state: 'starting', detail: lastTerm?.reason === 'OOMKilled' ? 'Starting again after running out of memory' : 'Starting: downloading/installing and generating the world' };
    return { ...base, startedAt, state: 'crashed', detail: 'Not responding to health checks' };
  }
  if (cs?.state?.terminated) return { ...base, state: 'crashed', detail: `Exited with code ${cs.state.terminated.exitCode}${cs.state.terminated.reason ? ` (${cs.state.terminated.reason})` : ''}` };
  return { ...base, state: 'starting', detail: waiting?.reason ?? pod.status?.phase ?? 'Starting' };
}

// ---- RCON output parsing ----------------------------------------------------------------------

export function stripColors(s: string): string {
  return s.replace(/§[0-9a-fk-orx]/gi, '');
}

export function parseList(out: string): { online: number; max: number; players: string[] } | undefined {
  const s = stripColors(out).trim();
  const m = /There are (\d+)\s*(?:of a max(?: of)?|\/)\s*(\d+) players online:?\s*([\s\S]*)$/i.exec(s);
  if (!m) return undefined;
  const players = m[3].split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
  return { online: Number(m[1]), max: Number(m[2]), players };
}

export function tpsCommands(spec: McSpec): string[] {
  switch (spec.type) {
    case 'PAPER':
      return ['tps'];
    case 'NEOFORGE':
      return ['neoforge tps'];
    case 'FORGE':
      return ['forge tps'];
    case 'MODRINTH':
    case 'AUTO_CURSEFORGE':
    case 'CUSTOM':
      return ['neoforge tps', 'forge tps', 'tps', 'tick query'];
    default:
      return ['tick query'];
  }
}

export function parseTps(out: string): { tps: number; mspt?: number } | undefined {
  const s = stripColors(out);
  // Paper: "TPS from last 1m, 5m, 15m: 20.0, 19.98, 20.0" (may prefix with *)
  let m = /TPS from last[^:]*:\s*\*?([\d.]+)/i.exec(s);
  if (m) {
    const mspt = /([\d.]+)\s*ms/i.exec(s.slice(m.index + m[0].length));
    return { tps: Math.min(20, Number(m[1])), mspt: mspt ? Number(mspt[1]) : undefined };
  }
  // NeoForge/Forge: "Overall: Mean tick time: 1.234 ms. Mean TPS: 20.000" or "Overall: 20.000 TPS (1.234 ms/tick)"
  const overall = s.split('\n').find((l) => /overall/i.test(l));
  if (overall) {
    const tps = /TPS:?\s*([\d.]+)/i.exec(overall) ?? /([\d.]+)\s*TPS/i.exec(overall);
    const ms = /([\d.]+)\s*ms/i.exec(overall);
    if (tps) return { tps: Number(tps[1]), mspt: ms ? Number(ms[1]) : undefined };
  }
  // Vanilla 1.20.3+: "Average time per tick: 1.2ms (Target: 50.0ms)"; target rate "Target tick rate: 20.0 per second."
  m = /Average time per tick:\s*([\d.]+)\s*ms/i.exec(s);
  if (m) {
    const rate = Number(/Target tick rate:\s*([\d.]+)/i.exec(s)?.[1] ?? 20);
    const mspt = Number(m[1]);
    return { tps: Math.min(rate, mspt > 0 ? 1000 / mspt : rate), mspt };
  }
  return undefined;
}

export function parseGamerule(out: string): string | undefined {
  const m = /is currently set to:?\s*(\S+)/i.exec(stripColors(out));
  return m?.[1];
}

// Game rule names: 1.21.11+ / 26.x use snake_case ids, older versions camelCase.
export const GAMERULES_CAMEL = ['announceAdvancements', 'commandBlockOutput', 'disableElytraMovementCheck', 'disableRaids', 'doDaylightCycle', 'doEntityDrops', 'doFireTick', 'doImmediateRespawn', 'doInsomnia', 'doLimitedCrafting', 'doMobLoot', 'doMobSpawning', 'doPatrolSpawning', 'doTileDrops', 'doTraderSpawning', 'doVinesSpread', 'doWardenSpawning', 'doWeatherCycle', 'drowningDamage', 'fallDamage', 'fireDamage', 'forgiveDeadPlayers', 'freezeDamage', 'keepInventory', 'logAdminCommands', 'maxCommandChainLength', 'maxEntityCramming', 'mobGriefing', 'naturalRegeneration', 'playersSleepingPercentage', 'randomTickSpeed', 'reducedDebugInfo', 'sendCommandFeedback', 'showDeathMessages', 'spawnRadius', 'spectatorsGenerateChunks', 'universalAnger', 'snowAccumulationHeight', 'waterSourceConversion', 'lavaSourceConversion', 'blockExplosionDropDecay', 'mobExplosionDropDecay', 'tntExplosionDropDecay', 'globalSoundEvents', 'enderPearlsVanishOnDeath', 'projectilesCanBreakBlocks', 'spawnChunkRadius', 'tntExplodes', 'allowFireTicksAwayFromPlayer', 'minecartMaxSpeed', 'disablePlayerMovementCheck', 'locatorBar', 'pvp', 'spawnMonsters', 'allowEnteringNetherUsingPortals', 'commandBlocksEnabled', 'spawnerBlocksEnabled'];

// 1.21.11+ also renamed some rules outright; unknown names are simply skipped when probing.
export const GAMERULES_SNAKE_EXTRA = ['advance_time', 'advance_weather', 'spawn_mobs', 'spawn_monsters', 'mob_drops', 'block_drops', 'entity_drops', 'immediate_respawn', 'limited_crafting', 'raids', 'spawn_patrols', 'spawn_wandering_traders', 'spawn_wardens', 'spawn_phantoms', 'natural_health_regeneration', 'show_advancement_messages', 'command_blocks_work', 'spawner_blocks_work', 'fire_spread_radius_around_player', 'max_block_modifications', 'respawn_radius', 'max_snow_accumulation_height', 'water_source_conversion', 'lava_source_conversion', 'elytra_movement_check', 'player_movement_check', 'allow_entering_nether_using_portals'];

export function snakeCase(rule: string): string {
  return rule.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

// server.properties keys the controller relies on (RCON). Shown read-only; never sent to browsers
// with their value when secret.
export const LOCKED_PROPS = ['enable-rcon', 'rcon.port', 'rcon.password'];
export const SECRET_PROPS = ['rcon.password'];
