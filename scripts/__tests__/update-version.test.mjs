import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const versionScript = new URL('../update-version-with-hash.mjs', import.meta.url);

function generateVersion(version, tag = '') {
  const root = mkdtempSync(join(tmpdir(), 'tego-build-version-'));
  try {
    mkdirSync(join(root, 'scripts'));
    copyFileSync(versionScript, join(root, 'scripts/update-version-with-hash.mjs'));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version }));
    execFileSync(process.execPath, [join(root, 'scripts/update-version-with-hash.mjs')], {
      cwd: root,
      env: {
        ...process.env,
        BUILD_GIT_HASH: 'abcdef0123456789',
        BUILD_GIT_BRANCH: 'feature/version',
        BUILD_GIT_TAG: tag,
        CI_COMMIT_TAG: '',
        GITHUB_REF_TYPE: '',
        BUILD_GIT_REF_TYPE: '',
      },
      stdio: 'pipe',
    });
    return JSON.parse(readFileSync(join(root, '.version.json'), 'utf8'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('preserves the complete prerelease and build metadata on a release tag', () => {
  const result = generateVersion('1.6.72-alpha.1+build.2', 'v1.6.72-alpha.1+build.2');
  assert.equal(result.version, '1.6.72-alpha.1+build.2');
});

test('keeps prerelease suffixes when identifying a nightly build', () => {
  const result = generateVersion('1.6.72-alpha.1');
  assert.equal(result.version, '1.6.72-alpha.1-abcdef0@feature/version');
  assert.equal(result.baseVersion, '1.6.72-alpha.1');
});

test('replaces only an existing generated build suffix', () => {
  const result = generateVersion('1.6.72-alpha.1-1234567@main');
  assert.equal(result.version, '1.6.72-alpha.1-abcdef0@feature/version');
});
