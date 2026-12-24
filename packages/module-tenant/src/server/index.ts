// @ts-ignore
import { name } from '../../package.json';

export { default } from './server';
export * from './server';
export { applyTenantFilterToContext } from './helpers/tenant-filter';
export { assertTenantViewConfiguration } from './helpers/tenant-view';
export { getDescendantIds } from './helpers/tenant-tree';
export * from './constants';

export const namespace = name;
