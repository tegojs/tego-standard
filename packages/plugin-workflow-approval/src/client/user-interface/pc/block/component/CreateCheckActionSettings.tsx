import {
  ButtonEditor,
  SchemaSettings,
  SchemaSettingsLinkageRules,
  useCollection_deprecated,
  useDesignable,
  useRecord,
  useSchemaToolbar,
  useTranslation,
} from '@tachybase/client';
import { ISchema, useFieldSchema } from '@tachybase/schema';

export const createCheckActionSettings = new SchemaSettings({
  name: 'actionsSettings:workflowsApproval',
  items: [
    {
      name: 'editButton',
      Component: ButtonEditor,
      useComponentProps() {
        const { buttonEditorProps } = useSchemaToolbar();
        return buttonEditorProps;
      },
    },
    {
      name: 'linkageRules',
      Component: SchemaSettingsLinkageRules,
      useComponentProps() {
        const { name } = useCollection_deprecated();
        const { linkageRulesProps } = useSchemaToolbar();
        return {
          ...linkageRulesProps,
          collectionName: name,
        };
      },
    },
    {
      name: 'EditCustomDefaultValue',
      type: 'modal',
      useComponentProps() {
        const { t } = useTranslation();
        const { dn } = useDesignable();
        const fieldSchema = useFieldSchema();
        const record = useRecord();
        const voucherTypeSchema = fieldSchema.properties?.modal?.properties?.voucherType;
        const defaultValue = voucherTypeSchema?.default ?? fieldSchema.default;
        return {
          title: t('Set default value'),
          schema: {
            type: 'void',
            title: t('Set default value'),
            properties: {
              default: {
                title: fieldSchema.title,
                type: 'number',
                default: defaultValue,
                'x-decorator': 'FormItem',
                'x-component': 'RemoteSelect',
                'x-component-props': {
                  allowClear: true,
                  manual: false,
                  fieldNames: { label: 'title', value: 'id' },
                  service: {
                    resource: 'workflows',
                    params: {
                      filter: {
                        'config.centralized': true,
                        enabled: true,
                        'config.collection': record.collectionName || record['__collectionName'],
                      },
                    },
                  },
                },
              },
            },
          } as ISchema,
          onSubmit({ default: value = null }) {
            if (!voucherTypeSchema) {
              return;
            }
            voucherTypeSchema.default = value;
            voucherTypeSchema['x-component-props'] = {
              ...voucherTypeSchema['x-component-props'],
              defaultValue: value,
              manual: false,
            };
            dn.emit('patch', {
              schema: {
                'x-uid': voucherTypeSchema['x-uid'],
                'x-component-props': voucherTypeSchema['x-component-props'],
                default: value,
              },
            });
            dn.refresh();
          },
        };
      },
    },
    {
      name: 'divider',
      type: 'divider',
    },
    {
      name: 'delete',
      type: 'remove',
      sort: 100,
    },
  ],
});
