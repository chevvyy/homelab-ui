// GPU switch: the RTX 3060 sits in the k3s node `home`. One Ollama (ns reminder-app) runs on it
// and holds one model at a time, so the apps that use it (reminder app, forecast chat, quiz
// helper) evict each other. gpu-gate sits in front of Ollama: each app talks to
// gpu-gate/<app>, and while an owner is set only the owner may load models (others get a 503).
//
// Giving the GPU to an app = set the gate's owner, unload every other model, then load and pin
// the app's model. "Shared" = no owner (first come, first served, like plain Ollama).
// The owner and per-app models persist in SQLite; a reconcile loop re-pushes the owner to the
// gate, whose state is in memory only.
// HTTP and storage go through injected deps so the logic is testable without a cluster.
import { config } from '../config.js';

export interface GpuAppDef {
  id: string;
  label: string;
  description: string;
  defaultModel: string;
  // The app picks its own model in its own config (the controller only shows it).
  fixedModel?: boolean;
  // false = the app can't reach gpu-gate yet; giving it the GPU would only block the others.
  wired: boolean;
  wiredHint?: string;
}

export const GPU_APPS: GpuAppDef[] = [
  { id: 'reminder', label: 'Reminder app', description: 'Team ReminderApp backend: how-to guides with web research.', defaultModel: 'qwen3:8b', fixedModel: true, wired: true },
  { id: 'forecast', label: 'Forecast chat', description: 'forecast.howellsas.com multi-model chat (local models).', defaultModel: 'qwen2.5:14b-instruct-q4_1', wired: true },
  {
    id: 'quiz',
    label: 'Quiz helper',
    description: 'quiz-assistant (Proxmox LXC 201).',
    defaultModel: 'qwen3:8b',
    wired: false,
    wiredHint: 'The quiz helper runs on the Proxmox LXC and cannot reach the in-cluster gate yet (it needs a LAN path to gpu-gate). Until then it can’t use this GPU.',
  },
];

type FetchInit = { method?: string; body?: string; headers?: Record<string, string>; signal: AbortSignal };
type FetchRes = { ok: boolean; status: number; json(): Promise<any> };

export interface GpuDeps {
  fetch(url: string, init: FetchInit): Promise<FetchRes>;
  getSetting(key: string): string | undefined;
  setSetting(key: string, value: string | null): void;
  // The GPU node from the k8s cache (undefined if it isn't there).
  node(): { name: string; ready: boolean; gpus: number } | undefined;
  now(): number;
  audit(user: string, action: string, target: string, ok: boolean, detail?: unknown): void;
}

export interface GpuOptions {
  ollamaUrl: string;
  gateUrl: string;
  nodeName: string;
  vramBytes: number;
  apps: GpuAppDef[];
  loadTimeoutMs: number; // a cold 14B load from disk takes ~30-60 s
  reconcileMs: number;
}

export interface Switching {
  to: string | null;
  step: string;
  startedAt: number;
  user: string;
}

export interface SwitchResult {
  to: string | null;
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

interface GateStats {
  requests: number;
  gpuCalls: number;
  blocked: number;
  lastSeen: string | null;
  lastBlocked: string | null;
}

interface PsModel {
  name: string;
  size: number;
  size_vram: number;
  expires_at?: string;
}

const OWNER_KEY = 'gpu.owner';
const modelKey = (id: string) => `gpu.model.${id}`;

export class Gpu {
  switching?: Switching;
  last?: SwitchResult;
  private task?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private gateError?: string;

  constructor(
    private deps: GpuDeps,
    private opts: GpuOptions,
  ) {}

  private app(id: string): GpuAppDef | undefined {
    return this.opts.apps.find((a) => a.id === id);
  }

  owner(): string | null {
    const o = this.deps.getSetting(OWNER_KEY);
    return o && this.app(o) ? o : null;
  }

  model(id: string): string {
    const a = this.app(id);
    if (!a) return '';
    return (!a.fixedModel && this.deps.getSetting(modelKey(id))) || a.defaultModel;
  }

  // ---- HTTP helpers -----------------------------------------------------------------------------

  private async call(url: string, method = 'GET', body?: unknown, ms = 5000): Promise<any> {
    const res = await this.deps.fetch(url, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(ms),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data?.error ? `HTTP ${res.status}: ${data.error}` : `HTTP ${res.status}`);
    }
    return res.json();
  }

  private async ps(): Promise<PsModel[]> {
    const data = await this.call(`${this.opts.ollamaUrl}/api/ps`, 'GET', undefined, 4000);
    return ((data?.models ?? []) as any[]).map((m) => ({ name: String(m.name ?? m.model ?? '?'), size: Number(m.size ?? 0), size_vram: Number(m.size_vram ?? 0), expires_at: m.expires_at }));
  }

  private async tags(): Promise<{ name: string; size: number }[]> {
    const data = await this.call(`${this.opts.ollamaUrl}/api/tags`, 'GET', undefined, 4000);
    return ((data?.models ?? []) as any[]).map((m) => ({ name: String(m.name ?? m.model ?? '?'), size: Number(m.size ?? 0), families: m.details?.families as string[] | undefined }))
      // Embedding-only models can't be an app's chat model.
      .filter((m) => !(m.families ?? []).some((f) => /bert/i.test(f)))
      .map(({ name, size }) => ({ name, size }));
  }

  private async pushOwner(owner: string | null) {
    await this.call(`${this.opts.gateUrl}/state`, 'PUT', { owner }, 4000);
  }

  // keep_alive 0 unloads now; -1 keeps the model loaded until something else replaces it.
  private async unload(model: string) {
    await this.call(`${this.opts.ollamaUrl}/api/generate`, 'POST', { model, keep_alive: 0 }, 30_000);
  }

  private async load(model: string) {
    await this.call(`${this.opts.ollamaUrl}/api/generate`, 'POST', { model, keep_alive: -1 }, this.opts.loadTimeoutMs);
  }

  // ---- Reconcile: the gate forgets its owner on restart --------------------------------------

  start() {
    if (this.timer) return;
    const tick = () => void this.reconcile();
    tick();
    this.timer = setInterval(tick, this.opts.reconcileMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async reconcile() {
    if (this.switching) return;
    try {
      const st = await this.call(`${this.opts.gateUrl}/state`, 'GET', undefined, 4000);
      const want = this.owner();
      if ((st?.owner ?? null) !== want) await this.pushOwner(want);
      this.gateError = undefined;
    } catch (e) {
      this.gateError = `Couldn't reach gpu-gate: ${errText(e)}`;
    }
  }

  // ---- Switch ---------------------------------------------------------------------------------

  // Validates and starts a switch in the background; GET /api/gpu shows its progress.
  // to = app id, or null for shared.
  begin(to: string | null, user: string): { switching: Switching } {
    if (to !== null) {
      const a = this.app(to);
      if (!a) throw new GpuError(`Unknown app "${to}" (use one of: ${this.opts.apps.map((x) => x.id).join(', ')}).`, 404);
      if (!a.wired) throw new GpuError(`${a.label} can't reach the GPU yet, so giving it the GPU would only block the other apps. ${a.wiredHint ?? ''}`.trim());
    }
    if (this.switching) throw new GpuError('A GPU switch is already in progress. Wait for it to finish.', 409);
    this.switching = { to, step: 'Starting', startedAt: this.deps.now(), user };
    this.task = this.run(to, user);
    return { switching: this.switching };
  }

  // Waits for the background switch (tests and shutdown only).
  async settle() {
    await this.task;
  }

  private step(s: string) {
    if (this.switching) this.switching.step = s;
  }

  private async run(to: string | null, user: string) {
    let ok = false;
    let message = '';
    try {
      message = to === null ? await this.share() : await this.giveTo(to);
      ok = true;
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    } finally {
      this.last = { to, ok, message, at: this.deps.now() };
      this.switching = undefined;
      this.deps.audit(user, 'gpu.switch.done', `gpu/${to ?? 'shared'}`, ok, message);
    }
  }

  private async share(): Promise<string> {
    this.step('Opening the GPU to every app');
    await this.pushOwner(null).catch((e) => {
      throw new GpuError(`Couldn't reach gpu-gate, nothing changed: ${errText(e)}`);
    });
    this.deps.setSetting(OWNER_KEY, null);
    return 'The GPU is shared again: whichever app asks first loads its model.';
  }

  private async giveTo(id: string): Promise<string> {
    const a = this.app(id)!;
    const model = this.model(id);
    // Check the model exists before blocking anyone.
    this.step('Checking the model');
    const installed = await this.tags().catch((e) => {
      throw new GpuError(`Couldn't reach Ollama, nothing changed: ${errText(e)}`);
    });
    if (!installed.some((m) => m.name === model)) throw new GpuError(`${model} is not installed in Ollama, nothing changed. Pick an installed model for ${a.label}.`);

    // Gate first, so no other app can grab the GPU between the unload and the load.
    this.step(`Blocking the other apps`);
    const prev = this.owner();
    await this.pushOwner(id).catch((e) => {
      throw new GpuError(`Couldn't reach gpu-gate, nothing changed: ${errText(e)}`);
    });
    this.deps.setSetting(OWNER_KEY, id);

    try {
      const loaded = await this.ps();
      for (const m of loaded.filter((m) => m.name !== model)) {
        this.step(`Unloading ${m.name}`);
        await this.unload(m.name);
      }
      this.step(`Loading ${model}`);
      await this.load(model);
      const now = await this.ps();
      const m = now.find((x) => x.name === model);
      if (!m) throw new Error(`${model} did not show up as loaded`);
      const onGpu = m.size > 0 ? m.size_vram / m.size : 1;
      const where = onGpu >= 0.999 ? '100% on the GPU' : `${Math.round(onGpu * 100)}% on the GPU, the rest spilled to CPU (slower)`;
      return `${a.label} has the GPU: ${model} is loaded (${where}). The other apps get a "GPU is assigned" error until you switch back.`;
    } catch (e) {
      // The gate already points at the new owner; say so rather than silently rolling back,
      // since the old owner's model may already be unloaded.
      throw new GpuError(
        `${a.label} now owns the GPU, but loading ${model} failed: ${errText(e)}. ` +
          `It will load on ${a.label}'s next request. Previous owner: ${prev ? this.app(prev)?.label ?? prev : 'shared'}.`,
      );
    }
  }

  setModel(id: string, model: string, user: string, installed: string[]) {
    const a = this.app(id);
    if (!a) throw new GpuError(`Unknown app "${id}".`, 404);
    if (a.fixedModel) throw new GpuError(`${a.label} picks its model in its own config (AI_MODEL); the controller only shows it.`);
    if (!installed.includes(model)) throw new GpuError(`${model} is not installed in Ollama.`);
    this.deps.setSetting(modelKey(id), model);
    this.deps.audit(user, 'gpu.model', `gpu/${id}`, true, model);
    return { id, model };
  }

  async installedModels(): Promise<string[]> {
    return (await this.tags()).map((m) => m.name);
  }

  // ---- Read side ------------------------------------------------------------------------------

  async view() {
    const [ps, tags, gate] = await Promise.all([
      this.ps().then((v) => ({ v }), (e) => ({ error: `Couldn't reach Ollama: ${errText(e)}` }) as { v?: PsModel[]; error: string }),
      this.tags().then((v) => ({ v }), () => ({ v: [] as { name: string; size: number }[] })),
      this.call(`${this.opts.gateUrl}/state`, 'GET', undefined, 4000).then(
        (v) => ({ v: v as { owner: string | null; ownerSince?: string; stats?: Record<string, GateStats> } }),
        (e) => ({ error: `Couldn't reach gpu-gate: ${errText(e)}` }) as { v?: undefined; error: string },
      ),
    ]);
    const loaded = 'v' in ps && ps.v ? ps.v : [];
    const owner = this.owner();
    const gateOwner = gate.v?.owner ?? null;
    const node = this.deps.node();
    const vramUsed = loaded.reduce((s, m) => s + m.size_vram, 0);
    const apps = this.opts.apps.map((a) => {
      const model = this.model(a.id);
      const lm = loaded.find((m) => m.name === model);
      return {
        id: a.id,
        label: a.label,
        description: a.description,
        model,
        fixedModel: !!a.fixedModel,
        wired: a.wired,
        wiredHint: a.wiredHint,
        installed: tags.v.some((t) => t.name === model),
        loaded: lm && a.wired ? { size: lm.size, sizeVram: lm.size_vram, expiresAt: lm.expires_at } : undefined,
        owner: owner === a.id,
        stats: gate.v?.stats?.[a.id],
      };
    });
    const warnings: string[] = [];
    if (node && !node.ready) warnings.push(`GPU node ${node.name} is not Ready.`);
    if (!node) warnings.push(`GPU node ${this.opts.nodeName} is not in the cluster.`);
    if (gate.v && gateOwner !== owner) warnings.push(`gpu-gate says the owner is ${gateOwner ?? 'shared'} but the controller has ${owner ?? 'shared'}; it is re-synced within 30 s.`);
    return {
      owner,
      ownerSince: gate.v?.ownerSince,
      switching: this.switching,
      last: this.last,
      node: node ?? { name: this.opts.nodeName, ready: false, gpus: 0 },
      vramBytes: this.opts.vramBytes,
      vramUsed,
      loaded: loaded.map((m) => ({ name: m.name, size: m.size, sizeVram: m.size_vram, expiresAt: m.expires_at, app: owner ?? apps.find((a) => a.wired && a.model === m.name)?.id })),
      installed: tags.v,
      apps,
      ollamaError: 'error' in ps ? ps.error : undefined,
      gateError: ('error' in gate ? gate.error : undefined) ?? this.gateError,
      warnings,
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
    ollamaUrl: config.gpu.ollamaUrl,
    gateUrl: config.gpu.gateUrl,
    nodeName: config.gpu.node,
    vramBytes: config.gpu.vramBytes,
    apps: GPU_APPS,
    loadTimeoutMs: 180_000,
    reconcileMs: 30_000,
  };
}
