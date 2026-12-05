/**
 * Load `appConfig.ts` (shader groups, themes) and the shader registry into plain Node, so the release visual
 * audit asserts against the real source of truth instead of a hand-copied list.
 *
 * esbuild bundles a tiny virtual entry that re-exports from the two TypeScript files. `import.meta.env` is
 * replaced with an object that carries the profile flag, so `IS_PUBLIC_MODE` evaluates exactly as it does in
 * a `build:go` bundle when `publicMode` is true. The bundle is written under node_modules/.cache and imported
 * from there; nothing outside that cache is touched.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * @param {{ publicMode?: boolean }} [opts]
 * @returns {Promise<{
 *   SHADER_GROUPS_ALL: Record<string, readonly { id: string, label: string }[]>,
 *   SHADER_GROUPS_PUBLIC: Record<string, readonly { id: string, label: string }[]>,
 *   SHADER_GROUPS: Record<string, readonly { id: string, label: string }[]>,
 *   ALL_SHADER_IDS: Set<string>,
 *   PICKER_SHADER_IDS: Set<string>,
 *   PUBLIC_DEFAULT_SHADER: string,
 *   THEME_OPTIONS: { value: string, label: string }[],
 *   LIGHT_THEMES: Set<string>,
 *   resolveShaderMeta: (shaderFile: string) => { hitTestProfile: string, canvasSize: unknown } & Record<string, unknown>,
 * }>}
 */
export async function loadAppConfig({ publicMode = false } = {}) {
  const esbuild = await import('esbuild');
  const entry = [
    `export * from ${JSON.stringify(join(ROOT, 'appConfig.ts'))};`,
    `export { resolveShaderMeta } from ${JSON.stringify(join(ROOT, 'utils/shaderRegistry.ts'))};`,
  ].join('\n');
  const result = await esbuild.build({
    stdin: { contents: entry, resolveDir: ROOT, loader: 'ts', sourcefile: 'audit-config-entry.ts' },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    logLevel: 'silent',
    define: {
      'import.meta.env': JSON.stringify({ VITE_PUBLIC_MODE: publicMode ? '1' : '0', DEV: false, PROD: true }),
    },
  });
  const text = result.outputFiles[0]?.text;
  if (!text) throw new Error('esbuild produced no output for appConfig.ts');
  const dir = join(ROOT, 'node_modules', '.cache', 'visual-audit');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `app-config-${publicMode ? 'go' : 'xm'}.mjs`);
  writeFileSync(file, text);
  return import(pathToFileURL(file).href);
}
