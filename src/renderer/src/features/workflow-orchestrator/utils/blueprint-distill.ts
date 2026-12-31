import {
  UNGROUPED_BLUEPRINT_GROUP_ID,
  type BlueprintNode,
  type BlueprintStage,
  type WorkflowBlueprint,
  type WorkflowBlueprintDefinition
} from '../../../../../shared/workflow/workflow-phase6a-types'
import {
  buildAiPromptWithGoalRef,
  DEFAULT_BLUEPRINT_INPUTS,
  DEFAULT_DRAFT_BLUEPRINT_NAME,
  DRAFT_BLUEPRINT_ID,
  isDefaultDraftBlueprintName,
  pickDefaultAiTarget,
  pickUniqueBlueprintName,
  sanitizeBlueprintStages,
  slugNodeId,
  slugStageId
} from '../../../../../shared/workflow/workflow-blueprint-planner'
import type {
  CliRadarEntry,
  WorkflowRunSnapshot
} from '../../../../../shared/workflow/workflow-types'

export {
  buildAiPromptWithGoalRef,
  DEFAULT_BLUEPRINT_INPUTS,
  DEFAULT_DRAFT_BLUEPRINT_NAME,
  DRAFT_BLUEPRINT_ID,
  isDefaultDraftBlueprintName,
  pickDefaultAiTarget,
  pickUniqueBlueprintName,
  sanitizeBlueprintStages,
  slugNodeId,
  slugStageId
}

export function createEmptyDraftBlueprint(
  groupId: string = UNGROUPED_BLUEPRINT_GROUP_ID,
  existingNames: Iterable<string> = [],
  workspaceBinding: WorkflowBlueprintDefinition['workspaceBinding'] = null
): WorkflowBlueprint {
  const now = new Date().toISOString()
  return {
    blueprintId: DRAFT_BLUEPRINT_ID,
    groupId: groupId || UNGROUPED_BLUEPRINT_GROUP_ID,
    name: pickUniqueBlueprintName(DEFAULT_DRAFT_BLUEPRINT_NAME, existingNames),
    description: '',
    workspaceBinding: workspaceBinding ?? null,
    sortOrder: 0,
    isBuiltin: false,
    revision: 0,
    createdAt: now,
    updatedAt: now,
    inputs: DEFAULT_BLUEPRINT_INPUTS.map((i) => ({ ...i })),
    stages: []
  }
}

export function extractBlueprintDefinition(
  blueprint: WorkflowBlueprint
): WorkflowBlueprintDefinition {
  return {
    groupId: blueprint.groupId,
    name: blueprint.name,
    description: blueprint.description,
    ...(blueprint.executionSpace ? { executionSpace: blueprint.executionSpace } : {}),
    ...(blueprint.workspaceBinding !== undefined
      ? { workspaceBinding: blueprint.workspaceBinding }
      : {}),
    sortOrder: blueprint.sortOrder,
    inputs: blueprint.inputs,
    stages: blueprint.stages
  }
}

export function createDefaultBlueprintNode(
  existingStages: readonly BlueprintStage[],
  clis: readonly CliRadarEntry[],
  titleOverride?: string
): BlueprintNode {
  const usedIds = new Set(existingStages.flatMap((s) => s.nodes.map((n) => n.nodeId)))
  const totalCount = usedIds.size + 1
  const nodeId = slugNodeId(`step_${totalCount}`, `step_${totalCount}`, usedIds)
  const target = pickDefaultAiTarget(clis)
  return {
    nodeId,
    title: titleOverride?.trim() || `处理步骤 ${totalCount}`,
    nodeKind: 'ai',
    cliId: target.cliId,
    model: target.model,
    effort: target.effort,
    prompt: '根据任务需求完成本阶段职责：\n{{input.goal}}\n上阶段参考：{{prev.summary}}',
    readonly: false,
    rejectPolicy: null
  }
}

export function createDefaultBlueprintStage(
  existingStages: readonly BlueprintStage[],
  clis: readonly CliRadarEntry[],
  titleOverride?: string
): BlueprintStage {
  const usedStageIds = new Set(existingStages.map((s) => s.stageId))
  const nextNum = existingStages.length + 1
  const stageId = slugStageId(`stage_${nextNum}`, `stage_${nextNum}`, usedStageIds)
  const node = createDefaultBlueprintNode(existingStages, clis)
  return {
    stageId,
    title: titleOverride?.trim() || `阶段 ${nextNum}`,
    nodes: [node]
  }
}

/** Removes a node from stages and cleans any downstream rejectPolicy pointing to it. */
export function removeBlueprintNodeFromStages(
  stages: readonly BlueprintStage[],
  stageId: string,
  nodeId: string,
  allowedInputKeys?: ReadonlySet<string>
): { stages: BlueprintStage[]; emptiedStageId: string | null } {
  let emptiedStageId: string | null = null
  const updated = stages.map((stage) => {
    if (stage.stageId !== stageId) {
      return stage
    }
    const remaining = stage.nodes.filter((n) => n.nodeId !== nodeId)
    if (remaining.length === 0) {
      emptiedStageId = stage.stageId
    }
    return { ...stage, nodes: remaining }
  })
  return { stages: sanitizeBlueprintStages(updated, allowedInputKeys), emptiedStageId }
}

/** Converts a completed solo/autonomous run into a valid reusable Blueprint definition. */
export function distillRunSnapshotToBlueprint(
  snapshot: WorkflowRunSnapshot,
  groupId: string = UNGROUPED_BLUEPRINT_GROUP_ID,
  clis: readonly CliRadarEntry[] = []
): WorkflowBlueprintDefinition {
  const usedIds = new Set<string>()
  const specById = new Map(snapshot.run.spec.nodes.map((n) => [n.nodeId, n]))
  const stages: BlueprintStage[] = []
  const autonomousSteps = (snapshot.autonomous?.steps ?? []).filter(
    (s) => s.kind === 'dispatch' && s.nodeIds.length > 0
  )

  if (autonomousSteps.length > 0) {
    autonomousSteps.forEach((step, idx) => {
      const nodes: BlueprintNode[] = []
      for (const nodeId of step.nodeIds) {
        const spec = specById.get(nodeId)
        if (!spec) {
          continue
        }
        const safeId = slugNodeId(spec.nodeId, `step_${idx + 1}`, usedIds)
        nodes.push(
          spec.cliId === 'shell'
            ? {
                nodeId: safeId,
                title: spec.title,
                nodeKind: 'shell',
                command: spec.prompt.trim() || 'echo ok'
              }
            : {
                nodeId: safeId,
                title: spec.title,
                nodeKind: 'ai',
                cliId: spec.cliId,
                model: spec.model,
                effort: spec.effort,
                prompt: buildAiPromptWithGoalRef(
                  spec.cleanPrompt?.trim() || spec.prompt.trim(),
                  idx
                ),
                readonly: spec.workspacePolicy === 'readonly_base'
              }
        )
      }
      if (nodes.length > 0) {
        stages.push({ stageId: `stage_${idx + 1}`, title: step.title || `阶段 ${idx + 1}`, nodes })
      }
    })
  } else {
    const first = snapshot.run.spec.nodes[0]
    if (first) {
      const safeId = slugNodeId(first.nodeId, 'main_step', usedIds)
      stages.push({
        stageId: 'stage_1',
        title: '核心处理',
        nodes:
          first.cliId === 'shell'
            ? [
                {
                  nodeId: safeId,
                  title: first.title || '命令执行',
                  nodeKind: 'shell',
                  command: first.prompt.trim() || 'echo ok'
                }
              ]
            : [
                {
                  nodeId: safeId,
                  title: first.title || 'AI 执行',
                  nodeKind: 'ai',
                  cliId: first.cliId,
                  model: first.model,
                  effort: first.effort,
                  prompt: '{{input.goal}}',
                  readonly: first.workspacePolicy === 'readonly_base'
                }
              ]
      })
    }
  }

  if (stages.length === 0) {
    const fallbackTarget = pickDefaultAiTarget(clis)
    stages.push({
      stageId: 'stage_1',
      title: '拆解与实现',
      nodes: [
        {
          nodeId: 'implement',
          title: '核心执行',
          nodeKind: 'ai',
          cliId: fallbackTarget.cliId,
          model: fallbackTarget.model,
          effort: fallbackTarget.effort,
          prompt: '{{input.goal}}',
          readonly: false
        }
      ]
    })
  }

  const nearestAi = (() => {
    for (let s = stages.length - 1; s >= 0; s -= 1) {
      for (let n = stages[s]!.nodes.length - 1; n >= 0; n -= 1) {
        const candidate = stages[s]!.nodes[n]
        if (candidate?.nodeKind === 'ai' && !candidate.readonly) {
          return candidate.nodeId
        }
      }
    }
    return stages.at(-1)?.nodes[0]?.nodeId ?? stages[0]!.nodes[0]!.nodeId
  })()

  stages.push({
    stageId: `stage_${stages.length + 1}`,
    title: '人工拍板',
    nodes: [
      {
        nodeId: slugNodeId('human_review', 'gate_final', usedIds),
        title: '审阅结果并放行',
        nodeKind: 'human_gate',
        rejectPolicy: { targetNodeId: nearestAi, maxLoops: 2 }
      }
    ]
  })

  return {
    groupId: groupId || UNGROUPED_BLUEPRINT_GROUP_ID,
    name: `${snapshot.run.title.slice(0, 32) || '提炼工作模式'}`,
    description: '由单聊会话提炼生成的可复用工作模式',
    sortOrder: 0,
    inputs: DEFAULT_BLUEPRINT_INPUTS.map((i) => ({ ...i })),
    stages: sanitizeBlueprintStages(stages)
  }
}

export function buildStarterBlueprintDefinition(
  groupId: string,
  name: string,
  description: string,
  clis: readonly CliRadarEntry[] = []
): WorkflowBlueprintDefinition {
  const target = pickDefaultAiTarget(clis)
  return {
    groupId: groupId || UNGROUPED_BLUEPRINT_GROUP_ID,
    name: name.trim() || DEFAULT_DRAFT_BLUEPRINT_NAME,
    description: description.trim() || '自定义工作模式',
    sortOrder: 0,
    inputs: DEFAULT_BLUEPRINT_INPUTS.map((i) => ({ ...i })),
    stages: [
      {
        stageId: 'stage_1',
        title: '核心执行',
        nodes: [
          {
            nodeId: 'execute',
            title: '方案与实现',
            nodeKind: 'ai',
            cliId: target.cliId,
            model: target.model,
            effort: target.effort,
            prompt: '{{input.goal}}\n退回说明：{{reject.reason}}',
            readonly: false
          }
        ]
      },
      {
        stageId: 'stage_2',
        title: '人工拍板',
        nodes: [
          {
            nodeId: 'approve_gate',
            title: '人工复核放行',
            nodeKind: 'human_gate',
            rejectPolicy: { targetNodeId: 'execute', maxLoops: 2 }
          }
        ]
      }
    ]
  }
}
