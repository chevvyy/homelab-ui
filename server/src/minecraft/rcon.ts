// Minimal Source RCON client (the protocol Minecraft speaks on 25575). One connection per call:
// auth, one command, read the reply. The password is only ever held in memory, never logged.
import net from 'node:net';

const AUTH = 3;
const EXEC = 2;

function packet(id: number, type: number, body: string): Buffer {
  const b = Buffer.from(body, 'utf8');
  const buf = Buffer.alloc(14 + b.length);
  buf.writeInt32LE(10 + b.length, 0);
  buf.writeInt32LE(id, 4);
  buf.writeInt32LE(type, 8);
  b.copy(buf, 12);
  return buf; // last two bytes are already 0
}

export class RconError extends Error {
  status = 502;
}

export interface RconTarget {
  host: string;
  port: number;
  password: string;
}

// Sends one command and returns the reply text. Long replies arrive as several packets; a marker
// command (an empty EXEC with another id) tells us when the reply is complete.
export function rconCommand(t: RconTarget, command: string, timeoutMs = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: t.host, port: t.port });
    let buf = Buffer.alloc(0);
    let authed = false;
    let out = '';
    const done = (e?: Error, v?: string) => {
      clearTimeout(timer);
      sock.destroy();
      if (e) reject(e);
      else resolve(v ?? '');
    };
    const timer = setTimeout(() => done(authed && out ? undefined : new RconError(authed ? 'The server did not answer the command in time.' : 'Could not reach the server console (RCON) in time.'), out), timeoutMs);
    sock.on('connect', () => sock.write(packet(1, AUTH, t.password)));
    sock.on('error', (e: any) => done(new RconError(e?.code === 'ECONNREFUSED' ? 'RCON refused the connection (server still starting, or RCON disabled).' : `RCON connection failed: ${e?.code ?? e?.message}`)));
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readInt32LE(0);
        if (buf.length < len + 4) break;
        const id = buf.readInt32LE(4);
        const type = buf.readInt32LE(8);
        const body = buf.subarray(12, 4 + len - 2).toString('utf8');
        buf = buf.subarray(len + 4);
        if (!authed) {
          if (type !== 2) continue; // some servers send an empty RESPONSE_VALUE before the auth reply
          if (id === -1) return done(new RconError('RCON rejected the password (the Secret and server.properties disagree).'));
          authed = true;
          sock.write(packet(2, EXEC, command));
          sock.write(packet(3, EXEC, ''));
          continue;
        }
        if (id === 2) out += body;
        else if (id === 3) return done(undefined, out);
      }
    });
    sock.on('close', () => done(authed ? undefined : new RconError('RCON closed the connection.'), out));
  });
}
