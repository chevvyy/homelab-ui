// Minecraft: every server in ns minecraft, start/stop/restart, tunnel address, and the create wizard
// (vanilla/loader servers with real version lists, Modrinth/CurseForge modpacks, optional tunnel).
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { get, post } from '../api';
import { ModpackUpload } from './ModpackUpload';
import { Card, CopyText, Dot, Empty, ErrorBox, fmtBytes, Modal, Spinner, useAction, useToast } from '../ui';

export type McState = 'stopped' | 'starting' | 'running' | 'crashed' | 'stopping' | 'unknown';
export interface McServer {
  id: string;
  name: string;
  spec: { displayName: string; type: string; version: string; loaderVersion?: string; modpack?: { source: string; ref: string; versionId?: string; fileId?: string; title?: string }; memory: string; java: number; tunnel?: { id: string; address: string }; migratedFrom?: string };
  status: { state: McState; detail: string; pod?: string; ready: boolean; restarts: number; startedAt?: string };
  replicas: number;
  players?: { online: number; max: number; names: string[]; at: number };
  tps?: { tps: number; mspt?: number; at: number };
  cpu?: number;
  memory?: number;
  memoryLimit?: string;
  image?: string;
  tunnel?: { address: string; id?: string; live: boolean; missing?: boolean; localIp?: string; stale?: boolean };
  overrideProperties: boolean;
  created?: string;
  busy?: { kind: string; step: string; startedAt: number };
}
interface McList {
  namespace: string;
  servers: McServer[];
  quota?: { hard: Record<string, string>; used: Record<string, string> };
  playit: { configured: boolean; error?: string; accountStatus?: string; tunnels?: number; selfManaged?: boolean };
  curseforge: boolean;
}

export const STATE_TONE: Record<McState, 'ok' | 'warn' | 'bad' | 'off'> = { running: 'ok', starting: 'warn', stopping: 'warn', stopped: 'off', crashed: 'bad', unknown: 'off' };
export const STATE_LABEL: Record<McState, string> = { running: 'Running', starting: 'Starting', stopping: 'Stopping', stopped: 'Stopped', crashed: 'Crashed', unknown: 'Unknown' };

export function StateBadge({ s }: { s: McServer['status'] }) {
  const cls = { running: 'status-healthy', starting: 'status-progressing', stopping: 'status-progressing', stopped: 'status-stopped', crashed: 'status-failed', unknown: 'status-stopped' }[s.state];
  return (
    <span className={`badge ${cls}`} title={s.detail}>
      {STATE_LABEL[s.state]}
    </span>
  );
}

export function typeLabel(sp: McServer['spec']): string {
  if (sp.modpack) return `${sp.modpack.title ?? sp.modpack.ref} (${sp.modpack.source === 'curseforge' ? 'CurseForge' : 'Modrinth'})`;
  const t = sp.type.charAt(0) + sp.type.slice(1).toLowerCase();
  return `${t === 'Neoforge' ? 'NeoForge' : t} ${sp.version}${sp.loaderVersion ? ` · ${sp.loaderVersion}` : ''}`;
}

function quotaBytes(v?: string): number {
  const m = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti)?$/.exec(v ?? '');
  if (!m) return 0;
  return Number(m[1]) * ({ Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40 } as Record<string, number>)[m[2] ?? ''] || Number(m[1]);
}

export function PowerButtons({ s, onDone }: { s: McServer; onDone: () => void }) {
  const { busy, run } = useAction();
  const act = async (a: 'start' | 'stop' | 'restart') => {
    await run(a, () => post(`/minecraft/${s.id}/${a}`), `${s.spec.displayName}: ${a} requested`);
    onDone();
  };
  const st = s.status.state;
  return (
    <div className="btn-row">
      {s.replicas === 0 ? (
        <button className="btn btn-small btn-primary" disabled={!!busy || st === 'stopping'} onClick={() => void act('start')}>
          {busy === 'start' ? <Spinner /> : '▶'} Start
        </button>
      ) : (
        <button className="btn btn-small" disabled={!!busy} onClick={() => void act('stop')}>
          {busy === 'stop' ? <Spinner /> : '■'} Stop
        </button>
      )}
      <button className="btn btn-small" disabled={!!busy || st === 'stopping'} onClick={() => void act('restart')}>
        {busy === 'restart' ? <Spinner /> : '↻'} Restart
      </button>
    </div>
  );
}

export function Minecraft() {
  const qc = useQueryClient();
  const nav = useNavigate();
  const q = useQuery({ queryKey: ['mc'], queryFn: () => get<McList>('/minecraft'), refetchInterval: (query) => (query.state.data?.servers.some((s) => ['starting', 'stopping'].includes(s.status.state)) ? 3000 : 10_000) });
  const [sp, setSp] = useSearchParams();
  const [creating, setCreatingState] = useState(sp.get('new') === '1');
  const setCreating = (v: boolean) => (setCreatingState(v), !v && sp.has('new') && setSp({}, { replace: true }));
  useEffect(() => {
    if (sp.get('new') === '1') setCreatingState(true);
  }, [sp]);
  const d = q.data;
  const refresh = () => void qc.invalidateQueries({ queryKey: ['mc'] });
  const memUsed = quotaBytes(d?.quota?.used['requests.memory']);
  const memHard = quotaBytes(d?.quota?.hard['requests.memory']);

  return (
    <div className="page">
      <div className="page-head">
        <h1>
          Minecraft <span className="muted small">ns {d?.namespace ?? 'minecraft'}</span>
        </h1>
        <div className="btn-row">
          <button className="btn btn-primary" onClick={() => setCreating(true)}>
            + New server
          </button>
        </div>
      </div>
      {q.error && <ErrorBox error={q.error} />}
      {d && (
        <div className="btn-row small muted" style={{ marginBottom: '0.8rem' }}>
          {memHard > 0 && (
            <span title="Namespace ResourceQuota requests.memory: running servers reserve their heap">
              Memory reserved: <b>{fmtBytes(memUsed)}</b> of {fmtBytes(memHard)}
            </span>
          )}
          <span>
            · Tunnels (playit.gg): <Dot tone={d.playit.configured && !d.playit.error ? 'ok' : 'warn'} /> {d.playit.configured ? (d.playit.error ? d.playit.error : `${d.playit.tunnels} tunnel${d.playit.tunnels === 1 ? '' : 's'}`) : 'agent key not available yet'}
          </span>
          <span>· Modpacks: drop the downloaded server pack or .mrpack in “New server”</span>
        </div>
      )}
      {q.isLoading && <Empty>Loading…</Empty>}
      {d && !d.servers.length && <Empty>No servers yet. Create one with “New server”.</Empty>}
      {d && d.servers.length > 0 && (
        <Card>
          <div style={{ overflowX: 'auto' }}>
            <table className="table">
              <thead>
                <tr>
                  <th>Server</th>
                  <th>Type / version</th>
                  <th>Status</th>
                  <th>Players</th>
                  <th>CPU</th>
                  <th>RAM</th>
                  <th>Tunnel address</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {d.servers.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <Link to={`/minecraft/${s.id}`}>
                        <b>{s.spec.displayName}</b>
                      </Link>
                      <div className="muted small">{s.id}</div>
                    </td>
                    <td className="small">
                      {typeLabel(s.spec)}
                      <div className="muted">
                        Java {s.spec.java} · heap {s.spec.memory}
                      </div>
                    </td>
                    <td>
                      <StateBadge s={s.status} />
                      <div className="muted small" style={{ maxWidth: 260 }}>
                        {s.busy ? `${s.busy.kind}: ${s.busy.step}` : s.status.state === 'running' ? (s.tps ? `TPS ${s.tps.tps.toFixed(1)}` : '') : s.status.detail}
                      </div>
                    </td>
                    <td className="small">{s.players ? `${s.players.online}/${s.players.max}` : '–'}</td>
                    <td className="small">{s.cpu != null ? `${s.cpu.toFixed(2)} cores` : '–'}</td>
                    <td className="small">
                      {s.memory != null ? fmtBytes(s.memory) : '–'}
                      {s.memoryLimit && <span className="muted"> / {s.memoryLimit}</span>}
                    </td>
                    <td className="small">
                      {s.tunnel?.address ? (
                        <span className="btn-row" style={{ gap: '0.2rem' }}>
                          <code>{s.tunnel.address}</code>
                          <CopyText text={s.tunnel.address} />
                          {s.tunnel.missing && <span className="muted">(missing on playit)</span>}
                        </span>
                      ) : (
                        <span className="muted">no tunnel</span>
                      )}
                    </td>
                    <td>
                      <PowerButtons s={s} onDone={refresh} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
      {creating && d && (
        <CreateWizard
          curseforge={d.curseforge}
          playit={d.playit}
          existing={d.servers.map((s) => s.id)}
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            refresh();
            nav(`/minecraft/${id}`);
          }}
        />
      )}
    </div>
  );
}

// ---- Create wizard ---------------------------------------------------------------------------------

const LOADER_TYPES = ['FABRIC', 'QUILT', 'FORGE', 'NEOFORGE'];
const VANILLA_TYPES = [
  ['PAPER', 'Paper', 'Fast vanilla-compatible server with plugins (recommended for vanilla play)'],
  ['VANILLA', 'Vanilla', "Mojang's own server jar"],
  ['FABRIC', 'Fabric', 'Lightweight mod loader'],
  ['QUILT', 'Quilt', 'Fabric-compatible mod loader'],
  ['FORGE', 'Forge', 'Classic mod loader'],
  ['NEOFORGE', 'NeoForge', 'Modern Forge fork (most new modpacks)'],
] as const;

interface PackHit {
  id: string | number;
  slug: string;
  title: string;
  description: string;
  downloads: number;
  icon?: string;
  versions?: string[];
  loaders?: string[];
}
interface PackVersion {
  id: string;
  name: string;
  number?: string;
  gameVersions: string[];
  loaders?: string[];
  type?: string;
  published?: string;
}

function CreateWizard({ curseforge, playit, existing, onClose, onCreated }: { curseforge: boolean; playit: McList['playit']; existing: string[]; onClose: () => void; onCreated: (id: string) => void }) {
  const [kind, setKind] = useState<'upload' | 'vanilla' | 'modrinth' | 'curseforge'>('upload');
  const [type, setType] = useState('PAPER');
  const [snapshots, setSnapshots] = useState(false);
  const [version, setVersion] = useState('');
  const [loader, setLoader] = useState('');
  const [query, setQuery] = useState('');
  const [pack, setPack] = useState<PackHit | null>(null);
  const [packVersion, setPackVersion] = useState<PackVersion | null>(null);
  const [id, setId] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [memory, setMemory] = useState(4);
  const [java, setJava] = useState<number | null>(null);
  const [disk, setDisk] = useState(10);
  const [storage, setStorage] = useState<'local-path' | 'nfs-bulk'>('local-path');
  const [tunnel, setTunnel] = useState(false);
  const [start, setStart] = useState(true);
  const [settings, setSettings] = useState<Record<string, string>>({ difficulty: 'normal', mode: 'survival', maxPlayers: '10', motd: '', onlineMode: 'true', whitelist: 'false', pvp: 'true', viewDistance: '10', seed: '' });
  const { busy, run } = useAction();
  const toast = useToast();

  const effType = kind === 'vanilla' ? type : kind === 'modrinth' ? 'MODRINTH' : 'AUTO_CURSEFORGE';
  const versions = useQuery({ queryKey: ['mc-versions', type, snapshots], queryFn: () => get<{ versions: string[] }>(`/minecraft/versions?type=${type}&snapshots=${snapshots}`), enabled: kind === 'vanilla', staleTime: 3600_000 });
  useEffect(() => {
    if (versions.data && !versions.data.versions.includes(version)) setVersion(versions.data.versions[0] ?? '');
  }, [versions.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const loaders = useQuery({ queryKey: ['mc-loaders', type, version], queryFn: () => get<{ versions: string[]; recommended?: string }>(`/minecraft/loaders?type=${type}&mc=${encodeURIComponent(version)}`), enabled: kind === 'vanilla' && LOADER_TYPES.includes(type) && !!version, staleTime: 3600_000 });
  useEffect(() => setLoader(loaders.data?.recommended ?? loaders.data?.versions[0] ?? ''), [loaders.data]);

  const gameVersion = kind === 'vanilla' ? version : packVersion?.gameVersions.find((g) => /^\d/.test(g)) ?? '';
  const javaQ = useQuery({ queryKey: ['mc-java', gameVersion], queryFn: () => get<{ java: number; source: string }>(`/minecraft/java?mc=${encodeURIComponent(gameVersion)}`), enabled: !!gameVersion, staleTime: 3600_000 });
  useEffect(() => setJava(null), [gameVersion]);
  const effJava = java ?? javaQ.data?.java ?? 21;

  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query), 350);
    return () => clearTimeout(t);
  }, [query]);
  const search = useQuery({
    queryKey: ['mc-pack-search', kind, debounced],
    queryFn: () => get<{ hits: PackHit[]; needsKey?: boolean }>(`/minecraft/${kind === 'modrinth' ? 'modrinth' : 'curseforge'}/search?q=${encodeURIComponent(debounced)}`),
    enabled: kind === 'modrinth' || (kind === 'curseforge' && curseforge),
    staleTime: 60_000,
  });
  const packVersions = useQuery({
    queryKey: ['mc-pack-versions', kind, pack?.slug, pack?.id],
    queryFn: async () => (kind === 'modrinth' ? (await get<{ versions: PackVersion[] }>(`/minecraft/modrinth/${pack!.slug}/versions`)).versions : (await get<{ files: PackVersion[] }>(`/minecraft/curseforge/${pack!.id}/files`)).files),
    enabled: !!pack,
  });
  useEffect(() => setPackVersion(packVersions.data?.[0] ?? null), [packVersions.data]);

  useEffect(() => {
    setDisk(kind === 'vanilla' && !LOADER_TYPES.includes(type) ? 10 : 30);
    setMemory(kind === 'vanilla' && !LOADER_TYPES.includes(type) ? 4 : 8);
  }, [kind, type]);
  useEffect(() => {
    if (pack && !id) {
      const s = pack.slug.replace(/[^a-z0-9-]/g, '').slice(0, 20).replace(/-+$/, '');
      setId(s);
      setDisplayName(pack.title);
    }
  }, [pack]); // eslint-disable-line react-hooks/exhaustive-deps

  const idOk = /^[a-z0-9]([a-z0-9-]{0,18}[a-z0-9])?$/.test(id) && !existing.includes(id);
  const ready = idOk && (kind === 'vanilla' ? !!version : !!pack && !!packVersion) && (kind !== 'curseforge' || curseforge);
  const limitGi = Math.ceil(memory * 1.3);

  const submit = async () => {
    const body: any = {
      id,
      displayName: displayName || id,
      type: effType,
      memory: `${memory}G`,
      java: effJava,
      diskGi: disk,
      storageClass: storage,
      start,
      tunnel,
      settings: Object.fromEntries(Object.entries(settings).filter(([, v]) => v !== '')),
    };
    if (kind === 'vanilla') {
      body.version = version;
      if (LOADER_TYPES.includes(type)) body.loaderVersion = loader;
    } else {
      body.modpack = { source: kind, ref: pack!.slug, title: pack!.title, ...(kind === 'modrinth' ? { versionId: packVersion!.id } : { fileId: packVersion!.id }) };
      body.version = gameVersion || 'LATEST';
    }
    const r: any = await run('create', () => post('/minecraft', body), `Server ${id} created${start ? ', starting…' : ''}`);
    if (!r) return;
    if (r.tunnel?.manual) toast('info', 'The tunnel needs one manual step on playit.gg: see the Tunnel tab.');
    else if (r.tunnelError) toast('bad', `Server created, but the tunnel failed: ${r.tunnelError}`);
    onCreated(id);
  };

  const set = (k: string, v: string) => setSettings((s) => ({ ...s, [k]: v }));

  return (
    <Modal
      title="New Minecraft server"
      onClose={onClose}
      footer={
        kind === 'upload' ? undefined : <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={!ready || !!busy} onClick={() => void submit()}>
            {busy ? <Spinner /> : null} Create{start ? ' and start' : ''}
          </button>
        </>
      }
    >
      {kind === 'upload' ? (
        <>
          <div className="segmented" role="radiogroup" style={{ marginBottom: '0.8rem' }}>
            {(
              [
                ['upload', 'Upload a modpack'],
                ['vanilla', 'Vanilla / loader'],
                ['modrinth', 'Search Modrinth'],
              ] as const
            ).map(([k, l]) => (
              <button key={k} type="button" role="radio" aria-checked={kind === k} className={`segment ${kind === k ? 'active' : ''}`} onClick={() => setKind(k)}>
                {l}
              </button>
            ))}
          </div>
          <ModpackUpload mode="create" existing={existing} tunnelAvailable={playit.configured && !playit.error} onDone={onCreated} />
        </>
      ) : (<>
      <div className="segmented" role="radiogroup" style={{ marginBottom: '0.8rem' }}>
        {/* CurseForge-by-API is dormant (Dev: no API key, uploads instead); the code path stays. */}
        {(
          [
            ['upload', 'Upload a modpack'],
            ['vanilla', 'Vanilla / loader'],
            ['modrinth', 'Search Modrinth'],
          ] as const
        ).map(([k, l]) => (
          <button key={k} type="button" role="radio" aria-checked={kind === k} className={`segment ${kind === k ? 'active' : ''}`} onClick={() => (setKind(k), setPack(null), setPackVersion(null))}>
            {l}
          </button>
        ))}
      </div>

      {kind === 'vanilla' && (
        <div className="form-grid">
          <label className="field">
            <span>Server type</span>
            <select value={type} onChange={(e) => setType(e.target.value)}>
              {VANILLA_TYPES.map(([v, l, h]) => (
                <option key={v} value={v}>
                  {l}: {h}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>
              Minecraft version {versions.isFetching && <Spinner />}{' '}
              <label className="small muted">
                <input type="checkbox" checked={snapshots} onChange={(e) => setSnapshots(e.target.checked)} /> snapshots
              </label>
            </span>
            <select value={version} onChange={(e) => setVersion(e.target.value)}>
              {(versions.data?.versions ?? []).map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </label>
          {LOADER_TYPES.includes(type) && (
            <label className="field">
              <span>Loader version {loaders.isFetching && <Spinner />}</span>
              <select value={loader} onChange={(e) => setLoader(e.target.value)}>
                {(loaders.data?.versions ?? []).map((v) => (
                  <option key={v} value={v}>
                    {v}
                    {v === loaders.data?.recommended ? ' (recommended)' : ''}
                  </option>
                ))}
              </select>
              {loaders.data && !loaders.data.versions.length && <span className="small muted">No {type.toLowerCase()} build for {version}; pick another version.</span>}
            </label>
          )}
          {versions.error && <ErrorBox error={versions.error} />}
        </div>
      )}

      {kind === 'curseforge' && !curseforge && (
        <div className="banner banner-warn">
          <b>Needs Dev's CurseForge API key.</b> CurseForge only allows downloads through its API with a personal key, so this stays off until the key exists. Steps for Dev:
          <ol className="small">
            <li>
              Sign in at <a href="https://console.curseforge.com/" target="_blank" rel="noreferrer">console.curseforge.com</a> (his own account) and open <i>API Keys</i>; copy the key.
            </li>
            <li>
              Create the Secret (from a shell with kubectl, key never pasted in chat):<br />
              <code>kubectl -n minecraft create secret generic curseforge-api --from-literal=apiKey='…'</code>
            </li>
            <li>Reload this page: CurseForge search and installs turn on. Modrinth packs work without any key.</li>
          </ol>
        </div>
      )}

      {(kind === 'modrinth' || (kind === 'curseforge' && curseforge)) && (
        <div>
          <label className="field">
            <span>Search modpacks {search.isFetching && <Spinner />}</span>
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="e.g. all the mods, prominence, cobblemon" autoFocus />
          </label>
          {search.error && <ErrorBox error={search.error} />}
          {!pack && (
            <ul className="list pack-list">
              {(search.data?.hits ?? []).map((h) => (
                <li key={h.id}>
                  <button className="pack-hit" onClick={() => setPack(h)}>
                    {h.icon ? <img src={h.icon} alt="" width={36} height={36} /> : <span className="pack-icon" />}
                    <span>
                      <b>{h.title}</b> <span className="muted small">{h.downloads.toLocaleString()} downloads{h.loaders?.length ? ` · ${h.loaders.join(', ')}` : ''}{h.versions?.length ? ` · ${h.versions.join(', ')}` : ''}</span>
                      <div className="small muted">{h.description}</div>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {pack && (
            <div className="banner banner-info" style={{ marginTop: '0.6rem' }}>
              <div className="history-row">
                <span>
                  <b>{pack.title}</b> <span className="muted small">({pack.slug})</span>
                </span>
                <button className="btn btn-small" onClick={() => (setPack(null), setPackVersion(null))}>
                  Change
                </button>
              </div>
              <label className="field" style={{ marginTop: '0.5rem' }}>
                <span>Pack version {packVersions.isFetching && <Spinner />}</span>
                <select value={packVersion?.id ?? ''} onChange={(e) => setPackVersion(packVersions.data?.find((v) => v.id === e.target.value) ?? null)}>
                  {(packVersions.data ?? []).map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name} · MC {v.gameVersions.join(', ')}
                      {v.loaders?.length ? ` · ${v.loaders.join(', ')}` : ''}
                      {v.type && v.type !== 'release' ? ` (${v.type})` : ''}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}
        </div>
      )}

      <h3 className="section-title">Server</h3>
      <div className="form-grid">
        <label className="field">
          <span>Id (DNS name, can't change)</span>
          <input value={id} onChange={(e) => setId(e.target.value.toLowerCase())} placeholder="e.g. survival" />
          {id && !idOk && <span className="small" style={{ color: 'var(--bad)' }}>{existing.includes(id) ? 'Already used.' : '1-20 lowercase letters, digits, dashes.'}</span>}
        </label>
        <label className="field">
          <span>Display name</span>
          <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder={id || 'My server'} />
        </label>
        <label className="field">
          <span>
            Memory (heap): <b>{memory} GB</b> <span className="muted">→ pod limit {limitGi} GiB</span>
          </span>
          <input type="range" min={1} max={12} value={memory} onChange={(e) => setMemory(Number(e.target.value))} />
        </label>
        <label className="field">
          <span>
            Java{' '}
            <span className="muted small">
              {javaQ.data ? `suggested ${javaQ.data.java} (${javaQ.data.source})` : ''}
            </span>
          </span>
          <select value={effJava} onChange={(e) => setJava(Number(e.target.value))}>
            {[17, 21, 25].map((j) => (
              <option key={j} value={j}>
                Java {j}
                {javaQ.data?.java === j ? ' (suggested)' : ''}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>World storage</span>
          <select value={storage} onChange={(e) => setStorage(e.target.value as 'local-path' | 'nfs-bulk')}>
            <option value="local-path">Node disk on home (local-path, fastest)</option>
            <option value="nfs-bulk">NAS (nfs-bulk, roomy, a bit slower)</option>
          </select>
        </label>
        <label className="field">
          <span>World size (GiB)</span>
          <input type="number" min={2} max={200} value={disk} onChange={(e) => setDisk(Number(e.target.value))} />
        </label>
      </div>

      <h3 className="section-title">Game settings <span className="muted small">(seed server.properties on first start; edit any time in Settings)</span></h3>
      <div className="form-grid">
        <label className="field">
          <span>Difficulty</span>
          <select value={settings.difficulty} onChange={(e) => set('difficulty', e.target.value)}>
            {['peaceful', 'easy', 'normal', 'hard'].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Game mode</span>
          <select value={settings.mode} onChange={(e) => set('mode', e.target.value)}>
            {['survival', 'creative', 'adventure', 'spectator'].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Max players</span>
          <input type="number" min={1} max={200} value={settings.maxPlayers} onChange={(e) => set('maxPlayers', e.target.value)} />
        </label>
        <label className="field">
          <span>View distance</span>
          <input type="number" min={3} max={32} value={settings.viewDistance} onChange={(e) => set('viewDistance', e.target.value)} />
        </label>
        <label className="field">
          <span>MOTD</span>
          <input value={settings.motd} onChange={(e) => set('motd', e.target.value)} placeholder="Shown in the server list" />
        </label>
        <label className="field">
          <span>Seed (optional)</span>
          <input value={settings.seed} onChange={(e) => set('seed', e.target.value)} />
        </label>
        <label className="field">
          <span>Whitelist</span>
          <select value={settings.whitelist} onChange={(e) => set('whitelist', e.target.value)}>
            <option value="false">off (anyone can join)</option>
            <option value="true">on (only listed players)</option>
          </select>
        </label>
        <label className="field">
          <span>Online mode (Mojang account check)</span>
          <select value={settings.onlineMode} onChange={(e) => set('onlineMode', e.target.value)}>
            <option value="true">on (recommended)</option>
            <option value="false">off</option>
          </select>
        </label>
        <label className="field">
          <span>PvP</span>
          <select value={settings.pvp} onChange={(e) => set('pvp', e.target.value)}>
            <option value="true">on</option>
            <option value="false">off</option>
          </select>
        </label>
      </div>

      <h3 className="section-title">Access</h3>
      <label className="check">
        <input type="checkbox" checked={tunnel} onChange={(e) => setTunnel(e.target.checked)} disabled={!playit.configured || !!playit.error} /> Create a playit.gg tunnel for players outside the LAN
        {(!playit.configured || playit.error) && <span className="muted small"> ({playit.error ?? 'playit agent key not available'})</span>}
      </label>
      <label className="check">
        <input type="checkbox" checked={start} onChange={(e) => setStart(e.target.checked)} /> Start right away
      </label>
      <p className="muted small">
        Creates PVC <code>mc-{id || '<id>'}-data</code>, Secret <code>mc-{id || '<id>'}-rcon</code> (random RCON password, never shown), Deployment and Service <code>mc-{id || '<id>'}</code> in ns minecraft on node home. First start downloads the server{kind !== 'vanilla' ? ' and every mod in the pack (can take 10-30 minutes)' : ''}.
      </p>
      </>)}
    </Modal>
  );
}
