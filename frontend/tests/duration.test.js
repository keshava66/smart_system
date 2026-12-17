import { describe, expect, it } from 'vitest';
import { durationParts, fmtDuration } from '../src/utils/duration';

describe('fmtDuration', () => {
  it('picks the unit that fits', () => {
    expect(fmtDuration(0)).toBe('0 ms');
    expect(fmtDuration(0.4)).toBe('<1 ms');
    expect(fmtDuration(142)).toBe('142 ms');
    expect(fmtDuration(999.6)).toBe('1.0 s');
    expect(fmtDuration(1400)).toBe('1.4 s');
    expect(fmtDuration(12345)).toBe('12 s');
    expect(fmtDuration(59960)).toBe('1m 00s');
    expect(fmtDuration(125000)).toBe('2m 05s');
    expect(fmtDuration(7500000)).toBe('2h 05m');
    expect(fmtDuration(100 * 3600000)).toBe('4d 4h');
  });

  it('shows a dash for nothing, and keeps the sign', () => {
    expect(fmtDuration(null)).toBe('–');
    expect(fmtDuration(undefined, '-')).toBe('-');
    expect(fmtDuration('abc')).toBe('–');
    expect(fmtDuration(-1500)).toBe('-1.5 s');
  });
});

describe('durationParts', () => {
  it('gives one number and its unit for counting up', () => {
    expect(durationParts(140)).toEqual({ n: 140, unit: 'ms', dec: 0 });
    expect(durationParts(1400)).toEqual({ n: 1.4, unit: 's', dec: 1 });
    expect(durationParts(45000)).toEqual({ n: 45, unit: 's', dec: 0 });
    expect(durationParts(150000)).toEqual({ n: 2.5, unit: 'min', dec: 1 });
    expect(durationParts(5400000)).toEqual({ n: 1.5, unit: 'h', dec: 1 });
    expect(durationParts(null)).toBeNull();
  });
});
