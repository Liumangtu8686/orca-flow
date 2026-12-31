import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  WorkflowBlueprint,
  WorkflowCliId,
  WorkflowDraftPlanResult,
  WorkflowErrorCode,
  WorkflowEventRecord,
  WorkflowMutationResult,
  WorkflowPlanGetStatusResult,
  WorkflowPlanKind,
  WorkflowPlanLogStream,
  WorkflowPlanStartResult,
  WorkflowPlanStatusEventPayload,
  WorkflowPlanTaskSnapshot,
  WorkflowPlanTaskStatus
} from '../../../../shared/workflow/workflow-types'
import type { CliAdapterRegistry } from '../adapters/cli-adapter-registry'
import type { CliRadarService } from '../adapters/cli-radar-service'
import type { WorkflowSkillsBridge } from '../adapters/workflow-skills-bridge'
import type { WorkflowBlueprintService } from '../blueprint/blueprint-service'
import type { WorkflowDb } from '../db/workflow-db'
import type { EventSubscriber } from './workflow-engine'
import { failMutation } from './workflow-interventions'
import {
  appendPlanLogChunk,
  cleanupEphemeralGrokPlannerSession,
  createInitialPlanTaskRecord,
  formatPlannerTailLog,
  persistDraftBlueprintForTask,
  pruneExpiredPlanTasks,
  toPlanTaskSnapshot,
  type PlanSubscriberEntry,
  type PlanTaskRecord
} from './workflow-planner-persistence'
import { readStoredPlannerPref, resolveEffectivePlannerModel } from './workflow-planner-prefs'
import {
  buildPlannerPrompt,
  extractBalancedJsonObject,
  parseAndSanitizePlannerOutput,
  type GenerateWorkflowPlanParams,
  type PlannerSanitizeContext
} from './workflow-planner-prompt'

export { extractBalancedJsonObject, parseAndSanitizePlannerOutput }
export type { GenerateWorkflowPlanParams, PlannerSanitizeContext }

/** Generous zombie-process guard only; never kills long-thinking CLIs for silence. */
export const PLANNER_HARD_TIMEOUT_MS = 15 * 60 * 1000
export const PLANNER_LOG_BUFFER_MAX_BYTES = 64 * 1024
export const PLANNER_LOG_BUFFER_MAX_EVENTS = 240

const PLANNER_SINGLE_CHUNK_MAX_CHARS = 4096
const FINISHED_TASK_TTL_MS = 30 * 60 * 1000
const MAX_RETAINED_FINISHED_TASKS = 20
const PLANNER_TARGET_ID_RE = /^(?:plan|bpplan|bpadj)_/

export function isPlannerTargetId(id: string): boolean {
  return PLANNER_TARGET_ID_RE.test(id)
}

export class WorkflowDraftPlanner {
  private readonly tasks = new Map<string, PlanTaskRecord>()
  private readonly tasksByBlueprintId = new Map<string, PlanTaskRecord>()

  constructor(
    private readonly adapters: CliAdapterRegistry,
    private readonly radar: CliRadarService,
    private readonly db?: WorkflowDb,
    private readonly skillsBridge?: WorkflowSkillsBridge,
    private readonly blueprints?: WorkflowBlueprintService
  ) {}

  ownsTargetId(id: string): boolean {
    return this.tasks.has(id) || isPlannerTargetId(id)
  }

  getStatus(params: { blueprintId?: string; planId?: string } = {}): WorkflowPlanGetStatusResult {
    this.pruneExpiredTasks()
    let target: PlanTaskRecord | null = null
    if (params.planId?.trim()) {
      target = this.tasks.get(params.planId.trim()) ?? null
    } else if (params.blueprintId?.trim()) {
      target = this.tasksByBlueprintId.get(params.blueprintId.trim()) ?? null
    }

    const seen = new Set<string>()
    const tasks: WorkflowPlanTaskSnapshot[] = []
    for (const record of this.tasksByBlueprintId.values()) {
      if (!seen.has(record.planId)) {
        seen.add(record.planId)
        tasks.push(toPlanTaskSnapshot(record))
      }
    }
    return {
      task: target ? toPlanTaskSnapshot(target) : null,
      tasks
    }
  }

  start(params: GenerateWorkflowPlanParams): WorkflowMutationResult<WorkflowPlanStartResult> {
    const trimmedPrompt = params.prompt.trim()
    if (!trimmedPrompt) {
      return failMutation('SCHEMA_VALIDATION_FAILED', '请先输入任务描述后再生成编排草案。')
    }
    this.pruneExpiredTasks()

    const blueprintId = params.blueprintId?.trim() || null
    if (blueprintId) {
      const existingForBp = this.tasksByBlueprintId.get(blueprintId)
      if (existingForBp && !existingForBp.terminal) {
        return failMutation(
          'INVALID_STATE_TRANSITION',
          '该工作模式正在生成草稿中，请等待完成或先取消当前任务。',
          true
        )
      }
    }

    const planId = params.requestId?.trim() || `plan_${randomBytes(6).toString('hex')}`
    const existing = this.tasks.get(planId)
    if (existing && !existing.terminal) {
      void this.cancel(planId)
    }

    const kind: WorkflowPlanKind =
      params.planKind ?? (planId.startsWith('bpadj_') ? 'adjust' : 'draft')
    const task = createInitialPlanTaskRecord({
      planId,
      blueprintId,
      kind,
      prompt: trimmedPrompt,
      now: new Date().toISOString()
    })
    this.tasks.set(planId, task)
    if (blueprintId) {
      this.tasksByBlueprintId.set(blueprintId, task)
    }
    this.emitStatus(task, 'starting')
    void this.runTask(task, params, trimmedPrompt)
    return { ok: true, data: { planId } }
  }

  async cancel(planId: string): Promise<boolean> {
    const task = this.tasks.get(planId) ?? this.tasksByBlueprintId.get(planId)
    if (!task || task.terminal) {
      return false
    }
    task.cancelled = true
    const handle = task.handle
    task.handle = null
    this.emitStatus(task, 'cancelled')
    if (handle) {
      await handle.terminate('cancel').catch(() => {})
    }
    return true
  }

  subscribe(
    planId: string,
    afterSeq: number,
    includeLogs: boolean,
    emit: EventSubscriber
  ): () => void {
    const task = this.tasks.get(planId)
    if (!task) {
      if (afterSeq === 0) {
        const now = new Date().toISOString()
        const missingPayload: WorkflowPlanStatusEventPayload = {
          planId,
          status: 'failed',
          errorCode: 'RUN_NOT_FOUND',
          errorMessage: '未找到对应的起草任务或任务已结束，请重新生成。',
          startedAt: now,
          updatedAt: now
        }
        emit({
          seq: 1,
          runId: planId,
          type: 'plan.status_changed',
          payload: missingPayload as unknown as Record<string, unknown>,
          createdAt: now
        })
      }
      return () => {}
    }

    const replayEvents: WorkflowEventRecord[] = [...task.statusEvents]
    if (includeLogs) {
      for (const entry of task.logEvents) {
        replayEvents.push(entry.event)
      }
    }
    replayEvents.sort((a, b) => a.seq - b.seq)
    for (const evt of replayEvents) {
      if (evt.seq > afterSeq) {
        try {
          emit(evt)
        } catch {
          // Subscriber errors never break planner lifecycle
        }
      }
    }

    if (task.terminal) {
      return () => {}
    }
    const sub: PlanSubscriberEntry = { includeLogs, emit }
    task.subscribers.add(sub)
    return () => {
      task.subscribers.delete(sub)
    }
  }

  private emitStatus(
    task: PlanTaskRecord,
    status: WorkflowPlanTaskStatus,
    extra: {
      result?: WorkflowDraftPlanResult
      persistedBlueprint?: WorkflowBlueprint
      errorCode?: WorkflowErrorCode
      errorMessage?: string
      detail?: string | null
    } = {}
  ): void {
    if (task.terminal) {
      return
    }
    const now = new Date().toISOString()
    task.status = status
    task.updatedAt = now
    if (extra.result) {
      task.result = extra.result
    }
    if (extra.persistedBlueprint) {
      task.persistedBlueprint = extra.persistedBlueprint
    }
    if (extra.errorCode) {
      task.errorCode = extra.errorCode
    }
    if (extra.errorMessage) {
      task.errorMessage = extra.errorMessage
    }
    if (extra.detail !== undefined) {
      task.detail = extra.detail
    }
    task.seq += 1
    const isTerminal = status === 'succeeded' || status === 'failed' || status === 'cancelled'
    if (isTerminal) {
      task.terminal = true
      task.finishedAt = now
      task.finishedAtMs = Date.now()
    }
    const payload: WorkflowPlanStatusEventPayload = {
      planId: task.planId,
      blueprintId: task.blueprintId,
      kind: task.kind,
      prompt: task.prompt,
      status,
      plannerCliId: task.plannerCliId,
      plannerModel: task.plannerModel,
      plannerEffort: task.plannerEffort,
      ...(extra.result ? { result: extra.result } : {}),
      ...(extra.persistedBlueprint ? { persistedBlueprint: extra.persistedBlueprint } : {}),
      ...(extra.errorCode ? { errorCode: extra.errorCode } : {}),
      ...(extra.errorMessage ? { errorMessage: extra.errorMessage } : {}),
      ...(extra.detail !== undefined ? { detail: extra.detail } : {}),
      startedAt: task.startedAt,
      updatedAt: now
    }
    const evt: WorkflowEventRecord = {
      seq: task.seq,
      runId: task.planId,
      type: 'plan.status_changed',
      payload: payload as unknown as Record<string, unknown>,
      createdAt: now
    }
    task.statusEvents.push(evt)
    for (const sub of task.subscribers) {
      try {
        sub.emit(evt)
      } catch {
        // Ignore subscriber exceptions
      }
    }
    if (isTerminal) {
      task.subscribers.clear()
      this.pruneExpiredTasks()
    }
  }

  private pushLogChunk(
    task: PlanTaskRecord,
    stream: WorkflowPlanLogStream,
    rawChunk: string
  ): void {
    appendPlanLogChunk({
      task,
      stream,
      rawChunk,
      maxChunkChars: PLANNER_SINGLE_CHUNK_MAX_CHARS,
      maxEvents: PLANNER_LOG_BUFFER_MAX_EVENTS,
      maxBytes: PLANNER_LOG_BUFFER_MAX_BYTES
    })
  }

  private pruneExpiredTasks(): void {
    pruneExpiredPlanTasks(
      this.tasks,
      this.tasksByBlueprintId,
      FINISHED_TASK_TTL_MS,
      MAX_RETAINED_FINISHED_TASKS
    )
  }

  private async runTask(
    task: PlanTaskRecord,
    params: GenerateWorkflowPlanParams,
    trimmedPrompt: string
  ): Promise<void> {
    let tempCwd: string | null = null
    let chosenCliId: WorkflowCliId | null = null
    let capturedSessionId: string | null = null
    try {
      const radarRes = await this.radar.listClis(false)
      if (task.cancelled) {
        this.emitStatus(task, 'cancelled')
        return
      }
      const onlineAi = radarRes.clis.filter(
        (c) => c.adapterRegistered && c.online && c.id !== 'shell' && c.id !== 'custom'
      )
      const storedPref = this.db ? readStoredPlannerPref(this.db) : null
      const preferred = params.preferredCliId
        ? {
            cliId: params.preferredCliId,
            model: params.preferredModel ?? null,
            effort: params.preferredEffort ?? null
          }
        : storedPref
      const { effective: chosen } = resolveEffectivePlannerModel(radarRes.clis, preferred)
      if (!chosen || onlineAi.length === 0) {
        this.emitStatus(task, 'failed', {
          errorCode: 'CLI_UNAVAILABLE',
          errorMessage: '当前没有在线且已登录的 AI 模型工具，请先检查登录状态。'
        })
        return
      }
      chosenCliId = chosen.cliId
      task.plannerCliId = chosen.cliId
      task.plannerModel = chosen.model
      task.plannerEffort = chosen.effort

      const availableSkills = this.skillsBridge
        ? await this.skillsBridge.listSkills(params.repoPath ?? null, false).catch(() => [])
        : []
      if (task.cancelled) {
        this.emitStatus(task, 'cancelled')
        return
      }

      tempCwd = await mkdtemp(join(tmpdir(), 'orca-wf-plan-'))
      if (task.cancelled) {
        this.emitStatus(task, 'cancelled')
        return
      }

      const promptText = buildPlannerPrompt(params, onlineAi, availableSkills)
      const handle = await this.adapters.spawnExecutionAsync({
        executionId: task.planId,
        mode: 'dag_workflow',
        cliId: chosen.cliId,
        customCommandRef: null,
        model: chosen.model,
        effort: chosen.effort,
        workspacePolicy: 'none',
        mcpPolicy: 'disabled',
        cwd: tempCwd,
        promptText,
        plannerMode: true,
        // Prevent Orca agent-hook listeners from adopting temporary planner runs into main chat history.
        extraEnv: { ORCA_PANE_KEY: '', ORCA_AGENT_PANE: '' },
        maxSummaryChars: 65_536,
        turnTimeoutMs: PLANNER_HARD_TIMEOUT_MS,
        armTurnTimeout: false,
        hardDeadlineMs: Date.now() + PLANNER_HARD_TIMEOUT_MS,
        onLogChunk: (stream, chunk) => this.pushLogChunk(task, stream, chunk)
      })
      if (task.cancelled) {
        await handle.terminate('cancel').catch(() => {})
        this.emitStatus(task, 'cancelled')
        return
      }
      task.handle = handle
      this.emitStatus(task, 'generating')

      const exit = await handle.done
      capturedSessionId = exit.nativeSessionId
      if (task.cancelled || exit.cancelled) {
        this.emitStatus(task, 'cancelled')
        return
      }
      if (exit.timedOut) {
        const hardMin = Math.round(PLANNER_HARD_TIMEOUT_MS / 60_000)
        const tail = formatPlannerTailLog(exit.rawStdoutTail, exit.rawStderrTail)
        this.emitStatus(task, 'failed', {
          errorCode: 'PROCESS_TEARDOWN_TIMEOUT',
          errorMessage: `AI 起草达到最长运行上限（${hardMin} 分钟）仍未完成，已中止任务。`,
          detail: tail || null
        })
        return
      }
      if (exit.authBlocked) {
        this.emitStatus(task, 'failed', {
          errorCode: 'CLI_UNAVAILABLE',
          errorMessage: exit.authMessage ?? '当前起草模型需要登录认证，请完成后重试。'
        })
        return
      }

      this.emitStatus(task, 'parsing')
      const rawOutput = exit.assistantSummary || exit.rawStdoutTail
      if (exit.exitCode !== 0 && !rawOutput.trim()) {
        const tail = formatPlannerTailLog(exit.rawStdoutTail, exit.rawStderrTail)
        this.emitStatus(task, 'failed', {
          errorCode: 'INTERNAL_ERROR',
          errorMessage: `模型执行异常退出（退出码 ${exit.exitCode ?? '未知'}），请展开日志查看详情或重试。`,
          detail: tail || null
        })
        return
      }

      const fallbackGoal = params.draftGoal?.trim() || trimmedPrompt
      const sanitized = parseAndSanitizePlannerOutput(rawOutput, {
        workspacePolicy: params.workspacePolicy,
        onlineClis: onlineAi,
        availableSkillNames: new Set(availableSkills.map((s) => s.name)),
        fallbackTitle: fallbackGoal.slice(0, 36)
      })
      if (!sanitized.ok) {
        const tail = formatPlannerTailLog(exit.rawStdoutTail, exit.rawStderrTail)
        if (exit.exitCode !== 0) {
          this.emitStatus(task, 'failed', {
            errorCode: 'INTERNAL_ERROR',
            errorMessage: `模型执行异常退出（退出码 ${exit.exitCode ?? '未知'}），请展开日志查看详情或重试。`,
            detail: tail || null
          })
          return
        }
        this.emitStatus(task, 'failed', {
          errorCode: 'SCHEMA_VALIDATION_FAILED',
          errorMessage: sanitized.error,
          detail: tail || null
        })
        return
      }

      const result: WorkflowDraftPlanResult = {
        requestId: task.planId,
        plannerCliId: chosen.cliId,
        plannerModel: chosen.model,
        plannerEffort: chosen.effort,
        title: sanitized.title,
        rationale: sanitized.rationale,
        executionSpace: sanitized.executionSpace,
        stages: sanitized.stages
      }
      const persisted = persistDraftBlueprintForTask({
        blueprints: this.blueprints,
        task,
        params,
        result,
        allClis: radarRes.clis
      })
      if (!persisted.ok) {
        this.emitStatus(task, 'failed', {
          errorCode: persisted.code,
          errorMessage: persisted.message
        })
        return
      }
      if (persisted.blueprint) {
        this.tasksByBlueprintId.set(persisted.blueprint.blueprintId, task)
      }

      this.emitStatus(task, 'succeeded', {
        result,
        ...(persisted.blueprint ? { persistedBlueprint: persisted.blueprint } : {})
      })
    } catch (err) {
      if (!task.cancelled) {
        const detail = err instanceof Error ? err.message : String(err)
        this.emitStatus(task, 'failed', {
          errorCode: 'INTERNAL_ERROR',
          errorMessage: 'AI 起草过程发生异常，请重试或切换模型。',
          detail
        })
      }
    } finally {
      task.handle = null
      if (chosenCliId === 'grok') {
        await cleanupEphemeralGrokPlannerSession(tempCwd, capturedSessionId).catch(() => {})
      }
      if (tempCwd) {
        await rm(tempCwd, { recursive: true, force: true }).catch(() => {})
      }
    }
  }
}
