import React, { useMemo, useState } from 'react'
import { AlertTriangle, CornerUpLeft, Edit3, FastForward, FileText, Play } from 'lucide-react'
import type { SessionPhase, SessionTurnRef } from '../../../../../shared/workflow/session-model'
import { summarizeStallError } from '../../../../../shared/workflow/workflow-error-copy'
import type {
  BlueprintNode,
  NodeRuntimeRecord,
  WorkflowBlueprint,
  WorkflowBlueprintRecoverAction,
  WorkflowRunSnapshot
} from '../../../../../shared/workflow/workflow-types'
import {
  deriveGateUpstreamNodes,
  latestSessionRunId,
  sessionCommandFor
} from '../utils/session-chrome'
import { SessionCommandBar } from './SessionCommandBar'

export type StallRescuePayload = {
  action: WorkflowBlueprintRecoverAction
  targetNodeId?: string
  promptOverride?: string
  syncToBlueprint?: boolean
  comment?: string
  clearSession?: boolean
}

type BlueprintStallRescueBarProps = {
  blueprint: WorkflowBlueprint
  node: BlueprintNode
  runtime?: NodeRuntimeRecord
  busy?: boolean
  variant?: 'canvas' | 'drawer'
  onRecover: (payload: StallRescuePayload) => Promise<boolean> | void
  onInspectError?: () => void
}

function defaultInstructionOf(node: BlueprintNode, runtime?: NodeRuntimeRecord): string {
  if (runtime?.promptOverride?.trim()) {
    return runtime.promptOverride.trim()
  }
  if (node.nodeKind === 'shell') {
    return node.command
  }
  if (node.nodeKind === 'ai') {
    return node.prompt
  }
  return node.instructions ?? ''
}

export function BlueprintStallRescueBar({
  blueprint,
  node,
  runtime,
  busy = false,
  variant = 'drawer',
  onRecover,
  onInspectError
}: BlueprintStallRescueBarProps): React.JSX.Element {
  const [mode, setMode] = useState<'none' | 'tweak' | 'rollback'>('none')
  const [instruction, setInstruction] = useState(() => defaultInstructionOf(node, runtime))
  const [syncToBlueprint, setSyncToBlueprint] = useState(false)
  const upstreamNodes = useMemo(() => {
    const idx = blueprint.stages.findIndex((s) => s.nodes.some((n) => n.nodeId === node.nodeId))
    if (idx <= 0) {
      return []
    }
    return blueprint.stages.slice(0, idx).flatMap((s) => s.nodes)
  }, [blueprint.stages, node.nodeId])
  const [targetNodeId, setTargetNodeId] = useState(() =>
    node.rejectPolicy?.targetNodeId &&
    upstreamNodes.some((u) => u.nodeId === node.rejectPolicy?.targetNodeId)
      ? node.rejectPolicy.targetNodeId
      : (upstreamNodes.at(-1)?.nodeId ?? '')
  )
  const [rollbackComment, setRollbackComment] = useState('')
  const [clearSession, setClearSession] = useState(false)

  const selectedUpstream = upstreamNodes.find((u) => u.nodeId === targetNodeId) ?? null
  const hasRejectTarget = Boolean(
    node.rejectPolicy?.targetNodeId &&
    upstreamNodes.some((u) => u.nodeId === node.rejectPolicy?.targetNodeId)
  )
  const errorSnippet = summarizeStallError(runtime?.lastError?.message)
  const testIdPrefix = variant === 'canvas' ? 'canvas-rescue' : 'drawer-rescue'

  return (
    <div
      data-testid={`${testIdPrefix}-bar`}
      className={
        variant === 'canvas'
          ? 'mx-auto flex w-full max-w-[780px] flex-col gap-2.5 rounded-2xl border border-[#F59E0B]/35 bg-[#1B160F]/95 px-4 py-3 text-xs'
          : 'flex flex-col gap-2 rounded-xl border border-[#F59E0B]/35 bg-[#1B160F]/85 p-3 text-xs'
      }
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[#FCD34D]">
          <AlertTriangle size={13} className="shrink-0" aria-hidden />
          <span className="truncate font-medium">
            「{node.title}」已停滞待处理
            {errorSnippet ? ` · ${errorSnippet}` : ''}
          </span>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          data-testid={`${testIdPrefix}-rerun-btn`}
          disabled={busy}
          onClick={() => void onRecover({ action: 'rerun_node' })}
          className="inline-flex h-7 items-center gap-1 rounded-md bg-[#10B981] px-2.5 text-[11px] font-semibold text-[#052E20] transition-colors hover:bg-[#34D399] disabled:opacity-40"
        >
          <Play size={11} aria-hidden />
          <span>原地重跑本节点</span>
        </button>

        {node.nodeKind === 'ai' ? (
          <button
            type="button"
            data-testid={`${testIdPrefix}-tweak-btn`}
            disabled={busy}
            onClick={() => {
              setInstruction(defaultInstructionOf(node, runtime))
              setMode((cur) => (cur === 'tweak' ? 'none' : 'tweak'))
            }}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-white/[0.12] bg-[#141416] px-2.5 text-[11px] text-[#E4E4E7] transition-colors hover:bg-[#1E1E22] disabled:opacity-40"
          >
            <Edit3 size={11} aria-hidden />
            <span>微调指令并重跑</span>
          </button>
        ) : null}

        <button
          type="button"
          data-testid={`${testIdPrefix}-skip-btn`}
          disabled={busy}
          onClick={() => void onRecover({ action: 'skip_node' })}
          className="inline-flex h-7 items-center gap-1 rounded-md border border-white/[0.12] bg-[#141416] px-2.5 text-[11px] text-[#E4E4E7] transition-colors hover:bg-[#1E1E22] disabled:opacity-40"
        >
          <FastForward size={11} aria-hidden />
          <span>跳过本步继续</span>
        </button>

        {hasRejectTarget ? (
          <button
            type="button"
            data-testid={`${testIdPrefix}-rollback-btn`}
            disabled={busy}
            onClick={() => setMode((cur) => (cur === 'rollback' ? 'none' : 'rollback'))}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-[#F87171]/35 bg-[#2A1417] px-2.5 text-[11px] text-[#FCA5A5] transition-colors hover:bg-[#381A1E] disabled:opacity-40"
          >
            <CornerUpLeft size={11} aria-hidden />
            <span>退回上游指定节点</span>
          </button>
        ) : null}

        {onInspectError ? (
          <button
            type="button"
            data-testid={`${testIdPrefix}-inspect-error-btn`}
            onClick={onInspectError}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-white/[0.12] bg-[#141416] px-2.5 text-[11px] text-[#D4D4D8] transition-colors hover:bg-[#1E1E22]"
          >
            <FileText size={11} aria-hidden />
            <span>查看报错</span>
          </button>
        ) : null}
      </div>

      {mode === 'tweak' ? (
        <div className="flex flex-col gap-2 rounded-lg border border-white/[0.08] bg-[#0B0B0D] p-2.5">
          <textarea
            rows={3}
            data-testid={`${testIdPrefix}-tweak-input`}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder={node.nodeKind === 'shell' ? '修改本地执行命令…' : '修改本节点执行提示词…'}
            className="w-full rounded-md border border-white/[0.1] bg-[#141416] p-2 text-[11.5px] text-[#F4F4F5] focus:border-[#38BDF8]/60 focus:outline-none"
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[#A1A1AA]">
              <input
                type="checkbox"
                data-testid={`${testIdPrefix}-sync-checkbox`}
                checked={syncToBlueprint}
                onChange={(e) => setSyncToBlueprint(e.target.checked)}
              />
              <span>同步更新到工作模式</span>
            </label>
            <button
              type="button"
              data-testid={`${testIdPrefix}-tweak-submit`}
              disabled={busy || !instruction.trim()}
              onClick={() => {
                void onRecover({
                  action: 'rerun_node',
                  promptOverride: instruction.trim(),
                  syncToBlueprint
                })
                setMode('none')
              }}
              className="rounded-md bg-[#10B981] px-2.5 py-1 text-[11px] font-semibold text-[#052E20] hover:bg-[#34D399] disabled:opacity-40"
            >
              确认微调并重跑
            </button>
          </div>
        </div>
      ) : null}

      {mode === 'rollback' && upstreamNodes.length > 0 ? (
        <div className="flex flex-col gap-2 rounded-lg border border-white/[0.08] bg-[#0B0B0D] p-2.5">
          <select
            data-testid={`${testIdPrefix}-rollback-select`}
            value={targetNodeId}
            onChange={(e) => setTargetNodeId(e.target.value)}
            className="h-8 rounded-md border border-white/[0.1] bg-[#141416] px-2 text-[11.5px] text-[#F4F4F5] focus:outline-none"
          >
            {upstreamNodes.map((u) => (
              <option key={u.nodeId} value={u.nodeId}>
                退回至：{u.title}
              </option>
            ))}
          </select>
          <input
            type="text"
            data-testid={`${testIdPrefix}-rollback-comment`}
            value={rollbackComment}
            onChange={(e) => setRollbackComment(e.target.value)}
            placeholder="填写退回修改意见（可选）…"
            className="h-8 rounded-md border border-white/[0.1] bg-[#141416] px-2 text-[11.5px] text-[#F4F4F5] placeholder:text-[#71717A] focus:outline-none"
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            {selectedUpstream?.nodeKind === 'ai' ? (
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[#A1A1AA]">
                <input
                  type="checkbox"
                  data-testid={`${testIdPrefix}-clear-session`}
                  checked={clearSession}
                  onChange={(e) => setClearSession(e.target.checked)}
                />
                <span>清空记忆、新开会话重做</span>
              </label>
            ) : (
              <span />
            )}
            <button
              type="button"
              data-testid={`${testIdPrefix}-rollback-submit`}
              disabled={busy || !targetNodeId}
              onClick={() => {
                void onRecover({
                  action: 'rollback_to_upstream',
                  targetNodeId,
                  comment: rollbackComment.trim() || undefined,
                  clearSession
                })
                setMode('none')
              }}
              className="rounded-md bg-[#EF4444]/85 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#EF4444] disabled:opacity-40"
            >
              确认退回上游
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

export function BlueprintRunCommandFooter({
  blueprint,
  snapshot,
  sessionTurns,
  sessionPhase,
  stalledEntry,
  waitingGateNode,
  submittingRun,
  recoverBusy,
  onRecoverNode,
  onInspectError,
  onStop,
  onApprove,
  onReturnLatest,
  onSubmit
}: {
  blueprint: WorkflowBlueprint
  snapshot: WorkflowRunSnapshot
  sessionTurns: readonly SessionTurnRef[]
  sessionPhase: SessionPhase
  stalledEntry: {
    runtime: NodeRuntimeRecord
    node: BlueprintNode
    blueprint: WorkflowBlueprint
  } | null
  waitingGateNode: { runtime: NodeRuntimeRecord; node: BlueprintNode } | null
  submittingRun: boolean
  recoverBusy: boolean
  onRecoverNode: (nodeId: string, payload: StallRescuePayload) => Promise<boolean>
  onInspectError?: (nodeId: string) => void
  onStop: () => void
  onApprove: (nodeId: string) => void
  onReturnLatest: (latestId: string) => void
  onSubmit: (text: string, gateTargetNodeId?: string) => void
}): React.JSX.Element {
  const gateUpstreamNodes = useMemo(
    () => deriveGateUpstreamNodes(snapshot, blueprint, waitingGateNode?.node.nodeId),
    [snapshot, blueprint, waitingGateNode?.node.nodeId]
  )
  return (
    <div className="flex flex-col gap-2">
      {stalledEntry ? (
        <div className="px-5 pt-2">
          <BlueprintStallRescueBar
            key={`canvas_rescue_${snapshot.run.runId}_${stalledEntry.runtime.nodeId}_${stalledEntry.runtime.revision}`}
            blueprint={stalledEntry.blueprint}
            node={stalledEntry.node}
            runtime={stalledEntry.runtime}
            busy={recoverBusy}
            variant="canvas"
            onRecover={(payload) => onRecoverNode(stalledEntry.node.nodeId, payload)}
            onInspectError={
              onInspectError ? () => onInspectError(stalledEntry.node.nodeId) : undefined
            }
          />
        </div>
      ) : null}
      <SessionCommandBar
        model={sessionCommandFor({ snapshot, turns: sessionTurns, phase: sessionPhase })}
        busy={submittingRun}
        progress={`执行中 · 阶段 ${Math.min((snapshot.blueprintState?.stageIndex ?? 0) + 1, snapshot.blueprintState?.blueprint.stages.length ?? 1)}`}
        gateUpstreamNodes={gateUpstreamNodes}
        defaultGateTargetId={waitingGateNode?.node.rejectPolicy?.targetNodeId ?? null}
        onStop={onStop}
        onApprove={() => {
          if (waitingGateNode) {
            onApprove(waitingGateNode.runtime.nodeId)
          }
        }}
        onReturnLatest={() => {
          const latestId = latestSessionRunId(sessionTurns)
          if (latestId) {
            onReturnLatest(latestId)
          }
        }}
        onSubmit={onSubmit}
      />
    </div>
  )
}
