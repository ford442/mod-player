import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { SW_BUILD_ID_TOKEN, stampServiceWorkerSource } from '../../vite-plugins/assetVersions';

/**
 * public/sw.js (#564), run as shipped in a vm with a fake CacheStorage: build-derived cache
 * generation, upgrade cleanup, offline reload, cache-first only for URLs that name their content.
 * The browser-level proof (a real worker, a real redeploy) is scripts/redeploy-smoke.mjs.
 */
const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SW_SOURCE = readFileSync(join(ROOT, 'public', 'sw.js'), 'utf8');
const ORIGIN = 'https://app.test';
const SCOPE = `${ORIGIN}/xm-player/`;

type Handler = (event: Record<string, unknown>) => void;

class FakeCache {
  readonly entries = new Map<string, Response>();
  private key(req: Request | string) {
    return typeof req === 'string' ? req : req.url;
  }
  async put(req: Request | string, res: Response) {
    this.entries.set(this.key(req), res);
  }
  async match(req: Request | string) {
    return this.entries.get(this.key(req))?.clone();
  }
}

class FakeCacheStorage {
  readonly stores = new Map<string, FakeCache>();
  async open(name: string) {
    if (!this.stores.has(name)) this.stores.set(name, new FakeCache());
    return this.stores.get(name)!;
  }
  async keys() {
    return [...this.stores.keys()];
  }
  async delete(name: string) {
    return this.stores.delete(name);
  }
  async match(req: Request | string) {
    for (const cache of this.stores.values()) {
      const hit = await cache.match(req);
      if (hit) return hit;
    }
    return undefined;
  }
}

interface WorkerOptions {
  /** Leave the build token in place: a copy served raw by the dev server. */
  dev?: boolean;
  buildId?: string;
  windowClients?: Array<{ postMessage: ReturnType<typeof vi.fn> }>;
}

function loadWorker({ dev = false, buildId = 'abc123def456-test', windowClients = [] }: WorkerOptions = {}) {
  const handlers: Record<string, Handler> = {};
  const caches = new FakeCacheStorage();
  const fetchMock = vi.fn<(req: Request | string) => Promise<Response>>();
  const self = {
    registration: { scope: SCOPE },
    location: { origin: ORIGIN },
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(async () => undefined), matchAll: vi.fn(async () => windowClients) },
    addEventListener: (type: string, fn: Handler) => {
      handlers[type] = fn;
    },
  };
  const sandbox = { self, caches, fetch: fetchMock, Request, Response, URL, Promise, console };
  vm.runInNewContext(dev ? SW_SOURCE : stampServiceWorkerSource(SW_SOURCE, buildId), sandbox);

  const cacheName = `mod-player-${buildId}`;

  /** Dispatch a lifecycle event and wait for everything it handed to waitUntil. */
  async function lifecycle(type: 'install' | 'activate') {
    const waits: Promise<unknown>[] = [];
    handlers[type]!({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  }

  /** Dispatch a fetch; resolves to the Response the worker answered with, or `'passthrough'`. */
  async function request(
    url: string,
    init: { method?: string; mode?: string; headers?: Record<string, string> } = {},
  ): Promise<Response | 'passthrough'> {
    let responded: Promise<Response> | null = null;
    const waits: Promise<unknown>[] = [];
    const req = new Request(url, { method: init.method ?? 'GET', headers: init.headers ?? {} });
    // `Request.mode` is read-only and 'cors' for a constructed request; navigations are modelled by hand.
    const event = {
      request: init.mode ? new Proxy(req, { get: (t, p) => (p === 'mode' ? init.mode : Reflect.get(t, p)?.bind?.(t) ?? Reflect.get(t, p)) }) : req,
      respondWith: (p: Promise<Response>) => {
        responded = p;
      },
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    };
    handlers.fetch!(event);
    if (!responded) return 'passthrough';
    const res = await (responded as Promise<Response>);
    await Promise.all(waits);
    return res;
  }

  return { handlers, caches, fetchMock, self, cacheName, lifecycle, request };
}

const ok = (body = 'body', type = 'text/plain') => new Response(body, { status: 200, headers: { 'content-type': type } });

describe('cache generation', () => {
  it('ships a build token, not a hand-bumped name, and a dev copy runs uncached', async () => {
    expect(SW_SOURCE).toContain(`'${SW_BUILD_ID_TOKEN}'`);
    const dev = loadWorker({ dev: true });
    await dev.lifecycle('install');
    expect(dev.self.skipWaiting).toHaveBeenCalled();
    expect(dev.caches.stores.size).toBe(0);
    expect(await dev.request(`${SCOPE}assets/index-AbCdEf12.js`)).toBe('passthrough');
  });

  it('names its cache after the stamped build, so every deploy gets a new one', () => {
    expect(loadWorker({ buildId: 'aaaaaaaaaaaa-test' }).cacheName).toBe('mod-player-aaaaaaaaaaaa-test');
    expect(loadWorker({ buildId: 'bbbbbbbbbbbb-test' }).cacheName).toBe('mod-player-bbbbbbbbbbbb-test');
  });
});

describe('install', () => {
  it('precaches the app shell from the network (bypassing the HTTP cache) and takes over without waiting', async () => {
    const w = loadWorker();
    w.fetchMock.mockImplementation(async () => ok('<html>shell</html>', 'text/html'));
    await w.lifecycle('install');
    const urls = w.fetchMock.mock.calls.map(([r]) => (r as Request).url).sort();
    expect(urls).toEqual([SCOPE, `${SCOPE}index.html`]);
    for (const [r] of w.fetchMock.mock.calls) expect((r as Request).cache).toBe('reload');
    const cache = w.caches.stores.get(w.cacheName)!;
    expect([...cache.entries.keys()].sort()).toEqual([SCOPE, `${SCOPE}index.html`]);
    expect(w.self.skipWaiting).toHaveBeenCalled();
  });

  it('fails the install when the shell cannot be fetched, so a broken worker never replaces a working one', async () => {
    const w = loadWorker();
    w.fetchMock.mockImplementation(async () => new Response('nope', { status: 503 }));
    await expect(w.lifecycle('install')).rejects.toThrow(/precache .*503/);
  });
});

describe('activate (the upgrade)', () => {
  it('deletes every older mod-player-* cache — hand-bumped names included — and nothing else', async () => {
    const clientA = { postMessage: vi.fn() };
    const clientB = { postMessage: vi.fn() };
    const w = loadWorker({ windowClients: [clientA, clientB] });
    for (const name of ['mod-player-v6', 'mod-player-v9', 'mod-player-000000000000-test', w.cacheName, 'someone-elses-cache']) {
      await w.caches.open(name);
    }
    await w.lifecycle('activate');
    expect([...w.caches.stores.keys()].sort()).toEqual([w.cacheName, 'someone-elses-cache'].sort());
    expect(w.self.clients.claim).toHaveBeenCalled();
    for (const client of [clientA, clientB]) {
      expect(client.postMessage).toHaveBeenCalledWith({ type: 'xasm-sw-activated', buildId: 'abc123def456-test' });
    }
  });
});

describe('fetch routing', () => {
  const shell = `${SCOPE}index.html`;

  it('never touches non-GET requests, range requests, version.json or the worker itself', async () => {
    const w = loadWorker();
    expect(await w.request(`${SCOPE}assets/index-AbCdEf12.js`, { method: 'POST' })).toBe('passthrough');
    expect(await w.request(`${SCOPE}clouds.mp4`, { headers: { range: 'bytes=0-1' } })).toBe('passthrough');
    expect(await w.request(`${SCOPE}version.json?t=1`)).toBe('passthrough');
    expect(await w.request(`${SCOPE}sw.js`)).toBe('passthrough');
    expect(w.fetchMock).not.toHaveBeenCalled();
  });

  it('leaves other origins alone, except module files, which it keeps for offline replays', async () => {
    const w = loadWorker();
    w.fetchMock.mockImplementation(async () => ok('song'));
    expect(await w.request('https://cdn.test/lib.js')).toBe('passthrough');
    const first = await w.request('https://cdn.test/songs/tune.xm');
    expect(first).not.toBe('passthrough');
    await w.request('https://cdn.test/songs/tune.xm');
    expect(w.fetchMock).toHaveBeenCalledTimes(1);
  });

  it('serves a navigation from the network, and the last good index.html when the network is gone', async () => {
    const w = loadWorker();
    w.fetchMock.mockImplementationOnce(async () => ok('<html>v1</html>', 'text/html'));
    const online = await w.request(SCOPE, { mode: 'navigate' });
    expect(await (online as Response).text()).toBe('<html>v1</html>');
    expect([...(await w.caches.open(w.cacheName)).entries.keys()]).toContain(shell);

    w.fetchMock.mockImplementation(async () => {
      throw new TypeError('Failed to fetch');
    });
    const offline = (await w.request(SCOPE, { mode: 'navigate' })) as Response;
    expect(offline.status).toBe(200);
    expect(await offline.text()).toBe('<html>v1</html>');
  });

  it('answers an offline navigation with nothing cached with a plain 503, not a thrown error', async () => {
    const w = loadWorker();
    w.fetchMock.mockImplementation(async () => {
      throw new TypeError('Failed to fetch');
    });
    const res = (await w.request(SCOPE, { mode: 'navigate' })) as Response;
    expect(res.status).toBe(503);
  });

  it('serves content-addressed files cache-first: hashed bundle files and ?v=<hash> runtime files', async () => {
    for (const path of ['assets/index-AbCdEf12.js', 'shaders/patternv0.30b.wgsl?v=0123456789', 'worklets/openmpt-worklet.js?v=deadbeef01']) {
      const w = loadWorker();
      w.fetchMock.mockImplementation(async () => ok('bytes'));
      expect(await (await w.request(`${SCOPE}${path}`) as Response).text()).toBe('bytes');
      expect(await (await w.request(`${SCOPE}${path}`) as Response).text()).toBe('bytes');
      expect(w.fetchMock, path).toHaveBeenCalledTimes(1);
    }
  });

  it('does not trust a query that is not a content hash', async () => {
    const w = loadWorker();
    w.fetchMock.mockImplementation(async () => ok('bytes'));
    for (let i = 0; i < 2; i++) await w.request(`${SCOPE}shaders/a.wgsl?v=latest`);
    expect(w.fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fetches an unversioned file fresh each time and falls back to its last good copy offline', async () => {
    const w = loadWorker();
    w.fetchMock.mockImplementationOnce(async () => ok('{"v":1}', 'application/json'));
    await w.request(`${SCOPE}manifest.json`);
    w.fetchMock.mockImplementationOnce(async () => ok('{"v":2}', 'application/json'));
    expect(await ((await w.request(`${SCOPE}manifest.json`)) as Response).text()).toBe('{"v":2}');
    w.fetchMock.mockImplementation(async () => {
      throw new TypeError('offline');
    });
    expect(await ((await w.request(`${SCOPE}manifest.json`)) as Response).text()).toBe('{"v":2}');
    expect(((await w.request(`${SCOPE}never-seen.png`)) as Response).status).toBe(503);
  });

  it('does not cache failures', async () => {
    const w = loadWorker();
    w.fetchMock.mockImplementation(async () => new Response('gone', { status: 404 }));
    expect(((await w.request(`${SCOPE}assets/index-AbCdEf12.js`)) as Response).status).toBe(404);
    w.fetchMock.mockImplementation(async () => ok('back'));
    expect(await ((await w.request(`${SCOPE}assets/index-AbCdEf12.js`)) as Response).text()).toBe('back');
  });

  it('keeps the wasm and same-origin module files cache-first (they are addressed by hash / content)', async () => {
    const w = loadWorker();
    w.fetchMock.mockImplementation(async () => ok('x'));
    await w.request(`${SCOPE}worklets/libopenmpt-worklet.wasm?v=0123456789ab`);
    await w.request(`${SCOPE}worklets/libopenmpt-worklet.wasm?v=0123456789ab`);
    await w.request(`${SCOPE}4-mat_madness.mod?v=0123456789`);
    await w.request(`${SCOPE}4-mat_madness.mod?v=0123456789`);
    expect(w.fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('a redeploy', () => {
  it('replaces the old worker\'s cache, so no old asset can be served under the new build', async () => {
    const before = loadWorker({ buildId: '111111111111-test' });
    before.fetchMock.mockImplementation(async () => ok('old shader'));
    await before.request(`${SCOPE}shaders/a.wgsl?v=0123456789`);
    expect(before.caches.stores.get(before.cacheName)!.entries.size).toBe(1);

    // The browser installs the new worker next to the same CacheStorage and activates it.
    const after = loadWorker({ buildId: '222222222222-test' });
    for (const [name, cache] of before.caches.stores) after.caches.stores.set(name, cache);
    after.fetchMock.mockImplementation(async () => ok('<html>new shell</html>', 'text/html'));
    await after.lifecycle('install'); // creates the new generation's cache and precaches the shell
    expect([...after.caches.stores.keys()].sort()).toEqual([before.cacheName, after.cacheName].sort());
    await after.lifecycle('activate'); // …and only now is the old generation deleted
    expect([...after.caches.stores.keys()]).toEqual([after.cacheName]);
    after.fetchMock.mockImplementation(async () => ok('new shader'));
    expect(await ((await after.request(`${SCOPE}shaders/a.wgsl?v=aaaaaaaaaa`)) as Response).text()).toBe('new shader');
  });
});
