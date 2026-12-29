// Hera stopped receiving independent releases after 2.6.7 (application v1.6.7).
// 赫拉在应用 v1.6.7 后停止独立更新，保留最后的独立版本。
const fixedVersions = { '@tachybase/module-hera': '2.6.7' };

export function getPackageVersion(name, applicationVersion) {
  return Object.hasOwn(fixedVersions, name) ? fixedVersions[name] : applicationVersion;
}
