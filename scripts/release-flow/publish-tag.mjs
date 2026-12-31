// orca-flow-sync-ops:publish-tag
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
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

function resolveStateDir() {
  const result = git(['rev-parse', '--git-path', 'orca-flow-sync'])
  if (!result.error && result.status === 0 && result.stdout.trim()) {
    return result.stdout.trim()
  }
  return path.join('.git', 'orca-flow-sync')
}

function optionalRef(ref) {
  const result = git(['rev-parse', '-q', '--verify', ref])
  if (result.error || result.status !== 0) {
    return ''
  }
  return result.stdout.trim()
}

const stateDir = resolveStateDir()

function readJson(name) {
  const file = path.join(stateDir, name)
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    process.stderr.write(`${file} is missing or invalid\n`)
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

function isSameDayTag(name, baseTag) {
  if (name === baseTag) {
    return true
  }
  if (!name.startsWith(`${baseTag}.`)) {
    return false
  }
  return /^\d+$/.test(name.slice(baseTag.length + 1))
}

function listLocalDayTags(baseTag) {
  const result = git([
    'for-each-ref',
    '--format=%(refname:short)\t%(*objectname)\t%(objectname)',
    `refs/tags/${baseTag}*`
  ])
  if (result.error || result.status !== 0) {
    fail(result.status || 1, result)
  }
  const map = new Map()
  for (const line of result.stdout.split(/\r?\n/).filter(Boolean)) {
    const [name, peeled, obj] = line.split('\t')
    if (name && isSameDayTag(name, baseTag)) {
      map.set(name, peeled || obj || '')
    }
  }
  return map
}

function listRemoteDayTags(baseTag) {
  const result = git(['ls-remote', '--tags', 'origin', `refs/tags/${baseTag}*`])
  if (result.error || result.status !== 0) {
    fail(result.status || 1, result)
  }
  const direct = new Map()
  const peeled = new Map()
  for (const line of result.stdout.split(/\r?\n/).filter(Boolean)) {
    const [sha, ref] = line.split('\t')
    if (!sha || !ref?.startsWith('refs/tags/')) {
      continue
    }
    const rawName = ref.slice('refs/tags/'.length)
    if (rawName.endsWith('^{}')) {
      const name = rawName.slice(0, -3)
      if (isSameDayTag(name, baseTag)) {
        peeled.set(name, sha)
      }
    } else if (isSameDayTag(rawName, baseTag)) {
      direct.set(rawName, sha)
    }
  }
  const map = new Map()
  for (const [name, sha] of direct) {
    map.set(name, peeled.get(name) || sha)
  }
  for (const [name, sha] of peeled) {
    if (!map.has(name)) {
      map.set(name, sha)
    }
  }
  return map
}

function resolveDayTag(baseTag, head) {
  const localTags = listLocalDayTags(baseTag)
  const remoteTags = listRemoteDayTags(baseTag)
  const allNames = [...new Set([...localTags.keys(), ...remoteTags.keys()])]

  for (const name of allNames) {
    const localSha = localTags.get(name) || ''
    const remoteSha = remoteTags.get(name) || ''
    if (remoteSha === head && (!localSha || localSha === head)) {
      return { tag: name, hasLocalTag: localSha === head, hasRemoteTag: true }
    }
    if (localSha === head && !remoteSha) {
      return { tag: name, hasLocalTag: true, hasRemoteTag: false }
    }
  }

  const existing = new Set(allNames)
  if (!existing.has(baseTag)) {
    return { tag: baseTag, hasLocalTag: false, hasRemoteTag: false }
  }
  let suffix = 1
  while (existing.has(`${baseTag}.${suffix}`)) {
    suffix += 1
  }
  return { tag: `${baseTag}.${suffix}`, hasLocalTag: false, hasRemoteTag: false }
}

const gates = readJson('gates.json')
const preview = readJson('preview.json')
const upstream = optionalRef('refs/remotes/upstream/main')
const currentHead = gitOk(['rev-parse', 'HEAD'])
const gatesMatch = upstream ? gates.upstream === upstream : gates.head === currentHead
if (gates.status !== 'pass' || preview.status !== 'launched' || !gatesMatch) {
  process.stderr.write(
    upstream
      ? `gates or preview do not match upstream/main (${upstream}) in ${stateDir}\n`
      : `gates or preview do not match HEAD (${currentHead}) in ${stateDir}\n`
  )
  process.exit(2)
}
log(
  `gates and preview ok in ${stateDir}${upstream ? ` for upstream ${upstream}` : ` for HEAD ${currentHead}`}`
)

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
} else if (worktreeDirty() || (upstream && !upstreamIsAncestor())) {
  process.stderr.write('upstream/main is not merged or the worktree is dirty\n')
  process.exit(2)
} else {
  log('working tree clean, skipping git commit')
  message = `${gitOk(['log', '-1', '--format=%B'])}\n`
}

const head = gitOk(['rev-parse', 'HEAD'])
const baseTag = utcTag()
const { tag, hasLocalTag, hasRemoteTag } = resolveDayTag(baseTag, head)
if (hasRemoteTag) {
  log(`tag ${tag} already points at ${head} on origin, checking remote branch`)
  const remoteBranch = remoteCommit('refs/heads/orchestrator/main')
  if (remoteBranch === head) {
    emit({ status: 'skip', reason: 'tag-exists', tag })
    process.exit(0)
  }
}

log(`pushing HEAD to origin/orchestrator/main at ${head}`)
const pushedBranch = git(['push', 'origin', 'HEAD:refs/heads/orchestrator/main'])
if (pushedBranch.error || pushedBranch.status !== 0) {
  fail(pushedBranch.status || 1, pushedBranch)
}

if (!hasLocalTag) {
  log(`creating tag ${tag}`)
  const created = git(['tag', '-a', tag, '-F', '-'], message)
  if (created.error || created.status !== 0) {
    fail(created.status || 1, created)
  }
}

if (!hasRemoteTag) {
  log(`pushing tag ${tag}`)
  const pushedTag = git(['push', 'origin', `refs/tags/${tag}`])
  if (pushedTag.error || pushedTag.status !== 0) {
    fail(pushedTag.status || 1, pushedTag)
  }
}

emit({ status: 'pushed', branch: 'orchestrator/main', tag, remote: 'origin' })
