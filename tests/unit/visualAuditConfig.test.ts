import { describe, expect, it } from 'vitest';
import { ALL_SHADER_IDS, PUBLIC_DEFAULT_SHADER, SHADER_GROUPS_PUBLIC, THEME_OPTIONS } from '../../appConfig';
import { loadAppConfig } from '../../scripts/lib/load-app-config.mjs';
import {
  AUDIT_SURFACES,
  AUDIT_VIEWPORTS,
  BASELINE_THEME,
  DPR2_VIEWPORTS,
  EXTRA_THEMES,
  NO_HSCROLL_VIEWPORTS,
  THEME_PASS_VIEWPORT,
  buildAuditMatrix,
  classifyAuditConsole,
  diffShaderSets,
  expectedPickerShaders,
  judgeContextType,
  judgeLayoutMetrics,
} from '../../scripts/lib/visual-audit-config.mjs';

const themes = THEME_OPTIONS.map((t) => t.value);

describe('release visual audit matrix (#559)', () => {
  const { captures, skipped } = buildAuditMatrix(themes);

  it('uses the six issue viewports and only themes appConfig defines', () => {
    expect(AUDIT_VIEWPORTS.map((v) => `${v.width}x${v.height}`)).toEqual([
      '360x780', '390x844', '768x1024', '1366x768', '1920x1080', '2560x1440',
    ]);
    for (const t of [BASELINE_THEME, ...EXTRA_THEMES]) expect(themes).toContain(t);
  });

  it('every viewport × surface gets a DPR 1 dark chrome capture', () => {
    for (const v of AUDIT_VIEWPORTS) {
      for (const s of AUDIT_SURFACES) {
        expect(captures.some((c) => c.viewport.id === v.id && c.dpr === 1 && c.theme === 'dark' && c.mode === 'chrome' && c.lite === 0 && c.surface === s)).toBe(true);
      }
    }
  });

  it('DPR 2 is sampled at 360 and 2560 only', () => {
    const dpr2 = new Set(captures.filter((c) => c.dpr === 2).map((c) => c.viewport.id));
    expect([...dpr2].sort()).toEqual([...DPR2_VIEWPORTS].sort());
  });

  it('theme, stage and lite passes run at 1366 only; stage mode has the main surface only', () => {
    for (const c of captures.filter((x) => x.theme !== 'dark' || x.mode === 'stage' || x.lite === 1)) {
      expect(c.viewport.id).toBe(THEME_PASS_VIEWPORT);
      expect(c.dpr).toBe(1);
    }
    expect(captures.filter((c) => c.mode === 'stage').map((c) => c.surface)).toEqual(['main']);
    for (const t of EXTRA_THEMES) expect(captures.some((c) => c.theme === t)).toBe(true);
  });

  it('capture ids are unique and the skipped list names the pruned combinations', () => {
    expect(new Set(captures.map((c) => c.id)).size).toBe(captures.length);
    expect(skipped.length).toBeGreaterThan(0);
    expect(skipped.some((s) => s.what.includes('768x1024') && s.what.includes('DPR 2'))).toBe(true);
    expect(skipped.some((s) => s.what.startsWith('stage mode'))).toBe(true);
  });

  it('no-horizontal-scroll is a release criterion at 360 and 390', () => {
    expect(NO_HSCROLL_VIEWPORTS).toEqual(['360x780', '390x844']);
  });
});

describe('profile shader sets come from appConfig.ts', () => {
  it('xm-player exposes all 31 shaders (5 square, 24 circular, 2 video); go exposes v0.30b only', async () => {
    const xm = await loadAppConfig({ publicMode: false });
    const go = await loadAppConfig({ publicMode: true });
    expect(xm.SHADER_GROUPS.SQUARE).toHaveLength(5);
    expect(xm.SHADER_GROUPS.CIRCULAR).toHaveLength(24);
    expect(xm.SHADER_GROUPS.VIDEO).toHaveLength(2);
    expect(expectedPickerShaders(xm, 'xm-player')).toHaveLength(31);
    expect(expectedPickerShaders(go, 'go')).toEqual(['patternv0.30b.wgsl']);
    expect(go.PICKER_SHADER_IDS.size).toBe(1);
    // The bundled copy is the same data the app imports directly.
    expect([...xm.ALL_SHADER_IDS].sort()).toEqual([...ALL_SHADER_IDS].sort());
    expect(go.PUBLIC_DEFAULT_SHADER).toBe(PUBLIC_DEFAULT_SHADER);
    expect((go.SHADER_GROUPS_PUBLIC.CIRCULAR ?? []).map((s) => s.id)).toEqual((SHADER_GROUPS_PUBLIC.CIRCULAR ?? []).map((s) => s.id));
    // go still lists every registered shader for share URLs / validation.
    expect(go.ALL_SHADER_IDS.size).toBe(31);
  });

  it('diffShaderSets reports missing and unexpected ids', () => {
    expect(diffShaderSets(['a', 'b'], ['b', 'a']).pass).toBe(true);
    const d = diffShaderSets(['a', 'b'], ['b', 'c']);
    expect(d).toMatchObject({ pass: false, missing: ['a'], unexpected: ['c'] });
  });
});

describe('judging a capture', () => {
  const base = { viewportWidth: 390, docClientWidth: 390, docScrollWidth: 390, bodyScrollWidth: 390, clipped: [] as { desc: string; left: number; right: number; top: number; bottom: number }[] };

  it('passes a layout that fits, and blocks horizontal scroll where it is a release criterion', () => {
    expect(judgeLayoutMetrics(base, { hscrollRequired: true }).pass).toBe(true);
    const wide = { ...base, docScrollWidth: 520 };
    const blocker = judgeLayoutMetrics(wide, { hscrollRequired: true });
    expect(blocker.pass).toBe(false);
    expect(blocker.defects[0]).toMatchObject({ kind: 'horizontal-scroll', severity: 'blocker' });
    expect(judgeLayoutMetrics(wide, { hscrollRequired: false }).defects[0]?.severity).toBe('polish');
    // scrollWidth is an integer: 1 px over is already a horizontal scroll bar (the 360 px file-input row was exactly that).
    expect(judgeLayoutMetrics({ ...base, docScrollWidth: 391 }, { hscrollRequired: true }).pass).toBe(false);
  });

  it('flags a control outside the viewport', () => {
    const r = judgeLayoutMetrics({ ...base, clipped: [{ desc: 'button "Play"', left: 380, right: 440, top: 0, bottom: 30 }] }, { hscrollRequired: true });
    expect(r.defects[0]).toMatchObject({ kind: 'control-outside-viewport', severity: 'blocker' });
  });

  it('never accepts a black or WebGL2 capture as WebGPU', () => {
    expect(judgeContextType({ requested: 'webgpu', backend: 'webgpu', webgl2Badge: false, litFraction: 0.4 }).pass).toBe(true);
    expect(judgeContextType({ requested: 'webgpu', backend: 'webgpu', webgl2Badge: false, litFraction: 0 })).toMatchObject({ pass: false });
    expect(judgeContextType({ requested: 'webgpu', backend: 'webgl2', webgl2Badge: true, litFraction: 0.4 }).reason).toMatch(/WebGL2/);
    expect(judgeContextType({ requested: 'webgpu', backend: null, webgl2Badge: false, litFraction: 0.4 }).pass).toBe(false);
    expect(judgeContextType({ requested: 'html', backend: 'html', webgl2Badge: false, litFraction: null }).pass).toBe(true);
  });

  it('counts only our own console errors and warnings', () => {
    const r = classifyAuditConsole([
      '[log] fine',
      '[error] A valid external Instance reference no longer exists.',
      '[error] TypeError: x is undefined',
      '[pageerror] boom',
      '[warning] [Renderer] something',
    ]);
    expect(r.errors).toEqual(['[error] TypeError: x is undefined', '[pageerror] boom']);
    expect(r.warnings).toEqual(['[warning] [Renderer] something']);
  });
});
