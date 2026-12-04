import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readShaders, reportDiagnostics } from '../../scripts/verify-wgsl-compile.mjs';

describe('WGSL compilation verification', () => {
  afterEach(() => vi.restoreAllMocks());

  it('finds every WGSL file, including nested files, and ignores other assets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wgsl-check-'));
    try {
      await mkdir(join(dir, 'nested'));
      await writeFile(join(dir, 'nested', 'b.wgsl'), 'nested shader');
      await writeFile(join(dir, 'a.wgsl'), 'root shader');
      await writeFile(join(dir, 'ignored.txt'), 'not a shader');
      const shaders = await readShaders(dir);
      expect(shaders.map((shader: { code: string }) => shader.code)).toEqual(['root shader', 'nested shader']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports locations for warnings and errors, but only errors fail', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(reportDiagnostics([{
      name: 'public/shaders/patternv0.42.wgsl',
      messages: [
        { type: 'warning', lineNum: 2, linePos: 3, message: 'warning text' },
        { type: 'error', lineNum: 194, linePos: 4, message: "unresolved value 'TOTAL_STEPS'" },
      ],
    }])).toBe(1);
    expect(log).toHaveBeenCalledWith(
      "public/shaders/patternv0.42.wgsl:194:4: error: unresolved value 'TOTAL_STEPS'",
    );
    expect(log).toHaveBeenCalledTimes(2);
    expect(reportDiagnostics([{ name: 'shader.wgsl', messages: [] }])).toBe(0);
  });
});
