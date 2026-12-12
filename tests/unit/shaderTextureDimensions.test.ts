import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The host (src/renderers/webgpu/bindGroup.ts) declares every sampled texture with the default 2D view
// dimension, and the oscilloscope / instrument-palette textures it creates are 2D N x 1. A shader that declares
// `texture_1d` therefore fails pipeline creation ("binding dimension doesn't match the layout") and the app
// draws nothing. v0.52–v0.56 and v0.59 shipped that way until the release visual audit (#559) caught it.

const ROOT = join(import.meta.dirname, '..', '..');

function wgslFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'legacy' || e.name === 'thumbnails' ? [] : wgslFiles(p);
    return e.name.endsWith('.wgsl') ? [p] : [];
  });
}

const stripComments = (src: string) => src.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');

describe('shader texture dimensions match the host bind-group layout', () => {
  const files = [...wgslFiles(join(ROOT, 'shaders')), ...wgslFiles(join(ROOT, 'public', 'shaders'))];

  it('finds the shaders', () => {
    expect(files.length).toBeGreaterThan(60);
  });

  it('declares no texture_1d (the host only binds 2D textures)', () => {
    const offenders = files.filter((f) => /\btexture_1d\b/.test(stripComments(readFileSync(f, 'utf8'))));
    expect(offenders.map((f) => f.replace(ROOT, ''))).toEqual([]);
  });
});
