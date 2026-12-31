// orca-flow-sync-ops:publish-tag
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

process.chdir(path.resolve(import.meta.dirname, '..', '..'))

function log(message) {
  process.stderr.write(`[publish-tag] ${message}\n`)
}

const GIT_TIMEOUT_MS = 10 * 60 * 1000

function git(args, input, extraEnv = {}) {
  return spawnSync('git', args, {
    shell: false,
    encoding: 'utf8',
    input,
    maxBuffer: 32 * 1024 * 1024,
    timeout: GIT_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extraEnv }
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

function gitOk(args, input, extraEnv = {}) {
  const result = git(args, input, extraEnv)
  if (result.error || result.status !== 0) {
    fail(result.status || 1, result)
  }
  return result.stdout.trim()
}

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

function readJson(name) {
  const file = path.join(homedir(), '.cache', 'orca-flow-sync', name)
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    process.stderr.write(`${name} is missing or invalid\n`)
    process.exit(2)
  }
}

function rejectsStablyOrcaPushUrl(url) {
  return /(?:github\.com[:/])stablyai\/orca(?:\.git)?\/?$/i.test(url.trim())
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

function mergeMessage() {
  const short = gitOk(['rev-parse', '--short', 'upstream/main'])
  const subjectsResult = git(['log', '--reverse', '--format=%s', 'HEAD..MERGE_HEAD'])
  if (subjectsResult.error || subjectsResult.status !== 0) {
    fail(subjectsResult.status || 1, subjectsResult)
  }
  const subjects = subjectsResult.stdout.split(/\r?\n/).filter(Boolean)
  return `merge(orchestrator): sync upstream/main ${short}\n\n${subjects.join('\n')}\n`
}

function utcTag() {
  const now = new Date()
  const year = now.getUTCFullYear()
  const month = String(now.getUTCMonth() + 1).padStart(2, '0')
  const day = String(now.getUTCDate()).padStart(2, '0')
  return `flow-${year}${month}${day}`
}

function remoteCommit(ref) {
  const result = git(['ls-remote', 'origin', ref])
  if (result.error || result.status !== 0) {
    fail(result.status || 1, result)
  }
  const line = result.stdout.split(/\r?\n/).find((entry) => entry.endsWith(`\t${ref}`))
  return line ? line.split('\t')[0] : ''
}

const gates = readJson('gates.json')
const preview = readJson('preview.json')
const upstream = gitOk(['rev-parse', 'upstream/main'])
if (gates.status !== 'pass' || preview.status !== 'launched' || gates.upstream !== upstream) {
  process.stderr.write('gates or preview do not match upstream/main\n')
  process.exit(2)
}
log(`gates and preview ok for upstream ${upstream}`)

const origin = gitOk(['remote', 'get-url', 'origin'])
if (rejectsStablyOrcaPushUrl(origin)) {
  process.stderr.write('refusing to push origin when it points at stablyai/orca\n')
  process.exit(2)
}

let message = ''
if (hasMergeHead()) {
  const conflicts = unmergedFiles()
  if (conflicts.length > 0) {
    process.stderr.write(`unresolved conflicts:\n${conflicts.join('\n')}\n`)
    process.exit(3)
  }
  message = mergeMessage()
  log('committing merge (HUSKY=0 skips lint-staged on the upstream merge set)')
  const committed = git(['commit', '-F', '-'], message, { HUSKY: '0' })
  if (committed.error || committed.status !== 0) {
    fail(committed.status || 1, committed)
  }
} else if (!(upstreamIsAncestor() && !worktreeDirty())) {
  process.stderr.write('upstream/main is not merged or the worktree is dirty\n')
  process.exit(2)
} else {
  log('merge commit already present, skipping git commit')
  message = `${gitOk(['log', '-1', '--format=%B'])}\n`
}

const head = gitOk(['rev-parse', 'HEAD'])
const tag = utcTag()
const localTag = git(['rev-parse', '-q', '--verify', `refs/tags/${tag}^{commit}`])
if (localTag.error) {
  fail(1, localTag)
}
if (localTag.status === 0) {
  if (localTag.stdout.trim() !== head) {
    process.stderr.write(`${tag} already points at another commit\n`)
    process.exit(4)
  }
  log(`tag ${tag} already points at ${head}, checking remote state`)
  const remoteBranch = remoteCommit('refs/heads/orchestrator/main')
  const remoteTag = remoteCommit(`refs/tags/${tag}^{}`)
  if (remoteBranch === head && remoteTag === head) {
    emit({ status: 'skip', reason: 'tag-exists', tag })
    process.exit(0)
  }
}

log(`pushing origin/orchestrator/main at ${head}`)
const pushedBranch = git(['push', 'origin', 'orchestrator/main'])
if (pushedBranch.error || pushedBranch.status !== 0) {
  fail(pushedBranch.status || 1, pushedBranch)
}

if (localTag.status !== 0) {
  log(`creating tag ${tag}`)
  const created = git(['tag', '-a', tag, '-F', '-'], message)
  if (created.error || created.status !== 0) {
    fail(created.status || 1, created)
  }
}

log(`pushing tag ${tag}`)
const pushedTag = git(['push', 'origin', `refs/tags/${tag}`])
if (pushedTag.error || pushedTag.status !== 0) {
  fail(pushedTag.status || 1, pushedTag)
}

emit({ status: 'pushed', branch: 'orchestrator/main', tag, remote: 'origin' })
