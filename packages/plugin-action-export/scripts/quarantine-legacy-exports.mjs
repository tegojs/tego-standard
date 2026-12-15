import { lstat, mkdir, readdir, realpath, rename } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Both historical worker naming formats. Default operation only lists candidates for review.
const LEGACY_NAME = /^[A-Za-z0-9._-]+_\d{12}(?:_[a-f0-9]{8})?\.xlsx$/;

export async function quarantineLegacyExports(runtimeHome, apply = false) {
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
          await lstat(target);
          throw new Error(`Quarantine target already exists: ${target}`);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        await rename(source, target);
      }
      moved.push({ source, target });
    }
  }
  await inspect(sourceRoot);
  return moved;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const position = args.indexOf('--runtime-home');
  if (
    position < 0 ||
    !args[position + 1] ||
    args.some((arg, index) => index !== position + 1 && !['--runtime-home', '--apply'].includes(arg))
  ) {
    throw new Error('Usage: node quarantine-legacy-exports.mjs --runtime-home <directory> [--apply]');
  }
  const result = await quarantineLegacyExports(path.resolve(args[position + 1]), args.includes('--apply'));
  console.log(JSON.stringify({ applied: args.includes('--apply'), candidates: result }, null, 2));
}
