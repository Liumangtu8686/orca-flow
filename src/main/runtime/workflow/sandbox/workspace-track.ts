import { resolve } from 'node:path'
import type {
  NodeSessionContinuity,
  WorkflowExecutionSpace,
  WorkflowNodeSpec,
  WorkflowRunRecord
} from '../../../../shared/workflow/workflow-types'

export type WorkspaceTrack = 'isolated' | 'direct'

export type TrackNode = {
  nodeKind: string
  readonly?: boolean
  sessionContinuity?: NodeSessionContinuity
  title?: string
  prompt?: string
  command?: string
}

export type TrackStage = {
  nodes: readonly TrackNode[]
}

const DIRECT_GIT_TRACK_SIGNAL_RE =
  /\b(?:git\s+(?:merge|commit|push|tag|rebase|cherry-pick|fetch|pull|checkout|switch|branch|stash)|merge|commit|push|tag|rebase|cherry-pick|upstream|release-flow|release)\b|合并|提交|推送|发版|发布|打标|基建|自举|同步上游|连续工作区|贯通/i

export function isSameDirectoryPath(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  if (!a?.trim() || !b?.trim()) {
    return false
  }
  const normA = resolve(a)
  const normB = resolve(b)
  return process.platform === 'win32'
    ? normA.toLowerCase() === normB.toLowerCase()
    : normA === normB
}

function isWritableTrackNode(node: { nodeKind: string; readonly?: boolean }): boolean {
  return node.nodeKind !== 'human_gate' && node.readonly !== true
}

export function hasParallelWriters(stages: readonly TrackStage[]): boolean {
  return stages.some((stage) => stage.nodes.filter((node) => isWritableTrackNode(node)).length > 1)
}

/** True when a serial Git track benefits from a single shared working tree / MERGE_HEAD / commit history. */
export function isSerialGitDirectTrack(args: {
  stages: readonly TrackStage[]
  blueprintTitle?: string
  blueprintDescription?: string
}): boolean {
  if (hasParallelWriters(args.stages)) {
    return false
  }
  if (
    args.stages.some((stage) =>
      stage.nodes.some((node) => node.sessionContinuity === 'continue_track')
    )
  ) {
    return true
  }
  const texts: string[] = []
  if (args.blueprintTitle) {
    texts.push(args.blueprintTitle)
  }
  if (args.blueprintDescription) {
    texts.push(args.blueprintDescription)
  }
  for (const stage of args.stages) {
    for (const node of stage.nodes) {
      if (node.title) {
        texts.push(node.title)
      }
      if (node.prompt) {
        texts.push(node.prompt)
      }
      if (node.command) {
        texts.push(node.command)
      }
    }
  }
  return texts.some((text) => DIRECT_GIT_TRACK_SIGNAL_RE.test(text))
}

/**
 * Resolves execution track (`direct` vs `isolated`):
 * - Explicit `direct_repo` / `isolated_copy` is respected directly.
 * - `auto` routes parallel-writer stages to `isolated`; routes serial Git continuous/merge/commit/push/tag/release
 *   tracks to `direct` (sharing repoPath, staging area, MERGE_HEAD and commits); preserves non-Git rules.
 */
export function selectWorkspaceTrack(args: {
  git: boolean
  executionSpace?: WorkflowExecutionSpace
  stages: readonly TrackStage[]
  blueprintTitle?: string
  blueprintDescription?: string
}): WorkspaceTrack {
  if (args.executionSpace === 'isolated_copy') {
    return 'isolated'
  }
  if (args.executionSpace === 'direct_repo') {
    return 'direct'
  }
  if (hasParallelWriters(args.stages)) {
    return 'isolated'
  }
  if (args.git) {
    return isSerialGitDirectTrack(args) ? 'direct' : 'isolated'
  }
  if (args.stages.some((stage) => stage.nodes.some((node) => node.nodeKind === 'human_gate'))) {
    return 'isolated'
  }
  return 'direct'
}

function buildStagesFromDagSpec(run: WorkflowRunRecord): TrackStage[] {
  const depthByNode = new Map<string, number>()
  const incoming = new Map<string, string[]>()
  for (const node of run.spec.nodes) {
    incoming.set(node.nodeId, [])
  }
  for (const edge of run.spec.edges) {
    incoming.get(edge.to)?.push(edge.from)
  }
  const visit = (nodeId: string, seen: Set<string>): number => {
    const cached = depthByNode.get(nodeId)
    if (cached !== undefined) {
      return cached
    }
    if (seen.has(nodeId)) {
      return 0
    }
    seen.add(nodeId)
    const parents = incoming.get(nodeId) ?? []
    const depth = parents.length === 0 ? 0 : Math.max(...parents.map((p) => visit(p, seen) + 1))
    depthByNode.set(nodeId, depth)
    return depth
  }
  const byDepth = new Map<number, TrackNode[]>()
  for (const node of run.spec.nodes) {
    const d = visit(node.nodeId, new Set())
    const bucket = byDepth.get(d) ?? []
    bucket.push({
      nodeKind: node.cliId === 'shell' ? 'shell' : 'ai',
      readonly: node.workspacePolicy === 'readonly_base' || node.workspacePolicy === 'none',
      sessionContinuity: node.sessionContinuity,
      title: node.title,
      prompt: node.cliId === 'shell' ? undefined : node.prompt,
      command: node.cliId === 'shell' ? node.prompt : undefined
    })
    byDepth.set(d, bucket)
  }
  return [...byDepth.entries()].sort(([a], [b]) => a - b).map(([, nodes]) => ({ nodes }))
}

export function isDirectRepoRun(run: WorkflowRunRecord): boolean {
  if (!run.repoPath?.trim()) {
    return false
  }
  if (run.blueprintState?.workspaceTrack === 'direct') {
    return true
  }
  if (run.blueprintState?.workspaceTrack === 'isolated') {
    return false
  }
  if (run.spec.executionSpace === 'direct_repo') {
    return true
  }
  if (run.spec.executionSpace === 'isolated_copy') {
    return false
  }
  if (run.spec.executionSpace === 'auto') {
    return (
      selectWorkspaceTrack({
        git: Boolean(run.baseCommitSha),
        executionSpace: 'auto',
        stages: buildStagesFromDagSpec(run),
        blueprintTitle: run.title
      }) === 'direct'
    )
  }
  return false
}

export function isWritableNodeSpec(run: WorkflowRunRecord, spec: WorkflowNodeSpec): boolean {
  if (spec.workspacePolicy === 'readonly_base' || spec.workspacePolicy === 'none') {
    return false
  }
  const bpNode = run.blueprintState?.blueprint.stages
    .flatMap((stage) => stage.nodes)
    .find((node) => node.nodeId === spec.nodeId)
  if (bpNode) {
    if (bpNode.nodeKind === 'human_gate') {
      return false
    }
    if (bpNode.nodeKind === 'ai' && bpNode.readonly) {
      return false
    }
  }
  return true
}

export function hasActiveDirectRepoWriter(
  run: WorkflowRunRecord,
  nodes: readonly { nodeId: string; status: string }[],
  hasActiveExec: (nodeId: string) => boolean
): boolean {
  return nodes.some((n) => {
    if (n.status !== 'Running' && !hasActiveExec(n.nodeId)) {
      return false
    }
    const nSpec = run.spec.nodes.find((s) => s.nodeId === n.nodeId)
    return Boolean(nSpec && isWritableNodeSpec(run, nSpec))
  })
}
