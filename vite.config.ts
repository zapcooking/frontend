import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import { execSync } from 'child_process';
import { readFileSync } from 'fs';
import { nodePolyfills } from 'vite-plugin-node-polyfills';

// Get git commit hash for build info
function getGitCommitHash(): string {
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf-8' }).trim();
  } catch {
    return 'unknown';
  }
}

// Get version from package.json
function getVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync('package.json', 'utf-8'));
    return pkg.version || 'unknown';
  } catch {
    return 'unknown';
  }
}

const BUILD_HASH = getGitCommitHash();
const VERSION = getVersion();

export default defineConfig(({ isSsrBuild }) => ({
  plugins: [
    nodePolyfills({
      globals: {
        Buffer: true,
        global: true,
        process: true
      },
      include: ['buffer', 'process']
    }),
    sveltekit()
  ],
  define: {
    global: 'globalThis',
    __BUILD_HASH__: JSON.stringify(BUILD_HASH),
    __VERSION__: JSON.stringify(VERSION),
    // Set when the Go Live dev proxy is enabled (LIVE_API_PROXY=1): the
    // client then signs NIP-98 requests for the public origin so they
    // survive the localhost → production hop.
    'import.meta.env.LIVE_API_PROXY': JSON.stringify(
      process.env.LIVE_API_PROXY === '1'
    )
  },
  optimizeDeps: {
    // Exclude packages from pre-bundling:
    // - @breeztech/breez-sdk-spark: WASM module needs special handling
    exclude: ['@breeztech/breez-sdk-spark']
  },
  build: {
    rollupOptions: {
      output: isSsrBuild
        ? undefined
        : {
            manualChunks(id) {
              if (!id.includes('node_modules')) return undefined;
              if (
                id.includes('@tiptap/') ||
                id.includes('prosemirror-') ||
                id.includes('orderedmap') ||
                id.includes('rope-sequence')
              ) {
                return 'vendor-tiptap';
              }
              if (
                id.includes('markdown-it') ||
                id.includes('/tlds/') ||
                id.includes('linkify-it') ||
                id.includes('dompurify')
              ) {
                return 'vendor-markdown';
              }
              if (id.includes('hls.js')) {
                return 'vendor-hls';
              }
              if (
                id.includes('@nostr-dev-kit/') ||
                id.includes('nostr-tools') ||
                id.includes('@noble/') ||
                id.includes('@scure/') ||
                id.includes('/dexie/')
              ) {
                return 'vendor-nostr';
              }
              return undefined;
            }
          },
      onwarn(warning, warn) {
        // Suppress warnings about Svelte 5 functions (untrack, fork, settled) 
        // that SvelteKit 2.49.5 references but aren't available in Svelte 4 SSR
        if (
          warning.code === 'UNRESOLVED_IMPORT' &&
          (warning.message?.includes('untrack') ||
            warning.message?.includes('fork') ||
            warning.message?.includes('settled'))
        ) {
          return;
        }
        warn(warning);
      }
    }
  },
  server: {
    fs: {
      allow: ['..']
    },
    // Proxy LNURL requests to breez.tips for local development
    // (In production, Cloudflare Pages Functions handle this)
    proxy: {
      '/.well-known/lnurlp': {
        target: 'https://breez.tips',
        changeOrigin: true,
        secure: true,
      },
      '/lnurlpay': {
        target: 'https://breez.tips',
        changeOrigin: true,
        secure: true,
      },
      // Go live sessions live in the server's SCHEDULER_DB (session row
      // holds the Cloudflare play address), which local dev does not have.
      // Opt in with LIVE_API_PROXY=1: this shadows the local /api/live
      // endpoints (create/end/publish/note/hidden) and sends them to
      // production, so plain `pnpm dev` keeps exercising local routes.
      ...(process.env.LIVE_API_PROXY === '1'
        ? {
            '/api/live': {
              target: 'https://zap.cooking',
              changeOrigin: true,
              secure: true,
            },
          }
        : {}),
    },
  },
  ssr: {
    // External packages that shouldn't be bundled/evaluated during SSR
    // - buffer, bip39: CommonJS packages that use require()
    // - @breeztech/breez-sdk-spark: WASM module, browser only
    // - path-browserify: CommonJS polyfill from vite-plugin-node-polyfills
    noExternal: [],
    external: ['buffer', 'bip39', '@breeztech/breez-sdk-spark', 'path-browserify']
  }
}));
