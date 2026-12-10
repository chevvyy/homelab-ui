# homelab-ui: working context

Read this first in any new session instead of re-reading chat. Keep it current.

## Ask (2026-10-12)
- Build the **web app** from the user's "Homelab Control Plane" roadmap (`source-roadmap.txt`,
  weeks 1–2 only). **Do not build weeks 3–4** (Tauri desktop or iPhone app, device pairing, ntfy).
- One UI to monitor the 3 systems and deploy and manage apps on them. It does not need to match
  Rancher (already installed); the goals are easy deploys and ease of use.
- User wants questions asked up front, and my own roadmap (`ROADMAP.md`).

## Source roadmap essentials (weeks 1–2)
- Stack: Node + Fastify (TS) backend; React + Vite + TanStack Query frontend served by the
  backend; one container; SQLite on a small PVC; one WebSocket pushes diffs.
- k8s: @kubernetes/client-node informers (Namespaces, Deployments, ReplicaSets, Pods, Services,
  Ingresses, IngressRoutes, PVCs, Events). Handle 410 Gone by relisting.
- Proxmox: REST with an API token, polling /cluster/resources every 5 s; VM and LXC start,
  shutdown and stop.
- TrueNAS: JSON-RPC 2.0 WebSocket with an API key (pin the API version); pools, datasets,
  subscribing to alert.list.
- App = labels `homelab.io/app=<name>`, `homelab.io/managed=true`; source in an annotation.
- Deploy sources: pasted YAML (server-side dry-run, then SSA with a fixed field manager), image
  form (registry existence check; Deployment, Service, PVC and route), GitHub repo (tarball pinned
  to SHA; detect kustomization.yaml > k8s/ or deploy/ > Dockerfile).
- Manage: restart, scale, edit env, logs, rollback to the previous ReplicaSet, delete by label
  (keep volumes on by default).
- Exposure toggle: Internal (`<app>.lan.howellsas.com`, Tailscale only) / Public
  (`<app>.howellsas.com`) / Off. Custom hostname with a collision check.
- Linking: inject `<TARGET>_URL` and `<TARGET>_HOST`, then roll; warn when deleting a dependency.
- Errors in plain language: ImagePullBackOff, CrashLoopBackOff (exit code and last 20 log lines),
  Pending, OOMKilled; 409, 422 and 403 normalized; rollout deadline leads to a rollback offer.
- Polish: home dashboard, Ctrl+K palette, phone layout, nightly SQLite backup.
- Wrap-up: move share-app under management, restart-safety test, token rotation in the UI,
  README, tag v0.1.
- One sign-in; every system credential stays server-side, encrypted in SQLite.

## Cluster facts I verified (2026-10-12)
- k3s v1.36.3, 4 nodes (Traefik LB IPs 192.168.0.155/.197/.204/.26). Rancher installed (cattle-*).
- My SA `claude:claude`: full namespaced rights in claude-sandbox and can **list pods in all
  namespaces**. It **cannot** create ClusterRoles, list nodes, StorageClasses or IngressClasses.
- Traefik (kube-system) has only the `web` and `websecure` entrypoints, so **no Tailscale-only
  entrypoint exists**. CRDs: traefik.io/v1alpha1 IngressRoute and Middleware are available.
- cloudflared (2 replicas) runs in ns `cloudflare`. Per the runbook, *.howellsas.com already
  reaches Traefik.
- Tailscale runs as a DaemonSet on all 4 nodes (ns `tailscale`).
- Storage: **csi-driver-nfs** (`nfs-bulk`) and `local-path`. democratic-csi is not installed,
  even though the roadmap assumes it.
- cert-manager is installed.
- Other namespaces: arr, forecast-chat, networking (empty), cloudflare, tailscale.

## Constraints from CLAUDE.md
- I deploy only into `claude-sandbox` (restricted PSS, with requests and limits). Cluster-scoped
  or kube-system changes go to the user.
- Images: GHCR `ghcr.io/chevvyy/<app>` through GitHub Actions; the repo is private,
  `chevvyy/<app>`.
- Secrets go in k8s Secrets, never in chat or the repo. Never print the GitHub token.

## Decisions / answers
(fill in as the user answers the questions in ROADMAP.md §Open questions)
- Q1: The 3 systems are k3s (4 nodes), Proxmox (a single machine, 192.168.0.36, probably :8006) and TrueNAS.
- Q2: The wrapper runs in a new namespace `homelab-ui`. The user applies the RBAC I write.
- Q3: Apps deploy to a new namespace (I picked `homelab-apps`). GHCR pulls must work in other
  namespaces too, so sync the pull secret into them.
- Q4: The wrapper's hostname is `controller.howellsas.com`.
- Q5: Tailscale-only, but routed through Traefik (IngressRoute + Middleware). No extra TLS
  verification work needed.
- Q6: Public = just a route on `<app>.howellsas.com`. No Cloudflare API or DNS automation.
- Q7: Proxmox: read access plus power (start, shutdown, stop) and snapshot. The user creates the
  API token.
- Q8: TrueNAS is **view-only** (pools, datasets, alerts). Keep it simple.
- Q9: Build wherever is best. The user allowed reusing my GitHub token, but it must never be
  stored elsewhere or given to deployed apps.
- Q10: Sign-in uses Tailscale identity (no password).
- Q11: Storage: nfs-bulk by default, local-path for databases.
- Q12: Display everything in all namespaces; existing apps stay in their namespaces.
- Q13: Build straight through. Check in only for major items or when stuck, and give the user
  exact step-by-step tasks.

## Findings after answers (2026-10-12)
- **Traefik never sees client IPs.** Tested: requests through the LB IPs arrive as 10.42.x.0
  (node/flannel) and tunnel requests as the cloudflared pod IP. Cause: externalTrafficPolicy=Cluster
  plus svclb SNAT. So a 100.64.0.0/10 ipAllowList on Traefik will NOT work, and there is no
  Tailscale identity behind Traefik.
- `*.howellsas.com` (single-label wildcard) does not cover `*.lan.howellsas.com`. Cloudflare only
  sends names to the tunnel when their DNS points there.
- The GHCR pull secret is `claude-sandbox/ghcr` (default SA imagePullSecrets). The plan is to copy
  it into homelab-ui as the source, and the controller syncs it into each namespace it deploys to
  and patches that namespace's default SA.
- metrics.k8s.io is available for node and pod CPU/RAM.
- Bootstrap RBAC for the user to apply: `k8s/bootstrap/bootstrap.yaml` (namespaces homelab-ui
  restricted, homelab-apps baseline; SA homelab-ui; ClusterRoles view, operate and manage;
  claude:claude gets manage in both namespaces).
- Deviation: system credentials live in k8s Secrets in homelab-ui (created by the user), not in
  encrypted SQLite. UI rotation writes to the Secret.

## Confirmed 2026-10-13 (A ok, B separate)
- A: Access. A Tailscale sidecar in the controller pod (tag:homelab-ui, userspace mode) runs
  `tailscale serve` → localhost and adds Tailscale-User-Login headers, which gives real Tailscale
  sign-in. DNS: Cloudflare A record `controller` → its 100.x IP (DNS only). Internal app mode:
  a Tailscale "lan gateway" pod proxies to Traefik, plus a `*.lan` A record → gateway 100.x;
  Traefik still routes internal and public apps.
- B: GitHub token. Recommend a separate fine-grained token for the controller in Secret
  homelab-ui/github. The alternative is copying Claude's token there (the user said "never store
  elsewhere", so that conflicts).
- User tasks issued: apply bootstrap, Proxmox token, TrueNAS key + version + URL, Tailscale auth
  key. DNS records come later, once the 100.x IPs are known.
- A confirmed: Tailscale sidecar for controller access + lan gateway for Internal apps.
- B confirmed: separate controller token in Secret homelab-ui/github (key `token`). NEVER copy Claude's token there.
- User tasks 1-5 pending (as of 2026-10-13). TrueNAS version unknown -> support both 25.x/26 (api/current endpoint).

## Build progress
(update per phase)
- AUTH DESIGN (verified in tailscale source v1.104): `tailscale serve` HTTP mode appends the
  MagicDNS suffix to the Host, so a custom host (controller.howellsas.com) would not match. Use
  instead serve config `{"TCP":{"80":{"TCPForward":"127.0.0.1:3000","ProxyProtocol":1}}}`.
  The backend parses the PROXY v1 header to get the tailnet source IP, then calls LocalAPI
  `/localapi/v0/whois?addr=ip:port` over the TS_SOCKET unix socket (shared emptyDir) to get
  the login, and rejects tagged devices. The UI listener is bound to 127.0.0.1:3000 only; probes
  use a separate :8081 /healthz.
- LAN gateway: a separate tailscale pod (hostname `homelab-lan`) with TCPForward 80 → traefik.kube-system:80.
  Internal apps = Traefik route Host(<app>.lan.howellsas.com) on `web`. User adds DNS `*.lan` A → gateway IP.
- cloudflared reaches Traefik's 'web' entrypoint (:80): my test IngressRoute on [web] was reachable at https://<x>.howellsas.com. Public routes use entrypoint web.
- 2026-10-13: Server core written: config.ts, k8s/{client,cache,labels,status,apps}.ts. Smoke test (`npx tsx src/_smoke.ts`)
  OK against the live cluster: 54 apps. claude SA lacks watch on nodes and cluster-wide ingressroutes (expected; the controller SA has them).
- Existing convention: `*.home.howellsas.com` hosts in ns arr (sonarr, radarr...). Unknown whether LAN-only; treated as "public"
  by hostExposure for now. Ask the user at the next check-in.
- Live findings worth telling the user: arr/flaresolverr and claude-sandbox/thp were OOMKilled; claude-sandbox/thp-test is not ready.
- NAS (likely TrueNAS) at 192.168.0.215 (NFS server used by arr pods).
- Proxmox https://192.168.0.36:8006 reachable from pods (401 w/o token).
- 2026-10-13: Server feature-complete (routes.ts, ws.ts, auth.ts, db.ts, github.ts, systems/{proxmox,truenas}.ts, k8s/{actions,deploy,exposure,links,registry,pullsecret,nodes}.ts).
  Local dev run: `$SCRATCH/restart.sh` (AUTH_MODE=dev, port 3300, health 8381, SELF/APPS ns = claude-sandbox).
  Verified live: image check, dry-run, deploy, Public via tunnel (curl 200, Off → 404), internal route via Traefik,
  restart, scale, env + validation, link env injection, rollback, logs, delete (+linkedBy), kube-system guard, 403 translation,
  PodSecurity translation. Image deploys auto-harden securityContext in namespaces with enforce=restricted.
- TrueNAS = 25.10.x at 192.168.0.215 (from /api/versions). The controller pins the newest listed API version.
- Next: web/ (React + Vite + TanStack Query), Dockerfile, workflow, k8s manifests (controller + tailscale sidecar, lan gateway).
export LD_LIBRARY_PATH=/home/node/.local/chromelibs/root/usr/lib/x86_64-linux-gnu:/home/node/.local/chromelibs/root/lib/x86_64-linux-gnu  # for screenshots: node $SCRATCH/pw/shot.mjs URL OUT [w h scheme]
- 2026-10-13: Web UI built (Dashboard, Apps, AppDetail, Deploy, Cluster, Proxmox, TrueNAS, Activity, Settings, Ctrl+K palette,
  mobile layout). Verified with headless Chromium screenshots (desktop + 390px light).
- Repo chevvyy/homelab-ui (private) pushed; Actions builds OK; image ghcr.io/chevvyy/homelab-ui:0.1.0 exists (tag v0.1.0).
  Smoke pod in claude-sandbox: health OK, UI served. Startup takes ~10-20 s.
- k8s/: storage (data local-path, backup nfs-bulk, lan-gateway-state), tailscale-serve ConfigMap, controller (+tailscale sidecar,
  userspace, state on PVC, TS_KUBE_SECRET=""), lan-gateway. Deploy: `kubectl apply -k k8s/` (namespace homelab-ui).
- WAITING ON USER: bootstrap apply, secrets proxmox/truenas/github/tailscale-auth. Then I: copy ghcr pull secret
  claude-sandbox → homelab-ui (pipe, never print), apply -k, read the tailscale IPs of controller/homelab-lan, and give the user
  the DNS records (controller A + *.lan A, DNS only). Then do an E2E check in homelab-apps (image, GitHub manifests, GitHub Dockerfile,
  internal/public, links, 4 failure modes). Later: share-app migration (ask first: it is live at share.howellsas.com).
- 2026-10-14: User completed tasks 1-5. DEPLOYED v0.1.1 in homelab-ui. Tailscale IPs: controller=100.65.27.122, homelab-lan=100.107.42.126
  (persist across restarts). Verified from the pod: Proxmox VE 9.2.9 (node "home", 4 guests; token has all 6 privs),
  TrueNAS 25.10.7 (pool Tankl ONLINE, API v25.10.5), GitHub token OK, all 14 watches OK, whois sign-in path OK.
- INCIDENT: a failed sed mask printed the base64 values of secrets github/proxmox/truenas/tailscale-auth in my tool output →
  told user to rotate all four. Never print secret objects again; use jsonpath on .data keys only.
- E2E in homelab-apps (all passed, then cleaned up): image+public via tunnel, internal via Traefik, off→404, link + reach,
  rollback keeps link env, 4 failure modes (bad image / crash w/ log lines / OOM / unschedulable), GitHub manifests,
  own-repo Dockerfile (workflow committed to repo), upstream repo via chevvyy/homelab-builds, redeploy latest, collision guard.
  Leftovers on GitHub: test repo chevvyy/hlui-e2e, GHCR packages hlui-e2e + traefik-whoami (user may delete).
- PENDING USER: Cloudflare DNS (controller A 100.65.27.122, *.lan A 100.107.42.126, DNS only), secret rotation, answers on
  *.home.howellsas.com and share-app migration. Then: real-browser login check (needs user), share-app migration if yes.
- 2026-10-14: User reports "Google is blocking" controller site on PC → most likely Chrome's default "Always use secure
  connections" warning for http://. Proposed HTTPS: (A, recommended) Let's Encrypt DNS-01 via Cloudflare token + cert-manager
  Issuer in homelab-ui (bootstrap updated with cert-manager.io rules; user must re-apply), controller terminates TLS after the
  PROXY header, *.lan wildcard cert for Internal apps; or (B) Tailscale HTTPS on controller.<tailnet>.ts.net. Awaiting choice.
- 2026-10-14: User chose option 1 (Let's Encrypt). v0.1.2 deployed: Issuer letsencrypt (DNS-01, Secret cloudflare-dns/api-token),
  certs controller-tls + lan-wildcard-tls READY (LE YR2, exp 2027-01-12, auto-renew). Controller: tailnet :443 → 127.0.0.1:3443
  (TLS after PROXY header, cert reloaded on change), :80 → 308 to https. Internal routes: websecure + tls lan-wildcard-tls
  (copied per ns by k8s/lantls.ts, resynced 6h) + `<app>-route-http` redirect via Middleware homelab-https-redirect.
  Verified: trusted TLS on controller, internal app 200 over https (trusted), http→https 301.
- 2026-10-14: user confirmed *.home.howellsas.com = home only → PRIVATE_DOMAINS (display as internal/'Home only').
- 2026-10-14: CONFIRMED working in a real browser on the user's iPhone (DNS + Tailscale + HTTPS + whois sign-in). PC (devinpc, Windows, Chrome) shows 'Your Internet access is blocked' → local PC issue (tailnet ping to devinpc OK, ACL allows it). Awaiting error code / Test-NetConnection result.
- 2026-10-14: BUG FIXED v0.1.4: HTTPS over tailnet hung when ClientHello arrived in the same read as the PROXY header (TLSSocket reads the native handle, ignores unshifted bytes). Now TLS is fed via a JS Duplex. Verified 3/3 TLS handshakes over the tailnet ($SCRATCH/tlsprobe.mjs: kubectl exec lan-gateway tailscale nc). PC ERR_NETWORK_ACCESS_DENIED still to be retested by user.
- 2026-10-14: PC block was the user's VPN (not the controller). Controller reachable from PC + phone. Remaining: secret rotation (user), share-app migration (awaiting yes/no).
- 2026-10-14: v0.1.5: native UIs over tailnet (k8s/native-uis.yaml): https://{proxmox,truenas,rancher}.lan.howellsas.com (selector-less Services+Endpoints in homelab-ui; ServersTransport insecureSkipVerify for PVE/TrueNAS; Rancher via ClusterIP 10.43.111.121:80 — update if Rancher svc is recreated). Buttons on Cluster/Proxmox/TrueNAS/Dashboard + per-VM Console/Open in Proxmox. Tailscale on the Proxmox host: user runs commands (no shell access for me).
- 2026-10-14 PROPOSAL (not built): "Shared resources & grants". Facts: iGPUs node-1 (3e98), node-2/3 (3e92), none on node-4;
  intel-gpu-plugin DS in ns default with args [-enable-monitoring -v=2] → gpu.intel.com/i915=1 per node (no sharing; add
  -shared-dev-num=N to share). arr/jellyfin holds one i915. arr apps share PVC arr/data (media library). Cross-namespace volume
  sharing needs static PVs (cluster-scoped → bootstrap grant). Pool kinds proposed: GPU, shared volumes, shared env/secrets.
  Grants stored in cluster (ConfigMap in homelab-ui + workload annotations); controller-enforced, optional ResourceQuota.
- 2026-10-19: BUG: stale app status/pod lists. Cause: k8s watch streams stopped delivering without closing (cache frozen ~since
  Oct 14: headsup missing, deleted forecast-chat-mock shown healthy). Fixed in v0.1.6: resolve stream on 'close', TCP keepalive,
  watchdog (WATCH_SECONDS+60s), full relist every RELIST_SECONDS (600), ignore failure conditions on RS with replicas=0, memo/rev
  include RS + event RVs, Cluster page banner if a watch is silent >15 min. Verified the controller matches kubectl after deploy.
  GitHub Actions had an incident during the release (runs showed "queued"), but image 0.1.6 exists and contains the fix (verified in pod).
- Debug helper: $SCRATCH/ctl.sh /api/<path> = read-only GET to the running controller over :3443 with the user's PC tailnet identity.
- 2026-10-28: Desktop (Windows/macOS) + Android apps added, by user request (overriding the original "no Tauri/iPhone"
  scope note above). Design: each is a thin Tauri shell whose single window just loads `https://controller.howellsas.com`
  (no bundled frontend, no IPC bridge exposed to that origin) — auth works exactly like the browser case, since it's
  still the user's device signing in over Tailscale. iPhone instead got a PWA (manifest icons + apple-touch-icon +
  minimal passthrough service worker in web/public/sw.js) since there's no Mac/Apple Developer account to sign a
  native iOS build; "Add to Home Screen" in Safari was already confirmed working.
  - src-tauri/: tauri.conf.json (window url = the remote URL), icons generated via `tauri icon` from web/public/icon.svg.
  - New workflow .github/workflows/apps.yml, tags only (image.yml now drops `tags:` — it stays fast for every push to
    main). Jobs: windows (nsis .exe) / macos (.dmg, unsigned, arm64 runner) / android (Tauri mobile APK, arm64 only) /
    image (downloads the 3 artifacts into server/downloads, writes manifest.json, rebuilds+pushes the release image).
  - server/src/downloads.ts serves GET /downloads (HTML list + install notes) and static files at /downloads/files/*;
    config.downloadsDir defaults to ../downloads (sibling of server/ at runtime, matching the Dockerfile COPY).
    server/downloads/.gitkeep keeps the dir present for image.yml's plain builds, which ship an empty downloads page.
  - Android signing: same fallback as stock-app — throwaway key unless repo secrets ANDROID_KEYSTORE_B64 /
    ANDROID_KEYSTORE_PASSWORD exist (my GitHub token lacks the Actions secrets permission, so the user must add these
    themselves if they want APKs to upgrade in place instead of requiring an uninstall each release).
  - Ran end-to-end on first real attempt after one YAML fix (apps.yml had an inline `run:` scalar with unescaped
    colons from a sed pattern, parsed as a nested mapping key — fixed by block-scalaring it). v0.1.7 built clean:
    windows 15m, macos 15m, android 11m, image 1m. Deployed (kubectl apply -k k8s/, no -n override — this app's
    kustomization pins its own `homelab-ui` namespace). ANDROID_KEYSTORE_B64/_PASSWORD still not set by the user,
    so the APK uses the CI throwaway-key fallback (warned in the Actions log) — each release needs an uninstall
    first until those two repo secrets exist.
- 2026-12-01: v0.1.8 GPU page (/gpu, nav + Ctrl+K). RTX 3060 on Proxmox node "home" is shared by LXC 202 `ollama` and 203
  `forecast-trainer` (forecast-engine training worker); Dev chose EXCLUSIVE mode (12 GB can't hold both).
  - server/src/systems/gpu.ts (class Gpu with injected deps; wired to the proxmox client in routes.ts). GET /api/gpu,
    POST /api/gpu/:id/{on,off} (id = ollama|training). POST returns at once; the switch runs in the background and
    GET shows `switching` (step) and `last` (result). Audited as gpu.on/gpu.off (request) + gpu.<action>.done (result).
  - on: if the other is running → Proxmox shutdown {timeout:120, forceStop:0}, poll status/current every 3 s; not stopped
    after 120 s → error, target NOT started, never escalates to stop. Then start target, poll until running (120 s).
    One switch at a time (409). Missing LXC → 404 "does not exist on Proxmox yet"; card shows it gracefully.
  - Ollama URL = http://<eth0 inet of the LXC from /nodes/<node>/lxc/<vmid>/interfaces>:11434 (cached 5 min), /api/ps with a
    3 s timeout. Worker status = GPU_WORKER_STATUS_URL (raw.githubusercontent.com, forecast-engine branch `loop`), cached
    60 s, fresh if `seen` < 15 min. No IPs in code/manifests. No NetworkPolicy in ns homelab-ui (egress open).
  - Tests: `npm test -w server` (node:test + tsx, fake Proxmox; 10 cases incl. stop-timeout-doesn't-start, 409, missing 203).
  - Read-only debug helper (recreated; $SCRATCH was unset): /tmp/ctl.sh /api/<path> = kubectl exec into the controller,
    TLS to 127.0.0.1:3443 with a PROXY header carrying Dev's PC tailnet IP (whois → his identity).
- 2026-12-08: v0.2.0 GPU page rewritten (deployed as image tag sha-11cf5da: the v0.2.0 apps build waited on a macOS runner). The GPU moved: the Proxmox host joined k3s as node `home` (gpu=nvidia, taint) and
  Ollama runs in ns reminder-app; LXC 202 is retired and LXC 203 never existed, so the LXC on/off switch (v0.1.8, never
  deployed: its apps build was cancelled) is gone. Dev asked for a switch between the reminder app, forecast chat and the
  quiz helper.
  - gpu-gate (chevvyy/reminder-app k8s/gpu-gate; node image + ConfigMap script): Ollama proxy, apps call
    gpu-gate:11434/<app>/...; while an owner is set only the owner's chat/generate/embed calls pass (others 503 with a
    plain message). Admin port 8081 (GET/PUT /state) is NetworkPolicy-limited to the controller pods. In-memory state.
  - Controller: POST /api/gpu/switch {to: app|null}, PUT /api/gpu/apps/:id/model {model}, GET /api/gpu. Switch order:
    check model installed → gate owner → unload others (keep_alive 0) → load owner model (keep_alive -1, 180 s) → verify
    /api/ps. Settings table keys gpu.owner, gpu.model.<id>. Reconcile every 30 s. Reminder's model is fixed (AI_MODEL in
    its own config, shown only). Quiz helper is `wired: false` (LXC 201 can't reach the ClusterIP gate): its button is
    disabled and the server refuses it.
  - Network: reminder-app NetworkPolicy ollama allows homelab-ui pods (app.kubernetes.io/name=homelab-ui) on 11434 for
    ps/tags/load/unload; forecast-chat's direct Ollama access was removed (gate only).
  - Local test: fake Ollama + the real gate script + `AUTH_MODE=dev` server (UI on 127.0.0.1:3000); headless screenshots.

- 2026-12-08: v0.2.1: quiz helper connected (wired: true, default model qwen2.5vl:7b). It reaches gpu-gate as "quiz" via
  the internal Traefik route quiz-ai.lan.howellsas.com (LXC pins the host to a Traefik LB IP in /etc/hosts; only model
  and read-only Ollama paths are routed). Deployed as the main-branch sha tag.

- 2026-12-09: GPU page, Forecast = its own engine (not Ollama). forecast-chat 1.1.0 is a stock predictor; its model is
  the best forecast-engine champion, fixed (Dev: one model, picked for him, nobody switches it). The engine
  (Deployment forecast-engine, ns claude-sandbox) runs on node `home` in one of two time-sliced GPU slots (homelab-ops
  platform/gpu/nvidia.yaml, replicas 2) and holds VRAM only while switched on: GET/POST
  http://forecast-engine.claude-sandbox.svc:8000/gpu, POST needs header x-engine-token (Secret forecast-engine-admin,
  same value in ns homelab-ui and claude-sandbox, env FORECAST_ENGINE_TOKEN). One active model on the card:
  - give to Forecast: engine reachable? → gate owner forecast → unload every Ollama model → engine on → verify.
  - give to an Ollama app or Shared: engine off (failure reported, not fatal), then the usual Ollama steps.
  - reconcile (30 s) also pushes engine on/off to match the owner (engine forgets on restart).
  - setModel refuses Forecast; the card shows the champion run id "(best champion, fixed)" and GPU/CPU.
  - Ingress to the engine from homelab-ui pods: NetworkPolicy forecast-engine-allow-from-controller (forecast-chat repo).
  - Tests: 5 new cases in server/test/gpu.test.ts (fake engine); the Ollama cases now use quiz as the example app.

- 2026-12-10: Minecraft page (/minecraft, nav + Ctrl+K "Minecraft servers" / "New Minecraft server"). Dev asked for create
  (vanilla + modded), tunnels for players outside the LAN, and a management page that shows "literally everything".
  Object shape = homelab-ops platform/minecraft/CONTRACT.md (binding; the main session migrated mc-vanilla, mc-atm11,
  mc-prominence, mc-atm10sky by hand into it). My section at its end documents what the controller adds.
  - server/src/minecraft/: spec.ts (pure: contract render, status, env patch, RCON output parsers), service.ts (class
    Minecraft, all deps injected), rcon.ts (Source RCON client), properties.ts (server.properties edit + rcon.password
    redaction), versions.ts (Mojang manifest, PaperMC Fill v3, Fabric/Quilt meta, Forge/NeoForge maven, Modrinth,
    CurseForge), playit.ts (agent-key client), routes.ts (/api/minecraft/*). k8s/exec.ts = pods/exec over WebSocket
    (v5.channel.k8s.io, stdin close via channel 255; used for files, server.properties, players json, world du).
  - Status: replicas + pod phase + container started/ready (+ RS ReplicaFailure, e.g. quota). Start refuses with a clear
    message if requests/limits.memory would exceed the ns ResourceQuota (24Gi requests / 40Gi limits).
  - Console = existing /api/ws/logs (container mc) + POST command via RCON to mc-<id>.minecraft.svc:25575 with the
    Secret password (server-side only). Monitor (20 s): players (`list`), TPS every 60 s (Paper `tps`, NeoForge/Forge
    `neoforge|forge tps`, others `tick query`; first working command remembered), state transitions -> audit
    `mc.state`, 24 h in-memory history (1/min) for the Performance charts.
  - Edits to existing Deployments are strategic-merge patches of spec-derived env/image/memory only (never SSA over the
    main session's objects). Creates use SSA (field manager homelab-ui). New servers: OVERRIDE_SERVER_PROPERTIES=false
    (wizard settings seed the file on first start, then Settings tab edits the file); limits.cpu 8 is required (the
    LimitRange would inject 500m < request). SKIP_SERVER_PROPERTIES=true (migrated) also counts as "file wins".
  - Stopped servers: files/settings/players tabs offer "Open file access" = Pod mc-<id>-files (same image, sleep 3600,
    mounts the PVC); deleted on start.
  - Backups: save-off + save-all flush -> Job pvc-backup (SRC=/src, DEST=/backup/mc-<id>, KEEP 10) on node home ->
    save-on (always; pending save-on kept in settings key mc.saveoff.<id>, retried at startup). Backup PVC
    `minecraft-backup` (nfs-bulk 50Gi) created on first use. List = short Job that `find`s the folder (logs parsed).
    Restore (stopped only) = Job that wipes the PVC and runs restore.sh.
  - Tunnels: playit API with the agent key from Secret minecraft/playit-agent (key secretKey). rundata lists tunnels;
    create works only for self-managed agents, otherwise the UI shows dashboard steps and links the tunnel by
    ClusterIP afterwards. Players can't reach a ClusterIP, so the tunnel address is THE join address (LAN too).
  - RBAC/NetPol: homelab-ops platform/minecraft/controller-access.yaml (Role homelab-ui-minecraft, NetworkPolicy
    allow-from-controller), applied by me. Secrets can't be name-restricted for create, so the Role allows secrets in
    ns minecraft; code only touches mc-*-rcon / playit-agent / curseforge-api.
  - Tests: server/test/minecraft.test.ts (fake k8s/exec/RCON/playit; 20 cases). Local UI: AUTH_MODE=dev UI_PORT=3300
    HEALTH_PORT=8381 DATA_DIR=/tmp/hlui-data WEB_DIR=../web/dist npx tsx src/index.ts (from server/), screenshots with
    ~/tools/pw/mc-shot.mjs (source ~/tools/pw/env.sh; CHROME=~/.cache/ms-playwright/chromium-1243/*/chrome
    LD_LIBRARY_PATH=$LD). RCON from the claude pod is blocked by the NetPol (expected); test console live in the pod.
  - DEPLOYED 2026-12-10 as image sha-4f983c8 (main). Live-verified with a throwaway Paper 1.21.11 server (test-mc, 1G,
    since deleted with its world and its archive): create (SSA, seeded server.properties), start/stop/restart, status,
    RCON say/tps/list/seed, players, properties edit + rcon.password hidden/locked, files list/read + /data guard, world
    size/seed/53 game rules + set, backup (save-off/flush/job/save-on, 170 MB in 17 s), list, stopped-server file helper,
    restore (same seed + edits back), spec edit (1G->2G patch), delete. Bug found live: exec upgrade got 406 because the
    API request helper adds "Accept: application/json" -> wsOptions drops it.
  - NOT verified live: playit tunnels (needs Secret minecraft/playit-agent key secretKey from the main session; the
    playit Deployment did not exist yet), CurseForge (needs Dev's key), Modrinth pack install (wizard + API calls tested,
    no pack server created).

- 2026-12-10 (evening): drag-and-drop modpacks, deployed as sha-d288d01. Dev: "Don't want an API just a super easy drag
  and drop for mod packs I download" -> no CurseForge key will exist; the CurseForge-API wizard tab is hidden (server
  code dormant). Wizard opens on "Upload a modpack"; existing servers get "Replace / update modpack" (Overview, stopped).
  - Path: controller.howellsas.com = tailnet IP 100.65.27.122 -> tailscale TCPForward -> controller TLS. No Traefik or
    Cloudflare, so no 100 MB proxy cap; chunks are still used for progress/resume (8 MB, route bodyLimit 16 MB).
  - Flow: drop -> POST /api/minecraft/uploads/:id/start (new id: draft PVC labelled homelab.io/mc-draft=true, size
    max(30Gi, 3x archive + 20Gi), + helper pod mc-<id>-files) -> PUT .../chunk?file&offset (exec `cat >>` into
    /data/.modpacks/<file>; offset mismatch -> {ok:false, received} so the browser resumes; 5 retries then "Resume") ->
    POST .../inspect (python3 zipfile in the pod lists jars + reads modrinth.index.json/manifest.json/variables.txt;
    detectPack in minecraft/modpack.ts decides) -> confirm screen -> POST /api/minecraft {upload, modpack{source:upload}}
    -> background install (unpack server packs with UNPACK_PY, helper pod deleted, draft label cleared, start).
    Cancel = DELETE .../uploads/:id (removes the helper and ONLY a draft PVC).
  - Detection: .mrpack -> TYPE=MODRINTH, MODRINTH_MODPACK=/data/.modpacks/<file> (itzg installs it, mods from Modrinth's
    CDN). Server pack -> loader + exact version from variables.txt, neoforge-/forge- installer jar names, libraries/
    paths, manifest.json; TYPE=<loader> pinned, or CUSTOM (CUSTOM_SERVER=/data/fabric-server-launch.jar) when only the
    launcher is known. CurseForge client export (manifest.json, no mods/) -> plain explanation to download the Server
    Pack. Memory suggestion by mod count (4/6/8/10G), Java from Mojang.
  - Replace: replace-mode unpack removes the pack's top-level folders (never world*, .modpacks, logs) and keeps
    server.properties/ops/whitelist/bans; for .mrpack it clears /data/mods and lets itzg reinstall. Spec patch as usual.
  - Verified live: CurseForge export refused + draft removed; 36 MB real Fabric 1.21.11 server pack (16 mods) uploaded
    in 6 s via the UI, detected (variables.txt), created, Ready in 35 s with all mods loaded; Replace with a .mrpack
    (itzg "Processing modpack files"), then deleted with world. Deployed route: chunk + inspect + cancel via the pod.
  - Node home gets reinstalled 2026-12-10 ~19:00 (Ubuntu 26.04, ~1.8 TB local-path after); all servers stay pinned to home.
