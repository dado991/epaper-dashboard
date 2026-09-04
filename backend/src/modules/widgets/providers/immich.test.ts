import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { createImmichProvider, type ImmichConfig, type ImmichHttpClient } from './immich.js';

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
      getBinary: vi.fn().mockResolvedValue({
        data: Buffer.from('fake-image-data'),
        contentType: 'image/jpeg',
      }),
      ...overrides,
    };
  }

  describe('memories source', () => {
    const memoriesConfig: ImmichConfig = {
      immichUrl: 'http://immich.local:2283',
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
      expect(result.assetId).toBe('asset-abc');
      expect(result.localPath).toContain('asset-abc.jpg');
      expect(result.mimeType).toBe('image/jpeg');
      expect(result.width).toBe(1920);
      expect(result.height).toBe(1080);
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
      expect(['asset-1', 'asset-2', 'asset-3']).toContain(result.assetId);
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
      immichUrl: 'http://immich.local:2283',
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

      expect(result.assetId).toBe('asset-from-album');
      expect(result.mimeType).toBe('image/jpeg'); // download returns jpeg
      expect(result.width).toBe(800);
      expect(result.height).toBe(600);
    });

    it('throws when albumId is missing for album source', async () => {
      const badConfig: ImmichConfig = {
        immichUrl: 'http://immich.local:2283',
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

  describe('caching behavior', () => {
    const config: ImmichConfig = {
      immichUrl: 'http://immich.local:2283',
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
      expect(result.assetId).toBe('cached-asset');
      expect(result.localPath).toBe(cachedFile);
      expect(result.mimeType).toBe('image/jpeg');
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
      expect(result.localPath).toContain('new-asset.png');
      expect(existsSync(result.localPath)).toBe(true);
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
          assetId: 'asset-123',
          localPath: '/some/path/asset-123.jpg',
          mimeType: 'image/jpeg',
          width: 800,
          height: 600,
        },
        {
          immichUrl: 'http://immich.local:2283',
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
          assetId: 'asset<"special">',
          localPath: '/path/asset<"special">.jpg',
          mimeType: 'image/jpeg',
        },
        {
          immichUrl: 'http://x',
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

  describe('unknown source', () => {
    it('throws for an unknown source type', async () => {
      const mockClient = createMockClient();
      const provider = createImmichProvider(mockClient);

      const badConfig = {
        immichUrl: 'http://x',
        apiKey: 'k',
        source: 'invalid' as any,
      };

      await expect(provider.fetch(badConfig, ctx)).rejects.toThrow(
        'unknown source "invalid"',
      );
    });
  });
});
