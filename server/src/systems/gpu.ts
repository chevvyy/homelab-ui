// GPU switch: the RTX 3060 sits in the k3s node `home`. One Ollama (ns reminder-app) runs on it
// and holds one model at a time, so the apps that use it (reminder app, quiz helper) evict each
// other. gpu-gate sits in front of Ollama: each app talks to gpu-gate/<app>, and while an owner is
// set only the owner may load models (others get a 503).
//
// Forecast is different: its model is the forecast-engine champion, run by the forecast-engine
// Deployment (ns claude-sandbox) on the same node (time-sliced GPU slot), not by Ollama. Its model
// is fixed (the engine picks the best champion). The engine uses VRAM only while switched on
// (POST /gpu with a token), so the card holds exactly one active model at a time:
// giving the GPU to Forecast = gate owner forecast, unload every Ollama model, switch the engine
// on; any other choice switches the engine off.
//
// Giving the GPU to an Ollama app = set the gate's owner, switch the engine off, unload every
// other model, then load and pin the app's model. "Shared" = no owner (first come, first served,
// like plain Ollama; the engine stays off).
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
  // The app's model runs in its own engine (not Ollama), switched with POST {engineUrl}/gpu.
  engine?: boolean;
}

export const GPU_APPS: GpuAppDef[] = [
  { id: 'reminder', label: 'Reminder app', description: 'Team ReminderApp backend: how-to guides with web research.', defaultModel: 'qwen3:8b', fixedModel: true, wired: true },
  { id: 'forecast', label: 'Forecast', description: 'forecast.howellsas.com stock predictor: the best forecast-engine champion, picked for the app (no model choice). Runs on CPU unless it has the GPU.', defaultModel: 'forecast-engine champion', fixedModel: true, wired: true, engine: true },
  // Reaches the gate over quiz-ai.lan.howellsas.com (Traefik route in chevvyy/reminder-app k8s/gpu-gate).
  { id: 'quiz', label: 'Quiz helper', description: 'quiz-assistant (Proxmox LXC 201): sends a picture to the vision model via quiz-ai.lan.howellsas.com.', defaultModel: 'qwen2.5vl:7b', wired: true },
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
  // forecast-engine (GET/POST /gpu); the token authorises POST.
  engineUrl: string;
  engineToken: string;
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

interface EngineGpu {
  active: boolean;
  run: string;
  since: string | null;
  error: string | null;
  calls: number;
  last_ms: number | null;
  vram_mb: number | null;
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
  private engineError?: string;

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

  private engineApp(): GpuAppDef | undefined {
    return this.opts.apps.find((a) => a.engine);
  }

  // ---- HTTP helpers -----------------------------------------------------------------------------

  private async call(url: string, method = 'GET', body?: unknown, ms = 5000, extraHeaders: Record<string, string> = {}): Promise<any> {
    const res = await this.deps.fetch(url, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: body === undefined ? (Object.keys(extraHeaders).length ? extraHeaders : undefined) : { 'content-type': 'application/json', ...extraHeaders },
      signal: AbortSignal.timeout(ms),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const msg = data?.error ?? data?.detail;
      throw new Error(msg ? `HTTP ${res.status}: ${msg}` : `HTTP ${res.status}`);
    }
    return res.json();
  }

  private async engineState(): Promise<EngineGpu> {
    return this.call(`${this.opts.engineUrl}/gpu`, 'GET', undefined, 4000);
  }

  // Starting loads CUDA and the model in a worker process (a few seconds; 90 s cap in the engine).
  private async engineSwitch(on: boolean): Promise<EngineGpu> {
    return this.call(`${this.opts.engineUrl}/gpu`, 'POST', { on }, on ? 120_000 : 30_000, { 'x-engine-token': this.opts.engineToken });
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
    const want = this.owner();
    try {
      const st = await this.call(`${this.opts.gateUrl}/state`, 'GET', undefined, 4000);
      if ((st?.owner ?? null) !== want) await this.pushOwner(want);
      this.gateError = undefined;
    } catch (e) {
      this.gateError = `Couldn't reach gpu-gate: ${errText(e)}`;
    }
    // The engine forgets its GPU state on restart, and must not hold VRAM for a non-owner.
    const ea = this.engineApp();
    if (!ea) return;
    try {
      const st = await this.engineState();
      const on = want === ea.id;
      if (st.active !== on) await this.engineSwitch(on);
      this.engineError = undefined;
    } catch (e) {
      this.engineError = `${ea.label} engine: ${errText(e)}`;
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

  // Engine off whenever the GPU goes to anyone but the engine app. A failure is reported, not
  // fatal: the reconcile loop keeps trying, and the engine's model is tiny next to an LLM.
  private async engineOff(): Promise<string> {
    const ea = this.engineApp();
    if (!ea) return '';
    try {
      const st = await this.engineState();
      if (!st.active) return '';
      this.step(`Taking the GPU from ${ea.label}`);
      await this.engineSwitch(false);
      return '';
    } catch (e) {
      return ` (Couldn't switch ${ea.label} off the GPU yet: ${errText(e)}; retried every 30 s.)`;
    }
  }

  private async share(): Promise<string> {
    this.step('Opening the GPU to every app');
    await this.pushOwner(null).catch((e) => {
      throw new GpuError(`Couldn't reach gpu-gate, nothing changed: ${errText(e)}`);
    });
    this.deps.setSetting(OWNER_KEY, null);
    const note = await this.engineOff();
    return `The GPU is shared again: whichever app asks first loads its model.${note}`;
  }

  private async giveToEngine(a: GpuAppDef): Promise<string> {
    this.step('Checking the engine');
    await this.engineState().catch((e) => {
      throw new GpuError(`Couldn't reach the ${a.label} engine, nothing changed: ${errText(e)}`);
    });
    this.step('Blocking the other apps');
    const prev = this.owner();
    await this.pushOwner(a.id).catch((e) => {
      throw new GpuError(`Couldn't reach gpu-gate, nothing changed: ${errText(e)}`);
    });
    this.deps.setSetting(OWNER_KEY, a.id);
    try {
      const loaded = await this.ps();
      for (const m of loaded) {
        this.step(`Unloading ${m.name}`);
        await this.unload(m.name);
      }
      this.step(`Loading the ${a.label} model onto the GPU`);
      const st = await this.engineSwitch(true);
      if (!st.active) throw new Error(st.error ?? 'the engine did not switch on');
      const vram = st.vram_mb != null ? `, ${st.vram_mb} MiB of VRAM` : '';
      return `${a.label} has the GPU: model ${st.run} runs on it (the only model on the card${vram}). The other apps get a "GPU is assigned" error until you switch back.`;
    } catch (e) {
      throw new GpuError(
        `${a.label} now owns the GPU, but starting its model on the GPU failed: ${errText(e)}. ` +
          `It keeps forecasting on CPU. Previous owner: ${prev ? this.app(prev)?.label ?? prev : 'shared'}.`,
      );
    }
  }

  private async giveTo(id: string): Promise<string> {
    const a = this.app(id)!;
    if (a.engine) return this.giveToEngine(a);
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
    const note = await this.engineOff();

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
      return `${a.label} has the GPU: ${model} is loaded (${where}). The other apps get a "GPU is assigned" error until you switch back.${note}`;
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
    if (a.engine) throw new GpuError(`${a.label} runs one model, picked for it (the best forecast-engine champion); it can't be changed.`);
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
    const ea = this.engineApp();
    const [ps, tags, gate, eng] = await Promise.all([
      this.ps().then((v) => ({ v }), (e) => ({ error: `Couldn't reach Ollama: ${errText(e)}` }) as { v?: PsModel[]; error: string }),
      this.tags().then((v) => ({ v }), () => ({ v: [] as { name: string; size: number }[] })),
      this.call(`${this.opts.gateUrl}/state`, 'GET', undefined, 4000).then(
        (v) => ({ v: v as { owner: string | null; ownerSince?: string; stats?: Record<string, GateStats> } }),
        (e) => ({ error: `Couldn't reach gpu-gate: ${errText(e)}` }) as { v?: undefined; error: string },
      ),
      ea
        ? this.engineState().then((v) => ({ v }), (e) => ({ error: `${ea.label} engine: ${errText(e)}` }) as { v?: EngineGpu; error: string })
        : Promise.resolve({ v: undefined } as { v?: EngineGpu; error?: string }),
    ]);
    const engVram = eng.v?.active ? Math.max(0, eng.v.vram_mb ?? 0) * 1024 * 1024 : 0;
    const loaded = 'v' in ps && ps.v ? ps.v : [];
    const owner = this.owner();
    const gateOwner = gate.v?.owner ?? null;
    const node = this.deps.node();
    const vramUsed = loaded.reduce((s, m) => s + m.size_vram, 0) + engVram;
    const apps = this.opts.apps.map((a) => {
      if (a.engine) {
        return {
          id: a.id,
          label: a.label,
          description: a.description,
          model: eng.v?.run ?? a.defaultModel,
          fixedModel: true,
          engine: true,
          wired: a.wired,
          wiredHint: a.wiredHint,
          installed: !!eng.v,
          loaded: eng.v?.active ? { size: engVram, sizeVram: engVram } : undefined,
          owner: owner === a.id,
          device: eng.v?.active ? 'gpu' : 'cpu',
          engineError: eng.v?.error ?? undefined,
        };
      }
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
      loaded: [
        ...loaded.map((m) => ({ name: m.name, size: m.size, sizeVram: m.size_vram, expiresAt: m.expires_at, app: apps.find((a) => a.wired && !('engine' in a) && a.model === m.name)?.id ?? (owner && !this.app(owner)?.engine ? owner : undefined) })),
        ...(ea && eng.v?.active ? [{ name: eng.v.run, size: engVram, sizeVram: engVram, app: ea.id }] : []),
      ],
      installed: tags.v,
      apps,
      ollamaError: 'error' in ps ? ps.error : undefined,
      gateError: ('error' in gate ? gate.error : undefined) ?? this.gateError,
      engineError: ('error' in eng ? eng.error : undefined) ?? this.engineError,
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
    engineUrl: config.gpu.engineUrl,
    engineToken: config.gpu.engineToken,
    nodeName: config.gpu.node,
    vramBytes: config.gpu.vramBytes,
    apps: GPU_APPS,
    loadTimeoutMs: 180_000,
    reconcileMs: 30_000,
  };
}
