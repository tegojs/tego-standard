import {
  useBlockRequestContext,
  useCollection_deprecated,
  useCollectionManager_deprecated,
  useCompile,
  useTableBlockContext,
} from '@tachybase/client';
import { useFieldSchema } from '@tachybase/schema';

import { message } from 'antd';
import { saveAs } from 'file-saver';
import lodash from 'lodash';
import { useTranslation } from 'react-i18next';

import { downloadExportResponse } from './download-export';

export const useExportAction = () => {
  const { service, resource } = useBlockRequestContext();
  const tableCtx = useTableBlockContext();
  const actionSchema = useFieldSchema();
  const compile = useCompile();
  const { getCollectionJoinField } = useCollectionManager_deprecated();
  const { name, title, getField } = useCollection_deprecated();
  const { t } = useTranslation();
  const filter = { ...service.params[0]?.filter, ...tableCtx.params?.filter, ...tableCtx.service.params[0]?.filter };
  return {
    async onClick() {
      const { exportSettings } = lodash.cloneDeep(actionSchema?.['x-action-settings'] ?? {});
      exportSettings.forEach((es) => {
        const { uiSchema, interface: fieldInterface } =
          getCollectionJoinField(`${name}.${es.dataIndex.join('.')}`) ?? {};
        // @ts-ignore
        es.enum = uiSchema?.enum?.map((e) => ({ value: e.value, label: e.label }));
        if (!es.enum && uiSchema?.type === 'boolean') {
          es.enum = [
            { value: true, label: t('Yes') },
            { value: false, label: t('No') },
          ];
        }
        es.defaultTitle = uiSchema?.title;
        if (fieldInterface === 'chinaRegion') {
          es.dataIndex.push('name');
        }
      });
      const hide = message.loading(t('Exporting Data...'), 0); // 显示加载状态

      try {
        const params = {
          title: compile(title),
          appends: service.params[0]?.appends?.join(),
          filter: JSON.stringify(filter),
          sort: service.params[0]?.sort,
        };
        const columns = compile(exportSettings);
        const response = await resource.export(params, {
          method: 'post',
          data: {
            columns,
          },
          responseType: 'blob',
        });
        const data = await downloadExportResponse(resource, params, columns, response.data);
        const blob = new Blob([data], { type: 'application/x-xls' });
        saveAs(blob, `${compile(title)}.xlsx`);
        hide(); // 隐藏加载状态
      } catch (error) {
        console.error(error);
        hide();
      }
    },
  };
};
