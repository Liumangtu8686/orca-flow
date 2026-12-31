// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useAppStore } from '@/store'
import {
  UNGROUPED_BLUEPRINT_GROUP_ID,
  type BlueprintWorkspaceBinding,
  type WorkflowBlueprint,
  type WorkflowBlueprintGroup
} from '../../../../../shared/workflow/workflow-types'
import { BlueprintSidebar } from '../components/BlueprintSidebar'
import { BlueprintWorkspaceStage } from '../components/BlueprintWorkspaceStage'
import { setWorkflowRpcTransport, type WorkflowRpcTransport } from '../rpc/workflow-rpc-client'
import { useWorkflowOrchestratorStore } from '../store/orchestrator-store'
import { DRAFT_BLUEPRINT_ID } from '../utils/blueprint-distill'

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
})
