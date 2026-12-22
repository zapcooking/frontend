// Loaded into the website's server by demo.mjs. Every relay it opens is the local one, and
// Pantry is made up, so nothing leaves this computer. QA_CONTROL is a file that demo.mjs
// changes while the server runs: { names, relays: 'ok' | 'down', blogs, members }, where blogs
// has a status and a page for each made-up homepage, or where it sends visitors, and members
// says 'ended' or 'down' for an account. Everyone else is a member.
import { readFileSync } from 'node:fs';

const control = () => JSON.parse(readFileSync(process.env.QA_CONTROL, 'utf8'));
const RealWebSocket = globalThis.WebSocket;
const realFetch = globalThis.fetch;

globalThis.WebSocket = class extends RealWebSocket {
  constructor() {
    super(control().relays === 'down' ? 'ws://127.0.0.1:9' : process.env.QA_RELAY);
  }
};
globalThis.fetch = async (input, init) => {
  const url = new URL(input?.url ?? String(input));
  if (['127.0.0.1', 'localhost'].includes(url.hostname)) return realFetch(input, init);
  const blog = control().blogs?.[url.href];
  if (blog?.to) return new Response(null, { status: 302, headers: { Location: blog.to } });
  if (blog)
    return new Response(blog.html ?? '', {
      status: blog.status ?? 200,
      headers: { 'Content-Type': 'text/html' }
    });
  if (url.hostname !== 'pantry.zap.cooking') throw new Error(`blocked by the check: ${url.host}`);
  const { names, members = {} } = control();
  if (url.pathname.startsWith('/api/members/')) {
    const state = members[url.pathname.split('/').pop()] ?? 'active';
    if (state === 'down') return new Response('', { status: 500 });
    return Response.json({ status: state, is_member: state === 'active' });
  }
  if (url.pathname.startsWith('/api/nip05/')) {
    const found = Object.keys(names).find((n) => url.pathname.endsWith(names[n]));
    return found ? Response.json({ username: found }) : new Response('', { status: 404 });
  }
  const name = url.searchParams.get('name');
  return Response.json({ names: names[name] ? { [name]: names[name] } : {} });
};
