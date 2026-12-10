// Runs a command in a pod container over the API server's WebSocket exec endpoint
// (v5.channel.k8s.io: binary frames, first byte = channel; 0 stdin, 1 stdout, 2 stderr,
// 3 status JSON, 255 close-stream). Bounded by a timeout and an output cap.
import WebSocket from 'ws';
import { R, resourcePath, wsOptions } from './client.js';

export interface ExecResult {
  stdout: Buffer;
  stderr: string;
  code: number;
}

export class ExecError extends Error {
  constructor(
    message: string,
    public status = 502,
  ) {
    super(message);
  }
}

export async function execPod(namespace: string, pod: string, container: string, command: string[], opts: { stdin?: Buffer | string; timeoutMs?: number; maxBytes?: number } = {}): Promise<ExecResult> {
  const qs = new URLSearchParams();
  for (const c of command) qs.append('command', c);
  qs.set('container', container);
  qs.set('stdout', 'true');
  qs.set('stderr', 'true');
  if (opts.stdin !== undefined) qs.set('stdin', 'true');
  const { url, options } = await wsOptions(`${resourcePath(R.pods, namespace, pod, 'exec')}?${qs}`);
  const max = opts.maxBytes ?? 8 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, ['v5.channel.k8s.io', 'v4.channel.k8s.io'], { ...options, handshakeTimeout: 15_000 });
    const out: Buffer[] = [];
    let outLen = 0;
    let err = '';
    let status: any;
    let settled = false;
    const finish = (e?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      if (e) return reject(e);
      let code = 0;
      if (status && status.status !== 'Success') {
        const c = status.details?.causes?.find((x: any) => x.reason === 'ExitCode');
        code = c ? Number(c.message) : 1;
        if (!c && status.message) err += status.message;
      }
      resolve({ stdout: Buffer.concat(out), stderr: err, code });
    };
    const timer = setTimeout(() => finish(new ExecError(`Command in ${pod} timed out`, 504)), opts.timeoutMs ?? 30_000);
    ws.on('open', () => {
      if (opts.stdin === undefined) return;
      const data = Buffer.isBuffer(opts.stdin) ? opts.stdin : Buffer.from(opts.stdin, 'utf8');
      // Send stdin in chunks, then close it (v5 only) so `cat > file` ends.
      for (let i = 0; i < data.length; i += 256 * 1024) ws.send(Buffer.concat([Buffer.from([0]), data.subarray(i, i + 256 * 1024)]));
      if (ws.protocol === 'v5.channel.k8s.io') ws.send(Buffer.from([255, 0]));
    });
    ws.on('message', (raw: Buffer) => {
      const b = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as any);
      if (!b.length) return;
      const ch = b[0];
      const payload = b.subarray(1);
      if (ch === 1) {
        outLen += payload.length;
        if (outLen > max) return finish(new ExecError('Output too large', 413));
        out.push(payload);
      } else if (ch === 2) err += payload.toString('utf8').slice(0, 64 * 1024);
      else if (ch === 3) {
        try {
          status = JSON.parse(payload.toString('utf8'));
        } catch {
          /* ignore */
        }
      }
    });
    ws.on('unexpected-response', (_req, res) => {
      let body = '';
      res.on('data', (c: Buffer) => (body += c.toString('utf8')));
      res.on('end', () => {
        let msg = body;
        try {
          msg = JSON.parse(body).message ?? body;
        } catch {
          /* ignore */
        }
        finish(new ExecError(`exec refused (${res.statusCode}): ${msg}`.slice(0, 500), res.statusCode === 403 ? 403 : 502));
      });
    });
    ws.on('error', (e) => finish(new ExecError(`exec failed: ${e.message}`)));
    ws.on('close', () => finish());
  });
}
