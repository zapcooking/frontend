// See https://kit.svelte.dev/docs/types#app
// for information about these interfaces
declare global {
  namespace svelteHTML {
    interface HTMLAttributes<T> {
      'on:click_outside'?: (event: CustomEvent<MouseEvent>) => void;
    }
  }

  namespace App {
    // interface Error {}
    // interface Locals {}
    // interface PageData {}
      interface Platform {
        /** Cloudflare ExecutionContext (adapter-cloudflare's `ctx`). */
        ctx?: { waitUntil(promise: Promise<unknown>): void };
        env?: {
          RELAY_API_SECRET: string;
          RELAY_ICON?: string;
          NOTIFICATION_PRIVATE_KEY?: string;
          CRON_SECRET?: string;
          MEMBERSHIP_ENABLED?: string;
          /** OpenAI API key — used by /api/extract-recipe and /api/nourish. */
          OPENAI_API_KEY?: string;
          MEMBERSHIP_LIGHTNING_ADDRESS?: string;
          STRIKE_API_KEY?: string;
          STRIKE_API_BASE_URL?: string;
          STRIKE_WEBHOOK_SECRET?: string;
          STRIPE_SECRET_KEY?: string;
          STRIPE_WEBHOOK_SECRET?: string;
          /** KV namespace for URL shortlinks (Cloudflare Pages: bind in dashboard as SHORTLINKS) */
          SHORTLINKS?: {
            get(key: string, type?: 'text' | 'json'): Promise<string | unknown | null>;
            put(key: string, value: string, options?: { expirationTtl?: number; expiration?: number }): Promise<void>;
          };
          /**
           * General-purpose KV for small server stores: Lightning invoice
           * metadata, promo codes, reads moderation lists, rate-limit buckets.
           * (Named for the retired NIP-108 gated-recipe store it once held.)
           */
          GATED_CONTENT?: {
            get(key: string, type?: 'text' | 'json'): Promise<string | unknown | null>;
            put(
              key: string,
              value: string,
              options?: { expirationTtl?: number; metadata?: unknown }
            ): Promise<void>;
            delete(key: string): Promise<void>;
            list(options?: {
              prefix?: string;
              limit?: number;
              cursor?: string;
            }): Promise<{
              keys: { name: string; metadata?: unknown }[];
              list_complete?: boolean;
              cursor?: string;
            }>;
          };
          /** KV namespace for anon Nourish-score flag submissions, rate-limit buckets, and daily IP-hash salts. */
          NOURISH_FLAGS?: {
            get(key: string, type?: 'text' | 'json'): Promise<string | unknown | null>;
            put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
            delete(key: string): Promise<void>;
            list(options?: { prefix?: string; limit?: number }): Promise<{ keys: { name: string }[] }>;
          };
          /**
           * KV namespace for passkey vault-sync blobs, keyed by
           * sha256(credentialId) hex ONLY — never indexed by pubkey (R2).
           * Also holds the vault-sync routes' rate-limit buckets and
           * challenge tombstones.
           */
          VAULT_SYNC?: {
            get(key: string, type?: 'text' | 'json'): Promise<string | unknown | null>;
            put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
            delete(key: string): Promise<void>;
          };
          /** HMAC key for vault-sync challenges. Distinct values in Production and Preview. */
          VAULT_SYNC_CHALLENGE_SECRET?: string;
          /**
           * 64-hex-char AES-256-GCM key for scheduled-post encryption at
           * rest. Secret (Pages project + cron worker) — never committed.
           */
          SCHEDULE_ENC_KEY?: string;
          /**
           * KV namespace for /pow merged-PR shards, sync cursors and the
           * cached summary. Preview binds a separate namespace.
           */
          POW?: {
            get(key: string, type?: 'text' | 'json'): Promise<string | unknown | null>;
            put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
            delete(key: string): Promise<void>;
          };
          /**
           * Fine-grained GitHub token for /api/pow: read-only metadata + pull
           * requests on the REPOS in $lib/shipped/config (PUBLIC_REPOS and
           * COUNT_ONLY_REPOS) only. Secret.
           */
          POW_GITHUB_TOKEN?: string;
          /**
           * HMAC secret for the zapcooking org webhook (X-Hub-Signature-256)
           * at /api/pow/webhook. Distinct values in Production and Preview.
           */
          POW_WEBHOOK_SECRET?: string;
          /**
           * Cloudflare Stream API token for Go live (Stream write only, org
           * account). Secret, one per environment. Read through readLiveEnv,
           * which trims it.
           */
          CF_STREAM_API_TOKEN?: string;
          /** Account that owns the Stream live inputs. Plain var (wrangler.jsonc). */
          CF_STREAM_ACCOUNT_ID?: string;
          /** Guests admitted per Go live session; default 200. Plain var (wrangler.jsonc). */
          LIVE_GUEST_CAP?: string;
          /**
           * Name prefix of this environment's Stream live inputs (`zc-live-` in
           * production, `zc-live-preview-` on previews). Plain var (wrangler.jsonc).
           */
          LIVE_INPUT_PREFIX?: string;
          /** Go live sessions open at once, all hosts; default 20. Plain var (optional). */
          LIVE_MAX_OPEN_SESSIONS?: string;
          /** HMAC key for stored Go live reporter ids. Secret, one per environment; reports are refused without it. */
          LIVE_REPORTER_HASH_SECRET?: string;
          /** HMAC key for Go live rejoin passes. Secret, one per environment. */
          LIVE_PASS_SECRET?: string;
          /**
           * Go live "watching now" count: Durable Object namespace from the
           * zap-cooking-live-presence worker (see $lib/live/presence.server).
           */
          LIVE_PRESENCE?: {
            idFromName(name: string): unknown;
            get(id: unknown): { fetch(input: string, init?: RequestInit): Promise<Response> };
          };
          /** The survey at /support/survey: open only when exactly "true". Plain var (wrangler.jsonc). */
          SURVEY_ENABLED?: string;
          /** D1 database for scheduled posts (zapcooking-scheduler). */
          SCHEDULER_DB?: {
            prepare(query: string): {
              bind(...values: unknown[]): {
                first<T = unknown>(): Promise<T | null>;
                all<T = unknown>(): Promise<{ results: T[] }>;
                run(): Promise<{ meta: { changes: number } }>;
              };
            };
            /** D1: run bound statements in one transaction (all or none). */
            batch(statements: unknown[]): Promise<{ meta: { changes: number } }[]>;
          };
        };
      }
  }

  const __VERSION__: string;
  const __BUILD_HASH__: string;
}

export {};
