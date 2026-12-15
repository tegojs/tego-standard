import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { quarantineLegacyExports } from '../../../scripts/quarantine-legacy-exports.mjs';
import { cleanupPrivateExports, exportDataHash, privateExportRoot } from '../utils/private-export';

const roots: string[] = [];
function runtimeFolder() {
  const folder = mkdtempSync(path.join(tmpdir(), 'tego-export-storage-'));
  roots.push(folder);
  return folder;
}
afterEach(() => roots.splice(0).forEach((folder) => rmSync(folder, { recursive: true, force: true })));

describe('private export storage boundary', () => {
  it('keeps new artifacts outside an unauthenticated uploads static server', async () => {
    const runtime = runtimeFolder();
    const uploads = path.join(runtime, 'storage', 'uploads');
    const privateRoot = privateExportRoot(runtime, 'main');
    mkdirSync(uploads, { recursive: true });
    mkdirSync(privateRoot, { recursive: true });
    writeFileSync(path.join(uploads, 'public.txt'), 'public');
    writeFileSync(path.join(privateRoot, 'private.xlsx'), 'private bytes');
    const proxy = createServer((request, response) => {
      if (!request.url?.startsWith('/storage/uploads/')) {
        response.writeHead(404).end();
        return;
      }
      const relative = decodeURIComponent(request.url.slice('/storage/uploads/'.length));
      const file = path.resolve(uploads, relative);
      if (!file.startsWith(uploads + path.sep)) {
        response.writeHead(404).end();
        return;
      }
      try {
        response.end(readFileSync(file));
      } catch {
        response.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    try {
      const address = proxy.address() as { port: number };
      const url = `http://127.0.0.1:${address.port}`;
      expect((await fetch(`${url}/storage/uploads/public.txt`)).status).toBe(200);
      expect((await fetch(`${url}/storage/uploads/private.xlsx`)).status).toBe(404);
      expect((await fetch(`${url}/storage/private-exports/main/private.xlsx`)).status).toBe(404);
      expect(path.relative(uploads, privateRoot).startsWith('..')).toBe(true);
      expect(privateExportRoot(runtime, 'a/b')).not.toBe(privateExportRoot(runtime, 'a_b'));
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });

  it('quarantines only reviewed legacy worker filenames and leaves ordinary uploads intact', async () => {
    const runtime = runtimeFolder();
    const uploads = path.join(runtime, 'storage', 'uploads');
    const tenant = path.join(uploads, 'tenants', 'tenant-a');
    mkdirSync(tenant, { recursive: true });
    const legacy = path.join(tenant, 'Audit_tenant-a_202612151723_65bf3b31.xlsx');
    const older = path.join(uploads, 'Old_export_202604181340.xlsx');
    const ordinary = path.join(tenant, 'customer-attachment.xlsx');
    writeFileSync(legacy, 'snapshot');
    writeFileSync(older, 'old snapshot');
    writeFileSync(ordinary, 'attachment');
    const preview = await quarantineLegacyExports(runtime);
    expect(preview).toHaveLength(2);
    expect(readFileSync(legacy, 'utf8')).toBe('snapshot');
    const applied = await quarantineLegacyExports(runtime, true);
    expect(applied).toHaveLength(2);
    expect(() => readFileSync(legacy)).toThrow();
    expect(readFileSync(ordinary, 'utf8')).toBe('attachment');
    expect(readFileSync(preview.find((entry) => entry.source === legacy)!.target, 'utf8')).toBe('snapshot');
  });

  it('cleans terminated worker artifacts without a manifest after their retention interval', async () => {
    const runtime = runtimeFolder();
    const privateRoot = privateExportRoot(runtime, 'main');
    mkdirSync(privateRoot, { recursive: true });
    const orphan = path.join(privateRoot, 'Export_202612151723_65bf3b31.xlsx');
    writeFileSync(orphan, 'orphan');
    utimesSync(orphan, new Date(0), new Date(0));
    await cleanupPrivateExports(privateRoot);
    expect(() => readFileSync(orphan)).toThrow();
  });

  it('ignores root and association ordering while preserving JSON array values and queried fields', () => {
    class Record {
      static associations = { tags: { target: { associations: {} } } };
      constructor(private value: unknown) {}
      toJSON() {
        return this.value;
      }
    }
    const first = new Record({ id: 1, tags: [{ id: 3 }, { id: 2 }], json: ['first', 'second'], hidden: 'a' });
    const second = new Record({ id: 2 });
    const reordered = new Record({ hidden: 'a', json: ['first', 'second'], tags: [{ id: 2 }, { id: 3 }], id: 1 });
    expect(exportDataHash([first, second])).toBe(exportDataHash([second, reordered]));
    expect(exportDataHash([first])).not.toBe(
      exportDataHash([new Record({ ...(first.toJSON() as object), hidden: 'changed' })]),
    );
    expect(exportDataHash([first])).not.toBe(
      exportDataHash([new Record({ ...(first.toJSON() as object), json: ['second', 'first'] })]),
    );
  });
});
