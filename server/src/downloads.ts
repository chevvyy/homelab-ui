// Serves the native app installers that apps.yml builds and bakes into the image (downloads/
// is absent in local dev and in images built before that workflow exists; the route then 404s).
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';
import { config } from './config.js';

type Manifest = { version: string; files: { label: string; filename: string; note?: string }[] };

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

function page(manifest: Manifest | null): string {
  const rows = (manifest?.files ?? [])
    .map(
      (f) =>
        `<li><a href="/downloads/files/${encodeURIComponent(f.filename)}">${escapeHtml(f.label)}</a>` +
        (f.note ? ` <span class="note">${escapeHtml(f.note)}</span>` : '') +
        `</li>`,
    )
    .join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Homelab Controller — downloads</title>
<style>
  body { font-family: system-ui, sans-serif; background: #0f1115; color: #e6e8eb; max-width: 40rem; margin: 2rem auto; padding: 0 1rem; }
  h1 { font-size: 1.3rem; } h2 { font-size: 1rem; margin-top: 2rem; color: #9aa4b2; }
  ul { padding-left: 1.2rem; } li { margin: 0.5rem 0; }
  a { color: #5b9dff; } .note { color: #9aa4b2; font-size: 0.85em; display: block; }
  code { background: #1a1d24; padding: 0.1em 0.4em; border-radius: 4px; }
</style>
</head>
<body>
<h1>Homelab Controller apps</h1>
${
  manifest
    ? `<p>Version ${escapeHtml(manifest.version)}. Your device must be on the tailnet to sign in, same as the web app.</p><ul>${rows}</ul>`
    : `<p>No builds available yet.</p>`
}
<h2>iPhone / iPad</h2>
<p>No install needed: open this site in Safari, tap Share → <strong>Add to Home Screen</strong>.</p>
<h2>Notes</h2>
<ul>
  <li>Windows: unsigned, so SmartScreen will warn once — click <em>More info → Run anyway</em>.</li>
  <li>macOS: unsigned, so Gatekeeper will block the first launch — right-click the app → <em>Open</em>, or run
    <code>xattr -d com.apple.quarantine</code> on it.</li>
  <li>Android: enable <em>Install unknown apps</em> for your browser/file manager to install the APK.</li>
</ul>
</body>
</html>`;
}

export function registerDownloads(app: FastifyInstance): void {
  const dir = resolve(config.downloadsDir);
  if (!existsSync(dir)) {
    app.log.warn(`downloads dir not found at ${dir}; /downloads disabled`);
    return;
  }

  void app.register(fastifyStatic, { root: dir, prefix: '/downloads/files/', decorateReply: false });

  app.get('/downloads', async (_req, reply) => {
    let manifest: Manifest | null = null;
    const manifestPath = join(dir, 'manifest.json');
    if (existsSync(manifestPath)) {
      try {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      } catch (e) {
        app.log.warn({ err: e }, 'failed to parse downloads manifest.json');
      }
    }
    reply.type('text/html').send(page(manifest));
  });
}
