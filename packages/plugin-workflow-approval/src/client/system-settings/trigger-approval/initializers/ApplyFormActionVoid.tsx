import React from 'react';
import { ActionInitializer, useSchemaInitializerItem } from '@tachybase/client';

import { NAMESPACE } from '../../../locale';

export const voidActionSchema = {
  type: 'void',
  title: `{{t('Void application', { ns: '${NAMESPACE}' })}}`,
  'x-decorator': 'ProviderVoidAction',
  'x-component': 'Action',
  'x-component-props': {
    danger: true,
    confirm: {
      title: `{{t('Void this approved application?', { ns: '${NAMESPACE}' })}}`,
    },
    useAction: '{{ useVoidAction }}',
  },
  'x-designer': 'Action.Designer',
  'x-action': 'void',
};

export const ApplyFormActionVoid = () => {
  const item = useSchemaInitializerItem();
  return <ActionInitializer {...item} schema={voidActionSchema} />;
};
