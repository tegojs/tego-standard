import { createMockServer } from '@tachybase/test';

import SystemSettingsPlugin from '../server';

describe('install language aliases', () => {
  it.each(['-l', '--lang'])('parses %s with the existing language option', async (flag) => {
    const app = await createMockServer();
    try {
      const cmd = app.findCommand('install');
      const existing = cmd.options.find((option) => option.long === '--lang');
      if (existing) {
        existing.short = undefined;
        existing.flags = '--lang [lang]';
      } else cmd.option('--lang [lang]');
      SystemSettingsPlugin.prototype.beforeLoad.call({ app } as SystemSettingsPlugin);
      cmd.parseOptions([flag, 'zh-CN']);
      expect(cmd.opts().lang).toBe('zh-CN');
      expect(cmd.options.filter((option) => option.long === '--lang')).toHaveLength(1);
    } finally {
      await app.destroy();
    }
  });
});
