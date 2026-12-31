import React, { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Trash2 } from 'lucide-react'
import { cn } from '@/lib/class-names'
import type {
  BlueprintNode,
  CliRadarEntry,
  WorkflowBlueprint,
  WorkflowEffort
} from '../../../../../shared/workflow/workflow-types'
import type { BlueprintAutoSaveStatus } from '../store/orchestrator-types'
import {
  buildBlueprintModelChoices,
  buildUpdatedBlueprintNode,
  toInitialNodeFormDraft,
  type BlueprintNodeFormDraft
} from '../utils/blueprint-ai-planner'
import {
  normalizeEffortForModel,
  resolveModelSupportedEfforts
} from '../../../../../shared/workflow/workflow-effort'
import { pickDefaultAiTarget } from '../utils/blueprint-distill'
import { NodeRejectPolicySection } from './NodeAdvancedSection'
import { cliDisplayName, isInstalledRegisteredAiCli } from './status-helpers'

type BlueprintNodeConfigFormProps = {
  blueprint: WorkflowBlueprint
  node: BlueprintNode
  stageIndex: number
  clis: CliRadarEntry[]
  autoSaveStatus: BlueprintAutoSaveStatus
  canDelete: boolean
  onAutoSave: (updatedNode: BlueprintNode) => Promise<boolean>
  onDeleteNode: () => void
}

const EFFORT_LABELS: Record<Exclude<WorkflowEffort, null>, string> = {
  low: '轻快',
  medium: '均衡',
  high: '高深度',
  xhigh: '超高',
  max: '极高'
}

export function BlueprintNodeConfigForm({
  blueprint,
  node,
  stageIndex,
  clis,
  autoSaveStatus,
  canDelete,
  onAutoSave,
  onDeleteNode
}: BlueprintNodeConfigFormProps): React.JSX.Element {
  const [draft, setDraft] = useState<BlueprintNodeFormDraft>(() =>
    toInitialNodeFormDraft(node, clis)
  )
  const dirtyRef = useRef(false)
  const latestDraftRef = useRef(draft)
  const latestBaseNodeRef = useRef(node)
  const onAutoSaveRef = useRef(onAutoSave)
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  latestDraftRef.current = draft
  latestBaseNodeRef.current = node
  onAutoSaveRef.current = onAutoSave

  const upstreamNodes = useMemo(
    () =>
      blueprint.stages
        .slice(0, stageIndex)
        .flatMap((stage) => stage.nodes.map((n) => ({ nodeId: n.nodeId, title: n.title }))),
    [blueprint.stages, stageIndex]
  )
  const upstreamNodeIds = useMemo(
    () => new Set(upstreamNodes.map((u) => u.nodeId)),
    [upstreamNodes]
  )
  const upstreamNodeIdsRef = useRef(upstreamNodeIds)
  upstreamNodeIdsRef.current = upstreamNodeIds

  const flushSave = (): void => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    if (!dirtyRef.current) {
      return
    }
    const nextNode = buildUpdatedBlueprintNode(
      latestBaseNodeRef.current,
      latestDraftRef.current,
      upstreamNodeIdsRef.current
    )
    dirtyRef.current = false
    if (nextNode) {
      void onAutoSaveRef.current(nextNode)
    }
  }

  const updateDraft = (patch: Partial<BlueprintNodeFormDraft>, immediate = false): void => {
    const next = { ...latestDraftRef.current, ...patch }
    latestDraftRef.current = next
    setDraft(next)
    dirtyRef.current = true
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    if (immediate) {
      const nextNode = buildUpdatedBlueprintNode(
        latestBaseNodeRef.current,
        next,
        upstreamNodeIdsRef.current
      )
      dirtyRef.current = false
      if (nextNode) {
        void onAutoSaveRef.current(nextNode)
      }
      return
    }
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null
      flushSave()
    }, 350)
  }

  const handleDeleteClick = (): void => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    dirtyRef.current = false
    onDeleteNode()
  }

  useEffect(() => {
    return () => {
      flushSave()
    }
  }, [])

  const modelChoices = useMemo(
    () => buildBlueprintModelChoices(clis, draft.aiCliId, draft.aiModel),
    [clis, draft.aiCliId, draft.aiModel]
  )
  const currentModelValue = `${draft.aiCliId}::${draft.aiModel ?? ''}`
  const currentCliEntry = useMemo(
    () => clis.find((c) => c.id === draft.aiCliId) ?? null,
    [clis, draft.aiCliId]
  )
  const isCurrentCliMissing = Boolean(
    draft.nodeKind === 'ai' &&
    draft.aiCliId !== 'custom' &&
    currentCliEntry &&
    !currentCliEntry.installed
  )
  const installedFallbackTarget = useMemo(() => {
    const installed = clis.filter(isInstalledRegisteredAiCli)
    if (installed.length === 0) {
      return null
    }
    const target = pickDefaultAiTarget(installed, { readonlyRequired: draft.aiReadonly })
    const entry = installed.find((c) => c.id === target.cliId) ?? null
    const mustDisableReadonly = Boolean(
      draft.aiReadonly && entry && !entry.capabilities.readonlySupported
    )
    return { ...target, mustDisableReadonly }
  }, [clis, draft.aiReadonly])

  const supportedEffortLevels = useMemo<Exclude<WorkflowEffort, null>[]>(() => {
    if (!currentCliEntry) {
      return ['low', 'medium', 'high']
    }
    return resolveModelSupportedEfforts(currentCliEntry, draft.aiModel).filter(
      (level): level is Exclude<WorkflowEffort, null> => level !== 'max'
    )
  }, [currentCliEntry, draft.aiModel])

  return (
    <div
      data-testid="blueprint-node-config-form"
      className="flex min-h-0 flex-1 flex-col justify-between gap-4"
    >
      <div className="flex flex-col gap-3.5">
        <label className="flex flex-col gap-1">
          <span className="text-xs text-[#A1A1AA]">节点名称</span>
          <input
            type="text"
            required
            data-testid="node-config-title-input"
            value={draft.title}
            onChange={(e) => updateDraft({ title: e.target.value })}
            onBlur={flushSave}
            className="h-9 rounded-lg border border-white/[0.1] bg-[#0B0B0D] px-3 text-xs text-[#F4F4F5] focus:border-[#38BDF8]/60 focus:outline-none"
          />
        </label>

        <div className="flex flex-col gap-1">
          <span className="text-xs text-[#A1A1AA]">执行类型</span>
          <div className="grid grid-cols-3 gap-1.5 rounded-lg border border-white/[0.08] bg-[#0B0B0D] p-1">
            {(
              [
                { kind: 'ai', label: 'AI 节点' },
                { kind: 'shell', label: '本地脚本' },
                { kind: 'human_gate', label: '人工门禁' }
              ] as const
            ).map((opt) => (
              <button
                key={opt.kind}
                type="button"
                data-testid={`node-config-kind-${opt.kind}`}
                onClick={() => updateDraft({ nodeKind: opt.kind }, true)}
                className={cn(
                  'rounded-md py-1.5 text-[11px] font-medium transition-colors',
                  draft.nodeKind === opt.kind
                    ? 'bg-[#232327] text-[#F4F4F5]'
                    : 'text-[#71717A] hover:text-[#D4D4D8]'
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {draft.nodeKind === 'ai' ? (
          <>
            <label className="flex flex-col gap-1">
              <span className="text-xs text-[#A1A1AA]">执行模型</span>
              <select
                data-testid="node-config-model-select"
                value={currentModelValue}
                onChange={(e) => {
                  const found = modelChoices.find((c) => c.value === e.target.value)
                  if (found) {
                    const targetCli = clis.find((c) => c.id === found.cliId)
                    const nextEffort = targetCli
                      ? normalizeEffortForModel(targetCli, found.model, draft.aiEffort)
                      : draft.aiEffort
                    updateDraft(
                      { aiCliId: found.cliId, aiModel: found.model, aiEffort: nextEffort },
                      true
                    )
                  }
                }}
                className="h-9 rounded-lg border border-white/[0.1] bg-[#0B0B0D] px-2.5 text-xs text-[#F4F4F5] focus:border-[#38BDF8]/60 focus:outline-none"
              >
                {modelChoices.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>

            {isCurrentCliMissing ? (
              <div
                data-testid="node-config-cli-missing-warning"
                className="flex flex-col gap-2 rounded-lg border border-[#F59E0B]/35 bg-[#F59E0B]/10 px-2.5 py-2 text-[11px] text-[#FCD34D]"
              >
                <div className="flex items-start gap-1.5">
                  <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden />
                  <span>
                    本机未安装 {cliDisplayName(draft.aiCliId)} 工具，运行前请切换为已安装的执行器。
                  </span>
                </div>
                {installedFallbackTarget ? (
                  <button
                    type="button"
                    data-testid="node-config-switch-installed-cli-btn"
                    onClick={() =>
                      updateDraft(
                        {
                          aiCliId: installedFallbackTarget.cliId,
                          aiModel: installedFallbackTarget.model,
                          aiEffort: installedFallbackTarget.effort,
                          ...(installedFallbackTarget.mustDisableReadonly
                            ? { aiReadonly: false }
                            : {})
                        },
                        true
                      )
                    }
                    className="self-start rounded-md border border-[#F59E0B]/40 bg-[#F59E0B]/15 px-2 py-1 text-[11px] font-medium text-[#FEF3C7] transition-colors hover:bg-[#F59E0B]/25"
                  >
                    {installedFallbackTarget.mustDisableReadonly
                      ? `切换为 ${cliDisplayName(installedFallbackTarget.cliId)}（并关闭只读）`
                      : `切换为 ${cliDisplayName(installedFallbackTarget.cliId)}`}
                  </button>
                ) : null}
              </div>
            ) : null}

            <div className="flex flex-col gap-1">
              <span className="text-xs text-[#A1A1AA]">思考深度</span>
              {supportedEffortLevels.length > 0 ? (
                <div
                  className={cn(
                    'grid gap-1.5',
                    supportedEffortLevels.length >= 4 ? 'grid-cols-4' : 'grid-cols-3'
                  )}
                >
                  {supportedEffortLevels.map((level) => (
                    <button
                      key={level}
                      type="button"
                      data-testid={`node-config-effort-${level}`}
                      onClick={() => updateDraft({ aiEffort: level }, true)}
                      className={cn(
                        'h-8 rounded-lg border text-xs font-medium transition-colors',
                        draft.aiEffort === level
                          ? 'border-[#38BDF8]/60 bg-[#172836] text-[#7DD3FC]'
                          : 'border-white/[0.08] bg-[#141416] text-[#A1A1AA] hover:text-[#F4F4F5]'
                      )}
                    >
                      {EFFORT_LABELS[level]}
                    </button>
                  ))}
                </div>
              ) : (
                <div
                  data-testid="node-config-effort-fixed-hint"
                  className="rounded-lg border border-white/[0.06] bg-[#141416] px-2.5 py-2 text-[11px] text-[#71717A]"
                >
                  当前所选模型自带预设思考深度，无需单独调整。
                </div>
              )}
            </div>

            {stageIndex > 0 ? (
              <div className="flex flex-col gap-1.5 rounded-xl border border-white/[0.08] bg-[#141416] px-3 py-2.5">
                <div className="text-xs font-medium text-[#F4F4F5]">会话记忆</div>
                <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-white/[0.08] bg-[#0B0B0D] p-1">
                  {(
                    [
                      { id: 'continue_track', label: '沿用主会话' },
                      { id: 'fresh', label: '新开独立对话' }
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      data-testid={`node-config-continuity-${opt.id}`}
                      onClick={() => updateDraft({ aiSessionContinuity: opt.id }, true)}
                      className={cn(
                        'rounded-md py-1 text-[11px] font-medium transition-colors',
                        draft.aiSessionContinuity === opt.id
                          ? 'bg-[#172836] text-[#7DD3FC]'
                          : 'text-[#71717A] hover:text-[#D4D4D8]'
                      )}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                <div className="text-[11px] text-[#71717A]">
                  {draft.aiSessionContinuity === 'continue_track'
                    ? '接续前序同模型对话记忆，沿着当前轨道继续推进'
                    : '开启干净上下文独立执行，适合跨模型盲审或方案对比'}
                </div>
              </div>
            ) : null}

            <div className="flex items-center justify-between rounded-xl border border-white/[0.08] bg-[#141416] px-3 py-2.5">
              <div>
                <div className="text-xs font-medium text-[#F4F4F5]">只读审阅模式</div>
                <div className="text-[11px] text-[#71717A]">仅查看文件，不允许改动仓库代码</div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={draft.aiReadonly}
                data-testid="node-config-readonly-toggle"
                onClick={() => updateDraft({ aiReadonly: !draft.aiReadonly }, true)}
                className={cn(
                  'relative h-5 w-9 shrink-0 rounded-full transition-colors',
                  draft.aiReadonly ? 'bg-[#10B981]' : 'bg-[#27272A]'
                )}
              >
                <span
                  className={cn(
                    'block h-4 w-4 rounded-full bg-white transition-transform',
                    draft.aiReadonly ? 'translate-x-4.5' : 'translate-x-0.5'
                  )}
                />
              </button>
            </div>

            <label className="flex flex-col gap-1">
              <span className="text-xs text-[#A1A1AA]">节点职责说明</span>
              <textarea
                rows={4}
                data-testid="node-config-prompt-textarea"
                value={draft.prompt}
                onChange={(e) => updateDraft({ prompt: e.target.value })}
                onBlur={flushSave}
                placeholder="描述该节点负责做什么。可用 {{input.goal}}、{{prev.summary}}，或用 @节点名 / 预期输入：image 指定上游产物"
                className="rounded-lg border border-white/[0.1] bg-[#0B0B0D] p-2.5 text-xs leading-relaxed text-[#F4F4F5] focus:border-[#38BDF8]/60 focus:outline-none"
              />
            </label>
          </>
        ) : null}

        {draft.nodeKind === 'shell' ? (
          <label className="flex flex-col gap-1">
            <span className="text-xs text-[#A1A1AA]">本地执行命令</span>
            <textarea
              rows={3}
              data-testid="node-config-command-textarea"
              value={draft.command}
              onChange={(e) => updateDraft({ command: e.target.value })}
              onBlur={flushSave}
              placeholder="输入跨平台本地校验或构建命令"
              className="rounded-lg border border-white/[0.1] bg-[#0B0B0D] p-2.5 font-mono text-xs text-[#F4F4F5] focus:border-[#38BDF8]/60 focus:outline-none"
            />
          </label>
        ) : null}

        {draft.nodeKind === 'human_gate' ? (
          <label className="flex flex-col gap-1">
            <span className="text-xs text-[#A1A1AA]">人工审阅指引（可选）</span>
            <textarea
              rows={3}
              data-testid="node-config-instructions-textarea"
              value={draft.instructions}
              onChange={(e) => updateDraft({ instructions: e.target.value })}
              onBlur={flushSave}
              placeholder="例如：请核对改动差异与测试结果，确认无误后点击放行"
              className="rounded-lg border border-white/[0.1] bg-[#0B0B0D] p-2.5 text-xs text-[#F4F4F5] focus:border-[#F59E0B]/60 focus:outline-none"
            />
          </label>
        ) : null}

        <NodeRejectPolicySection
          upstreamNodes={upstreamNodes}
          rejectTarget={draft.rejectTarget}
          maxLoops={draft.maxLoops}
          showMaxLoops={draft.nodeKind !== 'human_gate'}
          onSelectStall={() => updateDraft({ rejectTarget: '' }, true)}
          onSelectRollback={(targetNodeId) => updateDraft({ rejectTarget: targetNodeId }, true)}
          onChangeMaxLoops={(next) => updateDraft({ maxLoops: next }, true)}
        />
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-white/[0.08] pt-3">
        <span data-testid="node-config-autosave-hint" className="text-[11px] text-[#71717A]">
          {autoSaveStatus === 'saving'
            ? '正在自动保存…'
            : autoSaveStatus === 'error'
              ? '自动保存失败，请重试'
              : '改动会自动保存并重排画布'}
        </span>
        <button
          type="button"
          data-testid="node-config-delete-btn"
          title={
            canDelete
              ? '删除当前节点'
              : '工作模式至少保留 1 个节点；如需删除整个工作模式，请在左侧栏菜单操作'
          }
          onClick={handleDeleteClick}
          className={cn(
            'inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-[11px] font-medium transition-colors',
            canDelete
              ? 'border-[#EF4444]/30 bg-[#EF4444]/10 text-[#FCA5A5] hover:bg-[#EF4444]/20'
              : 'border-white/[0.12] bg-white/[0.04] text-[#A1A1AA] hover:border-[#F59E0B]/40 hover:text-[#FCD34D]'
          )}
        >
          <Trash2 size={11} aria-hidden />
          <span>删除节点</span>
        </button>
      </div>
    </div>
  )
}
