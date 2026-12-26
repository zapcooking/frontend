// Runs the Cook+ reminder in Cloudflare's own runtime (workerd), where the old one crashed:
// the website's two routes, then the scheduler, with made-up members.
//
//   node scripts/qa/membership-reminder/workerd.mjs
//
// Every request and relay connection is answered here, so nothing leaves this computer.
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { generateSecretKey, getPublicKey, nip04, nip19, verifyEvent } from 'nostr-tools';

// Both come with wrangler.
const wrangler = createRequire(createRequire(import.meta.url).resolve('wrangler/package.json'));
const { build } = wrangler('esbuild');
const {
  Miniflare,
  convertV4MiniflareOptions,
  Response: MfResponse,
  WebSocketPair
} = wrangler('miniflare');

const root = resolve(import.meta.dirname, '../../..');
let failed = 0;
const check = (what, ok, got = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${ok ? '' : `  got: ${JSON.stringify(got)}`}`);
};

const dir = mkdtempSync(join(tmpdir(), 'reminder-'));
const bundle = async (name, stdin) => {
  await build({
    stdin: { contents: stdin, resolveDir: root, loader: 'ts' },
    outfile: join(dir, name),
    bundle: true,
    format: 'esm',
    platform: 'node',
    conditions: ['workerd', 'worker', 'browser'],
    mainFields: ['browser', 'module', 'main'],
    external: ['node:*'],
    define: { 'import.meta.env.DEV': 'false' },
    alias: { $lib: join(root, 'src/lib') },
    plugins: [
      {
        name: 'sveltekit-env',
        setup(b) {
          b.onResolve({ filter: /^\$env\/dynamic\/private$/ }, () => ({
            path: 'env',
            namespace: 'env'
          }));
          b.onLoad({ filter: /.*/, namespace: 'env' }, () => ({
            contents: 'export const env = {};'
          }));
        }
      }
    ],
    logLevel: 'error'
  });
  return readFileSync(join(dir, name), 'utf8');
};

const member = generateSecretKey();
const admin = getPublicKey(generateSecretKey());
const sender = generateSecretKey();
const hex = (bytes) => Buffer.from(bytes).toString('hex');
const DAY = 86400_000;
const row = (secret, over) => ({
  pubkey: getPublicKey(secret),
  status: 'active',
  subscription_end: new Date(Date.now() + 6.5 * DAY).toISOString(),
  payment_id: 'made-up',
  payment_method: 'lightning_strike',
  ...over
});
const members = [
  row(member, {}),
  row(generateSecretKey(), { payment_method: 'stripe' }),
  row(generateSecretKey(), { payment_id: 'genesis_9' })
];

let relays = 'up';
let websiteDown = false;
let events = [];
const unexpected = [];
let website;
/** Everything the two workers ask the outside for. */
async function outside(request) {
  const url = new URL(request.url);
  if (request.headers.get('Upgrade') === 'websocket') {
    if (relays === 'down') return new MfResponse('no', { status: 503 });
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    server.addEventListener('message', ({ data }) => {
      const [type, event] = JSON.parse(String(data));
      if (type !== 'EVENT') return;
      events.push(event);
      // A first frame that isn't the answer, as some real relays send.
      server.send(JSON.stringify(['AUTH', 'x']));
      server.send(JSON.stringify(['OK', event.id, true, '']));
    });
    return new MfResponse(null, { status: 101, webSocket: client });
  }
  if (url.host === 'pantry.zap.cooking' && url.pathname === '/api/members')
    return MfResponse.json({ members, total: members.length });
  if (url.pathname === '/api/cron/report-digest')
    return MfResponse.json({ result: 'nothing-open' });
  if (url.host === 'zap.cooking' && url.pathname.startsWith('/api/cron/')) {
    if (websiteDown) return new MfResponse('<html>Down</html>', { status: 502 });
    return website.dispatchFetch(request.url, {
      method: request.method,
      headers: { authorization: request.headers.get('authorization') ?? '' }
    });
  }
  unexpected.push(request.url);
  return new MfResponse('not here', { status: 404 });
}

const start = (options) => new Miniflare(convertV4MiniflareOptions({ ...shared, ...options }));
const shared = {
  modules: true,
  compatibilityDate: '2025-01-01',
  compatibilityFlags: ['nodejs_compat'],
  outboundService: outside
};
const settings = { CRON_SECRET: 'made-up', NOTIFICATION_PRIVATE_KEY: hex(sender) };
website = start({
  script: await bundle(
    'website.mjs',
    `import { POST } from './src/routes/api/cron/check-expiring-memberships/+server';
     import { GET } from './src/routes/api/cron/test-notification/+server';
     export default {
       fetch: (request, env) => {
         const url = new URL(request.url);
         const route = url.pathname.endsWith('test-notification') ? GET : POST;
         return route({ request, url, platform: { env } });
       }
     };`
  ),
  bindings: { ...settings, RELAY_API_SECRET: 'made-up' },
  d1Databases: ['SCHEDULER_DB']
});
const scheduler = start({
  script: await bundle('scheduler.mjs', `export { default } from './workers/cron/index.js';`),
  bindings: settings
});
const daily = async () => {
  events = [];
  await (await scheduler.getWorker()).scheduled({ cron: '0 9 * * *' });
  return new Map(events.map((e) => [e.id, e]));
};
const ADMINS = readFileSync(join(root, 'src/lib/adminAuth.ts'), 'utf8').match(/'[0-9a-f]{64}'/g);
const isForAdmins = (sent) =>
  sent.size === ADMINS.length &&
  [...sent.values()].every((e) => ADMINS.includes(`'${e.tags[0][1]}'`));

try {
  // The table isn't there yet: how it will be between the merge and go-live.
  check(
    'before the table exists, the admins are told and no member is',
    isForAdmins(await daily())
  );

  const db = await website.getD1Database('SCHEDULER_DB');
  const migration = readFileSync(
    join(root, 'migrations/scheduler/0017_create_membership_reminders.sql'),
    'utf8'
  );
  await db.prepare(migration.replace(/--.*$/gm, '')).run();

  let sent = await daily();
  check('one reminder goes out, and nothing to the admins', sent.size === 1, sent.size);
  const [event] = sent.values();
  check(
    'it is signed by the notification account',
    verifyEvent(event) && event.pubkey === getPublicKey(sender)
  );
  const text = nip04.decrypt(member, event.pubkey, event.content);
  check('the member can read it', text.includes('due for renewal in 7 days'), text);

  check('a second run sends nothing', (await daily()).size === 0);

  websiteDown = true;
  check('website down: the admins are told', isForAdmins(await daily()));
  websiteDown = false;

  members[0].subscription_end = new Date(Date.now() + 6.6 * DAY).toISOString();
  relays = 'down';
  const res = await website.dispatchFetch(
    'https://zap.cooking/api/cron/check-expiring-memberships',
    {
      method: 'POST',
      headers: { authorization: 'Bearer made-up' }
    }
  );
  check('no relay takes it: an error', res.status === 500 && (await res.json()).failed === 1);
  relays = 'up';

  events = [];
  const one = await website.dispatchFetch(
    `https://zap.cooking/api/cron/test-notification?npub=${nip19.npubEncode(admin)}`,
    { headers: { authorization: 'Bearer made-up' } }
  );
  check('the test address sends one', one.status === 200 && events[0]?.tags[0][1] === admin);
  check('nothing else was asked for', unexpected.length === 0, unexpected);
} finally {
  await Promise.all([website.dispose(), scheduler.dispose()]);
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
