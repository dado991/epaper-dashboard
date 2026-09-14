import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import fc from 'fast-check';
import { existsSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import path from 'node:path';
import {
  assembleLocation,
  createImmichProvider,
  pickWithRepeat,
  resolveConnection,
  resolveMemoriesForDate,
  selectCandidates,
  SLOT_COUNT,
  type GridLayout,
  type ImmichConfig,
  type ImmichConnection,
  type ImmichData,
  type ImmichHttpClient,
  type ImmichImage,
  type ImmichProviderDeps,
  type ImmichSource,
} from './immich.js';

// Use a temp directory for cache during tests
const TEST_CACHE_DIR = path.join(process.cwd(), '.test-immich-cache');

describe('immich provider', () => {
  beforeEach(() => {
    // Set env to use test cache dir
    vi.stubEnv('IMMICH_CACHE_DIR', TEST_CACHE_DIR);
    // Ensure clean cache dir
    if (existsSync(TEST_CACHE_DIR)) {
      rmSync(TEST_CACHE_DIR, { recursive: true });
    }
    mkdirSync(TEST_CACHE_DIR, { recursive: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (existsSync(TEST_CACHE_DIR)) {
      rmSync(TEST_CACHE_DIR, { recursive: true });
    }
  });

  const ctx = { timezone: 'UTC', unitSystem: 'metric' as const, language: 'en' as const, locale: 'en' as const };

  function createMockClient(overrides?: Partial<ImmichHttpClient>): ImmichHttpClient {
    return {
      getJson: vi.fn().mockResolvedValue([]),
      postJson: vi.fn().mockResolvedValue({ assets: { items: [] } }),
      getBinary: vi.fn().mockResolvedValue({
        data: Buffer.from('fake-image-data'),
        contentType: 'image/jpeg',
      }),
      ...overrides,
    };
  }

  describe('memories source', () => {
    const memoriesConfig: ImmichConfig = {
      serverUrl: 'http://immich.local:2283',
      apiKey: 'test-api-key-123',
      source: 'memories',
    };

    it('fetches from /api/memories with x-api-key header', async () => {
      const mockClient = createMockClient({
        getJson: vi.fn().mockResolvedValue([
          {
            id: 'memory-1',
            assets: [
              {
                id: 'asset-abc',
                type: 'IMAGE',
                originalMimeType: 'image/jpeg',
                exifInfo: { exifImageWidth: 1920, exifImageHeight: 1080 },
              },
            ],
          },
        ]),
      });

      // Pin "now" so the for-date is deterministic (2024-03-15).
      const provider = createImmichProvider(mockClient, {
        random: () => 0,
        now: () => new Date('2024-03-15T10:00:00Z'),
      });
      const result = await provider.fetch(memoriesConfig, ctx);

      // Verify the correct API call was made, scoped to today's date via `for`.
      expect(mockClient.getJson).toHaveBeenCalledWith(
        'http://immich.local:2283/api/memories?for=2024-03-15',
        { 'x-api-key': 'test-api-key-123' },
      );

      // Verify asset download was triggered
      expect(mockClient.getBinary).toHaveBeenCalledWith(
        'http://immich.local:2283/api/assets/asset-abc/original',
        { 'x-api-key': 'test-api-key-123' },
      );

      // Verify data shape
      expect(result.images).toHaveLength(1);
      expect(result.images[0]!.assetId).toBe('asset-abc');
      expect(result.images[0]!.filename).toBe('asset-abc.jpg');
    });

    it('picks from multiple memories with multiple assets', async () => {
      const mockClient = createMockClient({
        getJson: vi.fn().mockResolvedValue([
          {
            id: 'memory-1',
            assets: [
              { id: 'asset-1', type: 'IMAGE' },
              { id: 'asset-2', type: 'IMAGE' },
            ],
          },
          {
            id: 'memory-2',
            assets: [{ id: 'asset-3', type: 'IMAGE' }],
          },
        ]),
      });

      const provider = createImmichProvider(mockClient);
      const result = await provider.fetch(memoriesConfig, ctx);

      // Should pick one of the available assets
      expect(['asset-1', 'asset-2', 'asset-3']).toContain(result.images[0]!.assetId);
    });

    it('returns an empty-message placeholder (no throw) when no memories are available', async () => {
      const mockClient = createMockClient({
        getJson: vi.fn().mockResolvedValue([]),
      });

      const provider = createImmichProvider(mockClient);

      // Default fallback is 'none': the empty day is a normal outcome that
      // renders a localized placeholder rather than failing the fetch.
      const result = await provider.fetch(memoriesConfig, ctx);
      expect(result.images).toHaveLength(0);
      expect(result.emptyMessage).toBe('No memories on this day');
      // No asset download should be attempted for an empty day.
      expect(mockClient.getBinary).not.toHaveBeenCalled();
    });

    it('returns an empty-message placeholder when memories have no image assets', async () => {
      const mockClient = createMockClient({
        getJson: vi.fn().mockResolvedValue([
          {
            id: 'memory-1',
            assets: [{ id: 'video-1', type: 'VIDEO' }],
          },
        ]),
      });

      const provider = createImmichProvider(mockClient);

      const result = await provider.fetch(memoriesConfig, ctx);
      expect(result.images).toHaveLength(0);
      expect(result.emptyMessage).toBe('No memories on this day');
    });

    it('handles download errors gracefully', async () => {
      const mockClient = createMockClient({
        getJson: vi.fn().mockResolvedValue([
          {
            id: 'memory-1',
            assets: [{ id: 'asset-1', type: 'IMAGE' }],
          },
        ]),
        getBinary: vi.fn().mockRejectedValue(new Error('Network timeout')),
      });

      const provider = createImmichProvider(mockClient);

      await expect(provider.fetch(memoriesConfig, ctx)).rejects.toThrow(
        'Network timeout',
      );
    });

    it('scopes to today via `for` when memoriesMode is thisDay (default)', async () => {
      const getJson = vi.fn().mockResolvedValue([
        { id: 'memory-1', assets: [{ id: 'asset-1', type: 'IMAGE' }] },
      ]);
      const mockClient = createMockClient({ getJson });

      // thisDay is the default; verify both an explicit and implicit config.
      const provider = createImmichProvider(mockClient, {
        random: () => 0,
        now: () => new Date('2025-12-25T08:00:00Z'),
      });

      await provider.fetch({ ...memoriesConfig, memoriesMode: 'thisDay' }, ctx);

      expect(getJson).toHaveBeenCalledWith(
        'http://immich.local:2283/api/memories?for=2025-12-25',
        { 'x-api-key': 'test-api-key-123' },
      );
    });

    it('computes today in the provider context timezone', async () => {
      const getJson = vi.fn().mockResolvedValue([
        { id: 'memory-1', assets: [{ id: 'asset-1', type: 'IMAGE' }] },
      ]);
      const mockClient = createMockClient({ getJson });

      // 2025-06-01T23:30Z is already 2025-06-02 in Europe/Rome (UTC+2).
      const provider = createImmichProvider(mockClient, {
        random: () => 0,
        now: () => new Date('2025-06-01T23:30:00Z'),
      });

      await provider.fetch(memoriesConfig, { ...ctx, timezone: 'Europe/Rome' });

      expect(getJson).toHaveBeenCalledWith(
        'http://immich.local:2283/api/memories?for=2025-06-02',
        { 'x-api-key': 'test-api-key-123' },
      );
    });

    it('scopes to a random past day via `for` when memoriesMode is randomDay', async () => {
      const getJson = vi.fn().mockResolvedValue([
        { id: 'memory-1', assets: [{ id: 'asset-1', type: 'IMAGE' }] },
      ]);
      const mockClient = createMockClient({ getJson });

      // random()=0.5 -> floor(0.5*365)=182 days before 2025-03-15 -> 2024-09-14.
      const provider = createImmichProvider(mockClient, {
        random: () => 0.5,
        now: () => new Date('2025-03-15T12:00:00Z'),
      });

      await provider.fetch({ ...memoriesConfig, memoriesMode: 'randomDay' }, ctx);

      expect(getJson).toHaveBeenCalledWith(
        'http://immich.local:2283/api/memories?for=2024-09-14',
        { 'x-api-key': 'test-api-key-123' },
      );
    });
  });

  describe('memories fallback (empty day)', () => {
    const baseMemoriesConfig: ImmichConfig = {
      serverUrl: 'http://immich.local:2283',
      apiKey: 'test-api-key-123',
      source: 'memories',
    };

    // Fixed clock so the primary `for` date and the randomDay fallback date are
    // deterministic. now = 2025-03-15; random()=0.5 -> 182 days back -> 09-14.
    const deps = { random: () => 0.5, now: () => new Date('2025-03-15T12:00:00Z') };

    it('none (default): empty images + localized placeholder, no fallback query', async () => {
      const getJson = vi.fn().mockResolvedValue([]);
      const postJson = vi.fn().mockResolvedValue({ assets: { items: [] } });
      const mockClient = createMockClient({ getJson, postJson });

      const provider = createImmichProvider(mockClient, deps);
      const result = await provider.fetch(
        { ...baseMemoriesConfig, memoriesFallback: 'none' },
        ctx,
      );

      expect(result.images).toHaveLength(0);
      expect(result.emptyMessage).toBe('No memories on this day');
      // Only the primary memories query — no favorites/album fallback request.
      expect(getJson).toHaveBeenCalledTimes(1);
      expect(postJson).not.toHaveBeenCalled();
    });

    it('none: placeholder text follows the configured language (it)', async () => {
      const mockClient = createMockClient({ getJson: vi.fn().mockResolvedValue([]) });
      const provider = createImmichProvider(mockClient, deps);

      const result = await provider.fetch(
        { ...baseMemoriesConfig, memoriesFallback: 'none' },
        { ...ctx, language: 'it', locale: 'it' },
      );

      expect(result.emptyMessage).toBe('Nessun ricordo per questo giorno');
    });

    it('randomDay: retries memories for a random past day when today is empty', async () => {
      // First call (today, 2025-03-15) empty; second call (random day) populated.
      const getJson = vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          { id: 'memory-r', assets: [{ id: 'asset-random-day', type: 'IMAGE' }] },
        ]);
      const mockClient = createMockClient({ getJson });

      const provider = createImmichProvider(mockClient, deps);
      const result = await provider.fetch(
        { ...baseMemoriesConfig, memoriesFallback: 'randomDay' },
        ctx,
      );

      expect(getJson).toHaveBeenNthCalledWith(
        1,
        'http://immich.local:2283/api/memories?for=2025-03-15',
        { 'x-api-key': 'test-api-key-123' },
      );
      expect(getJson).toHaveBeenNthCalledWith(
        2,
        'http://immich.local:2283/api/memories?for=2024-09-14',
        { 'x-api-key': 'test-api-key-123' },
      );
      expect(result.images).toHaveLength(1);
      expect(result.images[0]!.assetId).toBe('asset-random-day');
      expect(result.emptyMessage).toBeUndefined();
    });

    it('favorites: draws a favorite photo when today is empty', async () => {
      const getJson = vi.fn().mockResolvedValue([]); // no memories today
      const postJson = vi.fn().mockResolvedValue({
        assets: { items: [{ id: 'fav-asset', type: 'IMAGE' }] },
      });
      const mockClient = createMockClient({ getJson, postJson });

      const provider = createImmichProvider(mockClient, deps);
      const result = await provider.fetch(
        { ...baseMemoriesConfig, memoriesFallback: 'favorites' },
        ctx,
      );

      // The favorites fallback hits the metadata search with isFavorite: true.
      expect(postJson).toHaveBeenCalledWith(
        'http://immich.local:2283/api/search/metadata',
        { 'x-api-key': 'test-api-key-123' },
        expect.objectContaining({ type: 'IMAGE', isFavorite: true }),
      );
      expect(result.images).toHaveLength(1);
      expect(result.images[0]!.assetId).toBe('fav-asset');
      expect(result.emptyMessage).toBeUndefined();
    });

    it('album: draws from memoriesFallbackAlbumId when today is empty', async () => {
      // First getJson = empty memories; second getJson = the fallback album.
      const getJson = vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce({
          id: 'fallback-album',
          assets: [{ id: 'album-asset', type: 'IMAGE' }],
        });
      const mockClient = createMockClient({ getJson });

      const provider = createImmichProvider(mockClient, deps);
      const result = await provider.fetch(
        {
          ...baseMemoriesConfig,
          memoriesFallback: 'album',
          memoriesFallbackAlbumId: 'fallback-album',
        },
        ctx,
      );

      expect(getJson).toHaveBeenNthCalledWith(
        2,
        'http://immich.local:2283/api/albums/fallback-album',
        { 'x-api-key': 'test-api-key-123' },
      );
      expect(result.images).toHaveLength(1);
      expect(result.images[0]!.assetId).toBe('album-asset');
      expect(result.emptyMessage).toBeUndefined();
    });

    it('album: falls back to placeholder when no fallback album is configured', async () => {
      const getJson = vi.fn().mockResolvedValue([]);
      const mockClient = createMockClient({ getJson });

      const provider = createImmichProvider(mockClient, deps);
      const result = await provider.fetch(
        { ...baseMemoriesConfig, memoriesFallback: 'album' },
        ctx,
      );

      // No album id -> nothing to draw from -> placeholder, and no album query.
      expect(getJson).toHaveBeenCalledTimes(1);
      expect(result.images).toHaveLength(0);
      expect(result.emptyMessage).toBe('No memories on this day');
    });

    it('degrades to placeholder when the fallback source is also empty', async () => {
      const getJson = vi.fn().mockResolvedValue([]); // memories empty
      const postJson = vi.fn().mockResolvedValue({ assets: { items: [] } }); // favorites empty
      const mockClient = createMockClient({ getJson, postJson });

      const provider = createImmichProvider(mockClient, deps);
      const result = await provider.fetch(
        { ...baseMemoriesConfig, memoriesFallback: 'favorites' },
        ctx,
      );

      expect(result.images).toHaveLength(0);
      expect(result.emptyMessage).toBe('No memories on this day');
    });

    it('render shows the localized placeholder text when images are empty', async () => {
      const mockClient = createMockClient({ getJson: vi.fn().mockResolvedValue([]) });
      const provider = createImmichProvider(mockClient, deps);

      const data = await provider.fetch(
        { ...baseMemoriesConfig, memoriesFallback: 'none' },
        ctx,
      );
      const html = provider.render(data, baseMemoriesConfig);

      expect(html).toContain('No memories on this day');
      expect(html).not.toContain('<img');
    });
  });

  describe('resolveMemoriesForDate', () => {
    it('returns today (in timezone) for thisDay regardless of random', () => {
      const date = resolveMemoriesForDate(
        'thisDay',
        new Date('2025-01-10T12:00:00Z'),
        'UTC',
        () => 0.99,
      );
      expect(date).toBe('2025-01-10');
    });

    it('subtracts a random 0..364 day offset for randomDay', () => {
      const now = new Date('2025-01-10T12:00:00Z');
      // random()=0 -> offset 0 -> today
      expect(resolveMemoriesForDate('randomDay', now, 'UTC', () => 0)).toBe(
        '2025-01-10',
      );
      // random()=~1 -> clamped offset 364 -> 2024-01-12 (2024 is a leap year,
      // so 364 days before 2025-01-10 lands on 2024-01-12).
      expect(
        resolveMemoriesForDate('randomDay', now, 'UTC', () => 0.999999),
      ).toBe('2024-01-12');
    });
  });

  describe('album source', () => {
    const albumConfig: ImmichConfig = {
      serverUrl: 'http://immich.local:2283',
      apiKey: 'test-api-key-456',
      source: 'album',
      albumId: 'album-xyz',
    };

    it('fetches from /api/albums/{albumId} with x-api-key header', async () => {
      const mockClient = createMockClient({
        getJson: vi.fn().mockResolvedValue({
          id: 'album-xyz',
          assets: [
            {
              id: 'asset-from-album',
              type: 'IMAGE',
              originalMimeType: 'image/png',
              exifInfo: { exifImageWidth: 800, exifImageHeight: 600 },
            },
          ],
        }),
      });

      const provider = createImmichProvider(mockClient);
      const result = await provider.fetch(albumConfig, ctx);

      // Verify the correct API call was made
      expect(mockClient.getJson).toHaveBeenCalledWith(
        'http://immich.local:2283/api/albums/album-xyz',
        { 'x-api-key': 'test-api-key-456' },
      );

      // Verify asset download
      expect(mockClient.getBinary).toHaveBeenCalledWith(
        'http://immich.local:2283/api/assets/asset-from-album/original',
        { 'x-api-key': 'test-api-key-456' },
      );

      expect(result.images[0]!.assetId).toBe('asset-from-album');
      expect(result.images[0]!.filename).toContain('asset-from-album');
    });

    it('throws when albumId is missing for album source', async () => {
      const badConfig: ImmichConfig = {
        serverUrl: 'http://immich.local:2283',
        apiKey: 'key',
        source: 'album',
        // albumId intentionally omitted
      };

      const mockClient = createMockClient();
      const provider = createImmichProvider(mockClient);

      await expect(provider.fetch(badConfig, ctx)).rejects.toThrow(
        'albumId is required when source is "album"',
      );
    });

    it('throws when album has no assets', async () => {
      const mockClient = createMockClient({
        getJson: vi.fn().mockResolvedValue({
          id: 'album-xyz',
          assets: [],
        }),
      });

      const provider = createImmichProvider(mockClient);

      await expect(provider.fetch(albumConfig, ctx)).rejects.toThrow(
        'no suitable image found (source: album)',
      );
    });

    it('falls back to metadata search when the album detail omits embedded assets', async () => {
      // Some Immich versions return album metadata (e.g. assetCount) without an
      // embedded `assets` array. The provider must fall back to the search
      // endpoint scoped to the album so the album still yields candidates.
      const getJson = vi.fn().mockResolvedValue({ id: 'album-xyz', assetCount: 5 });
      const postJson = vi.fn().mockResolvedValue({
        assets: { items: [{ id: 'searched-album-asset', type: 'IMAGE' }] },
      });
      const mockClient = createMockClient({ getJson, postJson });

      const provider = createImmichProvider(mockClient);
      const result = await provider.fetch(albumConfig, ctx);

      // The album-info endpoint was tried first.
      expect(getJson).toHaveBeenCalledWith(
        'http://immich.local:2283/api/albums/album-xyz',
        { 'x-api-key': 'test-api-key-456' },
      );
      // Then the search endpoint was used, scoped to the album id.
      expect(postJson).toHaveBeenCalledWith(
        'http://immich.local:2283/api/search/metadata',
        { 'x-api-key': 'test-api-key-456' },
        expect.objectContaining({ albumIds: ['album-xyz'], type: 'IMAGE' }),
      );
      expect(result.images[0]!.assetId).toBe('searched-album-asset');
    });

    it('filters out non-image assets from album', async () => {
      const mockClient = createMockClient({
        getJson: vi.fn().mockResolvedValue({
          id: 'album-xyz',
          assets: [
            { id: 'video-1', type: 'VIDEO' },
            { id: 'video-2', type: 'VIDEO' },
          ],
        }),
      });

      const provider = createImmichProvider(mockClient);

      await expect(provider.fetch(albumConfig, ctx)).rejects.toThrow(
        'no suitable image found',
      );
    });
  });

  describe('favorites source', () => {
    const favoritesConfig: ImmichConfig = {
      serverUrl: 'http://immich.local:2283',
      apiKey: 'test-api-key-fav',
      source: 'favorites',
    };

    it('fetches via POST /api/search/metadata with isFavorite:true and type:IMAGE', async () => {
      const postJson = vi.fn().mockResolvedValue({
        assets: {
          items: [
            {
              id: 'fav-asset-1',
              type: 'IMAGE',
              originalMimeType: 'image/jpeg',
            },
          ],
        },
      });
      const mockClient = createMockClient({ postJson });

      const provider = createImmichProvider(mockClient);
      const result = await provider.fetch(favoritesConfig, ctx);

      // Verify the search endpoint was hit with the x-api-key header
      expect(postJson).toHaveBeenCalledWith(
        'http://immich.local:2283/api/search/metadata',
        { 'x-api-key': 'test-api-key-fav' },
        expect.objectContaining({ isFavorite: true, type: 'IMAGE' }),
      );

      // Memories/album JSON endpoints should not have been used
      expect(mockClient.getJson).not.toHaveBeenCalled();

      // Verify asset download and data shape
      expect(mockClient.getBinary).toHaveBeenCalledWith(
        'http://immich.local:2283/api/assets/fav-asset-1/original',
        { 'x-api-key': 'test-api-key-fav' },
      );
      expect(result.images[0]!.assetId).toBe('fav-asset-1');
    });

    it('throws when the favorites search yields no assets', async () => {
      const mockClient = createMockClient({
        postJson: vi.fn().mockResolvedValue({ assets: { items: [] } }),
      });

      const provider = createImmichProvider(mockClient);

      await expect(provider.fetch(favoritesConfig, ctx)).rejects.toThrow(
        'no suitable image found (source: favorites)',
      );
    });
  });

  // Property 8: Image-only candidates.
  // For ANY mixed list of assets returned by a source, selectCandidates
  // returns ONLY image-type assets (type 'IMAGE' or a missing type), never a
  // VIDEO or other non-image asset. When no image-type asset exists, it throws
  // "no suitable image found" instead of returning a video/other asset.
  // **Validates: Requirements 2.1-2.7**
  describe('Property 8: image-only candidates', () => {
    const connection: ImmichConnection = {
      baseUrl: 'http://immich.local:2283',
      apiKey: 'prop-key',
    };

    it('returns only image-type assets across mixed asset lists (or throws when none)', async () => {
      // An asset generator producing a mix of IMAGE / VIDEO / other types.
      const assetArb = fc.record({
        id: fc.string({ minLength: 1 }),
        type: fc.constantFrom('IMAGE', 'VIDEO', 'AUDIO', 'OTHER'),
      });

      await fc.assert(
        fc.asyncProperty(fc.array(assetArb), async (assets) => {
          // Album source returns assets embedded under `assets` from getJson.
          const mockClient = createMockClient({
            getJson: vi.fn().mockResolvedValue({ id: 'album-1', assets }),
          });

          const config: ImmichConfig = {
            serverUrl: connection.baseUrl,
            apiKey: connection.apiKey,
            source: 'album',
            albumId: 'album-1',
          };

          const expectedImages = assets.filter((a) => a.type === 'IMAGE');

          if (expectedImages.length === 0) {
            // No image-type asset → must throw, never return a video/other.
            await expect(
              selectCandidates(connection, config, mockClient),
            ).rejects.toThrow('no suitable image found');
            return;
          }

          const candidates = await selectCandidates(connection, config, mockClient);

          // Every returned candidate is image-type.
          expect(candidates.length).toBeGreaterThan(0);
          for (const c of candidates) {
            expect(c.type).toBe('IMAGE');
          }
          // No non-image asset leaked through.
          expect(candidates.every((c) => c.type === 'IMAGE')).toBe(true);
        }),
      );
    });

    it('excludes videos even when videos come from the favorites search path', async () => {
      const mixed = [
        { id: 'img-1', type: 'IMAGE' },
        { id: 'vid-1', type: 'VIDEO' },
        { id: 'img-2', type: 'IMAGE' },
        { id: 'other-1', type: 'OTHER' },
      ];
      const mockClient = createMockClient({
        postJson: vi.fn().mockResolvedValue({ assets: { items: mixed } }),
      });

      const config: ImmichConfig = {
        serverUrl: connection.baseUrl,
        apiKey: connection.apiKey,
        source: 'favorites',
      };

      const candidates = await selectCandidates(connection, config, mockClient);

      expect(candidates.map((c) => c.id).sort()).toEqual(['img-1', 'img-2']);
      expect(candidates.some((c) => c.type === 'VIDEO')).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // Date-range scoping (task 3.2)
  //
  // config.dateFrom → takenAfter, config.dateTo → takenBefore, threaded onto
  // the POST /api/search/metadata body for the favorites and album (with a date
  // range) sources. The memories source uses GET /api/memories and must never
  // carry takenAfter/takenBefore.
  // **Validates: Requirements 3.2, 3.3, 3.4, 3.5**
  // ---------------------------------------------------------------------------
  describe('date-range scoping', () => {
    const connection: ImmichConnection = {
      baseUrl: 'http://immich.local:2283',
      apiKey: 'range-key',
    };

    it('passes takenAfter/takenBefore to the search body for the favorites source', async () => {
      const postJson = vi.fn().mockResolvedValue({
        assets: { items: [{ id: 'fav-1', type: 'IMAGE' }] },
      });
      const mockClient = createMockClient({ postJson });

      const config: ImmichConfig = {
        serverUrl: connection.baseUrl,
        apiKey: connection.apiKey,
        source: 'favorites',
        dateFrom: '2023-01-01',
        dateTo: '2023-12-31',
      };

      await selectCandidates(connection, config, mockClient);

      expect(postJson).toHaveBeenCalledWith(
        'http://immich.local:2283/api/search/metadata',
        { 'x-api-key': 'range-key' },
        expect.objectContaining({
          isFavorite: true,
          type: 'IMAGE',
          takenAfter: '2023-01-01',
          takenBefore: '2023-12-31',
        }),
      );
    });

    it('passes takenAfter/takenBefore to the search body for the album source when a date range is set', async () => {
      const postJson = vi.fn().mockResolvedValue({
        assets: { items: [{ id: 'album-asset-1', type: 'IMAGE' }] },
      });
      const getJson = vi.fn();
      const mockClient = createMockClient({ postJson, getJson });

      const config: ImmichConfig = {
        serverUrl: connection.baseUrl,
        apiKey: connection.apiKey,
        source: 'album',
        albumId: 'album-abc',
        dateFrom: '2022-06-01',
        dateTo: '2022-06-30',
      };

      await selectCandidates(connection, config, mockClient);

      // The date-range album path uses the search endpoint (with albumIds), not
      // the plain GET /api/albums/{id} path.
      expect(getJson).not.toHaveBeenCalled();
      expect(postJson).toHaveBeenCalledWith(
        'http://immich.local:2283/api/search/metadata',
        { 'x-api-key': 'range-key' },
        expect.objectContaining({
          albumIds: ['album-abc'],
          type: 'IMAGE',
          takenAfter: '2022-06-01',
          takenBefore: '2022-06-30',
        }),
      );
    });

    it('includes only the configured side of the range (dateFrom only)', async () => {
      const postJson = vi.fn().mockResolvedValue({
        assets: { items: [{ id: 'fav-1', type: 'IMAGE' }] },
      });
      const mockClient = createMockClient({ postJson });

      const config: ImmichConfig = {
        serverUrl: connection.baseUrl,
        apiKey: connection.apiKey,
        source: 'favorites',
        dateFrom: '2024-02-01',
      };

      await selectCandidates(connection, config, mockClient);

      const body = postJson.mock.calls[0]![2] as Record<string, unknown>;
      expect(body.takenAfter).toBe('2024-02-01');
      expect('takenBefore' in body).toBe(false);
    });

    it('never sends takenAfter/takenBefore for the memories source, even when a date range is configured', async () => {
      const postJson = vi.fn();
      const getJson = vi.fn().mockResolvedValue([
        { id: 'memory-1', assets: [{ id: 'mem-asset-1', type: 'IMAGE' }] },
      ]);
      const mockClient = createMockClient({ postJson, getJson });

      const config: ImmichConfig = {
        serverUrl: connection.baseUrl,
        apiKey: connection.apiKey,
        source: 'memories',
        dateFrom: '2020-01-01',
        dateTo: '2020-12-31',
      };

      await selectCandidates(connection, config, mockClient, {
        now: new Date('2024-03-15T10:00:00Z'),
        timezone: 'UTC',
        random: () => 0,
      });

      // Memories uses GET /api/memories (scoped by `for`); the search endpoint
      // (the only carrier of takenAfter/takenBefore) is never touched.
      expect(getJson).toHaveBeenCalledWith(
        'http://immich.local:2283/api/memories?for=2024-03-15',
        { 'x-api-key': 'range-key' },
      );
      expect(postJson).not.toHaveBeenCalled();
    });

    // Property 5: Date-range scope.
    // takenAfter/takenBefore are sent ONLY for the favorites and album sources,
    // never for memories. For favorites/album, a configured dateFrom/dateTo
    // side appears in the search body and equals the config value; an unset
    // side is absent. For memories, the search endpoint is never called at all,
    // so no takenAfter/takenBefore can ever be sent.
    // **Validates: Requirements 3.2, 3.3, 3.4, 3.5**
    describe('Property 5: date-range scope', () => {
      const conn: ImmichConnection = {
        baseUrl: 'http://immich.local:2283',
        apiKey: 'prop5-key',
      };

      // An optional ISO-date string: present sometimes, absent (undefined)
      // otherwise, so we exercise every combination of set/unset sides.
      const optionalDate = fc.option(
        fc
          .date({
            min: new Date('2000-01-01'),
            max: new Date('2035-12-31'),
            noInvalidDate: true,
          })
          .map((d) => d.toISOString().slice(0, 10)),
        { nil: undefined },
      );

      it('sends the date range only for favorites/album and never for memories', async () => {
        await fc.assert(
          fc.asyncProperty(
            fc.constantFrom<ImmichSource>('memories', 'favorites', 'album'),
            optionalDate,
            optionalDate,
            async (source, dateFrom, dateTo) => {
              const postJson = vi
                .fn()
                .mockResolvedValue({ assets: { items: [{ id: 'a', type: 'IMAGE' }] } });
              // getJson serves both album (object with assets) and memories
              // (array of memories) shapes so selectCandidates doesn't throw.
              const getJson = vi.fn().mockImplementation(async (url: string) => {
                if (url.includes('/api/memories')) {
                  return [{ id: 'm', assets: [{ id: 'a', type: 'IMAGE' }] }];
                }
                // album detail path
                return { id: 'album-1', assets: [{ id: 'a', type: 'IMAGE' }] };
              });
              const mockClient = createMockClient({ postJson, getJson });

              const config: ImmichConfig = {
                serverUrl: conn.baseUrl,
                apiKey: conn.apiKey,
                source,
                ...(source === 'album' ? { albumId: 'album-1' } : {}),
                ...(dateFrom !== undefined ? { dateFrom } : {}),
                ...(dateTo !== undefined ? { dateTo } : {}),
              };

              await selectCandidates(conn, config, mockClient);

              if (source === 'memories') {
                // The search endpoint (sole carrier of takenAfter/takenBefore)
                // is never called for memories.
                expect(postJson).not.toHaveBeenCalled();
                return;
              }

              // Album without a date range uses GET /api/albums/{id}; the search
              // endpoint isn't hit, so there's no body carrying the range.
              const usesSearch = source === 'favorites' || Boolean(dateFrom || dateTo);
              if (!usesSearch) {
                expect(postJson).not.toHaveBeenCalled();
                return;
              }

              expect(postJson).toHaveBeenCalledTimes(1);
              const body = postJson.mock.calls[0]![2] as Record<string, unknown>;

              // A configured side appears and equals the config value; an unset
              // side is absent from the body.
              if (dateFrom !== undefined) {
                expect(body.takenAfter).toBe(dateFrom);
              } else {
                expect('takenAfter' in body).toBe(false);
              }
              if (dateTo !== undefined) {
                expect(body.takenBefore).toBe(dateTo);
              } else {
                expect('takenBefore' in body).toBe(false);
              }
            },
          ),
        );
      });
    });
  });

  describe('caching behavior', () => {
    const config: ImmichConfig = {
      serverUrl: 'http://immich.local:2283',
      apiKey: 'key',
      source: 'memories',
    };

    it('skips download when file is already cached', async () => {
      // Pre-populate the cache with a file
      const cachedFile = path.join(TEST_CACHE_DIR, 'cached-asset.jpg');
      const { writeFileSync } = await import('node:fs');
      writeFileSync(cachedFile, Buffer.from('previously-cached'));

      const mockClient = createMockClient({
        getJson: vi.fn().mockResolvedValue([
          {
            id: 'cached-asset',
            assets: [{ id: 'cached-asset', type: 'IMAGE' }],
          },
        ]),
      });

      const provider = createImmichProvider(mockClient);
      const result = await provider.fetch(config, ctx);

      // getBinary should NOT have been called since file exists in cache
      expect(mockClient.getBinary).not.toHaveBeenCalled();
      expect(result.images[0]!.assetId).toBe('cached-asset');
      expect(result.images[0]!.filename).toBe(path.basename(cachedFile));
    });

    it('saves downloaded file to cache directory', async () => {
      const mockClient = createMockClient({
        getJson: vi.fn().mockResolvedValue([
          {
            id: 'memory-1',
            assets: [{ id: 'new-asset', type: 'IMAGE' }],
          },
        ]),
        getBinary: vi.fn().mockResolvedValue({
          data: Buffer.from('downloaded-image-bytes'),
          contentType: 'image/png',
        }),
      });

      const provider = createImmichProvider(mockClient);
      const result = await provider.fetch(config, ctx);

      // File should have been written to cache
      expect(result.images[0]!.filename).toBe('new-asset.png');
      expect(existsSync(path.join(TEST_CACHE_DIR, result.images[0]!.filename))).toBe(true);
    });

    it('creates cache directory if it does not exist', async () => {
      // Remove cache dir
      rmSync(TEST_CACHE_DIR, { recursive: true });

      const mockClient = createMockClient({
        getJson: vi.fn().mockResolvedValue([
          {
            id: 'memory-1',
            assets: [{ id: 'new-asset', type: 'IMAGE' }],
          },
        ]),
      });

      const provider = createImmichProvider(mockClient);
      await provider.fetch(config, ctx);

      // Cache directory should have been created
      expect(existsSync(TEST_CACHE_DIR)).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // Selection and caching (task 4.3)
  //
  // fetch() picks exactly SLOT_COUNT[layout] assets: distinct when candidates
  // >= slotCount, repeat-to-fill when candidates < slotCount. A given assetId
  // is downloaded at most once and reused from the Asset_Cache thereafter.
  // **Validates: Requirements 4.2, 4.3, 4.4, 8.3**
  // ---------------------------------------------------------------------------
  describe('selection and caching', () => {
    // A filename-safe asset-id generator: alphanumeric ids of length >= 1, no
    // path separators or whitespace. Real Immich asset ids are UUIDs, and
    // fetch() writes each id directly as a flat cache filename, so restricting
    // to this space keeps the generated inputs within the provider's contract.
    const assetIdArb = fc
      .string({
        minLength: 1,
        maxLength: 24,
        unit: fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789'.split('')),
      })
      .filter((s) => s.length > 0);

    // A deterministic random source: cycles through a fixed sequence so the
    // shuffle/pick order is reproducible in tests.
    function seededRandom(sequence: number[]): () => number {
      let i = 0;
      return () => {
        const v = sequence[i % sequence.length]!;
        i += 1;
        return v;
      };
    }

    function memoriesConfigFor(layout?: GridLayout): ImmichConfig {
      return {
        serverUrl: 'http://immich.local:2283',
        apiKey: 'sel-key',
        source: 'memories',
        ...(layout ? { layout } : {}),
      };
    }

    function memoriesClientWith(assetIds: string[]): ImmichHttpClient {
      return createMockClient({
        getJson: vi.fn().mockResolvedValue([
          {
            id: 'memory-1',
            assets: assetIds.map((id) => ({ id, type: 'IMAGE' })),
          },
        ]),
        // Distinct binary per asset id so extensions/paths are deterministic.
        getBinary: vi.fn().mockResolvedValue({
          data: Buffer.from('img'),
          contentType: 'image/jpeg',
        }),
      });
    }

    it('picks distinct assets when candidates >= slotCount (Property 2)', async () => {
      // 4 candidates, grid_2x2 needs 4 → all distinct.
      const client = memoriesClientWith(['a', 'b', 'c', 'd']);
      const deps: ImmichProviderDeps = {
        random: seededRandom([0.1, 0.5, 0.9, 0.3, 0.7]),
        now: () => new Date('2024-01-01T00:00:00Z'),
      };
      const provider = createImmichProvider(client, deps);

      const result = await provider.fetch(memoriesConfigFor('grid_2x2'), ctx);

      expect(result.images).toHaveLength(4);
      const ids = result.images.map((img) => img.assetId);
      // No repeats: distinctness before repetition when candidates >= slotCount.
      expect(new Set(ids).size).toBe(4);
      expect([...ids].sort()).toEqual(['a', 'b', 'c', 'd']);
    });

    it('repeats candidates to fill every slot when candidates < slotCount (Property 1, Req 4.4)', async () => {
      // Only 1 candidate but grid_2x2 needs 4 → repeat-to-fill.
      const client = memoriesClientWith(['solo']);
      const deps: ImmichProviderDeps = {
        random: seededRandom([0.0, 0.0, 0.0, 0.0]),
        now: () => new Date('2024-01-01T00:00:00Z'),
      };
      const provider = createImmichProvider(client, deps);

      const result = await provider.fetch(memoriesConfigFor('grid_2x2'), ctx);

      // Still exactly slotCount images, all the single available asset.
      expect(result.images).toHaveLength(4);
      expect(result.images.every((img) => img.assetId === 'solo')).toBe(true);

      // The distinct asset is downloaded exactly once even though it fills 4
      // slots (dedupe by assetId; Property 9).
      expect(client.getBinary).toHaveBeenCalledTimes(1);
    });

    it('selects exactly SLOT_COUNT images for each layout (Property 1)', async () => {
      const layouts: GridLayout[] = [
        'single',
        'two_vertical',
        'two_horizontal',
        'grid_2x2',
      ];

      for (const layout of layouts) {
        // Provide a generous pool so distinctness never forces a repeat.
        const client = memoriesClientWith(['a', 'b', 'c', 'd', 'e', 'f']);
        const deps: ImmichProviderDeps = {
          random: seededRandom([0.2, 0.4, 0.6, 0.8, 0.1, 0.9]),
          now: () => new Date('2024-01-01T00:00:00Z'),
        };
        const provider = createImmichProvider(client, deps);

        const result = await provider.fetch(memoriesConfigFor(layout), ctx);

        expect(result.layout).toBe(layout);
        expect(result.images).toHaveLength(SLOT_COUNT[layout]);
      }
    });

    it('defaults to the single layout (one image) when no layout is configured', async () => {
      const client = memoriesClientWith(['a', 'b', 'c']);
      const provider = createImmichProvider(client, {
        random: seededRandom([0.3, 0.6]),
        now: () => new Date('2024-01-01T00:00:00Z'),
      });

      const result = await provider.fetch(memoriesConfigFor(), ctx);

      expect(result.layout).toBe('single');
      expect(result.images).toHaveLength(1);
    });

    it('reuses a cached asset file without re-downloading (Property 9, Req 8.3)', async () => {
      // Pre-populate the cache with the asset that will be picked.
      const { writeFileSync } = await import('node:fs');
      writeFileSync(
        path.join(TEST_CACHE_DIR, 'already-there.jpg'),
        Buffer.from('cached-bytes'),
      );

      const client = memoriesClientWith(['already-there']);
      const provider = createImmichProvider(client, {
        random: seededRandom([0.0]),
        now: () => new Date('2024-01-01T00:00:00Z'),
      });

      const result = await provider.fetch(memoriesConfigFor('single'), ctx);

      // The cached file is reused → no download.
      expect(client.getBinary).not.toHaveBeenCalled();
      expect(result.images[0]!.assetId).toBe('already-there');
      expect(result.images[0]!.filename).toBe('already-there.jpg');
    });

    it('downloads a given assetId at most once across a fetch (Property 9)', async () => {
      // 2 candidates, grid_2x2 needs 4 → two of them must repeat. Each distinct
      // asset should still be downloaded exactly once.
      const client = memoriesClientWith(['x', 'y']);
      const provider = createImmichProvider(client, {
        random: seededRandom([0.1, 0.9, 0.1, 0.9]),
        now: () => new Date('2024-01-01T00:00:00Z'),
      });

      const result = await provider.fetch(memoriesConfigFor('grid_2x2'), ctx);

      expect(result.images).toHaveLength(4);
      // Only the distinct assets are downloaded, once each.
      const distinctIds = new Set(result.images.map((img) => img.assetId));
      expect(client.getBinary).toHaveBeenCalledTimes(distinctIds.size);
      expect(distinctIds.size).toBeLessThanOrEqual(2);
    });

    // Property 1: Selection count matches layout.
    // For ANY candidate pool size (>= 1) and ANY layout, fetch() returns
    // exactly SLOT_COUNT[layout] images.
    // **Validates: Requirements 4.2, 4.4**
    describe('Property 1: selection count matches layout', () => {
      it('always returns exactly SLOT_COUNT[layout] images', async () => {
        await fc.assert(
          fc.asyncProperty(
            fc.constantFrom<GridLayout>(
              'single',
              'two_vertical',
              'two_horizontal',
              'grid_2x2',
            ),
            // 1..8 distinct candidate ids, so we cover both the "enough" and
            // "short" (repeat-to-fill) regimes for every layout. Ids are
            // filename-safe (no path separators / whitespace) to mirror real
            // Immich asset ids (UUIDs): fetch() writes each id as a flat cache
            // filename, so an id embedding a "/" is outside the contract's
            // input space, not a selection defect.
            fc.uniqueArray(assetIdArb, { minLength: 1, maxLength: 8 }),
            // A stream of random values driving the shuffle/pick.
            fc.array(fc.double({ min: 0, max: 1, noNaN: true }), {
              minLength: 16,
              maxLength: 16,
            }),
            async (layout, assetIds, randoms) => {
              const client = memoriesClientWith(assetIds);
              const provider = createImmichProvider(client, {
                random: seededRandom(randoms),
                now: () => new Date('2024-01-01T00:00:00Z'),
              });

              const result = await provider.fetch(memoriesConfigFor(layout), ctx);

              expect(result.images).toHaveLength(SLOT_COUNT[layout]);
              expect(result.layout).toBe(layout);
            },
          ),
        );
      });
    });

    // Property 2: Distinctness before repetition.
    // Exercised directly against pickWithRepeat (the selection core): when the
    // pool has >= n items, all picks are distinct; repetition occurs only when
    // the pool has fewer than n items, and even then every picked item comes
    // from the pool.
    // **Validates: Requirements 4.3, 4.4**
    describe('Property 2: distinctness before repetition', () => {
      it('picks distinct items when pool >= n, repeats only when pool < n', () => {
        fc.assert(
          fc.property(
            fc.uniqueArray(fc.string({ minLength: 1 }), { minLength: 1, maxLength: 10 }),
            fc.integer({ min: 1, max: 8 }),
            fc.array(fc.double({ min: 0, max: 1, noNaN: true }), {
              minLength: 20,
              maxLength: 20,
            }),
            (pool, n, randoms) => {
              const picked = pickWithRepeat(pool, n, seededRandom(randoms));

              // Always exactly n items (Property 1 at the unit level).
              expect(picked).toHaveLength(n);

              // Every picked item comes from the pool.
              const poolSet = new Set(pool);
              for (const item of picked) {
                expect(poolSet.has(item)).toBe(true);
              }

              const distinctCount = new Set(picked).size;
              if (pool.length >= n) {
                // Enough candidates → all picks distinct (no repetition).
                expect(distinctCount).toBe(n);
              } else {
                // Short pool → repetition required; the distinct picks can be
                // at most the pool size.
                expect(distinctCount).toBeLessThanOrEqual(pool.length);
              }
            },
          ),
        );
      });
    });
  });

  describe('render', () => {
    it('produces an img tag referencing the static immich-cache path', () => {
      const mockClient = createMockClient();
      const provider = createImmichProvider(mockClient);

      const html = provider.render(
        {
          images: [{ assetId: 'asset-123', filename: 'asset-123.jpg' }],
          layout: 'single',
          fitMode: 'cover',
          objectPosition: 'center',
          showOverlay: false,
          locale: 'en',
          overlayBackgroundColor: '#000000',
          overlayBackgroundOpacity: 0.6,
          overlayContent: { date: true, location: true },
        },
        {
          serverUrl: 'http://immich.local:2283',
          apiKey: 'key',
          source: 'memories',
        },
      );

      expect(html).toContain('<img');
      expect(html).toContain('src="/static/immich-cache/asset-123.jpg"');
      expect(html).toContain('object-fit:cover');
    });

    it('escapes special characters in filenames', () => {
      const mockClient = createMockClient();
      const provider = createImmichProvider(mockClient);

      const html = provider.render(
        {
          images: [{ assetId: 'asset<"special">', filename: 'asset<"special">.jpg' }],
          layout: 'single',
          fitMode: 'cover',
          objectPosition: 'center',
          showOverlay: false,
          locale: 'en',
          overlayBackgroundColor: '#000000',
          overlayBackgroundOpacity: 0.6,
          overlayContent: { date: true, location: true },
        },
        {
          serverUrl: 'http://x',
          apiKey: 'k',
          source: 'memories',
        },
      );

      // Should not contain unescaped special chars in src attribute
      expect(html).not.toContain('asset<"special">');
      expect(html).toContain('&lt;');
      expect(html).toContain('&quot;');
    });

    // -----------------------------------------------------------------------
    // Render helpers: shared config + a data-builder so each case only spells
    // out the fields it cares about. `render` ignores config beyond its
    // presence, so a single stub config suffices.
    // -----------------------------------------------------------------------
    const renderConfig: ImmichConfig = {
      serverUrl: 'http://immich.local:2283',
      apiKey: 'key',
      source: 'memories',
    };

    const provider = createImmichProvider(createMockClient());

    function imageCells(count: number): ImmichImage[] {
      return Array.from({ length: count }, (_, i) => ({
        assetId: `asset-${i}`,
        filename: `asset-${i}.jpg`,
      }));
    }

    function dataFor(overrides: Partial<ImmichData>): ImmichData {
      return {
        images: imageCells(1),
        layout: 'single',
        fitMode: 'cover',
        objectPosition: 'center',
        showOverlay: false,
        locale: 'en',
        overlayBackgroundColor: '#000000',
        overlayBackgroundOpacity: 0.6,
        overlayContent: { date: true, location: true },
        ...overrides,
      };
    }

    // Counts <img ...> occurrences in the rendered fragment (one per cell).
    function countImgTags(html: string): number {
      return (html.match(/<img/g) ?? []).length;
    }

    // The expected container grid CSS and cell count per layout (design
    // "render() algorithm"). single is one full-box, position:relative image;
    // the multi-image layouts use CSS grid with the specified tracks.
    const layoutExpectations: Array<{
      layout: GridLayout;
      cells: number;
      css: string[];
    }> = [
      {
        layout: 'single',
        cells: 1,
        css: ['width:100%', 'height:100%', 'position:relative'],
      },
      {
        layout: 'two_vertical',
        cells: 2,
        css: ['display:grid', 'grid-template-rows:1fr 1fr'],
      },
      {
        layout: 'two_horizontal',
        cells: 2,
        css: ['display:grid', 'grid-template-columns:1fr 1fr'],
      },
      {
        layout: 'grid_2x2',
        cells: 4,
        css: [
          'display:grid',
          'grid-template-columns:1fr 1fr',
          'grid-template-rows:1fr 1fr',
        ],
      },
    ];

    // Grid CSS + cell count per layout (Req 4.5, 5.3). The container style
    // string is HTML-escaped in the attribute, but ':' and ';' survive so we
    // can assert the CSS substrings directly.
    it.each(layoutExpectations)(
      'emits the correct grid CSS and $cells cell(s) for the $layout layout',
      ({ layout, cells, css }) => {
        const html = provider.render(
          dataFor({ layout, images: imageCells(cells) }),
          renderConfig,
        );

        for (const fragment of css) {
          expect(html).toContain(fragment);
        }
        expect(countImgTags(html)).toBe(cells);

        // two_vertical must not leak grid-template-columns, and vice versa, so
        // the layouts stay distinguishable.
        if (layout === 'two_vertical') {
          expect(html).not.toContain('grid-template-columns');
        }
        if (layout === 'two_horizontal') {
          expect(html).not.toContain('grid-template-rows');
        }
        // Only single anchors the overlay band.
        if (layout !== 'single') {
          expect(html).not.toContain('position:relative');
        }
      },
    );

    // object-fit / object-position applied to every cell (Req 5.3).
    it('applies fitMode and objectPosition to every cell', () => {
      const html = provider.render(
        dataFor({
          layout: 'grid_2x2',
          images: imageCells(4),
          fitMode: 'contain',
          objectPosition: 'top',
        }),
        renderConfig,
      );

      // Every one of the 4 cells carries the fit/position styling.
      const fitMatches = html.match(/object-fit:contain/g) ?? [];
      const posMatches = html.match(/object-position:top/g) ?? [];
      expect(fitMatches).toHaveLength(4);
      expect(posMatches).toHaveLength(4);
    });

    // Overlay rendered for single layout with metadata (Req 6.2).
    it('renders the capture overlay for the single layout when showOverlay and metadata are present', () => {
      const html = provider.render(
        dataFor({
          layout: 'single',
          showOverlay: true,
          images: [
            {
              assetId: 'a',
              filename: 'a.jpg',
              captureDate: '2023-06-15T10:00:00Z',
              location: 'Paris, France',
            },
          ],
        }),
        renderConfig,
      );

      expect(html).toContain('background:rgba(0,0,0,0.6)');
      expect(html).toContain('Paris, France');
      // Localized medium date for the locale baked into the data.
      expect(html).toContain('Jun');
      // Both parts present → the " · " separator joins them.
      expect(html).toContain(' · ');
    });

    // Overlay confinement to single layout (Property 6, Req 6.3): never
    // rendered for any multi-image layout, even with showOverlay + metadata.
    it.each<GridLayout>(['two_vertical', 'two_horizontal', 'grid_2x2'])(
      'never renders the overlay for the %s layout even when showOverlay is true',
      (layout) => {
        const html = provider.render(
          dataFor({
            layout,
            showOverlay: true,
            images: Array.from({ length: SLOT_COUNT[layout] }, (_, i) => ({
              assetId: `a-${i}`,
              filename: `a-${i}.jpg`,
              captureDate: '2023-06-15T10:00:00Z',
              location: 'Paris, France',
            })),
          }),
          renderConfig,
        );

        expect(html).not.toContain('background:rgba(0,0,0,0.6)');
        expect(html).not.toContain('position:absolute');
      },
    );

    // Overlay omits the date when captureDate is missing (Req 6.7): location
    // only, no leading separator.
    it('omits the date and separator when captureDate is missing', () => {
      const html = provider.render(
        dataFor({
          layout: 'single',
          showOverlay: true,
          images: [{ assetId: 'a', filename: 'a.jpg', location: 'Berlin, Germany' }],
        }),
        renderConfig,
      );

      expect(html).toContain('background:rgba(0,0,0,0.6)');
      expect(html).toContain('Berlin, Germany');
      expect(html).not.toContain(' · ');
    });

    // Overlay omits the date when captureDate is invalid (Req 6.7): never
    // renders "Invalid Date".
    it('omits the date when captureDate is invalid rather than showing "Invalid Date"', () => {
      const html = provider.render(
        dataFor({
          layout: 'single',
          showOverlay: true,
          images: [
            {
              assetId: 'a',
              filename: 'a.jpg',
              captureDate: 'not-a-real-date',
              location: 'Rome, Italy',
            },
          ],
        }),
        renderConfig,
      );

      expect(html).toContain('Rome, Italy');
      expect(html).not.toContain('Invalid Date');
      expect(html).not.toContain(' · ');
    });

    // Overlay omits the location when absent (Req 6.6): date only, no trailing
    // separator.
    it('renders the date only and no separator when location is absent', () => {
      const html = provider.render(
        dataFor({
          layout: 'single',
          showOverlay: true,
          images: [
            { assetId: 'a', filename: 'a.jpg', captureDate: '2023-06-15T10:00:00Z' },
          ],
        }),
        renderConfig,
      );

      expect(html).toContain('background:rgba(0,0,0,0.6)');
      expect(html).toContain('Jun');
      expect(html).not.toContain(' · ');
    });

    // No overlay band at all when neither date nor location is available
    // (Req 6.6, 6.7): the strip never renders empty.
    it('renders no overlay band when neither date nor location is available', () => {
      const html = provider.render(
        dataFor({
          layout: 'single',
          showOverlay: true,
          images: [{ assetId: 'a', filename: 'a.jpg' }],
        }),
        renderConfig,
      );

      expect(html).not.toContain('background:rgba(0,0,0,0.6)');
      expect(html).not.toContain('position:absolute');
    });

    // Attributes and overlay text are HTML-escaped (Req 5.3, 6.x): no raw
    // markup leaks from filenames or location text.
    it('escapes attribute values and overlay text', () => {
      const html = provider.render(
        dataFor({
          layout: 'single',
          showOverlay: true,
          objectPosition: 'left "top"',
          images: [
            {
              assetId: 'x',
              filename: 'x<script>.jpg',
              captureDate: '2023-06-15T10:00:00Z',
              location: '<b>City</b> & Co',
            },
          ],
        }),
        renderConfig,
      );

      // Raw markup from the filename and location must not appear verbatim.
      expect(html).not.toContain('<script>');
      expect(html).not.toContain('<b>City</b>');
      // Escaped forms are present instead.
      expect(html).toContain('&lt;script&gt;');
      expect(html).toContain('&lt;b&gt;City&lt;/b&gt; &amp; Co');
      // The quoted objectPosition attribute value is escaped.
      expect(html).toContain('&quot;top&quot;');
    });

    // Property 3: Render is pure and stable.
    // render(data, config) produces byte-identical output across repeated
    // calls with the same data, and performs no selection/randomness/network
    // I/O — a client whose methods all throw proves render never touches the
    // HTTP client. (fetch() is the only place selection/randomness happens.)
    // **Validates: Requirements 7.1, 7.2**
    it('Property 3: render is pure and deterministic over its data', () => {
      // A client that explodes if render ever calls it — render must not.
      const explodingClient: ImmichHttpClient = {
        getJson: vi.fn(() => {
          throw new Error('render must not perform I/O');
        }),
        postJson: vi.fn(() => {
          throw new Error('render must not perform I/O');
        }),
        getBinary: vi.fn(() => {
          throw new Error('render must not perform I/O');
        }),
      };
      const pureProvider = createImmichProvider(explodingClient);

      const layoutArb = fc.constantFrom<GridLayout>(
        'single',
        'two_vertical',
        'two_horizontal',
        'grid_2x2',
      );
      const fitArb = fc.constantFrom<'cover' | 'contain' | 'fill'>(
        'cover',
        'contain',
        'fill',
      );
      const imageArb = fc.record(
        {
          assetId: fc.string({ minLength: 1 }),
          filename: fc.string({ minLength: 1 }),
          captureDate: fc.option(
            fc
              .date({
                min: new Date('2000-01-01'),
                max: new Date('2035-12-31'),
                noInvalidDate: true,
              })
              .map((d) => d.toISOString()),
            { nil: undefined },
          ),
          location: fc.option(fc.string(), { nil: undefined }),
        },
        { requiredKeys: ['assetId', 'filename'] },
      );

      fc.assert(
        fc.property(
          layoutArb,
          fitArb,
          fc.string({ minLength: 1 }),
          fc.boolean(),
          fc.array(imageArb, { minLength: 1, maxLength: 4 }),
          (layout, fitMode, objectPosition, showOverlay, images) => {
            const data: ImmichData = {
              images,
              layout,
              fitMode,
              objectPosition,
              showOverlay,
              locale: 'en',
              overlayBackgroundColor: '#000000',
              overlayBackgroundOpacity: 0.6,
              overlayContent: { date: true, location: true },
            };

            const first = pureProvider.render(data, renderConfig);
            const second = pureProvider.render(data, renderConfig);

            // Same data → byte-identical output across repeated calls.
            expect(second).toBe(first);
            // No HTTP client method was ever invoked by render.
            expect(explodingClient.getJson).not.toHaveBeenCalled();
            expect(explodingClient.postJson).not.toHaveBeenCalled();
            expect(explodingClient.getBinary).not.toHaveBeenCalled();
          },
        ),
      );
    });

    // Property 6: Overlay confinement.
    // An overlay band is present iff showOverlay is true AND layout ===
    // 'single' AND the single image has a renderable date and/or location.
    // For every other combination the band is absent.
    // **Validates: Requirements 6.2, 6.3**
    it('Property 6: overlay present iff showOverlay && single && (date or location)', () => {
      const layoutArb = fc.constantFrom<GridLayout>(
        'single',
        'two_vertical',
        'two_horizontal',
        'grid_2x2',
      );
      // A valid ISO date, an invalid date string, or no date at all.
      const captureArb = fc.oneof(
        fc
          .date({
            min: new Date('2000-01-01'),
            max: new Date('2035-12-31'),
            noInvalidDate: true,
          })
          .map((d) => d.toISOString()),
        fc.constant('not-a-date'),
        fc.constant(undefined),
      );
      const locationArb = fc.option(fc.string({ minLength: 1 }), { nil: undefined });

      fc.assert(
        fc.property(
          fc.boolean(),
          layoutArb,
          captureArb,
          locationArb,
          (showOverlay, layout, captureDate, location) => {
            const slotCount = SLOT_COUNT[layout];
            const images: ImmichImage[] = Array.from(
              { length: slotCount },
              (_, i) => ({
                assetId: `a-${i}`,
                filename: `a-${i}.jpg`,
                // Only the first cell carries metadata — the overlay only ever
                // reads images[0] for the single layout.
                ...(i === 0
                  ? {
                      ...(captureDate !== undefined ? { captureDate } : {}),
                      ...(location !== undefined ? { location } : {}),
                    }
                  : {}),
              }),
            );

            const html = provider.render(
              dataFor({ layout, showOverlay, images }),
              renderConfig,
            );

            // The overlay has something to show only when the date is valid or
            // a location exists.
            const dateRenderable =
              captureDate !== undefined && !Number.isNaN(new Date(captureDate).getTime());
            const hasContent = dateRenderable || location !== undefined;
            const expectOverlay = showOverlay && layout === 'single' && hasContent;

            const overlayPresent = html.includes('background:rgba(0,0,0,0.6)');
            expect(overlayPresent).toBe(expectOverlay);
          },
        ),
      );
    });
  });

  describe('resolveConnection', () => {
    it('uses serverUrl when present', () => {
      const config: ImmichConfig = {
        serverUrl: 'http://immich.local:2283',
        apiKey: 'key-abc',
        source: 'memories',
      };

      const conn = resolveConnection(config);

      expect(conn.baseUrl).toBe('http://immich.local:2283');
      expect(conn.apiKey).toBe('key-abc');
    });

    it('falls back to the legacy immichUrl when serverUrl is absent', () => {
      const config = {
        immichUrl: 'http://legacy.local:2283',
        apiKey: 'key-legacy',
        source: 'memories',
      } as ImmichConfig;

      const conn = resolveConnection(config);

      expect(conn.baseUrl).toBe('http://legacy.local:2283');
      expect(conn.apiKey).toBe('key-legacy');
    });

    it('prefers serverUrl over the legacy immichUrl when both are present', () => {
      const config: ImmichConfig = {
        serverUrl: 'http://new.local:2283',
        immichUrl: 'http://legacy.local:2283',
        apiKey: 'key',
        source: 'memories',
      };

      expect(resolveConnection(config).baseUrl).toBe('http://new.local:2283');
    });

    it('throws naming the URL field when both serverUrl and immichUrl are missing', () => {
      const config = {
        apiKey: 'key',
        source: 'memories',
      } as ImmichConfig;

      expect(() => resolveConnection(config)).toThrow('serverUrl is required');
    });

    it('throws naming the URL field when serverUrl is an empty string', () => {
      const config = {
        serverUrl: '',
        apiKey: 'key',
        source: 'memories',
      } as ImmichConfig;

      expect(() => resolveConnection(config)).toThrow('serverUrl is required');
    });

    it('throws naming the apiKey field when the api key is missing', () => {
      const config = {
        serverUrl: 'http://immich.local:2283',
        source: 'memories',
      } as ImmichConfig;

      expect(() => resolveConnection(config)).toThrow('apiKey is required');
    });

    it('throws naming the apiKey field when the api key is an empty string', () => {
      const config: ImmichConfig = {
        serverUrl: 'http://immich.local:2283',
        apiKey: '',
        source: 'memories',
      };

      expect(() => resolveConnection(config)).toThrow('apiKey is required');
    });

    // Property 4: Connection resolution is total.
    // For ANY config, resolveConnection either throws OR returns a
    // { baseUrl, apiKey } where both are non-empty strings. It never returns
    // an empty/undefined baseUrl (which would let the provider issue a request
    // against `undefined/api/...`).
    // **Validates: Requirements 1.2, 1.5, 1.6**
    it('is total: returns non-empty baseUrl+apiKey or throws, never an empty baseUrl', () => {
      // Generator over the connection-relevant fields, independently making
      // each of serverUrl / immichUrl / apiKey present (possibly empty) or
      // absent, so we exercise every combination of present/absent/empty.
      const optionalString = fc.oneof(
        fc.constant(undefined),
        fc.constant(''),
        fc.string(),
      );

      fc.assert(
        fc.property(
          optionalString,
          optionalString,
          optionalString,
          (serverUrl, immichUrl, apiKey) => {
            const config = {
              serverUrl,
              immichUrl,
              apiKey,
              source: 'memories',
            } as ImmichConfig;

            let conn: ReturnType<typeof resolveConnection> | undefined;
            try {
              conn = resolveConnection(config);
            } catch (err) {
              // Threw: acceptable. Must be an Error naming the missing field.
              expect(err).toBeInstanceOf(Error);
              expect((err as Error).message).toMatch(/serverUrl|apiKey/);
              return;
            }

            // Returned: baseUrl and apiKey must both be non-empty strings.
            expect(typeof conn.baseUrl).toBe('string');
            expect(conn.baseUrl.length).toBeGreaterThan(0);
            expect(typeof conn.apiKey).toBe('string');
            expect(conn.apiKey.length).toBeGreaterThan(0);

            // And the resolved baseUrl must be one of the provided URLs
            // (serverUrl preferred, else legacy immichUrl).
            const expectedBase = serverUrl || immichUrl;
            expect(conn.baseUrl).toBe(expectedBase);
          },
        ),
      );
    });
  });

  describe('unknown source', () => {
    it('throws for an unknown source type', async () => {
      const mockClient = createMockClient();
      const provider = createImmichProvider(mockClient);

      const badConfig = {
        serverUrl: 'http://x',
        apiKey: 'k',
        source: 'invalid' as any,
      };

      await expect(provider.fetch(badConfig, ctx)).rejects.toThrow(
        'unknown source "invalid"',
      );
    });
  });

  // ---------------------------------------------------------------------------
  // Capture-overlay metadata assembly (Req 6.4-6.7)
  // ---------------------------------------------------------------------------
  describe('capture-overlay metadata assembly', () => {
    describe('assembleLocation', () => {
      it('joins city, state, and country with ", "', () => {
        expect(
          assembleLocation({ city: 'Turin', state: 'Piedmont', country: 'Italy' }),
        ).toBe('Turin, Piedmont, Italy');
      });

      it('omits absent components (Req 6.5)', () => {
        expect(assembleLocation({ city: 'Turin', country: 'Italy' })).toBe(
          'Turin, Italy',
        );
        expect(assembleLocation({ country: 'Italy' })).toBe('Italy');
      });

      it('skips empty/whitespace-only components without a dangling separator', () => {
        expect(
          assembleLocation({ city: 'Turin', state: '', country: '  ' }),
        ).toBe('Turin');
      });

      it('returns undefined when no component is present (Req 6.6)', () => {
        expect(assembleLocation({})).toBeUndefined();
        expect(assembleLocation(undefined)).toBeUndefined();
        expect(assembleLocation({ exifImageWidth: 100 })).toBeUndefined();
      });
    });

    const overlayConfig: ImmichConfig = {
      serverUrl: 'http://immich.local:2283',
      apiKey: 'test-api-key-123',
      source: 'memories',
      showOverlay: true,
    };

    function memoriesClientForAsset(asset: Record<string, unknown>): ImmichHttpClient {
      return createMockClient({
        getJson: vi
          .fn()
          .mockResolvedValue([{ id: 'memory-1', assets: [asset] }]),
      });
    }

    it('sets captureDate from exifInfo.dateTimeOriginal and location from city/state/country (Req 6.4, 6.5)', async () => {
      const mockClient = memoriesClientForAsset({
        id: 'asset-1',
        type: 'IMAGE',
        exifInfo: {
          dateTimeOriginal: '2023-07-15T10:30:00.000Z',
          city: 'Turin',
          state: 'Piedmont',
          country: 'Italy',
        },
      });

      const provider = createImmichProvider(mockClient);
      const result = await provider.fetch(overlayConfig, ctx);

      expect(result.images[0]!.captureDate).toBe('2023-07-15T10:30:00.000Z');
      expect(result.images[0]!.location).toBe('Turin, Piedmont, Italy');
    });

    it('leaves location undefined when the asset has no location metadata (Req 6.6)', async () => {
      const mockClient = memoriesClientForAsset({
        id: 'asset-1',
        type: 'IMAGE',
        exifInfo: { dateTimeOriginal: '2023-07-15T10:30:00.000Z' },
      });

      const provider = createImmichProvider(mockClient);
      const result = await provider.fetch(overlayConfig, ctx);

      expect(result.images[0]!.captureDate).toBe('2023-07-15T10:30:00.000Z');
      expect(result.images[0]!.location).toBeUndefined();
    });

    it('leaves captureDate undefined when the asset has no dateTimeOriginal (Req 6.7)', async () => {
      const mockClient = memoriesClientForAsset({
        id: 'asset-1',
        type: 'IMAGE',
        exifInfo: { city: 'Turin', country: 'Italy' },
      });

      const provider = createImmichProvider(mockClient);
      const result = await provider.fetch(overlayConfig, ctx);

      expect(result.images[0]!.captureDate).toBeUndefined();
      expect(result.images[0]!.location).toBe('Turin, Italy');
    });

    it('leaves both undefined when the asset has no exifInfo (Req 6.6, 6.7)', async () => {
      const mockClient = memoriesClientForAsset({ id: 'asset-1', type: 'IMAGE' });

      const provider = createImmichProvider(mockClient);
      const result = await provider.fetch(overlayConfig, ctx);

      expect(result.images[0]!.captureDate).toBeUndefined();
      expect(result.images[0]!.location).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // Capture-overlay exif backfill (task 5.2 wiring, task 5.3 coverage)
  //
  // When showOverlay && layout === 'single' and the picked asset lacks the
  // exif fields the overlay consumes (dateTimeOriginal/city/state/country), the
  // provider issues GET /api/assets/{id} to backfill exifInfo before assembling
  // metadata. It must NOT issue that fetch when the overlay is off, when the
  // layout is not single, or when the picked asset already carries overlay
  // exif.
  // **Validates: Requirements 6.4, 6.5**
  // ---------------------------------------------------------------------------
  describe('capture-overlay exif backfill', () => {
    const baseUrl = 'http://immich.local:2283';
    const apiKey = 'backfill-key';

    // A memories client whose /api/memories list returns the given assets, and
    // whose /api/assets/{id} detail path returns `detail` (the backfilled
    // asset). getJson dispatches on the URL so both paths are served by one
    // mock, letting us assert whether the detail path was hit.
    function backfillClient(
      listAssets: Array<Record<string, unknown>>,
      detail: Record<string, unknown>,
    ): { client: ImmichHttpClient; getJson: ReturnType<typeof vi.fn> } {
      const getJson = vi.fn().mockImplementation(async (url: string) => {
        if (/\/api\/assets\/[^/]+$/.test(url)) {
          // Asset-detail (backfill) path: GET /api/assets/{id}
          return detail;
        }
        // Memories list path.
        return [{ id: 'memory-1', assets: listAssets }];
      });
      const client = createMockClient({ getJson });
      return { client, getJson };
    }

    function overlayConfigFor(
      overrides: Partial<ImmichConfig> = {},
    ): ImmichConfig {
      return {
        serverUrl: baseUrl,
        apiKey,
        source: 'memories',
        layout: 'single',
        showOverlay: true,
        ...overrides,
      };
    }

    function detailCalls(getJson: ReturnType<typeof vi.fn>): string[] {
      return getJson.mock.calls
        .map((c) => c[0] as string)
        .filter((url) => /\/api\/assets\/[^/]+$/.test(url));
    }

    it('issues GET /api/assets/{id} to backfill exif when overlay is on, layout is single, and the picked asset lacks overlay exif', async () => {
      const { client, getJson } = backfillClient(
        // Listed asset has NO exifInfo → needs backfill.
        [{ id: 'asset-1', type: 'IMAGE' }],
        // Detail response carries the overlay exif.
        {
          id: 'asset-1',
          type: 'IMAGE',
          exifInfo: {
            dateTimeOriginal: '2021-05-01T08:00:00.000Z',
            city: 'Rome',
            country: 'Italy',
          },
        },
      );

      const provider = createImmichProvider(client);
      const result = await provider.fetch(overlayConfigFor(), ctx);

      // The detail endpoint was hit exactly once for the picked asset.
      expect(detailCalls(getJson)).toEqual([`${baseUrl}/api/assets/asset-1`]);

      // Backfilled exif flows into the assembled metadata.
      expect(result.images[0]!.captureDate).toBe('2021-05-01T08:00:00.000Z');
      expect(result.images[0]!.location).toBe('Rome, Italy');
    });

    it('does NOT backfill when the picked asset already carries overlay exif', async () => {
      const { client, getJson } = backfillClient(
        [
          {
            id: 'asset-1',
            type: 'IMAGE',
            exifInfo: { dateTimeOriginal: '2020-01-02T03:04:05.000Z', city: 'Milan' },
          },
        ],
        // Should never be used.
        { id: 'asset-1', type: 'IMAGE', exifInfo: { city: 'WRONG' } },
      );

      const provider = createImmichProvider(client);
      const result = await provider.fetch(overlayConfigFor(), ctx);

      // No detail fetch: the listed exif already satisfies the overlay.
      expect(detailCalls(getJson)).toEqual([]);
      expect(result.images[0]!.captureDate).toBe('2020-01-02T03:04:05.000Z');
      expect(result.images[0]!.location).toBe('Milan');
    });

    it('does NOT backfill when the overlay is disabled, even if exif is missing', async () => {
      const { client, getJson } = backfillClient(
        [{ id: 'asset-1', type: 'IMAGE' }],
        { id: 'asset-1', type: 'IMAGE', exifInfo: { city: 'ShouldNotAppear' } },
      );

      const provider = createImmichProvider(client);
      const result = await provider.fetch(
        overlayConfigFor({ showOverlay: false }),
        ctx,
      );

      expect(detailCalls(getJson)).toEqual([]);
      // No exif was assembled since backfill never ran.
      expect(result.images[0]!.captureDate).toBeUndefined();
      expect(result.images[0]!.location).toBeUndefined();
    });

    it('does NOT backfill for a multi-image layout, even with the overlay on and exif missing', async () => {
      const { client, getJson } = backfillClient(
        [
          { id: 'asset-1', type: 'IMAGE' },
          { id: 'asset-2', type: 'IMAGE' },
        ],
        { id: 'asset-1', type: 'IMAGE', exifInfo: { city: 'ShouldNotAppear' } },
      );

      const provider = createImmichProvider(client);
      const result = await provider.fetch(
        overlayConfigFor({ layout: 'two_horizontal' }),
        ctx,
      );

      // Backfill is gated on layout === 'single'; a 2-up layout never triggers it.
      expect(detailCalls(getJson)).toEqual([]);
      expect(result.images).toHaveLength(2);
      expect(result.images.every((img) => img.captureDate === undefined)).toBe(true);
      expect(result.images.every((img) => img.location === undefined)).toBe(true);
    });
  });

  // Property 7: Overlay never shows invalid data.
  // For ANY combination of exif fields (present/absent/empty), the assembled
  // overlay metadata never yields an "Invalid Date" and never yields a
  // location with a dangling/leading/duplicated separator:
  //   - captureDate is either undefined or a parseable date string equal to the
  //     asset's dateTimeOriginal (never a fabricated/empty date).
  //   - location is either undefined or a non-empty ", "-joined string with no
  //     empty segments (no leading/trailing/double separators).
  // Exercised both on assembleLocation directly and end-to-end through fetch()
  // (with backfill on the single layout).
  // **Validates: Requirements 6.4, 6.5, 6.6, 6.7**
  describe('Property 7: overlay never shows invalid data', () => {
    const baseUrl = 'http://immich.local:2283';
    const apiKey = 'prop7-key';

    // A location-component generator: sometimes absent (undefined), sometimes
    // empty/whitespace, sometimes a real value — so we cover every mix. Real
    // values exclude the ", " join separator (city/state/country names never
    // embed it) so the separator invariants below are meaningful.
    const componentArb = fc.oneof(
      fc.constant(undefined),
      fc.constant(''),
      fc.constant('   '),
      fc
        .string({ minLength: 1 })
        .map((s) => s.replace(/,/g, '').trim())
        .filter((s) => s.length > 0),
    );

    // A dateTimeOriginal generator: absent (like real Immich responses that
    // omit the field) or a valid ISO string. Immich never returns an empty
    // date string, so we don't fabricate one.
    const dateArb = fc.oneof(
      fc.constant(undefined),
      fc
        .date({
          min: new Date('1990-01-01'),
          max: new Date('2035-12-31'),
          noInvalidDate: true,
        })
        .map((d) => d.toISOString()),
    );

    // Asserts the invariants Property 7 requires of the assembled location.
    function assertValidLocation(location: string | undefined): void {
      if (location === undefined) {
        return; // Absent location is valid (rendered as nothing).
      }
      // Never an empty string.
      expect(location.length).toBeGreaterThan(0);
      // No leading/trailing separator and no doubled separator: every ", "
      // separated segment is non-empty.
      const segments = location.split(', ');
      expect(segments.every((seg) => seg.trim().length > 0)).toBe(true);
      expect(location.startsWith(', ')).toBe(false);
      expect(location.endsWith(', ')).toBe(false);
      expect(location.includes(', , ')).toBe(false);
    }

    it('assembleLocation never yields an empty or dangling-separator location', () => {
      fc.assert(
        fc.property(componentArb, componentArb, componentArb, (city, state, country) => {
          const location = assembleLocation({ city, state, country });

          assertValidLocation(location);

          // When at least one real component exists, the location is defined
          // and contains exactly the trimmed non-empty components joined once.
          const real = [city, state, country].filter(
            (c): c is string => Boolean(c && c.trim()),
          );
          if (real.length === 0) {
            expect(location).toBeUndefined();
          } else {
            expect(location).toBe(real.join(', '));
          }
        }),
      );
    });

    it('fetch() assembles captureDate/location that are never invalid across arbitrary exif', async () => {
      await fc.assert(
        fc.asyncProperty(
          dateArb,
          componentArb,
          componentArb,
          componentArb,
          async (dateTimeOriginal, city, state, country) => {
            // Build the exifInfo, including only the sides the generator set so
            // absent stays absent (not an explicit undefined) — mirrors real
            // Immich responses.
            const exifInfo: Record<string, unknown> = {};
            if (dateTimeOriginal !== undefined) exifInfo.dateTimeOriginal = dateTimeOriginal;
            if (city !== undefined) exifInfo.city = city;
            if (state !== undefined) exifInfo.state = state;
            if (country !== undefined) exifInfo.country = country;

            const asset = { id: 'asset-1', type: 'IMAGE', exifInfo };

            const getJson = vi.fn().mockImplementation(async (url: string) => {
              // Backfill detail path returns the same asset (already carries
              // whatever exif the generator produced), so backfill is a no-op
              // for populated exif and harmless otherwise.
              if (/\/api\/assets\/[^/]+$/.test(url)) {
                return asset;
              }
              return [{ id: 'memory-1', assets: [asset] }];
            });
            const client = createMockClient({ getJson });

            const config: ImmichConfig = {
              serverUrl: baseUrl,
              apiKey,
              source: 'memories',
              layout: 'single',
              showOverlay: true,
            };

            const provider = createImmichProvider(client);
            const result = await provider.fetch(config, ctx);
            const image = result.images[0]!;

            // captureDate: undefined when no date was present; otherwise a
            // parseable, non-"Invalid Date" value equal to the source
            // dateTimeOriginal (never fabricated).
            if (dateTimeOriginal === undefined) {
              expect(image.captureDate).toBeUndefined();
            } else {
              expect(image.captureDate).toBe(dateTimeOriginal);
              expect(Number.isNaN(new Date(image.captureDate!).getTime())).toBe(false);
            }

            // location: undefined or a well-formed joined string.
            assertValidLocation(image.location);
          },
        ),
      );
    });
  });
});
