// orca-flow-sync-ops:fetch-and-merge
import { spawnSync } from 'node:child_process'
import path from 'node:path'

process.chdir(path.resolve(import.meta.dirname, '..', '..'))

function git(args) {
  return spawnSync('git', args, {
    shell: false,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024
  })
}

function fail(code, result) {
  if (result?.stderr) {
    process.stderr.write(result.stderr)
  }
  if (result?.stdout) {
    process.stderr.write(result.stdout)
  }
  if (result?.error) {
    process.stderr.write(`${result.error.message}\n`)
  }
  process.exit(code)
}

function requireGit(args) {
  const result = git(args)
  if (result.error || result.status !== 0) {
    fail(result.status || 1, result)
  }
  return result.stdout.trim()
}

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

function hasMergeHead() {
  const result = git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'])
  if (result.error) {
    fail(1, result)
  }
  return result.status === 0 && result.stdout.trim().length > 0
}

function unmergedFiles() {
  const result = git(['diff', '--name-only', '--diff-filter=U'])
  if (result.error || result.status !== 0) {
    fail(result.status || 1, result)
  }
  return result.stdout.split(/\r?\n/).filter(Boolean)
}

function worktreeDirty() {
  const result = git(['status', '--porcelain'])
  if (result.error || result.status !== 0) {
    fail(result.status || 1, result)
  }
  return result.stdout.trim().length > 0
}

function upstreamIsAncestor() {
  const result = git(['merge-base', '--is-ancestor', 'upstream/main', 'HEAD'])
  if (result.error) {
    fail(1, result)
  }
  if (result.status === 0) {
    return true
  }
  if (result.status === 1) {
    return false
  }
  fail(result.status || 1, result)
  return false
}

function collectCommits() {
  const result = git(['log', '--reverse', '--format=%H%x09%s', 'HEAD..upstream/main'])
  if (result.error || result.status !== 0) {
    fail(result.status || 1, result)
  }
  return result.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf('\t')
      return { sha: line.slice(0, tab), subject: line.slice(tab + 1) }
    })
}

const fetched = git(['fetch', 'upstream', 'main'])
if (fetched.error || fetched.status !== 0) {
  fail(fetched.status || 1, fetched)
}

const head = requireGit(['rev-parse', 'HEAD'])
const upstream = requireGit(['rev-parse', 'upstream/main'])

if (hasMergeHead()) {
  const conflicts = unmergedFiles()
  if (conflicts.length > 0) {
    process.stderr.write(`unresolved conflicts:\n${conflicts.join('\n')}\n`)
    emit({
      status: 'conflict',
      head,
      upstream,
      commits: collectCommits(),
      conflicts,
      resumed: true
    })
    process.exit(0)
  }
  emit({ status: 'merged', head, upstream, commits: collectCommits(), resumed: true })
  process.exit(0)
}

if (upstreamIsAncestor() && !worktreeDirty()) {
  emit({ status: 'skip', reason: 'up-to-date', head, upstream })
  process.exit(0)
}

if (worktreeDirty()) {
  process.stderr.write('working tree is dirty\n')
  process.exit(2)
}

const commits = collectCommits()
const merged = git(['merge', '--no-ff', '--no-commit', 'upstream/main'])
if (merged.error || merged.status !== 0) {
  const conflicts = unmergedFiles()
  const text = `${merged.stdout || ''}\n${merged.stderr || ''}`
  if (conflicts.length > 0 || text.includes('CONFLICT')) {
    process.stderr.write(text)
    emit({
      status: 'conflict',
      head: requireGit(['rev-parse', 'HEAD']),
      upstream,
      commits,
      conflicts
    })
    process.exit(0)
  }
  fail(merged.status || 1, merged)
}

emit({
  status: 'merged',
  head: requireGit(['rev-parse', 'HEAD']),
  upstream: requireGit(['rev-parse', 'upstream/main']),
  commits
})
