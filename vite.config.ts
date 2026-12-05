import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { libopenmptHtmlPlugin } from './vite-plugins/libopenmptHtml'
import { buildVersionPlugin } from './vite-plugins/buildVersion'
import { assetVersionsPlugin } from './vite-plugins/assetVersions'
import {
  CROSS_ORIGIN_ISOLATION_HEADERS,
  vendorManualChunk,
} from './vite-plugins/crossOriginIsolationHeaders'

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  // Load .env[.mode] files so VITE_-prefixed vars are available here in the
  // config (Vite only injects them into import.meta.env, not process.env).
  // Without this, .env.production's VITE_APP_BASE_PATH never reaches `base`.
  const env = loadEnv(mode, process.cwd(), 'VITE_')

  // Use env-driven base for flexible deployment to different paths.
  // Precedence: inline/shell env var > .env[.mode] file > default '/'.
  // dev default: /
  // deploy build: VITE_APP_BASE_PATH=/xm-player/ npm run build (or .env.production)
  const base = process.env.VITE_APP_BASE_PATH || env.VITE_APP_BASE_PATH || '/'
  const storageApiUrl = process.env.VITE_STORAGE_API_URL || env.VITE_STORAGE_API_URL || 'http://localhost:8000'
  const storageProxyTarget = (() => {
    try {
      return new URL(storageApiUrl).origin
    } catch {
      return storageApiUrl
    }
  })()
  
  return {
    base,
    plugins: [react(), libopenmptHtmlPlugin(base), buildVersionPlugin(base), assetVersionsPlugin(base)],
    server: {
      // The CodeQL scanner leaves behind a self-referential symlink
      // (_codeql_detected_source_root → .) which causes Vite's chokidar FSWatcher
      // to recurse infinitely and crash with ELOOP.  Turning off symlink-following
      // and adding an explicit ignore pattern both guard against this.
      watch: {
        followSymlinks: false,
        // .claude/: agent worktrees (nested checkouts) — their builds must not reload this dev server.
        ignored: ['**/_codeql_detected_source_root**', '**/node_modules/**', '**/.claude/**'],
      },
      headers: CROSS_ORIGIN_ISOLATION_HEADERS,
      proxy: {
        '/api': {
          target: storageProxyTarget,
          changeOrigin: true,
          secure: false,
        },
        '/songs': {
          target: storageProxyTarget,
          changeOrigin: true,
          secure: false,
        },
      },
    },
    preview: {
      headers: CROSS_ORIGIN_ISOLATION_HEADERS,
    },
    assetsInclude: ['**/*.wasm'],
    build: {
      // WebGPU is required, so no supported browser needs ES2020 output (class fields,
      // static blocks etc. stay native instead of being lowered to helper calls).
      target: 'es2022',
      cssCodeSplit: true,
      // Vite warns above 500 kB per chunk. Both chunks over it are accounted for, so the limit is a
      // documented value (#561), not a silent bump:
      //  - three-r3f (~0.8 MB): the third-party three.js / R3F ecosystem, lazy (loaded only by the 3D
      //    view; scripts/verify-bundle-budget.mjs fails if anything eager imports it) and not splittable.
      //  - index (~0.7 MB): the app entry. react-vendor is already split out; what the first load
      //    costs is gated in gzip bytes by verify-bundle-budget (MAX_INITIAL_GZIP_BYTES, MAX_ENTRY_BYTES).
      // 900 kB sits just above the largest chunk today (~823 kB), so any *new* chunk over 500 kB, or
      // growth of these two past 900 kB, warns again. Raise it only together with a written reason here.
      chunkSizeWarningLimit: 900,
      rollupOptions: {
        // zod >= 4.6 puts `@__PURE__` annotations where Rollup cannot interpret them and logs one
        // INVALID_ANNOTATION per file (regexes.js, util.js). Rollup drops them, which is harmless.
        // Only that code, only from zod, is silenced: our own and every other warning still print (#561).
        onwarn(warning, defaultHandler) {
          if (warning.code === 'INVALID_ANNOTATION' && /[\\/]node_modules[\\/]zod[\\/]/.test(warning.id ?? '')) return
          defaultHandler(warning)
        },
        output: {
          // Literal [extname] — typos here (e.g. `.1iss`) corrupt production CSS URLs.
          entryFileNames: 'assets/[name]-[hash].js',
          chunkFileNames: 'assets/[name]-[hash].js',
          assetFileNames: 'assets/[name]-[hash][extname]',
          manualChunks: vendorManualChunk,
        },
      },
    },
  }
})
