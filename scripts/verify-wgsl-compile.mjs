#!/usr/bin/env node
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SHADERS = join(ROOT, 'public/shaders');

export async function readShaders(dir) {
  const shaders = [];
  async function visit(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile() && entry.name.endsWith('.wgsl')) {
        shaders.push({ name: relative(ROOT, full), code: await readFile(full, 'utf8') });
      }
    }
  }
  await visit(dir);
  return shaders.sort((a, b) => a.name.localeCompare(b.name));
}

export function reportDiagnostics(results) {
  let errors = 0;
  for (const { name, messages } of results) {
    for (const message of messages) {
      if (message.type === 'error') errors++;
      console.error(`${name}:${message.lineNum}:${message.linePos}: ${message.type}: ${message.message}`);
    }
  }
  return errors;
}

async function main() {
  const shaders = await readShaders(SHADERS);
  if (!shaders.length) throw new Error(`No WGSL shaders found in ${SHADERS}`);
  const browser = await chromium.launch({
    executablePath: chromium.executablePath(),
    args: ['--no-sandbox', '--enable-unsafe-webgpu', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  try {
    console.log(`[verify:wgsl] Chromium ${browser.version()}, compiling ${shaders.length} served shaders`);
    const page = await browser.newPage();
    await page.route('http://127.0.0.1/', (route) => route.fulfill({ contentType: 'text/html', body: '' }));
    await page.goto('http://127.0.0.1/');
    const results = await page.evaluate(async (sources) => {
      if (!navigator.gpu) throw new Error('WebGPU is unavailable');
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter) throw new Error('WebGPU adapter is unavailable');
      const device = await adapter.requestDevice();
      const results = [];
      for (const { name, code } of sources) {
        const info = await device.createShaderModule({ label: name, code }).getCompilationInfo();
        results.push({
          name,
          messages: info.messages.map(({ type, lineNum, linePos, message }) => ({ type, lineNum, linePos, message })),
        });
      }
      device.destroy();
      return results;
    }, shaders);
    const errors = reportDiagnostics(results);
    if (errors) throw new Error(`${errors} WGSL compilation error(s)`);
    console.log(`[verify:wgsl] OK — ${shaders.length} shaders compiled`);
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[verify:wgsl] FAILED:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
