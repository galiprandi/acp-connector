import { describe, expect, it } from 'vitest';
import { routeTargets } from '../src/routing.js';

function target(platform: string, ids: Array<string | number>) {
  const set = new Set(ids);
  return {
    platform,
    ownsChat: (chatId: string | number) => set.has(chatId),
  };
}

describe('routeTargets', () => {
  const tg = target('telegram', [111, 222]);
  const dc = target('discord', ['8080777888999000']);

  it('routes to the platform given explicitly', () => {
    expect(routeTargets([tg, dc], 111, 'telegram')).toEqual([tg]);
    expect(routeTargets([tg, dc], 'x', 'discord')).toEqual([dc]);
  });

  it('infers the platform by allowlist containment when none is given', () => {
    expect(routeTargets([tg, dc], 111)).toEqual([tg]);
    expect(routeTargets([tg, dc], '8080777888999000')).toEqual([dc]);
  });

  it('never broadcasts to every platform', () => {
    const out = routeTargets([tg, dc], 111);
    expect(out).toHaveLength(1);
  });

  it('falls back to the first target when nothing matches', () => {
    expect(routeTargets([tg, dc], 999999)).toEqual([tg]);
    expect(routeTargets([dc, tg], 999999)).toEqual([dc]);
  });

  it('returns empty when there are no targets', () => {
    expect(routeTargets([], 111)).toEqual([]);
  });

  it('ignores unknown explicit platforms (falls back to inference)', () => {
    // A stale platform (bot removed) must not blackhole the delivery —
    // inference by chatId still applies, then the first-target fallback.
    expect(routeTargets([tg, dc], 111, 'slack')).toEqual([tg]);
  });
});
