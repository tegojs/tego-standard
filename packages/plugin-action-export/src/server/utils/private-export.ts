import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Context, Repository } from '@tego/server';

import { buildExportDownloadName, buildWorkerExportSavePath, getExportTenantId, sanitizeExportSegment } from '.';
import { exportDataHash } from './export-data-digest';
import { iterateExportRows } from './export-query-execution';
import { serializeExportQueryOptions } from './export-query-options';

export { exportDataHash } from './export-data-digest';

const DOWNLOAD_TTL = 15 * 60 * 1000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

interface ExportManifest {
  version: 1;
  id: string;
  fileName: string;
  downloadName: string;
  ownerId: string;
  tenantId: string | null;
  role: string;
  resourceName: string;
  dataSource: string;
  resourceOf: unknown;
  requestHash: string;
  expiresAt: number;
}

function hash(value: unknown): string {
  function ordered(input: any): any {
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

function identity(ctx: Context) {
  const userId = ctx.state.currentUser?.id;
  if (userId == null) ctx.throw(401);
  const tenantId = getExportTenantId(ctx);
  return {
    ownerId: String(userId),
    tenantId: tenantId == null ? null : String(tenantId),
    role: String(ctx.state.currentRole ?? ''),
  };
}

export function privateExportRoot(runtimeHome: string, appName: string) {
  const application = `${sanitizeExportSegment(appName)}-${hash(appName).slice(0, 16)}`;
  return path.resolve(runtimeHome, 'storage', 'private-exports', application);
}

function manifestPath(root: string, id: string) {
  if (!UUID.test(id)) throw new TypeError('Invalid export download ID');
  return path.join(root, 'manifests', `${id}.json`);
}

function artifactPath(root: string, manifest: ExportManifest) {
  if (
    !manifest.fileName ||
    path.basename(manifest.fileName) !== manifest.fileName ||
    !manifest.fileName.endsWith('.xlsx')
  ) {
    throw new TypeError('Invalid export file');
  }
  return path.join(buildWorkerExportSavePath(root, manifest.tenantId), manifest.fileName);
}

/** Removes only expired artifacts owned by this export store; uploads is never used. */
export async function cleanupPrivateExports(root: string, now = Date.now()) {
  let files: string[];
  try {
    files = await readdir(path.join(root, 'manifests'));
  } catch (error) {
    if (error.code === 'ENOENT') files = [];
    else throw error;
  }
  const retained = new Set<string>();
  const expired: Array<{ location: string; artifact: string }> = [];
  for (const file of files) {
    const id = file.replace(/\.json$/, '');
    if (!UUID.test(id)) continue;
    const location = manifestPath(root, id);
    try {
      const manifest = JSON.parse(await readFile(location, 'utf8')) as ExportManifest;
      if (manifest.version !== 1 || manifest.id !== id || !Number.isFinite(manifest.expiresAt)) {
        throw new TypeError('Invalid export manifest');
      }
      const artifact = artifactPath(root, manifest);
      if (manifest.expiresAt > now) {
        retained.add(artifact);
        retained.add(artifact + '.digest');
      } else expired.push({ location, artifact });
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      // A broken manifest must not block other tenants' downloads or cleanup.
      if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
      await rename(location, location + '.invalid').catch((failure) => {
        if (failure.code !== 'ENOENT') throw failure;
      });
    }
  }
  for (const { location, artifact } of expired) {
    if (!retained.has(artifact)) {
      await rm(artifact, { force: true });
      await rm(artifact + '.digest', { force: true });
    }
    await rm(location, { force: true });
  }
  // A terminated worker may have written a file before its manifest was created.
  async function removeOrphans(directory: string, depth = 0) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory() && entry.name !== 'manifests' && depth < 2) {
        await removeOrphans(file, depth + 1);
      } else if (entry.isFile() && /_[a-f0-9]{8}\.xlsx(?:\.digest)?$/.test(entry.name)) {
        try {
          if (!retained.has(file) && (await lstat(file)).mtimeMs + DOWNLOAD_TTL < now) {
            await rm(file, { force: true });
          }
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
    }
  }
  await removeOrphans(root);
}

export function exportRequestHash(ctx: Context, options: Record<string, any>, columns: unknown) {
  const serialized = serializeExportQueryOptions(options);
  return hash({
    options: { ...options, context: undefined, ...serialized, include: serialized.include ?? [] },
    columns,
    permission: ctx.permission?.can?.params,
    descendants: ctx.state.currentTenantDescendantIds,
    legacyTenants: ctx.state.currentLegacyDataTenantIds,
  });
}

export async function createPrivateExport(
  ctx: Context,
  root: string,
  fileName: string,
  options: Record<string, any>,
  columns: unknown,
  title?: string,
) {
  const current = identity(ctx);
  const manifest: ExportManifest = {
    version: 1,
    id: randomUUID(),
    fileName,
    downloadName: `${buildExportDownloadName(title, current.tenantId)}.xlsx`,
    ...current,
    resourceName: ctx.action.resourceName,
    dataSource: ctx.dataSource?.name || 'main',
    resourceOf: ctx.action.resourceOf ?? null,
    requestHash: exportRequestHash(ctx, options, columns),
    expiresAt: Date.now() + DOWNLOAD_TTL,
  };
  artifactPath(root, manifest);
  await mkdir(path.join(root, 'manifests'), { recursive: true, mode: 0o700 });
  const location = manifestPath(root, manifest.id);
  const temporary = location + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
    await rename(temporary, location);
  } finally {
    await rm(temporary, { force: true });
  }
  await cleanupPrivateExports(root);
  return { downloadId: manifest.id, expiresAt: manifest.expiresAt };
}

/** Called only after the original resource's export ACL and tenant middleware have run again. */
export async function downloadPrivateExport(
  ctx: Context,
  root: string,
  id: unknown,
  repository: Repository,
  options: Record<string, any>,
  columns: unknown,
) {
  const current = identity(ctx);
  if (typeof id !== 'string' || !UUID.test(id)) ctx.throw(404);
  let manifest: ExportManifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath(root, id as string), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') ctx.throw(404);
    throw error;
  }
  if (manifest.version !== 1 || manifest.id !== id) ctx.throw(404);
  if (manifest.expiresAt <= Date.now()) {
    await cleanupPrivateExports(root);
    ctx.throw(410);
  }
  if (
    manifest.ownerId !== current.ownerId ||
    manifest.tenantId !== current.tenantId ||
    manifest.role !== current.role ||
    manifest.resourceName !== ctx.action.resourceName ||
    manifest.dataSource !== (ctx.dataSource?.name || 'main') ||
    String(manifest.resourceOf) !== String(ctx.action.resourceOf ?? null)
  )
    ctx.throw(404);
  if (manifest.requestHash !== exportRequestHash(ctx, options, columns)) ctx.throw(409);

  // Revalidate the exact authorized projection before releasing a persisted snapshot.
  const file = artifactPath(root, manifest);
  try {
    const snapshotHash = await readFile(`${file}.digest`, 'utf8');
    if (snapshotHash !== (await exportDataHash(iterateExportRows(repository, options)))) ctx.throw(409);
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink()) ctx.throw(404);
    ctx.body = await readFile(file);
  } catch (error) {
    if (error.code === 'ENOENT') ctx.throw(404);
    throw error;
  }
  ctx.set({
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(manifest.downloadName)}`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
}

/** Records the rows actually rendered by the worker, not a later read in the request process. */
export async function writeExportDigest(file: string, rows: any[]) {
  await writeFile(`${file}.digest`, await exportDataHash(rows), { mode: 0o600, flag: 'wx' });
}
