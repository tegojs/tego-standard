import {
  ButtonEditor,
  SchemaSettings,
  SchemaSettingsDefaultValue,
  SchemaSettingsLinkageRules,
  useCollection_deprecated,
  useCurrentUserVariable,
  useDesignable,
  useSchemaToolbar,
  useTranslation,
} from '@tachybase/client';
import { Field, ISchema, uid, useField, useFieldSchema } from '@tachybase/schema';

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
        const field = useField<Field>();
        const fieldSchema = useFieldSchema();
        const title = fieldSchema.title;
        return {
          title: t('Set default value'),
          schema: {
            type: 'void',
            title: t('Set default value'),
            properties: {
              default: {
                title,
                'x-decorator': 'FormItem',
                'x-component': FilterCustomVariableInput,
                'x-component-props': {
                  fieldSchema,
                },
              },
            },
          } as ISchema,
          onSubmit({ default: { value = null } }) {
            field.setValue(value);
            fieldSchema['default'] = value;
            fieldSchema['x-component-props']['defaultValue'] = value;
            dn.emit('patch', {
              schema: {
                'x-uid': fieldSchema['x-uid'],
                ['x-component-props']: fieldSchema['x-component-props'],
                default: fieldSchema.default,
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
export const FilterCustomVariableInput = (props: any) => {
  const { value, onChange, fieldSchema } = props;
  const { currentUserSettings } = useCurrentUserVariable({
    collectionField: { uiSchema: fieldSchema },
    uiSchema: fieldSchema,
  });
  const { datetimeSettings } = useDatetimeVariable({
    operator: fieldSchema['x-component-props']?.['filter-operator'],
    schema: fieldSchema,
    noDisabled: true,
  });
  const options = useMemo(
    () => [currentUserSettings, datetimeSettings].filter(Boolean),
    [datetimeSettings, currentUserSettings],
  );
  const schema = {
    ...fieldSchema,
    'x-component': fieldSchema['x-component'] || 'Input',
    'x-decorator': '',
    title: '',
    name: 'value',
  };
  const componentProps = fieldSchema['x-component-props'] || {};
  const handleChange = useMemoizedFn(onChange);
  useEffect(() => {
    if (fieldSchema.default) {
      handleChange({ value: fieldSchema.default });
    }
  }, [fieldSchema.default, handleChange]);
  return (
    <VariableScopeProvider scope={options}>
      <VariableInput
        {...componentProps}
        renderSchemaComponent={() => <SchemaComponent schema={schema} />}
        fieldNames={{}}
        value={value?.value}
        scope={options}
        onChange={(v: any) => {
          onChange({ value: v });
        }}
        shouldChange={getShouldChange({} as any)}
      />
    </VariableScopeProvider>
  );
};
