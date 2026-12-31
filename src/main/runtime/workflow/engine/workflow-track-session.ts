import type {
  NodeRuntimeRecord,
  WorkflowNodeSpec,
  WorkflowRunRecord
} from '../../../../shared/workflow/workflow-types'
import { getIncomingEdges, getTransitiveDescendants } from './workflow-graph-helpers'

function collectAncestorIds(run: WorkflowRunRecord, targetNodeId: string): Set<string> {
  const visited = new Set<string>()
  const queue = getIncomingEdges(run.spec.edges, targetNodeId).map((edge) => edge.from)
  while (queue.length > 0) {
    const cur = queue.shift()!
    if (visited.has(cur)) {
      continue
    }
    visited.add(cur)
    for (const edge of getIncomingEdges(run.spec.edges, cur)) {
      if (!visited.has(edge.from)) {
        queue.push(edge.from)
      }
    }
  }
  return visited
}

function computeTopologicalDepths(run: WorkflowRunRecord): Map<string, number> {
  const depthByNode = new Map<string, number>()
  const incoming = new Map<string, string[]>()
  for (const node of run.spec.nodes) {
    incoming.set(node.nodeId, [])
  }
  for (const edge of run.spec.edges) {
    incoming.get(edge.to)?.push(edge.from)
  }
  const visit = (nodeId: string, stack: Set<string>): number => {
    const cached = depthByNode.get(nodeId)
    if (cached !== undefined) {
      return cached
    }
    if (stack.has(nodeId)) {
      return 0
    }
    stack.add(nodeId)
    const parents = incoming.get(nodeId) ?? []
    const depth = parents.length === 0 ? 0 : Math.max(...parents.map((p) => visit(p, stack) + 1))
    depthByNode.set(nodeId, depth)
    return depth
  }
  for (const node of run.spec.nodes) {
    visit(node.nodeId, new Set())
  }
  return depthByNode
}

/**
 * Resolves the upstream track nativeSessionId for a `continue_track` AI node:
 * - Only inherits from settled/completed ancestors using the exact same `cliId`.
 * - Later `fresh` nodes (e.g. independent blind reviewers or parallel comparisons) never overwrite
 *   the established main track session.
 */
export function resolveTrackNativeSessionId(
  run: WorkflowRunRecord,
  spec: WorkflowNodeSpec,
  nodes: readonly NodeRuntimeRecord[]
): string | null {
  if (spec.cliId === 'shell' || spec.sessionContinuity !== 'continue_track') {
    return null
  }
  const ancestorIds = collectAncestorIds(run, spec.nodeId)
  if (ancestorIds.size === 0) {
    return null
  }

  const stageIndexByNode = new Map<string, number>()
  const sameCliCountByStage = new Map<number, number>()
  if (run.blueprintState) {
    run.blueprintState.blueprint.stages.forEach((stage, idx) => {
      let sameCliCount = 0
      for (const n of stage.nodes) {
        stageIndexByNode.set(n.nodeId, idx)
        if (n.nodeKind === 'ai' && n.cliId === spec.cliId) {
          sameCliCount += 1
        }
      }
      sameCliCountByStage.set(idx, sameCliCount)
    })
  }
  const depths = stageIndexByNode.size > 0 ? stageIndexByNode : computeTopologicalDepths(run)
  const specById = new Map(run.spec.nodes.map((n) => [n.nodeId, n]))
  const sameCliCountByDepth = new Map<number, number>()
  if (stageIndexByNode.size === 0) {
    for (const n of run.spec.nodes) {
      if (n.cliId === spec.cliId) {
        const d = depths.get(n.nodeId) ?? 0
        sameCliCountByDepth.set(d, (sameCliCountByDepth.get(d) ?? 0) + 1)
      }
    }
  }

  const candidates = nodes
    .filter((node) => {
      if (!ancestorIds.has(node.nodeId)) {
        return false
      }
      if (node.status !== 'Done' || !node.nativeSessionId?.trim()) {
        return false
      }
      return specById.get(node.nodeId)?.cliId === spec.cliId
    })
    .sort((a, b) => {
      const da = depths.get(a.nodeId) ?? 0
      const db = depths.get(b.nodeId) ?? 0
      if (da !== db) {
        return da - db
      }
      return (a.finishedAt ?? '').localeCompare(b.finishedAt ?? '')
    })

  let trackSessionId: string | null = null
  for (const anc of candidates) {
    const ancSpec = specById.get(anc.nodeId)
    const sid = anc.nativeSessionId?.trim()
    if (!ancSpec || !sid) {
      continue
    }
    if (ancSpec.sessionContinuity === 'continue_track') {
      trackSessionId = sid
      continue
    }
    // Only an unambiguous single-AI seed stage can anchor the main track session; later `fresh`
    // nodes (blind reviews / comparisons) run cleanly without polluting track memory.
    const d = depths.get(anc.nodeId) ?? 0
    const parallelSameCli =
      stageIndexByNode.size > 0
        ? (sameCliCountByStage.get(d) ?? 1)
        : (sameCliCountByDepth.get(d) ?? 1)
    if (trackSessionId === null && parallelSameCli <= 1) {
      trackSessionId = sid
    }
  }
  return trackSessionId
}

/** True when this node's CLI session should be persisted for track continuity or rework rollback. */
export function shouldPersistTrackSession(run: WorkflowRunRecord, spec: WorkflowNodeSpec): boolean {
  if (spec.cliId === 'shell') {
    return false
  }
  if (spec.sessionContinuity === 'continue_track') {
    return true
  }
  if (run.blueprintState && spec.workspacePolicy !== 'readonly_base' && spec.role !== 'reviewer') {
    return true
  }
  const descendants = getTransitiveDescendants(run.spec.edges, spec.nodeId)
  if (descendants.length === 0) {
    return false
  }
  const specById = new Map(run.spec.nodes.map((n) => [n.nodeId, n]))
  return descendants.some((descId) => {
    const desc = specById.get(descId)
    return Boolean(desc && desc.cliId === spec.cliId && desc.sessionContinuity === 'continue_track')
  })
}
