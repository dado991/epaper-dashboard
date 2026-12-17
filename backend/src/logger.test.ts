import { describe, expect, it } from 'vitest';
import { redactUrl, serializeRequest } from './logger.js';

describe('redactUrl', () => {
  it('returns URLs without a query string unchanged', () => {
    expect(redactUrl('/image')).toBe('/image');
    expect(redactUrl('/api/widgets/3/edit')).toBe('/api/widgets/3/edit');
  });

  it('redacts the device token and keeps the parameter name', () => {
    expect(redactUrl('/image?device_token=abc123')).toBe('/image?device_token=[redacted]');
  });

  it('redacts a URL passed as a parameter (it may embed a key)', () => {
    const target = encodeURIComponent('https://img.example/a.png?key=SECRET');
    expect(redactUrl(`/api/widgets/test-url?url=${target}`)).toBe(
      '/api/widgets/test-url?url=[redacted]',
    );
  });

  it.each(['apiKey', 'token', 'config'])('redacts the %s parameter', (name) => {
    expect(redactUrl(`/x?${name}=secret-value`)).toBe(`/x?${name}=[redacted]`);
  });

  it('matches parameter names case-insensitively', () => {
    expect(redactUrl('/x?APIKEY=s1&Device_Token=s2')).toBe(
      '/x?APIKEY=[redacted]&Device_Token=[redacted]',
    );
  });

  it('keeps harmless parameters and redacts only the sensitive ones', () => {
    expect(redactUrl('/x?w=800&device_token=abc&h=480&page=1')).toBe(
      '/x?w=800&device_token=[redacted]&h=480&page=1',
    );
  });

  it('redacts a percent-encoded widget config blob', () => {
    const config = encodeURIComponent(JSON.stringify({ apiKey: 'SECRET', holdings: [] }));
    const out = redactUrl(`/internal/widget-preview/10?config=${config}&w=400&h=300`);
    expect(out).toBe('/internal/widget-preview/10?config=[redacted]&w=400&h=300');
    expect(out).not.toContain('SECRET');
  });

  it('redacts a percent-encoded parameter name', () => {
    expect(redactUrl('/x?device%5Ftoken=abc')).toBe('/x?device%5Ftoken=[redacted]');
  });

  it('leaves parameters without a value and keeps a fragment', () => {
    expect(redactUrl('/x?flag&token=abc#top')).toBe('/x?flag&token=[redacted]#top');
  });

  it('redacts the value even when it is empty', () => {
    expect(redactUrl('/x?token=')).toBe('/x?token=[redacted]');
  });
});

describe('serializeRequest', () => {
  it('keeps the usual fields and redacts the URL', () => {
    const out = serializeRequest({
      method: 'GET',
      url: '/image?device_token=abc',
      host: 'localhost:8081',
      remoteAddress: '172.18.0.1',
      remotePort: 4242,
    });
    expect(out).toEqual({
      method: 'GET',
      url: '/image?device_token=[redacted]',
      host: 'localhost:8081',
      remoteAddress: '172.18.0.1',
      remotePort: 4242,
    });
  });

  it('falls back to Fastify request fields (hostname, ip, socket)', () => {
    const out = serializeRequest({
      method: 'POST',
      url: '/api/x',
      hostname: 'example.test',
      ip: '10.0.0.5',
      socket: { remotePort: 99 },
    });
    expect(out).toEqual({
      method: 'POST',
      url: '/api/x',
      host: 'example.test',
      remoteAddress: '10.0.0.5',
      remotePort: 99,
    });
  });
});
