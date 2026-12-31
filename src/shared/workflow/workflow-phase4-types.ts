import type { WorkflowBlueprint } from './workflow-phase6a-types'
import type {
  ApprovalPolicy,
  NodeMcpPolicy,
  NodeSessionContinuity,
  WorkflowCliId,
  WorkflowEffort,
  WorkflowErrorCode,
  WorkflowExecutionSpace,
  WorkflowMode,
  WorkflowNodeRole,
  WorkspacePolicy
} from './workflow-types'

export type TemplateEdgeTransferMode = 'summary_diff' | 'inherit_patch'

export type WorkflowTemplateNodeSpec = {
  nodeId?: string
  title: string
  cliId: WorkflowCliId
  model: string | null
  effort: WorkflowEffort
  role: WorkflowNodeRole
  prompt: string
  workspacePolicy?: WorkspacePolicy
  sessionContinuity?: NodeSessionContinuity
  approvalPolicy: ApprovalPolicy
  mcpPolicy?: NodeMcpPolicy
  pinnedSkills?: string[]
  rejectTargetNodeId?: string | null
  maxRejectRounds?: number
}

export type WorkflowTemplateStageSpec = {
  edgeTransferMode: TemplateEdgeTransferMode
  nodes: WorkflowTemplateNodeSpec[]
}

export type WorkflowTemplateRecord = {
  templateId: string
  name: string
  description: string
  mode: WorkflowMode
  stages: WorkflowTemplateStageSpec[]
  isBuiltin: boolean
  createdAt: string
  updatedAt: string
}

export type WorkflowTemplateListResult = {
  templates: WorkflowTemplateRecord[]
}

export type WorkflowPlannerModelPref = {
  cliId: WorkflowCliId
  model: string | null
  effort: WorkflowEffort
}

export type WorkflowPlannerPrefsResult = {
  pref: WorkflowPlannerModelPref | null
  effective: WorkflowPlannerModelPref | null
  fallbackUsed: boolean
}

export type WorkflowSkillSummary = {
  id: string
  name: string
  bundledName: string | null
  description: string | null
  sourceKind: 'home' | 'repo' | 'bundled' | 'plugin'
  sourceLabel: string
  skillFilePath: string
}

export type WorkflowSkillListResult = {
  skills: WorkflowSkillSummary[]
}

export type WorkflowDraftPlanResult = {
  requestId: string
  plannerCliId: WorkflowCliId
  plannerModel: string | null
  plannerEffort: WorkflowEffort
  title: string
  rationale: string
  executionSpace?: WorkflowExecutionSpace
  stages: WorkflowTemplateStageSpec[]
}

export type WorkflowPlanTaskStatus =
  | 'starting'
  | 'generating'
  | 'parsing'
  | 'succeeded'
  | 'failed'
  | 'cancelled'

export type WorkflowPlanStartResult = {
  planId: string
}

export type WorkflowPlanLogStream = 'stdout' | 'stderr' | 'structured'

export type WorkflowPlanKind = 'draft' | 'adjust'

export type WorkflowPlanLogEntry = {
  stream: WorkflowPlanLogStream
  chunk: string
  createdAt: string
}

export type WorkflowPlanStatusEventPayload = {
  planId: string
  blueprintId?: string | null
  kind?: WorkflowPlanKind
  prompt?: string
  status: WorkflowPlanTaskStatus
  plannerCliId?: WorkflowCliId | null
  plannerModel?: string | null
  plannerEffort?: WorkflowEffort
  result?: WorkflowDraftPlanResult
  persistedBlueprint?: WorkflowBlueprint
  errorCode?: WorkflowErrorCode
  errorMessage?: string
  detail?: string | null
  startedAt: string
  updatedAt: string
}

export type WorkflowPlanLogEventPayload = {
  planId: string
  stream: WorkflowPlanLogStream
  chunk: string
}

export type WorkflowPlanTaskSnapshot = {
  planId: string
  blueprintId: string | null
  kind: WorkflowPlanKind
  prompt: string
  status: WorkflowPlanTaskStatus
  startedAt: string
  updatedAt: string
  finishedAt: string | null
  lastSeq: number
  plannerCliId: WorkflowCliId | null
  plannerModel: string | null
  plannerEffort: WorkflowEffort
  logs: WorkflowPlanLogEntry[]
  result?: WorkflowDraftPlanResult
  persistedBlueprint?: WorkflowBlueprint
  errorCode?: WorkflowErrorCode
  errorMessage?: string
  detail?: string | null
}

export type WorkflowPlanGetStatusResult = {
  task: WorkflowPlanTaskSnapshot | null
  tasks: WorkflowPlanTaskSnapshot[]
}
