import { describe, expect, it } from 'vitest';
import { computeCountdown, countdownProvider } from './countdown.js';

describe('computeCountdown', () => {
  it('computes days, hours, minutes, seconds for a future date', () => {
    const now = new Date('2025-01-01T00:00:00Z');
    const target = new Date('2025-01-03T04:30:15Z');

    const result = computeCountdown(now, target, 'Test', 'Event passed');

    expect(result.isPast).toBe(false);
    expect(result.days).toBe(2);
    expect(result.hours).toBe(4);
    expect(result.minutes).toBe(30);
    expect(result.seconds).toBe(15);
    expect(result.remainingMs).toBe((2 * 86400 + 4 * 3600 + 30 * 60 + 15) * 1000);
    expect(result.label).toBe('Test');
    expect(result.targetDate).toBe('2025-01-03T04:30:15.000Z');
  });

  it('returns isPast=true and positive breakdown for a past date', () => {
    const now = new Date('2025-06-15T12:00:00Z');
    const target = new Date('2025-06-14T10:00:00Z');

    const result = computeCountdown(now, target, 'Past event', 'Event passed');

    expect(result.isPast).toBe(true);
    expect(result.remainingMs).toBeLessThan(0);
    // 26 hours past → 1 day, 2 hours
    expect(result.days).toBe(1);
    expect(result.hours).toBe(2);
    expect(result.minutes).toBe(0);
    expect(result.seconds).toBe(0);
  });

  it('returns zero breakdown when now equals target', () => {
    const now = new Date('2025-03-20T15:00:00Z');
    const target = new Date('2025-03-20T15:00:00Z');

    const result = computeCountdown(now, target, '', 'Event passed');

    expect(result.isPast).toBe(true); // 0ms remaining is treated as past
    expect(result.remainingMs).toBe(0);
    expect(result.days).toBe(0);
    expect(result.hours).toBe(0);
    expect(result.minutes).toBe(0);
    expect(result.seconds).toBe(0);
  });

  it('handles exactly one second remaining', () => {
    const now = new Date('2025-12-31T23:59:59Z');
    const target = new Date('2026-01-01T00:00:00Z');

    const result = computeCountdown(now, target, 'New Year', 'Event passed');

    expect(result.isPast).toBe(false);
    expect(result.days).toBe(0);
    expect(result.hours).toBe(0);
    expect(result.minutes).toBe(0);
    expect(result.seconds).toBe(1);
    expect(result.remainingMs).toBe(1000);
  });

  it('handles large time differences (years)', () => {
    const now = new Date('2025-01-01T00:00:00Z');
    const target = new Date('2027-01-01T00:00:00Z');

    const result = computeCountdown(now, target, 'Far future', 'Event passed');

    expect(result.isPast).toBe(false);
    // 2 years = 730 or 731 days depending on leap year (2025 is not, 2026 is not → 730 days)
    expect(result.days).toBe(730);
    expect(result.hours).toBe(0);
    expect(result.minutes).toBe(0);
    expect(result.seconds).toBe(0);
  });

  it('handles sub-second differences (rounds down)', () => {
    const now = new Date('2025-06-01T12:00:00.000Z');
    const target = new Date('2025-06-01T12:00:00.999Z');

    const result = computeCountdown(now, target, '', 'Event passed');

    // 999ms < 1 second → all zeros since we floor to seconds
    expect(result.isPast).toBe(false);
    expect(result.remainingMs).toBe(999);
    expect(result.days).toBe(0);
    expect(result.hours).toBe(0);
    expect(result.minutes).toBe(0);
    expect(result.seconds).toBe(0);
  });

  it('handles exactly 24 hours', () => {
    const now = new Date('2025-04-10T08:00:00Z');
    const target = new Date('2025-04-11T08:00:00Z');

    const result = computeCountdown(now, target, '', 'Event passed');

    expect(result.isPast).toBe(false);
    expect(result.days).toBe(1);
    expect(result.hours).toBe(0);
    expect(result.minutes).toBe(0);
    expect(result.seconds).toBe(0);
  });
});

describe('countdownProvider.fetch', () => {
  const ctx = {
    timezone: 'UTC',
    unitSystem: 'metric' as const,
    language: 'en' as const,
    locale: 'en' as const,
  };

  it('rejects an invalid target date', async () => {
    await expect(countdownProvider.fetch({ targetDate: 'not-a-date' }, ctx)).rejects.toThrow(
      'Invalid targetDate',
    );
  });

  it('resolves with a valid countdown for a future date', async () => {
    const futureDate = new Date(Date.now() + 3600_000).toISOString();
    const result = await countdownProvider.fetch({ targetDate: futureDate, label: 'Soon' }, ctx);

    expect(result.isPast).toBe(false);
    expect(result.label).toBe('Soon');
    expect(result.remainingMs).toBeGreaterThan(0);
  });

  it('uses empty label when none provided', async () => {
    const futureDate = new Date(Date.now() + 60_000).toISOString();
    const result = await countdownProvider.fetch({ targetDate: futureDate }, ctx);

    expect(result.label).toBe('');
  });
});
