import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { getPackageVersion } from './package-version-policy.mjs';

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/.test(version || '')) {
  throw new Error('A valid application version is required');
}

const excludedDirectories = new Set(['node_modules', 'dist', '.git', '.codegraph']);
let updated = 0;

function updatePackages(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory() && !excludedDirectories.has(entry.name)) {
      updatePackages(path);
    } else if (entry.isFile() && entry.name === 'package.json') {
      const pkg = JSON.parse(readFileSync(path, 'utf8'));
      const packageVersion = getPackageVersion(pkg.name, version);
      if (pkg.version !== packageVersion) {
        pkg.version = packageVersion;
        writeFileSync(path, JSON.stringify(pkg, null, 2) + '\n');
        updated++;
      }
    }
  }
}

updatePackages(process.cwd());
console.log(`Updated ${updated} package.json files for application version ${version}`);
