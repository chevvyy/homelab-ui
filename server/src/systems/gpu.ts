// GPU switch: the RTX 3060 on the Proxmox host is bind-mounted into two LXCs (Ollama and the
// forecast-engine training worker). 12 GB of VRAM can't hold both, so only one may run at a time.
// Turning one on cleanly shuts the other down first; it never force-stops anything.
// Proxmox access goes through injected deps so the switch logic is testable without a real host.
import { config } from '../config.js';

export type GpuId = 'ollama' | 'training';
export const GPU_IDS: GpuId[] = ['ollama', 'training'];

type Status = 'running' | 'stopped' | 'missing' | 'unknown';

export interface GpuGuest {
  vmid: number;
  name: string;
  node: string;
  type: 'qemu' | 'lxc';
  status: string;
  uptime: number;
  mem: number;
  maxmem: number;
}

export interface GpuDeps {
  // Proxmox's last polled state (null while not configured / never connected).
  state(): { configured: boolean; connected: boolean; error?: string; nodes: { node: string }[]; guests: GpuGuest[] };
  api<T = any>(method: string, path: string, body?: Record<string, string | number>): Promise<T>;
  power(vmid: number, action: 'start' | 'shutdown', params?: Record<string, string | number>): Promise<unknown>;
  fetch(url: string, init: { signal: AbortSignal }): Promise<{ ok: boolean; status: number; json(): Promise<any> }>;
  sleep(ms: number): Promise<void>;
  now(): number;
  audit(user: string, action: string, target: string, ok: boolean, detail?: unknown): void;
}

export interface GpuOptions {
  ollamaVmid: number;
  trainerVmid: number;
  workerStatusUrl: string;
  stopTimeoutMs: number; // give up waiting for the other consumer to stop
  startTimeoutMs: number;
  pollMs: number;
  workerCacheMs: number;
  workerFreshMs: number;
}

export interface WorkerStatus {
  worker?: string;
  device?: string;
  gpu?: string;
  vram_free_gb?: number;
  vram_total_gb?: number;
  last?: string;
  seen?: string;
}

export interface Switching {
  id: GpuId;
  action: 'on' | 'off';
  step: string;
  startedAt: number;
  user: string;
}

export interface SwitchResult {
  id: GpuId;
  action: 'on' | 'off';
  ok: boolean;
  message: string;
  at: number;
}

export class GpuError extends Error {
  constructor(
    message: string,
    public status = 422,
  ) {
    super(message);
  }
}

const LABEL: Record<GpuId, string> = { ollama: 'Ollama', training: 'Training worker' };

export class Gpu {
  switching?: Switching;
  last?: SwitchResult;
  private task?: Promise<void>;
  private ollamaHost = new Map<number, { host: string; at: number }>();
  private worker?: { at: number; data?: WorkerStatus; error?: string };

  constructor(
    private deps: GpuDeps,
    private opts: GpuOptions,
  ) {}

  vmid(id: GpuId): number {
    return id === 'ollama' ? this.opts.ollamaVmid : this.opts.trainerVmid;
  }

  private guest(id: GpuId): GpuGuest | undefined {
    return this.deps.state().guests.find((g) => g.vmid === this.vmid(id));
  }

  private nodeFor(id: GpuId): string | undefined {
    return this.guest(id)?.node ?? this.deps.state().nodes[0]?.node;
  }

  // Live status straight from Proxmox (the 5 s poll can lag behind a switch in progress).
  private async liveStatus(id: GpuId): Promise<Status> {
    const g = this.guest(id);
    if (!g) return 'missing';
    const cur = await this.deps.api<{ status: string }>('GET', `/nodes/${g.node}/${g.type}/${g.vmid}/status/current`);
    return cur?.status === 'running' ? 'running' : 'stopped';
  }

  private async waitFor(id: GpuId, want: 'running' | 'stopped', timeoutMs: number): Promise<boolean> {
    const deadline = this.deps.now() + timeoutMs;
    for (;;) {
      const s = await this.liveStatus(id).catch(() => 'unknown' as Status);
      if (s === want) return true;
      if (this.deps.now() >= deadline) return false;
      await this.deps.sleep(this.opts.pollMs);
    }
  }

  // Validates and starts a switch in the background; GET /api/gpu shows its progress.
  begin(id: GpuId, action: 'on' | 'off', user: string): { switching: Switching } {
    if (!GPU_IDS.includes(id)) throw new GpuError('Unknown GPU consumer (use "ollama" or "training").', 404);
    if (this.switching) throw new GpuError(`A GPU switch is already in progress (${LABEL[this.switching.id]} ${this.switching.action}). Wait for it to finish.`, 409);
    const st = this.deps.state();
    if (!st.configured || !st.connected) throw new GpuError(`Proxmox is not connected${st.error ? `: ${st.error}` : ''}.`, 503);
    if (!this.guest(id)) throw new GpuError(`${LABEL[id]} (LXC ${this.vmid(id)}) does not exist on Proxmox yet.`, 404);
    this.switching = { id, action, step: 'Starting', startedAt: this.deps.now(), user };
    this.task = this.run(id, action, user);
    return { switching: this.switching };
  }

  // Waits for the background switch (tests and shutdown only).
  async settle() {
    await this.task;
  }

  private async run(id: GpuId, action: 'on' | 'off', user: string) {
    let ok = false;
    let message = '';
    try {
      message = action === 'on' ? await this.turnOn(id) : await this.turnOff(id);
      ok = true;
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    } finally {
      this.last = { id, action, ok, message, at: this.deps.now() };
      this.switching = undefined;
      this.deps.audit(user, `gpu.${action}.done`, `gpu/${id}`, ok, message);
    }
  }

  private step(s: string) {
    if (this.switching) this.switching.step = s;
  }

  private async shutdown(id: GpuId): Promise<boolean> {
    // forceStop=0: Proxmox never kills the container on its own; we just stop waiting.
    const secs = Math.max(10, Math.round(this.opts.stopTimeoutMs / 1000));
    await this.deps.power(this.vmid(id), 'shutdown', { timeout: secs, forceStop: 0 });
    return this.waitFor(id, 'stopped', this.opts.stopTimeoutMs);
  }

  private async turnOn(id: GpuId): Promise<string> {
    const other: GpuId = id === 'ollama' ? 'training' : 'ollama';
    if (this.guest(other) && (await this.liveStatus(other)) === 'running') {
      this.step(`Shutting down ${LABEL[other]}`);
      const stopped = await this.shutdown(other);
      if (!stopped) {
        const secs = Math.round(this.opts.stopTimeoutMs / 1000);
        throw new GpuError(
          `${LABEL[other]} (LXC ${this.vmid(other)}) did not shut down within ${secs} s, so ${LABEL[id]} was NOT started (both on one GPU would run out of VRAM). ` +
            `Check it in Proxmox; force-stop it there only if you're sure nothing is mid-job.`,
        );
      }
    }
    if ((await this.liveStatus(id)) === 'running') return `${LABEL[id]} is on and holds the GPU.`;
    this.step(`Starting ${LABEL[id]}`);
    await this.deps.power(this.vmid(id), 'start');
    if (!(await this.waitFor(id, 'running', this.opts.startTimeoutMs))) {
      throw new GpuError(`${LABEL[id]} (LXC ${this.vmid(id)}) was asked to start but is not running after ${Math.round(this.opts.startTimeoutMs / 1000)} s. Check it in Proxmox.`);
    }
    return `${LABEL[id]} is on and holds the GPU.`;
  }

  private async turnOff(id: GpuId): Promise<string> {
    if ((await this.liveStatus(id)) !== 'running') return `${LABEL[id]} was already off.`;
    this.step(`Shutting down ${LABEL[id]}`);
    if (!(await this.shutdown(id))) {
      throw new GpuError(`${LABEL[id]} (LXC ${this.vmid(id)}) did not shut down within ${Math.round(this.opts.stopTimeoutMs / 1000)} s. Check it in Proxmox.`);
    }
    return `${LABEL[id]} is off. The GPU is free.`;
  }

  // ---- Read side --------------------------------------------------------------------------------

  private async timedJson(url: string, ms: number): Promise<any> {
    const res = await this.deps.fetch(url, { signal: AbortSignal.timeout(ms) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  // The Ollama URL is derived from the container's eth0 address (no IPs in config).
  private async ollamaUrl(g: GpuGuest): Promise<string> {
    const hit = this.ollamaHost.get(g.vmid);
    if (hit && this.deps.now() - hit.at < 300_000) return `http://${hit.host}:11434`;
    const ifaces = await this.deps.api<{ name: string; inet?: string }[]>('GET', `/nodes/${g.node}/lxc/${g.vmid}/interfaces`);
    const inet = ifaces?.find((i) => i.name === 'eth0')?.inet;
    if (!inet) throw new Error('The Ollama container has no eth0 IPv4 address yet.');
    const host = inet.split('/')[0];
    this.ollamaHost.set(g.vmid, { host, at: this.deps.now() });
    return `http://${host}:11434`;
  }

  private async ollama(g: GpuGuest) {
    try {
      const ps = await this.timedJson(`${await this.ollamaUrl(g)}/api/ps`, 3000);
      const models = ((ps?.models ?? []) as any[]).map((m) => ({ name: String(m.name ?? m.model ?? '?'), size_vram: Number(m.size_vram ?? 0) }));
      return { models, vramUsed: models.reduce((a, m) => a + m.size_vram, 0) };
    } catch (e) {
      this.ollamaHost.delete(g.vmid); // re-resolve next time in case the address changed
      return { models: [], error: `Couldn't reach Ollama: ${errText(e)}` };
    }
  }

  private async workerStatus(): Promise<{ data?: WorkerStatus; error?: string }> {
    const now = this.deps.now();
    if (this.worker && now - this.worker.at < this.opts.workerCacheMs) return this.worker;
    try {
      const data = (await this.timedJson(this.opts.workerStatusUrl, 8000)) as WorkerStatus;
      this.worker = { at: now, data };
    } catch (e) {
      const msg = errText(e);
      this.worker = { at: now, error: msg === 'HTTP 404' ? 'The worker has not published a status file yet.' : `Couldn't load the worker status: ${msg}` };
    }
    return this.worker;
  }

  async view() {
    const st = this.deps.state();
    const now = this.deps.now();
    const base = (id: GpuId) => {
      const g = this.guest(id);
      const status: Status = !st.configured || !st.guests.length ? 'unknown' : !g ? 'missing' : g.status === 'running' ? 'running' : 'stopped';
      return { id, vmid: this.vmid(id), name: g?.name ?? (id === 'ollama' ? 'ollama' : 'forecast-trainer'), exists: !!g, status, node: g?.node ?? this.nodeFor(id), uptime: g?.uptime ?? 0, mem: g?.mem ?? 0, maxmem: g?.maxmem ?? 0 };
    };
    const o = base('ollama');
    const t = base('training');
    const og = this.guest('ollama');
    const [ollama, worker] = await Promise.all([o.status === 'running' && og ? this.ollama(og) : Promise.resolve(undefined), this.workerStatus()]);
    const seenAt = worker.data?.seen ? Date.parse(worker.data.seen) : NaN;
    const seenAgeSec = Number.isFinite(seenAt) ? Math.max(0, Math.round((now - seenAt) / 1000)) : undefined;
    const running = [o, t].filter((c) => c.status === 'running').map((c) => c.id);
    const active = st.configured && st.guests.length ? (running.length === 2 ? 'both' : running[0] ?? 'none') : 'unknown';
    return {
      configured: st.configured,
      connected: st.connected,
      error: st.error,
      active,
      warning: active === 'both' ? 'Ollama and the training worker are both running on one 12 GB GPU. Turn one off.' : undefined,
      switching: this.switching,
      last: this.last,
      consumers: [
        { ...o, ollama },
        { ...t, worker: worker.data, workerError: worker.error, seenAgeSec, fresh: seenAgeSec !== undefined && seenAgeSec * 1000 < this.opts.workerFreshMs },
      ],
    };
  }
}

function errText(e: unknown): string {
  const err = e as any;
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return 'timed out';
  return err?.cause?.code ?? err?.message ?? String(e);
}

export function gpuOptions(): GpuOptions {
  return {
    ollamaVmid: config.gpu.ollamaVmid,
    trainerVmid: config.gpu.trainerVmid,
    workerStatusUrl: config.gpu.workerStatusUrl,
    stopTimeoutMs: 120_000,
    startTimeoutMs: 120_000,
    pollMs: 3000,
    workerCacheMs: 60_000,
    workerFreshMs: 15 * 60_000,
  };
}
