import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function readFrontendVersion(rootDir: string): string {
  const metadataPath = join(rootDir, '.version.json');
  if (existsSync(metadataPath)) {
    const metadata = JSON.parse(readFileSync(metadataPath, 'utf8'));
    if (metadata.version) {
      return metadata.version;
    }
  }
  return JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')).version;
}

export function versionedAssetFilenames(version: string, production = true) {
  const query = `?v=${encodeURIComponent(version)}`;
  const name = production ? '[name].[contenthash:10]' : '[name]';
  return {
    js: `${name}.js${query}`,
    css: `${name}.css${query}`,
    svg: `[name].[contenthash:10].svg${query}`,
    font: `[name].[contenthash:10][ext]${query}`,
    image: `[name].[contenthash:10][ext]${query}`,
    media: `[name].[contenthash:10][ext]${query}`,
    wasm: `[hash].module.wasm${query}`,
    assets: `[name].[contenthash:10][ext]${query}`,
  };
}
