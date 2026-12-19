// A pretend web for the Bites check: every https host the page asks for is this process, so slow,
// stuck and missing videos, and slow or stalled uploads, are real connections and nothing is public.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer as createProxy } from 'node:http';
import { createServer } from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const listen = (server) =>
  new Promise((go) => server.listen(0, '127.0.0.1', () => go(server.address().port)));

/** `files`: path → Buffer, on any host. `/never…` never answers, and the rest is a 404. */
export async function startWeb(files) {
  const dir = mkdtempSync(join(tmpdir(), 'bites-qa-'));
  const [key, cert] = ['key.pem', 'cert.pem'].map((name) => join(dir, name));
  execFileSync(
    'openssl',
    `req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=qa -keyout ${key} -out ${cert}`.split(' '),
    { stdio: 'ignore' }
  );
  const web = {
    files,
    /** 'works' | 'fails' | 'stalls' | bytes per second */
    uploads: 'works',
    /** 'works' | 'never' (taken, but never answered) */
    posters: 'works',
    /** Uploads the server took, and every one that was started. */
    uploaded: [],
    started: 0,
    asked: []
  };

  function upload(req, res) {
    web.started++;
    const mode = web.uploads;
    if (mode === 'fails') return void req.resume().on('end', () => res.writeHead(500).end('{}'));
    const parts = [];
    let got = 0;
    const began = Date.now();
    req.on('data', (chunk) => {
      parts.push(chunk);
      got += chunk.length;
      if (mode === 'stalls' && got > 1e6) return req.pause();
      const ahead = typeof mode === 'number' ? (got / mode) * 1000 - (Date.now() - began) : 0;
      if (ahead > 0) {
        req.pause();
        setTimeout(() => req.resume(), ahead);
      }
    });
    req.on('end', () => {
      const body = Buffer.concat(parts);
      const start = body.indexOf('\r\n\r\n') + 4;
      const bytes = body.subarray(start, body.lastIndexOf('\r\n--'));
      const type = /content-type: (\S+)/i.exec(body.subarray(0, start).toString())[1];
      if (type.startsWith('image') && web.posters === 'never') return void (web.posterAsked = true);
      const name = `/up${web.uploaded.length}.${type.startsWith('image') ? 'jpg' : 'mov'}`;
      files[name] = bytes;
      web.uploaded.push({ name, type, bytes });
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(
          JSON.stringify({ status: 'success', data: [{ url: `https://media.example${name}` }] })
        );
    });
  }

  const site = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', '*, authorization');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    if (req.method !== 'GET' && req.method !== 'HEAD') return upload(req, res);
    const path = req.url.split('?')[0];
    web.asked.push(path);
    if (path.startsWith('/never')) return;
    const bytes = files[path];
    if (!bytes) return res.writeHead(404).end();
    const type = { mp4: 'video/mp4', mov: 'video/quicktime', jpg: 'image/jpeg' }[
      path.split('.').pop()
    ];
    const [, a, b] = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '') ?? [];
    const from = Number(a ?? 0);
    const to = Math.min(b ? Number(b) : Infinity, bytes.length - 1);
    const head = {
      'content-type': type,
      'accept-ranges': 'bytes',
      'content-length': to - from + 1
    };
    if (a) head['content-range'] = `bytes ${from}-${to}/${bytes.length}`;
    res.writeHead(a ? 206 : 200, head).end(bytes.subarray(from, to + 1));
  });
  const sitePort = await listen(site);
  const proxy = createProxy((_, res) => res.writeHead(502).end());
  proxy.on('connect', (req, socket, head) => {
    const up = connect(sitePort, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 OK\r\n\r\n');
      up.write(head);
      up.pipe(socket).pipe(up);
    });
    for (const s of [up, socket]) s.on('error', () => (up.destroy(), socket.destroy()));
  });
  const port = await listen(proxy);
  return Object.assign(web, {
    proxy: `http://127.0.0.1:${port}`,
    close: () => {
      for (const s of [proxy, site]) {
        s.close();
        s.closeAllConnections();
      }
    }
  });
}
