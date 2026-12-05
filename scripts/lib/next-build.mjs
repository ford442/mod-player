/**
 * Derive "the next deploy" from a built dist/ (#564), for the redeploy smoke: everything a real
 * rebuild at a new commit changes, and nothing it does not.
 *
 *  - every hashed file under assets/ gets a new hash in its name, and every reference to it follows
 *    (so an open tab's lazy chunks 404 on the new server, as they do after a real deploy);
 *  - every WGSL shader changes content, so its `?v=` version changes (index.html's table is rewritten
 *    with the same hash function as vite-plugins/assetVersions.ts);
 *  - version.json and <meta name="xasm-build"> name a new commit; sw.js is re-stamped from it.
 *
 * Not a substitute for building twice at two commits: it keeps the code identical, which is the point
 * — the test is about what the browser does when the bytes under the same URLs change.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const SHADER_MARKER = '// next-build marker';
const HASHED = /^(.+)-([A-Za-z0-9_-]{8})(\.[A-Za-z0-9]+)$/;

const sha256 = (data) => createHash('sha256').update(data).digest();
const hash10 = (data) => sha256(data).toString('hex').slice(0, 10);

/** @returns {{ sha: string, renamed: Map<string, string>, shaderVersions: Record<string, string> }} */
export function makeNextBuild(srcDist, outDist, { marker = 'next' } = {}) {
  rmSync(outDist, { recursive: true, force: true });
  cpSync(srcDist, outDist, { recursive: true });

  const oldVersion = JSON.parse(readFileSync(join(outDist, 'version.json'), 'utf8'));
  const sha = createHash('sha1').update(`${marker}:${oldVersion.sha}`).digest('hex');

  // 1. new hashes for the bundle output
  const assets = join(outDist, 'assets');
  const renamed = new Map();
  for (const name of readdirSync(assets)) {
    const m = HASHED.exec(name);
    if (!m) continue;
    const fresh = sha256(`${marker}:${name}`).toString('base64url').slice(0, 8);
    renamed.set(name, `${m[1]}-${fresh}${m[3]}`);
  }
  const textFiles = [
    join(outDist, 'index.html'),
    ...readdirSync(assets).filter((n) => /\.(js|css)$/.test(n)).map((n) => join(assets, n)),
  ];
  for (const file of textFiles) {
    let text = readFileSync(file, 'utf8');
    for (const [from, to] of renamed) text = text.split(from).join(to);
    writeFileSync(file, text);
  }
  for (const [from, to] of renamed) renameSync(join(assets, from), join(assets, to));

  // 2. shaders change; the table in index.html follows
  const shaderVersions = {};
  const shaderDir = join(outDist, 'shaders');
  for (const name of readdirSync(shaderDir)) {
    if (!name.endsWith('.wgsl')) continue;
    const path = join(shaderDir, name);
    const next = `${readFileSync(path, 'utf8')}\n${SHADER_MARKER}: ${marker}\n`;
    writeFileSync(path, next);
    shaderVersions[`shaders/${name}`] = hash10(Buffer.from(next));
  }
  const indexPath = join(outDist, 'index.html');
  let html = readFileSync(indexPath, 'utf8');
  html = html.replace(/(<script[^>]*\bid="xasm-asset-versions"[^>]*>)([\s\S]*?)(<\/script>)/, (_m, open, body, close) => {
    const table = { ...JSON.parse(body), ...shaderVersions };
    return `${open}${JSON.stringify(table).replace(/</g, '\\u003c')}${close}`;
  });

  // 3. a new commit
  html = html.replace(/(<meta name="xasm-build" content=")[^"]*(")/, `$1${sha}$2`);
  writeFileSync(indexPath, html);
  writeFileSync(
    join(outDist, 'version.json'),
    `${JSON.stringify({ ...oldVersion, sha, builtAt: new Date().toISOString(), dirty: false }, null, 2)}\n`,
  );
  const swPath = join(outDist, 'sw.js');
  if (existsSync(swPath)) {
    const id = `${sha.slice(0, 12)}-${oldVersion.profile}`;
    writeFileSync(swPath, readFileSync(swPath, 'utf8').replace(/const BUILD_ID = '[^']+'/, `const BUILD_ID = '${id}'`));
  }
  return { sha, renamed, shaderVersions };
}
