// @vitest-environment jsdom
// The numbers behind the run dialog's picture: every table gets a dot, every dot gets a place.
import { describe, expect, it } from 'vitest';
import { clusterSite, clusterSize, crystalSites, dotStatuses, MAX_DOTS, tablesPerDot } from '../src/pages/dqe/crystalField';

const count = (list) => list.reduce((a, s) => ({ ...a, [s]: (a[s] || 0) + 1 }), {});

describe('crystal field', () => {
  it('gives every table a dot until the biggest source has too many', () => {
    expect(tablesPerDot([])).toBe(1);
    expect(tablesPerDot([0, 40, MAX_DOTS])).toBe(1);
    expect(tablesPerDot([40, MAX_DOTS + 1])).toBe(2);
    expect(dotStatuses(1000, null, 3).length).toBe(334);
  });

  it('colors dots by result, best first, scaled when the page holds more or fewer results', () => {
    expect(count(dotStatuses(10, { CRITICAL: 2, PASSED: 8 }))).toEqual({ PASSED: 8, CRITICAL: 2 });
    expect(dotStatuses(3, { CRITICAL: 1, PASSED: 2 })).toEqual(['PASSED', 'PASSED', 'CRITICAL']);
    expect(count(dotStatuses(200, { PASSED: 30, WARNING: 10 }))).toEqual({ PASSED: 150, WARNING: 50 });
    expect(dotStatuses(7, { PASSED: 1, WARNING: 1, ERROR: 1 }).length).toBe(7);
    expect(dotStatuses(2, {})).toEqual(['UNKNOWN', 'UNKNOWN']);
    expect(dotStatuses(0, { PASSED: 4 })).toEqual([]);
    expect(dotStatuses(undefined, undefined)).toEqual([]);
  });

  it('grows a crystal with a place for each table, each one hanging off an earlier one', () => {
    [1, 7, 60, 524, 4 * MAX_DOTS, 90].forEach((n) => {
      const sites = crystalSites(n);
      expect(sites.length).toBe(n);
      expect(new Set(sites.map((s) => `${s.x.toFixed(3)}|${s.y.toFixed(3)}`)).size).toBe(n); // no two share a place
      sites.forEach((s, i) => expect(s.from).toBeLessThan(Math.max(i, 0.5)));
    });
  });

  it('keeps clusters inside their circle and big enough to click', () => {
    for (let i = 0; i < 300; i += 1) { const c = clusterSite(i, 300); expect(Math.hypot(c.x, c.y)).toBeLessThanOrEqual(1); }
    expect(clusterSize(400, 400)).toBe(1);
    expect(clusterSize(100, 400)).toBe(0.5);
    expect(clusterSize(0, 400)).toBe(0.42);
    expect(clusterSize(0, 0)).toBe(0.42);
  });
});
