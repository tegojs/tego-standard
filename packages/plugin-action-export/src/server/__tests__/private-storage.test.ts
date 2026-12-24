import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { quarantineLegacyExports } from '../../../scripts/quarantine-legacy-exports.mjs';
import { cleanupPrivateExports, createPrivateExport, exportDataHash, privateExportRoot } from '../utils/private-export';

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
    const applied = await quarantineLegacyExports(
      runtime,
      true,
      preview.filter((entry) => entry.source === legacy),
    );
    expect(applied).toHaveLength(1);
    expect(readFileSync(older, 'utf8')).toBe('old snapshot');
    expect(() => readFileSync(legacy)).toThrow();
    expect(readFileSync(ordinary, 'utf8')).toBe('attachment');
    expect(readFileSync(preview.find((entry) => entry.source === legacy)!.target, 'utf8')).toBe('snapshot');
  });

  it('resumes a verified private copy and continues the remaining reviewed candidates', async () => {
    const runtime = runtimeFolder();
    const uploads = path.join(runtime, 'storage', 'uploads');
    mkdirSync(uploads, { recursive: true });
    const first = path.join(uploads, 'Export_202612151723_65bf3b31.xlsx');
    const second = path.join(uploads, 'Export_202612151724_65bf3b32.xlsx');
    writeFileSync(first, 'reviewed bytes');
    writeFileSync(second, 'second export');
    const preview = await quarantineLegacyExports(runtime);
    const interrupted = preview.find((entry) => entry.source === first)!;
    mkdirSync(path.dirname(interrupted.target), { recursive: true });
    writeFileSync(interrupted.target, 'reviewed bytes');
    expect(await quarantineLegacyExports(runtime, true, preview)).toHaveLength(2);
    expect(() => readFileSync(first)).toThrow();
    expect(() => readFileSync(second)).toThrow();
    expect(readFileSync(interrupted.target, 'utf8')).toBe('reviewed bytes');
  });

  it('preserves the public source when an existing private copy differs', async () => {
    const runtime = runtimeFolder();
    const uploads = path.join(runtime, 'storage', 'uploads');
    mkdirSync(uploads, { recursive: true });
    const source = path.join(uploads, 'Export_202612151723_65bf3b31.xlsx');
    writeFileSync(source, 'reviewed bytes');
    const preview = await quarantineLegacyExports(runtime);
    mkdirSync(path.dirname(preview[0].target), { recursive: true });
    writeFileSync(preview[0].target, 'incomplete copy');
    await expect(quarantineLegacyExports(runtime, true, preview)).rejects.toThrow(/does not match/);
    expect(readFileSync(source, 'utf8')).toBe('reviewed bytes');
    expect(readFileSync(preview[0].target, 'utf8')).toBe('incomplete copy');
  });

  it.skipIf(statSync(tmpdir()).dev === statSync(process.cwd()).dev)(
    'quarantines a reviewed file across real filesystem volumes',
    async () => {
      const runtime = runtimeFolder();
      const uploadVolume = mkdtempSync(path.join(process.cwd(), 'storage', 'quarantine-volume-test-'));
      roots.push(uploadVolume);
      mkdirSync(path.join(runtime, 'storage'), { recursive: true });
      symlinkSync(uploadVolume, path.join(runtime, 'storage', 'uploads'), 'junction');
      const source = path.join(uploadVolume, 'Export_202612151723_65bf3b31.xlsx');
      writeFileSync(source, 'cross-volume bytes');
      const preview = await quarantineLegacyExports(runtime);
      const moved = await quarantineLegacyExports(runtime, true, preview);
      expect(moved).toHaveLength(1);
      expect(readFileSync(moved[0].target, 'utf8')).toBe('cross-volume bytes');
      expect(() => readFileSync(source)).toThrow();
    },
  );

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

  it('retains old artifacts referenced by live manifests and isolates corrupt manifests', async () => {
    const runtime = runtimeFolder();
    const privateRoot = privateExportRoot(runtime, 'main');
    const manifests = path.join(privateRoot, 'manifests');
    mkdirSync(manifests, { recursive: true });
    const id = '00000000-0000-4000-8000-000000000001';
    const broken = '00000000-0000-4000-8000-000000000002';
    const fileName = 'Export_202612151723_65bf3b31.xlsx';
    const artifact = path.join(privateRoot, fileName);
    writeFileSync(artifact, 'active');
    writeFileSync(artifact + '.digest', 'digest');
    utimesSync(artifact, new Date(0), new Date(0));
    utimesSync(artifact + '.digest', new Date(0), new Date(0));
    writeFileSync(
      path.join(manifests, id + '.json'),
      JSON.stringify({ version: 1, id, fileName, tenantId: null, expiresAt: Date.now() + 60000 }),
    );
    writeFileSync(path.join(manifests, broken + '.json'), '{');
    await cleanupPrivateExports(privateRoot);
    expect(readFileSync(artifact, 'utf8')).toBe('active');
    expect(readFileSync(artifact + '.digest', 'utf8')).toBe('digest');
    expect(readFileSync(path.join(manifests, broken + '.json.invalid'), 'utf8')).toBe('{');
    writeFileSync(path.join(manifests, broken + '.json'), '{');
    const published = await createPrivateExport(
      {
        state: { currentUser: { id: 12 } },
        action: { resourceName: 'records' },
      } as any,
      privateRoot,
      fileName,
      {},
      [],
    );
    expect(JSON.parse(readFileSync(path.join(manifests, published.downloadId + '.json'), 'utf8')).fileName).toBe(
      fileName,
    );
    expect(readdirSync(manifests).some((file) => file.endsWith('.tmp'))).toBe(false);
    expect(readFileSync(artifact, 'utf8')).toBe('active');
    await cleanupPrivateExports(privateRoot, Date.now() + 20 * 60000);
    expect(() => readFileSync(artifact)).toThrow();
  });

  it('ignores root and association ordering while preserving JSON array values and queried fields', async () => {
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
    expect(await exportDataHash([first, second])).toBe(await exportDataHash([second, reordered]));
    // Generated by the previous synchronous implementation; existing artifacts remain downloadable.
    expect(await exportDataHash([first, second])).toBe(
      '47b6ef839446dbe91469624e130be811bcc0827b78cf4e4dda726a24875ca9fb',
    );
    expect(await exportDataHash([first])).not.toBe(
      await exportDataHash([new Record({ ...(first.toJSON() as object), hidden: 'changed' })]),
    );
    expect(await exportDataHash([first])).not.toBe(
      await exportDataHash([new Record({ ...(first.toJSON() as object), json: ['second', 'first'] })]),
    );
  });
});
