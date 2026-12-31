import React, { useMemo, useState } from 'react'
import { Sparkles, X } from 'lucide-react'
import {
  DEFAULT_FIXED_BLUEPRINT_TRIGGER,
  isBlueprintSelfContained
} from '../../../../../shared/workflow/session-model'
import type {
  BlueprintInput,
  BlueprintNode,
  WorkflowBlueprint
} from '../../../../../shared/workflow/workflow-types'
import {
  useWorkflowOrchestratorStore,
  withInitialAttachmentRefs
} from '../store/orchestrator-store'
import type {
  BlueprintAiPlanTaskState,
  BlueprintAiPreview,
  DraftAttachment
} from '../store/orchestrator-types'
import { mergeAttachments } from '../utils/attachment-picker'
import { pickDefaultAiTarget } from '../utils/blueprint-distill'
import { buildBlueprintDispatchInputs } from '../utils/session-chrome'
import type { ResolvedWorkspaceBinding } from '../utils/workspace-probe'
import { BlueprintPlanProgressPanel } from './BlueprintPlanProgressPanel'
import { ComposerCapsule } from './ComposerCapsule'
import { ModelEffortPopover } from './ModelEffortPopover'
import { cliDisplayName } from './status-helpers'

export function findBlueprintNodeEntry(
  bp: WorkflowBlueprint,
  nodeId: string | null
): { node: BlueprintNode; stageIndex: number; stageId: string } | null {
  if (!nodeId) {
    return null
  }
  for (let i = 0; i < bp.stages.length; i += 1) {
    const found = bp.stages[i]!.nodes.find((n) => n.nodeId === nodeId)
    if (found) {
      return { node: found, stageIndex: i, stageId: bp.stages[i]!.stageId }
    }
  }
  return null
}

export function BlueprintWorkspaceEmptySelection({
  onCreateDraft
}: {
  onCreateDraft: () => void
}): React.JSX.Element {
  return (
    <div
      data-testid="blueprint-workspace-empty"
      className="orca-blueprint-dot-grid flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-xs text-[#71717A]"
    >
      <div className="text-sm font-medium text-[#D4D4D8]">请选择或新建一个工作模式</div>
      <div className="max-w-sm">
        选中左侧任意工作模式进入编排画布，或直接新建空白工作模式让 AI 帮你起草
      </div>
      <button
        type="button"
        data-testid="blueprint-empty-create-btn"
        onClick={onCreateDraft}
        className="mt-1 inline-flex h-8 items-center gap-1.5 rounded-lg bg-[#10B981] px-3.5 text-xs font-semibold text-[#052E20] transition-colors hover:bg-[#34D399]"
      >
        <span>新建工作模式</span>
      </button>
    </div>
  )
}

export function BlueprintExtraInputFields({
  fields,
  values,
  onChange
}: {
  fields: readonly BlueprintInput[]
  values: Record<string, string>
  onChange: (key: string, value: string) => void
}): React.JSX.Element {
  return (
    <div className="flex flex-wrap gap-2">
      {fields.map((field) => (
        <label key={field.key} className="flex min-w-[180px] flex-1 flex-col gap-0.5">
          <span className="text-[10.5px] text-[#71717A]">{field.label}</span>
          <input
            type="text"
            data-testid={`blueprint-extra-input-${field.key}`}
            value={values[field.key] ?? field.defaultValue ?? ''}
            onChange={(e) => onChange(field.key, e.target.value)}
            placeholder={field.placeholder ?? `填写${field.label}…`}
            className="h-7 rounded-md border border-white/[0.08] bg-[#0B0B0D] px-2 text-xs text-[#F4F4F5] placeholder:text-[#52525B] focus:border-[#10B981]/60 focus:outline-none"
          />
        </label>
      ))}
    </div>
  )
}

type AiAdjustPopoverProps = {
  adjustPrompt: string
  onChangePrompt: (val: string) => void
  isAiAdjusting: boolean
  aiPlanTask: BlueprintAiPlanTaskState | null
  activePreview: BlueprintAiPreview | null
  onSubmitAdjust: () => void
  onCancelAdjust: () => void
  onDiscardPreview: () => void
  onApplyPreview: () => void
  onClose: () => void
}

export function BlueprintAiAdjustPopover({
  adjustPrompt,
  onChangePrompt,
  isAiAdjusting,
  aiPlanTask,
  activePreview,
  onSubmitAdjust,
  onCancelAdjust,
  onDiscardPreview,
  onApplyPreview,
  onClose
}: AiAdjustPopoverProps): React.JSX.Element {
  const clis = useWorkflowOrchestratorStore((s) => s.clis)
  const clisLoading = useWorkflowOrchestratorStore((s) => s.clisLoading)
  const refreshClis = useWorkflowOrchestratorStore((s) => s.refreshClis)
  const plannerModelPref = useWorkflowOrchestratorStore((s) => s.plannerModelPref)
  const plannerModelEffective = useWorkflowOrchestratorStore((s) => s.plannerModelEffective)
  const plannerModelFallbackUsed = useWorkflowOrchestratorStore((s) => s.plannerModelFallbackUsed)
  const setPlannerModelPref = useWorkflowOrchestratorStore((s) => s.setPlannerModelPref)

  const activeTarget = useMemo(
    () => plannerModelEffective ?? plannerModelPref ?? pickDefaultAiTarget(clis),
    [plannerModelEffective, plannerModelPref, clis]
  )
  const fallbackHint = useMemo(() => {
    if (!plannerModelFallbackUsed) {
      return null
    }
    if (
      plannerModelPref &&
      plannerModelEffective &&
      plannerModelPref.cliId !== plannerModelEffective.cliId
    ) {
      return `原选 ${cliDisplayName(plannerModelPref.cliId)} 不可用，已自动切换至 ${cliDisplayName(plannerModelEffective.cliId)}`
    }
    return `已自动切换至当前可用的 ${cliDisplayName(activeTarget.cliId)}`
  }, [plannerModelFallbackUsed, plannerModelPref, plannerModelEffective, activeTarget.cliId])

  return (
    <div
      data-testid="blueprint-ai-adjust-popover"
      className="orca-orch-elevated absolute right-4 top-12 z-30 flex w-[440px] max-w-[92vw] flex-col gap-3 rounded-2xl border border-white/[0.12] bg-[#141416] p-4 shadow-2xl"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-[#F4F4F5]">
          <Sparkles size={13} className="text-[#10B981]" aria-hidden />
          <span>AI 调整当前流程</span>
        </div>
        <div className="flex items-center gap-1.5">
          <ModelEffortPopover
            clis={clis}
            clisLoading={clisLoading}
            onRefreshClis={() => void refreshClis(true)}
            cliId={activeTarget.cliId}
            model={activeTarget.model}
            effort={activeTarget.effort}
            disabled={isAiAdjusting}
            placement="down"
            align="right"
            headerHint={fallbackHint ?? '选择用于调整流程的模型'}
            triggerTestId="blueprint-adjust-model-picker"
            onChange={(next) => {
              if (next.cliId !== 'shell' && next.cliId !== 'custom') {
                void setPlannerModelPref({
                  cliId: next.cliId,
                  model: next.model,
                  effort: next.effort
                })
              }
            }}
          />
          <button
            type="button"
            aria-label="关闭调整框"
            onClick={onClose}
            className="rounded p-0.5 text-[#71717A] hover:bg-white/[0.08] hover:text-[#F4F4F5]"
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {fallbackHint ? (
        <div
          data-testid="blueprint-adjust-model-fallback-hint"
          className="rounded-lg border border-[#F59E0B]/30 bg-[#F59E0B]/10 px-2.5 py-1.5 text-[11px] text-[#FCD34D]"
        >
          {fallbackHint}
        </div>
      ) : null}

      <textarea
        rows={2}
        data-testid="blueprint-ai-adjust-input"
        value={adjustPrompt}
        disabled={isAiAdjusting}
        onChange={(e) => onChangePrompt(e.target.value)}
        placeholder="例如：在实现后加一个并行只读安全复审节点，不通过时退回重做（最多 2 次）…"
        className="w-full resize-none rounded-xl border border-white/[0.1] bg-[#0B0B0D] p-2.5 text-xs leading-relaxed text-[#F4F4F5] placeholder:text-[#52525B] focus:border-[#10B981]/60 focus:outline-none disabled:opacity-50"
      />

      <BlueprintPlanProgressPanel
        task={aiPlanTask}
        kind="adjust"
        onCancel={onCancelAdjust}
        cancelTestId="blueprint-ai-adjust-cancel-btn"
        testIdPrefix="blueprint-ai-adjust"
      />

      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] text-[#71717A]">仅调整流程结构，不会自动运行</span>
        {!isAiAdjusting ? (
          <button
            type="button"
            data-testid="blueprint-ai-adjust-submit-btn"
            disabled={!adjustPrompt.trim()}
            onClick={onSubmitAdjust}
            className="inline-flex h-7 items-center gap-1 rounded-lg bg-[#10B981] px-3 text-xs font-semibold text-[#052E20] hover:bg-[#34D399] disabled:opacity-40"
          >
            <span>生成调整草案</span>
          </button>
        ) : null}
      </div>

      {activePreview ? (
        <div
          data-testid="blueprint-ai-adjust-preview"
          className="flex flex-col gap-2 rounded-xl border border-[#10B981]/30 bg-[#0F1B17] p-3"
        >
          <div className="text-xs font-medium text-[#34D399]">调整草案预览</div>
          <div className="text-[11.5px] text-[#D4D4D8]">{activePreview.rationale}</div>
          <div className="flex flex-col gap-1">
            {activePreview.stages.map((st, idx) => (
              <div
                key={st.stageId}
                className="rounded-lg border border-white/[0.08] bg-[#141416]/80 px-2.5 py-1.5 text-[11px] text-[#E4E4E7]"
              >
                <span className="font-medium text-[#A1A1AA]">
                  阶段 {idx + 1} · {st.title}：
                </span>
                <span>{st.nodes.map((n) => n.title).join(' / ')}</span>
              </div>
            ))}
          </div>
          <div className="flex justify-end gap-1.5 pt-1">
            <button
              type="button"
              data-testid="blueprint-ai-adjust-discard-btn"
              onClick={onDiscardPreview}
              className="h-7 rounded-md border border-white/[0.1] px-2.5 text-xs text-[#A1A1AA] hover:text-[#F4F4F5]"
            >
              放弃
            </button>
            <button
              type="button"
              data-testid="blueprint-ai-adjust-apply-btn"
              onClick={onApplyPreview}
              className="h-7 rounded-md bg-[#10B981] px-3 text-xs font-semibold text-[#052E20] hover:bg-[#34D399]"
            >
              应用到画布
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

export function BlueprintStageEditComposer({
  blueprint,
  currentBlueprintBinding,
  submittingRun,
  onRunBlueprint,
  onWorkspaceChange
}: {
  blueprint: WorkflowBlueprint
  currentBlueprintBinding: ResolvedWorkspaceBinding
  submittingRun: boolean
  onRunBlueprint: (
    blueprintId: string,
    inputs: Record<string, string>,
    repoPath: string | null
  ) => Promise<boolean>
  onWorkspaceChange: (binding: ResolvedWorkspaceBinding) => void
}): React.JSX.Element {
  const [taskTextByBp, setTaskTextByBp] = useState<Record<string, string>>({})
  const [extraInputsByBp, setExtraInputsByBp] = useState<Record<string, Record<string, string>>>({})
  const [attachmentsByBp, setAttachmentsByBp] = useState<Record<string, DraftAttachment[]>>({})

  const taskText = taskTextByBp[blueprint.blueprintId] ?? ''
  const attachments = attachmentsByBp[blueprint.blueprintId] ?? []
  const extraInputs = extraInputsByBp[blueprint.blueprintId] ?? {}
  const primaryInputField =
    blueprint.inputs.find((f) => f.key === 'goal') ??
    blueprint.inputs.find((f) => f.kind !== 'directory') ??
    null
  const extraNonDirectoryFields = blueprint.inputs.filter(
    (f) => f.kind !== 'directory' && f.key !== primaryInputField?.key
  )
  const allowEmptyRun = !primaryInputField?.required || isBlueprintSelfContained(blueprint)

  const handleDispatchRun = async (): Promise<void> => {
    if (blueprint.stages.length === 0 || submittingRun || (!taskText.trim() && !allowEmptyRun)) {
      return
    }
    const trimmedTask = taskText.trim()
    const effectiveTask =
      trimmedTask ||
      (allowEmptyRun
        ? primaryInputField?.defaultValue?.trim() || DEFAULT_FIXED_BLUEPRINT_TRIGGER
        : '')
    const { inputs: nextInputs, repoPath } = buildBlueprintDispatchInputs({
      blueprint,
      taskText: withInitialAttachmentRefs(effectiveTask, attachments),
      extraInputs,
      workspacePolicy: currentBlueprintBinding.workspacePolicy,
      repoPath: currentBlueprintBinding.repoPath,
      primaryFieldKey: primaryInputField?.key
    })
    if (await onRunBlueprint(blueprint.blueprintId, nextInputs, repoPath)) {
      setTaskTextByBp((prev) => ({ ...prev, [blueprint.blueprintId]: '' }))
      setAttachmentsByBp((prev) => ({ ...prev, [blueprint.blueprintId]: [] }))
    }
  }

  return (
    <ComposerCapsule
      submitShortcut="enter"
      testIdPrefix="blueprint-composer"
      hideWorkspaceSelector
      value={taskText}
      onChange={(val) => setTaskTextByBp((prev) => ({ ...prev, [blueprint.blueprintId]: val }))}
      onSubmit={() => void handleDispatchRun()}
      submitting={submittingRun}
      placeholder={
        allowEmptyRun
          ? '可选：补充本次运行说明，或直接点击「运行流程」'
          : '输入本次任务需求，按上方流程运行…'
      }
      submitLabel={submittingRun ? '启动中…' : '运行流程'}
      submitKind="start_dag"
      allowEmptySubmit={allowEmptyRun}
      workspacePolicy={currentBlueprintBinding.workspacePolicy}
      workspaceLabel={currentBlueprintBinding.workspaceLabel}
      repoPath={currentBlueprintBinding.repoPath}
      onWorkspaceChange={onWorkspaceChange}
      attachments={attachments}
      onAddAttachments={(items) =>
        setAttachmentsByBp((prev) => ({
          ...prev,
          [blueprint.blueprintId]: mergeAttachments(prev[blueprint.blueprintId] ?? [], items)
        }))
      }
      onRemoveAttachment={(path) =>
        setAttachmentsByBp((prev) => ({
          ...prev,
          [blueprint.blueprintId]: (prev[blueprint.blueprintId] ?? []).filter(
            (a) => a.sourcePath !== path
          )
        }))
      }
      extraContentSlot={
        extraNonDirectoryFields.length > 0 ? (
          <BlueprintExtraInputFields
            fields={extraNonDirectoryFields}
            values={extraInputs}
            onChange={(key, value) =>
              setExtraInputsByBp((prev) => ({
                ...prev,
                [blueprint.blueprintId]: { ...prev[blueprint.blueprintId], [key]: value }
              }))
            }
          />
        ) : undefined
      }
    />
  )
}
