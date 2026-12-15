import { describe, expect, it, vi } from 'vitest';
import { verifyWorkletFile, WORKLET_PROBE_ATTEMPTS } from '../../audio/engine/workletUrls';

const noWait = () => Promise.resolve();
const res = (status: number) => ({ ok: status >= 200 && status < 300, status }) as Response;

describe('verifyWorkletFile (#564): only a definitive answer fails the pre-flight', () => {
  it('passes when the worklet answers 200 — one request', async () => {
    const fetchFn = vi.fn().mockResolvedValue(res(200));
    await expect(verifyWorkletFile(fetchFn as unknown as typeof fetch, noWait)).resolves.toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({ method: 'HEAD' });
  });

  it('fails on a definitive 404 (a missing deploy) without retrying', async () => {
    const fetchFn = vi.fn().mockResolvedValue(res(404));
    await expect(verifyWorkletFile(fetchFn as unknown as typeof fetch, noWait)).resolves.toBe(false);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('fails on a refusal (403) too', async () => {
    const fetchFn = vi.fn().mockResolvedValue(res(403));
    await expect(verifyWorkletFile(fetchFn as unknown as typeof fetch, noWait)).resolves.toBe(false);
  });

  it('retries an aborted / reset request and passes once it answers (the upgrade-race case)', async () => {
    const fetchFn = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new DOMException('aborted', 'AbortError'))
      .mockResolvedValueOnce(res(200));
    await expect(verifyWorkletFile(fetchFn as unknown as typeof fetch, noWait)).resolves.toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it('retries a 5xx or a throttling 429, then passes', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(res(503)).mockResolvedValueOnce(res(429)).mockResolvedValueOnce(res(200));
    await expect(verifyWorkletFile(fetchFn as unknown as typeof fetch, noWait)).resolves.toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it('lets the engine through when the probe keeps failing at the network level: the real load reports a real problem', async () => {
    const fetchFn = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(verifyWorkletFile(fetchFn as unknown as typeof fetch, noWait)).resolves.toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(WORKLET_PROBE_ATTEMPTS);
  });

  it('a 404 after a transient failure still fails', async () => {
    const fetchFn = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(res(404));
    await expect(verifyWorkletFile(fetchFn as unknown as typeof fetch, noWait)).resolves.toBe(false);
  });
});
