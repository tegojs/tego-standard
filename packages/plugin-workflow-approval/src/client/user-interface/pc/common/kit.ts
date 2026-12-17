import { Plugin } from '@tachybase/client';

import { ApprovalDataProvider } from '../../../common';
import { ProviderVoidAction, useVoidAction } from '../block/table-initiations/VoidApprovalButton';
import { ApprovalLastNodeColumn } from './approval-columns/lastNode.column';
import { ApprovalsSummary } from './approval-columns/summary.column';
import { ApprovalInfo } from './ApprovalInfo';
import { ApprovalProcess } from './ApprovalProcess.view';
import { ApprovalProcessTimeLine } from './ApprovalProcessTimeLine.view';

export class KitApprovalCommon extends Plugin {
  async load() {
    this.app.addScopes({ useVoidAction });
    this.app.addComponents({
      ProviderVoidAction,
      'ApprovalCommon.Provider.ApprovalDataProvider': ApprovalDataProvider,
      'ApprovalCommon.ViewComponent.ApprovalProcess': ApprovalProcess,
      'ApprovalCommon.ViewComponent.ApprovalProcessTimeLine': ApprovalProcessTimeLine,
      ApprovalsSummary: ApprovalsSummary,
      ApprovalLastNodeColumn: ApprovalLastNodeColumn,
      'ApprovalCommon.ViewComponent.ApprovalInfo': ApprovalInfo,
    });
  }
}
