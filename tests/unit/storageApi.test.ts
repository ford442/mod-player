import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchRemoteSongs, fetchShaders, isTrackerLibrarySong } from '../../utils/storageApi';
import { inferFileNameFromUrl } from '../../utils/remoteMedia';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('isTrackerLibrarySong', () => {
  it('accepts tracker extensions and the mods download proxy', () => {
    expect(isTrackerLibrarySong({
      id: 'a', fileName: 'tune.xm', title: 't', artist: '', downloadUrl: 'https://storage.noahcohn.com/files/mods/tune.xm',
    })).toBe(true);
    expect(isTrackerLibrarySong({
      id: 'b', fileName: 'download', title: 't', artist: '', downloadUrl: 'https://storage.noahcohn.com/api/mods/bb_watch/download',
    })).toBe(true);
  });

  it('rejects flac_player audio entries', () => {
    expect(isTrackerLibrarySong({
      id: 'c',
      fileName: '9fcae3b5_song.flac',
      title: 'Sweet Chariot',
      artist: '',
      downloadUrl: 'https://storage.noahcohn.com/files/audio/music/9fcae3b5_song.flac',
    })).toBe(false);
  });
});

describe('inferFileNameFromUrl', () => {
  it('uses the module filename from a static mods URL', () => {
    expect(inferFileNameFromUrl('https://storage.noahcohn.com/files/mods/achmed.xm')).toBe('achmed.xm');
  });

  it('does not treat /download as the filename', () => {
    expect(inferFileNameFromUrl('https://storage.noahcohn.com/api/mods/achmed/download')).toBe('achmed.mod');
  });
});

describe('fetchRemoteSongs', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('loads /api/mods and ignores the FLAC /api/songs catalog', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/mods')) {
        return jsonResponse([
          {
            id: 'achmed',
            filename: 'achmed.xm',
            fileName: 'achmed.xm',
            title: 'Achmed the turk',
            downloadUrl: 'https://storage.noahcohn.com/api/mods/achmed/download',
          },
        ]);
      }
      if (url.includes('/api/songs') && !url.includes('type=mod')) {
        return jsonResponse([
          {
            id: '9fcae3b5',
            filename: '9fcae3b5_song.flac',
            title: 'Sweet Chariot',
            url: 'https://storage.noahcohn.com/files/audio/music/9fcae3b5_song.flac',
          },
        ]);
      }
      return jsonResponse({ error: 'unexpected' }, 500);
    });
    vi.stubGlobal('fetch', fetchMock);

    const songs = await fetchRemoteSongs();
    expect(songs).toHaveLength(1);
    expect(songs[0]?.fileName).toBe('achmed.xm');
    expect(songs[0]?.downloadUrl).toContain('/api/mods/achmed/download');
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/mods'))).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => /\/api\/songs(?:\?|$)/.test(String(url)) && !String(url).includes('type=mod'))).toBe(false);
  });

  it('falls back to /api/songs?type=mod when /api/mods is unreachable', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/mods')) {
        return jsonResponse({ detail: 'not found' }, 404);
      }
      if (url.includes('/api/songs?type=mod') || url.includes('type=mod')) {
        return jsonResponse([
          {
            id: 'bb_watch',
            filename: 'BB_WATCH.XM',
            title: 'Watching You',
            url: 'https://storage.noahcohn.com/api/mods/bb_watch/download',
          },
        ]);
      }
      return jsonResponse({ error: 'unexpected' }, 500);
    });
    vi.stubGlobal('fetch', fetchMock);

    const songs = await fetchRemoteSongs();
    expect(songs).toHaveLength(1);
    expect(songs[0]?.fileName).toBe('BB_WATCH.XM');
    expect(isTrackerLibrarySong(songs[0]!)).toBe(true);
  });

  it('drops leftover FLAC rows if a fallback list is mixed', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/mods')) {
        return jsonResponse({ detail: 'not found' }, 404);
      }
      return jsonResponse([
        {
          id: 'flac',
          filename: 'track.flac',
          url: 'https://storage.noahcohn.com/files/audio/music/track.flac',
        },
        {
          id: 'mod',
          filename: 'tune.it',
          url: 'https://storage.noahcohn.com/api/mods/tune/download',
        },
      ]);
    });
    vi.stubGlobal('fetch', fetchMock);

    const songs = await fetchRemoteSongs();
    expect(songs.map((s) => s.fileName)).toEqual(['tune.it']);
  });

  it('returns the bundled local catalog when list payloads are invalid', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ oops: true }));
    vi.stubGlobal('fetch', fetchMock);

    const songs = await fetchRemoteSongs();
    expect(songs.length).toBeGreaterThan(0);
    expect(songs.some((s) => s.fileName === '4-mat_madness.mod')).toBe(true);
    expect(songs.every((s) => s.downloadUrl.length > 0)).toBe(true);
  });
});

describe('fetchShaders', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('returns the local picker catalog when /api/shaders is invalid', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ not: 'shaders' })));
    const shaders = await fetchShaders();
    expect(shaders.length).toBeGreaterThan(0);
    expect(shaders.some((s) => s.id.endsWith('.wgsl'))).toBe(true);
    expect(shaders.every((s) => s.averageRating === null)).toBe(true);
  });

  it('accepts the live response shape: unrated shaders carry rating: null, without a degraded-mode warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      shaders: [
        { id: 'live-a', name: 'Live A', rating: null, original_id: null, params: null, tags: [] },
        { id: 'live-b', name: 'Live B', rating: 4.5, votes: 3 },
      ],
      total: 2, page: 1, per_page: 100, total_pages: 1,
    })));
    const shaders = await fetchShaders();
    expect(warn).not.toHaveBeenCalled();
    expect(shaders).toEqual([
      { id: 'live-a', name: 'Live A', averageRating: null, voteCount: null, userRating: null },
      { id: 'live-b', name: 'Live B', averageRating: 4.5, voteCount: 3, userRating: null },
    ]);
  });
});

describe('library API that never answers (#564)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** A fetch that hangs until its signal aborts, as a stalled connection does. */
  const hangingFetch = () =>
    vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
    );

  it('gives up on a hung read after API_READ_TIMEOUT_MS and falls back to the built-in catalog', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', hangingFetch());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { API_READ_TIMEOUT_MS } = await import('../../utils/storageApi');
    let settled = false;
    const pending = fetchRemoteSongs().then((songs) => {
      settled = true;
      return songs;
    });
    await vi.advanceTimersByTimeAsync(API_READ_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    // Two endpoints are tried in turn; each gets its own limit.
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(API_READ_TIMEOUT_MS);
    const songs = await pending;
    expect(settled).toBe(true);
    expect(Array.isArray(songs)).toBe(true);
  });

  it('reports a hung save as a timeout the user can read, not a spinner', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('fetch', hangingFetch());
    const { API_WRITE_TIMEOUT_MS, ApiTimeoutError, saveSong } = await import('../../utils/storageApi');
    const result = saveSong({ title: 'x' }).then(
      () => 'saved',
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(API_WRITE_TIMEOUT_MS);
    const error = await result;
    expect(error).toBeInstanceOf(ApiTimeoutError);
    expect((error as Error).message).toMatch(/did not answer in time/);
  });

  it('does not time out a response that arrives, and clears its timer', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse([])));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await fetchShaders();
    expect(vi.getTimerCount()).toBe(0);
  });
});
