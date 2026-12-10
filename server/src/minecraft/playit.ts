// playit.gg tunnels, using the agent's own secret key (Secret minecraft/playit-agent, key
// secretKey) the same way the open-source agent does: POST https://api.playit.gg/<path>, header
// `Authorization: Agent-Key <secret>`, envelope {status: success|fail|error, data}.
// - list:   /v1/agents/rundata (what the agent polls every 3 s; always allowed for an agent key)
// - create: /v1/tunnels/create (only accepted for self-managed agents; otherwise playit answers
//           auth/AgentNotSelfManaged and the UI shows the guided dashboard steps instead)
// - retarget: /v1/tunnels/config (local_ip/local_port fields), delete: /tunnels/delete
// The key is read server-side, cached briefly and never logged or returned.
import type { Fetch } from './versions.js';

export const PLAYIT_DASHBOARD = 'https://playit.gg/account/tunnels';

export interface PlayitTunnel {
  id: string;
  name: string;
  address: string;
  type: string | null;
  typeDisplay?: string;
  portType: string;
  localIp?: string;
  localPort?: number;
  disabled?: string | null;
}

export interface PlayitState {
  configured: boolean;
  agentId?: string;
  accountStatus?: string;
  selfManaged?: boolean;
  premium?: boolean;
  tunnels: PlayitTunnel[];
  pending: { id: string; name: string; status: string }[];
  notices: { priority: string; message: string; link?: string }[];
  error?: string;
}

export class PlayitError extends Error {
  constructor(
    message: string,
    public code: string,
    public status = 502,
  ) {
    super(message);
  }
}

const AUTH_MANUAL = ['AgentNotSelfManaged', 'SelfManagedAgentCanOnlyAffectSelf', 'InvalidAuthType', 'ScopeNotAllowed', 'NotAllowedWithReadOnly'];

export class Playit {
  private rundataCache?: { at: number; state: PlayitState };
  constructor(
    private deps: { fetch: (url: string, init: { method: string; headers: Record<string, string>; body: string }) => ReturnType<Fetch>; secret: () => Promise<string | undefined>; now?: () => number },
    private base = 'https://api.playit.gg',
  ) {}

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  private async call<T>(path: string, body: unknown): Promise<T> {
    const key = (await this.deps.secret())?.trim();
    if (!key) throw new PlayitError('The playit agent key is not available to the controller (Secret minecraft/playit-agent, key secretKey).', 'NoKey', 503);
    let res;
    try {
      res = await this.deps.fetch(`${this.base}${path}`, { method: 'POST', headers: { Authorization: `Agent-Key ${key}`, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body ?? {}) });
    } catch (e: any) {
      throw new PlayitError(`Could not reach api.playit.gg: ${e?.cause?.code ?? e?.message ?? e}`, 'Network');
    }
    let data: any;
    try {
      data = await res.json();
    } catch {
      throw new PlayitError(`api.playit.gg answered HTTP ${res.status} without JSON`, 'BadResponse');
    }
    if (data?.status === 'success') return data.data as T;
    if (data?.status === 'fail') {
      const code = typeof data.data === 'string' ? data.data : JSON.stringify(data.data);
      throw new PlayitError(failMessage(code), code, 422);
    }
    if (data?.status === 'error') {
      const type = data.data?.type;
      const msg = data.data?.message ?? '';
      if (type === 'auth') throw new PlayitError(msg === 'InvalidAgentKey' ? 'playit rejected the agent key (InvalidAgentKey).' : `playit refused: ${msg}`, String(msg), res.status === 401 ? 401 : 403);
      throw new PlayitError(`playit error: ${type} ${typeof msg === 'string' ? msg : JSON.stringify(data.data)}`.trim(), String(type));
    }
    if (res.status === 429) throw new PlayitError('playit rate limit; try again in a minute.', 'RateLimited', 429);
    throw new PlayitError(`api.playit.gg answered HTTP ${res.status}`, 'BadResponse');
  }

  invalidate() {
    this.rundataCache = undefined;
  }

  async state(maxAgeMs = 10_000): Promise<PlayitState> {
    if (this.rundataCache && this.now() - this.rundataCache.at < maxAgeMs) return this.rundataCache.state;
    let state: PlayitState;
    try {
      const d: any = await this.call('/v1/agents/rundata', {});
      state = {
        configured: true,
        agentId: d.agent_id,
        accountStatus: d.permissions?.account_status,
        selfManaged: d.permissions?.is_self_managed,
        premium: d.permissions?.has_premium,
        tunnels: (d.tunnels ?? []).map(toTunnel),
        pending: (d.pending ?? []).map((p: any) => ({ id: p.id, name: p.name, status: p.status_msg })),
        notices: (d.notices ?? []).map((n: any) => ({ priority: n.priority, message: n.message, link: n.resolve_link ?? undefined })),
      };
    } catch (e) {
      const err = e as PlayitError;
      state = { configured: err.code !== 'NoKey', tunnels: [], pending: [], notices: [], error: err.message };
    }
    this.rundataCache = { at: this.now(), state };
    return state;
  }

  // Creates a Minecraft Java tunnel to localIp:localPort on this agent. Returns {manual} when the
  // key may not create tunnels, with the steps to do it on the dashboard instead.
  async create(name: string, localIp: string, localPort = 25565): Promise<{ id: string } | { manual: true; reason: string; steps: string[]; url: string }> {
    const st = await this.state(0);
    if (st.error) throw new PlayitError(st.error, 'Unavailable', 503);
    try {
      const r: any = await this.call('/v1/tunnels/create', {
        name,
        ports: { type: 'tunnel-type', details: 'minecraft-java' },
        origin: { type: 'agent', data: { agent_id: st.agentId ?? null, config: { fields: [{ name: 'local_ip', value: localIp }, { name: 'local_port', value: String(localPort) }] } } },
        enabled: true,
        alloc: { type: 'region', details: { region: 'global', port: null } },
        firewall_id: null,
      });
      this.invalidate();
      return { id: String(r?.id ?? '') };
    } catch (e) {
      const err = e as PlayitError;
      if (AUTH_MANUAL.includes(err.code) || err.code === 'RequiresVerifiedAccount') {
        return { manual: true, reason: err.message, url: PLAYIT_DASHBOARD, steps: manualSteps(name, localIp, localPort) };
      }
      throw e;
    }
  }

  async retarget(tunnelId: string, localIp: string, localPort = 25565) {
    await this.call('/v1/tunnels/config', { tunnel_id: tunnelId, new_agent_id: null, new_config: { fields: [{ name: 'local_ip', value: localIp }, { name: 'local_port', value: String(localPort) }] } });
    this.invalidate();
  }

  async remove(tunnelId: string) {
    await this.call('/tunnels/delete', { tunnel_id: tunnelId });
    this.invalidate();
  }
}

function toTunnel(t: any): PlayitTunnel {
  const fields: { name: string; value: string }[] = t.agent_config?.fields ?? [];
  const f = (n: string) => fields.find((x) => x.name === n)?.value;
  const port = f('local_port');
  return { id: String(t.id), name: t.name ?? '', address: t.display_address ?? '', type: t.tunnel_type ?? null, typeDisplay: t.tunnel_type_display, portType: t.port_type ?? 'tcp', localIp: f('local_ip'), localPort: port ? Number(port) : undefined, disabled: t.disabled_reason ?? null };
}

export function manualSteps(name: string, localIp: string, localPort = 25565): string[] {
  return [
    `Open ${PLAYIT_DASHBOARD} (signed in to Dev's playit account) and choose "Add tunnel".`,
    'Tunnel type: Minecraft Java (game). Region: Global (free).',
    'Agent: the homelab agent (the one running in the cluster, ns minecraft).',
    `Local address: ${localIp}, local port: ${localPort}. Name: ${name}.`,
    'Save. The agent picks it up within seconds; this page links it to the server automatically by its local address.',
  ];
}

function failMessage(code: string): string {
  const map: Record<string, string> = {
    RequiresPlayitPremium: 'This needs playit Premium.',
    RegionRequiresPlayitPremium: 'Regional tunnels need playit Premium (Global is free).',
    PublicPortRequiresPlayitPremium: 'Choosing the public port needs playit Premium.',
    AccountPortLimitReached: 'The playit account has used all its free tunnel ports.',
    InvalidTunnelConfig: 'playit rejected the tunnel settings.',
    RequiresVerifiedAccount: 'The playit account needs a verified email first.',
    AgentVersionTooOld: 'The playit agent is too old for this; update the playit Deployment image.',
    TunnelNotFound: 'That tunnel no longer exists on playit.',
  };
  return map[code] ?? `playit said: ${code}`;
}
