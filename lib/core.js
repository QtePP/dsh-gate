/**
 * Pure gate logic: gate state, evidence records, staleness, verdicts, and the
 * on-disk ledger. No DSH imports here on purpose — every rule in this file is
 * testable with plain `node --test`.
 *
 * The one invariant the whole plugin exists for: an obligation is satisfied
 * only by evidence this process produced itself (a command it ran, a hash it
 * computed), and only while that evidence still describes the workspace.
 * A model's claim is recorded as `weak` and never closes a gate.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const LEDGER_SCHEMA = 1
export const DEFAULT_LEDGER_DIR = '.dsh-gate'
export const GATE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
export const SKIP_DIRS = new Set(['.git', 'node_modules', '.build', '.dsh-gate', 'dist', 'oh_modules', '.cache', '.hvigor'])
export const MAX_WALK_FILES = 3000

/** @param {string|Buffer} input */
export function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex')
}

export function nowIso() {
  return new Date().toISOString()
}

/** Compose a short unique id the model can reference later. */
export function newGateId(now = Date.now()) {
  const stamp = new Date(now).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  const rand = Math.random().toString(36).slice(2, 6)
  return `g${stamp}-${rand}`
}

/** @param {unknown} id */
export function assertGateId(id) {
  if (typeof id !== 'string' || !GATE_ID_RE.test(id)) {
    throw new Error('gate id must match ^[a-z0-9][a-z0-9-]{0,63}$')
  }
  return id
}

/** @param {string} dir @param {string} ledgerDir */
export function gateDir(dir, ledgerDir = DEFAULT_LEDGER_DIR) {
  return path.join(dir, ledgerDir)
}

/** @param {string} dir @param {string} ledgerDir */
export function gatesDir(dir, ledgerDir = DEFAULT_LEDGER_DIR) {
  return path.join(gateDir(dir, ledgerDir), 'gates')
}

/** @param {string} dir @param {string} id @param {string} ledgerDir */
export function gateStatePath(dir, id, ledgerDir = DEFAULT_LEDGER_DIR) {
  return path.join(gatesDir(dir, ledgerDir), `${assertGateId(id)}.json`)
}

/** @param {string} dir @param {string} ledgerDir */
export function ledgerPath(dir, ledgerDir = DEFAULT_LEDGER_DIR) {
  return path.join(gateDir(dir, ledgerDir), 'ledger.jsonl')
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

/** @param {string} file */
export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** @param {string} file @param {unknown} value */
export function writeJsonAtomic(file, value) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
}

/** @param {string} dir @param {string} id @param {string} ledgerDir */
export function readGate(dir, id, ledgerDir = DEFAULT_LEDGER_DIR) {
  const gate = readJson(gateStatePath(dir, id, ledgerDir))
  return gate && gate.v === LEDGER_SCHEMA ? gate : null
}

/** @param {string} dir @param {string} ledgerDir */
export function listGates(dir, ledgerDir = DEFAULT_LEDGER_DIR) {
  const base = gatesDir(dir, ledgerDir)
  if (!fs.existsSync(base)) return []
  return fs
    .readdirSync(base)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readJson(path.join(base, name)))
    .filter((gate) => gate && gate.v === LEDGER_SCHEMA)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
}

/** @param {string} dir @param {string} gate @param {string} ledgerDir */
export function appendLedger(dir, record, ledgerDir = DEFAULT_LEDGER_DIR) {
  ensureDir(gateDir(dir, ledgerDir))
  fs.appendFileSync(ledgerPath(dir, ledgerDir), `${JSON.stringify(record)}\n`, 'utf8')
  return record
}

/**
 * Read the ledger tail. Malformed or truncated lines are skipped rather than
 * thrown: a crash during append must not make the whole audit trail unreadable.
 * @param {string} dir @param {{ledgerDir?: string, limit?: number, gate?: string}} [options]
 */
export function readLedger(dir, options = {}) {
  const { ledgerDir = DEFAULT_LEDGER_DIR, limit = 200, gate } = options
  const file = ledgerPath(dir, ledgerDir)
  if (!fs.existsSync(file)) return []
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  const records = []
  for (const line of lines) {
    if (!line.trim()) continue
    try {
      const record = JSON.parse(line)
      if (record.v !== LEDGER_SCHEMA) continue
      if (gate && record.gate !== gate) continue
      records.push(record)
    } catch {
      // A torn tail line is expected after an interrupted append.
    }
  }
  return limit > 0 ? records.slice(-limit) : records
}

/** Latest evidence per obligation, ignoring weak records. */
export function latestEvidence(records) {
  const latest = new Map()
  for (const record of records) {
    if (record.weak || record.action) continue
    const key = `${record.gate}::${record.obligation}`
    const previous = latest.get(key)
    if (!previous || String(record.ts) >= String(previous.ts)) latest.set(key, record)
  }
  return latest
}

function gitFingerprint(dir) {
  const run = (args) =>
    new Promise((resolve) => {
      execFile('git', args, { cwd: dir, timeout: 15000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
        resolve(error ? null : String(stdout))
      })
    })
  return (async () => {
    const head = await run(['rev-parse', 'HEAD'])
    if (head === null) return null
    const status = await run(['status', '--porcelain=v1', '--untracked-files=normal'])
    if (status === null) return null
    return { kind: 'git', value: `git:${head.trim()}:${sha256Hex(status)}` }
  })()
}

function walkFingerprint(dir) {
  const parts = []
  let files = 0
  const walk = (current) => {
    if (files >= MAX_WALK_FILES) return
    let entries
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (files >= MAX_WALK_FILES) return
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        walk(full)
        continue
      }
      if (!entry.isFile()) continue
      let stat
      try {
        stat = fs.statSync(full)
      } catch {
        continue
      }
      parts.push(`${path.relative(dir, full)}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`)
      files += 1
    }
  }
  walk(dir)
  return { kind: 'fs', value: `fs:${sha256Hex(parts.join('\n'))}:${files}` }
}

/**
 * Describe the workspace state evidence was taken against. Git worktrees use
 * HEAD plus the porcelain listing; anything else uses a bounded
 * path/size/mtime walk. Either way the value changes when the tree changes.
 * @param {string} dir
 * @returns {Promise<{kind: 'git'|'fs', value: string}>}
 */
export async function computeFingerprint(dir) {
  if (fs.existsSync(path.join(dir, '.git'))) {
    const git = await gitFingerprint(dir)
    if (git) return git
  }
  return walkFingerprint(dir)
}

/** @param {string} file */
export function fileSha256(file) {
  try {
    return sha256Hex(fs.readFileSync(file))
  } catch {
    return null
  }
}

/**
 * Validate a declared expectation. Declaring the proof up front is what keeps
 * the model from inventing a weaker proof after the fact.
 * @param {unknown} expect
 */
export function normalizeExpectation(expect) {
  const value = expect && typeof expect === 'object' ? expect : {}
  const mode = value.mode
  if (mode === 'command') {
    const argv = Array.isArray(value.argv) ? value.argv.map(String) : null
    if (!argv || argv.length === 0) throw new Error('command expectation requires a non-empty argv array')
    const expectExit = Number.isInteger(value.expectExit) ? value.expectExit : 0
    const timeoutMs = Number.isInteger(value.timeoutMs) && value.timeoutMs > 0 ? value.timeoutMs : undefined
    return { mode, argv, expectExit, ...(timeoutMs ? { timeoutMs } : {}) }
  }
  if (mode === 'file') {
    if (typeof value.path !== 'string' || value.path.length === 0) {
      throw new Error('file expectation requires a path')
    }
    return { mode, path: value.path }
  }
  if (mode === 'attest') return { mode }
  throw new Error('expectation.mode must be command, file, or attest')
}

/**
 * Build a gate record. Obligations are frozen at open time; adding one later
 * would move the goalposts and is rejected by the tools.
 * @param {{id?: string, title: string, dir: string, obligations: Array<{id: string, statement: string, expect: unknown}>}} input
 */
export function createGate(input) {
  const id = assertGateId(input.id ?? newGateId())
  const obligations = input.obligations.map((obligation) => {
    if (typeof obligation.id !== 'string' || !GATE_ID_RE.test(obligation.id)) {
      throw new Error(`obligation id must match ^[a-z0-9][a-z0-9-]{0,63}$: ${String(obligation.id)}`)
    }
    return {
      id: obligation.id,
      statement: String(obligation.statement ?? ''),
      expect: normalizeExpectation(obligation.expect),
    }
  })
  if (obligations.length === 0) throw new Error('a gate needs at least one obligation')
  const ids = new Set(obligations.map((o) => o.id))
  if (ids.size !== obligations.length) throw new Error('obligation ids must be unique')
  return {
    v: LEDGER_SCHEMA,
    id,
    title: String(input.title ?? ''),
    dir: input.dir,
    createdAt: nowIso(),
    status: 'open',
    obligations,
  }
}

/** @param {string} dir @param {object} gate @param {string} ledgerDir */
export function saveGate(dir, gate, ledgerDir = DEFAULT_LEDGER_DIR) {
  writeJsonAtomic(gateStatePath(dir, gate.id, ledgerDir), gate)
  return gate
}

/**
 * Decide whether the recorded evidence satisfies the gate.
 *
 * Blockers, in the order a reader should care about them:
 * - MISSING_EVIDENCE   no non-weak proof for an obligation
 * - COMMAND_FAILED     the declared command exited non-zero
 * - FILE_MISSING       the declared file does not exist
 * - FILE_CHANGED       the file no longer hashes to the proven value
 * - STALE_EVIDENCE     workspace fingerprint moved since the proof
 * - WEAK_ONLY          only a self-report exists (and attest is not accepted)
 * - EVIDENCE_BEFORE_OPEN  proof predates the gate (replay of old output)
 *
 * @param {{gate: object, records: Array<object>, fingerprint: {value: string}, allowAttest?: boolean}} input
 */
export function evaluateGate(input) {
  const { gate, records, fingerprint, allowAttest = true } = input
  const evidence = latestEvidence(records)
  const blockers = []
  const warnings = []
  const obligations = []

  for (const obligation of gate.obligations) {
    const record = evidence.get(`${gate.id}::${obligation.id}`)
    const base = { id: obligation.id, statement: obligation.statement, expect: obligation.expect }
    if (!record) {
      const weak = records
        .filter((r) => r.gate === gate.id && r.obligation === obligation.id && r.weak)
        .sort((a, b) => String(a.ts).localeCompare(String(b.ts)))
        .pop()
      if (weak) {
        blockers.push({
          code: 'WEAK_ONLY',
          obligation: obligation.id,
          detail: `only a self-report exists (recorded ${weak.ts}); self-reports never satisfy a gate`,
        })
        obligations.push({ ...base, status: 'weak' })
      } else {
        blockers.push({ code: 'MISSING_EVIDENCE', obligation: obligation.id, detail: 'no evidence recorded' })
        obligations.push({ ...base, status: 'unmet' })
      }
      continue
    }
    if (String(record.ts) < String(gate.createdAt)) {
      blockers.push({
        code: 'EVIDENCE_BEFORE_OPEN',
        obligation: obligation.id,
        detail: `evidence ${record.ts} predates the gate ${gate.createdAt}`,
      })
      obligations.push({ ...base, status: 'unmet' })
      continue
    }

    if (obligation.expect.mode === 'command') {
      if (record.exitCode !== obligation.expect.expectExit) {
        blockers.push({
          code: 'COMMAND_FAILED',
          obligation: obligation.id,
          detail: `exit ${String(record.exitCode)}, expected ${obligation.expect.expectExit}`,
        })
        obligations.push({ ...base, status: 'unmet' })
        continue
      }
      if (record.fingerprint?.value !== fingerprint.value) {
        blockers.push({
          code: 'STALE_EVIDENCE',
          obligation: obligation.id,
          detail: `workspace changed after the proof (${String(record.fingerprint?.value).slice(0, 24)}… → ${fingerprint.value.slice(0, 24)}…)`,
        })
        obligations.push({ ...base, status: 'unmet' })
        continue
      }
    } else if (obligation.expect.mode === 'file') {
      const current = fileSha256(path.resolve(gate.dir, obligation.expect.path))
      if (current === null) {
        blockers.push({
          code: 'FILE_MISSING',
          obligation: obligation.id,
          detail: obligation.expect.path,
        })
        obligations.push({ ...base, status: 'unmet' })
        continue
      }
      if (current !== record.fileSha256) {
        blockers.push({
          code: 'FILE_CHANGED',
          obligation: obligation.id,
          detail: `${obligation.expect.path} no longer matches the proven hash`,
        })
        obligations.push({ ...base, status: 'unmet' })
        continue
      }
    } else if (obligation.expect.mode === 'attest') {
      blockers.push({
        code: 'WEAK_ONLY',
        obligation: obligation.id,
        detail: allowAttest
          ? 'attest-only obligations cannot pass; prove with a command or file hash'
          : 'attest evidence is disabled for this profile',
      })
      obligations.push({ ...base, status: 'weak' })
      continue
    }

    obligations.push({ ...base, status: 'met', evidenceAt: record.ts })
  }

  const known = new Set(gate.obligations.map((o) => o.id))
  for (const record of records) {
    if (record.action) continue
    if (record.gate === gate.id && !known.has(record.obligation)) {
      warnings.push(`evidence for unknown obligation "${record.obligation}" ignored`)
    }
  }

  return {
    gate: gate.id,
    title: gate.title,
    dir: gate.dir,
    closed: gate.status === 'closed',
    verdict: blockers.length === 0 ? 'PASS' : 'FAIL',
    blockers,
    warnings,
    obligations,
  }
}

/**
 * Prompt-facing summary for the open gates in one workspace. Synchronous by
 * design: it runs during prompt assembly, so it reads gate files and the
 * ledger tail rather than re-deriving a git fingerprint.
 * @param {string} dir @param {{ledgerDir?: string}} [options]
 */
export function promptTextFor(dir, options = {}) {
  const { ledgerDir = DEFAULT_LEDGER_DIR } = options
  const gates = listGates(dir, ledgerDir).filter((gate) => gate.status === 'open')
  if (gates.length === 0) return ''
  const records = readLedger(dir, { ledgerDir, limit: 500 })
  const lines = [`Open gates in this workspace (${gates.length}). Evidence is recorded by the harness; self-reports never count.`]
  for (const gate of gates) {
    const evidence = latestEvidence(records)
    const met = gate.obligations.filter((o) => evidence.has(`${gate.id}::${o.id}`)).length
    const pending = gate.obligations
      .filter((o) => !evidence.has(`${gate.id}::${o.id}`))
      .map((o) => `${o.id} (${o.expect.mode})`)
    lines.push(`- ${gate.id} "${gate.title}": ${met}/${gate.obligations.length} proven${pending.length ? `; unproven: ${pending.join(', ')}` : '; every obligation has evidence'}`)
  }
  return lines.join('\n')
}

/**
 * Retire a gate: it leaves the open set without claiming PASS. Retirement is
 * for a gate whose proof method is wrong, whose work was dropped, or which a
 * newer gate supersedes. A reason is mandatory and kept for audit.
 * @param {object} gate
 * @param {{reason: string, supersededBy?: string, by?: string}} options
 */
export function retireGate(gate, options = {}) {
  const reason = String(options.reason ?? '').trim()
  if (!reason) throw new Error('retiring a gate requires a reason')
  return {
    ...gate,
    status: 'retired',
    retiredAt: nowIso(),
    retireReason: reason,
    ...(options.supersededBy ? { supersededBy: String(options.supersededBy) } : {}),
    retiredBy: options.by ?? 'agent',
  }
}

/** @param {object} evaluation */
export function renderEvaluation(evaluation) {
  if (evaluation.closed) {
    return `Gate ${evaluation.gate} is closed.`
  }
  const head = `Gate ${evaluation.gate} — ${evaluation.verdict} (${evaluation.obligations.length} obligations)`
  const lines = [head]
  for (const obligation of evaluation.obligations) {
    lines.push(`- ${obligation.id}: ${obligation.status}${obligation.evidenceAt ? ` @ ${obligation.evidenceAt}` : ''}`)
  }
  if (evaluation.blockers.length) {
    lines.push('Blockers:')
    for (const blocker of evaluation.blockers) {
      lines.push(`- ${blocker.code} [${blocker.obligation}] ${blocker.detail}`)
    }
  }
  if (evaluation.warnings.length) lines.push(`Warnings: ${evaluation.warnings.join('; ')}`)
  return lines.join('\n')
}

/** @param {object} gate @param {object} evaluation */
export function closeGate(gate, evaluation, options = {}) {
  if (evaluation.verdict !== 'PASS') {
    throw new Error(`cannot close ${gate.id}: ${evaluation.blockers.length} blocker(s) remain`)
  }
  return {
    ...gate,
    status: 'closed',
    closedAt: nowIso(),
    verdict: 'PASS',
    closedBy: options.by ?? 'agent',
  }
}

/**
 * Compact status for one gate or every gate in the workspace.
 * @param {string} dir @param {{id?: string, ledgerDir?: string}} [options]
 */
export function statusOf(dir, options = {}) {
  const { id, ledgerDir = DEFAULT_LEDGER_DIR } = options
  const gates = id ? [readGate(dir, id, ledgerDir)].filter(Boolean) : listGates(dir, ledgerDir)
  const records = readLedger(dir, { ledgerDir, limit: 2000 })
  const evidence = latestEvidence(records)
  return gates.map((gate) => {
    const met = gate.obligations.filter((o) => evidence.has(`${gate.id}::${o.id}`)).length
    return {
      id: gate.id,
      title: gate.title,
      status: gate.status,
      createdAt: gate.createdAt,
      closedAt: gate.closedAt,
      retiredAt: gate.retiredAt,
      retireReason: gate.retireReason,
      met,
      total: gate.obligations.length,
      obligations: gate.obligations.map((o) => ({
        id: o.id,
        mode: o.expect.mode,
        proven: evidence.has(`${gate.id}::${o.id}`),
      })),
    }
  })
}
