// Real version lists for the create wizard: Mojang's manifest, PaperMC Fill v3, Fabric/Quilt
// meta, Forge and NeoForge maven, Modrinth and (with Dev's key) CurseForge. Cached in memory.
import { suggestJava, type JavaVersion, type McType } from './spec.js';

export type Fetch = (url: string, init?: { headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<any>; text(): Promise<string> }>;

const UA = 'chevvyy/homelab-ui (homelab controller; howellsas.com)';
const TTL = 60 * 60 * 1000;

export class CatalogError extends Error {
  status = 502;
}

export class Catalog {
  private cache = new Map<string, { at: number; value: unknown }>();
  constructor(
    private fetch: Fetch,
    private now: () => number = Date.now,
  ) {}

  private async cached<T>(key: string, fn: () => Promise<T>, ttl = TTL): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < ttl) return hit.value as T;
    const value = await fn();
    this.cache.set(key, { at: this.now(), value });
    return value;
  }

  private async json(url: string, headers: Record<string, string> = {}): Promise<any> {
    const res = await this.fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json', ...headers } });
    if (!res.ok) throw new CatalogError(`${new URL(url).host} answered HTTP ${res.status}`);
    return res.json();
  }

  private async text(url: string): Promise<string> {
    const res = await this.fetch(url, { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new CatalogError(`${new URL(url).host} answered HTTP ${res.status}`);
    return res.text();
  }

  mojang(): Promise<{ latest: { release: string; snapshot: string }; versions: { id: string; type: string; url: string; releaseTime: string }[] }> {
    return this.cached('mojang', () => this.json('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json'));
  }

  // Game versions a server type can run, newest first.
  async gameVersions(type: McType, snapshots = false): Promise<string[]> {
    const stable = (v: string) => /^\d+(\.\d+)+$/.test(v);
    switch (type) {
      case 'VANILLA': {
        const m = await this.mojang();
        return m.versions.filter((v) => v.type === 'release' || (snapshots && v.type === 'snapshot')).map((v) => v.id);
      }
      case 'PAPER': {
        const d = await this.cached('paper', () => this.json('https://fill.papermc.io/v3/projects/paper'));
        const all: string[] = Object.values<string[]>(d.versions ?? {}).flat();
        return all.filter((v) => snapshots || stable(v));
      }
      case 'FABRIC': {
        const d: any[] = await this.cached('fabric-game', () => this.json('https://meta.fabricmc.net/v2/versions/game'));
        return d.filter((v) => snapshots || v.stable).map((v) => v.version);
      }
      case 'QUILT': {
        const d: any[] = await this.cached('quilt-game', () => this.json('https://meta.quiltmc.org/v3/versions/game'));
        return d.filter((v) => snapshots || v.stable).map((v) => v.version);
      }
      case 'FORGE': {
        const all = await this.forgeAll();
        return [...new Set(all.map((v) => v.split('-')[0]))].sort(cmpVersionDesc);
      }
      case 'NEOFORGE': {
        const all = await this.neoforgeAll();
        const mcs = new Set<string>();
        for (const v of all) {
          const mc = neoforgeToMc(v);
          if (mc) mcs.add(mc);
        }
        return [...mcs].filter((v) => snapshots || stable(v)).sort(cmpVersionDesc);
      }
      default:
        return [];
    }
  }

  // Loader versions for one game version, newest first. `recommended` = the one to preselect.
  async loaderVersions(type: McType, mc: string): Promise<{ versions: string[]; recommended?: string }> {
    switch (type) {
      case 'FABRIC': {
        const d: any[] = await this.cached('fabric-loader', () => this.json('https://meta.fabricmc.net/v2/versions/loader'));
        const versions = d.map((v) => v.version);
        return { versions, recommended: d.find((v) => v.stable)?.version ?? versions[0] };
      }
      case 'QUILT': {
        const d: any[] = await this.cached('quilt-loader', () => this.json('https://meta.quiltmc.org/v3/versions/loader'));
        const versions = d.map((v) => v.version);
        return { versions, recommended: versions.find((v) => !/beta|alpha|rc/i.test(v)) ?? versions[0] };
      }
      case 'FORGE': {
        const all = await this.forgeAll();
        const versions = all.filter((v) => v.startsWith(`${mc}-`)).map((v) => v.slice(mc.length + 1));
        const promos = await this.cached('forge-promos', () => this.json('https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json')).catch(() => ({ promos: {} }));
        return { versions, recommended: promos.promos?.[`${mc}-recommended`] ?? promos.promos?.[`${mc}-latest`] ?? versions[0] };
      }
      case 'NEOFORGE': {
        const all = await this.neoforgeAll();
        const versions = all.filter((v) => neoforgeToMc(v) === mc).reverse();
        return { versions, recommended: versions.find((v) => !/beta/.test(v)) ?? versions[0] };
      }
      default:
        return { versions: [] };
    }
  }

  private forgeAll(): Promise<string[]> {
    return this.cached('forge', async () => {
      const xml = await this.text('https://maven.minecraftforge.net/net/minecraftforge/forge/maven-metadata.xml');
      return [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map((m) => m[1]);
    });
  }

  private neoforgeAll(): Promise<string[]> {
    return this.cached('neoforge', async () => (await this.json('https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge')).versions ?? []);
  }

  // Java to suggest: Mojang's per-version javaVersion when the version is in the manifest.
  async java(mc: string): Promise<{ java: JavaVersion; source: string }> {
    try {
      const m = await this.mojang();
      const v = m.versions.find((x) => x.id === mc);
      if (v) {
        const d = await this.cached(`mojang-${mc}`, () => this.json(v.url), 24 * TTL);
        const major = d.javaVersion?.majorVersion;
        if (major) return { java: suggestJava(mc, major), source: `Mojang says Java ${major}` };
      }
    } catch {
      /* fall back to the version-number rule */
    }
    return { java: suggestJava(mc), source: 'by version number' };
  }

  // ---- Modpacks ----------------------------------------------------------------------------

  async modrinthSearch(q: string) {
    const facets = encodeURIComponent(JSON.stringify([['project_type:modpack'], ['server_side:required', 'server_side:optional']]));
    const d = await this.json(`https://api.modrinth.com/v2/search?limit=20&index=relevance&facets=${facets}&query=${encodeURIComponent(q)}`);
    return (d.hits ?? []).map((h: any) => ({ id: h.project_id, slug: h.slug, title: h.title, description: h.description, downloads: h.downloads, icon: h.icon_url, versions: (h.versions ?? []).slice(-3).reverse(), loaders: (h.categories ?? []).filter((c: string) => ['fabric', 'forge', 'neoforge', 'quilt'].includes(c)), updated: h.date_modified }));
  }

  async modrinthVersions(slug: string) {
    if (!/^[\w.-]{1,64}$/.test(slug)) throw new CatalogError('Bad project');
    const d: any[] = await this.json(`https://api.modrinth.com/v2/project/${encodeURIComponent(slug)}/version`);
    return d.slice(0, 50).map((v) => ({ id: v.id, name: v.name, number: v.version_number, gameVersions: v.game_versions ?? [], loaders: v.loaders ?? [], type: v.version_type, published: v.date_published }));
  }

  async curseforgeSearch(apiKey: string, q: string) {
    const d = await this.json(`https://api.curseforge.com/v1/mods/search?gameId=432&classId=4471&pageSize=20&sortField=2&sortOrder=desc&searchFilter=${encodeURIComponent(q)}`, { 'x-api-key': apiKey });
    return (d.data ?? []).map((m: any) => ({ id: m.id, slug: m.slug, title: m.name, description: m.summary, downloads: m.downloadCount, icon: m.logo?.thumbnailUrl, updated: m.dateModified }));
  }

  async curseforgeFiles(apiKey: string, modId: string) {
    if (!/^\d{1,12}$/.test(modId)) throw new CatalogError('Bad project');
    const d = await this.json(`https://api.curseforge.com/v1/mods/${modId}/files?pageSize=30`, { 'x-api-key': apiKey });
    return (d.data ?? []).map((f: any) => ({ id: String(f.id), name: f.displayName, gameVersions: (f.gameVersions ?? []).filter((g: string) => /^\d/.test(g)), published: f.fileDate, serverPack: !!f.serverPackFileId }));
  }
}

// NeoForge numbering: 1.X.Y -> "X.Y.n" (20.4.x = 1.20.4, 21.1.x = 1.21.1); year-based 26.A[.B]
// -> "26.A.B.n" (26.3.0.x = 26.3, 26.1.2.x = 26.1.2). "0.25w14craftmine..." is an April-fools build.
export function neoforgeToMc(v: string): string | undefined {
  const p = v.split('-')[0].split('.');
  const n = p.map(Number);
  if (n.some((x) => !Number.isFinite(x)) || n[0] === 0) return undefined;
  if (n[0] >= 26 && p.length >= 4) return n[2] === 0 ? `${n[0]}.${n[1]}` : `${n[0]}.${n[1]}.${n[2]}`;
  if (n[0] >= 20 && n[0] < 26) return n[1] === 0 ? `1.${n[0]}` : `1.${n[0]}.${n[1]}`;
  return undefined;
}

export function cmpVersionDesc(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number(x));
  const pb = b.split(/[.-]/).map((x) => Number(x));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] || 0) - (pa[i] || 0);
    if (d) return d;
  }
  return 0;
}
