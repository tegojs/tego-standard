export const EVENT_SOURCE_EXECUTION_ORIGIN = 'event-source' as const;
export const COLLECTION_EVENT_EXECUTION_ORIGIN = 'collection-event' as const;
export const DATE_FIELD_SCHEDULE_EXECUTION_ORIGIN = 'date-field-schedule' as const;

export type WorkflowExecutionOrigin =
  | typeof EVENT_SOURCE_EXECUTION_ORIGIN
  | typeof COLLECTION_EVENT_EXECUTION_ORIGIN
  | typeof DATE_FIELD_SCHEDULE_EXECUTION_ORIGIN;

const EXECUTION_ORIGIN_CAPABILITY = Symbol('workflow-execution-origin');

type WorkflowExecutionOptions = Record<PropertyKey, any>;

function markWorkflowExecution<T extends WorkflowExecutionOptions>(options: T, origin: WorkflowExecutionOrigin): T {
  return { ...options, [EXECUTION_ORIGIN_CAPABILITY]: origin };
}

/** Marks a workflow invocation as originating from the server-side event-source subsystem. */
export function markEventSourceWorkflowExecution<T extends WorkflowExecutionOptions>(options: T): T {
  return markWorkflowExecution(options, EVENT_SOURCE_EXECUTION_ORIGIN);
}

/** Only real collection listeners mark an invocation; keeping request context does not make it a manual run. */
export function markCollectionWorkflowExecution<T extends WorkflowExecutionOptions>(options: T): T {
  return markWorkflowExecution(options, COLLECTION_EVENT_EXECUTION_ORIGIN);
}

/** Only the validated date-field dispatcher grants its internal execution provenance. */
export function markDateFieldScheduleWorkflowExecution<T extends WorkflowExecutionOptions>(options: T): T {
  return markWorkflowExecution(options, DATE_FIELD_SCHEDULE_EXECUTION_ORIGIN);
}

export function isTrustedWorkflowExecutionOrigin(origin: unknown): origin is WorkflowExecutionOrigin {
  return (
    origin === EVENT_SOURCE_EXECUTION_ORIGIN ||
    origin === COLLECTION_EVENT_EXECUTION_ORIGIN ||
    origin === DATE_FIELD_SCHEDULE_EXECUTION_ORIGIN
  );
}

/** Resolves provenance only from the private in-process capability. */
export function getWorkflowExecutionOrigin(options: unknown): WorkflowExecutionOrigin | null {
  const origin =
    options && typeof options === 'object' ? (options as WorkflowExecutionOptions)[EXECUTION_ORIGIN_CAPABILITY] : null;
  return isTrustedWorkflowExecutionOrigin(origin) ? origin : null;
}

/** Restores the private capability from server-owned execution metadata. */
export function restoreWorkflowExecutionProvenance<T extends WorkflowExecutionOptions>(execution: any, options: T): T {
  const origin = execution?.get?.('executionOrigin') ?? execution?.executionOrigin;
  if (!isTrustedWorkflowExecutionOrigin(origin)) {
    return options;
  }
  return markWorkflowExecution(options, origin);
}
