// One Minecraft server: overview, live console (+RCON commands), players, server.properties,
// performance, world/game rules, mods/plugins, /data file browser, backups, tunnel, events, delete.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { del, get, post, put } from '../api';
import { Card, CopyText, Empty, ErrorBox, fmtAgo, fmtBytes, Meter, Modal, Spinner, Tabs, useAction, useConfirm } from '../ui';
import { type McServer, PowerButtons, StateBadge, typeLabel } from './Minecraft';
import { ModpackUpload } from './ModpackUpload';

type Detail = McServer & {
  pods: { name: string; phase: string; node: string; ip: string; started: string }[];
  filesPod?: { name: string; phase: string };
  service?: { name: string; clusterIP: string; ports: { name: string; port: number }[] };
  pvc?: { name: string; storageClass: string; size: string; phase: string };
  env: { name: string; value?: string; from?: string }[];
  resources?: any;
  events: { type: string; reason: string; message: string; object: string; count: number; last: string }[];
  restarts: { pod: string; container: string; restartCount: number; lastTermination?: { reason: string; exitCode: number; finishedAt: string }; startedAt?: string }[];
  history: { id: number; at: number; user: string; action: string; ok: boolean; detail?: string }[];
  lastRun?: { kind: string; ok: boolean; message: string; at: number };
};

const TABS = ['overview', 'console', 'players', 'settings', 'performance', 'world', 'addons', 'files', 'backups', 'tunnel', 'events'] as const;
type Tab = (typeof TABS)[number];
const TAB_LABEL: Record<Tab, string> = { overview: 'Overview', console: 'Console', players: 'Players', settings: 'Settings', performance: 'Performance', world: 'World', addons: 'Mods / plugins', files: 'Files', backups: 'Backups', tunnel: 'Tunnel', events: 'Events & history' };

export function MinecraftServer() {
  const { id = '' } = useParams();
  const [sp, setSp] = useSearchParams();
  const tab = (TABS.includes(sp.get('tab') as Tab) ? sp.get('tab') : 'overview') as Tab;
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['mc', id], queryFn: () => get<Detail>(`/minecraft/${id}`), refetchInterval: (query) => (['starting', 'stopping'].includes(query.state.data?.status.state ?? '') || query.state.data?.busy ? 3000 : 10_000) });
  const s = q.data;
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['mc', id] });
    void qc.invalidateQueries({ queryKey: ['mc'] });
  };
  if (q.error && !s) return <div className="page"><div className="crumbs"><Link to="/minecraft">Minecraft</Link></div><ErrorBox error={q.error} /></div>;
  if (!s) return <div className="page"><Spinner /></div>;
  const running = s.status.state === 'running';
  return (
    <div className="page">
      <div className="crumbs">
        <Link to="/minecraft">Minecraft</Link> / {s.id}
      </div>
      <div className="page-head">
        <h1>
          {s.spec.displayName} <StateBadge s={s.status} />
        </h1>
        <PowerButtons s={s} onDone={refresh} />
      </div>
      <p className="muted small">
        {typeLabel(s.spec)} · Java {s.spec.java} · heap {s.spec.memory} · {s.status.detail}
        {s.players && running ? ` · ${s.players.online}/${s.players.max} players` : ''}
        {s.tunnel?.address && (
          <>
            {' '}· <code>{s.tunnel.address}</code> <CopyText text={s.tunnel.address} />
          </>
        )}
      </p>
      {s.busy && (
        <div className="banner banner-info">
          <Spinner /> {s.busy.kind}: {s.busy.step} (started {fmtAgo(s.busy.startedAt)} ago)
        </div>
      )}
      {s.lastRun && !s.busy && Date.now() - s.lastRun.at < 30 * 60_000 && <div className={`banner ${s.lastRun.ok ? 'banner-info' : 'banner-warn'}`}>{s.lastRun.ok ? '✓' : '✗'} {s.lastRun.message}</div>}
      <Tabs value={tab} onChange={(t) => setSp({ tab: t }, { replace: true })} tabs={TABS.map((t) => ({ id: t, label: TAB_LABEL[t] }))} />
      <div style={{ marginTop: '1rem' }}>
        {tab === 'overview' && <Overview s={s} refresh={refresh} />}
        {tab === 'console' && <Console s={s} />}
        {tab === 'players' && <Players s={s} />}
        {tab === 'settings' && <Settings s={s} refresh={refresh} />}
        {tab === 'performance' && <Performance s={s} />}
        {tab === 'world' && <World s={s} />}
        {tab === 'addons' && <Addons s={s} />}
        {tab === 'files' && <Files s={s} refresh={refresh} />}
        {tab === 'backups' && <Backups s={s} refresh={refresh} />}
        {tab === 'tunnel' && <Tunnel s={s} refresh={refresh} />}
        {tab === 'events' && <Events s={s} />}
      </div>
    </div>
  );
}

function NeedsRunning({ s, what }: { s: Detail; what: string }) {
  return <Empty>{s.status.state === 'stopped' ? `Start the server to see ${what}.` : `${what[0].toUpperCase()}${what.slice(1)} appear once the server is running (${s.status.detail}).`}</Empty>;
}

// Shared hint for tabs that read files from the pod.
function FileAccessHint({ s, refresh }: { s: Detail; refresh: () => void }) {
  const { busy, run } = useAction();
  if (s.status.state !== 'stopped' || s.filesPod?.phase === 'Running') return null;
  return (
    <div className="banner banner-info">
      The server is stopped, so its files are read through a small helper pod that mounts the world volume.{' '}
      {s.filesPod ? (
        <>
          <Spinner /> Helper pod {s.filesPod.phase}…
        </>
      ) : (
        <button className="btn btn-small" disabled={!!busy} onClick={() => void run('open', () => post(`/minecraft/${s.id}/files/session`)).then(refresh)}>
          Open file access
        </button>
      )}
    </div>
  );
}

// ---- Overview ---------------------------------------------------------------------------------------

function Overview({ s, refresh }: { s: Detail; refresh: () => void }) {
  const [edit, setEdit] = useState(false);
  return (
    <div className="grid-2">
      <Card title="Server" actions={<button className="btn btn-small" onClick={() => setEdit((v) => !v)}>{edit ? 'Close' : 'Change version / memory'}</button>}>
        {edit ? (
          <SpecEditor s={s} onDone={() => (setEdit(false), refresh())} />
        ) : (
          <ul className="list small">
            <Row k="Id" v={s.id} />
            <Row k="Type" v={typeLabel(s.spec)} />
            {s.spec.modpack && <Row k="Modpack" v={`${s.spec.modpack.source}: ${s.spec.modpack.ref}${s.spec.modpack.versionId ? ` @ ${s.spec.modpack.versionId}` : ''}${s.spec.modpack.fileId ? ` @ file ${s.spec.modpack.fileId}` : ''}`} />}
            <Row k="Java" v={`${s.spec.java}`} />
            <Row k="Heap / pod limit" v={`${s.spec.memory} / ${s.memoryLimit ?? '–'}`} />
            <Row k="Image" v={<code className="small">{s.image?.split('@')[0]}</code>} />
            <Row k="Service" v={s.service ? `${s.service.name} · ${s.service.clusterIP}:25565 (cluster only)` : 'missing'} />
            <Row k="World volume" v={s.pvc ? `${s.pvc.name} · ${s.pvc.size} · ${s.pvc.storageClass}` : 'missing'} />
            <Row k="Pod" v={s.pods.map((p) => `${p.name} (${p.phase} on ${p.node ?? '?'})`).join(', ') || '–'} />
            <Row k="Restarts" v={String(s.status.restarts)} />
            {s.status.startedAt && <Row k="Up since" v={`${new Date(s.status.startedAt).toLocaleString()} (${fmtAgo(s.status.startedAt)})`} />}
            {s.spec.migratedFrom && <Row k="Migrated from" v={s.spec.migratedFrom} />}
            <Row k="server.properties" v={s.overrideProperties ? 'rewritten from env on every start' : 'file is the source of truth (Settings tab)'} />
          </ul>
        )}
      </Card>
      <Card title="Live">
        <ul className="list small">
          <Row k="Status" v={`${s.status.state}: ${s.status.detail}`} />
          <Row k="Players" v={s.players ? `${s.players.online}/${s.players.max}${s.players.names.length ? `: ${s.players.names.join(', ')}` : ''}` : '–'} />
          <Row k="TPS" v={s.tps ? `${s.tps.tps.toFixed(2)}${s.tps.mspt != null ? ` (${s.tps.mspt.toFixed(1)} ms/tick)` : ''}` : '–'} />
          <Row k="CPU" v={s.cpu != null ? `${s.cpu.toFixed(2)} cores` : '–'} />
          <Row k="RAM" v={s.memory != null ? `${fmtBytes(s.memory)} of ${s.memoryLimit ?? '?'}` : '–'} />
          <Row k="Join address" v={s.tunnel?.address ? <><code>{s.tunnel.address}</code> <CopyText text={s.tunnel.address} /></> : 'none yet: create a tunnel (Tunnel tab)'} />
          <Row k="In-cluster address" v={s.service ? <code>{s.service.clusterIP}:25565</code> : '–'} />
        </ul>
        <details style={{ marginTop: '0.6rem' }}>
          <summary className="small">Environment ({s.env.length})</summary>
          <ul className="list small">
            {s.env.map((e) => (
              <Row key={e.name} k={e.name} v={e.from ? <span className="muted">{e.from}</span> : <code>{e.value}</code>} />
            ))}
          </ul>
        </details>
      </Card>
      <ReplacePack s={s} refresh={refresh} />
      <DangerZone s={s} />
    </div>
  );
}

function ReplacePack({ s, refresh }: { s: Detail; refresh: () => void }) {
  const [open, setOpen] = useState(false);
  const stopped = s.status.state === 'stopped';
  return (
    <Card title="Modpack">
      <p className="small muted">
        {s.spec.modpack ? `Current: ${s.spec.modpack.title ?? s.spec.modpack.ref}${s.spec.modpack.source === 'upload' ? ' (uploaded)' : ''}.` : 'No modpack recorded for this server.'} Drop a newer server pack or .mrpack to update it; the world is kept.
      </p>
      <button className="btn" disabled={!stopped || !!s.busy} title={stopped ? '' : 'Stop the server first'} onClick={() => setOpen(true)}>
        Replace / update modpack…
      </button>
      {!stopped && <p className="small muted">Stop the server first.</p>}
      {open && (
        <Modal title={`Replace the modpack of ${s.spec.displayName}`} onClose={() => setOpen(false)}>
          <ModpackUpload mode="replace" serverId={s.id} existing={[]} onCancel={() => setOpen(false)} onDone={() => (setOpen(false), refresh())} />
        </Modal>
      )}
    </Card>
  );
}

function Row({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <li className="kv-row">
      <span className="muted">{k}</span>
      <span>{v}</span>
    </li>
  );
}

function SpecEditor({ s, onDone }: { s: Detail; onDone: () => void }) {
  const loaderTypes = ['FABRIC', 'QUILT', 'FORGE', 'NEOFORGE'];
  const plain = !['MODRINTH', 'AUTO_CURSEFORGE', 'CUSTOM'].includes(s.spec.type);
  const [f, setF] = useState({ displayName: s.spec.displayName, version: s.spec.version, loaderVersion: s.spec.loaderVersion ?? '', memory: Number(s.spec.memory.replace(/G$/i, '')) || 4, java: s.spec.java });
  const versions = useQuery({ queryKey: ['mc-versions', s.spec.type, false], queryFn: () => get<{ versions: string[] }>(`/minecraft/versions?type=${s.spec.type}`), enabled: plain, staleTime: 3600_000 });
  const loaders = useQuery({ queryKey: ['mc-loaders', s.spec.type, f.version], queryFn: () => get<{ versions: string[]; recommended?: string }>(`/minecraft/loaders?type=${s.spec.type}&mc=${encodeURIComponent(f.version)}`), enabled: loaderTypes.includes(s.spec.type), staleTime: 3600_000 });
  const { busy, run } = useAction();
  const confirm = useConfirm();
  const save = async () => {
    const ok = await confirm({ title: 'Apply the new server settings?', body: <p>{s.replicas ? 'The server restarts now to apply version, Java or memory changes (players are disconnected). ' : ''}Version changes are hard to undo for worlds: take a backup first.</p>, confirm: 'Apply' });
    if (!ok) return;
    const r = await run('save', () => put(`/minecraft/${s.id}/spec`, { ...f, memory: `${f.memory}G` }), 'Saved');
    if (r) onDone();
  };
  return (
    <div className="form-grid">
      <label className="field">
        <span>Display name</span>
        <input value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.target.value })} />
      </label>
      {plain && (
        <label className="field">
          <span>Minecraft version</span>
          <select value={f.version} onChange={(e) => setF({ ...f, version: e.target.value })}>
            {![...(versions.data?.versions ?? [])].includes(f.version) && <option>{f.version}</option>}
            {(versions.data?.versions ?? []).map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
      )}
      {loaderTypes.includes(s.spec.type) && (
        <label className="field">
          <span>Loader version</span>
          <select value={f.loaderVersion} onChange={(e) => setF({ ...f, loaderVersion: e.target.value })}>
            {!(loaders.data?.versions ?? []).includes(f.loaderVersion) && <option>{f.loaderVersion}</option>}
            {(loaders.data?.versions ?? []).map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
      )}
      <label className="field">
        <span>
          Heap: <b>{f.memory} GB</b> <span className="muted">→ limit {Math.ceil(f.memory * 1.3)} GiB</span>
        </span>
        <input type="range" min={1} max={12} value={f.memory} onChange={(e) => setF({ ...f, memory: Number(e.target.value) })} />
      </label>
      <label className="field">
        <span>Java</span>
        <select value={f.java} onChange={(e) => setF({ ...f, java: Number(e.target.value) })}>
          {[17, 21, 25].map((j) => (
            <option key={j} value={j}>
              Java {j}
            </option>
          ))}
        </select>
      </label>
      <div className="btn-row">
        <button className="btn btn-primary" disabled={!!busy} onClick={() => void save()}>
          Save
        </button>
      </div>
    </div>
  );
}

function DangerZone({ s }: { s: Detail }) {
  const confirm = useConfirm();
  const nav = useNavigate();
  const { busy, run } = useAction();
  const [world, setWorld] = useState(false);
  const remove = async () => {
    const ok = await confirm({
      title: `Delete server ${s.id}?`,
      danger: true,
      confirm: world ? 'Delete server AND world' : 'Delete server',
      typeToConfirm: world ? `${s.id} and its world` : s.id,
      body: world ? <p><b>The world volume {s.pvc?.name} is deleted too. This cannot be undone</b> (backups on the backup volume are kept).</p> : <p>Removes the Deployment, Service and RCON Secret. The world volume {s.pvc?.name} is <b>kept</b> so the server can be recreated.</p>,
    });
    if (!ok) return;
    const r = await run('delete', () => del(`/minecraft/${s.id}?confirm=${encodeURIComponent(s.id)}&deleteWorld=${world}&deleteTunnel=true`), `Deleted ${s.id}`);
    if (r) nav('/minecraft');
  };
  return (
    <Card title="Delete">
      <label className="check small">
        <input type="checkbox" checked={world} onChange={(e) => setWorld(e.target.checked)} /> Also delete the world (volume {s.pvc?.name})
      </label>
      <p className="muted small">The playit tunnel is removed too when the agent key allows it.</p>
      <button className="btn btn-danger-outline" disabled={!!busy} onClick={() => void remove()}>
        Delete server…
      </button>
    </Card>
  );
}

// ---- Console ----------------------------------------------------------------------------------------

function stripTs(line: string): string {
  return line.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2}) /, '');
}

function Console({ s }: { s: Detail }) {
  const [lines, setLines] = useState<{ t: 'log' | 'cmd' | 'out' | 'err'; text: string }[]>([]);
  const [conn, setConn] = useState<'connecting' | 'live' | 'ended' | 'error'>('connecting');
  const [cmd, setCmd] = useState('');
  const [hist, setHist] = useState<string[]>([]);
  const [hi, setHi] = useState(-1);
  const [follow, setFollow] = useState(true);
  const box = useRef<HTMLPreElement>(null);
  const pod = s.status.pod;
  useEffect(() => {
    if (!pod) return;
    setLines([]);
    setConn('connecting');
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/api/ws/logs?namespace=minecraft&pod=${encodeURIComponent(pod)}&container=mc`);
    ws.onopen = () => setConn('live');
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.line) setLines((l) => [...l.slice(-3000), { t: 'log', text: stripTs(m.line) }]);
      if (m.end) setConn('ended');
      if (m.error) (setConn('error'), setLines((l) => [...l, { t: 'err', text: m.error }]));
    };
    ws.onclose = () => setConn((c) => (c === 'live' ? 'ended' : c));
    return () => ws.close();
  }, [pod]);
  useEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines, follow]);
  const send = async () => {
    const c = cmd.trim();
    if (!c) return;
    setCmd('');
    setHist((h) => [c, ...h.filter((x) => x !== c)].slice(0, 50));
    setHi(-1);
    setLines((l) => [...l, { t: 'cmd', text: `> ${c}` }]);
    try {
      const r = await post<{ output: string }>(`/minecraft/${s.id}/command`, { command: c });
      setLines((l) => [...l, { t: 'out', text: r.output || '(no output)' }]);
    } catch (e: any) {
      setLines((l) => [...l, { t: 'err', text: e.message }]);
    }
  };
  if (!pod) return <NeedsRunning s={s} what="the console" />;
  return (
    <Card title={<>Console <span className="muted small">{pod} · {conn}</span></>} actions={<label className="small"><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> follow</label>}>
      <pre className="logbox console" ref={box}>
        {lines.map((l, i) => (
          <div key={i} className={`cl-${l.t}`}>
            {l.text}
          </div>
        ))}
        {!lines.length && <span className="muted">Waiting for log lines…</span>}
      </pre>
      <form
        className="btn-row"
        style={{ marginTop: '0.5rem' }}
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <input
          className="grow mono"
          value={cmd}
          onChange={(e) => setCmd(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp' && hist.length) {
              e.preventDefault();
              const n = Math.min(hi + 1, hist.length - 1);
              setHi(n);
              setCmd(hist[n]);
            } else if (e.key === 'ArrowDown') {
              e.preventDefault();
              const n = hi - 1;
              setHi(n);
              setCmd(n >= 0 ? hist[n] : '');
            }
          }}
          placeholder={s.status.state === 'running' ? 'Command, e.g. say hello · time set day · weather clear (sent via RCON)' : 'Commands work once the server is running'}
          disabled={!['running', 'starting'].includes(s.status.state)}
        />
        <button className="btn btn-primary" disabled={!cmd.trim()}>
          Send
        </button>
      </form>
    </Card>
  );
}

// ---- Players ------------------------------------------------------------------------------------------

function Players({ s }: { s: Detail }) {
  const q = useQuery({ queryKey: ['mc', s.id, 'players'], queryFn: () => get<any>(`/minecraft/${s.id}/players`), refetchInterval: 15_000 });
  const { busy, run } = useAction();
  const confirm = useConfirm();
  const [name, setName] = useState('');
  const d = q.data;
  const act = async (action: string, player?: string, ask?: boolean) => {
    let reason = '';
    if (ask) {
      const ok = await confirm({ title: `${action} ${player}?`, danger: action.startsWith('ban'), confirm: action });
      if (!ok) return;
    }
    if (action === 'ban' || action === 'kick') reason = '';
    await run(`${action}-${player}`, () => post(`/minecraft/${s.id}/players`, { action, player, reason }), `${action} ${player ?? ''}: done`);
    void q.refetch();
  };
  const running = s.status.state === 'running';
  const pBtn = (label: string, action: string, player: string, ask = false, danger = false) => (
    <button className={`btn btn-small ${danger ? 'btn-danger-outline' : ''}`} disabled={!running || !!busy} onClick={() => void act(action, player, ask)}>
      {label}
    </button>
  );
  const isOp = (n: string) => d?.ops.some((o: any) => o.name?.toLowerCase() === n.toLowerCase());
  const isWl = (n: string) => d?.whitelist.some((o: any) => o.name?.toLowerCase() === n.toLowerCase());
  return (
    <>
      <FileAccessHint s={s} refresh={() => void q.refetch()} />
      {q.error && <ErrorBox error={q.error} />}
      {d?.rconError && <div className="banner banner-warn">Console: {d.rconError}</div>}
      {d?.fileError && <div className="banner banner-warn">Files: {d.fileError}</div>}
      {!running && <p className="muted small">Actions (kick, ban, op, whitelist) need the server running; lists below are read from the files.</p>}
      <div className="grid-2">
        <Card title={`Online ${d?.online ? `(${d.online.online}/${d.online.max})` : ''}`}>
          <ul className="list small">
            {(d?.online?.names ?? []).map((n: string) => (
              <li key={n} className="history-row">
                <span>
                  {n} {isOp(n) && <span className="badge">op</span>}
                </span>
                <span className="btn-row">
                  {pBtn('Kick', 'kick', n, true)}
                  {isOp(n) ? pBtn('Deop', 'deop', n) : pBtn('Op', 'op', n, true)}
                  {pBtn('Ban', 'ban', n, true, true)}
                </span>
              </li>
            ))}
            {d && !d.online?.names.length && <li className="muted">{running ? 'Nobody online.' : 'Server not running.'}</li>}
          </ul>
          <form
            className="btn-row"
            style={{ marginTop: '0.6rem' }}
            onSubmit={(e) => {
              e.preventDefault();
            }}
          >
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Player name" style={{ maxWidth: 180 }} />
            <button type="button" className="btn btn-small" disabled={!running || !name} onClick={() => void act('whitelist-add', name)}>
              Whitelist
            </button>
            <button type="button" className="btn btn-small" disabled={!running || !name} onClick={() => void act('op', name, true)}>
              Op
            </button>
            <button type="button" className="btn btn-small btn-danger-outline" disabled={!running || !name} onClick={() => void act('ban', name, true)}>
              Ban
            </button>
          </form>
        </Card>
        <Card title={`Whitelist (${d?.whitelist.length ?? 0})`} actions={<span className="btn-row">{pBtn('On', 'whitelist-on', '')}{pBtn('Off', 'whitelist-off', '')}</span>}>
          <ul className="list small">
            {(d?.whitelist ?? []).map((p: any) => (
              <li key={p.uuid ?? p.name} className="history-row">
                <span>{p.name}</span>
                {pBtn('Remove', 'whitelist-remove', p.name)}
              </li>
            ))}
            {d && !d.whitelist.length && <li className="muted">Empty.</li>}
          </ul>
        </Card>
        <Card title={`Operators (${d?.ops.length ?? 0})`}>
          <ul className="list small">
            {(d?.ops ?? []).map((p: any) => (
              <li key={p.uuid ?? p.name} className="history-row">
                <span>
                  {p.name} <span className="muted">level {p.level}</span>
                </span>
                {pBtn('Deop', 'deop', p.name)}
              </li>
            ))}
            {d && !d.ops.length && <li className="muted">None.</li>}
          </ul>
        </Card>
        <Card title={`Bans (${(d?.bannedPlayers.length ?? 0) + (d?.bannedIps.length ?? 0)})`}>
          <ul className="list small">
            {(d?.bannedPlayers ?? []).map((p: any) => (
              <li key={p.uuid ?? p.name} className="history-row">
                <span>
                  {p.name} <span className="muted">{p.reason} · {p.created?.slice(0, 10)}</span>
                </span>
                {pBtn('Pardon', 'pardon', p.name)}
              </li>
            ))}
            {(d?.bannedIps ?? []).map((p: any) => (
              <li key={p.ip} className="history-row">
                <span>
                  IP {p.ip} <span className="muted">{p.reason}</span>
                </span>
                {pBtn('Pardon', 'pardon-ip', p.ip)}
              </li>
            ))}
            {d && !d.bannedPlayers.length && !d.bannedIps.length && <li className="muted">None.</li>}
          </ul>
        </Card>
        <Card title={`Everyone who has joined (${d?.known.length ?? 0})`}>
          <ul className="list small" style={{ maxHeight: 260, overflow: 'auto' }}>
            {(d?.known ?? []).map((p: any) => (
              <li key={p.uuid} className="history-row">
                <span>{p.name}</span>
                <span className="btn-row">
                  {!isWl(p.name) && pBtn('Whitelist', 'whitelist-add', p.name)}
                  {!isOp(p.name) && pBtn('Op', 'op', p.name, true)}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </>
  );
}

// ---- Settings (server.properties) ------------------------------------------------------------------

const PROP_HINTS: Record<string, string[]> = { difficulty: ['peaceful', 'easy', 'normal', 'hard'], gamemode: ['survival', 'creative', 'adventure', 'spectator'], 'level-type': ['minecraft:normal', 'minecraft:flat', 'minecraft:large_biomes', 'minecraft:amplified'] };

function Settings({ s, refresh }: { s: Detail; refresh: () => void }) {
  const q = useQuery({ queryKey: ['mc', s.id, 'props'], queryFn: () => get<{ exists: boolean; properties: Record<string, string>; locked: string[]; overrideFromEnv: boolean; running: boolean }>(`/minecraft/${s.id}/properties`) });
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [filter, setFilter] = useState('');
  const [newKey, setNewKey] = useState('');
  const { busy, run } = useAction();
  const confirm = useConfirm();
  const d = q.data;
  const keys = useMemo(() => Object.keys(d?.properties ?? {}).sort().filter((k) => k.includes(filter.toLowerCase())), [d, filter]);
  const changed = Object.entries(edits).filter(([k, v]) => d?.properties[k] !== v);
  const save = async () => {
    const r: any = await run('save', () => put(`/minecraft/${s.id}/properties`, { changes: Object.fromEntries(changed) }), `Saved ${changed.length} setting${changed.length === 1 ? '' : 's'}`);
    if (!r) return;
    setEdits({});
    void q.refetch();
    if (r.restartNeeded && (await confirm({ title: 'Restart to apply?', body: <p>server.properties is read at start-up. Restart {s.spec.displayName} now? Players are disconnected for a minute or so.</p>, confirm: 'Restart now' }))) {
      await run('restart', () => post(`/minecraft/${s.id}/restart`), 'Restarting…');
      refresh();
    }
  };
  return (
    <>
      <FileAccessHint s={s} refresh={() => (refresh(), void q.refetch())} />
      {q.error && <ErrorBox error={q.error} />}
      {d?.overrideFromEnv && <div className="banner banner-warn">This server rewrites server.properties from its environment on every start (OVERRIDE_SERVER_PROPERTIES is not false), so edits to keys that also have an env var are overwritten on restart.</div>}
      {d && !d.exists && <Empty>No server.properties yet; it is created on the first start.</Empty>}
      {d?.exists && (
        <Card
          title={`server.properties (${keys.length})`}
          actions={
            <div className="btn-row">
              <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter" style={{ maxWidth: 160 }} />
              <button className="btn btn-primary btn-small" disabled={!changed.length || !!busy} onClick={() => void save()}>
                Save {changed.length || ''}
              </button>
            </div>
          }
        >
          <table className="table props">
            <tbody>
              {keys.map((k) => {
                const locked = d.locked.includes(k);
                const v = edits[k] ?? d.properties[k];
                const opts = PROP_HINTS[k] ?? (['true', 'false'].includes(d.properties[k]) ? ['true', 'false'] : undefined);
                return (
                  <tr key={k} className={edits[k] !== undefined && edits[k] !== d.properties[k] ? 'changed' : ''}>
                    <td className="mono small">{k}</td>
                    <td>
                      {locked ? (
                        <span className="muted small" title="Used by the controller for the console (RCON)">
                          {v} (managed)
                        </span>
                      ) : opts ? (
                        <select value={v} onChange={(e) => setEdits({ ...edits, [k]: e.target.value })}>
                          {!opts.includes(v) && <option>{v}</option>}
                          {opts.map((o) => (
                            <option key={o}>{o}</option>
                          ))}
                        </select>
                      ) : (
                        <input value={v} onChange={(e) => setEdits({ ...edits, [k]: e.target.value })} />
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="btn-row" style={{ marginTop: '0.6rem' }}>
            <input value={newKey} onChange={(e) => setNewKey(e.target.value)} placeholder="add a property, e.g. allow-flight" style={{ maxWidth: 240 }} />
            <button className="btn btn-small" disabled={!/^[a-zA-Z0-9._-]+$/.test(newKey) || newKey in (d.properties ?? {})} onClick={() => (setEdits({ ...edits, [newKey]: '' }), (d.properties[newKey] = ''), setNewKey(''))}>
              Add
            </button>
          </div>
        </Card>
      )}
    </>
  );
}

// ---- Performance --------------------------------------------------------------------------------------

function Spark({ title, points, unit, max, fmt }: { title: string; points: { t: number; v?: number }[]; unit?: string; max?: number; fmt: (v: number) => string }) {
  const [hover, setHover] = useState<number | null>(null);
  const pts = points.filter((p) => p.v != null) as { t: number; v: number }[];
  const W = 320;
  const H = 90;
  if (pts.length < 2) return <Card title={title}><p className="muted small">Collecting… (one sample a minute while running)</p></Card>;
  const t0 = pts[0].t;
  const t1 = pts[pts.length - 1].t;
  const top = max ?? (Math.max(...pts.map((p) => p.v)) * 1.15 || 1);
  const x = (t: number) => ((t - t0) / Math.max(1, t1 - t0)) * W;
  const y = (v: number) => H - (v / top) * H;
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ');
  const h = hover != null ? pts[hover] : pts[pts.length - 1];
  return (
    <Card title={title} actions={<span className="small">{fmt(h.v)}{unit} <span className="muted">{hover != null ? new Date(h.t).toLocaleTimeString() : 'now'}</span></span>}>
      <svg
        viewBox={`0 0 ${W} ${H + 14}`}
        className="spark"
        role="img"
        aria-label={`${title}: ${fmt(pts[pts.length - 1].v)}${unit ?? ''} now`}
        onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => {
          const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
          const tx = t0 + ((e.clientX - r.left) / r.width) * (t1 - t0);
          let best = 0;
          pts.forEach((p, i) => Math.abs(p.t - tx) < Math.abs(pts[best].t - tx) && (best = i));
          setHover(best);
        }}
      >
        <line x1={0} x2={W} y1={H} y2={H} className="spark-axis" />
        <path d={d} className="spark-line" />
        {hover != null && (
          <>
            <line x1={x(h.t)} x2={x(h.t)} y1={0} y2={H} className="spark-axis" />
            <circle cx={x(h.t)} cy={y(h.v)} r={4} className="spark-dot" />
          </>
        )}
        <text x={0} y={H + 12} className="spark-label">{new Date(t0).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</text>
        <text x={W} y={H + 12} textAnchor="end" className="spark-label">{new Date(t1).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</text>
      </svg>
    </Card>
  );
}

function memBytes(v?: string): number {
  const m = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi)?$/.exec(v ?? '');
  return m ? Number(m[1]) * ({ Ki: 1024, Mi: 2 ** 20, Gi: 2 ** 30 } as Record<string, number>)[m[2] ?? ''] || 0 : 0;
}

function Performance({ s }: { s: Detail }) {
  const q = useQuery({ queryKey: ['mc', s.id, 'perf'], queryFn: () => get<any>(`/minecraft/${s.id}/performance`), refetchInterval: 20_000 });
  const d = q.data;
  if (!d) return q.error ? <ErrorBox error={q.error} /> : <Spinner />;
  const h: any[] = d.history;
  const limit = memBytes(d.limits?.memory);
  return (
    <>
      <div className="grid-2">
        <Card title="Now">
          <ul className="list small">
            <Row k="CPU" v={d.current ? `${d.current.cpu.toFixed(2)} cores` : '–'} />
            <Row k="RAM (pod)" v={d.current ? `${fmtBytes(d.current.memory)} of ${d.limits?.memory ?? '?'} limit · heap ${d.heap}` : '–'} />
            <Row k="TPS" v={d.tps ? `${d.tps.tps.toFixed(2)} / 20${d.tps.mspt != null ? ` · ${d.tps.mspt.toFixed(2)} ms per tick` : ''} (${d.tps.command})` : d.tpsSupported ? '–' : 'not available for this server type'} />
            <Row k="Players" v={d.players ? `${d.players.online}/${d.players.max}` : '–'} />
          </ul>
          {d.current && limit > 0 && <Meter value={d.current.memory / limit} label="RAM vs limit" />}
        </Card>
        <Spark title="TPS (20 = full speed)" points={h.map((p) => ({ t: p.t, v: p.tps }))} max={20} fmt={(v) => v.toFixed(1)} />
        <Spark title="CPU (cores)" points={h.map((p) => ({ t: p.t, v: p.cpu }))} fmt={(v) => v.toFixed(2)} />
        <Spark title="RAM" points={h.map((p) => ({ t: p.t, v: p.memory }))} max={limit || undefined} fmt={(v) => fmtBytes(v)} />
        <Spark title="Players online" points={h.map((p) => ({ t: p.t, v: p.players }))} fmt={(v) => String(Math.round(v))} />
      </div>
      <p className="muted small">History is kept in the controller's memory for 24 h (one sample a minute) and starts over when the controller restarts.</p>
    </>
  );
}

// ---- World -------------------------------------------------------------------------------------------

function World({ s }: { s: Detail }) {
  const q = useQuery({ queryKey: ['mc', s.id, 'world'], queryFn: () => get<any>(`/minecraft/${s.id}/world`), staleTime: 30_000 });
  const { busy, run } = useAction();
  const [rf, setRf] = useState('');
  const d = q.data;
  const setRule = async (rule: string, value: string) => {
    await run(rule, () => post(`/minecraft/${s.id}/gamerule`, { rule, value }), `${rule} = ${value}`);
    void q.refetch();
  };
  return (
    <>
      <FileAccessHint s={s} refresh={() => void q.refetch()} />
      {q.isLoading && <Empty>Measuring the world (du can take a while on big worlds)…</Empty>}
      {q.error && <ErrorBox error={q.error} />}
      {d && (
        <div className="grid-2">
          <Card title={`World "${d.level}"`}>
            <ul className="list small">
              <Row k="Seed" v={d.seed ? <><code>{d.seed}</code> <CopyText text={d.seed} /></> : '–'} />
              <Row k="Level type" v={d.levelType ?? '–'} />
              <Row k="Difficulty" v={d.difficulty ?? '–'} />
              <Row k="Hardcore" v={d.hardcore ?? '–'} />
              {d.dirs.map((x: any) => (
                <Row key={x.name} k={`Folder ${x.name}`} v={fmtBytes(x.bytes)} />
              ))}
              <Row k="All of /data" v={fmtBytes(d.totalBytes)} />
            </ul>
            {d.dimensions.length > 0 && (
              <details style={{ marginTop: '0.5rem' }}>
                <summary className="small">Dimensions ({d.dimensions.length})</summary>
                <ul className="list small">
                  {d.dimensions.map((x: string) => (
                    <li key={x}>
                      <code>{x}</code>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </Card>
          <Card title={`Game rules (${d.gamerules.length})`} actions={<input value={rf} onChange={(e) => setRf(e.target.value)} placeholder="Filter" style={{ maxWidth: 140 }} />}>
            {!d.running && <p className="muted small">Start the server to read and change game rules.</p>}
            {d.rconError && <p className="small">Console: {d.rconError}</p>}
            <table className="table">
              <tbody>
                {d.gamerules
                  .filter((g: any) => g.name.toLowerCase().includes(rf.toLowerCase()))
                  .map((g: any) => (
                    <tr key={g.name}>
                      <td className="mono small">{g.name}</td>
                      <td>
                        {g.value === 'true' || g.value === 'false' ? (
                          <select value={g.value} disabled={!!busy} onChange={(e) => void setRule(g.name, e.target.value)}>
                            <option>true</option>
                            <option>false</option>
                          </select>
                        ) : (
                          <input defaultValue={g.value} disabled={!!busy} style={{ maxWidth: 110 }} onBlur={(e) => e.target.value !== g.value && void setRule(g.name, e.target.value)} />
                        )}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </Card>
        </div>
      )}
    </>
  );
}

// ---- Mods / plugins -------------------------------------------------------------------------------------

function Addons({ s }: { s: Detail }) {
  const q = useQuery({ queryKey: ['mc', s.id, 'addons'], queryFn: () => get<{ mods: any[]; plugins: any[] }>(`/minecraft/${s.id}/addons`) });
  const { busy, run } = useAction();
  const [f, setF] = useState('');
  const toggle = async (a: any) => {
    await run(a.file, () => post(`/minecraft/${s.id}/addons/toggle`, { dir: a.dir, file: a.file }), `${a.enabled ? 'Disabled' : 'Enabled'} ${a.file} (applies on restart)`);
    void q.refetch();
  };
  const list = (title: string, items: any[]) => (
    <Card title={`${title} (${items.length})`}>
      <ul className="list small" style={{ maxHeight: 520, overflow: 'auto' }}>
        {items
          .filter((a) => a.file.toLowerCase().includes(f.toLowerCase()))
          .map((a) => (
            <li key={a.file} className="history-row">
              <span style={{ opacity: a.enabled ? 1 : 0.55 }}>
                {a.file} <span className="muted">{fmtBytes(a.size)}</span>
              </span>
              {a.jar && (
                <button className="btn btn-small" disabled={!!busy} onClick={() => void toggle(a)}>
                  {a.enabled ? 'Disable' : 'Enable'}
                </button>
              )}
            </li>
          ))}
        {!items.length && <li className="muted">None.</li>}
      </ul>
    </Card>
  );
  return (
    <>
      <FileAccessHint s={s} refresh={() => void q.refetch()} />
      {q.error && <ErrorBox error={q.error} />}
      <input value={f} onChange={(e) => setF(e.target.value)} placeholder="Filter" style={{ maxWidth: 220, marginBottom: '0.6rem' }} />
      {q.data && (
        <div className="grid-2">
          {list('Mods (/data/mods)', q.data.mods)}
          {list('Plugins (/data/plugins)', q.data.plugins)}
        </div>
      )}
      <p className="muted small">Modpack servers reinstall the pack's mods on start; disabling a pack mod may be undone by an update.</p>
    </>
  );
}

// ---- Files ------------------------------------------------------------------------------------------------

function Files({ s, refresh }: { s: Detail; refresh: () => void }) {
  const [path, setPath] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const q = useQuery({ queryKey: ['mc', s.id, 'files', path], queryFn: () => get<{ path: string; entries: any[] }>(`/minecraft/${s.id}/files?path=${encodeURIComponent(path)}`), retry: false });
  const parts = path.split('/').filter(Boolean);
  return (
    <>
      <FileAccessHint s={s} refresh={() => (refresh(), void q.refetch())} />
      <Card
        title={
          <span className="crumbs" style={{ margin: 0 }}>
            <a href="#" onClick={(e) => (e.preventDefault(), setPath(''), setOpen(null))}>/data</a>
            {parts.map((p, i) => (
              <span key={i}>
                {' / '}
                <a href="#" onClick={(e) => (e.preventDefault(), setPath(parts.slice(0, i + 1).join('/')), setOpen(null))}>{p}</a>
              </span>
            ))}
          </span>
        }
        actions={<button className="btn btn-small" onClick={() => void q.refetch()}>Refresh</button>}
      >
        {q.error && <ErrorBox error={q.error} />}
        {open ? (
          <FileEditor s={s} path={open} onClose={() => setOpen(null)} />
        ) : (
          <table className="table">
            <tbody>
              {(q.data?.entries ?? []).map((e) => (
                <tr key={e.name}>
                  <td>
                    {e.type === 'dir' ? (
                      <a href="#" onClick={(ev) => (ev.preventDefault(), setPath([path, e.name].filter(Boolean).join('/')))}>📁 {e.name}/</a>
                    ) : e.secret ? (
                      <span className="muted" title="Holds the RCON password; not shown">🔒 {e.name}</span>
                    ) : e.type === 'file' && e.size <= 1024 * 1024 ? (
                      <a href="#" onClick={(ev) => (ev.preventDefault(), setOpen([path, e.name].filter(Boolean).join('/')))}>{e.name}</a>
                    ) : (
                      <span>{e.name}</span>
                    )}
                  </td>
                  <td className="small muted">{e.type === 'dir' ? '' : fmtBytes(e.size)}</td>
                  <td className="small muted">{e.mtime ? new Date(e.mtime).toLocaleString() : ''}</td>
                </tr>
              ))}
              {q.data && !q.data.entries.length && (
                <tr>
                  <td className="muted">Empty folder.</td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}

function FileEditor({ s, path, onClose }: { s: Detail; path: string; onClose: () => void }) {
  const q = useQuery({ queryKey: ['mc', s.id, 'file', path], queryFn: () => get<{ content?: string; binary?: boolean; tooLarge?: boolean; size: number }>(`/minecraft/${s.id}/files/content?path=${encodeURIComponent(path)}`), staleTime: 0 });
  const [text, setText] = useState<string | null>(null);
  const { busy, run } = useAction();
  useEffect(() => setText(q.data?.content ?? null), [q.data]);
  const dirty = text !== null && text !== q.data?.content;
  return (
    <div>
      <div className="history-row" style={{ marginBottom: '0.5rem' }}>
        <code>/data/{path}</code>
        <span className="btn-row">
          <button className="btn btn-small btn-primary" disabled={!dirty || !!busy} onClick={() => void run('save', () => put(`/minecraft/${s.id}/files/content`, { path, content: text }), 'Saved (restart the server if it reads this file at start-up)').then(() => q.refetch())}>
            Save
          </button>
          <button className="btn btn-small" onClick={onClose}>
            Close
          </button>
        </span>
      </div>
      {q.error && <ErrorBox error={q.error} />}
      {q.data?.binary && <Empty>Binary file ({fmtBytes(q.data.size)}): not shown or editable.</Empty>}
      {q.data?.tooLarge && <Empty>Over 1 MB ({fmtBytes(q.data.size)}): too large to open here.</Empty>}
      {text !== null && <textarea className="mono file-edit" spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} />}
      {path.endsWith('server.properties') && <p className="muted small">rcon.password is shown as &lt;hidden&gt; and kept as-is when you save.</p>}
    </div>
  );
}

// ---- Backups ---------------------------------------------------------------------------------------------

function Backups({ s, refresh }: { s: Detail; refresh: () => void }) {
  const q = useQuery({ queryKey: ['mc', s.id, 'backups'], queryFn: () => get<any>(`/minecraft/${s.id}/backups`), refetchInterval: (query) => (query.state.data?.running || query.state.data?.listing ? 3000 : 30_000) });
  const { busy, run } = useAction();
  const confirm = useConfirm();
  const d = q.data;
  const backup = async () => {
    await run('backup', () => post(`/minecraft/${s.id}/backups`), 'Backup started');
    void q.refetch();
    refresh();
  };
  const restore = async (file: string) => {
    const ok = await confirm({ title: `Restore ${file}?`, danger: true, confirm: 'Replace the world', typeToConfirm: s.id, body: <p>Everything in the server's volume (world, configs, mods) is <b>deleted</b> and replaced with this backup. Take a fresh backup first if you may want the current state back.</p> });
    if (!ok) return;
    await run('restore', () => post(`/minecraft/${s.id}/restore`, { file }), 'Restore started');
    void q.refetch();
    refresh();
  };
  return (
    <Card
      title="Backups"
      actions={
        <div className="btn-row">
          <button className="btn btn-small" disabled={d?.listing} onClick={() => void get(`/minecraft/${s.id}/backups?refresh=true`).then(() => q.refetch())}>
            {d?.listing ? <Spinner /> : null} Refresh list
          </button>
          <button className="btn btn-small btn-primary" disabled={!!busy || !!d?.running} onClick={() => void backup()}>
            Back up now
          </button>
        </div>
      }
    >
      <p className="muted small">
        {s.status.state === 'running' ? 'Saving is paused (save-off + save-all flush) while /data is archived, then turned back on.' : 'The server is stopped, so /data is archived as-is.'} Archives go to the NAS volume minecraft-backup (folder mc-{s.id}/, newest 10 kept). Logs and crash reports are left out.
      </p>
      {d?.running && (
        <div className="banner banner-info">
          <Spinner /> {d.running.kind}: {d.running.step}
        </div>
      )}
      {d?.last && <div className={`banner ${d.last.ok ? 'banner-info' : 'banner-warn'}`}>{d.last.ok ? '✓' : '✗'} {d.last.message} <span className="muted small">({fmtAgo(d.last.at)} ago)</span></div>}
      {d?.list?.error && <div className="banner banner-warn">Listing: {d.list.error}</div>}
      <table className="table">
        <tbody>
          {(d?.list?.items ?? []).map((b: any) => (
            <tr key={b.file}>
              <td className="mono small">{b.file}</td>
              <td className="small">{fmtBytes(b.size)}</td>
              <td className="small muted">{new Date(b.at).toLocaleString()}</td>
              <td>
                <button className="btn btn-small btn-danger-outline" disabled={s.status.state !== 'stopped' || !!d?.running} title={s.status.state !== 'stopped' ? 'Stop the server first' : ''} onClick={() => void restore(b.file)}>
                  Restore…
                </button>
              </td>
            </tr>
          ))}
          {d?.list && !d.list.items.length && (
            <tr>
              <td className="muted">No backups yet.</td>
            </tr>
          )}
          {!d?.list && (
            <tr>
              <td className="muted">
                <Spinner /> Reading the backup volume…
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {s.status.state !== 'stopped' && <p className="muted small">Restoring needs the server stopped.</p>}
    </Card>
  );
}

// ---- Tunnel ------------------------------------------------------------------------------------------------

function Tunnel({ s, refresh }: { s: Detail; refresh: () => void }) {
  const q = useQuery({ queryKey: ['mc-tunnels'], queryFn: () => get<any>('/minecraft/tunnels') });
  const { busy, run } = useAction();
  const confirm = useConfirm();
  const [manual, setManual] = useState<{ reason: string; steps: string[]; url: string } | null>(null);
  const d = q.data;
  const t = s.tunnel;
  const create = async () => {
    const r: any = await run('create', () => post(`/minecraft/${s.id}/tunnel`));
    if (r?.manual) setManual(r);
    else if (r) (refresh(), void q.refetch());
  };
  const remove = async () => {
    const ok = await confirm({ title: 'Remove the tunnel?', danger: true, confirm: 'Remove', body: <p>Players outside the LAN can no longer join via {t?.address}. The controller deletes it on playit.gg when the agent key allows it; otherwise remove it on the dashboard.</p> });
    if (!ok) return;
    await run('remove', () => del(`/minecraft/${s.id}/tunnel?remote=true`), 'Tunnel removed');
    refresh();
    void q.refetch();
  };
  return (
    <div className="grid-2">
      <Card title="Internet access (playit.gg)">
        {q.error && <ErrorBox error={q.error} />}
        {d && !d.configured && <div className="banner banner-warn">The controller can't read the playit agent key yet (Secret minecraft/playit-agent, key secretKey). Until then tunnels can be made on the playit dashboard and are linked here automatically.</div>}
        {d?.error && d.configured && <div className="banner banner-warn">{d.error}</div>}
        {t?.address ? (
          <>
            <p>
              Players join with <code className="big">{t.address}</code> <CopyText text={t.address} />
            </p>
            <ul className="list small">
              <Row k="Tunnel id" v={t.id ?? '–'} />
              <Row k="Points at" v={t.localIp ? `${t.localIp}:25565` : '–'} />
              <Row k="State" v={t.live ? 'active on playit' : t.missing ? 'missing on playit (deleted on the dashboard?)' : 'unknown (agent key unavailable)'} />
            </ul>
            {t.stale && (
              <div className="banner banner-warn" style={{ marginTop: '0.5rem' }}>
                The tunnel points at {t.localIp}, but the server's Service is now {s.service?.clusterIP}.{' '}
                <button className="btn btn-small" disabled={!!busy} onClick={() => void run('retarget', () => post(`/minecraft/${s.id}/tunnel/retarget`), 'Tunnel updated').then(refresh)}>
                  Point it at {s.service?.clusterIP}
                </button>
              </div>
            )}
            <div className="btn-row" style={{ marginTop: '0.6rem' }}>
              <button className="btn btn-danger-outline btn-small" disabled={!!busy} onClick={() => void remove()}>
                Remove tunnel
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="muted small">No tunnel yet. The server only has a cluster address ({s.service?.clusterIP}:25565), which players can't reach; a playit tunnel gives one address that works from home and from anywhere else.</p>
            <button className="btn btn-primary" disabled={!!busy || !s.service} onClick={() => void create()}>
              {busy === 'create' ? <Spinner /> : null} Create tunnel
            </button>
          </>
        )}
        {manual && (
          <div className="banner banner-info" style={{ marginTop: '0.8rem' }}>
            <b>One manual step:</b> {manual.reason}
            <ol className="small">
              {manual.steps.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ol>
            <div className="btn-row">
              <a className="btn btn-small" href={manual.url} target="_blank" rel="noreferrer">
                Open playit.gg ↗
              </a>
              <CopyText text={`${s.service?.clusterIP}`} /> <span className="small muted">copy local address</span>
              <button className="btn btn-small" onClick={() => (setManual(null), refresh(), void q.refetch())}>
                I made it: check again
              </button>
            </div>
          </div>
        )}
      </Card>
      <Card title={`All tunnels on the agent (${d?.tunnels?.length ?? 0})`}>
        <ul className="list small">
          {(d?.tunnels ?? []).map((x: any) => (
            <li key={x.id} className="history-row">
              <span>
                <b>{x.name || x.id}</b> <span className="muted">{x.typeDisplay ?? x.type}</span>
                <div className="muted">→ {x.localIp}:{x.localPort}</div>
              </span>
              <span>
                <code>{x.address}</code> <CopyText text={x.address} />
                {x.disabled && <span className="muted"> ({x.disabled})</span>}
              </span>
            </li>
          ))}
          {(d?.pending ?? []).map((x: any) => (
            <li key={x.id} className="muted">
              pending: {x.name} ({x.status})
            </li>
          ))}
          {(d?.notices ?? []).map((n: any, i: number) => (
            <li key={i} className="banner banner-warn">
              {n.message} {n.link && <a href={n.link} target="_blank" rel="noreferrer">fix ↗</a>}
            </li>
          ))}
        </ul>
        {d?.accountStatus && <p className="muted small">playit account: {d.accountStatus}{d.selfManaged === false ? ' · agent is not self-managed (new tunnels are made on the dashboard)' : ''}</p>}
      </Card>
    </div>
  );
}

// ---- Events & history -----------------------------------------------------------------------------------

function Events({ s }: { s: Detail }) {
  return (
    <div className="grid-2">
      <Card title="Restarts">
        <ul className="list small">
          {s.restarts.map((r) => (
            <li key={r.pod + r.container}>
              <div className="history-row">
                <span>
                  {r.pod}/{r.container}
                </span>
                <span>{r.restartCount} restart{r.restartCount === 1 ? '' : 's'}</span>
              </div>
              {r.lastTermination && (
                <div className="muted">
                  last: {r.lastTermination.reason} (exit {r.lastTermination.exitCode}) {fmtAgo(r.lastTermination.finishedAt)} ago
                </div>
              )}
            </li>
          ))}
          {!s.restarts.length && <li className="muted">No pod right now.</li>}
        </ul>
      </Card>
      <Card title={`Kubernetes events (${s.events.length})`}>
        <ul className="list small" style={{ maxHeight: 420, overflow: 'auto' }}>
          {s.events.map((e, i) => (
            <li key={i}>
              <span className={e.type === 'Warning' ? 'warn-text' : ''}>
                <b>{e.reason}</b>
              </span>{' '}
              <span className="muted">
                {e.object} · {fmtAgo(e.last)} ago{e.count > 1 ? ` · ×${e.count}` : ''}
              </span>
              <div>{e.message}</div>
            </li>
          ))}
          {!s.events.length && <li className="muted">No recent events (kept about an hour).</li>}
        </ul>
      </Card>
      <Card title="History (actions and state changes)" className="span-2">
        <ul className="list small" style={{ maxHeight: 420, overflow: 'auto' }}>
          {s.history.map((h) => (
            <li key={h.id} className="history-row">
              <span>
                {h.ok ? '✓' : '✗'} <b>{h.action.replace(/^mc\./, '')}</b> <span className="muted">{h.detail && h.detail.length < 200 ? h.detail : ''}</span>
              </span>
              <span className="muted">
                {h.user} · {new Date(h.at).toLocaleString()}
              </span>
            </li>
          ))}
          {!s.history.length && <li className="muted">Nothing yet.</li>}
        </ul>
      </Card>
    </div>
  );
}
