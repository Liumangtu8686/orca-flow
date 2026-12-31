import { execFile } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  grokEncodedCwdDirName,
  resolveGrokSessionsDir
} from '../../../../shared/agent-hook-listener/providers/grok/grok-session-paths'
import {
  convertPlannedStagesToBlueprintStages,
  DEFAULT_BLUEPRINT_INPUTS,
  deriveConciseBlueprintTitle,
  DRAFT_BLUEPRINT_ID,
  isDefaultDraftBlueprintName,
  pickUniqueBlueprintName
} from '../../../../shared/workflow/workflow-blueprint-planner'
import {
  UNGROUPED_BLUEPRINT_GROUP_ID,
  type CliRadarEntry,
  type WorkflowBlueprint,
  type WorkflowCliId,
  type WorkflowDraftPlanResult,
  type WorkflowEffort,
  type WorkflowErrorCode,
  type WorkflowEventRecord,
  type WorkflowPlanKind,
  type WorkflowPlanLogEntry,
  type WorkflowPlanLogEventPayload,
  type WorkflowPlanLogStream,
  type WorkflowPlanTaskSnapshot,
  type WorkflowPlanTaskStatus
} from '../../../../shared/workflow/workflow-types'
import type { CliExecutionHandle } from '../adapters/cli-adapter-types'
import type { WorkflowBlueprintService } from '../blueprint/blueprint-service'
import type { EventSubscriber } from './workflow-engine'
import type { GenerateWorkflowPlanParams } from './workflow-planner-prompt'

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{4,128}$/
const ANSI_ESCAPE_RE = new RegExp(String.raw`\u001b\[[0-9;]*[a-zA-Z]`, 'g')

export type PlanSubscriberEntry = {
  includeLogs: boolean
  emit: EventSubscriber
}

export type PlanTaskRecord = {
  planId: string
  blueprintId: string | null
  kind: WorkflowPlanKind
  prompt: string
  status: WorkflowPlanTaskStatus
  startedAt: string
  updatedAt: string
  finishedAt: string | null
  plannerCliId: WorkflowCliId | null
  plannerModel: string | null
  plannerEffort: WorkflowEffort
  result: WorkflowDraftPlanResult | null
  persistedBlueprint: WorkflowBlueprint | null
  errorCode: WorkflowErrorCode | null
  errorMessage: string | null
  detail: string | null
  handle: CliExecutionHandle | null
  cancelled: boolean
  terminal: boolean
  finishedAtMs: number | null
  seq: number
  statusEvents: WorkflowEventRecord[]
  logEvents: { event: WorkflowEventRecord; entry: WorkflowPlanLogEntry; bytes: number }[]
  logBufferBytes: number
  subscribers: Set<PlanSubscriberEntry>
}

export function cleanPlannerLogText(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '').replace(/\r\n/g, '\n')
}

export function formatPlannerTailLog(rawStdoutTail: string, rawStderrTail: string): string {
  const stderr = cleanPlannerLogText(rawStderrTail).trim()
  const stdout = cleanPlannerLogText(rawStdoutTail).trim()
  const parts: string[] = []
  if (stderr) {
    parts.push(`错误输出：\n${stderr.slice(-1600)}`)
  }
  if (stdout) {
    const budget = stderr ? 1200 : 2400
    parts.push(`标准输出：\n${stdout.slice(-budget)}`)
  }
  return parts.join('\n\n')
}

export async function cleanupEphemeralGrokPlannerSession(
  tempCwd: string | null,
  nativeSessionId: string | null
): Promise<void> {
  if (nativeSessionId && SAFE_SESSION_ID_RE.test(nativeSessionId)) {
    await new Promise<void>((resolve) => {
      execFile(
        'grok',
        ['sessions', 'delete', nativeSessionId],
        { timeout: 5_000, env: { ...process.env, GROK_STORAGE_MODE: 'local' } },
        () => resolve()
      )
    })
  }
  if (tempCwd) {
    const encoded = grokEncodedCwdDirName(tempCwd)
    if (encoded) {
      await rm(join(resolveGrokSessionsDir(), encoded), { recursive: true, force: true }).catch(
        () => {}
      )
    }
  }
}

export function toPlanTaskSnapshot(task: PlanTaskRecord): WorkflowPlanTaskSnapshot {
  return {
    planId: task.planId,
    blueprintId: task.blueprintId,
    kind: task.kind,
    prompt: task.prompt,
    status: task.status,
    startedAt: task.startedAt,
    updatedAt: task.updatedAt,
    finishedAt: task.finishedAt,
    lastSeq: task.seq,
    plannerCliId: task.plannerCliId,
    plannerModel: task.plannerModel,
    plannerEffort: task.plannerEffort,
    logs: task.logEvents.map((item) => item.entry),
    ...(task.result ? { result: task.result } : {}),
    ...(task.persistedBlueprint ? { persistedBlueprint: task.persistedBlueprint } : {}),
    ...(task.errorCode ? { errorCode: task.errorCode } : {}),
    ...(task.errorMessage ? { errorMessage: task.errorMessage } : {}),
    ...(task.detail !== null ? { detail: task.detail } : {})
  }
}

export function createInitialPlanTaskRecord(args: {
  planId: string
  blueprintId: string | null
  kind: WorkflowPlanKind
  prompt: string
  now: string
}): PlanTaskRecord {
  return {
    planId: args.planId,
    blueprintId: args.blueprintId,
    kind: args.kind,
    prompt: args.prompt,
    status: 'starting',
    startedAt: args.now,
    updatedAt: args.now,
    finishedAt: null,
    plannerCliId: null,
    plannerModel: null,
    plannerEffort: null,
    result: null,
    persistedBlueprint: null,
    errorCode: null,
    errorMessage: null,
    detail: null,
    handle: null,
    cancelled: false,
    terminal: false,
    finishedAtMs: null,
    seq: 0,
    statusEvents: [],
    logEvents: [],
    logBufferBytes: 0,
    subscribers: new Set()
  }
}

export function pruneExpiredPlanTasks(
  tasks: Map<string, PlanTaskRecord>,
  tasksByBlueprintId: Map<string, PlanTaskRecord>,
  ttlMs: number,
  maxRetained: number
): void {
  const removeRecord = (task: PlanTaskRecord): void => {
    tasks.delete(task.planId)
    for (const [bpId, mapped] of tasksByBlueprintId.entries()) {
      if (mapped.planId === task.planId) {
        tasksByBlueprintId.delete(bpId)
      }
    }
  }
  const nowMs = Date.now()
  const finished: PlanTaskRecord[] = []
  for (const task of tasks.values()) {
    if (!task.terminal || task.finishedAtMs === null) {
      continue
    }
    if (nowMs - task.finishedAtMs > ttlMs) {
      removeRecord(task)
    } else {
      finished.push(task)
    }
  }
  if (finished.length > maxRetained) {
    finished.sort((a, b) => (a.finishedAtMs ?? 0) - (b.finishedAtMs ?? 0))
    for (const old of finished.slice(0, finished.length - maxRetained)) {
      removeRecord(old)
    }
  }
}

export function appendPlanLogChunk(args: {
  task: PlanTaskRecord
  stream: WorkflowPlanLogStream
  rawChunk: string
  maxChunkChars: number
  maxEvents: number
  maxBytes: number
}): void {
  const { task, stream, rawChunk, maxChunkChars, maxEvents, maxBytes } = args
  if (task.terminal || task.cancelled) {
    return
  }
  const cleaned = cleanPlannerLogText(rawChunk)
  if (!cleaned.trim()) {
    return
  }
  const boundedChunk = cleaned.length > maxChunkChars ? cleaned.slice(-maxChunkChars) : cleaned
  const bytes = Buffer.byteLength(boundedChunk, 'utf8')
  const now = new Date().toISOString()
  task.seq += 1
  const payload: WorkflowPlanLogEventPayload = {
    planId: task.planId,
    stream,
    chunk: boundedChunk
  }
  const evt: WorkflowEventRecord = {
    seq: task.seq,
    runId: task.planId,
    type: 'plan.log_chunk',
    payload: payload as unknown as Record<string, unknown>,
    createdAt: now
  }
  const entry: WorkflowPlanLogEntry = { stream, chunk: boundedChunk, createdAt: now }
  task.logEvents.push({ event: evt, entry, bytes })
  task.logBufferBytes += bytes
  while (task.logEvents.length > maxEvents || task.logBufferBytes > maxBytes) {
    const dropped = task.logEvents.shift()
    if (!dropped) {
      break
    }
    task.logBufferBytes -= dropped.bytes
  }
  for (const sub of task.subscribers) {
    if (!sub.includeLogs) {
      continue
    }
    try {
      sub.emit(evt)
    } catch {
      // Ignore subscriber exceptions
    }
  }
}

export function persistDraftBlueprintForTask(args: {
  blueprints?: WorkflowBlueprintService
  task: PlanTaskRecord
  params: GenerateWorkflowPlanParams
  result: WorkflowDraftPlanResult
  allClis: readonly CliRadarEntry[]
}):
  | { ok: true; blueprint?: WorkflowBlueprint }
  | { ok: false; code: WorkflowErrorCode; message: string } {
  const { blueprints, task, params, result, allClis } = args
  if (!blueprints || !task.blueprintId || task.kind !== 'draft') {
    return { ok: true }
  }
  const existing =
    task.blueprintId !== DRAFT_BLUEPRINT_ID ? blueprints.getBlueprint(task.blueprintId) : null
  const inputs = existing?.inputs.length
    ? existing.inputs
    : DEFAULT_BLUEPRINT_INPUTS.map((item) => ({ ...item }))
  const stages = convertPlannedStagesToBlueprintStages(
    result.stages,
    new Set(inputs.map((item) => item.key)),
    allClis
  )
  if (stages.length === 0) {
    return {
      ok: false,
      code: 'SCHEMA_VALIDATION_FAILED',
      message: 'AI 未能生成有效阶段，请调整描述后重试。'
    }
  }

  if (existing) {
    const updated = blueprints.updateBlueprint({
      blueprintId: existing.blueprintId,
      expectedRevision: existing.revision,
      definition: {
        groupId: existing.groupId,
        name: existing.name,
        description: existing.description.trim() || result.rationale || task.prompt.slice(0, 200),
        ...(result.executionSpace
          ? { executionSpace: result.executionSpace }
          : existing.executionSpace
            ? { executionSpace: existing.executionSpace }
            : {}),
        ...(existing.workspaceBinding !== undefined
          ? { workspaceBinding: existing.workspaceBinding }
          : {}),
        sortOrder: existing.sortOrder,
        inputs,
        stages
      }
    })
    if (!updated.ok) {
      return { ok: false, code: updated.code, message: updated.message }
    }
    return { ok: true, blueprint: updated.data.blueprint }
  }

  const existingNames = blueprints.listBlueprints().blueprints.map((bp) => bp.name)
  const draftName = params.draftMeta?.name?.trim() ?? ''
  const rawTitle = isDefaultDraftBlueprintName(draftName)
    ? deriveConciseBlueprintTitle(result.title, task.prompt)
    : draftName
  const uniqueName = pickUniqueBlueprintName(rawTitle, existingNames)
  const created = blueprints.createBlueprint({
    groupId: params.draftMeta?.groupId?.trim() || UNGROUPED_BLUEPRINT_GROUP_ID,
    name: uniqueName,
    description: result.rationale || task.prompt.slice(0, 200),
    ...(result.executionSpace ? { executionSpace: result.executionSpace } : {}),
    ...(params.draftMeta?.workspaceBinding !== undefined
      ? { workspaceBinding: params.draftMeta.workspaceBinding }
      : {}),
    sortOrder: params.draftMeta?.sortOrder ?? 0,
    inputs,
    stages
  })
  if (!created.ok) {
    return { ok: false, code: created.code, message: created.message }
  }
  return { ok: true, blueprint: created.data.blueprint }
}
