// orca-flow-sync-ops:run-gates
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

process.chdir(path.resolve(import.meta.dirname, '..', '..'))

const SUBPROCESS_MAX_BUFFER = 32 * 1024 * 1024
const sourceExts = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'])

function spawnCommand(command, args) {
  const result = spawnSync(command, args, {
    shell: false,
    encoding: 'utf8',
    maxBuffer: SUBPROCESS_MAX_BUFFER
  })
  if (result.error?.code === 'ENOENT' && command === 'pnpm') {
    return spawnSync('pnpm.cmd', args, {
      shell: false,
      encoding: 'utf8',
      maxBuffer: SUBPROCESS_MAX_BUFFER
    })
  }
  return result
}

function run(command, args) {
  const result = spawnCommand(command, args)
  if (result.stdout) {
    process.stderr.write(result.stdout)
  }
  if (result.stderr) {
    process.stderr.write(result.stderr)
  }
  if (result.error) {
    process.stderr.write(`${result.error.message}\n`)
    return 1
  }
  return result.status ?? 1
}

function runLine(line, extraArgs = []) {
  const [command, ...args] = line.split(' ')
  return run(command, [...args, ...extraArgs])
}

function gitLines(args) {
  const result = spawnSync('git', args, {
    shell: false,
    encoding: 'utf8',
    maxBuffer: SUBPROCESS_MAX_BUFFER
  })
  if (result.error || result.status !== 0) {
    if (result.stderr) {
      process.stderr.write(result.stderr)
    }
    if (result.error) {
      process.stderr.write(`${result.error.message}\n`)
    }
    process.exit(result.status || 1)
  }
  return result.stdout.split(/\r?\n/).filter(Boolean)
}

function pack(files, maxChars) {
  const batches = []
  let current = []
  let length = 0
  for (const file of files) {
    if (current.length > 0 && length + file.length + 1 > maxChars) {
      batches.push(current)
      current = []
      length = 0
    }
    current.push(file)
    length += file.length + 1
  }
  if (current.length > 0) {
    batches.push(current)
  }
  return batches
}

function lint(files) {
  if (files.length === 0) {
    return
  }
  const command = 'pnpm exec oxlint --threads=2 --deny-warnings'
  const runBatch = (batch) => {
    if (runLine(command, batch) !== 0) {
      process.exit(1)
    }
  }
  if (files.join(' ').length <= 6000) {
    runBatch(files)
    return
  }
  const byDir = new Map()
  for (const file of files) {
    const dir = path.dirname(file)
    const list = byDir.get(dir) ?? []
    list.push(file)
    byDir.set(dir, list)
  }
  for (const list of byDir.values()) {
    for (const batch of pack(list, 6000)) {
      runBatch(batch)
    }
  }
}

const modulesManifest = 'node_modules/.modules.yaml'
const lockfile = 'pnpm-lock.yaml'

function needsDependencyInstall() {
  if (!existsSync(modulesManifest)) {
    return true
  }
  if (!existsSync(lockfile)) {
    return false
  }
  return statSync(lockfile).mtimeMs > statSync(modulesManifest).mtimeMs
}

if (needsDependencyInstall() && runLine('pnpm install --frozen-lockfile') !== 0) {
  process.exit(1)
}

const gates = [
  'pnpm tc:node',
  'pnpm tc:web',
  'pnpm test src/main/runtime/workflow -- --maxWorkers=2'
]
for (const gate of gates) {
  if (runLine(gate) !== 0) {
    process.exit(1)
  }
}

function gitOptional(args) {
  const result = spawnSync('git', args, {
    shell: false,
    encoding: 'utf8',
    maxBuffer: SUBPROCESS_MAX_BUFFER
  })
  if (result.error || result.status !== 0) {
    return ''
  }
  return result.stdout.trim()
}

function resolveStateDir() {
  return (
    gitOptional(['rev-parse', '--git-path', 'orca-flow-sync']) ||
    path.join('.git', 'orca-flow-sync')
  )
}

const upstream = gitOptional(['rev-parse', '-q', '--verify', 'refs/remotes/upstream/main'])
const diffBase =
  upstream ||
  gitOptional(['rev-parse', '-q', '--verify', 'refs/remotes/origin/orchestrator/main']) ||
  'HEAD'

const changed = new Set([
  ...gitLines(['diff', '--name-only', diffBase, '--', 'scripts/release-flow']),
  ...gitLines(['ls-files', '--others', '--exclude-standard', '--', 'scripts/release-flow'])
])
lint([...changed].filter((file) => sourceExts.has(path.extname(file))))

const head = gitLines(['rev-parse', 'HEAD'])[0]
const payload = { status: 'pass', upstream, head }
const stateDir = resolveStateDir()
mkdirSync(stateDir, { recursive: true })
writeFileSync(path.join(stateDir, 'gates.json'), `${JSON.stringify(payload)}\n`)
process.stdout.write(`${JSON.stringify(payload)}\n`)
