import React, { useState } from 'react'
import { ArrowUp, Loader2, Paperclip, Pause, Play, Sparkles, X } from 'lucide-react'
import { cn } from '@/lib/class-names'
import type { WorkspacePolicy } from '../../../../../shared/workflow/workflow-types'
import type { DraftAttachment } from '../store/orchestrator-types'
import { extractDroppedAttachments, pickLocalAttachments } from '../utils/attachment-picker'
import type { ResolvedWorkspaceBinding } from '../utils/workspace-probe'
import { WorkspaceBindPopover } from './WorkspaceBindPopover'

const EMPTY_ATTACHMENTS: DraftAttachment[] = []
const INTERNAL_ORCH_MIME = 'application/x-orca-orch-drag'

type ComposerCapsuleProps = {
  value: string
  onChange: (value: string) => void
  onSubmit: () => void
  submitting: boolean
  placeholder: string
  submitLabel: string
  submitKind: 'send' | 'start_dag' | 'pause_dag' | 'resume_dag' | 'plan_dag'
  allowEmptySubmit?: boolean
  disabled?: boolean
  disabledHint?: string
  submitShortcut?: 'enter' | 'mod_enter'
  extraContentSlot?: React.ReactNode
  headerRightSlot?: React.ReactNode
  autonomousModelSlot?: React.ReactNode
  plannerModelSlot?: React.ReactNode
  planning?: boolean
  onCancelPlan?: () => void
  onPauseDag?: () => void
  onResumeDag?: () => void
  workspacePolicy: WorkspacePolicy
  workspaceLabel: string
  repoPath: string
  workspaceReadOnly?: boolean
  hideWorkspaceSelector?: boolean
  onWorkspaceChange: (binding: ResolvedWorkspaceBinding) => void
  dagSummaryText?: string
  dagSummarySlot?: React.ReactNode
  attachments?: DraftAttachment[]
  onAddAttachments?: (attachments: DraftAttachment[]) => void
  onRemoveAttachment?: (sourcePath: string) => void
  testIdPrefix?: string
}

export function ComposerCapsule({
  value,
  onChange,
  onSubmit,
  submitting,
  placeholder,
  submitLabel,
  submitKind,
  allowEmptySubmit = false,
  disabled = false,
  disabledHint,
  submitShortcut,
  extraContentSlot,
  headerRightSlot,
  autonomousModelSlot,
  plannerModelSlot,
  planning = false,
  onCancelPlan,
  onPauseDag,
  onResumeDag,
  workspacePolicy,
  workspaceLabel,
  repoPath,
  workspaceReadOnly = false,
  hideWorkspaceSelector = false,
  onWorkspaceChange,
  dagSummaryText,
  dagSummarySlot,
  attachments = EMPTY_ATTACHMENTS,
  onAddAttachments,
  onRemoveAttachment,
  testIdPrefix = 'composer'
}: ComposerCapsuleProps): React.JSX.Element {
  const [fileDragActive, setFileDragActive] = useState(false)

  const handlePickFiles = async (): Promise<void> => {
    if (disabled || !onAddAttachments) {
      return
    }
    const picked = await pickLocalAttachments()
    if (picked.length > 0) {
      onAddAttachments(picked)
    }
  }

  const isExternalFileDrag = (e: React.DragEvent): boolean => {
    if (disabled || !onAddAttachments) {
      return false
    }
    const types = Array.from(e.dataTransfer?.types ?? [])
    return types.includes('Files') && !types.includes(INTERNAL_ORCH_MIME)
  }

  const effectiveShortcut = submitShortcut ?? 'mod_enter'

  return (
    <div className="shrink-0 px-5 pb-4 pt-2">
      <div
        onDragOver={(e) => {
          if (isExternalFileDrag(e)) {
            e.preventDefault()
            e.dataTransfer.dropEffect = 'copy'
            setFileDragActive(true)
          }
        }}
        onDragLeave={(e) => {
          if (fileDragActive && !e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setFileDragActive(false)
          }
        }}
        onDrop={(e) => {
          if (!isExternalFileDrag(e)) {
            return
          }
          e.preventDefault()
          setFileDragActive(false)
          const dropped = extractDroppedAttachments(e.dataTransfer)
          if (dropped.length > 0 && onAddAttachments) {
            onAddAttachments(dropped)
          }
        }}
        className={cn(
          'orca-orch-elevated mx-auto flex w-full max-w-[780px] flex-col gap-2.5 rounded-2xl p-3 transition-colors',
          fileDragActive && 'border-white/30 bg-[#1A1A1E]',
          disabled && 'opacity-55'
        )}
      >
        {!hideWorkspaceSelector || headerRightSlot ? (
          <div className="flex items-center justify-between gap-2">
            {!hideWorkspaceSelector ? (
              <WorkspaceBindPopover
                workspacePolicy={workspacePolicy}
                workspaceLabel={workspaceLabel}
                repoPath={repoPath}
                readOnly={workspaceReadOnly}
                onChange={onWorkspaceChange}
              />
            ) : (
              <span />
            )}
            {headerRightSlot}
          </div>
        ) : null}

        {extraContentSlot}

        {attachments.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {attachments.map((att) => (
              <span
                key={att.sourcePath}
                title={att.sourcePath}
                className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.08] bg-[#1C1C1F] px-2 py-0.5 font-mono text-[11px] text-[#D4D4D8]"
              >
                <span className="max-w-[180px] truncate">{att.displayName}</span>
                {onRemoveAttachment ? (
                  <button
                    type="button"
                    onClick={() => onRemoveAttachment(att.sourcePath)}
                    className="text-[#71717A] hover:text-[#F4F4F5]"
                    aria-label={`移除 ${att.displayName}`}
                  >
                    <X size={11} />
                  </button>
                ) : null}
              </span>
            ))}
          </div>
        ) : null}

        <textarea
          rows={2}
          value={value}
          disabled={disabled}
          data-testid={`${testIdPrefix}-input`}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (disabled || planning || submitting) {
              return
            }
            const plainEnter =
              !e.nativeEvent.isComposing &&
              e.keyCode !== 229 &&
              (e.key === 'Enter' || e.key === 'NumpadEnter') &&
              !e.shiftKey &&
              !e.altKey &&
              !e.ctrlKey &&
              !e.metaKey
            if (effectiveShortcut === 'enter' && plainEnter) {
              e.preventDefault()
              onSubmit()
            } else if (
              effectiveShortcut === 'mod_enter' &&
              e.key === 'Enter' &&
              (e.ctrlKey || e.metaKey)
            ) {
              e.preventDefault()
              onSubmit()
            }
          }}
          placeholder={disabled && disabledHint ? disabledHint : placeholder}
          className="max-h-36 min-h-[44px] w-full resize-none bg-transparent text-[13.5px] leading-relaxed text-[#F4F4F5] placeholder:text-[#71717A] focus:outline-none disabled:cursor-not-allowed"
        />

        <div className="flex items-center justify-between gap-2 pt-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {onAddAttachments ? (
              <button
                type="button"
                disabled={disabled}
                data-testid={`${testIdPrefix}-attach-btn`}
                onClick={() => void handlePickFiles()}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-white/[0.08] bg-[#1C1C1F] px-2.5 text-xs text-[#D4D4D8] transition-colors hover:bg-[#232327] hover:text-[#F4F4F5] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Paperclip size={12} className="text-[#A1A1AA]" aria-hidden />
                <span>附件</span>
              </button>
            ) : null}

            {autonomousModelSlot ? autonomousModelSlot : null}

            {dagSummarySlot ? (
              dagSummarySlot
            ) : dagSummaryText ? (
              <span className="inline-flex h-7 items-center rounded-lg border border-white/[0.08] bg-[#1C1C1F] px-2.5 text-xs text-[#A1A1AA]">
                {dagSummaryText}
              </span>
            ) : null}
          </div>

          {planning ? (
            <div className="inline-flex items-center gap-1.5">
              <span className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-white/[0.08] bg-[#1C1C1F] px-3 text-xs text-[#A1A1AA]">
                <Loader2 size={12} className="animate-spin" aria-hidden />
                <span>规划中…</span>
              </span>
              {onCancelPlan ? (
                <button
                  type="button"
                  data-testid={`${testIdPrefix}-cancel-plan-btn`}
                  onClick={onCancelPlan}
                  className="inline-flex h-8 items-center rounded-lg border border-white/[0.1] bg-[#1C1C1F] px-2.5 text-xs text-[#D4D4D8] hover:bg-[#232327] hover:text-[#F4F4F5]"
                >
                  取消
                </button>
              ) : null}
            </div>
          ) : submitKind === 'pause_dag' && onPauseDag ? (
            <button
              type="button"
              data-testid={`${testIdPrefix}-pause-btn`}
              onClick={onPauseDag}
              className="orca-orch-cta inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-xs"
            >
              <Pause size={12} aria-hidden />
              <span>{submitLabel}</span>
            </button>
          ) : submitKind === 'resume_dag' && onResumeDag ? (
            <button
              type="button"
              data-testid={`${testIdPrefix}-resume-btn`}
              onClick={onResumeDag}
              className="orca-orch-cta inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-xs"
            >
              <Play size={12} fill="currentColor" aria-hidden />
              <span>{submitLabel}</span>
            </button>
          ) : (
            <div className="inline-flex items-center gap-1.5">
              {plannerModelSlot}
              <button
                type="button"
                disabled={disabled || submitting || (!allowEmptySubmit && !value.trim())}
                data-testid={`${testIdPrefix}-submit-btn`}
                onClick={onSubmit}
                className="orca-orch-cta inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-xs disabled:cursor-not-allowed disabled:opacity-40"
              >
                {submitKind === 'plan_dag' ? (
                  <Sparkles size={12} aria-hidden />
                ) : submitKind === 'start_dag' ? (
                  <Play size={12} fill="currentColor" aria-hidden />
                ) : (
                  <ArrowUp size={13} aria-hidden />
                )}
                <span>{submitLabel}</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
