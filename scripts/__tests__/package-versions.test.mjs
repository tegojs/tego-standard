import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const updateScript = fileURLToPath(new URL('../update-package-versions.mjs', import.meta.url));

for (const version of ['1.6.72', '1.6.73-alpha.1']) {
  test(`keeps Hera fixed while releasing application version ${version}`, () => {
    const root = mkdtempSync(join(tmpdir(), 'tego-package-versions-'));
    const fixturePackages = [
      ['package.json', { name: 'tachybase', version: '1.6.71' }],
      ['packages/module-hera/package.json', { name: '@tachybase/module-hera', version: '1.6.71' }],
      ['packages/module-web/package.json', { name: '@tachybase/module-web', version: '1.6.71' }],
      ['apps/web/package.json', { name: '@tego/web', version: '1.6.71' }],
      ['node_modules/demo/package.json', { name: 'demo', version: '0.0.1' }],
    ];
    try {
      for (const [file, json] of fixturePackages) {
        const path = join(root, file);
        mkdirSync(join(path, '..'), { recursive: true });
        writeFileSync(path, JSON.stringify(json));
      }
      execFileSync(process.execPath, [updateScript, version], { cwd: root, stdio: 'pipe' });
      const readVersion = (file) => JSON.parse(readFileSync(join(root, file), 'utf8')).version;
      assert.equal(readVersion('packages/module-hera/package.json'), '2.6.7');
      assert.equal(readVersion('package.json'), version);
      assert.equal(readVersion('packages/module-web/package.json'), version);
      assert.equal(readVersion('apps/web/package.json'), version);
      assert.equal(readVersion('node_modules/demo/package.json'), '0.0.1');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
