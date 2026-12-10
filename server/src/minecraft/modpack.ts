// Uploaded modpacks ("drag and drop the pack I downloaded"): what the archive is, what it needs,
// and the in-pod helpers that read and unpack it. The archive itself never passes through the
// controller in one piece: the browser sends 8 MB chunks that are appended to
// /data/.modpacks/<file> on the server's own volume (files helper pod).
import { neoforgeToMc } from './versions.js';
import type { McType } from './spec.js';

export const PACK_DIR = '/data/.modpacks';
export const MAX_UPLOAD = 4 * 1024 ** 3;
export const CHUNK_MAX = 16 * 1024 * 1024;

export function safeFileName(name: string): string {
  const base = String(name ?? '').split(/[\\/]/).pop() ?? '';
  const clean = base.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(-120);
  if (!/\.(zip|mrpack)$/i.test(clean)) throw Object.assign(new Error('Drop a .zip (server pack) or .mrpack (Modrinth) file.'), { status: 422 });
  return clean;
}

// Server id suggestion from a download name: "All the Mods 10-ServerFiles-4.2.zip" -> "all-the-mods-10".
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

export type PackKind = 'mrpack' | 'serverpack' | 'curseforge-client' | 'unknown';

export interface PackInfo {
  kind: PackKind;
  title?: string;
  mc?: string;
  loader?: 'NEOFORGE' | 'FORGE' | 'FABRIC' | 'QUILT';
  loaderVersion?: string;
  type?: McType; // what the server will run as
  customServer?: string; // TYPE=CUSTOM launcher jar
  prefix: string; // top folder inside the zip that holds the server files ("" = root)
  mods: number;
  evidence: string[]; // how we know (shown on the confirm screen)
  problem?: string; // plain-language reason it can't be used as-is
}

// Python run in the pod: lists the archive (jars + shallow paths) and reads the small metadata files.
export const DETECT_PY = String.raw`
import sys, zipfile, json, re
p = sys.argv[1]
try:
    z = zipfile.ZipFile(p)
except Exception as e:
    print(json.dumps({"error": "not a zip file (%s)" % e})); sys.exit(0)
names = z.namelist()
keep = [n for n in names if n.endswith('.jar') or n.count('/') <= 2][:30000]
want = re.compile(r'(^|/)(modrinth\.index\.json|manifest\.json|variables\.txt|fabric-server-launcher\.properties|install_properties\.json)$')
files = {}
for n in names:
    if want.search(n) and n.count('/') <= 2:
        try:
            if z.getinfo(n).file_size < 1024 * 1024:
                files[n] = z.read(n).decode('utf-8', 'replace')
        except Exception:
            pass
print(json.dumps({"count": len(names), "names": keep, "files": files}))
`;

// Python run in the pod: unpack the server files (under prefix) into /data. mode "replace" first
// removes the top-level folders the pack ships (mods, config, kubejs, ...) but never the world, and
// keeps the server's own server.properties / ops / whitelist / bans.
export const UNPACK_PY = String.raw`
import sys, zipfile, os, shutil
arc, prefix, mode = sys.argv[1], sys.argv[2], sys.argv[3]
keep = {'server.properties', 'ops.json', 'whitelist.json', 'banned-players.json', 'banned-ips.json', 'eula.txt', 'usercache.json'}
protect = {'world', 'world_nether', 'world_the_end', '.modpacks', 'logs', 'backups'}
z = zipfile.ZipFile(arc)
members = []
for m in z.infolist():
    if not m.filename.startswith(prefix):
        continue
    rel = m.filename[len(prefix):]
    parts = rel.split('/')
    if not rel or rel.startswith('/') or '..' in parts:
        continue
    members.append((m, rel, parts))
if mode == 'replace':
    for d in sorted({p[0] for _, _, p in members if len(p) > 1 and p[0] not in protect}):
        shutil.rmtree(os.path.join('/data', d), ignore_errors=True)
n = 0
for m, rel, parts in members:
    dest = os.path.join('/data', rel)
    if m.is_dir():
        os.makedirs(dest, exist_ok=True)
        continue
    if mode == 'replace' and (parts[0] in protect or (len(parts) == 1 and rel in keep and os.path.exists(dest))):
        continue
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    with z.open(m) as src, open(dest + '.part', 'wb') as dst:
        shutil.copyfileobj(src, dst, 1 << 20)
    os.replace(dest + '.part', dest)
    if rel.endswith('.sh'):
        os.chmod(dest, 0o755)
    n += 1
print(n)
`;

function kv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9_.-]+)\s*[=:]\s*"?([^"#]*?)"?\s*$/.exec(line);
    if (m) out[m[1].toUpperCase()] = m[2];
  }
  return out;
}

const LOADER_ALIASES: Record<string, PackInfo['loader']> = { neoforge: 'NEOFORGE', forge: 'FORGE', fabric: 'FABRIC', 'fabric-loader': 'FABRIC', quilt: 'QUILT', 'quilt-loader': 'QUILT' };

export function detectPack(fileName: string, names: string[], files: Record<string, string>): PackInfo {
  const evidence: string[] = [];
  // Common top folder ("ATM10-Server/mods/...").
  const tops = new Set(names.map((n) => n.split('/')[0]));
  const prefix = tops.size === 1 && names.some((n) => n.includes('/')) && !names.includes([...tops][0]) ? `${[...tops][0]}/` : '';
  const rel = names.filter((n) => n.startsWith(prefix)).map((n) => n.slice(prefix.length));
  const file = (n: string) => files[prefix + n] ?? files[n];
  const info: PackInfo = { kind: 'unknown', prefix, mods: 0, evidence };

  // Modrinth .mrpack (zip with modrinth.index.json at the root).
  const idx = file('modrinth.index.json');
  if (idx || /\.mrpack$/i.test(fileName)) {
    let index: any = {};
    try {
      index = JSON.parse(idx ?? '{}');
    } catch {
      /* handled below */
    }
    const deps = index.dependencies ?? {};
    info.kind = 'mrpack';
    info.type = 'MODRINTH';
    info.title = [index.name, index.versionId].filter(Boolean).join(' ') || undefined;
    info.mc = deps.minecraft;
    for (const [k, v] of Object.entries(deps)) if (LOADER_ALIASES[k]) (info.loader = LOADER_ALIASES[k]), (info.loaderVersion = String(v));
    info.mods = (index.files ?? []).length;
    evidence.push('modrinth.index.json (Modrinth pack: mods download from Modrinth, no key needed)');
    if (!idx) info.problem = 'This .mrpack has no modrinth.index.json, so it is not a valid Modrinth pack.';
    return info;
  }

  const modJars = rel.filter((n) => /^mods\/[^/]+\.jar$/i.test(n));
  info.mods = modJars.length;
  const manifest = file('manifest.json');
  let mf: any;
  try {
    mf = manifest ? JSON.parse(manifest) : undefined;
  } catch {
    mf = undefined;
  }
  if (mf?.minecraft) {
    info.mc = mf.minecraft.version;
    const ml = String((mf.minecraft.modLoaders ?? []).find((x: any) => x.primary)?.id ?? mf.minecraft.modLoaders?.[0]?.id ?? '');
    const m = /^(neoforge|forge|fabric|quilt)-(.+)$/.exec(ml);
    if (m) (info.loader = LOADER_ALIASES[m[1]]), (info.loaderVersion = m[2]);
    info.title = [mf.name, mf.version].filter(Boolean).join(' ') || undefined;
    evidence.push('manifest.json (CurseForge pack metadata)');
  }
  if (mf?.manifestType === 'minecraftModpack' && !modJars.length) {
    info.kind = 'curseforge-client';
    info.problem =
      'This is the CurseForge app export (the normal download): it only lists the mods, and CurseForge blocks downloading them without an API key. On the pack\'s CurseForge page open "Files", pick the same version and download the "Server Pack" (or "Server Files") zip instead, then drop that here.';
    return info;
  }

  // ServerPackCreator / ATM style variables.txt
  const vars = file('variables.txt');
  if (vars) {
    const v = kv(vars);
    const loader = LOADER_ALIASES[(v.MODLOADER ?? '').toLowerCase()];
    if (v.MINECRAFT_VERSION) info.mc = v.MINECRAFT_VERSION;
    if (loader) info.loader = loader;
    const lv = v.MODLOADER_VERSION ?? v.NEOFORGE_VERSION ?? v.FORGE_VERSION ?? v.FABRIC_LOADER_VERSION ?? v.QUILT_LOADER_VERSION;
    if (lv) info.loaderVersion = lv;
    if (loader || v.MINECRAFT_VERSION) evidence.push('variables.txt');
  }
  // Installer jars and installed libraries.
  for (const n of rel) {
    let m: RegExpExecArray | null;
    if ((m = /(?:^|\/)neoforge-(\d[\w.-]*?)-installer\.jar$/i.exec(n)) || (m = /^libraries\/net\/neoforged\/neoforge\/([^/]+)\//.exec(n))) {
      info.loader ??= 'NEOFORGE';
      if (info.loader === 'NEOFORGE') {
        info.loaderVersion ??= m[1];
        info.mc ??= neoforgeToMc(m[1]);
        evidence.push(n.split('/').pop()!.endsWith('installer.jar') ? n : `libraries: neoforge ${m[1]}`);
      }
    } else if ((m = /(?:^|\/)forge-(\d[\d.]*)-(\d[\w.-]*?)-(?:installer|universal|server|shim)\.jar$/i.exec(n)) || (m = /^libraries\/net\/minecraftforge\/forge\/(\d[\d.]*)-([^/]+)\//.exec(n))) {
      info.loader ??= 'FORGE';
      if (info.loader === 'FORGE') {
        info.mc ??= m[1];
        info.loaderVersion ??= m[2];
        evidence.push(`forge ${m[1]}-${m[2]}`);
      }
    } else if ((m = /^libraries\/net\/fabricmc\/fabric-loader\/([^/]+)\//.exec(n))) {
      info.loader ??= 'FABRIC';
      if (info.loader === 'FABRIC') (info.loaderVersion ??= m[1]), evidence.push(`fabric-loader ${m[1]}`);
    } else if ((m = /^libraries\/org\/quiltmc\/quilt-loader\/([^/]+)\//.exec(n))) {
      info.loader ??= 'QUILT';
      if (info.loader === 'QUILT') (info.loaderVersion ??= m[1]), evidence.push(`quilt-loader ${m[1]}`);
    } else if ((m = /^(?:libraries\/net\/minecraft\/server\/([\d.]+)\/|versions\/([\d.]+)\/|\.fabric\/server\/([\d.]+)-server\.jar|minecraft_server\.([\d.]+)\.jar)/.exec(n))) {
      info.mc ??= m[1] ?? m[2] ?? m[3] ?? m[4];
    }
  }
  const launcher = rel.find((n) => /^(fabric|quilt)-server-launch\.jar$/i.test(n));
  if (!info.loader && launcher) {
    info.loader = launcher.startsWith('quilt') ? 'QUILT' : 'FABRIC';
    evidence.push(launcher);
  }

  if (!modJars.length && !info.loader) {
    info.problem = 'This zip has no mods folder and no loader files, so it does not look like a server pack. Drop the "Server Pack" zip or a .mrpack.';
    return info;
  }
  info.kind = 'serverpack';
  if (info.loader && info.loaderVersion) info.type = info.loader;
  else if (launcher) {
    info.type = 'CUSTOM';
    info.customServer = `/data/${launcher}`;
  } else if (info.loader) info.type = info.loader;
  if (!info.loader) info.problem = 'Found mods but could not tell which loader (Forge, NeoForge, Fabric, Quilt) the pack uses. Pick it below.';
  else if (!info.mc) info.problem = 'Could not find the Minecraft version in the pack. Pick it below.';
  return info;
}

// Heap suggestion by mod count.
export function memoryForMods(mods: number): string {
  if (mods < 1) return '4G';
  if (mods < 60) return '4G';
  if (mods < 150) return '6G';
  if (mods < 300) return '8G';
  return '10G';
}
