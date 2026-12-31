// @vitest-environment happy-dom
import { act } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import {
  UNGROUPED_BLUEPRINT_GROUP_ID,
  type WorkflowBlueprint,
  type WorkflowBlueprintDefinition,
  type WorkflowBlueprintGroup
} from '../../../../../shared/workflow/workflow-types'
import { BlueprintSidebar } from '../components/BlueprintSidebar'
import { BlueprintWorkspaceStage } from '../components/BlueprintWorkspaceStage'
import { OrchestratorToggleButton } from '../components/OrchestratorToggleButton'
import { OrchestratorTopBar } from '../components/OrchestratorTopBar'
import { setWorkflowRpcTransport, type WorkflowRpcTransport } from '../rpc/workflow-rpc-client'
import { useWorkflowOrchestratorStore } from '../store/orchestrator-store'
import { DEFAULT_DRAFT_BLUEPRINT_NAME, DRAFT_BLUEPRINT_ID } from '../utils/blueprint-distill'
import {
  makeFailedSnapshot,
  makeRunListItem,
  makeSampleBlueprint
} from './workflow-phase6b-ui-fixtures'

vi.mock('@/components/comment-markdown/comment-markdown-lazy', () => ({
  CommentMarkdownAsync: ({ content }: { content: string }) => <div>{content}</div>
}))

const NOW = '2026-12-28T06:00:00.000Z'

const GROUPS: WorkflowBlueprintGroup[] = [
  {
    groupId: 'group_dev',
    name: '研发与审计',
    description: '',
    isBuiltin: true,
    sortOrder: 0,
    createdAt: NOW,
    updatedAt: NOW
  }
]

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

afterEach(() => {
  cleanup()
  setWorkflowRpcTransport(null)
  useWorkflowOrchestratorStore.getState().resetForTests()
})

describe('Phase 6B UX: Zero-friction draft, full editing, AI draft/adjust, honest view separation, shared Composer', () => {
  it('opens blank canvas directly on + 新建 with optional ungrouped support, disables empty composer, and auto-cleans untouched draft', async () => {
    const bp = makeSampleBlueprint()
    const createdDefs: WorkflowBlueprintDefinition[] = []
    const transport: WorkflowRpcTransport = {
      call: vi.fn(async (method, params) => {
        if (method === 'workflow.blueprintGroup.list') {
          return { groups: [] } as never
        }
        if (method === 'workflow.blueprint.list') {
          return { blueprints: [bp] } as never
        }
        if (method === 'workflow.blueprint.listRuns') {
          return { runs: [], total: 0, limit: 50, offset: 0 } as never
        }
        if (method === 'workflow.blueprint.create') {
          const def = params as WorkflowBlueprintDefinition
          createdDefs.push(def)
          return {
            ok: true,
            data: {
              blueprint: {
                ...def,
                blueprintId: 'blueprint_created01',
                isBuiltin: false,
                revision: 1,
                createdAt: NOW,
                updatedAt: NOW
              }
            }
          } as never
        }
        return { ok: true, data: {} } as never
      }),
      subscribeEvents: vi.fn(async () => ({ unsubscribe: () => {} }))
    }
    setWorkflowRpcTransport(transport)

    act(() => {
      useWorkflowOrchestratorStore.setState({
        blueprintGroups: [],
        blueprints: [bp],
        selectedBlueprintId: bp.blueprintId
      })
    })

    render(
      <TooltipProvider>
        <div className="flex h-full">
          <BlueprintSidebar />
          <BlueprintWorkspaceStage />
        </div>
      </TooltipProvider>
    )

    // + 新建 is NEVER disabled even with 0 groups, and opens zero-friction blank canvas with NO modal
    const addBtn = screen.getByTestId('blueprint-add-mode-btn') as HTMLButtonElement
    expect(addBtn.disabled).toBe(false)
    fireEvent.click(addBtn)

    expect(screen.queryByTestId('create-blueprint-modal')).toBeNull()
    expect(screen.getByTestId('blueprint-empty-canvas')).toBeTruthy()
    expect(screen.getByTestId('blueprint-title-display').textContent).toBe(
      DEFAULT_DRAFT_BLUEPRINT_NAME
    )
    expect(useWorkflowOrchestratorStore.getState().draftBlueprint?.groupId).toBe(
      UNGROUPED_BLUEPRINT_GROUP_ID
    )
    // Nothing persisted to SQLite yet (anti-garbage)
    expect(createdDefs).toHaveLength(0)

    // Bottom composer is completely hidden on empty canvas (0 nodes -> zero noise)
    expect(screen.queryByTestId('blueprint-composer-input')).toBeNull()
    expect(screen.getByTestId('blueprint-empty-ai-submit-btn').textContent).toContain('生成草稿')

    // Clicking + 新建 again does NOT create duplicate drafts
    fireEvent.click(addBtn)
    expect(useWorkflowOrchestratorStore.getState().selectedBlueprintId).toBe(DRAFT_BLUEPRINT_ID)

    // Navigating away to an existing blueprint auto-cleans the untouched empty draft
    fireEvent.click(screen.getByTestId(`blueprint-item-${bp.blueprintId}`))
    await waitFor(() => {
      expect(useWorkflowOrchestratorStore.getState().draftBlueprint).toBeNull()
      expect(useWorkflowOrchestratorStore.getState().selectedBlueprintId).toBe(bp.blueprintId)
    })
  })

  it('supports AI drafting on empty canvas (auto-title, no auto-run) and top AI adjust preview/apply on non-empty canvas', async () => {
    const planCalls: unknown[] = []
    const createCalls: WorkflowBlueprintDefinition[] = []
    const updateCalls: unknown[] = []
    const runCalls: unknown[] = []
    let currentBp: WorkflowBlueprint | null = null

    const plannedPayload = {
      plannerCliId: 'codex' as const,
      plannerModel: 'gpt-6.1-sol',
      plannerEffort: 'medium' as const,
      title: '每日发布自检流',
      rationale: '拆分为实现、并行校验与人工复核',
      stages: [
        {
          edgeTransferMode: 'summary_diff' as const,
          nodes: [
            {
              title: '编写代码',
              cliId: 'codex' as const,
              model: 'gpt-6.1-sol',
              effort: 'high' as const,
              role: 'executor' as const,
              prompt: '实现核心改动',
              workspacePolicy: 'isolated_worktree' as const,
              approvalPolicy: 'auto' as const
            }
          ]
        },
        {
          edgeTransferMode: 'summary_diff' as const,
          nodes: [
            {
              title: '运行本地单测',
              cliId: 'shell' as const,
              model: null,
              effort: null,
              role: 'executor' as const,
              prompt: 'pnpm test',
              workspacePolicy: 'isolated_worktree' as const,
              approvalPolicy: 'auto' as const
            },
            {
              title: '只读代码审查',
              cliId: 'agy' as const,
              model: 'Gemini 4 Neon',
              effort: 'medium' as const,
              role: 'reviewer' as const,
              prompt: '检查边界异常',
              workspacePolicy: 'readonly_base' as const,
              approvalPolicy: 'after_run' as const
            }
          ]
        }
      ]
    }

    const transport: WorkflowRpcTransport = {
      call: vi.fn(async (method, params) => {
        if (method === 'workflow.plan.generate') {
          planCalls.push(params)
          const planId = (params as { requestId?: string }).requestId ?? `plan_${planCalls.length}`
          return { ok: true, data: { planId } } as never
        }
        if (method === 'workflow.blueprint.create') {
          const def = params as WorkflowBlueprintDefinition
          createCalls.push(def)
          currentBp = {
            ...def,
            blueprintId: 'blueprint_ai01',
            isBuiltin: false,
            revision: 1,
            createdAt: NOW,
            updatedAt: NOW
          }
          return { ok: true, data: { blueprint: currentBp } } as never
        }
        if (method === 'workflow.blueprint.update') {
          updateCalls.push(params)
          const p = params as { definition?: WorkflowBlueprintDefinition }
          if (currentBp && p.definition) {
            currentBp = { ...currentBp, ...p.definition, revision: currentBp.revision + 1 }
          }
          return { ok: true, data: { blueprint: currentBp } } as never
        }
        if (method === 'workflow.blueprint.run') {
          runCalls.push(params)
          return { ok: true, data: {} } as never
        }
        if (method === 'workflow.blueprintGroup.list') {
          return { groups: GROUPS } as never
        }
        if (method === 'workflow.blueprint.list') {
          return { blueprints: currentBp ? [currentBp] : [] } as never
        }
        if (method === 'workflow.blueprint.listRuns') {
          return { runs: [], total: 0, limit: 50, offset: 0 } as never
        }
        return { ok: true, data: {} } as never
      }),
      subscribeEvents: vi.fn(async ({ runId }, handlers) => {
        queueMicrotask(() => {
          handlers.onEvent({
            seq: 1,
            runId,
            type: 'plan.status_changed',
            payload: {
              planId: runId,
              status: 'generating',
              plannerCliId: 'codex',
              plannerModel: 'gpt-6.1-sol',
              plannerEffort: 'medium',
              startedAt: NOW,
              updatedAt: NOW
            },
            createdAt: NOW
          })
          handlers.onEvent({
            seq: 2,
            runId,
            type: 'plan.status_changed',
            payload: {
              planId: runId,
              status: 'succeeded',
              plannerCliId: 'codex',
              plannerModel: 'gpt-6.1-sol',
              plannerEffort: 'medium',
              result: { requestId: runId, ...plannedPayload },
              startedAt: NOW,
              updatedAt: NOW
            },
            createdAt: NOW
          })
        })
        return { unsubscribe: () => {} }
      })
    }
    setWorkflowRpcTransport(transport)

    act(() => {
      useWorkflowOrchestratorStore.getState().startNewBlueprintDraft(UNGROUPED_BLUEPRINT_GROUP_ID)
    })

    render(<BlueprintWorkspaceStage />)

    // Draft via empty canvas AI prompt
    fireEvent.change(screen.getByTestId('blueprint-empty-ai-input'), {
      target: { value: '帮我搭一个写代码加单测再代码审查的发布流' }
    })
    fireEvent.click(screen.getByTestId('blueprint-empty-ai-submit-btn'))

    await waitFor(() => {
      expect(createCalls).toHaveLength(1)
    })
    // Auto-named concise Chinese title, AI node contains {{input.goal}}, shell node does NOT, and NEVER auto-runs
    expect(createCalls[0]!.name).toBe('每日发布自检流')
    expect(runCalls).toHaveLength(0)
    const firstAi = createCalls[0]!.stages[0]!.nodes[0]!
    expect(firstAi.nodeKind === 'ai' && firstAi.prompt.includes('{{input.goal}}')).toBe(true)
    const shellNode = createCalls[0]!.stages[1]!.nodes.find((n) => n.nodeKind === 'shell')
    expect(shellNode?.nodeKind === 'shell' && !shellNode.command.includes('{{input.goal}}')).toBe(
      true
    )

    // Now on non-empty canvas -> open top "AI 调整流程" popover -> preview first -> apply
    fireEvent.click(screen.getByTestId('blueprint-ai-adjust-btn'))
    fireEvent.change(screen.getByTestId('blueprint-ai-adjust-input'), {
      target: { value: '增加一个并行安全审计节点' }
    })
    fireEvent.click(screen.getByTestId('blueprint-ai-adjust-submit-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('blueprint-ai-adjust-preview')).toBeTruthy()
    })
    // Preview must NOT write to DB before user clicks apply
    expect(updateCalls).toHaveLength(0)
    // Incremental call passed draftGoal + currentTrackSummary
    expect(planCalls[1]).toMatchObject({
      draftGoal: expect.any(String),
      currentTrackSummary: expect.stringContaining('编写代码')
    })

    fireEvent.click(screen.getByTestId('blueprint-ai-adjust-apply-btn'))
    await waitFor(() => {
      expect(updateCalls).toHaveLength(1)
    })
    expect(runCalls).toHaveLength(0)
  })

  it('edits stages/nodes directly on canvas with auto-save, cleans dangling rejectPolicy, handles empty stages, and preserves unedited node fields', async () => {
    let bp = makeSampleBlueprint()
    const updatePayloads: unknown[] = []

    const transport: WorkflowRpcTransport = {
      call: vi.fn(async (method, params) => {
        if (method === 'workflow.blueprint.update') {
          updatePayloads.push(params)
          const p = params as {
            expectedRevision: number
            definition?: WorkflowBlueprintDefinition
            node?: WorkflowBlueprint['stages'][number]['nodes'][number]
          }
          expect(p.expectedRevision).toBe(bp.revision)
          if (p.definition) {
            bp = { ...bp, ...p.definition, revision: bp.revision + 1 }
          } else if (p.node) {
            bp = {
              ...bp,
              revision: bp.revision + 1,
              stages: bp.stages.map((s) => ({
                ...s,
                nodes: s.nodes.map((n) => (n.nodeId === p.node!.nodeId ? p.node! : n))
              }))
            }
          }
          return { ok: true, data: { blueprint: bp } } as never
        }
        return { ok: true, data: {} } as never
      }),
      subscribeEvents: vi.fn(async () => ({ unsubscribe: () => {} }))
    }
    setWorkflowRpcTransport(transport)

    act(() => {
      useWorkflowOrchestratorStore.setState({
        blueprintGroups: GROUPS,
        blueprints: [bp],
        selectedBlueprintId: bp.blueprintId
      })
    })

    render(<BlueprintWorkspaceStage />)

    // + 添加节点 directly inserts a default node into stage_impl with NO blocking modal
    fireEvent.click(screen.getByTestId('blueprint-stage-add-node-stage_impl'))
    await waitFor(() => {
      expect(bp.stages[0]!.nodes).toHaveLength(2)
    })

    // + 添加阶段 appends a new stage with default node
    fireEvent.click(screen.getByTestId('blueprint-add-stage-end'))
    await waitFor(() => {
      expect(bp.stages).toHaveLength(3)
    })

    // Click 'implement' node -> edit title & blur -> preserves expectedArtifacts & workspacePolicy!
    fireEvent.click(screen.getByTestId('blueprint-node-card-implement'))
    const titleInput = screen.getByTestId('node-config-title-input')
    fireEvent.change(titleInput, { target: { value: '核心编码实现' } })
    fireEvent.blur(titleInput)
    await waitFor(() => {
      expect(bp.stages[0]!.nodes[0]!.title).toBe('核心编码实现')
    })
    expect(bp.stages[0]!.nodes[0]!.expectedArtifacts).toEqual([
      { name: 'patch', path: 'patch.diff', required: false }
    ])
    expect(
      bp.stages[0]!.nodes[0]!.nodeKind === 'ai' && bp.stages[0]!.nodes[0]!.workspacePolicy
    ).toBe('isolated_worktree')

    // Delete 'implement' node -> downstream 'approve_gate' dangling rejectPolicy is cleanly cleared
    fireEvent.click(screen.getByTestId('node-config-delete-btn'))
    await waitFor(() => {
      expect(bp.stages[0]!.nodes.some((n) => n.nodeId === 'implement')).toBe(false)
    })
    const gateNode = bp.stages[1]!.nodes.find((n) => n.nodeId === 'approve_gate')
    expect(gateNode?.rejectPolicy).toBeNull()

    // Delete the sole node of stage_gate -> shows empty stage shell with '删除空阶段'
    fireEvent.click(screen.getByTestId('blueprint-node-delete-approve_gate'))
    await waitFor(() => {
      expect(screen.getByTestId('blueprint-stage-delete-empty-stage_gate')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('blueprint-stage-delete-empty-stage_gate'))
    expect(screen.queryByTestId('blueprint-stage-box-stage_gate')).toBeNull()
  })

  it('always opens clean edit view by default (no fake status, no green checkmarks), surfaces live run banner, and converges bottom bar on replay', async () => {
    const bp = makeSampleBlueprint()
    const failedSnap = makeFailedSnapshot(bp)
    failedSnap.run.threadId = 'thread_hist01'
    const liveSnap = makeFailedSnapshot(bp)
    liveSnap.run = {
      ...liveSnap.run,
      runId: 'run_live_001',
      threadId: 'thread_hist01',
      roundIndex: 2,
      state: 'Running',
      title: '最新一轮'
    }
    liveSnap.nodes = liveSnap.nodes.map((node) => ({
      ...node,
      runId: 'run_live_001',
      status: node.nodeId === 'implement' ? 'Running' : node.status
    }))
    const failedRunItem = makeRunListItem({
      runId: 'run_hist_fail01',
      threadId: 'thread_hist01',
      roundIndex: 1,
      state: 'Failed'
    })
    const liveRunItem = makeRunListItem({
      runId: 'run_live_001',
      threadId: 'thread_hist01',
      roundIndex: 2,
      state: 'Running',
      hasError: false,
      waitingApprovalCount: 0,
      waitingGateCount: 0
    })
    const transport: WorkflowRpcTransport = {
      call: vi.fn(async (method, params) => {
        if (method === 'workflow.blueprint.listRuns') {
          return { runs: [failedRunItem, liveRunItem], total: 2, limit: 50, offset: 0 } as never
        }
        if (method === 'workflow.run.readSnapshot') {
          const runId = (params as { runId?: string }).runId
          return (runId === 'run_live_001' ? liveSnap : failedSnap) as never
        }
        return { ok: true, data: {} } as never
      }),
      subscribeEvents: vi.fn(async () => ({ unsubscribe: () => {} }))
    }
    setWorkflowRpcTransport(transport)

    act(() => {
      useWorkflowOrchestratorStore.setState({
        blueprintGroups: GROUPS,
        blueprints: [bp]
      })
    })
    await act(async () => {
      await useWorkflowOrchestratorStore.getState().selectBlueprint(bp.blueprintId)
    })

    render(<BlueprintWorkspaceStage />)

    // Default view MUST be clean edit view — NEVER overlays historical Failed run!
    expect(screen.getByTestId('blueprint-workspace-stage').getAttribute('data-view-mode')).toBe(
      'edit'
    )
    expect(screen.queryByTestId('blueprint-node-status-implement')).toBeNull()
    expect(screen.queryByTestId('blueprint-header-status-pill')).toBeNull()
    expect(screen.queryByTestId('blueprint-steward-banner')).toBeNull()

    const badge = screen.getByTestId('blueprint-transition-badge-0')
    expect(badge.getAttribute('data-transition-state')).toBe('neutral')
    expect(badge.textContent).toBe('门禁')
    expect(badge.querySelector('svg')).toBeNull()
    expect(screen.queryByText('已放行')).toBeNull()

    // Live instance entry is surfaced cleanly in top sub-header
    expect(screen.getByTestId('blueprint-live-run-entry')).toBeTruthy()

    // An older turn is a read-only snapshot; the latest turn stays a live workbench.
    await act(async () => {
      await useWorkflowOrchestratorStore
        .getState()
        .selectBlueprintRun(bp.blueprintId, failedSnap.run.runId)
    })

    await waitFor(() => {
      expect(screen.getByTestId('blueprint-workspace-stage').getAttribute('data-view-mode')).toBe(
        'run_history'
      )
    })
    expect(screen.getByTestId('blueprint-node-status-implement').textContent).toContain('未通过')
    expect(
      screen.getByTestId('blueprint-transition-badge-0').getAttribute('data-transition-state')
    ).toBe('neutral')
    expect(screen.queryByTestId('blueprint-composer-input')).toBeNull()
    expect(screen.getByTestId('session-command-bar').getAttribute('data-mode')).toBe('snapshot')
    expect(screen.getByTestId('session-command-prompt').textContent).toContain(
      '正在查看第 1 轮快照'
    )
    expect(screen.getByTestId('session-turn-1').textContent).toContain('第 1 轮')
    expect(screen.getByTestId('session-turn-2').textContent).toContain('第 2 轮 · 最新')

    fireEvent.click(screen.getByTestId('session-return-latest-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('blueprint-workspace-stage').getAttribute('data-view-mode')).toBe(
        'run_live'
      )
    })
    expect(screen.getByTestId('session-command-bar').getAttribute('data-mode')).toBe('running')

    fireEvent.click(screen.getByTestId('blueprint-back-to-edit-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('blueprint-workspace-stage').getAttribute('data-view-mode')).toBe(
        'edit'
      )
      expect(screen.getByTestId('blueprint-composer-input')).toBeTruthy()
    })
  })

  it('reuses ComposerCapsule with isolated workspace binding + 1-click clear and dispatches cleanly', async () => {
    const bp: WorkflowBlueprint = {
      ...makeSampleBlueprint(),
      workspaceBinding: {
        workspacePolicy: 'isolated_worktree',
        workspaceLabel: 'orca-orchestrator',
        repoPath: 'D:\\orca-orchestrator',
        baseRef: 'HEAD'
      }
    }
    const runCalls: unknown[] = []
    const transport: WorkflowRpcTransport = {
      call: vi.fn(async (method, params) => {
        if (method === 'workflow.blueprint.update') {
          const p = params as {
            definition?: { workspaceBinding?: WorkflowBlueprint['workspaceBinding'] }
          }
          return {
            ok: true,
            data: {
              blueprint: {
                ...bp,
                revision: bp.revision + 1,
                workspaceBinding: p.definition?.workspaceBinding ?? null
              }
            }
          } as never
        }
        if (method === 'workflow.blueprint.run') {
          runCalls.push(params)
          return { ok: true, data: { snapshot: makeFailedSnapshot(bp) } } as never
        }
        if (method === 'workflow.blueprint.listRuns') {
          return { runs: [], total: 0, limit: 50, offset: 0 } as never
        }
        return { ok: true, data: {} } as never
      }),
      subscribeEvents: vi.fn(async () => ({ unsubscribe: () => {} }))
    }
    setWorkflowRpcTransport(transport)

    act(() => {
      useWorkflowOrchestratorStore.setState({
        blueprintGroups: GROUPS,
        blueprints: [bp],
        selectedBlueprintId: bp.blueprintId
      })
    })

    render(<BlueprintWorkspaceStage />)

    // Unique authoritative workspace selector in top header (no standalone × clear button; switch via dropdown)
    expect(screen.getAllByTestId('workspace-bind-trigger')).toHaveLength(1)
    expect(screen.queryByTestId('workspace-bind-clear-btn')).toBeNull()
    expect(screen.getByTestId('workspace-bind-trigger').textContent).toContain('orca-orchestrator')
    fireEvent.click(screen.getByTestId('workspace-bind-trigger'))
    fireEvent.click(screen.getByTestId('workspace-bind-popover').querySelector('button')!)
    expect(screen.getByTestId('workspace-bind-trigger').textContent).toContain('无项目')

    // Dispatch with cleared repo -> both repoPath and directory input are cleared
    fireEvent.change(screen.getByTestId('blueprint-composer-input'), {
      target: { value: '重构编排台体验' }
    })
    fireEvent.keyDown(screen.getByTestId('blueprint-composer-input'), { key: 'Enter' })

    await waitFor(() => {
      expect(runCalls).toHaveLength(1)
    })
    expect(runCalls[0]).toMatchObject({
      blueprintId: bp.blueprintId,
      inputs: { goal: '重构编排台体验', directory: '' },
      repoPath: null
    })
  })

  it('keeps in-flight AI draft alive when switching blueprints, only cancels on explicit cancel, and keeps workspace chip editable on empty canvas', async () => {
    const bp = makeSampleBlueprint()
    const cancelCalls: unknown[] = []
    const createCalls: unknown[] = []
    let emitStreamEvent: ((evt: unknown) => void) | null = null
    let startedPlanId = ''

    const transport: WorkflowRpcTransport = {
      call: vi.fn((method, params) => {
        if (method === 'workflow.plan.generate') {
          startedPlanId = (params as { requestId?: string }).requestId ?? 'bpplan_cancel_1'
          return Promise.resolve({ ok: true, data: { planId: startedPlanId } }) as never
        }
        if (method === 'workflow.plan.cancel') {
          cancelCalls.push(params)
          return Promise.resolve({ ok: true, cancelled: true }) as never
        }
        if (method === 'workflow.blueprint.create') {
          createCalls.push(params)
          return Promise.resolve({ ok: true, data: { blueprint: bp } }) as never
        }
        if (method === 'workflow.blueprint.listRuns') {
          return Promise.resolve({ runs: [], total: 0, limit: 50, offset: 0 }) as never
        }
        return Promise.resolve({ ok: true, data: {} }) as never
      }),
      subscribeEvents: vi.fn(async (_params, handlers) => {
        emitStreamEvent = handlers.onEvent as (evt: unknown) => void
        return { unsubscribe: () => {} }
      })
    }
    setWorkflowRpcTransport(transport)

    act(() => {
      useWorkflowOrchestratorStore.setState({
        blueprintGroups: GROUPS,
        blueprints: [bp],
        activeOrcaWorkspaceBinding: {
          workspacePolicy: 'isolated_worktree',
          workspaceLabel: 'orca-orchestrator',
          repoPath: 'D:\\orca-orchestrator',
          baseRef: 'HEAD'
        }
      })
      useWorkflowOrchestratorStore.getState().startNewBlueprintDraft(UNGROUPED_BLUEPRINT_GROUP_ID)
    })

    render(<BlueprintWorkspaceStage />)

    // Even on empty canvas (with bottom composer hidden), top header workspace chip can switch to 无项目 via dropdown
    expect(screen.queryByTestId('blueprint-composer-input')).toBeNull()
    expect(screen.queryByTestId('workspace-bind-clear-btn')).toBeNull()
    fireEvent.click(screen.getByTestId('workspace-bind-trigger'))
    fireEvent.click(screen.getByTestId('workspace-bind-popover').querySelector('button')!)
    expect(useWorkflowOrchestratorStore.getState().draftBlueprint?.workspaceBinding).toBeNull()

    // Start AI draft, then switch to existing blueprint -> must NOT cancel in-flight task or drop draft
    let draftPromise: Promise<boolean> | undefined
    await act(async () => {
      draftPromise = useWorkflowOrchestratorStore.getState().draftBlueprintWithAi('搭建发布流')
      await Promise.resolve()
      await useWorkflowOrchestratorStore.getState().selectBlueprint(bp.blueprintId)
    })

    expect(cancelCalls).toHaveLength(0)
    expect(useWorkflowOrchestratorStore.getState().draftBlueprint).not.toBeNull()
    expect(
      useWorkflowOrchestratorStore.getState().blueprintPlanTasksById[DRAFT_BLUEPRINT_ID]?.status
    ).toBe('starting')

    // Explicit cancel terminates the draft cleanly and ignores any late stale stream event
    await act(async () => {
      await useWorkflowOrchestratorStore.getState().cancelBlueprintAiPlan(DRAFT_BLUEPRINT_ID)
    })
    expect(cancelCalls).toHaveLength(1)
    await act(async () => {
      emitStreamEvent?.({
        seq: 2,
        runId: startedPlanId,
        type: 'plan.status_changed',
        payload: {
          planId: startedPlanId,
          status: 'succeeded',
          result: {
            requestId: startedPlanId,
            plannerCliId: 'codex',
            plannerModel: 'gpt-6.1-sol',
            plannerEffort: 'medium',
            title: '幽灵流程',
            rationale: 'stale',
            stages: []
          },
          startedAt: NOW,
          updatedAt: NOW
        },
        createdAt: NOW
      })
      await draftPromise
    })
    expect(createCalls).toHaveLength(0)
  })

  it('unmounts occluded classic toggle button when open, uses unified top-left back button, and warns/switches uninstalled CLI', async () => {
    const bp = makeSampleBlueprint()
    const updatedNodes: unknown[] = []
    const transport: WorkflowRpcTransport = {
      call: vi.fn(async (method, params) => {
        if (method === 'workflow.blueprint.update') {
          const p = params as { node?: WorkflowBlueprint['stages'][number]['nodes'][number] }
          updatedNodes.push(p.node)
          const stages = bp.stages.map((s) => ({
            ...s,
            nodes: s.nodes.map((n) => (p.node && n.nodeId === p.node.nodeId ? p.node : n))
          }))
          return {
            ok: true,
            data: { blueprint: { ...bp, revision: bp.revision + 1, stages } }
          } as never
        }
        return { ok: true, data: {} } as never
      }),
      subscribeEvents: vi.fn(async () => ({ unsubscribe: () => {} }))
    }
    setWorkflowRpcTransport(transport)

    const mkCli = (id: string, installed: boolean, defaultModel: string) =>
      ({
        id,
        name: id,
        installed,
        online: installed,
        adapterRegistered: true,
        capabilities: { nonInteractive: true, readonlySupported: true },
        availableModels: installed ? [{ id: defaultModel, label: defaultModel }] : [],
        defaultModel,
        supportedEfforts: ['medium']
      }) as never

    act(() => {
      useWorkflowOrchestratorStore.setState({
        consoleOpen: true,
        blueprintGroups: GROUPS,
        blueprints: [bp],
        selectedBlueprintId: bp.blueprintId,
        clis: [mkCli('codex', false, 'gpt-6.1-sol'), mkCli('agy', true, 'Gemini 4 Neon')]
      })
    })

    render(
      <TooltipProvider>
        <OrchestratorToggleButton />
        <OrchestratorTopBar />
        <BlueprintWorkspaceStage />
      </TooltipProvider>
    )

    // Classic toggle button must NOT remain mounted underneath while console is open
    expect(screen.queryByTestId('orchestrator-console-toggle')).toBeNull()
    expect(screen.queryByTestId('orchestrator-close-btn')).toBeNull()
    expect(screen.getByTestId('orchestrator-back-btn')).toBeTruthy()
    // Every topbar interactive control must explicitly opt out of Electron drag region
    const topbarControls = document.querySelectorAll('header button, header [role="tab"]')
    expect(topbarControls.length).toBeGreaterThanOrEqual(1)
    topbarControls.forEach((el) => expect(el.className).toContain('[-webkit-app-region:no-drag]'))

    // Uninstalled CLI badge on edit card + warning and one-click switch in drawer
    expect(screen.getByTestId('blueprint-node-cli-missing-implement')).toBeTruthy()
    fireEvent.click(screen.getByTestId('blueprint-node-card-implement'))
    expect(screen.getByTestId('node-config-cli-missing-warning')).toBeTruthy()
    expect(screen.getByTestId('node-config-model-select').textContent).toContain('本机未安装')

    fireEvent.click(screen.getByTestId('node-config-switch-installed-cli-btn'))
    await waitFor(() => {
      expect(updatedNodes).toHaveLength(1)
    })
    expect(updatedNodes[0]).toMatchObject({ nodeId: 'implement', cliId: 'agy' })

    // Mode switch to solo works even while node drawer & history drawer are open
    fireEvent.click(screen.getByTestId('blueprint-history-toggle'))
    expect(useWorkflowOrchestratorStore.getState().blueprintRunHistoryOpen).toBe(true)

    // Unified back button closes orchestrator and restores classic toggle button
    fireEvent.click(screen.getByTestId('orchestrator-back-btn'))
    expect(useWorkflowOrchestratorStore.getState().consoleOpen).toBe(false)
    expect(screen.getByTestId('orchestrator-console-toggle')).toBeTruthy()
  })
})
