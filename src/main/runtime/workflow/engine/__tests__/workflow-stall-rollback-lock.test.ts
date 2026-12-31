import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { convertPlannedStagesToBlueprintStages } from '#shared/workflow/workflow-blueprint-planner'
import type {
  BlueprintNode,
  WorkflowBlueprintDefinition
} from '#shared/workflow/workflow-phase6a-types'
import type { WorkflowMutationResult } from '#shared/workflow/workflow-types'
import { CliAdapterRegistry } from '../../adapters/cli-adapter-registry'
import type { CliAdapterRunRequest, CliExecutionExitResult } from '../../adapters/cli-adapter-types'
import { WorkflowDb } from '../../db/workflow-db'
import { NodeSandboxManager } from '../../sandbox/node-sandbox-manager'
import { WorkflowControlService } from '../workflow-control-service'
import { createShellAdapter } from '../../adapters/cli-shell-adapter'
import { WorkflowEngine } from '../workflow-engine'

const execFileAsync = promisify(execFile)
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).toReversed()) {
    await fn()
  }
})

function unwrap<T>(res: WorkflowMutationResult<T>): T {
  if (!res.ok) {
    throw new Error(`${res.code}: ${res.message}`)
  }
  return res.data
}

async function makeTempDir(prefix = 'orca-p0-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function makeGitRepo(): Promise<string> {
  const root = await makeTempDir('orca-p0-git-')
  const repo = join(root, 'repo')
  await mkdir(repo, { recursive: true })
  await execFileAsync('git', ['init', repo])
  await execFileAsync('git', ['-C', repo, 'config', 'user.email', 'test@orca.local'])
  await execFileAsync('git', ['-C', repo, 'config', 'user.name', 'Orca Test'])
  await writeFile(join(repo, 'README.md'), 'init\n', 'utf8')
  await execFileAsync('git', ['-C', repo, 'add', 'README.md'])
  await execFileAsync('git', ['-C', repo, 'commit', '-m', 'init'])
  return repo
}

async function waitFor<T>(
  read: () => T | null | undefined,
  pred: (v: T) => boolean,
  timeoutMs = 15_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = read()
    if (val && pred(val)) {
      return val
    }
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out waiting for state; latest=${JSON.stringify(read())}`)
}

async function createHarness(
  handler: (req: CliAdapterRunRequest) => Promise<CliExecutionExitResult>
) {
  const root = await makeTempDir('orca-p0-wf-')
  const db = new WorkflowDb(join(root, 'workflow.sqlite'))
  const sandbox = new NodeSandboxManager({
    db,
    worktreeRoot: join(root, 'wt'),
    runDataRoot: join(root, 'runs')
  })
  const adapters = new CliAdapterRegistry()
  const requests: CliAdapterRunRequest[] = []
  adapters.registerCustomAdapter('test_ai', {
    supportsReadonly: true,
    supportsStructuredStream: false,
    buildCommand: () => ({ command: process.execPath, args: ['-e', 'console.log("ok")'] })
  })
  adapters.spawnExecutionAsync = async (req) => {
    requests.push(req)
    let resolveCancel!: (val: CliExecutionExitResult) => void
    const cancelledPromise = new Promise<CliExecutionExitResult>((resolve) => {
      resolveCancel = resolve
    })
    return {
      executionId: req.executionId,
      pid: 9000 + requests.length,
      containment: 'best_effort',
      spawned: Promise.resolve(true),
      done: Promise.race([handler(req), cancelledPromise]),
      terminate: async () => {
        resolveCancel(exitResult({ exitCode: 1, cancelled: true, assistantSummary: 'cancelled' }))
        return 'verified_job'
      }
    }
  }
  const engine = new WorkflowEngine(db, sandbox, adapters)
  const control = new WorkflowControlService(engine)
  cleanups.push(async () => {
    if (!db.isOpen()) {
      return
    }
    for (const run of db.listRuns()) {
      await control.cancelRun({ runId: run.runId, idempotencyKey: `clean_${run.runId}` })
      await engine.waitForNodeLaunches(run.runId)
    }
    db.close()
  })
  return { root, db, sandbox, adapters, engine, control, requests }
}

function exitResult(overrides: Partial<CliExecutionExitResult> = {}): CliExecutionExitResult {
  return {
    exitCode: 0,
    timedOut: false,
    cancelled: false,
    authBlocked: false,
    exitProof: 'verified_job',
    assistantSummary: 'done',
    rawStdoutTail: '',
    rawStderrTail: '',
    nativeSessionId: null,
    usedNativeSession: false,
    usage: { inputTokens: 10, outputTokens: 5, durationMs: 12 },
    ...overrides
  }
}

function aiNode(
  nodeId: string,
  title: string,
  opts: Partial<Extract<BlueprintNode, { nodeKind: 'ai' }>> = {}
): BlueprintNode {
  return {
    nodeId,
    title,
    nodeKind: 'ai',
    cliId: 'custom',
    customCommandRef: 'test_ai',
    model: 'test-model',
    effort: 'medium',
    prompt: `${nodeId}: {{input.goal}} | {{prev.summary}} | {{reject.reason}}`,
    readonly: false,
    rejectPolicy: null,
    ...opts
  }
}

describe('P0 engine: stall-in-place, 4 rescue actions, partial rollback, crash recovery, and direct_repo lock', () => {
  it('enters recoverable Paused stall on unconfigured node failure and completes via rerun, tweak+sync, skip, and upstream rollback (with session continuity & expired-session fallback)', async () => {
    let failStep2 = true
    let failStep2Tweak = false
    let simulateExpiredSessionOnResume = false
    const calls: CliAdapterRunRequest[] = []

    const { control, db } = await createHarness(async (req) => {
      calls.push(req)
      if (req.promptText.includes('# Task (Node: step_1,')) {
        if (simulateExpiredSessionOnResume && req.nativeSessionId === 'sess_step1_v1') {
          simulateExpiredSessionOnResume = false
          return exitResult({
            exitCode: 1,
            rawStderrTail: 'Error: session not found: sess_step1_v1',
            assistantSummary: 'session not found'
          })
        }
        return exitResult({
          assistantSummary: 'step_1 ok',
          nativeSessionId: req.nativeSessionId ?? 'sess_step1_v1',
          usedNativeSession: Boolean(req.nativeSessionId)
        })
      }
      if (req.promptText.includes('# Task (Node: step_2,')) {
        if (failStep2) {
          return exitResult({ exitCode: 1, assistantSummary: 'step_2 boom' })
        }
        if (failStep2Tweak && !req.promptText.includes('FIXED_INSTRUCTION')) {
          return exitResult({ exitCode: 1, assistantSummary: 'need fixed instruction' })
        }
        return exitResult({ assistantSummary: 'step_2 ok' })
      }
      return exitResult({ assistantSummary: 'step_3 ok' })
    })

    const def: WorkflowBlueprintDefinition = {
      groupId: 'group_development',
      name: '四合一救场测试流',
      description: '',
      sortOrder: 0,
      inputs: [
        { key: 'goal', label: '目标', kind: 'textarea', required: true },
        { key: 'directory', label: '目录', kind: 'directory', required: false }
      ],
      stages: [
        { stageId: 's1', title: '阶段1', nodes: [aiNode('step_1', '步骤一')] },
        { stageId: 's2', title: '阶段2', nodes: [aiNode('step_2', '步骤二')] },
        { stageId: 's3', title: '阶段3', nodes: [aiNode('step_3', '步骤三')] }
      ]
    }
    const { blueprint } = unwrap(control.blueprints.createBlueprint(def))
    const { snapshot: initSnap } = unwrap(
      await control.blueprints.runBlueprint({
        blueprintId: blueprint.blueprintId,
        inputs: { goal: '运行测试' },
        idempotencyKey: 'start_stall_1'
      })
    )
    const runId = initSnap.run.runId

    // Unconfigured failure enters recoverable Paused (NOT Failed / Cancelled), step_1 remains Done
    const stalled = await waitFor(
      () => control.readSnapshot(runId),
      (s) =>
        s.run.state === 'Paused' && s.nodes.find((n) => n.nodeId === 'step_2')?.status === 'Error'
    )
    expect(stalled.nodes.find((n) => n.nodeId === 'step_1')?.status).toBe('Done')
    expect(stalled.nodes.find((n) => n.nodeId === 'step_1')?.nativeSessionId).toBe('sess_step1_v1')

    // 1) In-place rerun after transient problem fixed -> step_1 is NOT re-run; step_2 + step_3 finish
    failStep2 = false
    const callsBeforeRerun = calls.length
    unwrap(
      await control.blueprints.recoverNode({
        runId,
        nodeId: 'step_2',
        action: 'rerun_node',
        idempotencyKey: 'rec_rerun_1'
      })
    )
    const done1 = await waitFor(
      () => control.readSnapshot(runId),
      (s) => s.run.state === 'Completed'
    )
    expect(done1.nodes.find((n) => n.nodeId === 'step_1')?.attemptSeq).toBe(1)
    expect(calls.slice(callsBeforeRerun).map((c) => c.nativeSessionId)).toEqual([null, null])

    // 2) Tweak instruction + syncToBlueprint on stalled run
    failStep2Tweak = true
    const { snapshot: snap2 } = unwrap(
      await control.blueprints.runBlueprint({
        blueprintId: blueprint.blueprintId,
        inputs: { goal: '微调测试' },
        idempotencyKey: 'start_stall_2'
      })
    )
    const runId2 = snap2.run.runId
    await waitFor(
      () => control.readSnapshot(runId2),
      (s) => s.run.state === 'Paused'
    )
    const tweakRes = unwrap(
      await control.blueprints.recoverNode({
        runId: runId2,
        nodeId: 'step_2',
        action: 'rerun_node',
        promptOverride: 'step_2: FIXED_INSTRUCTION {{input.goal}}',
        syncToBlueprint: true,
        idempotencyKey: 'rec_tweak_2'
      })
    )
    expect(tweakRes.blueprintUpdated).toBe(true)
    await waitFor(
      () => control.readSnapshot(runId2),
      (s) => s.run.state === 'Completed'
    )
    const updatedBp = db.blueprints.getBlueprint(blueprint.blueprintId)!
    expect(
      updatedBp.stages[1]!.nodes[0]!.nodeKind === 'ai' && updatedBp.stages[1]!.nodes[0]!.prompt
    ).toContain('FIXED_INSTRUCTION')

    // 3) Skip stalled step -> records '人工跳过' and advances step_3 immediately
    failStep2 = true
    const { snapshot: snap3 } = unwrap(
      await control.blueprints.runBlueprint({
        blueprintId: blueprint.blueprintId,
        inputs: { goal: '跳过与退回测试' },
        idempotencyKey: 'start_stall_3'
      })
    )
    const runId3 = snap3.run.runId
    await waitFor(
      () => control.readSnapshot(runId3),
      (s) => s.run.state === 'Paused'
    )

    // First test rollback_to_upstream WITH clearSession=false + expired session auto-fallback:
    // step_1 had sess_step1_v1; first resume attempt fails with "session not found" -> auto-retries cleanly with null session!
    simulateExpiredSessionOnResume = true
    unwrap(
      await control.blueprints.recoverNode({
        runId: runId3,
        nodeId: 'step_2',
        action: 'rollback_to_upstream',
        targetNodeId: 'step_1',
        comment: '退回步骤一补充说明',
        clearSession: false,
        idempotencyKey: 'rec_rb_keep_3'
      })
    )
    await waitFor(
      () => control.readSnapshot(runId3),
      (s) =>
        s.run.state === 'Paused' &&
        (s.nodes.find((n) => n.nodeId === 'step_1')?.attemptSeq ?? 0) >= 2
    )
    // Verify two calls were attempted for step_1 rework: first tried sess_step1_v1, then fallback with null!
    const step1ResumeCalls = calls.filter(
      (c) =>
        c.promptText.includes('# Task (Node: step_1,') &&
        c.promptText.includes('退回步骤一补充说明')
    )
    expect(step1ResumeCalls.map((c) => c.nativeSessionId)).toEqual(['sess_step1_v1', null])

    // Now test rollback_to_upstream WITH clearSession=true -> skips resume directly and clears session
    unwrap(
      await control.blueprints.recoverNode({
        runId: runId3,
        nodeId: 'step_2',
        action: 'rollback_to_upstream',
        targetNodeId: 'step_1',
        comment: '清空记忆重开',
        clearSession: true,
        idempotencyKey: 'rec_rb_fresh_3'
      })
    )
    await waitFor(
      () => control.readSnapshot(runId3),
      (s) =>
        s.run.state === 'Paused' &&
        (s.nodes.find((n) => n.nodeId === 'step_1')?.attemptSeq ?? 0) >= 3
    )
    const step1FreshCalls = calls.filter(
      (c) => c.promptText.includes('# Task (Node: step_1,') && c.promptText.includes('清空记忆重开')
    )
    expect(step1FreshCalls.map((c) => c.nativeSessionId)).toEqual([null])

    // Finally skip stalled step_2 -> board audit recorded, step_3 finishes cleanly
    unwrap(
      await control.blueprints.recoverNode({
        runId: runId3,
        nodeId: 'step_2',
        action: 'skip_node',
        idempotencyKey: 'rec_skip_3'
      })
    )
    const skippedDone = await waitFor(
      () => control.readSnapshot(runId3),
      (s) => s.run.state === 'Completed'
    )
    expect(skippedDone.nodes.find((n) => n.nodeId === 'step_2')?.status).toBe('Skipped')
    expect(skippedDone.nodes.find((n) => n.nodeId === 'step_3')?.status).toBe('Done')
    expect(db.listBoardEntries(runId3).some((e) => e.authorLabel === '人工跳过')).toBe(true)
  })

  it('keeps stage 1..K-1 and stage K sibling nodes Done on targeted rollback, marks downstream manifests superseded, and enters recoverable stall after maxLoops', async () => {
    let gateAttempts = 0
    const { control, db } = await createHarness(async (req) => {
      if (req.promptText.includes('# Task (Node: s3_gate,')) {
        gateAttempts += 1
        return exitResult({
          assistantSummary:
            gateAttempts === 1 ? 'VERDICT: REJECT: 阶段2需补充' : 'VERDICT: REJECT: 再次不过'
        })
      }
      return exitResult({
        assistantSummary: req.promptText.slice(0, 40),
        nativeSessionId: 'sess_keep'
      })
    })

    const def: WorkflowBlueprintDefinition = {
      groupId: 'group_development',
      name: '局部精准退回与兄弟保留流',
      description: '',
      sortOrder: 0,
      inputs: [{ key: 'goal', label: '目标', kind: 'textarea', required: true }],
      stages: [
        { stageId: 'st1', title: '阶段1', nodes: [aiNode('s1_prep', '前置准备')] },
        {
          stageId: 'st2',
          title: '阶段2',
          nodes: [aiNode('s2_fix', '主修改'), aiNode('s2_sibling', '并行兄弟')]
        },
        {
          stageId: 'st3',
          title: '阶段3',
          nodes: [
            aiNode('s3_gate', '自动门禁', {
              readonly: true,
              rejectPolicy: { targetNodeId: 's2_fix', maxLoops: 1 }
            })
          ]
        }
      ]
    }
    const { blueprint } = unwrap(control.blueprints.createBlueprint(def))
    const { snapshot } = unwrap(
      await control.blueprints.runBlueprint({
        blueprintId: blueprint.blueprintId,
        inputs: { goal: '验证局部回退' },
        idempotencyKey: 'start_partial_1'
      })
    )
    const runId = snapshot.run.runId
    const blocked = await waitFor(
      () => control.readSnapshot(runId),
      (s) => Boolean(s.blueprintState?.circuitBreaker)
    )
    // Exceeded maxLoops=1 enters recoverable Blocked/Error state, NOT Failed/Cancelled
    expect(blocked.run.state).toBe('Blocked')
    expect(blocked.nodes.find((n) => n.nodeId === 's1_prep')?.attemptSeq).toBe(1)
    expect(blocked.nodes.find((n) => n.nodeId === 's2_sibling')?.attemptSeq).toBe(1)
    expect(blocked.nodes.find((n) => n.nodeId === 's2_sibling')?.status).toBe('Done')
    expect(blocked.nodes.find((n) => n.nodeId === 's2_fix')?.attemptSeq).toBe(2)
    expect(blocked.nodes.find((n) => n.nodeId === 's3_gate')?.attemptSeq).toBe(2)

    // Old manifest for s2_fix (attempt 1) and s3_gate (attempt 1) were marked superseded; sibling's manifest stayed valid!
    const oldFixManifestId = blocked.blueprintState?.attempts.find(
      (a) => a.nodeId === 's2_fix' && a.attemptSeq === 1
    )?.manifestId
    const siblingManifestId = blocked.nodes.find(
      (n) => n.nodeId === 's2_sibling'
    )?.currentManifestId
    expect(oldFixManifestId).toBeTruthy()
    expect(db.getManifest(oldFixManifestId!)?.superseded).toBe(true)
    expect(db.getManifest(siblingManifestId!)?.superseded).toBe(false)
  })

  it('reconciles orphaned Running runs & nodes on startup into recoverable Paused stall', async () => {
    const root = await makeTempDir('orca-p0-crash-')
    const dbPath = join(root, 'workflow.sqlite')
    const db1 = new WorkflowDb(dbPath)
    cleanups.push(async () => {
      if (db1.isOpen()) {
        db1.close()
      }
    })
    const sandbox1 = new NodeSandboxManager({
      db: db1,
      worktreeRoot: join(root, 'wt'),
      runDataRoot: join(root, 'runs')
    })
    const adapters1 = new CliAdapterRegistry()
    adapters1.registerCustomAdapter('test_ai', {
      supportsReadonly: true,
      supportsStructuredStream: false,
      buildCommand: () => ({ command: process.execPath, args: ['-e', 'console.log("ok")'] })
    })
    let neverResolve!: () => void
    adapters1.spawnExecutionAsync = async (req) => ({
      executionId: req.executionId,
      pid: 7777,
      containment: 'best_effort',
      spawned: Promise.resolve(true),
      done: new Promise<CliExecutionExitResult>((resolve) => {
        neverResolve = () => resolve(exitResult())
      }),
      terminate: async () => 'verified_job'
    })
    const engine1 = new WorkflowEngine(db1, sandbox1, adapters1)
    const control1 = new WorkflowControlService(engine1)
    const { blueprint } = unwrap(
      control1.blueprints.createBlueprint({
        groupId: 'group_development',
        name: '崩溃恢复流',
        description: '',
        sortOrder: 0,
        inputs: [{ key: 'goal', label: '目标', kind: 'textarea', required: true }],
        stages: [{ stageId: 'st1', title: '步骤', nodes: [aiNode('n1', '执行节点')] }]
      })
    )
    const { snapshot: started } = unwrap(
      await control1.blueprints.runBlueprint({
        blueprintId: blueprint.blueprintId,
        inputs: { goal: '模拟崩溃' },
        idempotencyKey: 'start_crash_1'
      })
    )
    const runId = started.run.runId
    await waitFor(
      () => control1.readSnapshot(runId),
      (s) => s.nodes.some((n) => n.nodeId === 'n1' && n.status === 'Running')
    )
    db1.close()
    neverResolve?.()

    // Reopen fresh engine & run startup recovery
    const db2 = new WorkflowDb(dbPath)
    cleanups.push(async () => {
      if (db2.isOpen()) {
        db2.close()
      }
    })
    const sandbox2 = new NodeSandboxManager({
      db: db2,
      worktreeRoot: join(root, 'wt'),
      runDataRoot: join(root, 'runs')
    })
    const adapters2 = new CliAdapterRegistry()
    adapters2.registerCustomAdapter('test_ai', {
      supportsReadonly: true,
      supportsStructuredStream: false,
      buildCommand: () => ({ command: process.execPath, args: ['-e', 'console.log("ok")'] })
    })
    let secondRunRequests = 0
    adapters2.spawnExecutionAsync = async (req) => {
      secondRunRequests += 1
      return {
        executionId: req.executionId,
        pid: 8888,
        containment: 'best_effort',
        spawned: Promise.resolve(true),
        done: Promise.resolve(exitResult({ assistantSummary: 'recovered!' })),
        terminate: async () => 'verified_job'
      }
    }
    const engine2 = new WorkflowEngine(db2, sandbox2, adapters2)
    await engine2.recoverOnStartup()
    const control2 = new WorkflowControlService(engine2)
    try {
      const recovered = control2.readSnapshot(runId)!
      expect(recovered.run.state).toBe('Paused')
      expect(recovered.blueprintState?.sessionHold).toBe('stalled')
      expect(recovered.nodes[0]).toMatchObject({
        nodeId: 'n1',
        status: 'Error',
        activeExecutionId: null,
        lastError: expect.objectContaining({
          code: 'RUNTIME_RESTART_INTERRUPTED',
          recoverable: true
        })
      })
      expect(secondRunRequests).toBe(0)

      // User can immediately rescue via rerun_node after restart
      unwrap(
        await control2.blueprints.recoverNode({
          runId,
          nodeId: 'n1',
          action: 'rerun_node',
          idempotencyKey: 'recover_after_restart'
        })
      )
      await waitFor(
        () => control2.readSnapshot(runId),
        (s) => s.run.state === 'Completed'
      )
      expect(secondRunRequests).toBe(1)
    } finally {
      db2.close()
    }
  })

  it('enforces same-directory direct_repo concurrency mutex lock and releases on completion or cancellation', async () => {
    const repoPath = await makeGitRepo()
    const releases: (() => void)[] = []
    const { control } = await createHarness(
      () =>
        new Promise<CliExecutionExitResult>((resolve) => {
          releases.push(() => resolve(exitResult({ assistantSummary: 'merged' })))
        })
    )

    const { blueprint } = unwrap(
      control.blueprints.createBlueprint({
        groupId: 'group_development',
        name: '同步发布互斥测试',
        description: '',
        executionSpace: 'direct_repo',
        sortOrder: 0,
        inputs: [
          { key: 'goal', label: '目标', kind: 'textarea', required: true },
          { key: 'directory', label: '仓库', kind: 'directory', required: false }
        ],
        stages: [{ stageId: 'st1', title: '同步', nodes: [aiNode('n1', '合并上游')] }]
      })
    )

    const first = unwrap(
      await control.blueprints.runBlueprint({
        blueprintId: blueprint.blueprintId,
        inputs: { goal: '第一条运行', directory: repoPath },
        repoPath,
        idempotencyKey: 'lock_run_1'
      })
    )
    const normalizedOtherVariant = join(repoPath, '.')

    // While run 1 is Running, a second direct_repo run in the same repoPath is rejected with plain Chinese message
    const blocked = await control.blueprints.runBlueprint({
      blueprintId: blueprint.blueprintId,
      inputs: { goal: '第二条运行', directory: normalizedOtherVariant },
      repoPath: normalizedOtherVariant,
      idempotencyKey: 'lock_run_2'
    })
    expect(blocked).toMatchObject({
      ok: false,
      code: 'WORKTREE_LOCKED',
      message: '该目录有一条进行中或停滞未处理的流程，请先继续处理或终止它'
    })

    // Cancelling run 1 releases the lock cleanly
    unwrap(await control.cancelRun({ runId: first.snapshot.run.runId, idempotencyKey: 'cancel_1' }))
    const afterCancel = await control.blueprints.runBlueprint({
      blueprintId: blueprint.blueprintId,
      inputs: { goal: '重新启动', directory: repoPath },
      repoPath,
      idempotencyKey: 'lock_run_3'
    })
    expect(afterCancel.ok).toBe(true)
    const secondRunId = afterCancel.ok ? afterCancel.data.snapshot.run.runId : ''

    // Completing the run also releases the lock
    await waitFor(
      () => releases.length,
      (len) => len >= 2
    )
    releases[1]!()
    await waitFor(
      () => control.readSnapshot(secondRunId),
      (s) => s.run.state === 'Completed'
    )
    const fourth = await control.blueprints.runBlueprint({
      blueprintId: blueprint.blueprintId,
      inputs: { goal: '完成后再起一条', directory: repoPath },
      repoPath,
      idempotencyKey: 'lock_run_4'
    })
    expect(fourth.ok).toBe(true)
  })

  it('gives smart rollback defaults to gates/checkers while leaving ordinary action nodes unbound', () => {
    const stages = convertPlannedStagesToBlueprintStages([
      {
        edgeTransferMode: 'summary_diff',
        nodes: [
          {
            title: '拉取并合并上游',
            cliId: 'shell',
            model: null,
            effort: null,
            role: 'executor',
            prompt: 'node scripts/release-flow/fetch-and-merge.mjs',
            approvalPolicy: 'auto'
          }
        ]
      },
      {
        edgeTransferMode: 'summary_diff',
        nodes: [
          {
            title: 'AI 解决冲突',
            cliId: 'agy',
            model: 'Gemini 4 Neon',
            effort: 'medium',
            role: 'executor',
            prompt: '解决合并冲突',
            approvalPolicy: 'auto'
          }
        ]
      },
      {
        edgeTransferMode: 'summary_diff',
        nodes: [
          {
            title: '执行门禁校验',
            cliId: 'shell',
            model: null,
            effort: null,
            role: 'executor',
            prompt: 'node scripts/release-flow/run-gates.mjs',
            approvalPolicy: 'auto'
          }
        ]
      },
      {
        edgeTransferMode: 'summary_diff',
        nodes: [
          {
            title: '启动预览与人工拍板',
            cliId: 'shell',
            model: null,
            effort: null,
            role: 'executor',
            prompt: 'node scripts/release-flow/launch-preview.mjs',
            approvalPolicy: 'after_run'
          }
        ]
      },
      {
        edgeTransferMode: 'summary_diff',
        nodes: [
          {
            title: '提交推送并打标发布',
            cliId: 'shell',
            model: null,
            effort: null,
            role: 'executor',
            prompt: 'node scripts/release-flow/publish-tag.mjs',
            approvalPolicy: 'auto'
          }
        ]
      }
    ])

    const flat = stages.flatMap((s) => s.nodes)
    const fetchNode = flat.find((n) => n.title === '拉取并合并上游')!
    const resolveNode = flat.find((n) => n.title === 'AI 解决冲突')!
    const gateShell = flat.find((n) => n.title === '执行门禁校验')!
    const previewNode = flat.find((n) => n.title === '启动预览与人工拍板')!
    const humanGate = flat.find((n) => n.nodeKind === 'human_gate')!
    const publishNode = flat.find((n) => n.title === '提交推送并打标发布')!

    expect(fetchNode.rejectPolicy).toBeNull()
    expect(previewNode.rejectPolicy).toBeNull()
    expect(publishNode.rejectPolicy).toBeNull()
    // Gate shell & human gate point to nearest upstream AI worker (Stage 2 resolveNode), NOT Stage 1!
    expect(gateShell.rejectPolicy?.targetNodeId).toBe(resolveNode.nodeId)
    expect(humanGate.rejectPolicy?.targetNodeId).toBe(resolveNode.nodeId)
  })

  it('gives shell nodes no default hard timeout, injects non-interactive env, and retains log tails on failure', async () => {
    const shellCmd = createShellAdapter().buildCommand({
      executionId: 'exec_env_test',
      mode: 'dag_workflow',
      cliId: 'shell',
      customCommandRef: null,
      model: null,
      effort: 'medium',
      workspacePolicy: 'none',
      cwd: process.cwd(),
      promptText: 'echo ok',
      turnTimeoutMs: 300_000,
      hardDeadlineMs: null,
      onLogChunk: () => {}
    })
    expect(shellCmd.env).toMatchObject({
      CI: '1',
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GIT_EDITOR: 'true'
    })

    const { control, requests } = await createHarness(async (req) => {
      if (req.cliId === 'shell') {
        return exitResult({
          exitCode: 1,
          assistantSummary: '',
          rawStdoutTail: '> pnpm tc:web',
          rawStderrTail: 'src/index.ts(1,1): error TS2322: Type mismatch'
        })
      }
      return exitResult({ assistantSummary: 'ai done' })
    })

    const def: WorkflowBlueprintDefinition = {
      groupId: 'group_development',
      name: 'Shell 超时与日志尾测试',
      description: '',
      sortOrder: 0,
      inputs: [{ key: 'goal', label: '目标', kind: 'textarea', required: true }],
      stages: [
        { stageId: 'st1', title: 'AI阶段', nodes: [aiNode('ai_1', 'AI节点')] },
        {
          stageId: 'st2',
          title: '脚本阶段',
          nodes: [
            {
              nodeId: 'sh_1',
              title: '本地门禁',
              nodeKind: 'shell',
              command: 'pnpm tc:web',
              workspacePolicy: 'none',
              rejectPolicy: null
            }
          ]
        }
      ]
    }
    const { blueprint } = unwrap(control.blueprints.createBlueprint(def))
    const { snapshot } = unwrap(
      await control.blueprints.runBlueprint({
        blueprintId: blueprint.blueprintId,
        inputs: { goal: 'test' },
        idempotencyKey: 'start_shell_timeout_1'
      })
    )
    const stalled = await waitFor(
      () => control.readSnapshot(snapshot.run.runId),
      (s) => s.run.state === 'Paused' && s.blueprintState?.sessionHold === 'stalled'
    )

    const aiReq = requests.find((c) => c.cliId !== 'shell')
    const shReq = requests.find((c) => c.cliId === 'shell')
    expect(typeof aiReq?.hardDeadlineMs).toBe('number')
    expect(shReq?.hardDeadlineMs).toBeNull()

    const shNode = stalled.nodes.find((n) => n.nodeId === 'sh_1')
    expect(shNode?.lastError?.message).toContain('本地脚本退出码 1')
    expect(shNode?.lastError?.message).toContain('error TS2322: Type mismatch')
    expect(shNode?.lastError?.message).not.toContain('Execution failed: 1')
  })
})
