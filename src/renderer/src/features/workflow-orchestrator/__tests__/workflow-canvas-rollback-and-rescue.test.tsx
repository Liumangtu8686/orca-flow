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
        {
          runId: 'run_stalled_01',
          nodeId: 'n1_fetch',
          status: 'Done',
          approvalPhase: null,
          revision: 1,
          attemptSeq: 1,
          attemptId: 'att_1',
          activeExecutionId: null,
          subTurnSeq: 1,
          pendingRunIntent: 'none',
          worktreePath: null,
          worktreeBranch: null,
          workspaceIntegrity: 'clean',
          forced: false,
          consumedInputs: [],
          currentManifestId: 'mf_1',
          pendingApprovalManifestId: null,
          promptOverride: null,
          nativeSessionId: null,
          usage: { inputTokens: 0, outputTokens: 0, durationMs: 100, retryCount: 0 },
          lastError: null,
          attemptStartedAt: NOW,
          finishedAt: NOW
        },
        {
          runId: 'run_stalled_01',
          nodeId: 'n2_fix',
          status: 'Done',
          approvalPhase: null,
          revision: 1,
          attemptSeq: 1,
          attemptId: 'att_2',
          activeExecutionId: null,
          subTurnSeq: 1,
          pendingRunIntent: 'none',
          worktreePath: null,
          worktreeBranch: null,
          workspaceIntegrity: 'clean',
          forced: false,
          consumedInputs: [],
          currentManifestId: 'mf_2',
          pendingApprovalManifestId: null,
          promptOverride: null,
          nativeSessionId: 'sess_ai_2',
          usage: { inputTokens: 10, outputTokens: 10, durationMs: 100, retryCount: 0 },
          lastError: null,
          attemptStartedAt: NOW,
          finishedAt: NOW
        },
        {
          runId: 'run_stalled_01',
          nodeId: 'n3_gates',
          status: 'Error',
          approvalPhase: null,
          revision: 1,
          attemptSeq: 1,
          attemptId: 'att_3',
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
          usage: { inputTokens: 0, outputTokens: 0, durationMs: 100, retryCount: 0 },
          lastError: { code: 'INTERNAL_ERROR', message: '单测未通过', recoverable: true },
          attemptStartedAt: NOW,
          finishedAt: NOW
        },
        {
          runId: 'run_stalled_01',
          nodeId: 'n4_gate',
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
          finishedAt: null
        },
        {
          runId: 'run_stalled_01',
          nodeId: 'n5_publish',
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
          finishedAt: null
        }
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
            liveLogsByNode: {},
            activities: []
          }
        }
      })
    })

    render(<BlueprintWorkspaceStage />)
    expect(screen.getByTestId('blueprint-header-status-pill').textContent).toContain('已停滞')
    expect(screen.getByTestId('blueprint-cancel-run-btn').textContent).toContain('终止本次运行')

    // All 4 rescue actions visible
    expect(screen.getByTestId('canvas-rescue-rerun-btn')).toBeTruthy()
    expect(screen.getByTestId('canvas-rescue-tweak-btn')).toBeTruthy()
    expect(screen.getByTestId('canvas-rescue-skip-btn')).toBeTruthy()
    expect(screen.getByTestId('canvas-rescue-rollback-btn')).toBeTruthy()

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

    // Test tweak+sync submit
    fireEvent.click(screen.getByTestId('canvas-rescue-tweak-btn'))
    fireEvent.change(screen.getByTestId('canvas-rescue-tweak-input'), {
      target: { value: 'pnpm test:quick' }
    })
    fireEvent.click(screen.getByTestId('canvas-rescue-sync-checkbox'))
    fireEvent.click(screen.getByTestId('canvas-rescue-tweak-submit'))
    await waitFor(() => expect(recoverCalls).toHaveLength(2))
    expect(recoverCalls[1]).toMatchObject({
      runId: 'run_stalled_01',
      nodeId: 'n3_gates',
      action: 'rerun_node',
      promptOverride: 'pnpm test:quick',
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
})
