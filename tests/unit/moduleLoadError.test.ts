import { describe, expect, it } from 'vitest';
import { describeLoadError } from '../../utils/moduleLoadError';

describe('describeLoadError', () => {
  it('names an empty file as empty, whatever the parser said', () => {
    expect(describeLoadError(new Error('Failed to load module (invalid format?)'), 'zero.mod', 0)).toBe('"zero.mod" is empty (0 bytes).');
  });

  it('turns a wasm heap exhaustion into a size message', () => {
    const err = new Error('_malloc(1153433600) returned 0 for module data – out of WASM heap memory');
    const msg = describeLoadError(err, 'huge.xm', 1100 * 1024 * 1024);
    expect(msg).toBe('"huge.xm" is too large to load (1100 MB): the player\'s audio memory is limited to about 1 GB.');
    expect(msg).not.toMatch(/malloc/);
  });

  it('reports small sizes in KB', () => {
    expect(describeLoadError(new Error('out of WASM heap memory'), 'x.it', 3000)).toContain('(3 KB)');
  });

  it('keeps the parser\'s own words for an ordinary parse failure', () => {
    expect(describeLoadError(new Error('Failed to load module (invalid format?)'), 'a.png', 4096)).toBe('Failed to load module (invalid format?)');
  });

  it('copes with a non-Error rejection and an unnamed file', () => {
    expect(describeLoadError('boom', 'a.mod', 10)).toBe('boom');
    expect(describeLoadError(undefined, 'a.mod', 10)).toBe('Module parse failed');
    expect(describeLoadError(undefined, '', 0)).toBe('This file is empty (0 bytes).');
  });
});
