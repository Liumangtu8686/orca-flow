import React, { useEffect, useMemo, useState } from 'react'
import { AlertCircle, ChevronDown, ChevronRight, Loader2 } from 'lucide-react'
import { cn } from '@/lib/class-names'
import type { WorkflowPlanTaskStatus } from '../../../../../shared/workflow/workflow-types'
import type { BlueprintAiPlanTaskState } from '../store/orchestrator-types'

type BlueprintPlanProgressPanelProps = {
  task: BlueprintAiPlanTaskState | null
  kind: 'draft' | 'adjust'
  onCancel?: () => void
  cancelTestId: string
  testIdPrefix: string
}

function stageLabelFor(status: WorkflowPlanTaskStatus, kind: 'draft' | 'adjust'): string {
  switch (status) {
    case 'starting':
      return '正在连接模型'
    case 'generating':
      return kind === 'adjust' ? '正在生成调整方案' : '正在生成工作流草稿'
    case 'parsing':
      return '正在校验画布结构'
    default:
      return kind === 'adjust' ? '正在生成调整方案' : '正在生成工作流草稿'
  }
}

function formatElapsedMmSs(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000))
  const mm = String(Math.floor(totalSec / 60)).padStart(2, '0')
  const ss = String(totalSec % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

export function BlueprintPlanProgressPanel({
  task,
  kind,
  onCancel,
  cancelTestId,
  testIdPrefix
}: BlueprintPlanProgressPanelProps): React.JSX.Element | null {
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [logsExpanded, setLogsExpanded] = useState(false)

  const isRunning = Boolean(
    task &&
    (task.status === 'starting' || task.status === 'generating' || task.status === 'parsing')
  )
  const isFailed = Boolean(task && task.status === 'failed')

  useEffect(() => {
    setLogsExpanded(false)
  }, [task?.planId])

  useEffect(() => {
    if (!isRunning) {
      return
    }
    setNowMs(Date.now())
    const timer = setInterval(() => {
      setNowMs(Date.now())
    }, 1000)
    return () => clearInterval(timer)
  }, [isRunning, task?.planId])

  const hasLogContent = useMemo(() => {
    if (!task) {
      return false
    }
    return task.logs.length > 0 || Boolean(task.errorDetail?.trim())
  }, [task])

  if (!task || (!isRunning && !isFailed)) {
    return null
  }

  const endMs = isRunning ? nowMs : (task.finishedAtMs ?? nowMs)
  const elapsedText = formatElapsedMmSs(endMs - task.startedAtMs)

  const renderLogBlock = (): React.JSX.Element | null => {
    if (!logsExpanded) {
      return null
    }
    return (
      <div
        data-testid={`${testIdPrefix}-logs-panel`}
        className="max-h-40 overflow-y-auto rounded-lg border border-white/[0.08] bg-[#0B0B0D] px-2.5 py-2 font-mono text-[11px] leading-relaxed scrollbar-sleek"
      >
        {task.logs.length === 0 && !task.errorDetail?.trim() ? (
          <div className="text-[#71717A]">暂无模型输出日志…</div>
        ) : (
          <div className="flex flex-col gap-1 whitespace-pre-wrap break-words">
            {task.logs.map((entry) => (
              <div
                key={entry.id}
                className={entry.stream === 'stderr' ? 'text-[#FCA5A5]' : 'text-[#D4D4D8]'}
              >
                {entry.chunk}
              </div>
            ))}
            {isFailed && task.errorDetail?.trim() ? (
              <div className="border-t border-white/[0.08] pt-1.5 text-[#FCA5A5]">
                {task.errorDetail.trim()}
              </div>
            ) : null}
          </div>
        )}
      </div>
    )
  }

  if (isFailed) {
    return (
      <div
        data-testid={`${testIdPrefix}-error`}
        className="flex flex-col gap-2 rounded-xl border border-[#EF4444]/30 bg-[#EF4444]/10 p-3 text-xs"
      >
        <div className="flex items-start gap-2 text-[#FCA5A5]">
          <AlertCircle size={14} className="mt-0.5 shrink-0" aria-hidden />
          <div className="min-w-0 flex-1 leading-relaxed">
            {task.errorMessage || '生成失败，请微调描述后重试。'}
          </div>
        </div>
        <div className="flex items-center justify-between gap-2 text-[11px] text-[#A1A1AA]">
          <span>已保留你的输入内容，可直接修改重试</span>
          {hasLogContent ? (
            <button
              type="button"
              data-testid={`${testIdPrefix}-logs-toggle`}
              aria-expanded={logsExpanded}
              onClick={() => setLogsExpanded((v) => !v)}
              className="inline-flex items-center gap-1 rounded-md border border-white/[0.1] bg-[#141416] px-2 py-0.5 text-[11px] text-[#D4D4D8] transition-colors hover:bg-[#1C1C1F] hover:text-[#F4F4F5]"
            >
              {logsExpanded ? (
                <ChevronDown size={11} aria-hidden />
              ) : (
                <ChevronRight size={11} aria-hidden />
              )}
              <span>{logsExpanded ? '收起日志' : '展开完整日志'}</span>
            </button>
          ) : null}
        </div>
        {renderLogBlock()}
      </div>
    )
  }

  return (
    <div
      data-testid={`${testIdPrefix}-progress`}
      className="flex flex-col gap-2 rounded-xl border border-white/[0.08] bg-[#111114] p-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Loader2 size={13} className="shrink-0 animate-spin text-[#10B981]" aria-hidden />
          <span data-testid={`${testIdPrefix}-stage-label`} className="font-medium text-[#E4E4E7]">
            {stageLabelFor(task.status, kind)}
          </span>
          <span
            data-testid={`${testIdPrefix}-elapsed`}
            className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-[#A1A1AA]"
          >
            {elapsedText}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-testid={`${testIdPrefix}-logs-toggle`}
            aria-expanded={logsExpanded}
            onClick={() => setLogsExpanded((v) => !v)}
            className={cn(
              'inline-flex h-7 items-center gap-1 rounded-md border border-white/[0.08] bg-[#18181B] px-2 text-[11px] text-[#A1A1AA] transition-colors hover:bg-[#232327] hover:text-[#F4F4F5]',
              logsExpanded && 'border-white/[0.16] text-[#F4F4F5]'
            )}
          >
            {logsExpanded ? (
              <ChevronDown size={11} aria-hidden />
            ) : (
              <ChevronRight size={11} aria-hidden />
            )}
            <span>{logsExpanded ? '收起日志' : '查看日志'}</span>
          </button>

          {onCancel ? (
            <button
              type="button"
              data-testid={cancelTestId}
              onClick={onCancel}
              className="inline-flex h-7 items-center rounded-md border border-white/[0.12] bg-[#1C1C1F] px-2.5 text-[11px] text-[#D4D4D8] transition-colors hover:bg-[#27272A] hover:text-[#F4F4F5]"
            >
              取消生成
            </button>
          ) : null}
        </div>
      </div>

      {renderLogBlock()}
    </div>
  )
}
