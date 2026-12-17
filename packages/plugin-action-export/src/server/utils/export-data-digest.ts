import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';

interface DigestModel {
  associations?: Record<string, { target: DigestModel }>;
}

interface DigestRow {
  toJSON(): Record<string, unknown>;
  constructor: Function;
}

function hash(value: unknown): string {
  function ordered(input: unknown): unknown {
    if (input instanceof Date) return input.toISOString();
    if (Buffer.isBuffer(input)) return input.toString('base64');
    if (Array.isArray(input)) return input.map(ordered);
    if (input && typeof input === 'object') {
      return Object.fromEntries(
        Object.keys(input)
          .sort()
          .map((key) => [key, ordered(input[key])]),
      );
    }
    return input;
  }
  return createHash('sha256')
    .update(JSON.stringify(ordered(value)))
    .digest('hex');
}

function normalizeRecord(record: Record<string, unknown>, model: DigestModel): Record<string, unknown> {
  const normalized = { ...record };
  for (const [name, association] of Object.entries(model?.associations || {})) {
    const value = record[name];
    if (Array.isArray(value)) {
      normalized[name] = value
        .map((child) => normalizeRecord(child, association.target))
        .sort((a, b) => hash(a).localeCompare(hash(b)));
    } else if (value && typeof value === 'object') {
      normalized[name] = normalizeRecord(value as Record<string, unknown>, association.target);
    }
  }
  return normalized;
}

/** Retains only fixed-size row hashes and yields between bounded CPU batches. Compatible with existing digests. */
export async function exportDataHash(rows: Iterable<DigestRow> | AsyncIterable<DigestRow>): Promise<string> {
  const buckets: string[][] = Array.from({ length: 256 }, () => []);
  let deadline = performance.now() + 8;
  for await (const row of rows) {
    const digest = hash(normalizeRecord(row.toJSON(), row.constructor as DigestModel));
    buckets[parseInt(digest.slice(0, 2), 16)].push(digest);
    if (performance.now() >= deadline) {
      await setImmediate();
      deadline = performance.now() + 8;
    }
  }

  // Prefix buckets produce the same ordering as sorting all row digests, without a long global sort/stringify.
  const result = createHash('sha256');
  result.update('[');
  let separator = '';
  for (const bucket of buckets) {
    bucket.sort();
    for (const digest of bucket) {
      result.update(`${separator}"${digest}"`);
      separator = ',';
    }
    await setImmediate();
  }
  result.update(']');
  return result.digest('hex');
}
