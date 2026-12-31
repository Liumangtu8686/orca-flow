// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useAppStore } from '@/store'
import {
  UNGROUPED_BLUEPRINT_GROUP_ID,
  type BlueprintWorkspaceBinding,
  type WorkflowBlueprint,
  type WorkflowBlueprintGroup,
  type WorkflowRunListItem,
  type WorkflowRunSnapshot
} from '../../../../../shared/workflow/workflow-types'
import { BlueprintExecutionLive } from '../components/BlueprintExecutionLive'
import { BlueprintNodeDrawer } from '../components/BlueprintNodeDrawer'
import { BlueprintSidebar } from '../components/BlueprintSidebar'
import { BlueprintWorkspaceStage } from '../components/BlueprintWorkspaceStage'
import { setWorkflowRpcTransport, type WorkflowRpcTransport } from '../rpc/workflow-rpc-client'
import { useWorkflowOrchestratorStore } from '../store/orchestrator-store'
import { DRAFT_BLUEPRINT_ID } from '../utils/blueprint-distill'
import { isLiveSessionRun } from '../utils/session-chrome'
import { makeRunListItem } from './workflow-phase6b-ui-fixtures'

vi.mock('@/components/comment-markdown/comment-markdown-lazy', () => ({
  CommentMarkdownAsync: ({ content }: { content: string }) => <div>{content}</div>
}))

const NOW = '2026-12-31T08:00:00.000Z'

const GROUPS: WorkflowBlueprintGroup[] = [
  {
    groupId: 'group_dev',
    name: '研发流',
    description: '',
    isBuiltin: false,
    sortOrder: 0,
    createdAt: NOW,
    updatedAt: NOW
  }
]

function makeBp(
  blueprintId: string,
  name: string,
  workspaceBinding: BlueprintWorkspaceBinding | null = null
): WorkflowBlueprint {
  return {
    blueprintId,
    groupId: 'group_dev',
    name,
    description: `${name} 描述`,
    workspaceBinding,
    sortOrder: 0,
    isBuiltin: false,
    revision: 1,
    createdAt: NOW,
    updatedAt: NOW,
    inputs: [
      { key: 'goal', label: '目标', kind: 'textarea', required: true },
      { key: 'directory', label: '目录', kind: 'directory', required: false }
    ],
    stages: [
      {
        stageId: 'stage_1',
        title: '执行',
        nodes: [
          {
            nodeId: 'step_1',
            title: '执行步骤',
            nodeKind: 'ai',
            cliId: 'agy',
            model: null,
            effort: 'medium',
            prompt: '完成 {{input.goal}}',
            readonly: false,
            rejectPolicy: null
          }
        ]
      }
    ]
  }
}

describe('workflow draft discard & per-blueprint workspace binding', () => {
  beforeEach(() => {
    useWorkflowOrchestratorStore.getState().resetForTests()
  })

  afterEach(() => {
    cleanup()
    setWorkflowRpcTransport(null)
    useWorkflowOrchestratorStore.getState().resetForTests()
  })

  it('discards a newly started draft in 1 click, cancels active AI planning, and returns to the previous blueprint', async () => {
    const bpA = makeBp('bp_alpha', '模式 A', {
      workspacePolicy: 'isolated_worktree',
      workspaceLabel: 'repo-x',
      repoPath: 'D:\\repos\\repo-x',
      baseRef: 'HEAD'
    })
    const cancelCalls: unknown[] = []
    let startedPlanId = ''

    const transport: WorkflowRpcTransport = {
      call: vi.fn((method, params) => {
        if (method === 'workflow.plan.generate') {
          startedPlanId = (params as { requestId?: string }).requestId ?? 'bpplan_discard_1'
          return Promise.resolve({ ok: true, data: { planId: startedPlanId } }) as never
        }
        if (method === 'workflow.plan.cancel') {
          cancelCalls.push(params)
          return Promise.resolve({ ok: true, cancelled: true }) as never
        }
        if (method === 'workflow.blueprint.listRuns') {
          return Promise.resolve({ runs: [], total: 0, limit: 50, offset: 0 }) as never
        }
        if (method === 'workflow.plan.getStatus') {
          return Promise.resolve({ task: null, tasks: [] }) as never
        }
        return Promise.resolve({ ok: true, data: {} }) as never
      }),
      subscribeEvents: vi.fn(async () => ({ unsubscribe: () => {} }))
    }
    setWorkflowRpcTransport(transport)

    act(() => {
      useWorkflowOrchestratorStore.setState({
        blueprintGroups: GROUPS,
        blueprints: [bpA],
        selectedBlueprintId: bpA.blueprintId
      })
    })

    render(
      <div className="flex h-[600px] w-[1000px]">
        <BlueprintSidebar />
        <BlueprintWorkspaceStage />
      </div>
    )

    // Click "+ 新建" -> enters draft mode; no persistent × buttons on header/empty canvas/selector
    fireEvent.click(screen.getByTestId('blueprint-add-mode-btn'))
    expect(useWorkflowOrchestratorStore.getState().selectedBlueprintId).toBe(DRAFT_BLUEPRINT_ID)
    expect(useWorkflowOrchestratorStore.getState().draftBlueprint).not.toBeNull()
    expect(screen.queryByTestId('blueprint-header-discard-draft-btn')).toBeNull()
    expect(screen.queryByTestId('blueprint-empty-discard-draft-btn')).toBeNull()
    expect(screen.queryByTestId('workspace-bind-clear-btn')).toBeNull()
    const sidebarDeleteDraftBtn = screen.getByTestId(
      `blueprint-draft-discard-${DRAFT_BLUEPRINT_ID}`
    )
    expect(sidebarDeleteDraftBtn.getAttribute('title')).toBe('删除草稿')
    expect(sidebarDeleteDraftBtn.getAttribute('aria-label')).toBe('删除草稿')
    expect(sidebarDeleteDraftBtn.className).toContain('hidden')
    expect(sidebarDeleteDraftBtn.className).toContain('group-hover:inline-flex')

    // Start AI draft task while in draft
    await act(async () => {
      void useWorkflowOrchestratorStore.getState().draftBlueprintWithAi('搭建自动化发布流')
      await Promise.resolve()
    })
    expect(
      useWorkflowOrchestratorStore.getState().blueprintPlanTasksById[DRAFT_BLUEPRINT_ID]?.status
    ).toBe('starting')

    // Click sidebar "删除草稿" hover button -> cancels running plan, clears draft, returns to bpA
    await act(async () => {
      fireEvent.click(sidebarDeleteDraftBtn)
      await Promise.resolve()
    })

    expect(cancelCalls).toHaveLength(1)
    expect(cancelCalls[0]).toMatchObject({ planId: startedPlanId })
    const after = useWorkflowOrchestratorStore.getState()
    expect(after.draftBlueprint).toBeNull()
    expect(after.selectedBlueprintId).toBe(bpA.blueprintId)
    expect(after.blueprintPlanTasksById[DRAFT_BLUEPRINT_ID]).toBeUndefined()
    expect(after.blueprintAiPlanTask).toBeNull()
  })

  it('isolates per-blueprint workspace bindings without cross-contaminating existing or unbound blueprints', async () => {
    const repoX: BlueprintWorkspaceBinding = {
      workspacePolicy: 'isolated_worktree',
      workspaceLabel: 'repo-x',
      repoPath: 'D:\\repos\\repo-x',
      baseRef: 'HEAD'
    }
    const repoY: BlueprintWorkspaceBinding = {
      workspacePolicy: 'isolated_worktree',
      workspaceLabel: 'repo-y',
      repoPath: 'D:\\repos\\repo-y',
      baseRef: 'HEAD'
    }
    const bpA = makeBp('bp_alpha', '模式 A', repoX)
    const bpB = makeBp('bp_beta', '模式 B（口播无项目）', null)
    const planGenerateCalls: Record<string, unknown>[] = []
    const runCalls: Record<string, unknown>[] = []

    const transport: WorkflowRpcTransport = {
      call: vi.fn((method, params) => {
        if (method === 'workflow.blueprint.update') {
          const p = params as {
            blueprintId: string
            definition: WorkflowBlueprint['stages'] extends never ? never : Record<string, unknown>
          }
          const existing = useWorkflowOrchestratorStore
            .getState()
            .blueprints.find((b) => b.blueprintId === p.blueprintId)!
          return Promise.resolve({
            ok: true,
            data: {
              blueprint: {
                ...existing,
                ...(p.definition as Partial<WorkflowBlueprint>),
                revision: existing.revision + 1
              }
            }
          }) as never
        }
        if (method === 'workflow.plan.generate') {
          planGenerateCalls.push(params as Record<string, unknown>)
          return Promise.resolve({ ok: true, data: { planId: 'bpplan_iso_1' } }) as never
        }
        if (method === 'workflow.blueprint.run') {
          runCalls.push(params as Record<string, unknown>)
          return Promise.resolve({ ok: true, data: { snapshot: null } }) as never
        }
        if (method === 'workflow.blueprint.listRuns') {
          return Promise.resolve({ runs: [], total: 0, limit: 50, offset: 0 }) as never
        }
        if (method === 'workflow.plan.getStatus') {
          return Promise.resolve({ task: null, tasks: [] }) as never
        }
        return Promise.resolve({ ok: true, data: {} }) as never
      }),
      subscribeEvents: vi.fn(async () => ({ unsubscribe: () => {} }))
    }
    setWorkflowRpcTransport(transport)

    act(() => {
      useAppStore.setState({
        repos: [
          {
            id: 'repo_x',
            path: repoX.repoPath,
            displayName: repoX.workspaceLabel,
            badgeColor: '#000000',
            addedAt: 1,
            kind: 'git',
            worktreeBaseRef: 'HEAD'
          }
        ],
        activeRepoId: 'repo_x',
        activeWorktreeId: null,
        activeWorkspaceExecutionHostId: null,
        folderWorkspaces: []
      })
      useWorkflowOrchestratorStore.setState({
        blueprintGroups: GROUPS,
        blueprints: [bpA, bpB],
        selectedBlueprintId: bpA.blueprintId
      })
    })

    render(<BlueprintWorkspaceStage />)
    expect(screen.getByTestId('workspace-bind-trigger').textContent).toContain('repo-x')

    // Switch to bpB (originally unbound) -> must stay "无项目"
    await act(async () => {
      await useWorkflowOrchestratorStore.getState().selectBlueprint(bpB.blueprintId)
    })
    expect(screen.getByTestId('workspace-bind-trigger').textContent).toContain('无项目')
    expect(
      useWorkflowOrchestratorStore
        .getState()
        .blueprints.find((b) => b.blueprintId === bpB.blueprintId)?.workspaceBinding
    ).toBeNull()

    // Click "+ 新建" -> draft C inherits repoX (from activeOrcaWorkspaceBinding), then rebind C to repoY
    act(() => {
      useWorkflowOrchestratorStore.getState().startNewBlueprintDraft(UNGROUPED_BLUEPRINT_GROUP_ID)
    })
    expect(useWorkflowOrchestratorStore.getState().draftBlueprint?.workspaceBinding).toEqual(repoX)
    expect(screen.getByTestId('workspace-bind-trigger').textContent).toContain('repo-x')

    await act(async () => {
      await useWorkflowOrchestratorStore.getState().setBlueprintWorkspaceBinding(repoY)
    })
    expect(useWorkflowOrchestratorStore.getState().draftBlueprint?.workspaceBinding).toEqual(repoY)
    expect(screen.getByTestId('workspace-bind-trigger').textContent).toContain('repo-y')

    // Verify A still has repoX, B still has null, and C has repoY
    const afterBlueprints = useWorkflowOrchestratorStore.getState().blueprints
    expect(
      afterBlueprints.find((b) => b.blueprintId === bpA.blueprintId)?.workspaceBinding
    ).toEqual(repoX)
    expect(
      afterBlueprints.find((b) => b.blueprintId === bpB.blueprintId)?.workspaceBinding
    ).toBeNull()

    // AI drafting on C uses repoY; AI adjusting on B uses null; AI adjusting on A uses repoX
    await act(async () => {
      void useWorkflowOrchestratorStore.getState().draftBlueprintWithAi('为 Y 搭建发布流')
      await Promise.resolve()
    })
    expect(planGenerateCalls[0]).toMatchObject({
      blueprintId: DRAFT_BLUEPRINT_ID,
      workspacePolicy: 'isolated_worktree',
      repoPath: repoY.repoPath
    })

    await act(async () => {
      await useWorkflowOrchestratorStore.getState().selectBlueprint(bpB.blueprintId)
      void useWorkflowOrchestratorStore
        .getState()
        .previewAdjustBlueprintWithAi(bpB.blueprintId, '加一个润色节点')
      await Promise.resolve()
    })
    expect(planGenerateCalls[1]).toMatchObject({
      blueprintId: bpB.blueprintId,
      workspacePolicy: 'none',
      repoPath: null
    })

    await act(async () => {
      await useWorkflowOrchestratorStore.getState().selectBlueprint(bpA.blueprintId)
      void useWorkflowOrchestratorStore
        .getState()
        .previewAdjustBlueprintWithAi(bpA.blueprintId, '加一个测试节点')
      await Promise.resolve()
    })
    expect(planGenerateCalls[2]).toMatchObject({
      blueprintId: bpA.blueprintId,
      workspacePolicy: 'isolated_worktree',
      repoPath: repoX.repoPath
    })
  })

  it('allows pure-shell empty launch, renders shell errors once as plain text, updates stalled config hint, and clears live badge on cancelRun', async () => {
    const pureShellBp: WorkflowBlueprint = {
      blueprintId: 'bp_pure_shell',
      groupId: 'group_dev',
      name: '纯工具发布流',
      description: '',
      sortOrder: 0,
      isBuiltin: false,
      revision: 1,
      createdAt: NOW,
      updatedAt: NOW,
      inputs: [{ key: 'goal', label: '任务目标', kind: 'textarea', required: true }],
      stages: [
        {
          stageId: 'st1',
          title: '构建',
          nodes: [
            {
              nodeId: 'sh_build',
              title: '执行构建',
              nodeKind: 'shell',
              command: 'pnpm build',
              workspacePolicy: 'none',
              rejectPolicy: null
            }
          ]
        }
      ]
    }
    const stalledRuntime = {
      runId: 'run_shell_1',
      nodeId: 'sh_build',
      attemptSeq: 1,
      subTurnSeq: 0,
      attemptId: 'att_1',
      status: 'Error' as const,
      approvalPhase: null,
      pendingApprovalManifestId: null,
      currentManifestId: null,
      activeExecutionId: null,
      pendingRunIntent: 'none' as const,
      workspaceIntegrity: 'clean' as const,
      worktreePath: null,
      worktreeBranch: null,
      nativeSessionId: null,
      promptOverride: null,
      forced: false,
      consumedInputs: [],
      lastError: {
        code: 'INTERNAL_ERROR' as const,
        message: '本地脚本退出码 1\n> pnpm build\nError: ENOBUFS write failed',
        recoverable: true
      },
      usage: { inputTokens: 0, outputTokens: 0, durationMs: 500, retryCount: 0 },
      attemptStartedAt: NOW,
      finishedAt: NOW,
      revision: 2
    }
    const stalledSnap: WorkflowRunSnapshot = {
      latestSeq: 2,
      pendingInjections: [],
      autonomous: null,
      run: {
        runId: 'run_shell_1',
        sessionId: 'sess_1',
        threadId: 'thread_1',
        roundIndex: 1,
        blueprintId: pureShellBp.blueprintId,
        title: pureShellBp.name,
        mode: 'dag_workflow',
        state: 'Paused',
        repoPath: null,
        baseRef: null,
        baseCommitSha: null,
        concurrencyLimit: 1,
        pinned: false,
        createdAt: NOW,
        updatedAt: NOW,
        spec: {
          schemaVersion: '1.1.0',
          sessionId: 'sess_1',
          runId: 'run_shell_1',
          title: pureShellBp.name,
          mode: 'dag_workflow',
          repoPath: null,
          baseRef: null,
          concurrencyLimit: 1,
          globalConstraints: [],
          nodes: [],
          edges: []
        }
      },
      nodes: [stalledRuntime],
      blueprintState: {
        transitioning: false,
        blueprintId: pureShellBp.blueprintId,
        blueprint: pureShellBp,
        inputs: { goal: '按预设流程执行' },
        stageIndex: 0,
        generation: 1,
        rejectCounts: {},
        rejectHistory: [],
        activeRejectEdge: null,
        rejectReasons: {},
        pendingReject: null,
        circuitBreaker: null,
        sessionHold: 'stalled',
        gateDecisions: [],
        attempts: []
      }
    }

    // 1) Shell error log renders once in monospace <pre>, without duplicate ArtifactPreviewPane
    const liveView = render(
      <BlueprintExecutionLive
        node={pureShellBp.stages[0]!.nodes[0]!}
        snapshot={stalledSnap}
        runtime={stalledRuntime}
        liveChunks={['> pnpm build\nError: ENOBUFS write failed']}
      />
    )
    const pre = screen.getByTestId('blueprint-process-terminal-log')
    expect(pre.tagName).toBe('PRE')
    expect(pre.textContent).toContain('> pnpm build')
    expect(screen.queryByTestId('blueprint-node-settled-output')).toBeNull()
    liveView.unmount()

    // 2) Stalled node drawer shows immediate rerun hint; settled node shows next-run hint
    const drawerView = render(
      <BlueprintNodeDrawer
        blueprint={pureShellBp}
        node={pureShellBp.stages[0]!.nodes[0]!}
        stageIndex={0}
        viewMode="run_live"
        tab="config"
        onTabChange={() => {}}
        onClose={() => {}}
        snapshot={stalledSnap}
        runtime={stalledRuntime}
        clis={[]}
        autoSaveStatus="idle"
        canDelete={false}
        onSaveNode={async () => true}
        onDeleteNode={() => {}}
      />
    )
    expect(screen.getByTestId('blueprint-node-config-scope-hint').textContent).toContain(
      '应用于本次停滞节点的原地重跑'
    )
    drawerView.rerender(
      <BlueprintNodeDrawer
        blueprint={pureShellBp}
        node={pureShellBp.stages[0]!.nodes[0]!}
        stageIndex={0}
        viewMode="run_live"
        tab="config"
        onTabChange={() => {}}
        onClose={() => {}}
        snapshot={stalledSnap}
        runtime={{ ...stalledRuntime, status: 'Done' }}
        clis={[]}
        autoSaveStatus="idle"
        canDelete={false}
        onSaveNode={async () => true}
        onDeleteNode={() => {}}
      />
    )
    expect(screen.getByTestId('blueprint-node-config-scope-hint').textContent).toContain(
      '仅对下次新发起的运行生效'
    )
    drawerView.unmount()

    // 3) Strict live run whitelist
    const makeItem = (state: WorkflowRunListItem['state']): WorkflowRunListItem =>
      makeRunListItem({
        runId: 'run_shell_1',
        blueprintId: pureShellBp.blueprintId,
        title: pureShellBp.name,
        state,
        repoPath: null,
        hasError: state === 'Failed',
        waitingApprovalCount: 0,
        waitingGateCount: 0
      })
    expect(isLiveSessionRun(makeItem('Running'))).toBe(true)
    expect(isLiveSessionRun(makeItem('Paused'))).toBe(true)
    expect(isLiveSessionRun(makeItem('WaitingUserReply'))).toBe(true)
    expect(isLiveSessionRun(makeItem('Cancelled'))).toBe(false)
    expect(isLiveSessionRun(makeItem('Completed'))).toBe(false)
    expect(isLiveSessionRun(makeItem('Failed'))).toBe(false)
    expect(isLiveSessionRun(makeItem('Blocked'))).toBe(false)

    // 4) Empty input launch + cancelRun clears live badge immediately
    const runCalls: unknown[] = []
    let cancelled = false
    const transport: WorkflowRpcTransport = {
      call: vi.fn(async (method, params) => {
        if (method === 'workflow.blueprint.run') {
          runCalls.push(params)
          return { ok: true, data: { snapshot: stalledSnap } } as never
        }
        if (method === 'workflow.run.cancel') {
          cancelled = true
          return { ok: true, data: { cancelledNodes: [] } } as never
        }
        if (method === 'workflow.run.readSnapshot') {
          return (
            cancelled
              ? { ...stalledSnap, run: { ...stalledSnap.run, state: 'Cancelled' } }
              : stalledSnap
          ) as never
        }
        if (method === 'workflow.blueprint.listRuns') {
          return {
            runs: [makeItem(cancelled ? 'Cancelled' : 'Paused')],
            total: 1,
            limit: 50,
            offset: 0
          } as never
        }
        if (method === 'workflow.run.list') {
          return { runs: [], total: 0, limit: 100, offset: 0 } as never
        }
        return { ok: true, data: {} } as never
      }),
      subscribeEvents: vi.fn(async () => ({ unsubscribe: () => {} }))
    }
    setWorkflowRpcTransport(transport)

    act(() => {
      useWorkflowOrchestratorStore.setState({
        blueprintGroups: GROUPS,
        blueprints: [pureShellBp],
        selectedBlueprintId: pureShellBp.blueprintId,
        activeBlueprintRunIdByBlueprintId: { [pureShellBp.blueprintId]: null },
        blueprintRunsByBlueprintId: { [pureShellBp.blueprintId]: [makeItem('Paused')] },
        snapshotsByRunId: {
          run_shell_1: { snapshot: stalledSnap, lastSeq: 2, liveLogsByNode: {}, activities: [] }
        }
      })
    })

    render(<BlueprintWorkspaceStage />)
    expect(screen.getByTestId('blueprint-live-run-entry').textContent).toContain(
      '有停滞实例 · 去处理'
    )
    expect(
      (screen.getByTestId('blueprint-composer-input') as HTMLTextAreaElement).placeholder
    ).toContain('可选：补充本次运行说明')

    await act(async () => {
      await useWorkflowOrchestratorStore.getState().cancelRun('run_shell_1')
    })
    await waitFor(() => expect(screen.queryByTestId('blueprint-live-run-entry')).toBeNull())

    fireEvent.click(screen.getByTestId('blueprint-composer-submit-btn'))
    await waitFor(() => expect(runCalls).toHaveLength(1))
    expect((runCalls[0] as { inputs: Record<string, string> }).inputs.goal).toBe('按预设流程执行')
  })
})
