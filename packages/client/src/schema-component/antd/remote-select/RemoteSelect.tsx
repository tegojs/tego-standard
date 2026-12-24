import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { connect, mapProps, mapReadPretty, useFieldSchema } from '@tachybase/schema';

import { LoadingOutlined } from '@ant-design/icons';
import { Divider, SelectProps, Tag } from 'antd';
import dayjs from 'dayjs';
import { uniqBy } from 'lodash';

import { ResourceActionOptions, useRequest } from '../../../api-client';
import { useCollection_deprecated, useCollectionManager_deprecated } from '../../../collection-manager';
import { useDataSourceKey } from '../../../data-source/data-source/DataSourceProvider';
import { useDataSourceHeaders } from '../../../data-source/utils';
import { mergeFilter } from '../../../filter-provider/utils';
import { useCompile } from '../../hooks';
import { defaultFieldNames, Select } from '../select';
import { ReadPretty } from './ReadPretty';
import { useAssociationOptions, useIsAssociation, useRemoteSelectScope } from './useAssociationOptions';

const EMPTY = 'N/A';

export type RemoteSelectProps<P = any> = SelectProps<P, any> & {
  objectValue?: boolean;
  onChange?: (v: any) => void;
  target?: string;
  wait?: number;
  manual?: boolean;
  mapOptions?: (data: any) => RemoteSelectProps['fieldNames'];
  targetField?: any;
  service: ResourceActionOptions<P>;
  CustomDropdownRender?: (v: any) => any;
  optionFilter?: (option: any) => boolean;
};

const InternalRemoteSelect = connect(
  (props: RemoteSelectProps) => {
    const {
      fieldNames = {},
      service = {},
      wait = 300,
      value,
      defaultValue,
      objectValue,
      manual = true,
      mapOptions,
      targetField: _targetField,
      CustomDropdownRender,
      optionFilter,
      ...others
    } = props;
    const dataSource = useDataSourceKey();
    const headers = useDataSourceHeaders(dataSource);
    const association = useIsAssociation();
    const scope = useRemoteSelectScope(service, headers);
    const [open, setOpen] = useState(false);
    const firstRun = useRef(false);
    const fieldSchema = useFieldSchema();
    const isQuickAdd = fieldSchema['x-component-props']?.addMode === 'quickAdd';
    const { getField } = useCollection_deprecated();
    const searchData = useRef(null);
    const { getCollectionJoinField, getInterface } = useCollectionManager_deprecated();
    const colletionFieldName = fieldSchema['x-collection-field'] || fieldSchema.name;
    const collectionField = getField(colletionFieldName) || getCollectionJoinField(colletionFieldName);
    const targetField =
      _targetField ||
      (collectionField?.target &&
        fieldNames?.label &&
        getCollectionJoinField(`${collectionField.target}.${fieldNames.label}`));

    const operator = useMemo(() => {
      if (targetField?.interface) {
        return getInterface(targetField.interface)?.filterable?.operators?.[0]?.value || '$includes';
      }
      return '$includes';
    }, [targetField, getInterface]);
    const compile = useCompile();

    const mapOptionsToTags = useCallback(
      (options) => {
        try {
          return options
            .filter((v) => ['number', 'string'].includes(typeof v[fieldNames.value]))
            .map((option) => {
              let label = compile(option[fieldNames.label]);

              if (targetField?.uiSchema?.enum) {
                if (Array.isArray(label)) {
                  label = label
                    .map((item, index) => {
                      const option = targetField.uiSchema.enum.find((i) => i.value === item);
                      if (option) {
                        return (
                          <Tag role="button" key={index} color={option.color} style={{ marginRight: 3 }}>
                            {option?.label || item}
                          </Tag>
                        );
                      } else {
                        return (
                          <Tag role="button" key={item}>
                            {item}
                          </Tag>
                        );
                      }
                    })
                    .reverse();
                } else {
                  const item = targetField.uiSchema.enum.find((i) => i.value === label);
                  if (item) {
                    label = (
                      <Tag role="button" color={item.color}>
                        {item.label}
                      </Tag>
                    );
                  }
                }
              }
              if (targetField?.type === 'date') {
                label = dayjs(label).format('YYYY-MM-DD');
              }

              if (mapOptions) {
                return mapOptions({
                  [fieldNames.label]: label || EMPTY,
                  [fieldNames.value]: option[fieldNames.value],
                });
              }
              return {
                ...option,
                [fieldNames.label]: label || EMPTY,
                [fieldNames.value]: option[fieldNames.value],
              };
            })
            .filter(Boolean);
        } catch (err) {
          console.error(err);
          return options;
        }
      },
      [targetField?.uiSchema, targetField?.type, fieldNames, mapOptions, compile],
    );
    const params = {
      ...service?.params,
      filter: service?.params?.filter,
    };
    if (fieldNames['formula']) {
      params['paginate'] = false;
    } else {
      params['pageSize'] ??= 200;
    }
    const {
      data: response,
      run,
      loading,
      error,
    } = useRequest<{ scope: string; api: typeof scope.api; result: any }>(
      async (overrides = {}) => {
        if (!scope.isCurrent()) return;
        const result = await scope.api.request({
          action: 'list',
          ...service,
          headers: scope.headers,
          params: { ...params, ...overrides },
        });
        return { scope: scope.key, api: scope.api, result: result?.data };
      },
      {
        manual: true,
        debounceWait: wait,
      },
    );
    const data =
      !error && scope.isCurrent() && response?.api === scope.api && response?.scope === scope.key
        ? response.result
        : undefined;
    const selectedValue = value === undefined ? defaultValue : value;
    const {
      options: verifiedValueOptions,
      loading: resolving,
      refresh: refreshSelected,
    } = useAssociationOptions(service, fieldNames, selectedValue, scope, association);
    const runDep = useMemo(
      () =>
        JSON.stringify({
          service,
          fieldNames,
          scope: scope.key,
        }),
      [service, fieldNames, scope.key],
    );
    const CustomRenderCom = useCallback(() => {
      if (searchData.current && CustomDropdownRender) {
        return (
          <CustomDropdownRender
            search={searchData.current}
            callBack={() => {
              searchData.current = null;
              setOpen(false);
            }}
          />
        );
      }
      return null;
    }, [CustomDropdownRender]);

    useEffect(() => {
      // Lazy load
      if (!manual || firstRun.current) {
        run();
      }
    }, [runDep, run, manual]);

    const onSearch = async (search) => {
      run({
        filter: mergeFilter([
          search
            ? {
                [fieldNames.label]: {
                  [operator]: search,
                },
              }
            : {},
          service?.params?.filter,
        ]),
      });
      searchData.current = search;
    };

    const options = useMemo(() => {
      const fetchedOptions = data?.data || [];
      const filtered = typeof optionFilter === 'function' ? fetchedOptions.filter(optionFilter) : fetchedOptions;
      const currentValues = selectedValue == null ? [] : Array.isArray(selectedValue) ? selectedValue : [selectedValue];
      const currentValueOptions = currentValues
        .filter((item) => item != null)
        .map((item) =>
          item && typeof item === 'object'
            ? { ...item, [fieldNames.value]: item[fieldNames.value] || item }
            : { [fieldNames.value]: item },
        );
      return uniqBy(filtered.concat(association ? verifiedValueOptions : currentValueOptions), fieldNames.value);
    }, [data?.data, fieldNames.value, association, optionFilter, verifiedValueOptions, selectedValue]);
    const safeValue = useMemo(() => {
      if (!association) return value;
      if (selectedValue === undefined || selectedValue === null) return null;
      const available = new Map(options.map((option) => [option[fieldNames.value], option]));
      const resolve = (item) => {
        const id = item && typeof item === 'object' ? item[fieldNames.value] : item;
        return available.has(id) ? (objectValue ? available.get(id) : id) : undefined;
      };
      return Array.isArray(selectedValue)
        ? selectedValue.map(resolve).filter((item) => item !== undefined)
        : (resolve(selectedValue) ?? null);
    }, [fieldNames.value, association, objectValue, options, selectedValue, value]);
    const safeDefaultValue = useMemo(() => {
      if (!association || defaultValue === undefined || defaultValue === null) return defaultValue;
      const available = new Map(options.map((option) => [option[fieldNames.value], option]));
      const resolve = (item) => {
        const id = item && typeof item === 'object' ? item[fieldNames.value] : item;
        return available.has(id) ? (objectValue ? available.get(id) : id) : undefined;
      };
      return Array.isArray(defaultValue)
        ? defaultValue.map(resolve).filter((item) => item !== undefined)
        : resolve(defaultValue);
    }, [defaultValue, fieldNames.value, association, objectValue, options]);
    const onDropdownVisibleChange = (visible) => {
      setOpen(visible);
      searchData.current = null;
      if (visible) {
        run();
        refreshSelected();
      }
      firstRun.current = true;
    };
    return (
      <Select
        open={open}
        popupMatchSelectWidth={false}
        autoClearSearchValue
        filterOption={false}
        filterSort={null}
        fieldNames={fieldNames as any}
        onSearch={onSearch}
        onDropdownVisibleChange={onDropdownVisibleChange}
        objectValue={objectValue}
        value={safeValue}
        defaultValue={safeDefaultValue}
        {...others}
        loading={loading || (association && resolving)}
        options={mapOptionsToTags(options)}
        rawOptions={options}
        dropdownRender={(menu) => {
          const isFullMatch = options.some((v) => v[fieldNames.label] === searchData.current);
          return (
            <>
              {isQuickAdd ? (
                <>
                  {!(data?.data?.length === 0 && searchData?.current) && menu}
                  {data?.data?.length > 0 && searchData?.current && !isFullMatch && <Divider style={{ margin: 0 }} />}
                  {!isFullMatch && <CustomRenderCom />}
                </>
              ) : (
                menu
              )}
            </>
          );
        }}
      />
    );
  },
  mapProps(
    {
      dataSource: 'options',
    },
    (props, field) => {
      const fieldSchema = useFieldSchema();
      return {
        ...props,
        fieldNames: {
          ...defaultFieldNames,
          ...props.fieldNames,
          ...field.componentProps.fieldNames,
          ...fieldSchema['x-component-props']?.fieldNames,
        },
        suffixIcon: field?.['loading'] || field?.['validating'] ? <LoadingOutlined /> : props.suffixIcon,
      };
    },
  ),
  mapReadPretty(ReadPretty),
);

export const RemoteSelect = InternalRemoteSelect as unknown as typeof InternalRemoteSelect & {
  ReadPretty: typeof ReadPretty;
};

RemoteSelect.ReadPretty = ReadPretty;
export default RemoteSelect;
