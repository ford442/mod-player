import { describe, expect, it } from 'vitest';
import { packPatternMatrixHighPrecision } from '../../utils/gpuPacking';
import { makeMatrix } from '../helpers/patternMatrix';
import { EffectCommand } from '../../utils/openmptCommands';
import {
  FIXTURE,
  capColor,
  cellUvToPixel,
  checkV055PublicCopy,
  judgeCapColors,
  packFixtureCell,
  topCapSamplePoints,
} from '../../scripts/lib/v055-cap-fixture.mjs';

describe('v0.55 cap fixture (#559)', () => {
  it('packs the three cell kinds exactly like the real high-precision packer', () => {
    // note-on at row 0 lasting 4 rows (note-off at row 4); row 2 is mid-sustain; an effect-only cell.
    const mat = makeMatrix(8, [[
      { note: 49, inst: 1 },
      {},
      {},
      {},
      { note: 120 },
      { effCmd: EffectCommand.CMD_VOLUMESLIDE, effVal: 0x10 },
    ]]);
    const { packedData } = packPatternMatrixHighPrecision(mat, false);
    const at = (row: number) => [packedData[row * 2]!, packedData[row * 2 + 1]!];
    const noteOn = packFixtureCell('noteOn');
    const sustain = packFixtureCell('sustain');
    expect(noteOn[0]).toBe(at(0)[0]);
    // The packer sets the trigger bit on a note start; the fixture sets it explicitly. Compare everything else.
    expect(noteOn[1]! & ~0x8000).toBe(at(0)[1]! & ~0x8000);
    expect(noteOn[1]! & 0x8000).toBe(0x8000);
    expect(at(0)[1]! & 0x8000).toBe(0x8000);
    expect(sustain[0]).toBe(at(2)[0]);
    expect(sustain[1]).toBe(at(2)[1]);
    // Expression-only: no note, bit 7 of inst set (the shader reads `instRaw & 128u`).
    const expr = packFixtureCell('exprOnly');
    expect((expr[0]! >>> 16) & 128).toBe(128);
    expect(expr[0]! >>> 24).toBe(0);
    expect((at(5)[0]! >>> 16) & 128).toBe(128);
    expect(packFixtureCell('dead')).toEqual([0, 0]);
  });

  it('maps cell UV to the canvas like the vertex shader: the top of a cell is radially outer', () => {
    const c = FIXTURE.canvas / 2;
    const dist = (p: number[]) => Math.hypot(p[0]! - c, p[1]! - c);
    for (const row of [1, 9, 11]) {
      const top = cellUvToPixel([0.5, 0.2333], row, FIXTURE.channel);
      const mid = cellUvToPixel([0.5, 0.5], row, FIXTURE.channel);
      const bottom = cellUvToPixel([0.5, 0.8], row, FIXTURE.channel);
      expect(dist(top)).toBeGreaterThan(dist(mid));
      expect(dist(mid)).toBeGreaterThan(dist(bottom));
    }
    // Row 0 sits at 12 o'clock: centre x, above the canvas centre.
    const r0 = cellUvToPixel([0.5, 0.5], 0, FIXTURE.channel);
    expect(r0[0]).toBeCloseTo(c, 3);
    expect(r0[1]).toBeLessThan(c);
  });

  it('samples stay on the canvas and clear of the discarded bottom band', () => {
    for (const cell of FIXTURE.cells) {
      for (const [x, y] of topCapSamplePoints(cell.row, FIXTURE.channel)) {
        expect(x).toBeGreaterThan(0);
        expect(x).toBeLessThan(FIXTURE.canvas);
        expect(y).toBeGreaterThan(0);
        expect(y).toBeLessThan(FIXTURE.canvas * 0.88); // the fragment shader discards below this
      }
    }
  });

  it('reduces samples to the brightest quarter', () => {
    const px = [[0, 0, 0, 1], [0, 0, 0, 1], [0, 0, 0, 1], [8, 4, 0, 1]];
    expect(capColor(px)).toMatchObject({ r: 8, g: 4, b: 0 });
  });

  it('judges blue for note-on / sustain and amber for expression-only — and fails when swapped', () => {
    const blue = { r: 4.6, g: 3.7, b: 6.7 };
    const softBlue = { r: 0.6, g: 0.75, b: 1.17 };
    const amber = { r: 8.1, g: 4.6, b: 0.3 };
    const dead = { r: 0.4, g: 0.4, b: 0.5 };
    expect(judgeCapColors({ noteOn: blue, sustain: softBlue, exprOnly: amber, dead }).pass).toBe(true);
    const swapped = judgeCapColors({ noteOn: amber, sustain: softBlue, exprOnly: blue, dead });
    expect(swapped.pass).toBe(false);
    expect(swapped.failures.length).toBeGreaterThanOrEqual(3);
    // Everything glass-tinted white is not "amber".
    expect(judgeCapColors({ noteOn: blue, sustain: softBlue, exprOnly: { r: 1, g: 1, b: 0.95 }, dead }).pass).toBe(false);
  });

  it('public/shaders/patternv0.55.wgsl is the sync:shaders output and keeps the cap logic', () => {
    const r = checkV055PublicCopy();
    expect(r.failures).toEqual([]);
    expect(r.pass).toBe(true);
  });
});
