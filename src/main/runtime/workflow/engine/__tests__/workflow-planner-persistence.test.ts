import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  CliRadarEntry,
  WorkflowCliListResult
} from '../../../../../shared/workflow/workflow-types'
import { CliAdapterRegistry } from '../../adapters/cli-adapter-registry'
import type { CliRadarService } from '../../adapters/cli-radar-service'
import { WorkflowBlueprintService } from '../../blueprint/blueprint-service'
import { WorkflowDb } from '../../db/workflow-db'
import { NodeSandboxManager } from '../../sandbox/node-sandbox-manager'
import { WorkflowDraftPlanner } from '../workflow-draft-planner'
import { WorkflowEngine } from '../workflow-engine'
import { buildPlannerPrompt, parseAndSanitizePlannerOutput } from '../workflow-planner-prompt'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

const MOCK_CLIS: CliRadarEntry[] = [
  {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    primary: true,
    installed: true,
    online: true,
    status: 'online',
    command: 'codex',
    executable: 'codex',
    version: '1.0.0',
    authDetail: 'ok',
    capabilitiesSource: 'live_verified',
    capabilities: {
      nonInteractive: true,
      streamingJson: true,
      readonlySupported: true,
      interruptVerified: true
    },
    adapterRegistered: true,
    latencyMs: 5,
    availableModels: [
      {
        id: 'gpt-6-luna',
        label: 'gpt-6-luna',
        defaultEffort: 'medium',
        supportedEfforts: ['low', 'medium', 'high']
      }
    ],
    defaultModel: 'gpt-6-luna',
    supportedEfforts: ['low', 'medium', 'high'],
    effortSupport: 'full'
  }
]

function makeMockRadar(): CliRadarService {
  return {
    getCachedClis: () => MOCK_CLIS,
    async listClis(): Promise<WorkflowCliListResult> {
      return {
        schemaVersion: '1.1.0',
        detectedAt: new Date().toISOString(),
        cached: true,
        platform: process.platform,
        clis: MOCK_CLIS
      }
    }
  } as unknown as CliRadarService
}

describe('WorkflowDraftPlanner persistence, single-flight lock, and 8-stage prompt contract', () => {
  it('enforces max(8) stages, no-tool prompt discipline, readonly_base handoff, single-flight blueprint lock, and main-process draft persistence', async () => {
    const prompt = buildPlannerPrompt(
      { prompt: '设计 8 阶段发布流水线', workspacePolicy: 'isolated_worktree' },
      MOCK_CLIS
    )
    expect(prompt).toContain('严禁调用任何文件读写')
    expect(prompt).toContain('最高支持 8 个阶段')
    expect(prompt).toContain('readonly_base')

    const eightStagesJson = JSON.stringify({
      title: '八阶段同步流',
      rationale: '按步骤执行',
      stages: Array.from({ length: 8 }, (_, idx) => ({
        edgeTransferMode: 'inherit_patch',
        nodes: [
          {
            title: `步骤 ${idx + 1}`,
            cliId: 'codex',
            model: 'gpt-6-luna',
            effort: 'medium',
            role: idx === 1 ? 'reviewer' : 'executor',
            prompt: `执行步骤 ${idx + 1}`,
            workspacePolicy: idx === 1 ? 'readonly_base' : 'isolated_worktree',
            approvalPolicy: 'auto'
          }
        ]
      }))
    })
    const parsed8 = parseAndSanitizePlannerOutput(eightStagesJson, {
      workspacePolicy: 'isolated_worktree',
      onlineClis: MOCK_CLIS,
      fallbackTitle: '默认'
    })
    expect(parsed8.ok).toBe(true)
    if (!parsed8.ok) {
      return
    }
    expect(parsed8.stages).toHaveLength(8)
    expect(parsed8.stages[1]!.edgeTransferMode).toBe('summary_diff')
    expect(parsed8.stages[2]!.edgeTransferMode).toBe('summary_diff')

    const root = await mkdtemp(join(tmpdir(), 'orca-plan-persist-'))
    tempDirs.push(root)
    const db = new WorkflowDb(join(root, 'workflow.sqlite'))
    try {
      const adapters = new CliAdapterRegistry()
      let releaseDone!: () => void
      const radar = makeMockRadar()
      const sandbox = new NodeSandboxManager({
        worktreeRoot: join(root, 'wt'),
        runDataRoot: join(root, 'runs'),
        db
      })
      const engine = new WorkflowEngine(db, sandbox, adapters)
      const blueprints = new WorkflowBlueprintService(engine, () => null, radar)
      adapters.spawnExecutionAsync = async (req) => {
        expect(req.extraEnv).toEqual({ ORCA_PANE_KEY: '', ORCA_AGENT_PANE: '' })
        req.onLogChunk('stdout', 'planning step log\n')
        return {
          executionId: req.executionId,
          pid: 12345,
          containment: 'best_effort',
          spawned: Promise.resolve(true),
          done: new Promise((resolve) => {
            releaseDone = () =>
              resolve({
                exitCode: 0,
                timedOut: false,
                cancelled: false,
                authBlocked: false,
                exitProof: 'verified_job',
                assistantSummary: eightStagesJson,
                rawStdoutTail: '',
                rawStderrTail: '',
                nativeSessionId: null,
                usedNativeSession: false,
                usage: { inputTokens: 10, outputTokens: 20, durationMs: 50 }
              })
          }),
          terminate: async () => 'verified_job'
        }
      }
      const planner = new WorkflowDraftPlanner(adapters, radar, db, undefined, blueprints)
      const first = planner.start({
        requestId: 'bpplan_persist_1',
        blueprintId: 'draft_new',
        planKind: 'draft',
        prompt: '生成八阶段同步流',
        workspacePolicy: 'isolated_worktree'
      })
      expect(first.ok).toBe(true)

      const dup = planner.start({
        requestId: 'bpplan_persist_2',
        blueprintId: 'draft_new',
        planKind: 'draft',
        prompt: '重复并发请求',
        workspacePolicy: 'isolated_worktree'
      })
      expect(dup.ok).toBe(false)

      await new Promise((r) => setTimeout(r, 30))
      const runningStatus = planner.getStatus({ blueprintId: 'draft_new' })
      expect(runningStatus.task?.status).toBe('generating')
      expect(runningStatus.task?.prompt).toBe('生成八阶段同步流')
      expect(runningStatus.task?.logs.some((l) => l.chunk.includes('planning step log'))).toBe(true)

      releaseDone()
      await new Promise((r) => setTimeout(r, 40))
      const doneStatus = planner.getStatus({ blueprintId: 'draft_new' })
      expect(doneStatus.task?.status).toBe('succeeded')
      expect(doneStatus.task?.persistedBlueprint?.name).toBe('八阶段同步流')
      expect(doneStatus.task?.persistedBlueprint?.stages).toHaveLength(8)
      const stored = blueprints.getBlueprint(doneStatus.task!.persistedBlueprint!.blueprintId)
      expect(stored?.stages).toHaveLength(8)
    } finally {
      db.close()
    }
  })

  it('plans 6-stage single-AI sync & release tracks with direct_repo, continue_track, fresh blind review, and summary_diff', () => {
    const prompt = buildPlannerPrompt(
      {
        prompt: '让一个 AI 顺着 6 阶段同步 upstream/main 并发布版本',
        workspacePolicy: 'isolated_worktree'
      },
      MOCK_CLIS
    )
    expect(prompt).toContain('sessionContinuity')
    expect(prompt).toContain('direct_repo')
    expect(prompt).toContain('continue_track')

    const releasePlanJson = JSON.stringify({
      title: '同步上游与发版轨道',
      rationale: '单 AI 沿轨道贯通执行，穿插脚本校验与人工确认卡点',
      executionSpace: 'direct_repo',
      stages: [
        {
          edgeTransferMode: 'inherit_patch',
          nodes: [
            {
              title: '检查与基建自举',
              cliId: 'codex',
              model: 'gpt-6-luna',
              effort: 'medium',
              role: 'executor',
              prompt: '检查 upstream 与发布脚本基建',
              workspacePolicy: 'isolated_worktree',
              sessionContinuity: 'fresh',
              approvalPolicy: 'auto'
            }
          ]
        },
        {
          edgeTransferMode: 'inherit_patch',
          nodes: [
            {
              title: '合并上游与解冲突',
              cliId: 'codex',
              model: 'gpt-6-luna',
              effort: 'high',
              role: 'executor',
              prompt: '执行 git merge upstream/main 并解决冲突保留 MERGE_HEAD',
              workspacePolicy: 'isolated_worktree',
              sessionContinuity: 'continue_track',
              approvalPolicy: 'auto'
            }
          ]
        },
        {
          edgeTransferMode: 'inherit_patch',
          nodes: [
            {
              title: '本地门禁校验',
              cliId: 'shell',
              model: null,
              effort: null,
              role: 'executor',
              prompt: 'pnpm test',
              workspacePolicy: 'isolated_worktree',
              approvalPolicy: 'auto'
            }
          ]
        },
        {
          edgeTransferMode: 'summary_diff',
          nodes: [
            {
              title: '独立只读盲审',
              cliId: 'codex',
              model: 'gpt-6-luna',
              effort: 'medium',
              role: 'reviewer',
              prompt: '只读盲审本轮同步变更',
              workspacePolicy: 'readonly_base',
              sessionContinuity: 'fresh',
              approvalPolicy: 'after_run'
            }
          ]
        },
        {
          edgeTransferMode: 'inherit_patch',
          nodes: [
            {
              title: '提交与打标发布',
              cliId: 'codex',
              model: 'gpt-6-luna',
              effort: 'medium',
              role: 'executor',
              prompt: '执行 git commit、git tag 与发布',
              workspacePolicy: 'isolated_worktree',
              sessionContinuity: 'continue_track',
              approvalPolicy: 'auto'
            }
          ]
        },
        {
          edgeTransferMode: 'inherit_patch',
          nodes: [
            {
              title: '发布后健康检查',
              cliId: 'shell',
              model: null,
              effort: null,
              role: 'executor',
              prompt: 'git status --short',
              workspacePolicy: 'isolated_worktree',
              approvalPolicy: 'auto'
            }
          ]
        }
      ]
    })

    const parsed = parseAndSanitizePlannerOutput(releasePlanJson, {
      workspacePolicy: 'isolated_worktree',
      onlineClis: MOCK_CLIS,
      fallbackTitle: '发版'
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) {
      return
    }
    expect(parsed.executionSpace).toBe('direct_repo')
    expect(parsed.stages).toHaveLength(6)
    expect(parsed.stages.every((s) => s.edgeTransferMode === 'summary_diff')).toBe(true)
    expect(parsed.stages[0]!.nodes[0]!.sessionContinuity).toBe('fresh')
    expect(parsed.stages[1]!.nodes[0]!.sessionContinuity).toBe('continue_track')
    expect(parsed.stages[3]!.nodes[0]!.sessionContinuity).toBe('fresh')
    expect(parsed.stages[4]!.nodes[0]!.sessionContinuity).toBe('continue_track')
  })
})
