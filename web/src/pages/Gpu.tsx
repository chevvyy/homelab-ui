import { useQuery, useQueryClient } from '@tanstack/react-query';
import { get, post } from '../api';
import type { GpuConsumer, GpuState } from '../types';
import { Card, Dot, Empty, ErrorBox, fmtAgo, fmtBytes, fmtUptime, Meter, Spinner, useAction, useConfirm } from '../ui';

const LABEL = { ollama: 'Ollama', training: 'Training worker' } as const;

export function Gpu() {
  const qc = useQueryClient();
  // Refresh every 2 s while a switch runs, otherwise every 10 s.
  const q = useQuery({ queryKey: ['gpu'], queryFn: () => get<GpuState>('/gpu'), refetchInterval: (query) => (query.state.data?.switching ? 2000 : 10_000) });
  const { busy, run } = useAction();
  const confirm = useConfirm();
  const s = q.data;

  const flip = async (c: GpuConsumer, on: boolean) => {
    const other = s?.consumers.find((x) => x.id !== c.id);
    const otherRunning = on && other?.status === 'running';
    const ok = await confirm({
      title: `Turn ${LABEL[c.id]} ${on ? 'on' : 'off'}?`,
      confirm: on ? 'Turn on' : 'Turn off',
      body: (
        <>
          {on && otherRunning && (
            <p>
              <b>{LABEL[other!.id]}</b> is running and will be shut down cleanly first. If it doesn't stop within 2 minutes, nothing is started and you'll see why.
            </p>
          )}
          {on && !otherRunning && <p>Starts LXC {c.vmid} ({c.name}). Nothing else is running on the GPU.</p>}
          {!on && <p>Shuts down LXC {c.vmid} ({c.name}) cleanly. The GPU will be free.</p>}
          {((c.id === 'ollama' && !on) || (otherRunning && other?.id === 'ollama')) && <p className="muted">forecast-chat's local models will be unavailable while Ollama is off.</p>}
          {((c.id === 'training' && !on) || (otherRunning && other?.id === 'training')) && <p className="muted">Any training job in progress on this worker will be interrupted.</p>}
        </>
      ),
    });
    if (!ok) return;
    await run(c.id, () => post(`/gpu/${c.id}/${on ? 'on' : 'off'}`), `${LABEL[c.id]}: switching ${on ? 'on' : 'off'}…`);
    void qc.invalidateQueries({ queryKey: ['gpu'] });
  };

  return (
    <div className="page">
      <div className="page-head">
        <h1>GPU <span className="muted small">RTX 3060 · 12 GB</span></h1>
        <div className="btn-row">{q.dataUpdatedAt > 0 && <span className="muted small">updated {fmtAgo(q.dataUpdatedAt)} ago</span>}</div>
      </div>
      <p className="muted">Ollama and the training worker share one GPU and can't both fit in its memory, so only one runs at a time: turning one on turns the other off.</p>
      {q.isLoading && <Empty>Loading…</Empty>}
      {q.error && <ErrorBox error={q.error} />}
      {s && !s.connected && <div className="banner banner-bad">Proxmox is not connected{s.error ? `: ${s.error}` : ''}. Switching is unavailable.</div>}
      {s?.warning && <div className="banner banner-warn">⚠ {s.warning}</div>}
      {s?.switching && (
        <div className="banner banner-info">
          <Spinner /> Switching {LABEL[s.switching.id]} {s.switching.action}: {s.switching.step}… ({fmtAgo(s.switching.startedAt)})
        </div>
      )}
      {s?.last && !s.switching && Date.now() - s.last.at < 10 * 60_000 && (
        <div className={`banner ${s.last.ok ? 'banner-info' : 'banner-warn'}`}>
          {s.last.ok ? '✓' : '✗'} {s.last.message} <span className="muted small">({fmtAgo(s.last.at)} ago)</span>
        </div>
      )}
      {s && (
        <div className="grid-2">
          {s.consumers.map((c) => (
            <ConsumerCard key={c.id} c={c} s={s} busy={!!busy} onFlip={(on) => void flip(c, on)} />
          ))}
        </div>
      )}
    </div>
  );
}

function ConsumerCard({ c, s, busy, onFlip }: { c: GpuConsumer; s: GpuState; busy: boolean; onFlip: (on: boolean) => void }) {
  const on = c.status === 'running';
  const mine = s.switching?.id === c.id;
  const disabled = busy || !!s.switching || !s.connected || !c.exists;
  const tone = c.status === 'running' ? (s.active === 'both' ? 'warn' : 'ok') : c.status === 'missing' || c.status === 'unknown' ? 'bad' : 'off';
  return (
    <Card
      title={<><Dot tone={tone} /> {LABEL[c.id]}</>}
      actions={
        <label className={`gpu-switch ${on ? 'on' : ''} ${disabled ? 'disabled' : ''}`} title={c.exists ? (on ? 'Turn off' : 'Turn on') : 'Not created yet'}>
          <input type="checkbox" role="switch" checked={on} disabled={disabled} onChange={(e) => onFlip(e.target.checked)} aria-label={`${LABEL[c.id]} power`} />
          <span className="gpu-switch-track"><span className="gpu-switch-thumb" /></span>
          <span className="small">{mine ? <Spinner /> : on ? 'On' : 'Off'}</span>
        </label>
      }
    >
      <p className="muted small">
        LXC {c.vmid} · {c.name}
        {c.exists ? ` · ${c.status}${on ? ` · up ${fmtUptime(c.uptime)}` : ''}` : ''}
      </p>
      {!c.exists && c.status === 'missing' && (
        <p className="small">LXC {c.vmid} hasn't been created on Proxmox yet. It will show up here (and become switchable) once it exists.</p>
      )}
      {on && c.maxmem > 0 && <Meter value={c.mem / c.maxmem} label={`RAM ${fmtBytes(c.mem)} / ${fmtBytes(c.maxmem)}`} />}
      {c.id === 'ollama' && <OllamaInfo c={c} />}
      {c.id === 'training' && <TrainerInfo c={c} />}
    </Card>
  );
}

function OllamaInfo({ c }: { c: GpuConsumer }) {
  const on = c.status === 'running';
  return (
    <>
      {!on && c.exists && <p className="small">forecast-chat's local models are unavailable while Ollama is off.</p>}
      {on && c.ollama?.error && <p className="problem-error-text small">{c.ollama.error}</p>}
      {on && c.ollama && !c.ollama.error && (
        <>
          <div className="small">VRAM in use: <b>{fmtBytes(c.ollama.vramUsed ?? 0)}</b> of 12 GiB</div>
          <Meter value={(c.ollama.vramUsed ?? 0) / (12 * 1024 ** 3)} />
          <ul className="list small">
            {c.ollama.models.map((m) => (
              <li key={m.name} className="history-row">
                <span>{m.name}</span>
                <span className="muted">{fmtBytes(m.size_vram)}</span>
              </li>
            ))}
            {!c.ollama.models.length && <li className="muted">No models loaded right now (they load on first use).</li>}
          </ul>
        </>
      )}
    </>
  );
}

function TrainerInfo({ c }: { c: GpuConsumer }) {
  const w = c.worker;
  if (!w) return <p className="muted small">{c.workerError ?? 'No worker status yet.'}</p>;
  const used = w.vram_total_gb != null && w.vram_free_gb != null ? w.vram_total_gb - w.vram_free_gb : undefined;
  return (
    <>
      <div className="small">
        {w.gpu ?? 'GPU'} · {w.device ?? '?'}
      </div>
      {used != null && (
        <>
          <div className="small">VRAM free: <b>{w.vram_free_gb?.toFixed(1)} GB</b> of {w.vram_total_gb?.toFixed(1)} GB (at last report)</div>
          <Meter value={used / (w.vram_total_gb || 1)} />
        </>
      )}
      <ul className="list small">
        <li className="history-row"><span>Last job</span><span className="muted">{w.last ?? '–'}</span></li>
        <li className="history-row">
          <span>Last seen</span>
          <span>
            <Dot tone={c.fresh ? 'ok' : 'warn'} /> {c.seenAgeSec != null ? `${fmtAgo(Date.now() - c.seenAgeSec * 1000)} ago` : '–'}
            {!c.fresh && <span className="muted"> (stale: over 15 min)</span>}
          </span>
        </li>
      </ul>
      {c.workerError && <p className="muted small">{c.workerError}</p>}
    </>
  );
}
