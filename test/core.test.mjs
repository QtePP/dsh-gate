/**
 * Unit tests for the gate core. They import only `lib/core.js`, so they run
 * without a DSH installation: `node --test tests/`.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import {
  appendLedger,
  assertGateId,
  closeGate,
  computeFingerprint,
  createGate,
  evaluateGate,
  fileSha256,
  latestEvidence,
  ledgerPath,
  listGates,
  normalizeExpectation,
  nowIso,
  promptTextFor,
  readGate,
  readLedger,
  renderEvaluation,
  retireGate,
  saveGate,
  sha256Hex,
  statusOf,
  writeJsonAtomic,
} from '../lib/core.js'

const roots = []
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gate-test-'))
  roots.push(dir)
  return dir
}
after(() => {
  for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true })
})

const FP = { value: 'git:head:status' }

function gate(overrides = {}) {
  return createGate({
    id: 'g-test-1',
    title: 'ship it',
    dir: '/tmp/workspace',
    obligations: [
      { id: 'build', statement: 'build passes', expect: { mode: 'command', argv: ['npm', 'run', 'build'] } },
      { id: 'doc', statement: 'readme exists', expect: { mode: 'file', path: 'README.md' } },
    ],
    ...overrides,
  })
}

function record(overrides = {}) {
  return {
    v: 1,
    ts: nowIso(),
    gate: 'g-test-1',
    obligation: 'build',
    mode: 'command',
    exitCode: 0,
    fingerprint: FP,
    weak: false,
    ...overrides,
  }
}

test('sha256Hex is deterministic per content', () => {
  assert.equal(sha256Hex('a'), sha256Hex('a'))
  assert.notEqual(sha256Hex('a'), sha256Hex('b'))
})

test('assertGateId rejects traversal and uppercase', () => {
  assert.throws(() => assertGateId('../etc'))
  assert.throws(() => assertGateId('Gate'))
  assert.equal(assertGateId('g-1'), 'g-1')
})

test('createGate rejects an empty obligation list', () => {
  assert.throws(() => createGate({ id: 'g-1', title: 't', dir: '/tmp', obligations: [] }), /at least one/)
})

test('createGate rejects duplicate obligation ids', () => {
  assert.throws(
    () =>
      createGate({
        id: 'g-1',
        title: 't',
        dir: '/tmp',
        obligations: [
          { id: 'a', statement: '', expect: { mode: 'attest' } },
          { id: 'a', statement: '', expect: { mode: 'attest' } },
        ],
      }),
    /unique/,
  )
})

test('normalizeExpectation defaults expectExit to zero and requires argv', () => {
  assert.deepEqual(normalizeExpectation({ mode: 'command', argv: ['x'] }), {
    mode: 'command',
    argv: ['x'],
    expectExit: 0,
  })
  assert.throws(() => normalizeExpectation({ mode: 'command', argv: [] }))
  assert.throws(() => normalizeExpectation({ mode: 'nope' }))
  assert.deepEqual(normalizeExpectation({ mode: 'file', path: 'a' }), { mode: 'file', path: 'a' })
})

test('evaluateGate fails with MISSING_EVIDENCE before any proof', () => {
  const evaluation = evaluateGate({ gate: gate(), records: [], fingerprint: FP })
  assert.equal(evaluation.verdict, 'FAIL')
  assert.deepEqual(
    evaluation.blockers.map((b) => b.code),
    ['MISSING_EVIDENCE', 'MISSING_EVIDENCE'],
  )
})

test('a self-report alone is WEAK_ONLY and never passes', () => {
  const evaluation = evaluateGate({
    gate: gate(),
    records: [record({ weak: true })],
    fingerprint: FP,
  })
  assert.equal(evaluation.verdict, 'FAIL')
  assert.ok(evaluation.blockers.some((b) => b.code === 'WEAK_ONLY'))
})

test('command evidence that matches the fingerprint passes', () => {
  const gateValue = gate()
  const records = [
    record(),
    record({ obligation: 'doc', mode: 'file', fileSha256: 'abc', fingerprint: FP }),
  ]
  // file expectation still needs the file to exist on disk in the gate dir
  fs.mkdirSync(gateValue.dir, { recursive: true })
  fs.writeFileSync(path.join(gateValue.dir, 'README.md'), 'hello')
  records[1].fileSha256 = fileSha256(path.join(gateValue.dir, 'README.md'))
  const evaluation = evaluateGate({ gate: gateValue, records, fingerprint: FP })
  assert.equal(evaluation.verdict, 'PASS')
  assert.deepEqual(
    evaluation.obligations.map((o) => o.status),
    ['met', 'met'],
  )
})

test('non-zero exit is COMMAND_FAILED', () => {
  const evaluation = evaluateGate({
    gate: gate(),
    records: [record({ exitCode: 2 })],
    fingerprint: FP,
  })
  assert.ok(evaluation.blockers.some((b) => b.code === 'COMMAND_FAILED'))
})

test('a moved workspace fingerprint makes evidence STALE', () => {
  const evaluation = evaluateGate({
    gate: gate(),
    records: [record()],
    fingerprint: { value: 'git:other:status' },
  })
  assert.ok(evaluation.blockers.some((b) => b.code === 'STALE_EVIDENCE'))
})

test('evidence older than the gate is rejected', () => {
  const gateValue = gate()
  const old = record({ ts: '2000-01-01T00:00:00.000Z' })
  const evaluation = evaluateGate({ gate: gateValue, records: [old], fingerprint: FP })
  assert.ok(evaluation.blockers.some((b) => b.code === 'EVIDENCE_BEFORE_OPEN'))
})

test('file evidence detects a changed file', () => {
  const dir = tempDir()
  const gateValue = createGate({
    id: 'g-file',
    title: 't',
    dir,
    obligations: [{ id: 'doc', statement: 'x', expect: { mode: 'file', path: 'README.md' } }],
  })
  fs.writeFileSync(path.join(dir, 'README.md'), 'one')
  const proof = record({ gate: 'g-file', obligation: 'doc', mode: 'file', fileSha256: fileSha256(path.join(dir, 'README.md')) })
  assert.equal(evaluateGate({ gate: gateValue, records: [proof], fingerprint: FP }).verdict, 'PASS')
  fs.writeFileSync(path.join(dir, 'README.md'), 'two')
  const evaluation = evaluateGate({ gate: gateValue, records: [proof], fingerprint: FP })
  assert.equal(evaluation.verdict, 'FAIL')
  assert.ok(evaluation.blockers.some((b) => b.code === 'FILE_CHANGED'))
  fs.rmSync(path.join(dir, 'README.md'))
  assert.ok(
    evaluateGate({ gate: gateValue, records: [proof], fingerprint: FP }).blockers.some((b) => b.code === 'FILE_MISSING'),
  )
})

test('attest expectations are always weak', () => {
  const gateValue = createGate({
    id: 'g-attest',
    title: 't',
    dir: tempDir(),
    obligations: [{ id: 'looks-good', statement: 'I checked', expect: { mode: 'attest' } }],
  })
  const evaluation = evaluateGate({
    gate: gateValue,
    records: [record({ gate: 'g-attest', obligation: 'looks-good', mode: 'attest' })],
    fingerprint: FP,
  })
  assert.equal(evaluation.verdict, 'FAIL')
  assert.equal(evaluation.blockers[0].code, 'WEAK_ONLY')
})

test('ledger append/read skips a torn tail line and honours the limit', () => {
  const dir = tempDir()
  appendLedger(dir, record({ ts: '2026-01-01T00:00:00.000Z' }))
  appendLedger(dir, record({ ts: '2026-01-02T00:00:00.000Z' }))
  fs.appendFileSync(ledgerPath(dir), '{"v":1,"gate":"g-te')
  const all = readLedger(dir)
  assert.equal(all.length, 2)
  assert.equal(readLedger(dir, { limit: 1 }).length, 1)
  assert.equal(readLedger(dir, { gate: 'nope' }).length, 0)
})

test('saved gates round-trip and stay sorted', () => {
  const dir = tempDir()
  const first = gate({ id: 'g-a' })
  const second = gate({ id: 'g-b' })
  second.createdAt = '2999-01-01T00:00:00.000Z'
  saveGate(dir, first)
  saveGate(dir, second)
  assert.equal(readGate(dir, 'g-a').id, 'g-a')
  assert.deepEqual(
    listGates(dir).map((g) => g.id),
    ['g-a', 'g-b'],
  )
})

test('promptTextFor lists only open gates and their unproven obligations', () => {
  const dir = tempDir()
  saveGate(dir, gate({ id: 'g-open', title: 'open one' }))
  const closed = gate({ id: 'g-closed', title: 'closed one' })
  closed.status = 'closed'
  saveGate(dir, closed)
  const text = promptTextFor(dir)
  assert.match(text, /g-open/)
  assert.doesNotMatch(text, /g-closed/)
  assert.match(text, /build \(command\)/)
  assert.equal(promptTextFor(tempDir()), '')
})

test('prompt text states facts and issues no workflow instruction', () => {
  const dir = tempDir()
  saveGate(dir, gate({ id: 'g-quiet', title: 'quiet' }))
  const text = promptTextFor(dir)
  assert.match(text, /Open gates in this workspace/)
  assert.doesNotMatch(text, /Run gate_verify|then gate_close|you should|You must/i)
})

test('closeGate refuses a failing evaluation and records a passing one', () => {
  const gateValue = gate()
  const failing = evaluateGate({ gate: gateValue, records: [], fingerprint: FP })
  assert.throws(() => closeGate(gateValue, failing), /blocker/)
  const passing = evaluateGate({
    gate: gateValue,
    records: [
      record(),
      record({ obligation: 'doc', mode: 'file', fileSha256: 'x' }),
    ],
    fingerprint: FP,
  })
  // stub the file obligation by hand: it is not the subject of this test
  passing.blockers = []
  passing.verdict = 'PASS'
  const closed = closeGate(gateValue, passing)
  assert.equal(closed.status, 'closed')
  assert.equal(closed.verdict, 'PASS')
  assert.ok(closed.closedAt)
})

test('statusOf counts proven obligations and flags closed gates', () => {
  const dir = tempDir()
  const open = gate({ id: 'g-s' })
  saveGate(dir, open)
  appendLedger(dir, record({ gate: 'g-s' }))
  const [status] = statusOf(dir)
  assert.equal(status.met, 1)
  assert.equal(status.total, 2)
  assert.equal(status.obligations.find((o) => o.id === 'build').proven, true)
  assert.equal(status.obligations.find((o) => o.id === 'doc').proven, false)
})

test('latestEvidence prefers the newest non-weak record per obligation', () => {
  const records = [
    record({ ts: '2026-01-01T00:00:00.000Z', exitCode: 1 }),
    record({ ts: '2026-01-02T00:00:00.000Z', exitCode: 0 }),
    record({ ts: '2026-01-03T00:00:00.000Z', weak: true, exitCode: 1 }),
  ]
  const latest = latestEvidence(records)
  assert.equal(latest.get('g-test-1::build').exitCode, 0)
})

test('unknown obligation evidence is a warning, not a blocker', () => {
  const evaluation = evaluateGate({
    gate: gate(),
    records: [record({ obligation: 'ghost' })],
    fingerprint: FP,
  })
  assert.ok(evaluation.warnings.some((w) => w.includes('ghost')))
})

test('computeFingerprint changes when the workspace changes', async () => {
  const dir = tempDir()
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one')
  const before = await computeFingerprint(dir)
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two-longer')
  const afterWrite = await computeFingerprint(dir)
  assert.notEqual(before.value, afterWrite.value)
  assert.equal(afterWrite.kind, 'fs')
})

test('renderEvaluation stays readable with blockers', () => {
  const evaluation = evaluateGate({ gate: gate(), records: [], fingerprint: FP })
  const text = renderEvaluation(evaluation)
  assert.match(text, /FAIL/)
  assert.match(text, /MISSING_EVIDENCE/)
})

test('retireGate requires a reason and takes the gate out of the open set', () => {
  const dir = tempDir()
  const gateValue = gate({ id: 'g-retire', title: 'retire me' })
  saveGate(dir, gateValue)
  assert.throws(() => retireGate(gateValue, { reason: '   ' }), /reason/)
  const retired = retireGate(gateValue, { reason: 'wrong proof method', supersededBy: 'g-new' })
  assert.equal(retired.status, 'retired')
  assert.equal(retired.supersededBy, 'g-new')
  assert.ok(retired.retiredAt)
  saveGate(dir, retired)
  assert.equal(promptTextFor(dir), '')
  const [status] = statusOf(dir)
  assert.equal(status.status, 'retired')
  assert.equal(status.retireReason, 'wrong proof method')
})

test('a lifecycle record is neither evidence nor an unknown-obligation warning', () => {
  const gateValue = gate({ id: 'g-life' })
  const lifecycle = { v: 1, ts: nowIso(), gate: 'g-life', action: 'retire', reason: 'dropped' }
  const evaluation = evaluateGate({ gate: gateValue, records: [lifecycle], fingerprint: FP })
  assert.ok(evaluation.blockers.every((blocker) => blocker.code === 'MISSING_EVIDENCE'))
  assert.deepEqual(evaluation.warnings, [])
})
