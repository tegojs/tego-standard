import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { readFrontendVersion, versionedAssetFilenames } = createRequire(import.meta.url)(
  '../../packages/plugin-devkit/src/server/frontend-version.ts',
);

const webRoot = fileURLToPath(new URL('../../apps/web/', import.meta.url));
const webRequire = createRequire(join(webRoot, 'package.json'));
const { createRsbuild } = await import(pathToFileURL(webRequire.resolve('@rsbuild/core')).href);

test('reads the complete frontend build version and falls back to the package version', () => {
  const root = mkdtempSync(join(tmpdir(), 'tego-frontend-version-'));
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '1.6.72-alpha.1+build.2' }));
    assert.equal(readFrontendVersion(root), '1.6.72-alpha.1+build.2');
    writeFileSync(join(root, '.version.json'), JSON.stringify({ version: '1.6.72-alpha.1-abcdef0@feature/cache' }));
    assert.equal(readFrontendVersion(root), '1.6.72-alpha.1-abcdef0@feature/cache');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('emits full-version URLs for entry assets, lazy chunks, fonts, images and public resources', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tego-frontend-assets-'));
  const version = '1.6.72-alpha.1-abcdef0@feature/cache';
  const encoded = '1.6.72-alpha.1-abcdef0%40feature%2Fcache';
  try {
    writeFileSync(
      join(root, 'index.js'),
      "import './style.css'; import logo from './logo.svg'; import('./lazy.js').then(console.log); globalThis.frontendVersion = process.env.FRONTEND_VERSION; globalThis.logo = logo;",
    );
    writeFileSync(join(root, 'lazy.js'), "export const value = 'lazy';");
    writeFileSync(
      join(root, 'style.css'),
      "@font-face { font-family: demo; src: url('./font.woff') } body { color: red }",
    );
    writeFileSync(join(root, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>');
    writeFileSync(join(root, 'font.woff'), 'font-fixture');
    mkdirSync(join(root, 'dist'), { recursive: true });
    const rsbuild = await createRsbuild({
      cwd: root,
      rsbuildConfig: {
        source: {
          entry: { index: join(root, 'index.js') },
          define: { 'process.env.FRONTEND_VERSION': JSON.stringify(version) },
        },
        html: {
          template: join(webRoot, 'src/assets/index.html'),
          templateParameters: { frontendVersion: encodeURIComponent(version) },
        },
        output: {
          filename: versionedAssetFilenames(version),
          dataUriLimit: 0,
        },
      },
    });
    await rsbuild.build();
    const html = readFileSync(join(root, 'dist/index.html'), 'utf8');
    assert.ok(html.includes(`/global.css?v=${encoded}`));
    assert.ok(html.includes(`/browser-checker.js?v=${encoded}`));
    const entryUrl = html.match(/src="([^"]*\/js\/index\.[^"]+)"/)[1];
    const cssUrl = html.match(/href="([^"]*\/css\/index\.[^"]+)"/)[1];
    for (const url of [entryUrl, cssUrl]) {
      assert.equal(new URL(url, 'http://localhost').searchParams.get('v'), version);
      assert.ok(existsSync(join(root, 'dist', url.split('?')[0])));
    }
    const entry = readFileSync(join(root, 'dist', entryUrl.split('?')[0]), 'utf8');
    const css = readFileSync(join(root, 'dist', cssUrl.split('?')[0]), 'utf8');
    assert.ok(entry.includes(version));
    assert.ok(entry.includes(`.js?v=${encoded}`), 'lazy JavaScript chunks must include the build version');
    assert.ok(entry.includes(`.svg?v=${encoded}`), 'image requests must include the build version');
    assert.ok(css.includes(`.woff?v=${encoded}`), 'font requests must include the build version');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
