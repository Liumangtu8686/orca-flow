import type {
  BlueprintNode,
  WorkflowBlueprint
} from '../../../../../shared/workflow/workflow-phase6a-types'
import {
  convertPlannedStagesToBlueprintStages,
  deriveConciseBlueprintTitle
} from '../../../../../shared/workflow/workflow-blueprint-planner'
import type {
  CliRadarEntry,
  NodeSessionContinuity,
  WorkflowCliId,
  WorkflowEffort
} from '../../../../../shared/workflow/workflow-types'
import { friendlyCliToolName } from '../../../../../shared/workflow/workflow-error-copy'
import { pickDefaultAiTarget } from './blueprint-distill'

export { convertPlannedStagesToBlueprintStages, deriveConciseBlueprintTitle }

export function summarizeBlueprintForPlanner(blueprint: WorkflowBlueprint): string {
  return blueprint.stages
    .map((stage, idx) => {
      const nodeSummary = stage.nodes
        .map((n) => {
          if (n.nodeKind === 'shell') {
            return `${n.title}[脚本:${n.command.slice(0, 40)}]`
          }
          if (n.nodeKind === 'human_gate') {
            const back = n.rejectPolicy ? `,驳回退回:${n.rejectPolicy.targetNodeId}` : ''
            return `${n.title}[人工门禁${back}]`
          }
          const modelSuffix = n.model ? `/${n.model}` : ''
          const continuityTag = n.sessionContinuity === 'continue_track' ? ',沿用主会话' : ''
          const back = n.rejectPolicy ? `,退回:${n.rejectPolicy.targetNodeId}` : ''
          return `${n.title}[${n.cliId}${modelSuffix}${n.readonly ? ',只读' : ''}${continuityTag}${back}]`
        })
        .join(' + ')
      return `阶段${idx + 1}(${stage.title}): ${nodeSummary}`
    })
    .join('\n')
}

export type BlueprintModelChoice = {
  value: string
  label: string
  cliId: Exclude<WorkflowCliId, 'shell'>
  model: string | null
  installed: boolean
}

export type BlueprintNodeFormDraft = {
  title: string
  nodeKind: BlueprintNode['nodeKind']
  aiCliId: Exclude<WorkflowCliId, 'shell'>
  aiModel: string | null
  aiEffort: WorkflowEffort
  aiReadonly: boolean
  aiSessionContinuity: NodeSessionContinuity
  prompt: string
  command: string
  instructions: string
  rejectTarget: string
  maxLoops: number
}

export function buildBlueprintModelChoices(
  clis: readonly CliRadarEntry[],
  currentCliId: Exclude<WorkflowCliId, 'shell'>,
  currentModel: string | null
): BlueprintModelChoice[] {
  const cliById = new Map(clis.map((c) => [c.id, c]))
  const hasRadarData = clis.length > 0
  const choices: BlueprintModelChoice[] = []
  const seen = new Set<string>()
  const pushChoice = (
    cliId: Exclude<WorkflowCliId, 'shell'>,
    model: string | null,
    displayLabel?: string
  ): void => {
    const val = `${cliId}::${model ?? ''}`
    if (seen.has(val)) {
      return
    }
    seen.add(val)
    const entry = cliById.get(cliId)
    const installed = !hasRadarData || cliId === 'custom' || Boolean(entry?.installed)
    const modelText = displayLabel?.trim() || model
    const baseLabel = modelText
      ? `${friendlyCliToolName(cliId)} · ${modelText}`
      : `${friendlyCliToolName(cliId)} · 默认模型`
    choices.push({
      value: val,
      label: installed ? baseLabel : `${baseLabel}（本机未安装）`,
      cliId,
      model,
      installed
    })
  }

  const installedClis = clis.filter(
    (cli) => cli.id !== 'shell' && cli.id !== 'custom' && cli.adapterRegistered && cli.installed
  )
  const currentIsInstalledListed = installedClis.some(
    (cli) =>
      cli.id === currentCliId &&
      (cli.availableModels.length === 0
        ? (cli.defaultModel ?? null) === currentModel
        : cli.availableModels.some((m) => m.id === currentModel))
  )

  // Only echo the current selection first when it is missing locally or absent from probed catalogs.
  if (!currentIsInstalledListed) {
    pushChoice(currentCliId, currentModel)
  }

  for (const cli of installedClis) {
    const id = cli.id as Exclude<WorkflowCliId, 'shell'>
    if (cli.availableModels.length === 0) {
      pushChoice(id, cli.defaultModel)
    } else {
      for (const m of cli.availableModels) {
        pushChoice(id, m.id, m.label)
      }
    }
  }
  return choices
}

export function toInitialNodeFormDraft(
  node: BlueprintNode,
  clis: readonly CliRadarEntry[]
): BlueprintNodeFormDraft {
  const defaultTarget = pickDefaultAiTarget(clis)
  return {
    title: node.title,
    nodeKind: node.nodeKind,
    aiCliId: node.nodeKind === 'ai' ? node.cliId : defaultTarget.cliId,
    aiModel: node.nodeKind === 'ai' ? node.model : defaultTarget.model,
    aiEffort: node.nodeKind === 'ai' ? node.effort : defaultTarget.effort,
    aiReadonly: node.nodeKind === 'ai' ? node.readonly : false,
    aiSessionContinuity:
      node.nodeKind === 'ai' && node.sessionContinuity === 'continue_track'
        ? 'continue_track'
        : 'fresh',
    prompt: node.nodeKind === 'ai' ? node.prompt : '{{input.goal}}',
    command: node.nodeKind === 'shell' ? node.command : 'echo ok',
    instructions: node.nodeKind === 'human_gate' ? (node.instructions ?? '') : '',
    rejectTarget: node.rejectPolicy?.targetNodeId ?? '',
    maxLoops: node.rejectPolicy?.maxLoops ?? 2
  }
}

/** Builds a schema-valid BlueprintNode while strictly preserving all unedited optional fields. */
export function buildUpdatedBlueprintNode(
  baseNode: BlueprintNode,
  draft: BlueprintNodeFormDraft,
  validUpstreamIds: ReadonlySet<string>
): BlueprintNode | null {
  const trimmedTitle = draft.title.trim()
  if (!trimmedTitle) {
    return null
  }
  const rejectPolicy =
    draft.rejectTarget && validUpstreamIds.has(draft.rejectTarget)
      ? {
          targetNodeId: draft.rejectTarget,
          maxLoops: Math.max(1, Math.min(10, draft.maxLoops))
        }
      : null
  const preservedArtifacts = baseNode.expectedArtifacts
    ? { expectedArtifacts: baseNode.expectedArtifacts }
    : {}

  if (draft.nodeKind === 'shell') {
    const preservedShellWorkspace =
      baseNode.nodeKind === 'shell' && baseNode.workspacePolicy
        ? { workspacePolicy: baseNode.workspacePolicy }
        : {}
    return {
      ...preservedArtifacts,
      ...preservedShellWorkspace,
      nodeId: baseNode.nodeId,
      title: trimmedTitle,
      nodeKind: 'shell',
      command: draft.command.trim() || 'echo ok',
      rejectPolicy
    }
  }
  if (draft.nodeKind === 'human_gate') {
    return {
      ...preservedArtifacts,
      nodeId: baseNode.nodeId,
      title: trimmedTitle,
      nodeKind: 'human_gate',
      instructions: draft.instructions.trim() || undefined,
      rejectPolicy
    }
  }
  const preservedAiFields =
    baseNode.nodeKind === 'ai'
      ? {
          ...(baseNode.customCommandRef !== undefined && draft.aiCliId === baseNode.cliId
            ? { customCommandRef: baseNode.customCommandRef }
            : {}),
          ...(baseNode.workspacePolicy ? { workspacePolicy: baseNode.workspacePolicy } : {})
        }
      : {}
  return {
    ...preservedArtifacts,
    ...preservedAiFields,
    nodeId: baseNode.nodeId,
    title: trimmedTitle,
    nodeKind: 'ai',
    cliId: draft.aiCliId,
    model: draft.aiModel,
    effort: draft.aiEffort,
    prompt: draft.prompt.trim() || '{{input.goal}}',
    readonly: draft.aiReadonly,
    ...(draft.aiSessionContinuity === 'continue_track'
      ? { sessionContinuity: 'continue_track' as const }
      : { sessionContinuity: 'fresh' as const }),
    rejectPolicy
  }
}
