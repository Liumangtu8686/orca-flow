import { stat } from 'node:fs/promises'
import {
  DEFAULT_FIXED_BLUEPRINT_TRIGGER,
  isBlueprintSelfContained
} from '#shared/workflow/session-model'
import type {
  BlueprintNode,
  BlueprintRuntimeState,
  WorkflowBlueprint,
  WorkflowBlueprintRunParams
} from '#shared/workflow/workflow-phase6a-types'
import type {
  WorkflowNodeSpec,
  WorkflowRunRecord,
  WorkflowSessionSpec
} from '#shared/workflow/workflow-types'
import {
  generateLowercaseId,
  normalizeWorkflowSessionSpec,
  validateWorkflowSessionSpec
} from '#shared/workflow/workflow-validation'
import type { WorkflowEngine } from '../engine/workflow-engine'
import {
  isDirectRepoRun,
  isSameDirectoryPath,
  selectWorkspaceTrack
} from '../sandbox/workspace-track'
import { createInitialNodeRecord } from '../engine/workflow-graph-helpers'

const TERMINAL_RUN_STATES = new Set(['Completed', 'Cancelled', 'Failed'])

export async function findDirectRepoLockConflict(
  engine: WorkflowEngine,
  blueprint: WorkflowBlueprint,
  params: WorkflowBlueprintRunParams
): Promise<string | null> {
  const dirInput = blueprint.inputs.find((input) => input.kind === 'directory')
  const rawRepo =
    (params.repoPath ?? (dirInput ? params.inputs[dirInput.key] : null))?.trim() || null
  if (!rawRepo) {
    return null
  }
  const commitSha = await engine.sandbox.resolveCommitSha(rawRepo, 'HEAD').catch(() => null)
  if (!commitSha) {
    return null
  }
  const incomingTrack = selectWorkspaceTrack({
    git: true,
    executionSpace: blueprint.executionSpace,
    blueprintTitle: blueprint.name,
    blueprintDescription: blueprint.description,
    stages: blueprint.stages.map((stage) => ({
      nodes: stage.nodes.map((node) => ({
        nodeKind: node.nodeKind,
        readonly: 'readonly' in node ? node.readonly : undefined,
        sessionContinuity: node.nodeKind === 'ai' ? node.sessionContinuity : undefined,
        title: node.title,
        prompt: node.nodeKind === 'ai' ? node.prompt : undefined,
        command: node.nodeKind === 'shell' ? node.command : undefined
      }))
    }))
  })
  if (incomingTrack !== 'direct') {
    return null
  }
  for (const run of engine.db.listRuns()) {
    if (run.runId === params.continueFromRunId || TERMINAL_RUN_STATES.has(run.state)) {
      continue
    }
    if (run.baseCommitSha && isDirectRepoRun(run) && isSameDirectoryPath(run.repoPath, rawRepo)) {
      return run.runId
    }
  }
  return null
}

export function interpolateBlueprint(
  template: string,
  state: BlueprintRuntimeState,
  nodeId: string,
  previousSummary: string,
  shell = false
): string {
  return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_match, variable: string) => {
    const value = variable.startsWith('input.')
      ? (state.inputs[variable.slice(6)] ?? '')
      : variable === 'prev.summary'
        ? previousSummary
        : (state.rejectReasons[nodeId] ?? '')
    if (!shell) {
      return value
    }
    if (process.platform !== 'win32') {
      return `'${value.replaceAll("'", "'\\''")}'`
    }
    if (/["%!\r\n]/.test(value)) {
      throw new Error(
        'Shell template value contains unsupported Windows command characters; use ORCA_BLUEPRINT_INPUTS_JSON instead'
      )
    }
    return `"${value}"`
  })
}

function instantiateNode(
  node: BlueprintNode,
  repoPath: string | null,
  git: boolean
): Partial<WorkflowNodeSpec> & { nodeId: string } {
  const readonly = node.nodeKind === 'ai' && node.readonly
  const requested = node.nodeKind === 'human_gate' ? 'none' : node.workspacePolicy
  let workspacePolicy =
    requested ?? (readonly ? 'readonly_base' : repoPath ? 'isolated_worktree' : 'ephemeral_dir')
  if (readonly) {
    workspacePolicy = git ? 'readonly_base' : 'none'
  }
  if (!git && workspacePolicy === 'isolated_worktree') {
    workspacePolicy = 'ephemeral_dir'
  }
  if (!git && workspacePolicy === 'readonly_base') {
    workspacePolicy = 'none'
  }
  return {
    nodeId: node.nodeId,
    expectedArtifacts: node.expectedArtifacts ?? [],
    title: node.title,
    cliId: node.nodeKind === 'ai' ? node.cliId : 'shell',
    customCommandRef: node.nodeKind === 'ai' ? (node.customCommandRef ?? null) : null,
    model: node.nodeKind === 'ai' ? node.model : null,
    effort: node.nodeKind === 'ai' ? node.effort : null,
    prompt:
      node.nodeKind === 'ai'
        ? node.prompt
        : node.nodeKind === 'shell'
          ? node.command
          : node.instructions || node.title,
    workspacePolicy,
    ...(node.nodeKind === 'ai' && node.sessionContinuity
      ? { sessionContinuity: node.sessionContinuity }
      : {}),
    mcpPolicy: readonly ? 'disabled' : 'inherit',
    role: node.rejectPolicy ? 'reviewer' : 'executor',
    approvalPolicy: 'auto',
    hardTimeoutMs:
      node.nodeKind === 'ai' ? (node.hardTimeoutMs ?? 1_800_000) : (node.hardTimeoutMs ?? null)
  }
}

export function initialBlueprintState(
  blueprint: WorkflowBlueprint,
  inputs: Record<string, string>
): BlueprintRuntimeState {
  const resolved: Record<string, string> = {}
  const keys = new Set(blueprint.inputs.map((input) => input.key))
  for (const key of Object.keys(inputs)) {
    if (!keys.has(key)) {
      throw new Error(`Unknown input: ${key}`)
    }
  }
  const selfContained = isBlueprintSelfContained(blueprint)
  const primaryNonDirKey =
    blueprint.inputs.find((f) => f.key === 'goal')?.key ??
    blueprint.inputs.find((f) => f.kind !== 'directory')?.key ??
    null
  for (const input of blueprint.inputs) {
    let value = inputs[input.key] ?? input.defaultValue ?? ''
    if (typeof value !== 'string' || value.length > 16384) {
      throw new Error(`Invalid input: ${input.key}`)
    }
    if (
      !value.trim() &&
      selfContained &&
      input.kind !== 'directory' &&
      input.key === primaryNonDirKey
    ) {
      value = DEFAULT_FIXED_BLUEPRINT_TRIGGER
    }
    if (input.required && !value.trim()) {
      throw new Error(`Required input: ${input.key}`)
    }
    resolved[input.key] = value
  }
  return {
    transitioning: false,
    blueprintId: blueprint.blueprintId,
    blueprint,
    inputs: resolved,
    stageIndex: 0,
    generation: 0,
    rejectCounts: {},
    rejectHistory: [],
    rejectReasons: {},
    activeRejectEdge: null,
    pendingReject: null,
    circuitBreaker: null,
    gateDecisions: [],
    attempts: []
  }
}

export type BlueprintSessionLink = {
  threadId: string
  roundIndex: number
  sessionId: string
  rollingContext: string | null
}

export async function instantiateBlueprintRun(
  engine: WorkflowEngine,
  blueprint: WorkflowBlueprint,
  params: WorkflowBlueprintRunParams,
  link?: BlueprintSessionLink
): Promise<string> {
  const state = initialBlueprintState(blueprint, params.inputs)
  if (link?.rollingContext) {
    state.rollingContext = link.rollingContext
  }
  const directory = blueprint.inputs.find((input) => input.kind === 'directory')
  const repoPath =
    (params.repoPath ?? (directory ? state.inputs[directory.key] : null))?.trim() || null
  let baseCommitSha: string | null = null
  if (repoPath) {
    const info = await stat(repoPath).catch(() => null)
    if (!info?.isDirectory()) {
      throw new Error(`Directory does not exist on runtime host: ${repoPath}`)
    }
    baseCommitSha = await engine.sandbox.resolveCommitSha(repoPath, 'HEAD').catch(() => null)
  }
  const nodes = blueprint.stages.flatMap((stage) =>
    stage.nodes.map((node) => instantiateNode(node, repoPath, Boolean(baseCommitSha)))
  )
  const edges = blueprint.stages.flatMap((stage, index) =>
    index === 0
      ? []
      : blueprint.stages[index - 1].nodes.flatMap((from) =>
          stage.nodes.map((to) => ({
            edgeId: `edge_${from.nodeId}_${to.nodeId}`.slice(0, 53),
            from: from.nodeId,
            to: to.nodeId,
            transfer: {
              includeGitDiff: true,
              applyPatchToWorkspace: false,
              includeSummary: true,
              artifactNames: [],
              maxDiffBytes: 32768
            }
          }))
        )
  )
  edges.forEach((edge, index) => {
    edge.edgeId = `edge_blueprint_${index}`
  })
  const spec = normalizeWorkflowSessionSpec({
    sessionId: link?.sessionId ?? generateLowercaseId('sess'),
    runId: generateLowercaseId('run'),
    ...(link ? { threadId: link.threadId, roundIndex: link.roundIndex } : {}),
    title: params.title || blueprint.name,
    mode: 'dag_workflow',
    ...(blueprint.executionSpace ? { executionSpace: blueprint.executionSpace } : {}),
    repoPath,
    baseRef: baseCommitSha ? 'HEAD' : null,
    baseCommitSha,
    nodes,
    edges,
    concurrencyLimit: Math.max(...blueprint.stages.map((stage) => stage.nodes.length))
  })
  const valid = validateWorkflowSessionSpec(spec, {
    registeredCustomRefs: engine.adapters.getRegisteredCustomRefs()
  })
  if (!valid.ok) {
    throw new Error(valid.errors.join('; '))
  }
  persistBlueprintRun(engine, valid.spec, state, baseCommitSha, link)
  return valid.spec.runId
}

function persistBlueprintRun(
  engine: WorkflowEngine,
  spec: WorkflowSessionSpec,
  state: BlueprintRuntimeState,
  baseCommitSha: string | null,
  link?: BlueprintSessionLink
): void {
  state.workspaceTrack = selectWorkspaceTrack({
    git: Boolean(baseCommitSha),
    executionSpace: state.blueprint.executionSpace,
    blueprintTitle: state.blueprint.name,
    blueprintDescription: state.blueprint.description,
    stages: state.blueprint.stages.map((stage) => ({
      nodes: stage.nodes.map((node) => ({
        nodeKind: node.nodeKind,
        readonly: 'readonly' in node ? node.readonly : undefined,
        sessionContinuity: node.nodeKind === 'ai' ? node.sessionContinuity : undefined,
        title: node.title,
        prompt: node.nodeKind === 'ai' ? node.prompt : undefined,
        command: node.nodeKind === 'shell' ? node.command : undefined
      }))
    }))
  })
  const now = new Date().toISOString()
  const run: WorkflowRunRecord = {
    runId: spec.runId,
    sessionId: link?.sessionId ?? spec.sessionId,
    threadId: link?.threadId ?? spec.threadId ?? spec.runId,
    roundIndex: link?.roundIndex ?? spec.roundIndex ?? 1,
    title: spec.title,
    mode: spec.mode,
    repoPath: spec.repoPath,
    baseRef: spec.baseRef,
    baseCommitSha,
    concurrencyLimit: spec.concurrencyLimit,
    state: 'Running',
    spec,
    createdAt: now,
    updatedAt: now
  }
  const events = engine.db.transaction(() => {
    engine.db.insertRun(run)
    for (const node of spec.nodes) {
      engine.db.upsertNode(createInitialNodeRecord(run.runId, node.nodeId), now)
    }
    engine.db.blueprints.saveState(run.runId, state, now)
    return [
      engine.db.appendEvent(
        run.runId,
        'run.lifecycle',
        { state: 'Running', blueprintId: state.blueprintId },
        now
      )
    ]
  })
  engine.broadcastEvents(events)
}
