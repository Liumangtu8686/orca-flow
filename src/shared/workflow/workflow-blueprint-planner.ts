import type { BlueprintInput, BlueprintNode, BlueprintStage } from './workflow-phase6a-types'
import type {
  CliRadarEntry,
  WorkflowCliId,
  WorkflowEffort,
  WorkflowTemplateStageSpec
} from './workflow-types'

export const DRAFT_BLUEPRINT_ID = 'draft_new' as const
export const DEFAULT_DRAFT_BLUEPRINT_NAME = '未命名工作模式'

export const DEFAULT_BLUEPRINT_INPUTS: BlueprintInput[] = [
  {
    key: 'goal',
    label: '任务需求',
    kind: 'textarea',
    required: true,
    placeholder: '输入本次任务需求，按上方流程运行…'
  },
  {
    key: 'directory',
    label: '目标仓库（可选）',
    kind: 'directory',
    required: false,
    placeholder: '留空则无需绑定本地仓库'
  }
]

export function isDefaultDraftBlueprintName(name: string): boolean {
  const trimmed = name.trim()
  return (
    !trimmed ||
    trimmed === DEFAULT_DRAFT_BLUEPRINT_NAME ||
    new RegExp(`^${DEFAULT_DRAFT_BLUEPRINT_NAME}\\s+\\d+$`).test(trimmed)
  )
}

export function pickUniqueBlueprintName(baseName: string, existingNames: Iterable<string>): string {
  const trimmed = baseName.trim() || DEFAULT_DRAFT_BLUEPRINT_NAME
  const used = new Set<string>()
  for (const name of existingNames) {
    const normalized = name.trim()
    if (normalized) {
      used.add(normalized)
    }
  }
  if (!used.has(trimmed)) {
    return trimmed
  }
  let idx = 2
  while (used.has(`${trimmed} ${idx}`)) {
    idx += 1
  }
  return `${trimmed} ${idx}`
}

export function deriveConciseBlueprintTitle(
  plannedTitle: string | null | undefined,
  rawPrompt: string
): string {
  const fromPlan = (plannedTitle ?? '')
    .replace(/[《》「」【】"']/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (fromPlan && fromPlan !== DEFAULT_DRAFT_BLUEPRINT_NAME) {
    return fromPlan.slice(0, 22)
  }
  const firstClause = rawPrompt
    .replace(/^(请|帮我|我想|做一个|生成一个|搭建一个|设计一个|创建一个)/, '')
    .split(/[，。！？\n;；]/)[0]
    ?.trim()
  if (firstClause && firstClause.length >= 2) {
    return firstClause.slice(0, 20)
  }
  return DEFAULT_DRAFT_BLUEPRINT_NAME
}

export function slugNodeId(raw: string, fallback: string, used: Set<string>): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '_')
    .replace(/^[^a-z]+/, '')
    .slice(0, 24)
  const base = cleaned.length >= 2 ? cleaned : fallback
  let candidate = base
  let idx = 2
  while (used.has(candidate)) {
    candidate = `${base.slice(0, 24)}_${idx}`
    idx += 1
  }
  used.add(candidate)
  return candidate
}

export function slugStageId(raw: string, fallback: string, used: Set<string>): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '_')
    .replace(/^[^a-z]+/, '')
    .slice(0, 48)
  const base = cleaned.length >= 2 ? cleaned : fallback
  let candidate = base
  let idx = 2
  while (used.has(candidate)) {
    candidate = `${base.slice(0, 48)}_${idx}`
    idx += 1
  }
  used.add(candidate)
  return candidate
}

export function pickDefaultAiTarget(
  clis: readonly CliRadarEntry[],
  opts: { readonlyRequired?: boolean } = {}
): {
  cliId: Exclude<WorkflowCliId, 'shell'>
  model: string | null
  effort: WorkflowEffort
} {
  const aiClis = clis.filter((c) => c.adapterRegistered && c.id !== 'shell' && c.id !== 'custom')
  const installed = aiClis.filter((c) => c.installed)
  const pickFrom = (pool: readonly CliRadarEntry[]): CliRadarEntry | null => {
    if (opts.readonlyRequired) {
      return (
        pool.find((c) => c.online && c.capabilities.readonlySupported) ??
        pool.find((c) => c.capabilities.readonlySupported) ??
        null
      )
    }
    return pool.find((c) => c.online) ?? pool[0] ?? null
  }
  const chosen =
    pickFrom(installed) ??
    installed.find((c) => c.online) ??
    installed[0] ??
    pickFrom(aiClis) ??
    aiClis[0] ??
    null
  if (chosen) {
    const cliId = chosen.id as Exclude<WorkflowCliId, 'shell'>
    const model = chosen.defaultModel ?? chosen.availableModels[0]?.id ?? null
    const effort: WorkflowEffort = chosen.supportedEfforts.includes('medium')
      ? 'medium'
      : (chosen.supportedEfforts[0] ?? null)
    return { cliId, model, effort }
  }
  return { cliId: 'codex', model: 'gpt-6.1-sol', effort: 'medium' }
}

function sanitizeTemplateVariables(text: string, allowedInputKeys: ReadonlySet<string>): string {
  return text.replace(/\{\{([^{}]+)\}\}/g, (full, rawVar: string) => {
    const variable = rawVar.trim()
    if (variable === 'prev.summary' || variable === 'reject.reason') {
      return full
    }
    if (variable.startsWith('input.') && allowedInputKeys.has(variable.slice(6))) {
      return full
    }
    return ''
  })
}

/** Ensures all rejectPolicy targets strictly point upstream and strips unknown template variables. */
export function sanitizeBlueprintStages(
  stages: readonly BlueprintStage[],
  allowedInputKeys: ReadonlySet<string> = new Set(['goal', 'directory'])
): BlueprintStage[] {
  const stageIndexByNodeId = new Map<string, number>()
  stages.forEach((stage, idx) => {
    for (const node of stage.nodes) {
      stageIndexByNodeId.set(node.nodeId, idx)
    }
  })

  return stages.map((stage, stageIdx) => ({
    ...stage,
    nodes: stage.nodes.map((node) => {
      const targetStageIdx = node.rejectPolicy
        ? stageIndexByNodeId.get(node.rejectPolicy.targetNodeId)
        : undefined
      const validReject =
        node.rejectPolicy && targetStageIdx !== undefined && targetStageIdx < stageIdx
          ? {
              targetNodeId: node.rejectPolicy.targetNodeId,
              maxLoops: Math.max(1, Math.min(10, Math.round(node.rejectPolicy.maxLoops)))
            }
          : null

      if (node.nodeKind === 'ai') {
        const cleanedPrompt = sanitizeTemplateVariables(node.prompt, allowedInputKeys).trim()
        return { ...node, prompt: cleanedPrompt || '{{input.goal}}', rejectPolicy: validReject }
      }
      if (node.nodeKind === 'shell') {
        const cleanedCmd = sanitizeTemplateVariables(node.command, allowedInputKeys).trim()
        return { ...node, command: cleanedCmd || 'echo ok', rejectPolicy: validReject }
      }
      const cleanedInstructions = node.instructions
        ? sanitizeTemplateVariables(node.instructions, allowedInputKeys).trim()
        : undefined
      return { ...node, instructions: cleanedInstructions || undefined, rejectPolicy: validReject }
    })
  }))
}

export function buildAiPromptWithGoalRef(rawPrompt: string, stageIndex: number): string {
  const cleaned = rawPrompt.trim()
  const hasGoal = cleaned.includes('{{input.goal}}')
  const hasPrev = cleaned.includes('{{prev.summary}}')
  if (!cleaned) {
    return stageIndex === 0
      ? '{{input.goal}}\n退回说明：{{reject.reason}}'
      : '基于任务需求与上一阶段结果继续推进：\n{{input.goal}}\n上阶段摘要：{{prev.summary}}'
  }
  const parts = [cleaned]
  if (!hasGoal) {
    parts.push('任务需求：{{input.goal}}')
  }
  if (stageIndex > 0 && !hasPrev) {
    parts.push('上阶段摘要：{{prev.summary}}')
  }
  if (stageIndex === 0 && !cleaned.includes('{{reject.reason}}')) {
    parts.push('退回说明：{{reject.reason}}')
  }
  return parts.join('\n')
}

const SHELL_ACTION_VERB_RE =
  /\b(?:fetch|pull|merge|push|commit|tag|publish|launch|preview|install|setup|bootstrap|deploy|rebase|stash|checkout)\b|拉取|合并|安装|依赖|预览|启动|发布|打标|推送|提交|部署|自举/i
const SHELL_GATE_VERB_RE =
  /\b(?:gate|gates|run-gates|check|checks|test|tests|vitest|lint|oxlint|oxfmt|typecheck|tsc|build|verify|audit)\b|门禁|校验|检查|测试|验证|质检|审核|复核/i

function isShellGateNode(title: string, command: string): boolean {
  const combined = `${title} ${command}`
  if (SHELL_GATE_VERB_RE.test(combined)) {
    return true
  }
  if (SHELL_ACTION_VERB_RE.test(combined)) {
    return false
  }
  return false
}

function findNearestUpstreamMutableAiNodeId(
  stages: readonly BlueprintStage[],
  upToStageIdx: number
): string | null {
  for (let s = Math.min(upToStageIdx, stages.length) - 1; s >= 0; s -= 1) {
    const stage = stages[s]
    if (!stage) {
      continue
    }
    for (let n = stage.nodes.length - 1; n >= 0; n -= 1) {
      const candidate = stage.nodes[n]
      if (candidate?.nodeKind === 'ai' && !candidate.readonly) {
        return candidate.nodeId
      }
    }
  }
  return null
}

function resolvePlannedRejectTarget(
  rawTarget: string,
  curStageIdx: number,
  stages: readonly BlueprintStage[],
  refsByLower: ReadonlyMap<string, { nodeId: string; stageIdx: number }>
): string | null {
  const key = rawTarget.trim().toLowerCase()
  if (!key) {
    return null
  }
  const direct = refsByLower.get(key)
  if (direct && direct.stageIdx < curStageIdx) {
    return direct.nodeId
  }
  if (key === 'prev' || key === 'previous' || key === '上一步') {
    const prevStage = stages[curStageIdx - 1]
    return prevStage?.nodes[0]?.nodeId ?? null
  }
  for (let s = curStageIdx - 1; s >= 0; s -= 1) {
    for (const candidate of stages[s]?.nodes ?? []) {
      const titleLower = candidate.title.trim().toLowerCase()
      if (titleLower === key || titleLower.includes(key) || candidate.nodeId === key) {
        return candidate.nodeId
      }
    }
  }
  return null
}

/** Converts WorkflowDraftPlanner stages into validated Blueprint stages without auto-running. */
export function convertPlannedStagesToBlueprintStages(
  plannedStages: readonly WorkflowTemplateStageSpec[],
  allowedInputKeys: ReadonlySet<string> = new Set(['goal', 'directory']),
  clis: readonly CliRadarEntry[] = []
): BlueprintStage[] {
  const cliById = new Map(clis.map((c) => [c.id, c]))
  const hasAnyInstalledCli = clis.some(
    (c) => c.adapterRegistered && c.installed && c.id !== 'shell' && c.id !== 'custom'
  )
  const usedStageIds = new Set<string>()
  const usedNodeIds = new Set<string>()
  const stages: BlueprintStage[] = []
  const refsByLower = new Map<string, { nodeId: string; stageIdx: number }>()

  plannedStages.forEach((rawStage, stageIdx) => {
    const nodes: BlueprintNode[] = []
    let wantsHumanGate = false
    const currentStageIdx = stages.length

    for (const rawNode of rawStage.nodes) {
      if (rawNode.approvalPolicy === 'after_run' || rawNode.approvalPolicy === 'both') {
        wantsHumanGate = true
      }
      const preferredId = rawNode.nodeId?.trim() || rawNode.title
      const nodeId = slugNodeId(preferredId, `step_${stageIdx + 1}`, usedNodeIds)
      refsByLower.set(nodeId.toLowerCase(), { nodeId, stageIdx: currentStageIdx })
      if (rawNode.nodeId?.trim()) {
        refsByLower.set(rawNode.nodeId.trim().toLowerCase(), { nodeId, stageIdx: currentStageIdx })
      }
      refsByLower.set(rawNode.title.trim().toLowerCase(), { nodeId, stageIdx: currentStageIdx })

      const explicitNullReject = rawNode.rejectTargetNodeId === null
      const explicitTarget =
        typeof rawNode.rejectTargetNodeId === 'string' && rawNode.rejectTargetNodeId.trim()
          ? resolvePlannedRejectTarget(
              rawNode.rejectTargetNodeId,
              currentStageIdx,
              stages,
              refsByLower
            )
          : null
      const maxLoops = Math.max(1, Math.min(10, Math.round(rawNode.maxRejectRounds ?? 2)))
      const nearestAiTarget = findNearestUpstreamMutableAiNodeId(stages, currentStageIdx)

      if (rawNode.cliId === 'shell') {
        // Never interpolate user multiline {{input.goal}} into shell commands (Windows safety).
        const safeCommand = rawNode.prompt.replace(/\{\{\s*input\.goal\s*\}\}/g, '').trim()
        const title = rawNode.title.trim() || '本地校验'
        const resolvedTarget = explicitNullReject
          ? null
          : (explicitTarget ?? (isShellGateNode(title, safeCommand) ? nearestAiTarget : null))
        nodes.push({
          nodeId,
          title,
          nodeKind: 'shell',
          command: safeCommand || 'echo ok',
          rejectPolicy: resolvedTarget ? { targetNodeId: resolvedTarget, maxLoops } : null
        })
      } else {
        const isReviewer =
          rawNode.role === 'reviewer' || rawNode.workspacePolicy === 'readonly_base'
        const readonly = rawNode.workspacePolicy === 'readonly_base' || rawNode.role === 'reviewer'
        const rawCliEntry = rawNode.cliId === 'custom' ? null : (cliById.get(rawNode.cliId) ?? null)
        const needsFallback =
          rawNode.cliId === 'custom' ||
          (hasAnyInstalledCli && Boolean(rawCliEntry && !rawCliEntry.installed))
        const target = needsFallback
          ? pickDefaultAiTarget(clis, { readonlyRequired: readonly })
          : {
              cliId: rawNode.cliId as Exclude<typeof rawNode.cliId, 'shell' | 'custom'>,
              model: rawNode.model ?? null,
              effort: rawNode.effort ?? 'medium'
            }
        const resolvedEntry = cliById.get(target.cliId) ?? null
        const effectiveReadonly =
          readonly && resolvedEntry && !resolvedEntry.capabilities.readonlySupported
            ? false
            : readonly
        const resolvedTarget = explicitNullReject
          ? null
          : (explicitTarget ?? (isReviewer ? nearestAiTarget : null))
        nodes.push({
          nodeId,
          title: rawNode.title.trim() || 'AI 处理',
          nodeKind: 'ai',
          cliId: target.cliId,
          model: target.model,
          effort: target.effort,
          prompt: buildAiPromptWithGoalRef(rawNode.prompt, stageIdx),
          readonly: effectiveReadonly,
          ...(rawNode.sessionContinuity ? { sessionContinuity: rawNode.sessionContinuity } : {}),
          rejectPolicy: resolvedTarget ? { targetNodeId: resolvedTarget, maxLoops } : null
        })
      }
    }

    if (nodes.length > 0) {
      const stageTitle =
        nodes.length === 1
          ? nodes[0]!.title
          : stageIdx === 0
            ? '拆解与实现'
            : `协同处理 ${stageIdx + 1}`
      stages.push({
        stageId: slugStageId(`stage_${stageIdx + 1}`, `stage_${stageIdx + 1}`, usedStageIds),
        title: stageTitle,
        nodes
      })
    }

    if (wantsHumanGate && stages.length > 0) {
      const gateStageIdx = stages.length
      const gateTarget = findNearestUpstreamMutableAiNodeId(stages, gateStageIdx)
      const isFinalStage = stageIdx === plannedStages.length - 1
      stages.push({
        stageId: slugStageId(
          isFinalStage ? 'stage_approval' : `stage_approval_${stageIdx + 1}`,
          `stage_approval_${stageIdx + 1}`,
          usedStageIds
        ),
        title: isFinalStage ? '人工拍板' : '人工确认卡点',
        nodes: [
          {
            nodeId: slugNodeId(
              isFinalStage ? 'human_gate' : `human_gate_${stageIdx + 1}`,
              `gate_${stageIdx + 1}`,
              usedNodeIds
            ),
            title: isFinalStage ? '人工复核并放行' : '人工确认后继续',
            nodeKind: 'human_gate',
            rejectPolicy: gateTarget ? { targetNodeId: gateTarget, maxLoops: 2 } : null
          }
        ]
      })
    }
  })

  return sanitizeBlueprintStages(stages, allowedInputKeys)
}
