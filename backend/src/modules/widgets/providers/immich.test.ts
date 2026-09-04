import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import fc from 'fast-check';
import { existsSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import path from 'node:path';
import {
  createImmichProvider,
  resolveConnection,
  selectCandidates,
  type ImmichConfig,
  type ImmichConnection,
  type ImmichHttpClient,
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

      const provider = createImmichProvider(mockClient);
      const result = await provider.fetch(memoriesConfig, ctx);

      // Verify the correct API call was made
      expect(mockClient.getJson).toHaveBeenCalledWith(
        'http://immich.local:2283/api/memories',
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

    it('throws when no memories are available', async () => {
      const mockClient = createMockClient({
        getJson: vi.fn().mockResolvedValue([]),
      });

      const provider = createImmichProvider(mockClient);

      await expect(provider.fetch(memoriesConfig, ctx)).rejects.toThrow(
        'no suitable image found (source: memories)',
      );
    });

    it('throws when memories have no image assets', async () => {
      const mockClient = createMockClient({
        getJson: vi.fn().mockResolvedValue([
          {
            id: 'memory-1',
            assets: [{ id: 'video-1', type: 'VIDEO' }],
          },
        ]),
      });

      const provider = createImmichProvider(mockClient);

      await expect(provider.fetch(memoriesConfig, ctx)).rejects.toThrow(
        'no suitable image found',
      );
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

      await selectCandidates(connection, config, mockClient);

      // Memories uses GET /api/memories; the search endpoint (the only carrier
      // of takenAfter/takenBefore) is never touched.
      expect(getJson).toHaveBeenCalledWith(
        'http://immich.local:2283/api/memories',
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
          .date({ min: new Date('2000-01-01'), max: new Date('2035-12-31') })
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
});
