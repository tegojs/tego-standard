import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Both historical worker naming formats. Default operation only lists candidates for review.
const LEGACY_NAME = /^[A-Za-z0-9._-]+_\d{12}(?:_[a-f0-9]{8})?\.xlsx$/;

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function quarantineLegacyExports(runtimeHome, apply = false, selected) {
  if (apply && !Array.isArray(selected)) throw new Error('Apply requires an explicit reviewed candidate list');
  const uploads = path.resolve(runtimeHome, 'storage', 'uploads');
  const destination = path.resolve(runtimeHome, 'storage', 'private-exports', 'legacy-quarantine');
  const sourceRoot = await realpath(uploads);
  const moved = [];
  async function inspect(directory, depth = 0) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const source = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if ((depth === 0 && entry.name === 'tenants') || depth === 1) await inspect(source, depth + 1);
        continue;
      }
      if (!entry.isFile() || !LEGACY_NAME.test(entry.name)) continue;
      const resolved = await realpath(source);
      const relative = path.relative(sourceRoot, resolved);
      if (relative.startsWith('..') || path.isAbsolute(relative) || !(await lstat(source)).isFile()) {
        throw new Error('Legacy export candidate is outside the uploads directory');
      }
      const target = path.resolve(destination, relative);
      if (!target.startsWith(destination + path.sep) || target.startsWith(sourceRoot + path.sep)) {
        throw new Error('Invalid private quarantine destination');
      }
      const sha256 = await digest(source);
      if (apply && !selected.some((item) => item.source === source && item.target === target && item.sha256 === sha256))
        continue;
      if (apply) {
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        const resolvedTargetRoot = await realpath(destination);
        const resolvedTargetDirectory = await realpath(path.dirname(target));
        const privateRelative = path.relative(resolvedTargetRoot, resolvedTargetDirectory);
        if (resolvedTargetRoot.startsWith(sourceRoot + path.sep) || resolvedTargetRoot === sourceRoot) {
          throw new Error('Quarantine directory must not resolve inside uploads');
        }
        if (privateRelative.startsWith('..') || path.isAbsolute(privateRelative)) {
          throw new Error('Quarantine target must remain inside its private root');
        }
        try {
          const existing = await lstat(target);
          if (!existing.isFile() || existing.isSymbolicLink() || (await digest(target)) !== sha256) {
            throw new Error(`Quarantine target does not match the reviewed file: ${target}`);
          }
          // Resume an interrupted cross-volume copy without overwriting its private copy.
          await chmod(target, 0o600);
          if ((await digest(source)) !== sha256) throw new Error('Legacy export changed during quarantine recovery');
          await unlink(source);
          moved.push({ source, target, sha256 });
          continue;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        try {
          await rename(source, target);
        } catch (error) {
          if (error.code !== 'EXDEV') throw error;
          await copyFile(source, target, constants.COPYFILE_EXCL);
          try {
            await chmod(target, 0o600);
            if ((await digest(target)) !== sha256 || (await digest(source)) !== sha256) {
              throw new Error('Legacy export changed during cross-volume quarantine');
            }
            await unlink(source);
          } catch (failure) {
            await rm(target, { force: true });
            throw failure;
          }
        }
      }
      moved.push({ source, target, sha256 });
    }
  }
  await inspect(sourceRoot);
  if (apply && moved.length !== selected.length) {
    throw new Error(
      'Some selected files were missing, changed, or invalid; inspect both directories before continuing',
    );
  }
  return moved;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const position = args.indexOf('--runtime-home');
  const selection = args.indexOf('--selection');
  const apply = args.includes('--apply');
  const accepted = new Set([
    position,
    position + 1,
    ...(selection < 0 ? [] : [selection, selection + 1]),
    args.indexOf('--apply'),
  ]);
  if (
    position < 0 ||
    !args[position + 1] ||
    args.some((_, index) => !accepted.has(index)) ||
    (apply && (selection < 0 || !args[selection + 1]))
  ) {
    throw new Error(
      'Usage: node quarantine-legacy-exports.mjs --runtime-home <directory> [--apply --selection <reviewed.json>]',
    );
  }
  const selected = selection < 0 ? undefined : JSON.parse(await readFile(args[selection + 1], 'utf8')).candidates;
  const result = await quarantineLegacyExports(path.resolve(args[position + 1]), apply, selected);
  console.log(JSON.stringify({ applied: apply, candidates: result }, null, 2));
}
