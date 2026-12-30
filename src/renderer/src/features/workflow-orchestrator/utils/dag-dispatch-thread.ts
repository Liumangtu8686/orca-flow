import type { WorkflowRunSnapshot } from '../../../../../shared/workflow/workflow-types'
import type { OrchestratorSnapshotBundle } from '../store/orchestrator-types'

export function threadBundlesForSnapshot(
  snapshot: WorkflowRunSnapshot,
  snapshotsByRunId: Record<string, OrchestratorSnapshotBundle>
): OrchestratorSnapshotBundle[] {
  const threadId = snapshot.run.threadId || snapshot.run.runId
  const matching = Object.values(snapshotsByRunId).filter(
    (bundle) => (bundle.snapshot.run.threadId || bundle.snapshot.run.runId) === threadId
  )
  if (!matching.some((bundle) => bundle.snapshot.run.runId === snapshot.run.runId)) {
    matching.push({
      snapshot,
      lastSeq: snapshot.latestSeq,
      liveLogsByNode: {},
      activities: []
    })
  }
  return matching.sort((left, right) =>
    left.snapshot.run.roundIndex !== right.snapshot.run.roundIndex
      ? left.snapshot.run.roundIndex - right.snapshot.run.roundIndex
      : left.snapshot.run.createdAt.localeCompare(right.snapshot.run.createdAt)
  )
}

export function previousRoundSummaryFor(
  snapshot: WorkflowRunSnapshot,
  summaryForNode: (nodeId: string) => string | undefined
): string | null {
  for (const node of [...snapshot.run.spec.nodes].toReversed()) {
    const text = summaryForNode(node.nodeId)?.trim()
    if (text) {
      return `${node.title}: ${text}`
    }
  }
  return null
}
