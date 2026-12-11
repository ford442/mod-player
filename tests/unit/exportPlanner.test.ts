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
import type { ExportModuleInfo, ExportRequest, WavFormatSpec } from '../../audio/export/types';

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
});
