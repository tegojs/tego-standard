import React from 'react';
import { observer, useField, useFieldSchema } from '@tachybase/schema';

import { Tag } from 'antd';

import { useRequest } from '../../../api-client';
import { useDataSourceKey } from '../../../data-source/data-source/DataSourceProvider';
import { useDataSourceHeaders } from '../../../data-source/utils';
import { useRecord } from '../../../record-provider';
import { useCompile } from '../../hooks';
import { useActionContext } from '../action';
import { EllipsisWithTooltip } from '../input/EllipsisWithTooltip';
import { defaultFieldNames, Select } from '../select';
import { getValues } from './shared';
import { useAssociationOptions, useIsAssociation, useRemoteSelectScope } from './useAssociationOptions';

export const ReadPretty = observer(
  (props: any) => {
    const fieldNames = { ...defaultFieldNames, ...props.fieldNames };
    const field = useField<any>();
    const fieldSchema = useFieldSchema();
    const record = useRecord();
    const { snapshot } = useActionContext();
    const association = useIsAssociation();
    const dataSource = useDataSourceKey();
    const headers = useDataSourceHeaders(dataSource);
    const scope = useRemoteSelectScope(props.service || {}, headers);
    const compile = useCompile();
    const resolved = useAssociationOptions(
      props.service || {},
      fieldNames,
      field.value,
      scope,
      association && !snapshot,
    );

    const { data } = useRequest<{
      data: any[];
    }>(
      snapshot
        ? async () => ({
            data: record[fieldSchema.name],
          })
        : {
            action: 'list',
            ...props.service,
            params: {
              paginate: false,
              filter: {
                [fieldNames.value]: {
                  $in: getValues(field.value, fieldNames),
                },
              },
            },
          },
      {
        refreshDeps: [props.service, field.value],
        ready: !association,
      },
    );

    if (association) {
      const snapshotValue = record?.[fieldSchema.name];
      const options = snapshot
        ? (Array.isArray(snapshotValue) ? snapshotValue : [snapshotValue])
            .filter((item) => item != null)
            .map((item) =>
              item && typeof item === 'object' ? item : { [fieldNames.value]: item, [fieldNames.label]: String(item) },
            )
        : resolved.options;
      return (
        <EllipsisWithTooltip ellipsis={props.ellipsis}>
          {options.map((option, index) => (
            <Tag key={index} color={option[fieldNames.color]} icon={option.icon}>
              {compile(
                fieldNames.formula
                  ? fieldNames.formula.split(`{{${fieldSchema.name}}}`).join(String(option[fieldNames.label] ?? ''))
                  : option[fieldNames.label],
              )}
            </Tag>
          ))}
        </EllipsisWithTooltip>
      );
    }

    return <Select.ReadPretty {...props} options={data?.data}></Select.ReadPretty>;
  },
  { displayName: 'ReadPretty' },
);
