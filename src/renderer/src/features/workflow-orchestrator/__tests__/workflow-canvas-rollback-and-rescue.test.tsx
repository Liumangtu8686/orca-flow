// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type {
  WorkflowBlueprint,
  WorkflowBlueprintGroup,
  WorkflowRunSnapshot
} from '../../../../../shared/workflow/workflow-types'
import { BlueprintNodeConfigForm } from '../components/BlueprintNodeConfigForm'
import { BlueprintStateMachineCanvas } from '../components/BlueprintStateMachineCanvas'
import { BlueprintWorkspaceStage } from '../components/BlueprintWorkspaceStage'
import { setWorkflowRpcTransport, type WorkflowRpcTransport } from '../rpc/workflow-rpc-client'
import { useWorkflowOrchestratorStore } from '../store/orchestrator-store'
import { computeBlueprintCanvasLayout } from '../utils/blueprint-canvas-layout'

vi.mock('@/components/comment-markdown/comment-markdown-lazy', () => ({
  CommentMarkdownAsync: ({ content }: { content: string }) => <div>{content}</div>
}))

const NOW = '2026-12-31T10:00:00.000Z'

const GROUPS: WorkflowBlueprintGroup[] = [
  {
    groupId: 'group_dev',
    name: '研发发版',
    description: '',
    isBuiltin: false,
    sortOrder: 0,
    createdAt: NOW,
    updatedAt: NOW
  }
]

function makeReleaseBlueprint(): WorkflowBlueprint {
  return {
    blueprintId: 'bp_release',
    groupId: 'group_dev',
    name: '每日上游同步双端发版',
    description: '',
    executionSpace: 'direct_repo',
    sortOrder: 0,
    isBuiltin: false,
    revision: 1,
    createdAt: NOW,
    updatedAt: NOW,
    inputs: [{ key: 'goal', label: '目标', kind: 'textarea', required: true }],
    stages: [
      {
        stageId: 'st1',
        title: '上游合并',
        nodes: [
          {
            nodeId: 'n1_fetch',
            title: '拉取上游合并',
            nodeKind: 'shell',
            command: 'node scripts/release-flow/fetch-and-merge.mjs',
            rejectPolicy: null
          }
        ]
      },
      {
        stageId: 'st2',
        title: '解决冲突',
        nodes: [
          {
            nodeId: 'n2_fix',
            title: 'AI 解决冲突',
            nodeKind: 'ai',
            cliId: 'agy',
            model: 'Gemini 4 Neon',
            effort: 'medium',
            prompt: '{{input.goal}}',
            readonly: false,
            rejectPolicy: null
          }
        ]
      },
      {
        stageId: 'st3',
        title: '门禁校验',
        nodes: [
          {
            nodeId: 'n3_gates',
            title: '本地门禁校验',
            nodeKind: 'shell',
            command: 'node scripts/release-flow/run-gates.mjs',
            rejectPolicy: { targetNodeId: 'n2_fix', maxLoops: 2 }
          }
        ]
      },
      {
        stageId: 'st4',
        title: '人工确认',
        nodes: [
          {
            nodeId: 'n4_gate',
            title: '人工复核放行',
            nodeKind: 'human_gate',
            rejectPolicy: { targetNodeId: 'n1_fetch', maxLoops: 2 }
          }
        ]
      },
      {
        stageId: 'st5',
        title: '打标发布',
        nodes: [
          {
            nodeId: 'n5_publish',
            title: '推送与打标',
            nodeKind: 'shell',
            command: 'node scripts/release-flow/publish-tag.mjs',
            rejectPolicy: null
          }
        ]
      }
    ]
  }
}

function makeRuntimeNode(
  runId: string,
  nodeId: string,
  overrides: Partial<WorkflowRunSnapshot['nodes'][number]> = {}
): WorkflowRunSnapshot['nodes'][number] {
  return {
    runId,
    nodeId,
    status: 'Idle',
    approvalPhase: null,
    revision: 0,
    attemptSeq: 0,
    attemptId: null,
    activeExecutionId: null,
    subTurnSeq: 1,
    pendingRunIntent: 'none',
    worktreePath: null,
    worktreeBranch: null,
    workspaceIntegrity: 'clean',
    forced: false,
    consumedInputs: [],
    currentManifestId: null,
    pendingApprovalManifestId: null,
    promptOverride: null,
    nativeSessionId: null,
    usage: { inputTokens: 0, outputTokens: 0, durationMs: 0, retryCount: 0 },
    lastError: null,
    attemptStartedAt: null,
    finishedAt: null,
    ...overrides
  }
}

describe('canvas rollback edge WYSIWYG & stall rescue UI controls', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    useWorkflowOrchestratorStore.getState().resetForTests()
  })

  afterEach(() => {
    cleanup()
    setWorkflowRpcTransport(null)
    useWorkflowOrchestratorStore.getState().resetForTests()
    vi.unstubAllGlobals()
  })

  it('draws rollback edges strictly for non-null rejectPolicy nodes and toggles stall/rollback in config form', async () => {
    const bp = makeReleaseBlueprint()
    const layout = computeBlueprintCanvasLayout(bp)

    // Strictly 2 drops (n3_gates -> n2_fix, n4_gate -> n1_fetch) on 2 distinct lanes; 0 from n1_fetch/n2_fix/n5_publish
    expect(layout.feedbackBus?.drops.map((d) => d.fromNodeId)).toEqual(['n3_gates', 'n4_gate'])
    expect(layout.feedbackBus?.lanes).toHaveLength(2)

    const { rerender } = render(
      <BlueprintStateMachineCanvas
        blueprint={bp}
        snapshot={null}
        viewMode="edit"
        nodeDetailsByKey={{}}
        selectedNodeId={null}
        inFlightActions={{}}
        onSelectNode={() => {}}
        onDecideGate={() => {}}
      />
    )
    expect(screen.getByTestId('blueprint-reject-edge-n3_gates-n2_fix')).toBeTruthy()
    expect(screen.getByTestId('blueprint-reject-edge-n4_gate-n1_fetch')).toBeTruthy()
    expect(screen.queryByTestId('blueprint-reject-edge-n5_publish-n2_fix')).toBeNull()

    // When all rejectPolicies are cleared -> 0 rollback dashed lines on canvas
    const noRollbackBp: WorkflowBlueprint = {
      ...bp,
      stages: bp.stages.map((s) => ({
        ...s,
        nodes: s.nodes.map((n) => ({ ...n, rejectPolicy: null }))
      }))
    }
    expect(computeBlueprintCanvasLayout(noRollbackBp).feedbackBus).toBeNull()
    rerender(
      <BlueprintStateMachineCanvas
        blueprint={noRollbackBp}
        snapshot={null}
        viewMode="edit"
        nodeDetailsByKey={{}}
        selectedNodeId={null}
        inFlightActions={{}}
        onSelectNode={() => {}}
        onDecideGate={() => {}}
      />
    )
    expect(screen.queryByTestId('blueprint-feedback-track')).toBeNull()

    // Config form switches n5_publish between "原地停滞等待处理" and "退回到指定节点"
    const savedNodes: unknown[] = []
    render(
      <BlueprintNodeConfigForm
        blueprint={bp}
        node={bp.stages[4]!.nodes[0]!}
        stageIndex={4}
        clis={[]}
        autoSaveStatus="idle"
        canDelete
        onAutoSave={async (updated) => {
          savedNodes.push(updated)
          return true
        }}
        onDeleteNode={() => {}}
      />
    )
    expect(screen.queryByTestId('node-config-reject-target-select')).toBeNull()
    fireEvent.click(screen.getByTestId('node-config-fail-rollback'))
    expect(screen.getByTestId('node-config-reject-target-select')).toBeTruthy()
    expect(savedNodes.at(-1)).toMatchObject({
      nodeId: 'n5_publish',
      rejectPolicy: { targetNodeId: 'n4_gate', maxLoops: 2 }
    })

    fireEvent.click(screen.getByTestId('node-config-fail-stall'))
    expect(screen.queryByTestId('node-config-reject-target-select')).toBeNull()
    expect(savedNodes.at(-1)).toMatchObject({ nodeId: 'n5_publish', rejectPolicy: null })
  })

  it('renders 4 rescue actions in stalled run and passes temporary targetNodeId on human gate rejection', async () => {
    const bp = makeReleaseBlueprint()
    const recoverCalls: unknown[] = []
    const gateCalls: unknown[] = []

    const stalledSnapshot: WorkflowRunSnapshot = {
      latestSeq: 5,
      pendingInjections: [],
      autonomous: null,
      run: {
        runId: 'run_stalled_01',
        sessionId: 'sess_stalled_01',
        threadId: 'run_stalled_01',
        roundIndex: 1,
        title: '发版测试',
        mode: 'dag_workflow',
        repoPath: null,
        baseRef: null,
        baseCommitSha: null,
        concurrencyLimit: 1,
        state: 'Paused',
        createdAt: NOW,
        updatedAt: NOW,
        blueprintId: bp.blueprintId,
        spec: {
          schemaVersion: '1.1.0',
          sessionId: 'sess_stalled_01',
          runId: 'run_stalled_01',
          title: '发版测试',
          mode: 'dag_workflow',
          repoPath: null,
          baseRef: null,
          concurrencyLimit: 1,
          globalConstraints: [],
          nodes: [],
          edges: []
        }
      },
      nodes: [
        makeRuntimeNode('run_stalled_01', 'n1_fetch', {
          status: 'Done',
          revision: 1,
          attemptSeq: 1,
          attemptId: 'att_1',
          currentManifestId: 'mf_1',
          usage: { inputTokens: 0, outputTokens: 0, durationMs: 100, retryCount: 0 },
          attemptStartedAt: NOW,
          finishedAt: NOW
        }),
        makeRuntimeNode('run_stalled_01', 'n2_fix', {
          status: 'Done',
          revision: 1,
          attemptSeq: 1,
          attemptId: 'att_2',
          currentManifestId: 'mf_2',
          nativeSessionId: 'sess_ai_2',
          usage: { inputTokens: 10, outputTokens: 10, durationMs: 100, retryCount: 0 },
          attemptStartedAt: NOW,
          finishedAt: NOW
        }),
        makeRuntimeNode('run_stalled_01', 'n3_gates', {
          status: 'Error',
          revision: 1,
          attemptSeq: 1,
          attemptId: 'att_3',
          usage: { inputTokens: 0, outputTokens: 0, durationMs: 100, retryCount: 0 },
          lastError: {
            code: 'INTERNAL_ERROR',
            message:
              '本地脚本退出码 1:\n> pnpm tc:web\n\nsrc/app.ts(10,5): error TS2322: Type string is not assignable to number.',
            recoverable: true
          },
          attemptStartedAt: NOW,
          finishedAt: NOW
        }),
        makeRuntimeNode('run_stalled_01', 'n4_gate'),
        makeRuntimeNode('run_stalled_01', 'n5_publish')
      ],
      blueprintState: {
        transitioning: false,
        blueprintId: bp.blueprintId,
        blueprint: bp,
        inputs: { goal: '发布' },
        stageIndex: 2,
        generation: 0,
        rejectCounts: {},
        rejectHistory: [],
        activeRejectEdge: null,
        rejectReasons: {},
        pendingReject: null,
        circuitBreaker: null,
        gateDecisions: [],
        attempts: [],
        sessionHold: 'stalled'
      }
    }

    const transport: WorkflowRpcTransport = {
      call: vi.fn(async (method, params) => {
        if (method === 'workflow.blueprint.recover') {
          recoverCalls.push(params)
          return { ok: true, data: { action: (params as { action: string }).action } } as never
        }
        if (method === 'workflow.gate.decide') {
          gateCalls.push(params)
          return {
            ok: true,
            data: { decision: 'reject', blueprintState: stalledSnapshot.blueprintState }
          } as never
        }
        if (method === 'workflow.run.readSnapshot') {
          return stalledSnapshot as never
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
        selectedBlueprintId: bp.blueprintId,
        activeBlueprintRunIdByBlueprintId: { [bp.blueprintId]: stalledSnapshot.run.runId },
        snapshotsByRunId: {
          [stalledSnapshot.run.runId]: {
            snapshot: stalledSnapshot,
            lastSeq: 5,
            liveLogsByNode: {
              n3_gates: [
                {
                  id: 'log_1',
                  nodeId: 'n3_gates',
                  attemptSeq: 1,
                  stream: 'stderr',
                  chunk: '> pnpm tc:web\n\nerror TS2322: type mismatch',
                  createdAt: NOW
                }
              ]
            },
            activities: []
          }
        }
      })
    })

    render(<BlueprintWorkspaceStage />)
    expect(screen.getByTestId('blueprint-header-status-pill').textContent).toContain('已停滞')
    expect(screen.getByTestId('blueprint-cancel-run-btn').textContent).toContain('终止本次运行')

    // Error summary skips `> pnpm tc:web` and blank lines, showing real TS error
    expect(screen.getByTestId('canvas-rescue-bar').textContent).toContain('error TS2322')
    expect(screen.getByTestId('canvas-rescue-bar').textContent).not.toContain('> pnpm tc:web')

    // Shell node shows rerun, skip, rollback (since rejectPolicy is set), inspect-error; hides tweak
    expect(screen.getByTestId('canvas-rescue-rerun-btn')).toBeTruthy()
    expect(screen.queryByTestId('canvas-rescue-tweak-btn')).toBeNull()
    expect(screen.getByTestId('canvas-rescue-skip-btn')).toBeTruthy()
    expect(screen.getByTestId('canvas-rescue-rollback-btn')).toBeTruthy()
    expect(screen.getByTestId('canvas-rescue-inspect-error-btn')).toBeTruthy()

    // Clicking "查看报错" opens right drawer without duplicating rescue bar and auto-opens logs
    fireEvent.click(screen.getByTestId('canvas-rescue-inspect-error-btn'))
    expect(screen.getByTestId('blueprint-node-drawer')).toBeTruthy()
    expect(screen.queryByTestId('drawer-rescue-bar')).toBeNull()
    const processDisclosure = screen.getByTestId(
      'blueprint-execution-process'
    ) as HTMLDetailsElement
    expect(processDisclosure.open).toBe(true)
    expect(screen.getByTestId('blueprint-copy-process-log')).toBeTruthy()

    // Test rollback panel with AI target -> clearSession toggle defaults to unchecked, can be toggled & submitted
    fireEvent.click(screen.getByTestId('canvas-rescue-rollback-btn'))
    const clearToggle = screen.getByTestId('canvas-rescue-clear-session') as HTMLInputElement
    expect(clearToggle.checked).toBe(false)
    fireEvent.click(clearToggle)
    fireEvent.change(screen.getByTestId('canvas-rescue-rollback-comment'), {
      target: { value: '请重新处理合并冲突' }
    })
    fireEvent.click(screen.getByTestId('canvas-rescue-rollback-submit'))
    await waitFor(() => expect(recoverCalls).toHaveLength(1))
    expect(recoverCalls[0]).toMatchObject({
      runId: 'run_stalled_01',
      nodeId: 'n3_gates',
      action: 'rollback_to_upstream',
      targetNodeId: 'n2_fix',
      comment: '请重新处理合并冲突',
      clearSession: true
    })

    // Switch stalled node to AI node n2_fix (rejectPolicy: null): shows tweak, hides rollback
    const aiStalledSnap: WorkflowRunSnapshot = {
      ...stalledSnapshot,
      nodes: stalledSnapshot.nodes.map((n) =>
        n.nodeId === 'n2_fix'
          ? {
              ...n,
              status: 'Error',
              lastError: { code: 'INTERNAL_ERROR', message: 'AI 响应异常', recoverable: true }
            }
          : n.nodeId === 'n3_gates'
            ? { ...n, status: 'Idle', lastError: null }
            : n
      ),
      blueprintState: { ...stalledSnapshot.blueprintState!, stageIndex: 1 }
    }
    act(() => {
      useWorkflowOrchestratorStore.setState({
        snapshotsByRunId: {
          [aiStalledSnap.run.runId]: {
            snapshot: aiStalledSnap,
            lastSeq: 6,
            liveLogsByNode: {},
            activities: []
          }
        }
      })
    })
    expect(screen.getByTestId('canvas-rescue-tweak-btn')).toBeTruthy()
    expect(screen.queryByTestId('canvas-rescue-rollback-btn')).toBeNull()

    // Test tweak+sync submit on AI node
    fireEvent.click(screen.getByTestId('canvas-rescue-tweak-btn'))
    fireEvent.change(screen.getByTestId('canvas-rescue-tweak-input'), {
      target: { value: '请先检查 package.json' }
    })
    fireEvent.click(screen.getByTestId('canvas-rescue-sync-checkbox'))
    fireEvent.click(screen.getByTestId('canvas-rescue-tweak-submit'))
    await waitFor(() => expect(recoverCalls).toHaveLength(2))
    expect(recoverCalls[1]).toMatchObject({
      runId: 'run_stalled_01',
      nodeId: 'n2_fix',
      action: 'rerun_node',
      promptOverride: '请先检查 package.json',
      syncToBlueprint: true
    })

    // Switch snapshot to WaitingApproval gate -> human reviewer can pick another upstream node (n2_fix instead of default n1_fetch)
    const gateSnap: WorkflowRunSnapshot = {
      ...stalledSnapshot,
      run: { ...stalledSnapshot.run, state: 'Running' },
      nodes: stalledSnapshot.nodes.map((n) =>
        n.nodeId === 'n3_gates'
          ? { ...n, status: 'Done', lastError: null }
          : n.nodeId === 'n4_gate'
            ? { ...n, status: 'WaitingApproval', approvalPhase: null }
            : n
      ),
      blueprintState: { ...stalledSnapshot.blueprintState!, sessionHold: null, stageIndex: 3 }
    }
    act(() => {
      useWorkflowOrchestratorStore.setState({
        snapshotsByRunId: {
          [gateSnap.run.runId]: {
            snapshot: gateSnap,
            lastSeq: 6,
            liveLogsByNode: {},
            activities: []
          }
        }
      })
    })
    fireEvent.change(screen.getByTestId('blueprint-gate-reject-target-select'), {
      target: { value: 'n2_fix' }
    })
    fireEvent.change(screen.getByTestId('blueprint-gate-focus-comment'), {
      target: { value: '跳过拉取，直接改阶段2' }
    })
    fireEvent.click(screen.getByTestId('blueprint-gate-focus-reject'))
    await waitFor(() => expect(gateCalls).toHaveLength(1))
    expect(gateCalls[0]).toMatchObject({
      runId: 'run_stalled_01',
      nodeId: 'n4_gate',
      decision: 'reject',
      comment: '跳过拉取，直接改阶段2',
      targetNodeId: 'n2_fix'
    })
  })

  it('attributes loopback highlight and 已驳回 badge strictly to the triggering sourceNodeId', () => {
    const base = makeReleaseBlueprint()
    const sharedTargetBp: WorkflowBlueprint = {
      ...base,
      stages: base.stages.map((stage) => ({
        ...stage,
        nodes: stage.nodes.map((node) =>
          node.nodeId === 'n3_gates'
            ? { ...node, rejectPolicy: { targetNodeId: 'n1_fetch', maxLoops: 2 } }
            : node
        )
      }))
    }
    const snap: WorkflowRunSnapshot = {
      latestSeq: 3,
      pendingInjections: [],
      autonomous: null,
      run: {
        runId: 'run_reject_attr',
        sessionId: 'sess_reject_attr',
        threadId: 'run_reject_attr',
        roundIndex: 1,
        title: '归属测试',
        mode: 'dag_workflow',
        repoPath: null,
        baseRef: null,
        baseCommitSha: null,
        concurrencyLimit: 1,
        state: 'Running',
        createdAt: NOW,
        updatedAt: NOW,
        blueprintId: sharedTargetBp.blueprintId,
        spec: {
          schemaVersion: '1.1.0',
          sessionId: 'sess_reject_attr',
          runId: 'run_reject_attr',
          title: '归属测试',
          mode: 'dag_workflow',
          repoPath: null,
          baseRef: null,
          concurrencyLimit: 1,
          globalConstraints: [],
          nodes: [],
          edges: []
        }
      },
      nodes: [],
      blueprintState: {
        transitioning: false,
        blueprintId: sharedTargetBp.blueprintId,
        blueprint: sharedTargetBp,
        inputs: { goal: '发布' },
        stageIndex: 0,
        generation: 1,
        rejectCounts: { n3_gates: 1 },
        rejectHistory: [
          {
            loopIndex: 1,
            fromNodeId: 'n3_gates',
            toNodeId: 'n1_fetch',
            reason: '门禁失败',
            triggeredBy: 'shell',
            createdAt: NOW
          }
        ],
        activeRejectEdge: null,
        rejectReasons: {},
        pendingReject: null,
        circuitBreaker: null,
        gateDecisions: [],
        attempts: []
      }
    }

    render(
      <BlueprintStateMachineCanvas
        blueprint={sharedTargetBp}
        snapshot={snap}
        viewMode="run_live"
        nodeDetailsByKey={{}}
        selectedNodeId={null}
        inFlightActions={{}}
        onSelectNode={() => {}}
        onDecideGate={() => {}}
      />
    )

    expect(
      screen
        .getByTestId('blueprint-reject-edge-n3_gates-n1_fetch')
        .getAttribute('data-reject-triggered')
    ).toBe('true')
    expect(
      screen
        .getByTestId('blueprint-reject-edge-n4_gate-n1_fetch')
        .getAttribute('data-reject-triggered')
    ).toBe('false')
    expect(screen.getByTestId('blueprint-reject-badge-n3_gates').textContent).toContain(
      '已驳回 · 1/2'
    )
    expect(screen.queryByTestId('blueprint-reject-badge-n4_gate')).toBeNull()

    // Multi-loopback edges targeting the same upstream node must be staggered onto distinct lanes
    const editLayout = computeBlueprintCanvasLayout(sharedTargetBp, { viewMode: 'edit' })
    const liveLayout = computeBlueprintCanvasLayout(sharedTargetBp, { viewMode: 'run_live' })
    expect(editLayout.feedbackBus?.lanes).toHaveLength(2)
    expect(editLayout.feedbackBus?.lanes[0]?.laneIndex).toBe(0)
    expect(editLayout.feedbackBus?.lanes[1]?.laneIndex).toBe(1)
    expect(editLayout.feedbackBus?.lanes[1]?.laneY).toBeGreaterThan(
      editLayout.feedbackBus!.lanes[0]!.laneY
    )
    expect(liveLayout.feedbackBus?.lanes[0]?.laneIndex).toBe(0)
    expect(liveLayout.feedbackBus?.lanes[1]?.laneIndex).toBe(1)
    expect(liveLayout.feedbackBus?.lanes[1]?.laneY).toBeGreaterThan(
      liveLayout.feedbackBus!.lanes[0]!.laneY
    )
  })

  it('dismisses node drawer on blank canvas clicks without stalled auto-reopen and ignores canvas pan drags', () => {
    const bp = makeReleaseBlueprint()
    const makeStalledSnap = (attemptSeq: number, errorMessage: string): WorkflowRunSnapshot => ({
      latestSeq: 10 + attemptSeq,
      pendingInjections: [],
      autonomous: null,
      run: {
        runId: 'run_dismiss_01',
        sessionId: 'sess_dismiss_01',
        threadId: 'run_dismiss_01',
        roundIndex: 1,
        title: '空白点击关闭抽屉测试',
        mode: 'dag_workflow',
        repoPath: null,
        baseRef: null,
        baseCommitSha: null,
        concurrencyLimit: 1,
        state: 'Paused',
        createdAt: NOW,
        updatedAt: NOW,
        blueprintId: bp.blueprintId,
        spec: {
          schemaVersion: '1.1.0',
          sessionId: 'sess_dismiss_01',
          runId: 'run_dismiss_01',
          title: '空白点击关闭抽屉测试',
          mode: 'dag_workflow',
          repoPath: null,
          baseRef: null,
          concurrencyLimit: 1,
          globalConstraints: [],
          nodes: [],
          edges: []
        }
      },
      nodes: [
        makeRuntimeNode('run_dismiss_01', 'n3_gates', {
          status: 'Error',
          revision: attemptSeq,
          attemptSeq,
          attemptId: `att_${attemptSeq}`,
          usage: { inputTokens: 0, outputTokens: 0, durationMs: 100, retryCount: 0 },
          lastError: { code: 'INTERNAL_ERROR', message: errorMessage, recoverable: true },
          attemptStartedAt: NOW,
          finishedAt: NOW
        })
      ],
      blueprintState: {
        transitioning: false,
        blueprintId: bp.blueprintId,
        blueprint: bp,
        inputs: { goal: '发布' },
        stageIndex: 2,
        generation: 0,
        rejectCounts: {},
        rejectHistory: [],
        activeRejectEdge: null,
        rejectReasons: {},
        pendingReject: null,
        circuitBreaker: null,
        gateDecisions: [],
        attempts: [],
        sessionHold: 'stalled'
      }
    })

    const initialSnap = makeStalledSnap(1, 'error TS2322: type mismatch')
    act(() => {
      useWorkflowOrchestratorStore.setState({
        blueprintGroups: GROUPS,
        blueprints: [bp],
        selectedBlueprintId: bp.blueprintId,
        selectedBlueprintNodeId: 'n3_gates',
        blueprintNodeDrawerTab: 'live',
        activeBlueprintRunIdByBlueprintId: { [bp.blueprintId]: initialSnap.run.runId },
        snapshotsByRunId: {
          [initialSnap.run.runId]: {
            snapshot: initialSnap,
            lastSeq: 11,
            liveLogsByNode: {},
            activities: []
          }
        }
      })
    })

    render(<BlueprintWorkspaceStage />)
    expect(screen.getByTestId('blueprint-node-drawer')).toBeTruthy()

    // 1. Click inner host blank layer -> drawer closes and records dismissed state
    fireEvent.click(screen.getByTestId('blueprint-canvas-host'))
    expect(screen.queryByTestId('blueprint-node-drawer')).toBeNull()
    expect(useWorkflowOrchestratorStore.getState().selectedBlueprintNodeId).toBeNull()
    expect(
      screen.getByTestId('blueprint-dot-grid').getAttribute('data-stalled-drawer-dismissed')
    ).toBe('true')

    // 2. Re-delivering the same stalled snapshot must not bounce/re-open the drawer
    act(() => {
      useWorkflowOrchestratorStore.setState({
        snapshotsByRunId: {
          [initialSnap.run.runId]: {
            snapshot: { ...initialSnap, latestSeq: 12 },
            lastSeq: 12,
            liveLogsByNode: {},
            activities: []
          }
        }
      })
    })
    expect(screen.queryByTestId('blueprint-node-drawer')).toBeNull()

    // 3. Clicking bottom "查看报错" re-opens drawer and clears dismissed flag
    fireEvent.click(screen.getByTestId('canvas-rescue-inspect-error-btn'))
    expect(screen.getByTestId('blueprint-node-drawer')).toBeTruthy()
    expect(
      screen.getByTestId('blueprint-dot-grid').getAttribute('data-stalled-drawer-dismissed')
    ).toBe('false')

    // 4. Click scaled viewport blank layer -> closes drawer
    fireEvent.click(screen.getByTestId('blueprint-canvas-viewport-stage'))
    expect(screen.queryByTestId('blueprint-node-drawer')).toBeNull()

    // 5. Clicking a node card re-opens drawer; clicking stage box blank area / SVG / dot-grid closes it
    fireEvent.click(screen.getByTestId('blueprint-node-card-n3_gates'))
    expect(screen.getByTestId('blueprint-node-drawer')).toBeTruthy()
    fireEvent.click(screen.getByTestId('blueprint-stage-box-st1'))
    expect(screen.queryByTestId('blueprint-node-drawer')).toBeNull()

    fireEvent.click(screen.getByTestId('blueprint-node-card-n3_gates'))
    const svg = screen.getByTestId('blueprint-state-machine-canvas').querySelector('svg')
    expect(svg).toBeTruthy()
    fireEvent.click(svg!)
    expect(screen.queryByTestId('blueprint-node-drawer')).toBeNull()

    fireEvent.click(screen.getByTestId('blueprint-node-card-n3_gates'))
    fireEvent.click(screen.getByTestId('blueprint-dot-grid'))
    expect(screen.queryByTestId('blueprint-node-drawer')).toBeNull()

    // 6. Interactive controls (zoom toolbar, rescue bar, drawer body) must not close drawer
    fireEvent.click(screen.getByTestId('blueprint-node-card-n3_gates'))
    fireEvent.click(screen.getByTestId('blueprint-canvas-zoom'))
    fireEvent.click(screen.getByTestId('canvas-rescue-bar'))
    fireEvent.click(screen.getByTestId('blueprint-node-drawer'))
    expect(screen.getByTestId('blueprint-node-drawer')).toBeTruthy()

    // 7. Dragging the canvas (pan > threshold) must not trigger dismiss on mouse/pointer release click
    const canvas = screen.getByTestId('blueprint-state-machine-canvas')
    fireEvent.pointerDown(canvas, { button: 0, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(window, { clientX: 160, clientY: 130 })
    fireEvent.pointerUp(window, { clientX: 160, clientY: 130 })
    fireEvent.click(canvas)
    expect(screen.getByTestId('blueprint-node-drawer')).toBeTruthy()

    // 8. Small pointer jitter within click threshold still dismisses the drawer
    fireEvent.pointerDown(canvas, { button: 0, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(window, { clientX: 102, clientY: 101 })
    fireEvent.pointerUp(window, { clientX: 102, clientY: 101 })
    fireEvent.click(canvas)
    expect(screen.queryByTestId('blueprint-node-drawer')).toBeNull()

    // 9. Closing via drawer × records dismissed state, and a new attempt/error resets it
    fireEvent.click(screen.getByTestId('blueprint-node-card-n3_gates'))
    fireEvent.click(screen.getByTestId('blueprint-drawer-close-btn'))
    expect(screen.queryByTestId('blueprint-node-drawer')).toBeNull()
    expect(
      screen.getByTestId('blueprint-dot-grid').getAttribute('data-stalled-drawer-dismissed')
    ).toBe('true')

    const nextAttemptSnap = makeStalledSnap(2, 'error TS2345: new error')
    act(() => {
      useWorkflowOrchestratorStore.setState({
        snapshotsByRunId: {
          [nextAttemptSnap.run.runId]: {
            snapshot: nextAttemptSnap,
            lastSeq: 13,
            liveLogsByNode: {},
            activities: []
          }
        }
      })
    })
    expect(
      screen.getByTestId('blueprint-dot-grid').getAttribute('data-stalled-drawer-dismissed')
    ).toBe('false')
  })
})
