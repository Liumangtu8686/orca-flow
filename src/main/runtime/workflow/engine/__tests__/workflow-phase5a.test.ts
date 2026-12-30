import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  computeContextWatermark,
  formatCompactTokenCount,
  resolveModelContextWindow
} from '../../../../../shared/workflow/cli-context-limits'
import { CliAdapterRegistry } from '../../adapters/cli-adapter-registry'
import { WorkflowDb } from '../../db/workflow-db'
import { NodeSandboxManager } from '../../sandbox/node-sandbox-manager'
import { WorkflowControlService } from '../workflow-control-service'
import { WorkflowEngine } from '../workflow-engine'
import { renderBoundedBoardContext } from '../workflow-run-board'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

async function createTestHarness() {
  const root = await mkdtemp(join(tmpdir(), 'orca-wf-p5a-'))
  tempDirs.push(root)
  const db = new WorkflowDb(join(root, 'workflow.sqlite'))
  const sandbox = new NodeSandboxManager({
    worktreeRoot: join(root, 'wt'),
    runDataRoot: join(root, 'runs'),
    db
  })
  const adapters = new CliAdapterRegistry()
  const engine = new WorkflowEngine(db, sandbox, adapters)
  const control = new WorkflowControlService(engine)
  return { root, db, sandbox, adapters, engine, control }
}

async function waitForRunState(
  control: WorkflowControlService,
  runId: string,
  expected: string[],
  timeoutMs = 10_000
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snap = control.readSnapshot(runId)
    if (snap && expected.includes(snap.run.state)) {
      return snap
    }
    await new Promise((r) => setTimeout(r, 40))
  }
  throw new Error(`Timed out waiting for run ${runId} to reach ${expected.join('/')}`)
}

describe('Phase 5A: Context limits, Shared Blackboard, Disk Handoff & Single-Chat Compaction', () => {
  it('resolves known model context windows accurately and degrades unknown models to null', () => {
    expect(resolveModelContextWindow('gpt-6-luna')).toBe(272_000)
    expect(resolveModelContextWindow('openai/gpt-5.6-terra')).toBe(272_000)
    expect(resolveModelContextWindow('claude-sonnet-4.5')).toBe(200_000)
    expect(resolveModelContextWindow('gemini-2.5-pro')).toBe(1_000_000)
    expect(resolveModelContextWindow('auto')).toBeNull()
    expect(resolveModelContextWindow('totally-unknown-custom-model')).toBeNull()
    expect(resolveModelContextWindow(null)).toBeNull()

    expect(
      computeContextWatermark(
        { inputTokens: 200_000, contextUsedTokens: 50_000 },
        'claude-sonnet-4.5'
      )
    ).toMatchObject({ usedTokens: 50_000, windowTokens: 200_000, percent: 25, level: 'normal' })
    expect(
      computeContextWatermark(
        { inputTokens: 160_000, contextUsedTokens: 160_000 },
        'claude-sonnet-4.5'
      )
    ).toMatchObject({ percent: 80, level: 'warning' })
    expect(
      computeContextWatermark(
        { inputTokens: 185_000, contextUsedTokens: 185_000 },
        'claude-sonnet-4.5'
      )
    ).toMatchObject({ percent: 93, level: 'critical' })
    expect(
      computeContextWatermark({ inputTokens: 10_000, contextUsedTokens: 10_000 }, 'unknown-model')
    ).toMatchObject({ windowTokens: null, level: 'unknown' })

    expect(formatCompactTokenCount(24_500)).toBe('24.5K')
    expect(formatCompactTokenCount(272_000)).toBe('272K')
    expect(formatCompactTokenCount(1_000_000)).toBe('1M')
  })

  it('persists Run Board in SQLite + board.md, injects bounded context to AI, env-only to shell, and inherits pinned entries across rounds', async () => {
    const { db, sandbox, adapters, control } = await createTestHarness()
    const capturedAiPrompts: string[] = []
    adapters.registerCustomAdapter('mock_board_ai', {
      supportsReadonly: true,
      supportsStructuredStream: true,
      buildCommand(req) {
        capturedAiPrompts.push(req.promptText)
        const script = [
          'console.log("[BOARD:contract] 统一使用 UTC ISO-8601 时间戳");',
          'console.log("[BOARD:decision] 鉴权模块改为短令牌轮换");',
          'console.log("节点执行完成。");'
        ].join('')
        return { command: process.execPath, args: ['-e', script] }
      }
    })

    const created1 = await control.createRun({
      sessionId: 'sess_p5board01',
      title: '黑板协作测试',
      mode: 'dag_workflow',
      nodes: [
        {
          nodeId: 'n1_ai',
          title: '架构设计',
          cliId: 'custom',
          customCommandRef: 'mock_board_ai',
          model: 'gpt-6-luna',
          prompt: '输出架构约定',
          workspacePolicy: 'none'
        },
        {
          nodeId: 'n2_shell',
          title: '命令校验',
          cliId: 'shell',
          model: null,
          effort: null,
          prompt:
            'node -e "console.log(process.env.ORCA_RUN_BOARD_PATH + \'|\' + process.env.ORCA_RUN_ARTIFACTS_DIR)"',
          workspacePolicy: 'none'
        },
        {
          nodeId: 'n3_ai',
          title: '下游实现',
          cliId: 'custom',
          customCommandRef: 'mock_board_ai',
          model: 'gpt-6-luna',
          prompt: '读取共享黑板继续实现',
          workspacePolicy: 'none'
        }
      ],
      edges: [
        { edgeId: 'edge_01', from: 'n1_ai', to: 'n2_shell' },
        { edgeId: 'edge_02', from: 'n2_shell', to: 'n3_ai' }
      ]
    })
    expect(created1.ok).toBe(true)
    if (!created1.ok) {
      return
    }
    const run1Id = created1.data.snapshot.run.runId

    // Manual board entry before start
    const appended = await control.appendBoardEntry({
      runId: run1Id,
      kind: 'note',
      content: '人工补充：禁止修改公共接口签名',
      pinned: true
    })
    expect(appended.ok).toBe(true)

    await control.startRun({ runId: run1Id, idempotencyKey: 'start_board_r1' })
    const done1 = await waitForRunState(control, run1Id, ['Completed'])
    expect(done1.run.state).toBe('Completed')

    // Board persisted to SQLite & board.md
    const board1 = control.getRunBoard(run1Id)
    expect(board1).not.toBeNull()
    expect(existsSync(board1!.boardPath)).toBe(true)
    const mdText = await readFile(board1!.boardPath, 'utf8')
    expect(mdText).toContain('统一使用 UTC ISO-8601 时间戳')
    expect(mdText).toContain('禁止修改公共接口签名')

    // Shell node received ORCA_RUN_BOARD_PATH & ORCA_RUN_ARTIFACTS_DIR via env without AI prompt pollution
    const shellDetail = await control.readNodeDetail({ runId: run1Id, nodeId: 'n2_shell' })
    expect(shellDetail?.manifest?.summary).toContain(board1!.boardPath)
    expect(shellDetail?.manifest?.summary).toContain(board1!.artifactsDir)

    // Downstream AI node received bounded board context containing pinned contract & board.md path
    expect(capturedAiPrompts[1]).toContain('【本轮共享黑板】')
    expect(capturedAiPrompts[1]).toContain('统一使用 UTC ISO-8601 时间戳')
    expect(capturedAiPrompts[1]).toContain(board1!.boardPath)

    // Bounded board context respects maxBytes budget
    const tiny = renderBoundedBoardContext(db, sandbox.getRunDataRoot(), run1Id, 320)
    expect(tiny).toContain('【本轮共享黑板】')
    expect(tiny).toContain(board1!.boardPath)

    // Pin/delete manual update
    const decisionEntry = board1!.entries.find((e) => e.kind === 'decision')!
    const pinnedRes = await control.updateBoardEntry({
      runId: run1Id,
      entryId: decisionEntry.id,
      pinned: true
    })
    expect(pinnedRes.ok).toBe(true)

    // Round 2 in same threadId automatically inherits pinned contract & decision entries
    const created2 = await control.createRun({
      sessionId: 'sess_p5board02',
      threadId: created1.data.snapshot.run.threadId,
      roundIndex: 2,
      title: '黑板协作测试',
      mode: 'dag_workflow',
      nodes: [
        {
          nodeId: 'n1_r2',
          title: '第二轮实现',
          cliId: 'custom',
          customCommandRef: 'mock_board_ai',
          model: 'gpt-6-luna',
          prompt: '继续第二轮',
          workspacePolicy: 'none'
        }
      ],
      edges: []
    })
    expect(created2.ok).toBe(true)
    if (!created2.ok) {
      return
    }
    const board2 = control.getRunBoard(created2.data.snapshot.run.runId)
    expect(board2!.entries.some((e) => e.pinned && e.content.includes('UTC ISO-8601'))).toBe(true)
    expect(board2!.entries.some((e) => e.pinned && e.content.includes('短令牌轮换'))).toBe(true)
    expect(existsSync(board2!.boardPath)).toBe(true)

    db.close()
  })

  it('offloads oversized upstream output to artifacts/ and injects explicit file pointer + handoff metadata', async () => {
    const { db, adapters, control } = await createTestHarness()
    const downstreamPrompts: string[] = []

    adapters.registerCustomAdapter('mock_huge_upstream', {
      supportsReadonly: true,
      supportsStructuredStream: true,
      buildCommand() {
        return {
          command: process.execPath,
          args: ['-e', 'console.log("LONG_LINE_".repeat(900) + "TAIL_END_MARKER")']
        }
      }
    })
    adapters.registerCustomAdapter('mock_downstream_reader', {
      supportsReadonly: true,
      supportsStructuredStream: true,
      buildCommand(req) {
        downstreamPrompts.push(req.promptText)
        return { command: process.execPath, args: ['-e', 'console.log("downstream ok")'] }
      }
    })

    const created = await control.createRun({
      sessionId: 'sess_p5handoff01',
      title: '大产物磁盘交接测试',
      mode: 'dag_workflow',
      nodes: [
        {
          nodeId: 'n1_big',
          title: '大输出节点',
          cliId: 'custom',
          customCommandRef: 'mock_huge_upstream',
          model: 'gpt-6-luna',
          prompt: '生成超长分析',
          workspacePolicy: 'none'
        },
        {
          nodeId: 'n2_small',
          title: '下游消费',
          cliId: 'custom',
          customCommandRef: 'mock_downstream_reader',
          model: 'gpt-6-luna',
          prompt: '消费上游分析',
          workspacePolicy: 'none',
          contextBudgetBytes: 8192
        }
      ],
      edges: [{ edgeId: 'edge_big', from: 'n1_big', to: 'n2_small' }]
    })
    expect(created.ok).toBe(true)
    if (!created.ok) {
      return
    }
    const runId = created.data.snapshot.run.runId
    await control.startRun({ runId, idempotencyKey: 'start_handoff' })
    const done = await waitForRunState(control, runId, ['Completed'])

    const node2 = done.nodes.find((n) => n.nodeId === 'n2_small')!
    expect(node2.handoff?.handoffTruncated).toBe(true)
    expect(node2.handoff!.handoffOriginalBytes).toBeGreaterThan(4096)
    expect(node2.handoff!.handoffArtifactPaths.length).toBeGreaterThan(0)

    const artifactPath = node2.handoff!.handoffArtifactPaths[0]
    expect(existsSync(artifactPath)).toBe(true)
    const fullDiskText = await readFile(artifactPath, 'utf8')
    expect(fullDiskText).toContain('TAIL_END_MARKER')

    expect(downstreamPrompts[0]).toContain('[上文已按预算精简，完整内容已保存至')
    expect(downstreamPrompts[0]).toContain(artifactPath)
    // Prompt strictly stays within configured contextBudgetBytes (8192)
    expect(Buffer.byteLength(downstreamPrompts[0], 'utf8')).toBeLessThanOrEqual(8192)

    const board = control.getRunBoard(runId)
    expect(
      board!.entries.some((e) => e.kind === 'artifact' && e.artifactPath === artifactPath)
    ).toBe(true)

    db.close()
  })

  it('safely deletes a completed thread across rounds, nodes, board entries, and run artifacts dir', async () => {
    const { db, control } = await createTestHarness()
    const r1 = await control.createRun({
      sessionId: 'sess_delthread1',
      title: '可删除历史线程',
      mode: 'dag_workflow',
      nodes: [
        {
          nodeId: 'chat_main',
          title: '单聊',
          cliId: 'shell',
          prompt: 'echo hello',
          workspacePolicy: 'none'
        }
      ]
    })
    expect(r1.ok).toBe(true)
    if (!r1.ok) {
      return
    }
    const runId1 = r1.data.snapshot.run.runId
    await control.appendBoardEntry({ runId: runId1, kind: 'note', content: '待清理纪要' })
    const boardBefore = control.getRunBoard(runId1)
    expect(existsSync(boardBefore!.boardPath)).toBe(true)

    const r2 = await control.createRun({
      sessionId: 'sess_delthread2',
      threadId: runId1,
      roundIndex: 2,
      title: '可删除历史线程',
      mode: 'dag_workflow',
      nodes: [
        {
          nodeId: 'chat_main',
          title: '单聊',
          cliId: 'shell',
          prompt: 'echo round2',
          workspacePolicy: 'none'
        }
      ]
    })
    expect(r2.ok).toBe(true)
    if (!r2.ok) {
      return
    }
    const runId2 = r2.data.snapshot.run.runId

    const del = await control.deleteRun({ runId: runId2, includeThread: true })
    expect(del.ok).toBe(true)
    if (del.ok) {
      expect(del.data.deletedRunIds).toEqual(expect.arrayContaining([runId1, runId2]))
    }
    expect(control.readSnapshot(runId1)).toBeNull()
    expect(control.readSnapshot(runId2)).toBeNull()
    expect(db.listNodes(runId1)).toHaveLength(0)
    expect(db.listBoardEntries(runId1)).toHaveLength(0)
    await vi.waitFor(() => {
      expect(existsSync(boardBefore!.boardPath)).toBe(false)
    })

    db.close()
  })
})
