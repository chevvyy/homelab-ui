// Drag-and-drop modpacks: drop the pack you downloaded (server pack .zip or Modrinth .mrpack), it is
// uploaded in 8 MB chunks straight onto the server's volume (resumable), inspected, and after one
// confirm screen the server is created (or the existing one updated) and started.
import { useRef, useState } from 'react';
import { ApiError, del, get, post } from '../api';
import { ErrorBox, fmtBytes, Spinner } from '../ui';

const CHUNK = 8 * 1024 * 1024;
const MAX = 4 * 1024 ** 3;

interface PackInfo {
  kind: 'mrpack' | 'serverpack' | 'curseforge-client' | 'unknown';
  title?: string;
  mc?: string;
  loader?: string;
  loaderVersion?: string;
  type?: string;
  customServer?: string;
  prefix: string;
  mods: number;
  evidence: string[];
  problem?: string;
  file: string;
  size: number;
  java?: number;
  javaSource?: string;
  memory: string;
}

export function idFromFileName(name: string): string {
  const s = name
    .replace(/\.(zip|mrpack)$/i, '')
    .toLowerCase()
    .replace(/server[-_ ]?(files|pack)?/g, ' ')
    .replace(/[-_ ]v?\d+(\.\d+)+.*$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s.slice(0, 20).replace(/-+$/, '') || 'modpack';
}

function uniqueId(base: string, existing: string[]): string {
  if (!existing.includes(base)) return base;
  for (let i = 2; ; i++) {
    const c = `${base.slice(0, 20 - String(i).length - 1).replace(/-+$/, '')}-${i}`;
    if (!existing.includes(c)) return c;
  }
}

const left = (sec: number) => (sec < 60 ? `about ${Math.max(1, Math.round(sec))} s left` : `about ${Math.ceil(sec / 60)} min left`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Phase = { t: 'idle' } | { t: 'preparing' } | { t: 'uploading'; received: number; speed: number } | { t: 'paused'; received: number; error: string } | { t: 'inspecting' } | { t: 'confirm'; info: PackInfo } | { t: 'installing' };

export function ModpackUpload({ mode, serverId, existing, tunnelAvailable, onDone, onCancel }: { mode: 'create' | 'replace'; serverId?: string; existing: string[]; tunnelAvailable?: boolean; onDone: (id: string) => void; onCancel?: () => void }) {
  const [phase, setPhase] = useState<Phase>({ t: 'idle' });
  const [file, setFile] = useState<File | null>(null);
  const [id, setId] = useState(serverId ?? '');
  const [serverName, setServerName] = useState(''); // sanitized name on the server
  const [error, setError] = useState<unknown>(null);
  const [drag, setDrag] = useState(false);
  const [storage, setStorage] = useState<'local-path' | 'nfs-bulk'>('local-path');
  const input = useRef<HTMLInputElement>(null);
  const stop = useRef(false);

  const begin = async (f: File) => {
    setError(null);
    if (!/\.(zip|mrpack)$/i.test(f.name)) return setError(new Error('Drop the .zip server pack or the .mrpack file you downloaded.'));
    if (f.size > MAX) return setError(new Error(`That file is ${fmtBytes(f.size)}; the limit is 4 GB.`));
    const sid = serverId ?? uniqueId(idFromFileName(f.name), existing);
    setFile(f);
    setId(sid);
    setPhase({ t: 'preparing' });
    try {
      const st = await post<{ file: string; ready: boolean; received: number }>(`/minecraft/uploads/${sid}/start`, { fileName: f.name, size: f.size, storageClass: storage });
      setServerName(st.file);
      await upload(sid, f, st.file);
    } catch (e) {
      setError(e);
      setPhase({ t: 'idle' });
    }
  };

  const upload = async (sid: string, f: File, name: string) => {
    stop.current = false;
    // Wait for the helper pod that writes to the volume (first time ~10-30 s).
    let received = 0;
    for (let i = 0; ; i++) {
      const st = await get<{ ready: boolean; received: number }>(`/minecraft/uploads/${sid}?file=${encodeURIComponent(name)}`);
      if (st.ready) {
        received = Math.min(st.received, f.size);
        break;
      }
      if (i > 90) throw new Error('The storage helper did not start in 3 minutes. Try again; if it keeps failing, node home may be down.');
      await sleep(2000);
    }
    let failures = 0;
    let t0 = Date.now();
    let b0 = received;
    while (received < f.size) {
      if (stop.current) return;
      setPhase({ t: 'uploading', received, speed: (received - b0) / Math.max(1, (Date.now() - t0) / 1000) });
      try {
        const res = await fetch(`/api/minecraft/uploads/${sid}/chunk?file=${encodeURIComponent(name)}&offset=${received}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: f.slice(received, received + CHUNK) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new ApiError(res.status, data?.error ?? { title: `HTTP ${res.status}` });
        received = data.received;
        failures = 0;
      } catch (e: any) {
        if (++failures > 5) {
          setPhase({ t: 'paused', received, error: e?.message ?? String(e) });
          return;
        }
        await sleep(2000 * failures);
        const st = await get<{ received: number }>(`/minecraft/uploads/${sid}?file=${encodeURIComponent(name)}`).catch(() => undefined);
        if (st) received = st.received;
        t0 = Date.now();
        b0 = received;
      }
    }
    setPhase({ t: 'inspecting' });
    const info = await post<PackInfo>(`/minecraft/uploads/${sid}/inspect`, { file: name });
    setPhase({ t: 'confirm', info });
  };

  const resume = async () => {
    if (!file) return;
    try {
      await upload(id, file, serverName);
    } catch (e) {
      setError(e);
    }
  };

  const cancel = async () => {
    stop.current = true;
    if (id && phase.t !== 'idle') await del(`/minecraft/uploads/${id}`).catch(() => undefined);
    setPhase({ t: 'idle' });
    setFile(null);
    onCancel?.();
  };

  if (phase.t === 'confirm' || phase.t === 'installing') return <Confirm info={phase.t === 'confirm' ? phase.info : undefined} installing={phase.t === 'installing'} mode={mode} id={id} tunnelAvailable={tunnelAvailable} onCancel={cancel} onInstall={async (body) => {
    const info = (phase as any).info as PackInfo;
    setPhase({ t: 'installing' });
    setError(null);
    try {
      const upload = { file: info.file, prefix: info.prefix, kind: info.kind };
      if (mode === 'create') await post('/minecraft', { ...body, id, upload, modpack: { source: 'upload', ref: `/data/.modpacks/${info.file}`, title: info.title } });
      else await post(`/minecraft/${id}/modpack`, { ...upload, ...body });
      onDone(id);
    } catch (e) {
      setError(e);
      setPhase({ t: 'confirm', info });
    }
  }} error={error} />;

  return (
    <div>
      {phase.t === 'idle' && (
        <>
          <div
            className={`dropzone ${drag ? 'drag' : ''}`}
            onDragOver={(e) => (e.preventDefault(), setDrag(true))}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDrag(false);
              const f = e.dataTransfer.files?.[0];
              if (f) void begin(f);
            }}
            onClick={() => input.current?.click()}
            role="button"
            tabIndex={0}
          >
            <div className="dropzone-big">⇪</div>
            <b>Drop the modpack you downloaded</b>
            <div className="small muted">CurseForge / FTB / ATLauncher “Server Pack” .zip, or a Modrinth .mrpack · up to 4 GB · or click to choose</div>
            <input ref={input} type="file" accept=".zip,.mrpack" hidden onChange={(e) => e.target.files?.[0] && void begin(e.target.files[0])} />
          </div>
          {mode === 'create' && (
            <label className="field" style={{ marginTop: '0.6rem', maxWidth: 360 }}>
              <span>World storage</span>
              <select value={storage} onChange={(e) => setStorage(e.target.value as 'local-path' | 'nfs-bulk')}>
                <option value="local-path">Node disk on home (fastest)</option>
                <option value="nfs-bulk">NAS (nfs-bulk)</option>
              </select>
            </label>
          )}
        </>
      )}
      {(phase.t === 'preparing' || phase.t === 'uploading' || phase.t === 'paused' || phase.t === 'inspecting') && file && (
        <div className="upload-box">
          <div className="history-row">
            <b>{file.name}</b>
            <span className="muted small">{fmtBytes(file.size)}{mode === 'create' ? ` → server “${id}”` : ''}</span>
          </div>
          {phase.t === 'preparing' && <p className="small"><Spinner /> Preparing storage on the server…</p>}
          {(phase.t === 'uploading' || phase.t === 'paused') && (
            <>
              <div className="progress"><div style={{ width: `${(phase.received / file.size) * 100}%` }} /></div>
              <div className="small muted">
                {fmtBytes(phase.received)} of {fmtBytes(file.size)} ({Math.floor((phase.received / file.size) * 100)}%)
                {phase.t === 'uploading' && phase.speed > 0 && ` · ${fmtBytes(phase.speed)}/s · ${left((file.size - phase.received) / phase.speed)}`}
              </div>
            </>
          )}
          {phase.t === 'paused' && (
            <div className="banner banner-warn" style={{ marginTop: '0.5rem' }}>
              Upload paused: {phase.error}. Nothing is lost; it continues from {fmtBytes(phase.received)}.{' '}
              <button className="btn btn-small btn-primary" onClick={() => void resume()}>Resume</button>
            </div>
          )}
          {phase.t === 'inspecting' && <p className="small"><Spinner /> Reading the pack (version, loader, mods)…</p>}
          <div className="btn-row" style={{ marginTop: '0.5rem' }}>
            <button className="btn btn-small" onClick={() => void cancel()}>Cancel{mode === 'create' ? ' and remove the upload' : ''}</button>
          </div>
        </div>
      )}
      {error ? <ErrorBox error={error} /> : null}
    </div>
  );
}

const LOADERS = ['NEOFORGE', 'FORGE', 'FABRIC', 'QUILT'];

function Confirm({ info, installing, mode, id, tunnelAvailable, onCancel, onInstall, error }: { info?: PackInfo; installing: boolean; mode: 'create' | 'replace'; id: string; tunnelAvailable?: boolean; onCancel: () => void; onInstall: (body: any) => void; error: unknown }) {
  const [f, setF] = useState(() => ({
    displayName: info?.title ?? id,
    type: info?.type ?? (info?.loader && info.loaderVersion ? info.loader : info?.loader ?? 'NEOFORGE'),
    mc: info?.mc ?? '',
    loaderVersion: info?.loaderVersion ?? '',
    java: info?.java ?? 21,
    memory: Number((info?.memory ?? '6G').replace('G', '')),
    start: true,
    tunnel: false,
  }));
  if (!info) return <p><Spinner /> Installing…</p>;
  const blocked = info.kind === 'curseforge-client' || info.kind === 'unknown';
  const isMr = info.kind === 'mrpack';
  const custom = f.type === 'CUSTOM';
  const needsLoaderVersion = !isMr && !custom;
  const ready = !blocked && (isMr || (f.mc && (custom || f.loaderVersion)));
  const submit = () => {
    const common = { displayName: f.displayName, java: f.java, start: f.start };
    if (isMr) return onInstall(mode === 'create' ? { ...common, type: 'MODRINTH', memory: `${f.memory}G`, tunnel: f.tunnel, title: info.title } : { ...common, type: 'MODRINTH', title: info.title });
    const body = { ...common, type: f.type, version: f.mc, loaderVersion: custom ? undefined : f.loaderVersion, customServer: custom ? info.customServer : undefined, title: info.title };
    return onInstall(mode === 'create' ? { ...body, memory: `${f.memory}G`, tunnel: f.tunnel } : body);
  };
  return (
    <div>
      <div className={`banner ${blocked ? 'banner-warn' : 'banner-info'}`}>
        <b>{info.title ?? info.file}</b> <span className="muted small">({fmtBytes(info.size)})</span>
        <div className="small">
          {info.kind === 'mrpack' && `Modrinth pack · ${info.mods} files · the server downloads the mods from Modrinth on first start`}
          {info.kind === 'serverpack' && `Server pack · ${info.mods} mods`}
          {info.kind === 'curseforge-client' && 'CurseForge app export (not a server pack)'}
          {info.kind === 'unknown' && 'Not a modpack'}
          {info.mc && ` · Minecraft ${info.mc}`}
          {info.loader && ` · ${info.loader.charAt(0) + info.loader.slice(1).toLowerCase()} ${info.loaderVersion ?? ''}`}
        </div>
        {info.evidence.length > 0 && <div className="small muted">Found: {info.evidence.slice(0, 4).join(' · ')}</div>}
        {info.problem && <p style={{ marginBottom: 0 }}><b>{blocked ? 'Can’t use this file: ' : 'Check: '}</b>{info.problem}</p>}
      </div>
      {!blocked && (
        <div className="form-grid" style={{ marginTop: '0.8rem' }}>
          {mode === 'create' && (
            <label className="field">
              <span>Name <span className="muted small">(server id: {id})</span></span>
              <input value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.target.value })} />
            </label>
          )}
          {!isMr && (
            <>
              <label className="field">
                <span>Minecraft version</span>
                <input value={f.mc} onChange={(e) => setF({ ...f, mc: e.target.value.trim() })} placeholder="e.g. 1.21.1" />
              </label>
              <label className="field">
                <span>Loader</span>
                <select value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })}>
                  {LOADERS.map((l) => <option key={l} value={l}>{l.charAt(0) + l.slice(1).toLowerCase()}</option>)}
                  {info.customServer && <option value="CUSTOM">Run {info.customServer.split('/').pop()} as shipped</option>}
                </select>
              </label>
              {needsLoaderVersion && (
                <label className="field">
                  <span>Loader version (exact, from the pack)</span>
                  <input value={f.loaderVersion} onChange={(e) => setF({ ...f, loaderVersion: e.target.value.trim() })} placeholder="e.g. 21.1.77" />
                </label>
              )}
            </>
          )}
          <label className="field">
            <span>Java <span className="muted small">{info.java ? `suggested ${info.java} (${info.javaSource})` : ''}</span></span>
            <select value={f.java} onChange={(e) => setF({ ...f, java: Number(e.target.value) })}>
              {[17, 21, 25].map((j) => <option key={j} value={j}>Java {j}{info.java === j ? ' (suggested)' : ''}</option>)}
            </select>
          </label>
          {mode === 'create' && (
            <label className="field">
              <span>Memory: <b>{f.memory} GB</b> <span className="muted small">(suggested {info.memory} for {info.mods} mods)</span></span>
              <input type="range" min={2} max={12} value={f.memory} onChange={(e) => setF({ ...f, memory: Number(e.target.value) })} />
            </label>
          )}
        </div>
      )}
      {!blocked && (
        <>
          {mode === 'create' && tunnelAvailable && (
            <label className="check"><input type="checkbox" checked={f.tunnel} onChange={(e) => setF({ ...f, tunnel: e.target.checked })} /> Make it reachable from outside the LAN (playit tunnel)</label>
          )}
          <label className="check"><input type="checkbox" checked={f.start} onChange={(e) => setF({ ...f, start: e.target.checked })} /> Start it when installed</label>
          {mode === 'replace' && <p className="small muted">The pack's folders (mods, config, …) replace the current ones; the world, server.properties, ops, whitelist and bans are kept. Take a backup first if unsure.</p>}
        </>
      )}
      {error ? <ErrorBox error={error} /> : null}
      <div className="btn-row" style={{ marginTop: '0.8rem' }}>
        {!blocked && (
          <button className="btn btn-primary" disabled={!ready || installing} onClick={submit}>
            {installing ? <Spinner /> : null} {mode === 'create' ? (f.start ? 'Create and start' : 'Create') : 'Install this pack'}
          </button>
        )}
        <button className="btn" disabled={installing} onClick={onCancel}>{blocked ? 'Remove the upload' : 'Cancel'}</button>
      </div>
    </div>
  );
}
