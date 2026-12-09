import { useQuery, useQueryClient } from '@tanstack/react-query';
import { get, post, put } from '../api';
import type { GpuApp, GpuState } from '../types';
import { Card, Dot, Empty, ErrorBox, fmtAgo, fmtBytes, Meter, Spinner, useAction, useConfirm } from '../ui';

export function Gpu() {
  const qc = useQueryClient();
  // Refresh every 2 s while a switch runs, otherwise every 10 s.
  const q = useQuery({ queryKey: ['gpu'], queryFn: () => get<GpuState>('/gpu'), refetchInterval: (query) => (query.state.data?.switching ? 2000 : 10_000) });
  const { busy, run } = useAction();
  const confirm = useConfirm();
  const s = q.data;
  const label = (id: string | null) => (id === null ? 'Shared' : s?.apps.find((a) => a.id === id)?.label ?? id);

  const switchTo = async (to: string | null) => {
    if (!s || (to === null && s.owner === null)) return;
    const target = to ? s.apps.find((a) => a.id === to) : undefined;
    const others = s.apps.filter((a) => a.id !== to && a.wired).map((a) => a.label);
    const ok = await confirm({
      title: to ? `Give the GPU to ${target?.label}?` : 'Share the GPU between all apps?',
      confirm: to ? 'Give it the GPU' : 'Share',
      body: to ? (
        <>
          {target?.engine ? (
            <p>
              Unloads every Ollama model, then starts <b>{target.model}</b> (the one Forecast model) on the GPU. It is then the only model on the card.
            </p>
          ) : (
            <p>
              Loads <b>{target?.model}</b> and keeps it on the GPU. Any other loaded model is unloaded first{s.apps.some((a) => a.engine && a.loaded) ? ', and Forecast goes back to CPU' : ''}.
            </p>
          )}
          <p className="muted">{others.join(' and ')} will get a “GPU is assigned” error for AI features until you switch back or pick Shared.</p>
        </>
      ) : (
        <p>Every app may use the GPU again. Whichever asks first loads its model and evicts the previous one (12 GB holds one model at a time).</p>
      ),
    });
    if (!ok) return;
    await run('switch', () => post('/gpu/switch', { to }), `GPU → ${label(to)}…`);
    void qc.invalidateQueries({ queryKey: ['gpu'] });
  };

  const setModel = async (app: GpuApp, model: string) => {
    await run(`model-${app.id}`, () => put(`/gpu/apps/${app.id}/model`, { model }), `${app.label} model set to ${model}`);
    void qc.invalidateQueries({ queryKey: ['gpu'] });
  };

  const disabled = !!busy || !!s?.switching || !!s?.gateError;
  return (
    <div className="page">
      <div className="page-head">
        <h1>
          GPU <span className="muted small">RTX 3060 · {s ? fmtBytes(s.vramBytes) : '12 GiB'} · node {s?.node.name ?? 'home'}</span>
        </h1>
        <div className="btn-row">{q.dataUpdatedAt > 0 && <span className="muted small">updated {fmtAgo(q.dataUpdatedAt)} ago</span>}</div>
      </div>
      <p className="muted">
        One model is active on the card at a time. Ollama serves the reminder app and the quiz helper; Forecast runs its own fixed model (the best forecast-engine champion), on CPU until it gets the GPU. Pick which app gets it; the others are blocked until you switch back or choose Shared.
      </p>
      {q.isLoading && <Empty>Loading…</Empty>}
      {q.error && <ErrorBox error={q.error} />}
      {s?.gateError && <div className="banner banner-bad">{s.gateError}. Switching is unavailable.</div>}
      {s?.ollamaError && <div className="banner banner-bad">{s.ollamaError}</div>}
      {s?.engineError && <div className="banner banner-warn">⚠ {s.engineError}</div>}
      {s?.warnings.map((w) => (
        <div key={w} className="banner banner-warn">⚠ {w}</div>
      ))}
      {s?.switching && (
        <div className="banner banner-info">
          <Spinner /> GPU → {label(s.switching.to)}: {s.switching.step}… (started {fmtAgo(s.switching.startedAt)} ago)
        </div>
      )}
      {s?.last && !s.switching && Date.now() - s.last.at < 10 * 60_000 && (
        <div className={`banner ${s.last.ok ? 'banner-info' : 'banner-warn'}`}>
          {s.last.ok ? '✓' : '✗'} {s.last.message} <span className="muted small">({fmtAgo(s.last.at)} ago)</span>
        </div>
      )}
      {s && (
        <>
          <Card title="Who gets the GPU">
            <div className="segmented" role="radiogroup" aria-label="GPU owner">
              {[null, ...s.apps.map((a) => a.id)].map((id) => {
                const app = id ? s.apps.find((a) => a.id === id) : undefined;
                const active = s.owner === id;
                const off = disabled || (app && !app.wired);
                return (
                  <button
                    key={id ?? 'shared'}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`segment ${active ? 'active' : ''}`}
                    disabled={!!off && !active}
                    title={app && !app.wired ? app.wiredHint : undefined}
                    onClick={() => void switchTo(id)}
                  >
                    {s.switching?.to === id ? <Spinner /> : active ? '● ' : ''}
                    {label(id)}
                    {app && !app.wired && <span className="muted small"> (not connected)</span>}
                  </button>
                );
              })}
            </div>
            <p className="muted small" style={{ marginTop: '0.6rem' }}>
              {s.owner ? `${label(s.owner)} has the GPU${s.ownerSince ? ` since ${fmtAgo(s.ownerSince)} ago` : ''}.` : 'Shared: first come, first served.'}
              {' '}Node {s.node.name}: <Dot tone={s.node.ready ? 'ok' : 'bad'} /> {s.node.ready ? 'Ready' : 'not Ready'} · 1 GPU{s.node.gpus > 1 ? ` (${s.node.gpus} time-sliced slots)` : ''}
            </p>
            <div className="small" style={{ marginTop: '0.6rem' }}>
              VRAM in use: <b>{fmtBytes(s.vramUsed)}</b> of {fmtBytes(s.vramBytes)}
            </div>
            <Meter value={s.vramUsed / s.vramBytes} />
            <ul className="list small">
              {s.loaded.map((m) => (
                <li key={m.name} className="history-row">
                  <span>
                    {m.name} {m.app && <span className="muted">· {label(m.app)}</span>}
                  </span>
                  <span className="muted">
                    {fmtBytes(m.sizeVram)}
                    {m.size > m.sizeVram && ` (+${fmtBytes(m.size - m.sizeVram)} on CPU)`}
                    {m.expiresAt && keepText(m.expiresAt)}
                  </span>
                </li>
              ))}
              {!s.loaded.length && <li className="muted">No model loaded right now (they load on first use).</li>}
            </ul>
          </Card>
          <div className="grid-2" style={{ marginTop: '1rem' }}>
            {s.apps.map((a) => (
              <AppCard key={a.id} a={a} s={s} busy={!!busy} onModel={(m) => void setModel(a, m)} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

// Ollama reports a far-future expiry for keep_alive -1.
function keepText(expiresAt: string): string {
  const t = Date.parse(expiresAt);
  if (!Number.isFinite(t)) return '';
  if (t - Date.now() > 365 * 24 * 3600_000) return ' · pinned';
  if (t < Date.now()) return '';
  return ` · unloads in ${fmtAgo(Date.now() - (t - Date.now()))}`;
}

function AppCard({ a, s, busy, onModel }: { a: GpuApp; s: GpuState; busy: boolean; onModel: (model: string) => void }) {
  const tone = !a.wired ? 'off' : a.owner ? 'ok' : s.owner ? 'warn' : 'ok';
  const state = !a.wired ? 'not connected' : a.owner ? 'has the GPU' : s.owner ? 'blocked' : 'shared';
  return (
    <Card title={<><Dot tone={tone} /> {a.label}</>} actions={<span className="muted small">{state}</span>}>
      <p className="muted small">{a.description}</p>
      {!a.wired && a.wiredHint && <p className="small">{a.wiredHint}</p>}
      <div className="history-row small">
        <span>Model</span>
        {a.engine ? (
          <span title="Picked for Forecast: the forecast-engine champion with the best score over seeds. Not changeable.">
            {a.model} <span className="muted">(best champion, fixed)</span>
          </span>
        ) : a.fixedModel ? (
          <span title="Set in the app's own config (AI_MODEL)">
            {a.model} <span className="muted">(app config)</span>
          </span>
        ) : (
          <select value={a.model} disabled={busy || !!s.switching} onChange={(e) => onModel(e.target.value)} aria-label={`${a.label} model`}>
            {!a.installed && <option value={a.model}>{a.model} (not installed)</option>}
            {s.installed.map((m) => (
              <option key={m.name} value={m.name}>
                {m.name} · {fmtBytes(m.size)}
              </option>
            ))}
          </select>
        )}
      </div>
      <ul className="list small">
        <li className="history-row">
          <span>On the GPU now</span>
          <span>
            {a.loaded ? <><Dot tone="ok" /> loaded ({fmtBytes(a.loaded.sizeVram)})</> : <span className="muted">{a.engine ? 'no (forecasting on CPU)' : 'no'}</span>}
          </span>
        </li>
        {a.engine && a.engineError && (
          <li className="history-row">
            <span>Last GPU error</span>
            <span className="muted">{a.engineError}</span>
          </li>
        )}
        {a.wired && !a.engine && (
          <>
            <li className="history-row">
              <span>Last request</span>
              <span className="muted">{a.stats?.lastSeen ? `${fmtAgo(a.stats.lastSeen)} ago` : 'none since the gate started'}</span>
            </li>
            {!!a.stats?.blocked && (
              <li className="history-row">
                <span>Blocked calls</span>
                <span className="muted">
                  {a.stats.blocked}
                  {a.stats.lastBlocked && ` (last ${fmtAgo(a.stats.lastBlocked)} ago)`}
                </span>
              </li>
            )}
          </>
        )}
      </ul>
      {a.owner && !a.fixedModel && !a.loaded && <p className="muted small">The model loads on this app's next request, or switch again to load it now.</p>}
    </Card>
  );
}
