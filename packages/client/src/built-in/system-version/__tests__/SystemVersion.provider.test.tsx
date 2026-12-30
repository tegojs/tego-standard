import React, { useEffect } from 'react';
import { act, render, screen, waitFor } from '@tachybase/test/client';

import { Menu } from 'antd';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CurrentUserSettingsMenuProvider,
  useCurrentUserSettingsMenu,
} from '../../../user/CurrentUserSettingsMenuProvider';
import { SystemVersionProvider } from '../SystemVersion.provider';

const { appInfo } = vi.hoisted(() => ({ appInfo: { data: { version: { app: '', core: '1.6.31' } } } }));

vi.mock('../../../common/appInfo/CurrentAppInfoProvider', () => ({
  useCurrentAppInfo: () => appInfo,
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

async function renderVersionMenu(frontend: string, app: string) {
  vi.stubEnv('FRONTEND_VERSION', frontend);
  appInfo.data.version.app = app;
  let getItems: ReturnType<typeof useCurrentUserSettingsMenu>['getMenuItems'];
  const MenuReader = () => {
    const { getMenuItems, addMenuItem } = useCurrentUserSettingsMenu();
    getItems = getMenuItems;
    useEffect(() => addMenuItem({ key: 'divider_1', type: 'divider' }), [addMenuItem]);
    return null;
  };
  render(
    <CurrentUserSettingsMenuProvider>
      <SystemVersionProvider>
        <MenuReader />
      </SystemVersionProvider>
    </CurrentUserSettingsMenuProvider>,
  );
  await waitFor(() => expect(getItems().length).toBeGreaterThan(0));
  const items = getItems().filter((item) => !('type' in item && item.type === 'divider'));
  await act(async () => {
    render(<Menu items={items} />);
  });
  return items;
}

afterEach(() => vi.unstubAllEnvs());

describe('system version menu', () => {
  it('shows the frontend build directly below the app version with its commit link', async () => {
    const items = await renderVersionMenu('1.6.72-alpha.1-abcdef0@main', '1.6.72-alpha.1-1234567@main');
    expect(items.map((item) => item.key)).toEqual(['system-version-app', 'system-version-core']);
    expect(screen.getByText('Frontend Version', { exact: false })).toBeVisible();
    expect(screen.getByRole('link', { name: '1.6.72-alpha.1-abcdef0@main' }).closest('[role="menuitem"]')).toHaveStyle({
      height: 'auto',
    });
    expect(screen.getByRole('link', { name: '1.6.72-alpha.1-abcdef0@main' })).toHaveAttribute(
      'href',
      'https://github.com/tegojs/tego-standard/commit/abcdef0',
    );
    expect(screen.getByRole('link', { name: '1.6.72-alpha.1-1234567@main' })).toHaveAttribute(
      'href',
      'https://github.com/tegojs/tego-standard/commit/1234567',
    );
    expect(
      screen
        .getByRole('link', { name: '1.6.72-alpha.1-1234567@main' })
        .compareDocumentPosition(screen.getByRole('link', { name: '1.6.72-alpha.1-abcdef0@main' })),
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it.each(['1.6.72-alpha.1', 'v1.6.72-alpha.1+build.5'])(
    'uses the release tag for a frontend prerelease: %s',
    async (version) => {
      await renderVersionMenu(version, '1.6.71');
      expect(screen.getByRole('link', { name: version })).toHaveAttribute(
        'href',
        `https://github.com/tegojs/tego-standard/releases/tag/${version.startsWith('v') ? version : `v${version}`}`,
      );
    },
  );

  it.each(['1.6.72-abcdef0', 'v1.6.72-alpha.1+build.5-abcdef0@feature/version'])(
    'uses the commit link for a frontend build: %s',
    async (version) => {
      await renderVersionMenu(version, '1.6.71');
      expect(screen.getByRole('link', { name: version })).toHaveAttribute(
        'href',
        'https://github.com/tegojs/tego-standard/commit/abcdef0',
      );
    },
  );

  it.each(['1.6.71', '1.6.72-alpha.1-abcdef0@main'])('omits an identical frontend version: %s', async (version) => {
    const items = await renderVersionMenu(version, version);
    expect(items.map((item) => item.key)).toEqual(['system-version-app', 'system-version-core']);
    expect(screen.queryByText('Frontend Version', { exact: false })).not.toBeInTheDocument();
  });

  it('omits the frontend version when build metadata is unavailable', async () => {
    const items = await renderVersionMenu('', '1.6.71');
    expect(items.map((item) => item.key)).toEqual(['system-version-app', 'system-version-core']);
    expect(screen.queryByText('Frontend Version', { exact: false })).not.toBeInTheDocument();
  });

  it('omits the frontend version when the app version is unavailable', async () => {
    await renderVersionMenu('1.6.72-abcdef0@main', '');
    expect(screen.queryByText('Frontend Version', { exact: false })).not.toBeInTheDocument();
  });
});
