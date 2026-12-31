import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { FolderWorkspace } from '../../../../../shared/folder-workspaces/folder-workspace-types'
import type { Repo } from '../../../../../shared/repository/repo-types'
import type {
  WorkflowRunSnapshot,
  WorkspacePolicy
} from '../../../../../shared/workflow/workflow-types'
import { folderWorkspaceKey } from '../../../../../shared/workspace/identity/workspace-scope'
import { selectRepoByIdForActiveWorkspace } from '@/store/repos/active-workspace-repository'

export type ResolvedWorkspaceBinding = {
  workspacePolicy: WorkspacePolicy
  workspaceLabel: string
  repoPath: string
  baseRef: string
}

export type ActiveOrcaWorkspaceLookupState = {
  repos: readonly Repo[]
  activeRepoId: string | null
  activeWorktreeId: string | null
  activeWorkspaceExecutionHostId: ExecutionHostId | null
  folderWorkspaces: readonly FolderWorkspace[]
}

export type RecentProjectOption = {
  id: string
  displayName: string
  path: string
  kind: 'git' | 'folder'
  baseRef: string
}

function basenameOfPath(rawPath: string): string {
  const cleaned = rawPath.replace(/[\\/]+$/, '')
  const parts = cleaned.split(/[\\/]/)
  return parts.at(-1) || cleaned
}

/** Resolves Orca main shell's currently active local project/folder workspace. */
export function resolveActiveOrcaWorkspaceBinding(
  state: ActiveOrcaWorkspaceLookupState
): ResolvedWorkspaceBinding | null {
  if (state.activeWorktreeId) {
    const activeFolder = state.folderWorkspaces.find(
      (fw) => folderWorkspaceKey(fw.id) === state.activeWorktreeId
    )
    if (activeFolder && !activeFolder.connectionId && activeFolder.folderPath.trim()) {
      const folderPath = activeFolder.folderPath.trim()
      return {
        workspacePolicy: 'ephemeral_dir',
        workspaceLabel: activeFolder.name.trim() || basenameOfPath(folderPath),
        repoPath: folderPath,
        baseRef: ''
      }
    }
  }
  const activeRepo = selectRepoByIdForActiveWorkspace(state, state.activeRepoId)
  if (activeRepo && !activeRepo.hiddenAt && !activeRepo.connectionId && activeRepo.path.trim()) {
    const repoPath = activeRepo.path.trim()
    const isGit = activeRepo.kind !== 'folder'
    return {
      workspacePolicy: isGit ? 'isolated_worktree' : 'ephemeral_dir',
      workspaceLabel: activeRepo.displayName.trim() || basenameOfPath(repoPath),
      repoPath,
      baseRef: isGit ? activeRepo.worktreeBaseRef?.trim() || 'HEAD' : ''
    }
  }
  return null
}

/** Derives the authoritative top-header project binding for edit vs live/history views. */
export function deriveHeaderWorkspaceBinding(
  viewMode: 'edit' | 'run_live' | 'run_history',
  snapshot: WorkflowRunSnapshot | null,
  editBinding: ResolvedWorkspaceBinding
): ResolvedWorkspaceBinding {
  if (viewMode === 'edit' || !snapshot) {
    return editBinding
  }
  const repoPath = snapshot.run.repoPath?.trim() ?? ''
  if (!repoPath) {
    return { workspacePolicy: 'none', workspaceLabel: '', repoPath: '', baseRef: 'HEAD' }
  }
  const isGit = snapshot.run.spec.nodes.some(
    (n) => n.workspacePolicy === 'isolated_worktree' || n.workspacePolicy === 'readonly_base'
  )
  return {
    workspacePolicy: isGit ? 'isolated_worktree' : 'ephemeral_dir',
    workspaceLabel: basenameOfPath(repoPath),
    repoPath,
    baseRef: snapshot.run.baseRef ?? 'HEAD'
  }
}

/** Auto-detects Git vs ordinary directory using Orca's native `window.api.projects.probeMemberPath`. */
export async function probeDirectoryBinding(
  dirPath: string,
  fallbackBaseRef = 'HEAD'
): Promise<ResolvedWorkspaceBinding> {
  const trimmed = dirPath.trim()
  if (!trimmed) {
    return { workspacePolicy: 'none', workspaceLabel: '', repoPath: '', baseRef: 'HEAD' }
  }
  const probe = window.api?.projects?.probeMemberPath
  if (typeof probe === 'function') {
    try {
      const probed = await probe({ path: trimmed })
      const isGit = probed.kind === 'git'
      return {
        workspacePolicy: isGit ? 'isolated_worktree' : 'ephemeral_dir',
        workspaceLabel: probed.displayName || basenameOfPath(probed.path),
        repoPath: probed.path,
        baseRef: isGit ? fallbackBaseRef : ''
      }
    } catch {
      // Fall through to safe non-Git folder binding when probe fails
    }
  }
  return {
    workspacePolicy: 'ephemeral_dir',
    workspaceLabel: basenameOfPath(trimmed),
    repoPath: trimmed,
    baseRef: ''
  }
}

/** Opens Orca's native OS directory dialog and auto-classifies Git vs ordinary directory. */
export async function pickLocalWorkspaceDirectory(): Promise<ResolvedWorkspaceBinding | null> {
  const pickDir = window.api?.repos?.pickDirectory ?? window.api?.repos?.pickFolder
  if (typeof pickDir !== 'function') {
    return null
  }
  const selected = await pickDir()
  if (!selected) {
    return null
  }
  return await probeDirectoryBinding(selected)
}

/** Loads Orca's native recent repos/folders list via `window.api.repos.list`. */
export async function listOrcaRecentProjects(): Promise<RecentProjectOption[]> {
  const listFn = window.api?.repos?.list
  if (typeof listFn !== 'function') {
    return []
  }
  try {
    const repos = await listFn()
    return repos
      .filter((r) => !r.hiddenAt && Boolean(r.path))
      .map((r) => ({
        id: r.id,
        displayName: r.displayName || basenameOfPath(r.path),
        path: r.path,
        kind: r.kind === 'folder' ? 'folder' : 'git',
        baseRef: r.worktreeBaseRef?.trim() || 'HEAD'
      }))
  } catch {
    return []
  }
}

export const UNBOUND_WORKSPACE_BINDING: ResolvedWorkspaceBinding = {
  workspacePolicy: 'none',
  workspaceLabel: '',
  repoPath: '',
  baseRef: 'HEAD'
}

export function normalizeBlueprintWorkspaceBinding(
  binding: ResolvedWorkspaceBinding | null | undefined
): ResolvedWorkspaceBinding | null {
  if (!binding || binding.workspacePolicy === 'none' || !binding.repoPath.trim()) {
    return null
  }
  const repoPath = binding.repoPath.trim()
  return {
    workspacePolicy: binding.workspacePolicy,
    workspaceLabel: binding.workspaceLabel.trim() || basenameOfPath(repoPath),
    repoPath,
    baseRef: binding.baseRef
  }
}

export function resolveBlueprintWorkspaceBinding(
  blueprint: { workspaceBinding?: ResolvedWorkspaceBinding | null } | null | undefined
): ResolvedWorkspaceBinding {
  return (
    normalizeBlueprintWorkspaceBinding(blueprint?.workspaceBinding) ?? UNBOUND_WORKSPACE_BINDING
  )
}

export function formatWorkspaceChipText(
  policy: WorkspacePolicy,
  label: string,
  repoPath: string
): string {
  if (policy === 'none' || !repoPath.trim()) {
    return '无项目'
  }
  const name = label.trim() || basenameOfPath(repoPath)
  return policy === 'isolated_worktree' || policy === 'readonly_base'
    ? `${name} · Git`
    : `${name} · 目录`
}

const LAST_WORKSPACE_STORAGE_KEY = 'orca.workflow.lastWorkspaceBinding.v1'
const BLUEPRINT_WORKSPACE_STORAGE_KEY = 'orca.workflow.blueprintWorkspaceBinding.v1'

function loadWorkspaceBindingByKey(storageKey: string): ResolvedWorkspaceBinding | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return null
    }
    const raw = window.localStorage.getItem(storageKey)
    if (!raw) {
      return null
    }
    const parsed = JSON.parse(raw) as Partial<ResolvedWorkspaceBinding>
    const repoPath = typeof parsed.repoPath === 'string' ? parsed.repoPath.trim() : ''
    const policy = parsed.workspacePolicy
    if (!repoPath || (policy !== 'isolated_worktree' && policy !== 'ephemeral_dir')) {
      return null
    }
    return {
      workspacePolicy: policy,
      workspaceLabel:
        typeof parsed.workspaceLabel === 'string' && parsed.workspaceLabel.trim()
          ? parsed.workspaceLabel.trim()
          : basenameOfPath(repoPath),
      repoPath,
      baseRef:
        typeof parsed.baseRef === 'string'
          ? parsed.baseRef
          : policy === 'isolated_worktree'
            ? 'HEAD'
            : ''
    }
  } catch {
    return null
  }
}

function saveWorkspaceBindingByKey(storageKey: string, binding: ResolvedWorkspaceBinding): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return
    }
    const repoPath = binding.repoPath.trim()
    if (
      !repoPath ||
      (binding.workspacePolicy !== 'isolated_worktree' &&
        binding.workspacePolicy !== 'ephemeral_dir')
    ) {
      return
    }
    window.localStorage.setItem(
      storageKey,
      JSON.stringify({
        workspacePolicy: binding.workspacePolicy,
        workspaceLabel: binding.workspaceLabel.trim() || basenameOfPath(repoPath),
        repoPath,
        baseRef: binding.baseRef
      })
    )
  } catch {
    // Ignore storage quota or restricted-context failures
  }
}

function clearWorkspaceBindingByKey(storageKey: string): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(storageKey)
    }
  } catch {
    // Ignore storage failures
  }
}

export function loadLastWorkspaceBinding(): ResolvedWorkspaceBinding | null {
  return loadWorkspaceBindingByKey(LAST_WORKSPACE_STORAGE_KEY)
}

export function saveLastWorkspaceBinding(binding: ResolvedWorkspaceBinding): void {
  saveWorkspaceBindingByKey(LAST_WORKSPACE_STORAGE_KEY, binding)
}

export function clearLastWorkspaceBinding(): void {
  clearWorkspaceBindingByKey(LAST_WORKSPACE_STORAGE_KEY)
}

export function loadBlueprintWorkspaceBinding(): ResolvedWorkspaceBinding | null {
  return loadWorkspaceBindingByKey(BLUEPRINT_WORKSPACE_STORAGE_KEY)
}

export function saveBlueprintWorkspaceBinding(binding: ResolvedWorkspaceBinding): void {
  if (binding.workspacePolicy === 'none' || !binding.repoPath.trim()) {
    clearWorkspaceBindingByKey(BLUEPRINT_WORKSPACE_STORAGE_KEY)
    return
  }
  saveWorkspaceBindingByKey(BLUEPRINT_WORKSPACE_STORAGE_KEY, binding)
}

export function clearBlueprintWorkspaceBinding(): void {
  clearWorkspaceBindingByKey(BLUEPRINT_WORKSPACE_STORAGE_KEY)
}
