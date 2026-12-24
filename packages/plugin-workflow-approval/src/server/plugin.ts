import path from 'node:path';
import { redactSensitiveAuthenticationData } from '@tachybase/module-auth';
import { PluginWorkflow } from '@tachybase/module-workflow';
import { Plugin, type PluginOptions } from '@tego/server';

import { COLLECTION_NAME_APPROVAL_CARBON_COPY } from '../common/constants';
import { init } from './actions';
import type { ApprovalBusinessWriteGuard } from './business-write-guard';
import ApprovalInstruction from './instructions/Approval';
import ApprovalCarbonCopyInstruction from './instructions/ApprovalCarbonCopy';
import type { ApprovalSnapshotReadGuard } from './snapshot-read-guard';
import ApprovalTrigger from './triggers/Approval';

const SENSITIVE_APPROVAL_RESOURCES = new Set([
  'approvals',
  'approvalExecutions',
  'approvalRecords',
  COLLECTION_NAME_APPROVAL_CARBON_COPY,
]);
const WORKFLOW_RESULT_RESOURCES = new Set(['executions', 'jobs']);

function isSensitiveApprovalResource(resourceName: unknown) {
  return (
    typeof resourceName === 'string' &&
    resourceName
      .replace(/^api\//, '')
      .split('.')
      .some((name) => SENSITIVE_APPROVAL_RESOURCES.has(name))
  );
}

function isWorkflowResultResource(resourceName: unknown) {
  return (
    typeof resourceName === 'string' &&
    resourceName
      .replace(/^api\//, '')
      .split('.')
      .some((name) => WORKFLOW_RESULT_RESOURCES.has(name))
  );
}

export interface ApprovalPluginOptions extends PluginOptions {
  /** Server bootstrap only; veto unadapted writes before business I/O. */
  businessWriteGuard?: ApprovalBusinessWriteGuard;
  /** Server bootstrap only; veto unadapted snapshot refreshes before business reads. */
  snapshotReadGuard?: ApprovalSnapshotReadGuard;
}

export class PluginWorkflowApproval extends Plugin {
  declare options: ApprovalPluginOptions;
  workflow;
  afterAdd() {}
  beforeLoad() {
    this.app.on('afterLoadPlugin', (plugin) => {
      if (!(plugin instanceof PluginWorkflow)) {
        return;
      }
      this.workflow = plugin;
      plugin.triggers.register('approval', new ApprovalTrigger(plugin, this.options.businessWriteGuard));
      plugin.instructions.register('approval', new ApprovalInstruction(plugin, this.options.snapshotReadGuard));
      plugin.instructions.register(COLLECTION_NAME_APPROVAL_CARBON_COPY, new ApprovalCarbonCopyInstruction(plugin));
    });
  }
  async load() {
    const { db } = this;
    db.addMigrations({
      namespace: 'approval',
      directory: path.resolve(__dirname, 'migrations'),
      context: {
        plugin: this,
      },
    });
    init(this);
    this.app.resourcer.use(async (ctx, next) => {
      await next();
      if (
        ctx.body !== undefined &&
        (isSensitiveApprovalResource(ctx.action?.resourceName) || isWorkflowResultResource(ctx.action?.resourceName))
      ) {
        ctx.body = redactSensitiveAuthenticationData(ctx.body);
      }
    });
    this.app.acl.allow('workflows', ['listApprovalFlows'], 'loggedIn');
    this.app.acl.allow(
      'approvals',
      ['create', 'update', 'get', 'list', 'listCentralized', 'destroy', 'withdraw', 'reminder', 'void'],
      'loggedIn',
    );
    this.app.acl.allow('approvalExecutions', ['get'], 'loggedIn');
    this.app.acl.allow('approvalRecords', ['get', 'list', 'listCentralized', 'submit'], 'loggedIn');
    this.app.acl.allow(COLLECTION_NAME_APPROVAL_CARBON_COPY, ['get', 'list', 'listCentralized'], 'loggedIn');
  }
  async install(options) {}
  async afterEnable() {}
  async afterDisable() {}
  async remove() {}
}

export default PluginWorkflowApproval;
