import { z } from 'zod'
import { normalizeEffortForModel } from '../../../../shared/workflow/workflow-effort'
import type {
  ApprovalPolicy,
  BlueprintWorkspaceBinding,
  CliRadarEntry,
  NodeMcpPolicy,
  NodeSessionContinuity,
  TemplateEdgeTransferMode,
  WorkflowCliId,
  WorkflowEffort,
  WorkflowExecutionSpace,
  WorkflowNodeRole,
  WorkflowSkillSummary,
  WorkflowTemplateNodeSpec,
  WorkflowTemplateStageSpec,
  WorkspacePolicy
} from '../../../../shared/workflow/workflow-types'
import { formatSkillsCatalogForPlanner } from '../adapters/workflow-skills-bridge'
import { hasParallelWriters, isSerialGitDirectTrack } from '../sandbox/workspace-track'

export type GenerateWorkflowPlanParams = {
  requestId?: string
  blueprintId?: string
  planKind?: 'draft' | 'adjust'
  draftMeta?: {
    groupId?: string
    name?: string
    sortOrder?: number
    workspaceBinding?: BlueprintWorkspaceBinding | null
  }
  prompt: string
  workspacePolicy: WorkspacePolicy
  repoPath?: string | null
  preferredCliId?: WorkflowCliId
  preferredModel?: string | null
  preferredEffort?: WorkflowEffort
  draftGoal?: string | null
  currentTrackSummary?: string | null
  quotaHints?: Record<string, string>
  previousRoundSummary?: string | null
}

const RawPlanNodeSchema = z.object({
  nodeId: z.string().max(64).optional(),
  title: z.string().min(1).max(120),
  cliId: z.string().min(1).max(32),
  model: z.string().max(80).nullable().optional(),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).nullable().optional(),
  role: z.enum(['executor', 'reviewer', 'aggregator']).optional(),
  prompt: z.string().max(8000).optional(),
  workspacePolicy: z
    .enum(['isolated_worktree', 'readonly_base', 'ephemeral_dir', 'none'])
    .optional(),
  sessionContinuity: z.enum(['continue_track', 'fresh']).optional(),
  approvalPolicy: z.enum(['auto', 'before_run', 'after_run', 'both']).optional(),
  mcpPolicy: z.enum(['inherit', 'disabled']).optional(),
  pinnedSkills: z.array(z.string().max(120)).max(12).optional(),
  rejectTargetNodeId: z.string().max(120).nullable().optional(),
  maxRejectRounds: z.number().int().min(1).max(10).optional()
})

const RawPlanStageSchema = z.object({
  edgeTransferMode: z.enum(['summary_diff', 'inherit_patch']).optional(),
  nodes: z.array(RawPlanNodeSchema).min(1).max(4)
})

export const MAX_PLANNER_STAGES = 8

const RawPlannerOutputSchema = z.object({
  title: z.string().max(120).optional(),
  rationale: z.string().max(400).optional(),
  executionSpace: z.enum(['auto', 'direct_repo', 'isolated_copy']).optional(),
  stages: z.array(RawPlanStageSchema).min(1).max(MAX_PLANNER_STAGES)
})

function stripMarkdownFences(raw: string): string {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw)
  return fenced ? fenced[1].trim() : raw.trim()
}

/** Extracts the first balanced top-level JSON object from potentially noisy model output. */
export function extractBalancedJsonObject(raw: string): string | null {
  const cleaned = stripMarkdownFences(raw)
  const start = cleaned.indexOf('{')
  if (start === -1) {
    return null
  }
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < cleaned.length; i += 1) {
    const ch = cleaned[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        return cleaned.slice(start, i + 1)
      }
    }
  }
  return null
}

export function buildPlannerPrompt(
  params: GenerateWorkflowPlanParams,
  onlineClis: readonly CliRadarEntry[],
  availableSkills: readonly WorkflowSkillSummary[] = []
): string {
  const isGit = params.workspacePolicy === 'isolated_worktree'
  const cliLines = onlineClis.map((c) => {
    const models = c.availableModels
      .slice(0, 6)
      .map((m) => m.id)
      .join(', ')
    const quota = params.quotaHints?.[c.id]?.trim()
    const quotaSuffix = quota ? `; quota=${quota}` : ''
    return `- ${c.id} (default=${c.defaultModel ?? 'null'}; models=[${models || 'default'}]; efforts=[${c.supportedEfforts.join(',')}]${quotaSuffix})`
  })
  const skillLines = formatSkillsCatalogForPlanner(availableSkills, 30)
  const prevSummary = params.previousRoundSummary?.trim().slice(0, 600) ?? ''
  const draftGoal = params.draftGoal?.trim().slice(0, 1200) ?? ''
  const trackSummary = params.currentTrackSummary?.trim().slice(0, 1200) ?? ''
  const userGoal = params.prompt.trim().slice(0, 2200)
  const isIncremental = Boolean(draftGoal && trackSummary)

  return [
    '你是多模型编排规划器。请仅返回一个合法 JSON 对象，不要输出任何额外说明或 Markdown 以外的文字。',
    '【工具禁用硬纪律】本次任务是纯文本结构化 JSON 规划：严禁调用任何文件读写、目录列举、代码搜索（read/grep/glob）、终端命令、联网搜索或子代理工具。所需可用模型、工作区策略与仓库技能清单已全部注入下方，绝不需要自行探测磁盘，请直接单轮输出最终 JSON。',
    '核心编排与许愿式轨道纪律：',
    `1. 串行阶段（stages）建议保持精简（常规 1~5 个阶段，最高支持 ${MAX_PLANNER_STAGES} 个阶段），每个阶段可包含 1~4 个并行节点（nodes）；若用户明确指定了具体阶段数或步骤划分，在最多 ${MAX_PLANNER_STAGES} 个阶段上限内优先尊重用户要求。`,
    `2. 当前工作区环境：${params.workspacePolicy}${isGit ? '（Git 仓库：可写节点用 isolated_worktree，只读审阅用 readonly_base）' : `（非 Git 环境：所有节点 workspacePolicy 必须为 ${params.workspacePolicy}，edgeTransferMode 必须为 summary_diff）`}。`,
    '3. 执行空间自动决策（executionSpace，可选 auto / direct_repo / isolated_copy）：',
    '   - 若某阶段有多个并行修改节点，executionSpace 设为 "isolated_copy"（隔离副本并行，互不踩坏）；',
    '   - 若为串行推进的 Git 改造、同步合并（merge / MERGE_HEAD）、提交/推送/打标（commit / push / tag）、基建自举、发版流水线或单 AI 贯通轨道，executionSpace 设为 "direct_repo"（全轨道共享目标仓库工作树、暂存区与提交历史）；',
    '   - 在 "direct_repo" 场景下，所有阶段天然共享同一仓库状态，不再受单节点 inherit_patch 补丁链约束：各阶段 edgeTransferMode 统一填 "summary_diff"，可自由穿插 shell 门禁、readonly_base 审阅与人工确认卡点（approvalPolicy="after_run"），确保 6~8 阶段同步发版流顺畅生成与执行。',
    '4. 单 AI 贯通 vs 多 AI 独立接力（sessionContinuity，可选 continue_track / fresh）：',
    '   - 当用户希望「一个 AI 顺着编排走」或流程以线性连续推进为主时：主轨道选用同一主力在线 AI CLI，首个主轨 AI 节点为 "fresh"，后续同 cliId 主轨 AI 节点设为 "continue_track"（自动沿用主会话上下文记忆），阶段间穿插确定性 0 Token shell 门禁与人工拍板卡点（approvalPolicy="after_run"）；',
    '   - 当用户要求方案对比、并行探索或独立跨模型盲审时：对应节点设为 "fresh"（盲审优先选与上游实现不同的另一家在线 CLI），开启干净独立会话执行，绝不污染主轨道会话记忆；只读审阅节点默认 mcpPolicy="disabled"。',
    '5. 可用在线 AI CLI（只能从下面列表选 cliId 与 model）：',
    ...cliLines,
    '6. 严禁无脑全部选用最贵旗舰模型，必须按任务分级选型：',
    '   - 确定性校验/构建/Lint/单测/脚本执行 → 优先安排内置 0 Token 节点（cliId="shell", model=null, effort=null, role="executor", prompt 填实际命令如 "pnpm test"），严禁浪费大模型跑纯命令；',
    '   - 简单问答/翻译/摘要/格式整理 → 优先选用轻量模型（如 mini/haiku/flash）或 effort="low"；',
    '   - 核心编码/复杂重构/方案架构 → 选用主力旗舰模型 + effort="medium" 或 "high"；',
    '   - 若某 CLI 的 quota 提示余量告急，请避免把重编码任务排给该渠道。',
    '7. 严禁臆造离线 CLI、不存在的模型名或未列出的技能名；非 direct_repo 场景下，若阶段含 readonly_base 审阅节点，该阶段及其紧邻下游阶段 edgeTransferMode 统一设为 "summary_diff"；仅当单入边且紧邻上下游均为 isolated_worktree 时才可选 "inherit_patch"，多路汇聚统一为 "summary_diff"。',
    skillLines.length > 0
      ? `8. 当前工作区可用技能目录（仅当任务高度匹配时才填入节点 pinnedSkills，最多 3 个，严禁编造）：\n${skillLines.join('\n')}`
      : '',
    '9. 节点级退回策略（rejectTargetNodeId 与 maxRejectRounds，非常重要）：',
    '   - 仅当节点明确承担门禁校验、代码审阅（reviewer/readonly_base）或人工确认时才可设置 rejectTargetNodeId（指向其上游最近的 AI 修改节点 nodeId 或标题；绝不能盲目硬连第 1 阶段）；',
    '   - 拉取/合并代码、依赖安装、启动预览、提交/推送/打标发布等普通动作节点，rejectTargetNodeId 必须为 null（出错时原地停滞等待人工处理，不得自动退回重来）；',
    '   - 若用户在需求中明确指定「不通过退回某步/上一步」，准确将该节点 rejectTargetNodeId 设为对应上游步骤。',
    'JSON Schema:',
    `{"title":"简短中文标题","rationale":"一句话说明编排与选型思路","executionSpace":"auto|direct_repo|isolated_copy","stages":[{"edgeTransferMode":"summary_diff|inherit_patch","nodes":[{"nodeId":"可选英文短标识","title":"节点短标题","cliId":"${[...onlineClis.map((c) => c.id), 'shell'].join('|')}","model":"模型id或null","effort":"low|medium|high|null","role":"executor|reviewer|aggregator","prompt":"该节点聚焦职责或shell命令","workspacePolicy":"isolated_worktree|readonly_base|ephemeral_dir|none","sessionContinuity":"continue_track|fresh","approvalPolicy":"auto|after_run","mcpPolicy":"inherit|disabled","pinnedSkills":["可选技能名"],"rejectTargetNodeId":"上游目标nodeId或null","maxRejectRounds":2}]}]}`,
    prevSummary ? `\n上一轮摘要参考：\n${prevSummary}` : '',
    isIncremental
      ? `\n原始编排目标：\n${draftGoal}\n\n当前已有轨道：\n${trackSummary}\n\n请基于以上现有轨道按下面的修改意见做增量重排：\n${userGoal}`
      : `\n用户需求：\n${userGoal}`
  ]
    .filter(Boolean)
    .join('\n')
}

export type PlannerSanitizeContext = {
  workspacePolicy: WorkspacePolicy
  onlineClis: readonly CliRadarEntry[]
  availableSkillNames?: ReadonlySet<string>
  fallbackTitle: string
}

function sanitizePinnedSkills(
  raw: readonly string[] | undefined,
  canonicalByLower: ReadonlyMap<string, string>
): string[] {
  if (!raw || raw.length === 0 || canonicalByLower.size === 0) {
    return []
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const canonical = canonicalByLower.get(item.trim().toLowerCase())
    if (!canonical || seen.has(canonical)) {
      continue
    }
    seen.add(canonical)
    out.push(canonical)
    if (out.length >= 6) {
      break
    }
  }
  return out
}

/** Parses, Zod-validates, and defensively sanitizes raw planner output against live online CLIs, skills & workspace rules. */
export function parseAndSanitizePlannerOutput(
  rawText: string,
  ctx: PlannerSanitizeContext
):
  | {
      ok: true
      title: string
      rationale: string
      executionSpace: WorkflowExecutionSpace
      stages: WorkflowTemplateStageSpec[]
    }
  | { ok: false; error: string } {
  const jsonText = extractBalancedJsonObject(rawText)
  if (!jsonText) {
    return { ok: false, error: 'AI 未返回有效的 JSON 编排草案。' }
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(jsonText)
  } catch (err) {
    return { ok: false, error: `编排草案 JSON 解析失败：${String(err)}` }
  }
  const validated = RawPlannerOutputSchema.safeParse(parsedJson)
  if (!validated.success) {
    return {
      ok: false,
      error: `编排草案结构不合法：${validated.error.issues[0]?.message ?? 'invalid'}`
    }
  }

  const isGit = ctx.workspacePolicy === 'isolated_worktree'
  const onlineById = new Map(ctx.onlineClis.map((c) => [c.id, c]))
  const fallbackCli = ctx.onlineClis[0]
  if (!fallbackCli) {
    return { ok: false, error: '当前无可用在线 AI CLI。' }
  }

  const canonicalSkills = new Map<string, string>()
  for (const name of ctx.availableSkillNames ?? []) {
    canonicalSkills.set(name.trim().toLowerCase(), name.trim())
  }

  const stages: WorkflowTemplateStageSpec[] = []
  const seenPriorAiCliIds = new Set<WorkflowCliId>()
  for (let sIdx = 0; sIdx < validated.data.stages.length; sIdx += 1) {
    const rawStage = validated.data.stages[sIdx]
    const prevStage = sIdx > 0 ? stages[sIdx - 1] : null
    const prevAiCliId = prevStage?.nodes.find((n) => n.cliId !== 'shell')?.cliId ?? null

    const sanitizedNodes: WorkflowTemplateNodeSpec[] = rawStage.nodes.map((rawNode) => {
      const rejectFields =
        rawNode.rejectTargetNodeId !== undefined || rawNode.maxRejectRounds !== undefined
          ? {
              ...(rawNode.rejectTargetNodeId !== undefined
                ? {
                    rejectTargetNodeId: rawNode.rejectTargetNodeId?.trim() || null
                  }
                : {}),
              ...(rawNode.maxRejectRounds !== undefined
                ? { maxRejectRounds: rawNode.maxRejectRounds }
                : {})
            }
          : {}
      const rawNodeId = rawNode.nodeId?.trim()

      if (rawNode.cliId === 'shell') {
        const shellPolicy: WorkspacePolicy = isGit ? 'isolated_worktree' : ctx.workspacePolicy
        return {
          ...(rawNodeId ? { nodeId: rawNodeId } : {}),
          title: rawNode.title.trim().slice(0, 60) || '命令校验',
          cliId: 'shell',
          model: null,
          effort: null,
          role: 'executor',
          prompt: rawNode.prompt?.trim() || 'pnpm test',
          workspacePolicy: shellPolicy,
          approvalPolicy: (rawNode.approvalPolicy ?? 'auto') as ApprovalPolicy,
          ...rejectFields
        }
      }

      const role: WorkflowNodeRole = rawNode.role ?? 'executor'
      const workspacePolicy: WorkspacePolicy = isGit
        ? rawNode.workspacePolicy === 'readonly_base'
          ? 'readonly_base'
          : 'isolated_worktree'
        : ctx.workspacePolicy
      const altReviewCli =
        (role === 'reviewer' || workspacePolicy === 'readonly_base') && prevAiCliId
          ? ctx.onlineClis.find((c) => c.id !== prevAiCliId)
          : undefined
      const matchedCli = onlineById.get(rawNode.cliId) ?? altReviewCli ?? fallbackCli
      const cliId = matchedCli.id as WorkflowCliId
      const rawModel = rawNode.model?.trim() || null
      const modelValid =
        rawModel !== null &&
        (matchedCli.availableModels.length === 0 ||
          matchedCli.availableModels.some((m) => m.id === rawModel))
      const model = modelValid
        ? rawModel
        : (matchedCli.defaultModel ?? matchedCli.availableModels[0]?.id ?? null)
      const effort = normalizeEffortForModel(matchedCli, model, rawNode.effort ?? null)
      const mcpPolicy: NodeMcpPolicy =
        rawNode.mcpPolicy ?? (workspacePolicy === 'readonly_base' ? 'disabled' : 'inherit')
      const pinnedSkills = sanitizePinnedSkills(rawNode.pinnedSkills, canonicalSkills)
      const sessionContinuity: NodeSessionContinuity | undefined =
        rawNode.sessionContinuity === 'continue_track' && seenPriorAiCliIds.has(cliId)
          ? 'continue_track'
          : rawNode.sessionContinuity === 'fresh'
            ? 'fresh'
            : undefined

      return {
        ...(rawNodeId ? { nodeId: rawNodeId } : {}),
        title: rawNode.title.trim().slice(0, 60) || matchedCli.name,
        cliId,
        model,
        effort,
        role,
        prompt: rawNode.prompt?.trim() ?? '',
        workspacePolicy,
        ...(sessionContinuity ? { sessionContinuity } : {}),
        approvalPolicy: (rawNode.approvalPolicy ?? 'auto') as ApprovalPolicy,
        mcpPolicy,
        ...(pinnedSkills.length > 0 ? { pinnedSkills } : {}),
        ...rejectFields
      }
    })

    for (const node of sanitizedNodes) {
      if (node.cliId !== 'shell') {
        seenPriorAiCliIds.add(node.cliId)
      }
    }

    const canInheritPatch =
      isGit &&
      prevStage !== null &&
      prevStage.nodes.length === 1 &&
      prevStage.nodes[0].workspacePolicy === 'isolated_worktree' &&
      sanitizedNodes.every((n) => n.workspacePolicy === 'isolated_worktree')
    const edgeTransferMode: TemplateEdgeTransferMode =
      rawStage.edgeTransferMode === 'inherit_patch' && canInheritPatch
        ? 'inherit_patch'
        : 'summary_diff'

    stages.push({ edgeTransferMode, nodes: sanitizedNodes })
  }

  const title = validated.data.title?.trim().slice(0, 80) || ctx.fallbackTitle
  const rationale =
    validated.data.rationale?.trim().slice(0, 240) || '已按需求拆分为多阶段编排草案。'
  const trackStages = stages.map((stage) => ({
    nodes: stage.nodes.map((node) => ({
      nodeKind: node.cliId === 'shell' ? 'shell' : 'ai',
      readonly: node.workspacePolicy === 'readonly_base',
      sessionContinuity: node.sessionContinuity,
      title: node.title,
      prompt: node.cliId === 'shell' ? undefined : node.prompt,
      command: node.cliId === 'shell' ? node.prompt : undefined
    }))
  }))
  const parallelWriters = hasParallelWriters(trackStages)
  let executionSpace: WorkflowExecutionSpace = 'auto'
  if (parallelWriters) {
    executionSpace = 'isolated_copy'
  } else if (validated.data.executionSpace === 'direct_repo' && isGit) {
    executionSpace = 'direct_repo'
  } else if (validated.data.executionSpace === 'isolated_copy') {
    executionSpace = 'isolated_copy'
  } else if (
    isGit &&
    isSerialGitDirectTrack({
      stages: trackStages,
      blueprintTitle: title,
      blueprintDescription: rationale
    })
  ) {
    executionSpace = 'direct_repo'
  }

  // In direct_repo mode all stages share the same repo working tree, so drop inherit_patch coupling.
  const finalStages =
    executionSpace === 'direct_repo'
      ? stages.map((stage) => ({ ...stage, edgeTransferMode: 'summary_diff' as const }))
      : stages

  return {
    ok: true,
    title,
    rationale,
    executionSpace,
    stages: finalStages
  }
}
