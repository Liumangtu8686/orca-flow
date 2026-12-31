import { execFile } from 'node:child_process'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import type { WorkflowBlueprint } from '../../../../../shared/workflow/workflow-phase6a-types'
import { CliAdapterRegistry } from '../../adapters/cli-adapter-registry'
import type { CliAdapterRunRequest, CliExecutionExitResult } from '../../adapters/cli-adapter-types'
import { instantiateBlueprintRun } from '../../blueprint/blueprint-instantiation'
import { WorkflowDb } from '../../db/workflow-db'
import { NodeSandboxManager } from '../../sandbox/node-sandbox-manager'
import { WorkflowEngine } from '../workflow-engine'
import { executeCancelRun, executeDeleteRun } from '../workflow-lifecycle-actions'
import { executeRetryNode } from '../workflow-interventions'

const execFileAsync = promisify(execFile)
const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function createGitRepo(root: string): Promise<string> {
  const repo = join(root, 'repo')
  await execFileAsync('git', ['init', repo])
  await execFileAsync('git', ['-C', repo, 'config', 'user.email', 'test@orca.local'])
  await execFileAsync('git', ['-C', repo, 'config', 'user.name', 'Orca Test'])
  await writeFile(join(repo, 'README.md'), 'initial\n', 'utf8')
  await execFileAsync('git', ['-C', repo, 'add', 'README.md'])
  await execFileAsync('git', ['-C', repo, 'commit', '-m', 'init'])
  return repo
}

async function waitUntil(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition')
    }
    await new Promise((r) => setTimeout(r, 15))
  }
}

function makeOkExit(
  summary: string,
  nativeSessionId: string | null = null,
  usedNativeSession = false
): CliExecutionExitResult {
  return {
    exitCode: 0,
    timedOut: false,
    cancelled: false,
    authBlocked: false,
    exitProof: 'verified_job',
    assistantSummary: summary,
    rawStdoutTail: '',
    rawStderrTail: '',
    nativeSessionId,
    usedNativeSession,
    usage: { inputTokens: 10, outputTokens: 10, durationMs: 10 }
  }
}

describe('Git direct_repo workspace, safety guardrails, and track session continuity', () => {
  it('shares repoPath across stages, preserves git commits & MERGE_HEAD, protects repoPath from cleanup, and keeps fresh reviewers isolated from continue_track', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orca-direct-track-'))
    tempDirs.push(root)
    const repoPath = await createGitRepo(root)
    const db = new WorkflowDb(join(root, 'workflow.sqlite'))
    try {
      const adapters = new CliAdapterRegistry()
      const sandbox = new NodeSandboxManager({
        worktreeRoot: join(root, 'wt'),
        runDataRoot: join(root, 'runs'),
        db
      })
      const engine = new WorkflowEngine(db, sandbox, adapters)

      const calls: {
        prompt: string
        cwd: string
        cliId: string
        nativeSessionId: string | null | undefined
        isFollowUpTurn: boolean | undefined
        resumeNativeSession: boolean | undefined
        persistNativeSession: boolean | undefined
      }[] = []

      adapters.spawnExecutionAsync = async (req: CliAdapterRunRequest) => {
        calls.push({
          prompt: req.promptText,
          cwd: req.cwd,
          cliId: req.cliId,
          nativeSessionId: req.nativeSessionId,
          isFollowUpTurn: req.isFollowUpTurn,
          resumeNativeSession: req.resumeNativeSession,
          persistNativeSession: req.persistNativeSession
        })
        if (req.promptText.includes('STAGE_1_MERGE')) {
          await writeFile(join(req.cwd, 'merged.txt'), 'from-stage-1\n', 'utf8')
          await writeFile(join(req.cwd, '.git', 'MERGE_HEAD'), `${'0'.repeat(40)}\n`, 'utf8')
          return {
            executionId: req.executionId,
            pid: 1001,
            containment: 'best_effort',
            spawned: Promise.resolve(true),
            done: Promise.resolve(makeOkExit('Stage 1 merged', 'sess_main_1', false)),
            terminate: async () => 'verified_job'
          }
        }
        if (req.promptText.includes('STAGE_2_SHELL')) {
          // Verify MERGE_HEAD and merged.txt from stage 1 are directly visible in repoPath
          const content = await readFile(join(req.cwd, 'merged.txt'), 'utf8')
          const mergeHead = await readFile(join(req.cwd, '.git', 'MERGE_HEAD'), 'utf8')
          expect(content.trim()).toBe('from-stage-1')
          expect(mergeHead.trim()).toHaveLength(40)
          return {
            executionId: req.executionId,
            pid: 1002,
            containment: 'best_effort',
            spawned: Promise.resolve(true),
            done: Promise.resolve(makeOkExit('Shell check passed', null, false)),
            terminate: async () => 'verified_job'
          }
        }
        if (req.promptText.includes('STAGE_3_FRESH_REVIEW')) {
          return {
            executionId: req.executionId,
            pid: 1003,
            containment: 'best_effort',
            spawned: Promise.resolve(true),
            done: Promise.resolve(
              makeOkExit('VERDICT: PASS\nLooks good', 'sess_blind_review', false)
            ),
            terminate: async () => 'verified_job'
          }
        }
        // Stage 4 continue_track: removes MERGE_HEAD and commits directly on repoPath
        await rm(join(req.cwd, '.git', 'MERGE_HEAD'), { force: true })
        await execFileAsync('git', ['-C', req.cwd, 'add', 'merged.txt'])
        await execFileAsync('git', [
          '-C',
          req.cwd,
          'commit',
          '--allow-empty',
          '-m',
          'stage 4 release commit'
        ])
        return {
          executionId: req.executionId,
          pid: 1004,
          containment: 'best_effort',
          spawned: Promise.resolve(true),
          done: Promise.resolve(
            makeOkExit('Stage 4 committed', req.nativeSessionId ?? 'sess_main_1', true)
          ),
          terminate: async () => 'verified_job'
        }
      }

      const now = new Date().toISOString()
      const blueprint: WorkflowBlueprint = {
        blueprintId: 'bp_sync_release',
        groupId: 'group_ungrouped',
        name: '同步上游与发版',
        description: '串行合并、校验、盲审并提交发布',
        executionSpace: 'auto',
        sortOrder: 0,
        isBuiltin: false,
        revision: 1,
        createdAt: now,
        updatedAt: now,
        inputs: [
          { key: 'goal', label: '需求', kind: 'textarea', required: true },
          { key: 'directory', label: '仓库', kind: 'directory', required: false }
        ],
        stages: [
          {
            stageId: 's1',
            title: '合并上游',
            nodes: [
              {
                nodeId: 'n1_merge',
                title: '合并冲突',
                nodeKind: 'ai',
                cliId: 'grok',
                model: 'grok-4',
                effort: 'medium',
                prompt: 'STAGE_1_MERGE {{input.goal}}',
                readonly: false,
                sessionContinuity: 'fresh'
              }
            ]
          },
          {
            stageId: 's2',
            title: '脚本校验',
            nodes: [
              {
                nodeId: 'n2_check',
                title: '检查工作树',
                nodeKind: 'shell',
                command: 'STAGE_2_SHELL'
              }
            ]
          },
          {
            stageId: 's3',
            title: '独立盲审',
            nodes: [
              {
                nodeId: 'n3_review',
                title: '独立盲审',
                nodeKind: 'ai',
                cliId: 'grok',
                model: 'grok-4',
                effort: 'medium',
                prompt: 'STAGE_3_FRESH_REVIEW {{prev.summary}}',
                readonly: true,
                sessionContinuity: 'fresh'
              }
            ]
          },
          {
            stageId: 's4',
            title: '提交发布',
            nodes: [
              {
                nodeId: 'n4_commit',
                title: '提交并发布',
                nodeKind: 'ai',
                cliId: 'grok',
                model: 'grok-4',
                effort: 'medium',
                prompt: 'STAGE_4_COMMIT {{prev.summary}}',
                readonly: false,
                sessionContinuity: 'continue_track'
              }
            ]
          }
        ]
      }

      const runId = await instantiateBlueprintRun(engine, blueprint, {
        blueprintId: blueprint.blueprintId,
        inputs: { goal: '同步 upstream/main 并发布', directory: repoPath },
        repoPath,
        idempotencyKey: 'idem_direct_1'
      })
      const createdRun = db.getRun(runId)!
      expect(createdRun.blueprintState?.workspaceTrack).toBe('direct')

      await engine.pumpScheduler(runId)
      await waitUntil(() => db.getRun(runId)?.state === 'Completed')

      // Every stage ran directly in repoPath (no worktrees created)
      expect(calls).toHaveLength(4)
      expect(calls.every((c) => c.cwd === repoPath)).toBe(true)

      // Stage 1 seeded track session and persisted it
      expect(calls[0]!.nativeSessionId).toBeNull()
      expect(calls[0]!.isFollowUpTurn).toBe(false)
      expect(calls[0]!.persistNativeSession).toBe(true)

      // Stage 3 fresh blind reviewer ran cleanly with null sessionId (even with same cliId=grok)
      expect(calls[2]!.nativeSessionId).toBeNull()
      expect(calls[2]!.isFollowUpTurn).toBe(false)
      expect(calls[2]!.resumeNativeSession).toBeUndefined()

      // Stage 4 continue_track inherited Stage 1's sess_main_1, NOT Stage 3's sess_blind_review!
      expect(calls[3]!.nativeSessionId).toBe('sess_main_1')
      expect(calls[3]!.isFollowUpTurn).toBe(true)
      expect(calls[3]!.resumeNativeSession).toBe(true)

      // Git commit landed directly in repoPath
      const { stdout: logOut } = await execFileAsync('git', [
        '-C',
        repoPath,
        'log',
        '-1',
        '--pretty=%s'
      ])
      expect(logOut.trim()).toBe('stage 4 release commit')

      // Safety guardrail: retry, cancel, teardownWorktreeSafely, and deleteRun must NEVER delete repoPath!
      const teardownRes = await sandbox.teardownWorktreeSafely({
        repoPath,
        runId,
        nodeId: 'n4_commit',
        attemptSeq: 1,
        worktreePath: repoPath,
        worktreeBranch: null,
        workspaceKind: 'git_worktree'
      })
      expect(teardownRes.cleaned).toBe(true)

      const retryRes = await executeRetryNode(engine, {
        runId,
        nodeId: 'n4_commit',
        idempotencyKey: 'idem_retry_direct',
        resetDownstream: false
      })
      expect(retryRes.ok).toBe(true)
      await executeCancelRun(engine, { runId, idempotencyKey: 'idem_cancel_direct' })
      await executeDeleteRun(engine, { runId })

      // repoPath and committed file MUST still exist completely intact!
      await expect(access(join(repoPath, 'merged.txt'))).resolves.toBeUndefined()
      await expect(access(join(repoPath, 'README.md'))).resolves.toBeUndefined()
    } finally {
      db.close()
    }
  })

  it('serializes multiple writable nodes in one stage under direct_repo while allowing readonly review concurrently', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orca-direct-serial-'))
    tempDirs.push(root)
    const repoPath = await createGitRepo(root)
    const db = new WorkflowDb(join(root, 'workflow.sqlite'))
    try {
      const adapters = new CliAdapterRegistry()
      const sandbox = new NodeSandboxManager({
        worktreeRoot: join(root, 'wt'),
        runDataRoot: join(root, 'runs'),
        db
      })
      const engine = new WorkflowEngine(db, sandbox, adapters)

      const started: string[] = []
      let activeWriters = 0
      let activeReaders = 0
      let maxConcurrentWriters = 0
      let readerAndWriterOverlapped = false
      const resolvers = new Map<string, () => void>()

      adapters.spawnExecutionAsync = async (req: CliAdapterRunRequest) => {
        const isWriter = req.workspacePolicy !== 'readonly_base'
        const tag = req.promptText.includes('WRITER_A')
          ? 'A'
          : req.promptText.includes('WRITER_B')
            ? 'B'
            : 'R'
        started.push(tag)
        if (isWriter) {
          activeWriters += 1
          maxConcurrentWriters = Math.max(maxConcurrentWriters, activeWriters)
        } else {
          activeReaders += 1
        }
        if (activeWriters > 0 && activeReaders > 0) {
          readerAndWriterOverlapped = true
        }
        return {
          executionId: req.executionId,
          pid: 2000 + started.length,
          containment: 'best_effort',
          spawned: Promise.resolve(true),
          done: new Promise<CliExecutionExitResult>((resolve) => {
            resolvers.set(tag, () => {
              if (isWriter) {
                activeWriters -= 1
              } else {
                activeReaders -= 1
              }
              resolve(makeOkExit(`Done ${tag}`))
            })
          }),
          terminate: async () => 'verified_job'
        }
      }

      const now = new Date().toISOString()
      const blueprint: WorkflowBlueprint = {
        blueprintId: 'bp_explicit_direct_writers',
        groupId: 'group_ungrouped',
        name: '显式直连并发护栏测试',
        description: '同阶段两个可写节点与一个只读节点',
        executionSpace: 'direct_repo',
        sortOrder: 0,
        isBuiltin: false,
        revision: 1,
        createdAt: now,
        updatedAt: now,
        inputs: [
          { key: 'goal', label: '需求', kind: 'textarea', required: true },
          { key: 'directory', label: '仓库', kind: 'directory', required: false }
        ],
        stages: [
          {
            stageId: 's1',
            title: '同阶段测试',
            nodes: [
              {
                nodeId: 'n_writer_a',
                title: '写节点 A',
                nodeKind: 'ai',
                cliId: 'grok',
                model: 'grok-4',
                effort: 'low',
                prompt: 'WRITER_A {{input.goal}}',
                readonly: false
              },
              {
                nodeId: 'n_writer_b',
                title: '写节点 B',
                nodeKind: 'ai',
                cliId: 'grok',
                model: 'grok-4',
                effort: 'low',
                prompt: 'WRITER_B {{input.goal}}',
                readonly: false
              },
              {
                nodeId: 'n_reader',
                title: '只读审阅',
                nodeKind: 'ai',
                cliId: 'grok',
                model: 'grok-4',
                effort: 'low',
                prompt: 'READER {{input.goal}}',
                readonly: true
              }
            ]
          }
        ]
      }

      const runId = await instantiateBlueprintRun(engine, blueprint, {
        blueprintId: blueprint.blueprintId,
        inputs: { goal: '测试写串行护栏', directory: repoPath },
        repoPath,
        idempotencyKey: 'idem_direct_serial'
      })
      await engine.pumpScheduler(runId)

      // Writer A and Readonly R start concurrently; Writer B must wait!
      await waitUntil(() => resolvers.has('A') && resolvers.has('R'))
      await new Promise((r) => setTimeout(r, 40))
      expect(resolvers.has('B')).toBe(false)
      expect(readerAndWriterOverlapped).toBe(true)
      expect(maxConcurrentWriters).toBe(1)

      // Once Writer A finishes, Writer B is automatically admitted serially
      resolvers.get('R')!()
      resolvers.get('A')!()
      await waitUntil(() => resolvers.has('B'))
      expect(maxConcurrentWriters).toBe(1)
      resolvers.get('B')!()

      await waitUntil(() => db.getRun(runId)?.state === 'Completed')
      expect(maxConcurrentWriters).toBe(1)
      await expect(access(join(repoPath, 'README.md'))).resolves.toBeUndefined()
    } finally {
      db.close()
    }
  })
})
