import { performance } from 'node:perf_hooks';

import { describe, expect, it } from 'vitest';

import { exportDataHash } from '../utils/private-export';

describe('export digest event loop responsiveness', () => {
  it('yields to unrelated requests while hashing 50,000 rows of 2 KiB each', async () => {
    class Row {
      constructor(private id: number) {}
      toJSON() {
        return { id: this.id, value: 'x'.repeat(2048) };
      }
    }
    const rows = Array.from({ length: 50_000 }, (_, id) => new Row(id));
    let ticks = 0;
    let largestPause = 0;
    let lastTick = performance.now();
    const heartbeat = setInterval(() => {
      const now = performance.now();
      largestPause = Math.max(largestPause, now - lastTick);
      lastTick = now;
      ticks++;
    }, 1);
    const started = performance.now();
    try {
      const digest = await exportDataHash(rows);
      largestPause = Math.max(largestPause, performance.now() - lastTick);
      console.info('export-digest-benchmark', {
        rows: rows.length,
        bytesPerRow: 2048,
        elapsedMs: Math.round(performance.now() - started),
        largestPauseMs: Math.round(largestPause),
        ticks,
      });
      expect(digest).toMatch(/^[a-f0-9]{64}$/);
      expect(ticks).toBeGreaterThan(2);
      expect(largestPause).toBeLessThan(150);
    } finally {
      clearInterval(heartbeat);
    }
  });
});
