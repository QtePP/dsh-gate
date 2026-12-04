/**
 * Self-check for @local/dsh-gate. Plain Node, no DSH required:
 *
 *   node health.mjs
 *
 * Exercises the same core the plugin uses: open → (no evidence) FAIL → record
 * evidence → PASS → close → reminder empty → status reports closed. Prints one
 * JSON line and exits non-zero on any mismatch, so a wrapper can gate on it.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  appendLedger,
  closeGate,
  computeFingerprint,
  createGate,
  evaluateGate,
  fileSha256,
  nowIso,
  promptTextFor,
  readLedger,
  saveGate,
  sha256Hex,
  statusOf,
} from './lib/core.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gate-health-'))
let result
try {
  const artifact = path.join(dir, 'artifact.txt')
  fs.writeFileSync(artifact, 'health\n')

  const gate = createGate({
    id: 'health-gate',
    title: 'health check',
    dir,
    obligations: [
      { id: 'cmd', statement: 'a command ran', expect: { mode: 'command', argv: ['true'] } },
      { id: 'file', statement: 'a file exists', expect: { mode: 'file', path: 'artifact.txt' } },
    ],
  })
  saveGate(dir, gate)

  const before = evaluateGate({ gate, records: [], fingerprint: { value: 'pending' } })
  const fingerprint = await computeFingerprint(dir)
  const base = {
    v: 1,
    ts: nowIso(),
    gate: gate.id,
    cwd: dir,
    fingerprint,
    sessionId: null,
    weak: false,
  }
  appendLedger(dir, {
    ...base,
    obligation: 'cmd',
    mode: 'command',
    argv: ['true'],
    exitCode: 0,
    signal: null,
    durationMs: 0,
    stdoutSha256: sha256Hex(''),
    stdoutBytes: 0,
    stderrSha256: sha256Hex(''),
    stderrBytes: 0,
    outputTail: '',
    timedOut: false,
  })
  appendLedger(dir, {
    ...base,
    obligation: 'file',
    mode: 'file',
    path: artifact,
    fileSha256: fileSha256(artifact),
    stdoutSha256: null,
    outputTail: '',
  })

  const records = readLedger(dir, { limit: 0 })
  const after = evaluateGate({ gate, records, fingerprint })
  const closed = closeGate(gate, after)
  saveGate(dir, closed)

  const reminder = promptTextFor(dir)
  const status = statusOf(dir)[0]

  const ok =
    before.verdict === 'FAIL' &&
    before.blockers.every((blocker) => blocker.code === 'MISSING_EVIDENCE') &&
    after.verdict === 'PASS' &&
    closed.status === 'closed' &&
    reminder === '' &&
    status.status === 'closed' &&
    status.met === 2 &&
    status.total === 2

  result = {
    ok,
    before: before.verdict,
    after: after.verdict,
    closed: closed.status,
    reminderEmpty: reminder === '',
    status: `${status.met}/${status.total} ${status.status}`,
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}

console.log(JSON.stringify(result))
process.exit(result.ok ? 0 : 1)
