# Project guide: what every file does

A quick map of the repo. Each entry says what the file is for and when you'd touch it.
For setup and day-to-day operations, see the [README](../README.md).

```
homelab-ui/
├── server/      backend (Node + Fastify): talks to Kubernetes, Proxmox, TrueNAS, GitHub
├── web/         frontend (React): the website you see
├── src-tauri/   native shell for the Windows/macOS/Android apps (loads the website directly)
├── k8s/         Kubernetes files that deploy the controller
├── docs/        notes, roadmap and this guide
├── .github/     automatic image + app builds
└── root files   build and repo config
```

---

## Root files

| File | What it is |
|---|---|
| `README.md` | Start here: what the app does, how it's wired, setup steps and a short runbook. |
| `Dockerfile` | Recipe for the container image. Builds the website and server, adds `kubectl` (used for kustomize), and runs as a non-root user. |
| `.dockerignore` | Files left out of the image build (node_modules, docs, k8s…), keeping builds fast and small. |
| `.gitignore` | Files git never commits: dependencies, build output, local databases, `.env`. |
| `package.json` | Ties `server/` and `web/` together (npm workspaces) and holds the shared commands: `npm run build`, `npm run typecheck`. |
| `package-lock.json` | Exact dependency versions, so every build installs the same thing. Never edit by hand. |

## `.github/workflows/`

| File | What it is |
|---|---|
| `image.yml` | GitHub Actions build. On every push to `main` it type-checks the code, builds the image and pushes `ghcr.io/chevvyy/homelab-ui:main`/`:sha-...`. Fast (~1 min); doesn't touch the apps. |
| `apps.yml` | Builds the Windows `.exe`, macOS `.dmg` and Android `.apk` from `src-tauri/`, then rebuilds the image with them baked into `server/downloads` (the `/downloads` page). Runs only on a `vX.Y.Z` tag push, since it's much slower (15–30 min: three native builds plus the image). The Android APK signs with a throwaway key unless repo secrets `ANDROID_KEYSTORE_B64`/`ANDROID_KEYSTORE_PASSWORD` exist. |

---

## `server/`: the backend

The brain. It keeps a live copy of the cluster, polls Proxmox, listens to TrueNAS, and does every action you click in the UI.

| File | What it is |
|---|---|
| `package.json` / `tsconfig.json` | Server dependencies and TypeScript settings. |
| `src/index.ts` | **Entry point.** Starts the web server, the Tailscale sign-in check, HTTPS, the health endpoint (`:8081`) and the nightly database backup. |
| `src/config.ts` | **All settings in one place** (namespaces, domains, storage classes, native-UI links), each overridable with an environment variable. |
| `src/auth.ts` | **Sign-in.** Reads the visitor's Tailscale address from the PROXY header, asks Tailscale who it is (`whois`), and turns away tagged or unknown devices. Also decrypts HTTPS. |
| `src/routes.ts` | **The API.** Every button in the UI calls one of these URLs (`/api/apps/...`, `/api/deploy/...`, `/api/proxmox/...`). Each action is recorded in the audit log. |
| `src/ws.ts` | **Live updates.** One WebSocket per browser tab, pushing apps, nodes, Proxmox and TrueNAS changes as they happen, plus live log streaming. |
| `src/db.ts` | Small SQLite database: audit log and GitHub build history. Apps themselves live in the cluster, not here. |
| `src/secrets.ts` | Reads and writes credentials stored as Kubernetes Secrets. Used by Settings to rotate tokens. |
| `src/github.ts` | **Deploy from GitHub.** Pins a commit, detects manifests or a Dockerfile, builds Dockerfiles in GitHub Actions, then deploys. |
| `src/downloads.ts` | Serves the `/downloads` page (app installers + install notes) and the files under `/downloads/files/`, reading `downloads/manifest.json`. Disables itself if that directory is missing (plain `image.yml` builds). |
| `downloads/` | Where `apps.yml` (not `image.yml`) stages the built installers and `manifest.json` before the Docker build copies them into the image. Empty (just `.gitkeep`) in git. |

### `server/src/k8s/`: Kubernetes logic

| File | What it is |
|---|---|
| `client.ts` | Low-level Kubernetes API calls (requests, streams, finding resource types). |
| `cache.ts` | **Watch engine.** Keeps an up-to-date copy of pods, deployments, services, routes and more; reconnects automatically if a watch expires. |
| `apps.ts` | Groups raw objects into "apps" (workloads + pods + services + routes) and works out each app's status. |
| `status.ts` | **Plain-language errors.** Turns Kubernetes states (ImagePullBackOff, CrashLoop, OOMKilled, Pending, Pod Security…) into a sentence plus a suggested fix. |
| `actions.ts` | Day-to-day actions: restart, scale, edit env, roll back, delete, logs. Refuses changes in system namespaces. |
| `deploy.ts` | Deploys from YAML or an image: adds app labels, does a dry-run preview, applies, and blocks hostname clashes. |
| `exposure.ts` | The **Off / Internal / Public** switch: creates or removes Traefik routes and checks hostnames are free. |
| `links.ts` | **App linking:** injects `NAME_URL`, `NAME_HOST` and `NAME_PORT` so one app can find another. |
| `registry.ts` | Checks an image exists in its registry before deploying, to catch typos. |
| `pullsecret.ts` | Copies the GHCR login into namespaces so private images can be pulled. |
| `lantls.ts` | Copies the `*.lan.howellsas.com` HTTPS certificate into namespaces with Internal apps and keeps it fresh. |
| `nodes.ts` | Node summaries plus live CPU and memory from metrics-server. |
| `labels.ts` | The labels and annotations the controller stamps on everything it creates (`homelab.io/app`, …). |

| `exec.ts` | Runs a command inside a pod (Kubernetes exec over WebSocket, with stdin). Used by the Minecraft page for files and settings. |

### `server/src/minecraft/`: Minecraft page backend

| File | What it is |
|---|---|
| `spec.ts` | The object contract as code (homelab-ops `platform/minecraft/CONTRACT.md`): renders a new server's PVC/Deployment/Service, works out status (stopped/starting/running/crashed), builds the patch for version/memory/Java changes, parses RCON output (`list`, TPS, game rules). Pure, unit-tested. |
| `service.ts` | **Everything the page does**: list, create, start/stop/restart, delete, console commands, players, server.properties, world, mods/plugins, file browser, backups/restore Jobs, tunnels, and the 20 s monitor (players, TPS, 24 h history). |
| `modpack.ts` | Drag-and-drop modpacks: works out what an uploaded .zip/.mrpack is (server pack, Modrinth pack, CurseForge app export) and which Minecraft/loader version it needs; the small Python helpers that read and unpack it inside the server's volume. |
| `rcon.ts` | Minecraft RCON client (port 25575). Password from the server's Secret, never logged. |
| `properties.ts` | Edits server.properties keeping comments/order; hides `rcon.password` from the browser. |
| `versions.ts` | Real version lists: Mojang, Paper, Fabric, Quilt, Forge, NeoForge, Modrinth and CurseForge (with Dev's key). |
| `playit.ts` | playit.gg tunnels with the agent key (Secret `minecraft/playit-agent`): list, create, retarget, delete. |
| `routes.ts` | `/api/minecraft/*` endpoints, wired to the real cluster. |

### `server/src/systems/`

| File | What it is |
|---|---|
| `proxmox.ts` | Proxmox connection: polls every 5 s for nodes, VMs, LXCs and storage; start, stop, reboot and snapshots. |
| `truenas.ts` | TrueNAS connection (view only): pools, datasets and live alerts over its WebSocket API. |
| `gpu.ts` | **GPU switch**: which app may use the GPU node's Ollama. Sets the owner on gpu-gate (admin port, `GPU_GATE_URL`), unloads other models and loads + pins the owner's via Ollama (`GPU_OLLAMA_URL`); `null` owner = shared. Owner and per-app models in the SQLite `settings` table; a 30 s reconcile re-pushes the owner after a gate restart. Apps are `GPU_APPS` (quiz helper `wired: false` until it can reach the gate). |

### `server/test/`

| File | What it is |
|---|---|
| `gpu.test.ts` | Unit tests for the GPU switch against a fake Ollama + gate (`npm test -w server`). Never touches the cluster. |
| `minecraft.test.ts` | Unit tests for the Minecraft page against fake Kubernetes/exec/RCON/playit (render, status, create, quota, console, settings redaction, backups, tunnels, delete). |

---

## `web/`: the website

| File | What it is |
|---|---|
| `package.json` / `tsconfig.json` / `vite.config.ts` | Frontend dependencies, TypeScript and the Vite build tool. In dev, Vite forwards `/api` to the server. |
| `index.html` | The single HTML page the app loads into. Also carries the `apple-mobile-web-app-*` tags iOS needs for "Add to Home Screen" (it ignores the manifest for that). |
| `public/icon.svg`, `public/icon-180/192/512.png` | App icon (SVG master + rendered PNGs for iOS/Android/desktop). |
| `public/manifest.webmanifest` | Lets Android/desktop Chrome "install" the site as an app. |
| `public/sw.js` | Minimal service worker (install/fetch no-ops) — exists only so Chrome treats the site as installable. Does no caching; this is a live dashboard. |
| `src/main.tsx` | Starts React and wraps the app with routing, data fetching, toasts and confirm dialogs. |
| `src/App.tsx` | **Layout:** sidebar, mobile menu, "Disconnected" banner, page routes, Ctrl+K shortcut. |
| `src/live.ts` | Connects to the live WebSocket and shares its data with every page. Reconnects on its own. |
| `src/api.ts` | Tiny helpers for calling the server API and showing its errors. |
| `src/types.ts` | Shapes of the data the server sends (apps, nodes, VMs, pools…). |
| `src/ui.tsx` | Shared pieces: status badges, usage bars, problem cards, dialogs, toasts, native-UI link buttons, number formatting. |
| `src/styles.css` | All styling: dark and light themes, phone layout. |
| `src/components/CommandPalette.tsx` | **Ctrl+K search:** jump to any app, VM or page, or type `restart <app>`. |

### `web/src/pages/`

| File | What you see |
|---|---|
| `Dashboard.tsx` | Overview: app counts, what needs attention, node load, Proxmox and TrueNAS at a glance. |
| `Apps.tsx` | Every app in every namespace, with filters and status. |
| `AppDetail.tsx` | One app: problems, access switch, links, scaling, pods, live logs, env editor, versions and rollback, events. |
| `Deploy.tsx` | Deploy from an image, a GitHub repo or YAML. Paste anything and it detects which. |
| `Cluster.tsx` | Nodes with CPU, RAM and pods, plus all namespaces. Links to Rancher. |
| `Proxmox.tsx` | Proxmox nodes, storage, VMs and LXCs; power, snapshots and console buttons. |
| `Minecraft.tsx` | Minecraft servers: list (status, players, CPU/RAM, tunnel address, start/stop/restart) and the **New server** wizard (vanilla/loaders with real version lists, Modrinth/CurseForge modpacks, Java/memory/storage, game settings, optional tunnel). |
| `ModpackUpload.tsx` | The drop zone: resumable chunked upload with progress, then one confirm screen (detected version/loader, Java, memory) that creates the server or replaces an existing server's pack. |
| `MinecraftServer.tsx` | One server, in tabs: overview (+ change version/memory, delete), live console with commands, players, server.properties, performance charts, world + game rules, mods/plugins, /data file browser/editor, backups/restore, tunnel, events & history. |
| `Gpu.tsx` | GPU page: "Who gets the GPU" picker (Shared / one per app), VRAM meter and loaded models, one card per app (model picker, on-GPU state, last request, blocked calls) and live switch progress. |
| `TrueNas.tsx` | TrueNAS pools, datasets and alerts. |
| `Activity.tsx` | GitHub deploy history and the log of every action taken. |
| `Settings.tsx` | Update or rotate the Proxmox, TrueNAS and GitHub credentials. |

---

## `src-tauri/`: the Windows/macOS/Android apps

Not a frontend rebuild — each app is a near-empty native shell whose one window loads
`https://controller.howellsas.com` directly. No bundled UI code, no IPC bridge exposed to that
page, so there's nothing here to keep in sync with `web/`.

| File | What it is |
|---|---|
| `tauri.conf.json` | The whole app, really: window title/size and, importantly, `app.windows[0].url` — the remote URL it loads. Bump `version` here to change what ships (CI overwrites it per-tag anyway). |
| `Cargo.toml` / `build.rs` | Rust crate manifest and the Tauri build hook. Only pure Tauri plumbing — no project-specific logic. |
| `src/main.rs` / `src/lib.rs` | Boilerplate entry point; the only customization is the `tauri_plugin_log` setup for debug builds. |
| `capabilities/default.json` | Tauri's permission file for the main window. Deliberately minimal (`core:default`) since the window just shows a webpage. |
| `dist-placeholder/index.html` | Unused filler. Tauri's bundler wants a `frontendDist` folder to exist even though this app never loads local content. |
| `icons/` | Full icon set generated once by `npx @tauri-apps/cli icon` from `web/public/icon.svg` — desktop (`.ico`/`.icns`/PNGs) and Android (`mipmap-*`). No iOS set (iPhone uses the PWA instead). |
| `.gitignore` | Ignores `target/` (Rust build output) and `gen/` (the Android Studio project `cargo tauri android init` regenerates every CI run — not committed). |

## `k8s/`: deployment files

Apply everything (except bootstrap) with `kubectl apply -k k8s/`.

| File | What it is |
|---|---|
| `kustomization.yaml` | **The list of files to deploy** and the image version (`newTag`). Bump `newTag` to release a new version. |
| `bootstrap/bootstrap.yaml` | **One-time, cluster owner only.** Creates the `homelab-ui` and `homelab-apps` namespaces and all permissions. Re-apply when permissions change. |
| `controller.yaml` | The controller Deployment: the app container plus a Tailscale sidecar (the `controller` tailnet device), with health checks and mounts. |
| `tailscale-config.yaml` | How Tailscale forwards traffic: the controller (ports 80/443 to the app) and the LAN gateway (80/443 to Traefik). |
| `lan-gateway.yaml` | The `homelab-lan` Tailscale device, the entry point for all `*.lan.howellsas.com` (Internal) addresses. |
| `certificates.yaml` | Let's Encrypt setup (via Cloudflare DNS) and the two certificates: `controller.howellsas.com` and `*.lan.howellsas.com`. |
| `native-uis.yaml` | Routes for `proxmox.lan`, `truenas.lan` and `rancher.lan`, giving the native UIs over Tailscale with trusted HTTPS. |
| `storage.yaml` | Disks: app database (node disk), nightly backups (NAS), and the LAN gateway's Tailscale state. |

**Minecraft access** (Role + NetworkPolicy in ns minecraft) lives in homelab-ops `platform/minecraft/controller-access.yaml`, because kustomize here pins every object to ns homelab-ui.

**Created by hand, never in the repo:** the Secrets `proxmox`, `truenas`, `github`, `tailscale-auth`, `cloudflare-dns` and `ghcr`.

---

## `docs/`

| File | What it is |
|---|---|
| `FILES.md` | This guide. |
| `ROADMAP.md` | The build plan, phase by phase, and its status. |
| `CONTEXT.md` | Working notes: decisions, verified facts (IPs, versions), incidents and what's pending. Read it before making changes. |
| `source-roadmap.txt` | Text copy of the original 4-week roadmap PDF. Only weeks 1–2 (the website) were built. |

---

## Common tasks: which file?

| I want to… | Edit |
|---|---|
| Change a domain, namespace or storage default | `server/src/config.ts` (or set the env var in `k8s/controller.yaml`) |
| Improve an error message | `server/src/k8s/status.ts` |
| Add a button or change a page | `web/src/pages/<Page>.tsx` |
| Add an API action | `server/src/routes.ts` + the logic in `server/src/k8s/` |
| Give the controller a new permission | `k8s/bootstrap/bootstrap.yaml` (cluster owner re-applies) |
| Release a new version | Commit, push tag `vX.Y.Z`, set `newTag` in `k8s/kustomization.yaml`, `kubectl apply -k k8s/` |
| Change what the desktop/Android apps point at | `src-tauri/tauri.conf.json` → `app.windows[0].url` |
| Make the Android APK upgrade in place instead of needing a reinstall | Add repo secrets `ANDROID_KEYSTORE_B64` / `ANDROID_KEYSTORE_PASSWORD` on GitHub (I can't set these myself) |
