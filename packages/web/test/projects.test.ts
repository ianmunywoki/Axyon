import { describe, expect, it } from 'vitest';
import { hours, parseHours, PROJECT_RANK, TASK_RANK } from '../lib/projects';

describe('projects: hours as people type and read them', () => {
  it('reads hours above zero, up to 24, with at most two decimals', () => {
    expect(parseHours('1.5')).toBe(1.5);
    expect(parseHours(' 0,25 ')).toBe(0.25);
    expect(parseHours('24')).toBe(24);
    for (const bad of ['0', '-1', '24.01', '1.234', 'two', '']) expect(parseHours(bad)).toBeNull();
  });

  it('writes hours without trailing zeros', () => {
    expect(hours(3)).toBe('3');
    expect(hours(2.25)).toBe('2.25');
    expect(hours(0.1 + 0.2)).toBe('0.3');
  });

  it('sorts statuses by what needs attention first', () => {
    expect(Object.entries(PROJECT_RANK).sort((a, b) => a[1] - b[1]).map(([k]) => k)).toEqual(['active', 'on_hold', 'planned', 'done', 'cancelled']);
    expect(Object.entries(TASK_RANK).sort((a, b) => a[1] - b[1]).map(([k]) => k)).toEqual(['in_progress', 'waiting', 'todo', 'done']);
  });
});
