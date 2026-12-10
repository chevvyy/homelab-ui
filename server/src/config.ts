// Runtime configuration, read once from the environment.

const env = process.env;

function list(v: string | undefined): string[] {
  return (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

export const config = {
  // UI listener. In production it binds to loopback only: the Tailscale sidecar is the sole
  // client and prefixes every connection with a PROXY v1 header.
  uiHost: env.UI_HOST ?? '127.0.0.1',
  uiPort: Number(env.UI_PORT ?? 3000),
  // HTTPS listener (also PROXY-prefixed). Enabled when TLS_CERT and TLS_KEY point at files;
  // the plain listener then only redirects to https://.
  tlsPort: Number(env.TLS_PORT ?? 3443),
  tlsCert: env.TLS_CERT ?? '',
  tlsKey: env.TLS_KEY ?? '',
  // Probe listener (/healthz only), reachable by the kubelet.
  healthPort: Number(env.HEALTH_PORT ?? 8081),

  // "tailscale" (PROXY protocol + LocalAPI whois) or "dev" (no auth, local development only).
  authMode: (env.AUTH_MODE ?? 'tailscale') as 'tailscale' | 'dev',
  tsSocket: env.TS_SOCKET ?? '/var/run/tailscale/tailscaled.sock',
  // Tailscale logins allowed in. Empty = any user-owned (non-tagged) tailnet device.
  allowedLogins: list(env.ALLOWED_LOGINS),

  dataDir: env.DATA_DIR ?? './data',
  webDir: env.WEB_DIR ?? '../web/dist',
  // Desktop/Android app installers, baked into the image by CI (apps.yml). Missing dir = no downloads page.
  downloadsDir: env.DOWNLOADS_DIR ?? '../downloads',

  // Namespace the controller itself runs in (credential Secrets live here).
  selfNamespace: env.SELF_NAMESPACE ?? 'homelab-ui',
  // Namespace new apps deploy into by default.
  appsNamespace: env.APPS_NAMESPACE ?? 'homelab-apps',
  // Namespaces where write actions are refused even if RBAC would allow them.
  protectedNamespaces: list(env.PROTECTED_NAMESPACES ?? 'kube-system,kube-public,kube-node-lease'),
  protectedPrefixes: list(env.PROTECTED_PREFIXES ?? 'cattle-,fleet-'),

  // Pull secret copied into every namespace the controller deploys to.
  pullSecretName: env.PULL_SECRET_NAME ?? 'ghcr',

  publicDomain: env.PUBLIC_DOMAIN ?? 'howellsas.com',
  internalDomain: env.INTERNAL_DOMAIN ?? 'lan.howellsas.com',
  // Other domains that are only reachable from home / the tailnet (existing routes, display only).
  privateDomains: list(env.PRIVATE_DOMAINS ?? 'home.howellsas.com'),
  // cloudflared reaches Traefik on :80, so public routes use the "web" entrypoint too (verified).
  publicEntrypoint: env.PUBLIC_ENTRYPOINT ?? 'web',
  internalEntrypoint: env.INTERNAL_ENTRYPOINT ?? 'web',

  storageClass: env.STORAGE_CLASS ?? 'nfs-bulk',
  dbStorageClass: env.DB_STORAGE_CLASS ?? 'local-path',

  // Wildcard certificate Secret for *.<internalDomain>, copied into namespaces with Internal routes.
  lanTlsSecret: env.LAN_TLS_SECRET ?? 'lan-wildcard-tls',
  // Native UIs, linked from each section (reached over Tailscale via the LAN gateway).
  links: {
    rancher: env.RANCHER_URL ?? 'https://rancher.lan.howellsas.com',
    proxmox: env.PROXMOX_UI_URL ?? 'https://proxmox.lan.howellsas.com',
    truenas: env.TRUENAS_UI_URL ?? 'https://truenas.lan.howellsas.com',
  },
  githubOwner: env.GITHUB_OWNER ?? 'chevvyy',
  proxmoxPollMs: Number(env.PROXMOX_POLL_MS ?? 5000),

  // GPU page: the RTX 3060 sits in the k3s node `home`; Ollama (ns reminder-app) runs on it and
  // gpu-gate in front of it decides which app may load models. The controller reads Ollama
  // directly and sets the gate's owner on its admin port (both NetworkPolicy-limited to us).
  gpu: {
    node: env.GPU_NODE ?? 'home',
    vramBytes: Number(env.GPU_VRAM_MB ?? 12288) * 1024 * 1024,
    ollamaUrl: env.GPU_OLLAMA_URL ?? 'http://ollama.reminder-app.svc.cluster.local:11434',
    gateUrl: env.GPU_GATE_URL ?? 'http://gpu-gate.reminder-app.svc.cluster.local:8081',
    // Forecast's own engine (chevvyy/forecast-chat k8s/engine.yaml); the token is the Secret
    // forecast-engine-admin, which also exists in ns claude-sandbox.
    engineUrl: env.FORECAST_ENGINE_URL ?? 'http://forecast-engine.claude-sandbox.svc.cluster.local:8000',
    engineToken: env.FORECAST_ENGINE_TOKEN ?? '',
  },

  // Minecraft page (homelab-ops platform/minecraft/CONTRACT.md).
  minecraft: {
    namespace: env.MC_NAMESPACE ?? 'minecraft',
    node: env.MC_NODE ?? 'home',
    backupImage: env.MC_BACKUP_IMAGE ?? 'ghcr.io/chevvyy/pvc-backup:0.1.3',
    // Local development only: e.g. "127.0.0.1" when port-forwarding RCON; {id} is replaced.
    rconHost: env.MC_RCON_HOST ?? '',
  },
};

export function isProtectedNamespace(ns: string): boolean {
  return config.protectedNamespaces.includes(ns) || config.protectedPrefixes.some((p) => ns.startsWith(p));
}
