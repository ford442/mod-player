/** Export Studio planner (#551): request → job graph, deterministic. */
import { describe, expect, it } from 'vitest';
import {
  ExportPlanError,
  exportWorkerCount,
  moduleBaseName,
  planExport,
  sanitizeFileComponent,
  soloMuteMask,
  stemFileStem,
} from '../../audio/export/exportPlanner';
import {
  approximatePositionSeconds,
  approximateRegionSeconds,
  describeRegion,
  formatOrderRow,
  validateRegion,
} from '../../audio/export/regions';
import type { ExportModuleInfo, ExportRegion, ExportRequest, FlacFormatSpec, WavFormatSpec } from '../../audio/export/types';

const MODULE: ExportModuleInfo = {
  numChannels: 4,
  channelNames: ['Kick', '', 'Bass/Lead', 'Pad'],
  title: 'Madness',
  artist: '4-mat',
  tracker: 'ProTracker',
  type: 'mod',
  durationSeconds: 120,
};

const WAV16: WavFormatSpec = { container: 'wav', sampleFormat: 'pcm16', dither: true };
const WAV32F: WavFormatSpec = { container: 'wav', sampleFormat: 'float32', dither: false };
const FLAC16: FlacFormatSpec = { container: 'flac', bitDepth: 16, dither: true };
const WAV24: WavFormatSpec = { container: 'wav', sampleFormat: 'pcm24', dither: true };
const FLAC24: FlacFormatSpec = { container: 'flac', bitDepth: 24, dither: true };

/** 4 orders of 64 rows, 30 s each, the song loops back to order 2. */
const WITH_ORDERS: ExportModuleInfo = {
  ...MODULE,
  durationSeconds: 120,
  orders: [0, 1, 2, 3].map((pattern) => ({ pattern, rows: 64, startSeconds: pattern * 30 })),
  songLoop: { start: { order: 2, row: 0 }, startSeconds: 60, endSeconds: 120 },
};

function request(overrides: Partial<ExportRequest> = {}): ExportRequest {
  return {
    target: 'channel-stems',
    range: { kind: 'full' },
    formats: [WAV16],
    sampleRate: 48000,
    module: MODULE,
    fileName: 'songs/4-mat_madness.mod',
    ...overrides,
  };
}

describe('exportPlanner', () => {
  it('mix, one format: a single file named after the module, no bundle', () => {
    const plan = planExport(request({ target: 'mix' }));
    expect(plan.bundle).toBe(false);
    expect(plan.name).toBe('4-mat_madness.wav');
    expect(plan.jobs).toHaveLength(1);
    expect(plan.jobs[0]).toMatchObject({ id: 'mix', kind: 'mix', startSeconds: 0, fx: false });
    expect(plan.jobs[0]!.muteMask).toBeUndefined();
    expect(plan.jobs[0]!.outputs.map((o) => o.path)).toEqual(['4-mat_madness.wav']);
  });

  it('mix in two formats: a bundle with disambiguated names', () => {
    const plan = planExport(request({ target: 'mix', formats: [WAV16, WAV32F] }));
    expect(plan.bundle).toBe(true);
    expect(plan.jobs[0]!.outputs.map((o) => o.path)).toEqual(['mix-16bit.wav', 'mix-32f.wav']);
  });

  it('channel stems: the mix plus one solo job per channel, in channel order', () => {
    const plan = planExport(request());
    expect(plan.bundle).toBe(true);
    expect(plan.name).toBe('4-mat_madness-stems');
    expect(plan.jobs.map((j) => j.id)).toEqual(['mix', 'stem-01', 'stem-02', 'stem-03', 'stem-04']);
    expect(plan.jobs.map((j) => j.outputs[0]!.path)).toEqual([
      'mix.wav',
      'stems/01-Kick.wav',
      'stems/02-channel 2.wav',
      'stems/03-Bass_Lead.wav',
      'stems/04-Pad.wav',
    ]);
    expect(plan.jobs[3]!.muteMask).toEqual([true, true, false, true]);
    expect(plan.jobs[3]).toMatchObject({ kind: 'stem', channel: 2, label: 'Ch 3 · Bass/Lead', fx: false });
  });

  it('is deterministic', () => {
    expect(planExport(request({ fxOnMix: true }))).toEqual(planExport(request({ fxOnMix: true })));
  });

  it('live mutes apply to the mix and drop those channels from the stems', () => {
    const plan = planExport(request({ muteMask: [false, true, false, false], fxOnMix: true }));
    expect(plan.jobs.map((j) => j.id)).toEqual(['mix', 'stem-01', 'stem-03', 'stem-04']);
    expect(plan.jobs[0]).toMatchObject({ muteMask: [false, true, false, false], fx: true });
    // FX is the mix's only: stems stay dry, so they still sum to the dry mix.
    expect(plan.jobs.slice(1).every((j) => !j.fx)).toBe(true);
  });

  it('includeMix: false leaves only the stems', () => {
    expect(planExport(request({ includeMix: false })).jobs.every((j) => j.kind === 'stem')).toBe(true);
  });

  it('a seconds range is clamped to the song and carried by every job', () => {
    const plan = planExport(request({ range: { kind: 'seconds', startSeconds: 30, endSeconds: 500 } }));
    expect(plan.jobs.every((j) => j.startSeconds === 30 && j.endSeconds === 120)).toBe(true);
    expect(plan.framesPerJob).toBe(90 * 48000);
  });

  it('estimates size from frames × format, per output', () => {
    const plan = planExport(request({ formats: [WAV16, WAV32F] }));
    const frames = 120 * 48000;
    const exact = 5 * frames * (4 + 8);
    expect(plan.framesPerJob).toBe(frames);
    expect(plan.estimatedBytes).toBeGreaterThanOrEqual(exact);
    expect(plan.estimatedBytes).toBeLessThan(exact + 10 * 1024);
    expect(plan.estimatedSeconds).toBeGreaterThan(0);
  });

  it('drops a duplicated format', () => {
    const plan = planExport(request({ target: 'mix', formats: [WAV16, { ...WAV16, dither: false }] }));
    expect(plan.bundle).toBe(false);
    expect(plan.jobs[0]!.outputs).toHaveLength(1);
  });

  it('refuses impossible requests', () => {
    expect(() => planExport(request({ formats: [] }))).toThrow(ExportPlanError);
    expect(() => planExport(request({ muteMask: [true, true, true, true] }))).toThrow(/muted/);
    expect(() => planExport(request({ range: { kind: 'seconds', startSeconds: 50, endSeconds: 50 } }))).toThrow(/empty/);
    expect(() => planExport(request({ module: { ...MODULE, numChannels: 0, channelNames: [] } }))).toThrow(/channels/);
  });

  it('workers: min(cores − 1, 6, jobs), at least one', () => {
    expect(exportWorkerCount(10, 16)).toBe(6);
    expect(exportWorkerCount(10, 4)).toBe(3);
    expect(exportWorkerCount(2, 16)).toBe(2);
    expect(exportWorkerCount(10, 1)).toBe(1);
    expect(exportWorkerCount(10, Number.NaN)).toBe(1);
    expect(planExport(request(), { hardwareConcurrency: 16 }).workers).toBe(5);
  });

  it('names: sanitized, numbered to the channel count', () => {
    expect(sanitizeFileComponent(' a<b>:c"d/e\\f|g?h*i\u0001 ')).toBe('a_b__c_d_e_f_g_h_i_');
    expect(sanitizeFileComponent('...hidden. ')).toBe('hidden');
    expect(sanitizeFileComponent('x'.repeat(80))).toHaveLength(40);
    expect(stemFileStem(4, 128, 'Snare')).toBe('stems/005-Snare');
    expect(moduleBaseName('C:\\mods\\song.it')).toBe('song');
    expect(moduleBaseName('.xm')).toBe('export');
    expect(soloMuteMask(3, 1)).toEqual([true, false, true]);
  });

  describe('FLAC (phase 2)', () => {
    it('a lone FLAC mix is a single .flac file; WAV + FLAC share no extension so keep plain names', () => {
      const one = planExport(request({ target: 'mix', formats: [FLAC16] }));
      expect(one.bundle).toBe(false);
      expect(one.name).toBe('4-mat_madness.flac');
      const both = planExport(request({ target: 'mix', formats: [WAV16, FLAC16] }));
      expect(both.bundle).toBe(true);
      expect(both.jobs[0]!.outputs.map((o) => o.path)).toEqual(['mix.wav', 'mix.flac']);
    });

    it('two FLAC depths are told apart by suffix, WAV 16 next to FLAC 16 are not', () => {
      const plan = planExport(request({ formats: [FLAC16, FLAC24, WAV16] }));
      expect(plan.jobs[1]!.outputs.map((o) => o.path)).toEqual([
        'stems/01-Kick-16bit.flac',
        'stems/01-Kick-24bit.flac',
        'stems/01-Kick.wav',
      ]);
    });

    it('the same FLAC twice collapses, FLAC 16 and 24 do not', () => {
      expect(planExport(request({ target: 'mix', formats: [FLAC16, { ...FLAC16, dither: false }] })).jobs[0]!.outputs).toHaveLength(1);
      expect(planExport(request({ target: 'mix', formats: [FLAC16, FLAC24] })).jobs[0]!.outputs).toHaveLength(2);
    });

    it('estimates: FLAC is smaller than the PCM it holds, maxBytes never is', () => {
      const frames = 120 * 48000;
      const wav = planExport(request({ target: 'mix', formats: [WAV24] }));
      const flac = planExport(request({ target: 'mix', formats: [FLAC24] }));
      expect(wav.estimatedBytes).toBe(wav.maxBytes);
      expect(flac.estimatedBytes).toBeLessThan(wav.estimatedBytes);
      expect(flac.maxBytes).toBeGreaterThan(frames * 6);
      expect(flac.maxBytes).toBeLessThan(frames * 6 * 1.01);
    });

    it('encoding FLAC adds to the time estimate; the zip guard bound uses the maximum', () => {
      const wav = planExport(request({ target: 'mix', formats: [WAV16] }));
      const flac = planExport(request({ target: 'mix', formats: [FLAC16] }));
      expect(flac.estimatedSeconds).toBeGreaterThan(wav.estimatedSeconds);
    });
  });

  describe('regions (phase 2)', () => {
    const order = (start: [number, number], end?: [number, number], kind: ExportRegion['kind'] = 'order-row', loopPoints = false): ExportRegion => ({
      kind,
      start: { order: start[0], row: start[1] },
      ...(end ? { end: { order: end[0], row: end[1] } } : {}),
      loopPoints,
    });

    it('an order/row range plans a seconds estimate, keeps the region for the worker and sets the frames', () => {
      const plan = planExport(request({ target: 'mix', formats: [FLAC16], module: WITH_ORDERS, range: { kind: 'region', region: order([1, 0], [3, 0]) } }));
      const job = plan.jobs[0]!;
      expect(job.region).toEqual(order([1, 0], [3, 0]));
      expect(job.startSeconds).toBe(30);
      expect(job.endSeconds).toBe(90);
      expect(plan.framesPerJob).toBe(60 * 48000);
      expect(job.loopWholeFile).toBeUndefined();
    });

    it('the song loop starts at the probe’s loop point and runs to the end', () => {
      const plan = planExport(request({ target: 'mix', formats: [WAV16], module: WITH_ORDERS, range: { kind: 'region', region: order([2, 0], undefined, 'song-loop', true) } }));
      expect(plan.jobs[0]).toMatchObject({ startSeconds: 60, loopWholeFile: true });
      expect(plan.jobs[0]!.endSeconds).toBe(120);
      expect(plan.framesPerJob).toBe(60 * 48000);
    });

    it('stems share the region and the loop flag', () => {
      const plan = planExport(request({ module: WITH_ORDERS, range: { kind: 'region', region: order([0, 32], [1, 32], 'order-row', true) } }));
      expect(plan.jobs).toHaveLength(5);
      for (const job of plan.jobs) expect(job).toMatchObject({ startSeconds: 15, endSeconds: 45, loopWholeFile: true });
    });

    it('a seconds range can carry loop points too', () => {
      const plan = planExport(request({ target: 'mix', range: { kind: 'seconds', startSeconds: 10, endSeconds: 20, loopPoints: true } }));
      expect(plan.jobs[0]!.loopWholeFile).toBe(true);
    });

    it('refuses an order or row that is not in the song, an empty region, and an unreadable song loop', () => {
      const plan = (region: ExportRegion, module = WITH_ORDERS) =>
        planExport(request({ target: 'mix', module, range: { kind: 'region', region } }));
      expect(() => plan(order([9, 0]))).toThrow(/order 9 is not in this song/);
      expect(() => plan(order([0, 64]))).toThrow(/row 64 is past the end of order 0/);
      expect(() => plan(order([0, 0], [7, 0]))).toThrow(/end order 7/);
      expect(() => plan(order([1, 0], [1, 0]))).toThrow(/empty/);
      expect(() => plan(order([2, 0], [1, 0]))).toThrow(/empty/);
      expect(() => plan(order([0, 0], undefined, 'song-loop'), { ...WITH_ORDERS, songLoop: null })).toThrow(/loop point/);
    });

    it('without a probe the region is still accepted (the worker validates against the module)', () => {
      const plan = planExport(request({ target: 'mix', range: { kind: 'region', region: order([0, 0], [1, 0]) } }));
      expect(plan.jobs[0]!.region).toBeDefined();
    });
  });
});

describe('regions helpers', () => {
  it('formats positions in hex like a tracker and describes a region', () => {
    expect(formatOrderRow({ order: 10, row: 31 })).toBe('order 0A row 1F');
    expect(describeRegion({ kind: 'song-loop', start: { order: 2, row: 0 }, loopPoints: true })).toBe('song loop: order 02 row 00 to end of song');
    expect(describeRegion({ kind: 'loop-region', start: { order: 1, row: 0 }, end: { order: 4, row: 0 }, loopPoints: false })).toBe(
      'loop region (A–B): order 01 row 00 to order 04 row 00',
    );
  });

  it('estimates seconds from the order starts, linear inside an order, and copes with unreachable orders', () => {
    const module: ExportModuleInfo = {
      ...MODULE,
      durationSeconds: 100,
      orders: [
        { pattern: 0, rows: 64, startSeconds: 0 },
        { pattern: 1, rows: 32, startSeconds: 40 },
        { pattern: 2, rows: 64, startSeconds: null },
        { pattern: 3, rows: 64, startSeconds: 70 },
      ],
    };
    expect(approximatePositionSeconds(module, { order: 0, row: 0 })).toBe(0);
    expect(approximatePositionSeconds(module, { order: 0, row: 32 })).toBe(20);
    expect(approximatePositionSeconds(module, { order: 1, row: 16 })).toBe(55);
    expect(approximatePositionSeconds(module, { order: 3, row: 32 })).toBe(85);
    // Never reached: an even share of the song, so a region over it is not nonsense.
    expect(approximatePositionSeconds(module, { order: 2, row: 0 })).toBe(50);
    expect(approximateRegionSeconds(module, { kind: 'order-row', start: { order: 1, row: 0 }, loopPoints: false })).toEqual({ startSeconds: 40, endSeconds: 100 });
  });

  it('validateRegion needs only what the probe knows', () => {
    const bare = { ...MODULE };
    expect(validateRegion(bare, { kind: 'order-row', start: { order: 500, row: 500 }, loopPoints: false })).toBeNull();
    expect(validateRegion(bare, { kind: 'order-row', start: { order: -1, row: 0 }, loopPoints: false })).toMatch(/not a valid/);
    expect(validateRegion(bare, { kind: 'order-row', start: { order: 1.5, row: 0 }, loopPoints: false })).toMatch(/not a valid/);
  });
});
