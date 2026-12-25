import { describe, expect, it } from 'vitest';
import { formatRelativeTime } from '../format';

describe('formatRelativeTime', () => {
  it('formats timestamps deterministically against an explicit reference time', () => {
    const base = 1_760_000_000_000;
    expect(formatRelativeTime(undefined, base)).toBe('Never');
    expect(formatRelativeTime(base - 30_000, base)).toBe('Just now');
    expect(formatRelativeTime(base - 60_000, base)).toBe('1m ago');
    expect(formatRelativeTime(base - 11 * 60_000, base)).toBe('11m ago');
    expect(formatRelativeTime(base - 2 * 60 * 60_000, base)).toBe('2h ago');
    expect(formatRelativeTime(base - 24 * 60 * 60_000, base)).toBe('Yesterday');
    expect(formatRelativeTime(base - 3 * 24 * 60 * 60_000, base)).toBe('3d ago');
  });
});
