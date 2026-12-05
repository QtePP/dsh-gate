/**
 * @local/dsh-gate — delivery gates backed by machine evidence.
 *
 * A gate declares, up front, how each obligation will be proven (a command
 * with an expected exit code, or a file with a pinned hash). This plugin runs
 * that proof itself, records what came back, and refuses to close the gate
 * when the proof is missing, failed, self-reported, or was taken against a
 * workspace that has since changed.
 *
 * Local-plugin conventions (same as @local/redline-guard, @local/dsh-brain):
 * no `@deepseek-ai/*` imports — Node builtins plus relative files only; tools
 * are raw definitions with JSON Schema parameters; per-agent prompt context is
 * registered on `agent.ctx.systemPrompt`.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

import * as core from './lib/core.js'

export const name = 'dsh-gate'
export const inject = ['tools']

const DEFAULTS = {
  ledgerDir: '.dsh-gate',
  maxOutputBytes: 65536,
  timeoutMs: 180000,
  allowAttest: true,
}

const OUTPUT_TAIL_CHARS = 1200

function sessionIdOf(agent) {
  try {
    return agent?.session?.id === undefined ? null : String(agent.session.id)
  } catch {
    return null
  }
}

function workspaceDir(ctx, exec, explicit) {
  if (typeof explicit === 'string' && explicit.length > 0) return path.resolve(explicit)
  try {
    const workingDirectory = ctx.get?.('workingDirectory')
    const session = exec?.agent?.session
    if (workingDirectory && session) return workingDirectory.get(session)
  } catch {
    // Fall through: a session without an effective directory still has a cwd.
  }
  return process.cwd()
}

function tail(text, max = OUTPUT_TAIL_CHARS) {
  const value = String(text ?? '')
  return value.length <= max ? value : `…${value.slice(-max)}`
}

function resolveInside(dir, candidate) {
  const absolute = path.isAbsolute(candidate) ? path.resolve(candidate) : path.resolve(dir, candidate)
  const relative = path.relative(dir, absolute)
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`path escapes the gate workspace: ${candidate}`)
  }
  return absolute
}

/**
 * Run one declared command and report exit facts. Uses the Harness subprocess
 * service when mounted so the command shares the session's execution world;
 * falls back to a plain child process otherwise.
 */
async function runCommand(ctx, spec, { cwd, signal, timeoutMs, maxOutputBytes }) {
  const controller = new AbortController()
  let timedOut = false
  const onAbort = () => controller.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error('gate command timed out'))
  }, timeoutMs)
  const started = Date.now()
  try {
    const subprocess = ctx.get?.('subprocess')
    if (subprocess && typeof subprocess.spawn === 'function') {
      const handle = subprocess.spawn({
        argv: spec.argv,
        cwd,
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: maxOutputBytes },
          stderr: { maxBytes: maxOutputBytes },
        },
        graceMs: 2000,
        signal: controller.signal,
      })
      let outcome
      try {
        outcome = await handle.done
      } catch (error) {
        if (!timedOut && !controller.signal.aborted) throw error
        outcome = { exitCode: null, signal: 'SIGTERM' }
      }
      const stdout = handle.collected?.stdout?.readFrom(0)?.text ?? ''
      const stderr = handle.collected?.stderr?.readFrom(0)?.text ?? ''
      return {
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        durationMs: Date.now() - started,
        stdout,
        stderr,
        timedOut,
      }
    }
    return await new Promise((resolve, reject) => {
      execFile(
        spec.argv[0],
        spec.argv.slice(1),
        { cwd, maxBuffer: maxOutputBytes, timeout: timeoutMs, signal: controller.signal },
        (error, stdout, stderr) => {
          if (error && error.code === 'ENOENT') {
            reject(new Error(`command not found: ${spec.argv[0]}`))
            return
          }
          resolve({
            exitCode: typeof error?.code === 'number' ? error.code : error ? null : 0,
            signal: error?.signal ?? null,
            durationMs: Date.now() - started,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            timedOut,
          })
        },
      )
    })
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onAbort)
  }
}

function commandRecord(result) {
  return {
    exitCode: result.exitCode,
    signal: result.signal ?? null,
    durationMs: result.durationMs,
    stdoutSha256: core.sha256Hex(result.stdout ?? ''),
    stdoutBytes: Buffer.byteLength(result.stdout ?? ''),
    stderrSha256: core.sha256Hex(result.stderr ?? ''),
    stderrBytes: Buffer.byteLength(result.stderr ?? ''),
    outputTail: tail(result.stdout || result.stderr),
    timedOut: result.timedOut === true,
  }
}

/** JSON Schema for the optional per-proof directory override. */
const DIR_PROP = { type: 'string', description: 'Workspace directory; defaults to the session working directory.' }

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...config }
  const ledgerDir = String(cfg.ledgerDir || '.dsh-gate')
  const maxOutputBytes = Math.min(Math.max(Number(cfg.maxOutputBytes) || DEFAULTS.maxOutputBytes, 4096), 4 * 1024 * 1024)
  const timeoutMs = Math.min(Math.max(Number(cfg.timeoutMs) || DEFAULTS.timeoutMs, 1000), 15 * 60 * 1000)
  const allowAttest = cfg.allowAttest !== false
  const log = (...args) => console.error(...args)

  /** Session-scoped prompt sections registered when a gate opens. */
  const sections = new Map()
  /** Agent-scoped reminder registrations, so unload/reload leaves nothing behind. */
  const reminders = new Map()

  function safeDispose(dispose) {
    if (typeof dispose !== 'function') return
    try {
      dispose()
    } catch {
      // ignore
    }
  }

  // ── per-agent reminder ───────────────────────────────────────────────────
  // Two channels on purpose (this was measured, not assumed): the runtime
  // context reaches ordinary sessions cheaply, but subagents do not receive
  // `systemPrompt.context` (same finding as @local/dafish's manas module), so
  // the durable `agent.inject()` channel at the agent-scoped `agent/pre-step`
  // covers them. Both are registered on the agent scope so unrelated sessions
  // pay nothing.
  function contextMessage(text) {
    return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
  }

  function attachReminder(agent) {
    if (!agent) return
    const prior = reminders.get(agent)
    if (prior) {
      safeDispose(prior.disposeContext)
      safeDispose(prior.disposePreStep)
      reminders.delete(agent)
    }
    const entry = {}

    try {
      const systemPrompt = agent?.ctx?.systemPrompt ?? ctx.systemPrompt
      if (systemPrompt?.context) {
        let cached = ''
        entry.disposeContext = systemPrompt.context({
          name: 'dsh-gate:pending',
          order: 320,
          interpolate: false,
          text() {
            try {
              const dir = workspaceDir(ctx, { agent })
              const block = core.promptTextFor(dir, { ledgerDir })
              if (!block || block === cached) return ''
              cached = block
              return block
            } catch {
              return ''
            }
          },
        })
      }
    } catch (error) {
      log(`[dsh-gate] context channel unavailable: ${error?.message ?? error}`)
    }

    // Durable channel: inject only when the summary actually changed, so a
    // quiet session is not re-injected every step.
    try {
      const scoped = agent?.ctx ?? ctx
      const off = scoped.on?.('agent/pre-step', async (_payload, next) => {
        try {
          const dir = workspaceDir(ctx, { agent })
          const block = core.promptTextFor(dir, { ledgerDir })
          if (block && block !== (entry.injected ?? '') && typeof agent.inject === 'function') {
            entry.injected = block
            agent.inject(contextMessage(block))
          }
        } catch (error) {
          log(`[dsh-gate] reminder inject failed: ${error?.message ?? error}`)
        }
        return next()
      })
      if (typeof off === 'function') entry.disposePreStep = off
    } catch (error) {
      log(`[dsh-gate] pre-step reminder unavailable: ${error?.message ?? error}`)
    }

    // Inject once at attach time as well: a one-step agent otherwise never
    // reaches the next pre-step and would miss the reminder entirely.
    try {
      const dir = workspaceDir(ctx, { agent })
      const block = core.promptTextFor(dir, { ledgerDir })
      if (block && typeof agent.inject === 'function') {
        entry.injected = block
        agent.inject(contextMessage(block))
      }
    } catch (error) {
      log(`[dsh-gate] attach-time inject failed: ${error?.message ?? error}`)
    }

    if (entry.disposeContext || entry.disposePreStep) reminders.set(agent, entry)
  }

  ctx.on?.('agent/created', ({ agent }) => {
    try {
      attachReminder(agent)
    } catch (error) {
    }
  })

  /** Register one raw tool definition; failures never take the plugin down. */
  function register(definition) {
    try {
      ctx.tools.register(definition)
    } catch (error) {
      log(`[dsh-gate] tool registration failed (${definition.name}): ${error?.message ?? error}`)
    }
  }

  register({
    name: 'gate_open',
    description:
      'Open a delivery gate: declare what must be proven before the task can be called done, and how it will be proven. Obligations are frozen at open time; each one names a command (with its expected exit code) or a file (pinned by hash). Use this before implementation work, not after.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['title', 'obligations'],
      properties: {
        title: { type: 'string', description: 'One line describing the deliverable this gate protects.' },
        obligations: {
          type: 'array',
          description: 'The claims a reviewer would otherwise have to take on faith.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'statement', 'expect'],
            properties: {
              id: { type: 'string', description: 'kebab-case obligation id, unique within the gate.' },
              statement: { type: 'string', description: 'What must be true.' },
              expect: {
                type: 'object',
                additionalProperties: false,
                required: ['mode'],
                properties: {
                  mode: { type: 'string', enum: ['command', 'file', 'attest'] },
                  argv: { type: 'array', items: { type: 'string' }, description: 'command mode: argv array, no shell.' },
                  expectExit: { type: 'integer', description: 'command mode: required exit code, default 0.' },
                  path: { type: 'string', description: 'file mode: workspace-relative path whose hash is pinned.' },
                  timeoutMs: { type: 'integer', description: 'command mode: per-run budget, capped by config.' },
                },
              },
            },
          },
        },
        dir: DIR_PROP,
        id: { type: 'string', description: 'Optional explicit gate id.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          gate: { type: 'string' },
          dir: { type: 'string' },
          path: { type: 'string' },
          obligations: { type: 'integer' },
        },
      },
      render: (_args, value) => [
        { type: 'text', text: `Gate ${value.gate} opened with ${value.obligations} obligation(s) at ${value.path}` },
      ],
    },
    execute(args, exec) {
      const dir = workspaceDir(ctx, exec, args.dir)
      const attest = (args.obligations ?? []).filter((item) => item?.expect?.mode === 'attest')
      if (attest.length > 0) {
        throw new Error(
          `attest obligations can never satisfy a gate (self-reports never count): ${attest.map((item) => item.id).join(', ')}. ` +
            'Declare a command or a file; record a claim as gate_prove note instead.',
        )
      }
      const gate = core.createGate({ id: args.id, title: args.title, dir, obligations: args.obligations })
      core.saveGate(dir, gate, ledgerDir)
      return {
        gate: gate.id,
        dir,
        path: core.gateStatePath(dir, gate.id, ledgerDir),
        obligations: gate.obligations.length,
      }
    },
  })

  register({
    name: 'gate_prove',
    description:
      'Prove one declared obligation by running its declared command or hashing its declared file. This tool runs the proof itself and records exit facts plus a workspace fingerprint; a claim written by the model is recorded as weak and never satisfies the obligation.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['gate', 'obligation'],
      properties: {
        gate: { type: 'string' },
        obligation: { type: 'string' },
        note: { type: 'string', description: 'Optional context stored beside the evidence.' },
        dir: DIR_PROP,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          gate: { type: 'string' },
          obligation: { type: 'string' },
          mode: { type: 'string' },
          met: { type: 'boolean' },
          exitCode: { type: 'integer', description: 'Exit code, or -1 when no process exit exists (file/attest).' },
          durationMs: { type: 'integer' },
          weak: { type: 'boolean' },
          stdoutSha256: { type: 'string', description: 'SHA-256 of captured stdout, or of the file, or empty.' },
          outputTail: { type: 'string' },
        },
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: value.weak
            ? `Recorded a self-report for ${value.obligation}; it does not satisfy the gate.`
            : `${value.obligation}: ${value.met ? 'proven' : 'not proven'} (mode ${value.mode}, exit ${String(value.exitCode)}, ${value.durationMs}ms)`,
        },
      ],
    },
    async execute(args, exec) {
      const dir = workspaceDir(ctx, exec, args.dir)
      const gate = core.readGate(dir, args.gate, ledgerDir)
      if (!gate) throw new Error(`unknown gate: ${args.gate}`)
      if (gate.status !== 'open') throw new Error(`gate ${gate.id} is ${gate.status}; nothing to prove`)
      const obligation = gate.obligations.find((item) => item.id === args.obligation)
      if (!obligation) {
        throw new Error(
          `unknown obligation: ${args.obligation}. Declared: ${gate.obligations.map((item) => item.id).join(', ')}`,
        )
      }
      // Fingerprints are taken AFTER the proof runs: a command that writes
      // inside the workspace (a build, a snapshot) must not invalidate itself.
      const base = {
        v: core.LEDGER_SCHEMA,
        ts: core.nowIso(),
        gate: gate.id,
        obligation: obligation.id,
        mode: obligation.expect.mode,
        cwd: dir,
        sessionId: sessionIdOf(exec?.agent),
        note: args.note ?? null,
        weak: false,
      }

      if (obligation.expect.mode === 'command') {
        const result = await runCommand(ctx, obligation.expect, {
          cwd: dir,
          signal: exec?.signal,
          timeoutMs: Math.min(obligation.expect.timeoutMs ?? timeoutMs, timeoutMs),
          maxOutputBytes,
        })
        const facts = commandRecord(result)
        const fingerprint = await core.computeFingerprint(dir)
        core.appendLedger(dir, { ...base, fingerprint, argv: obligation.expect.argv, ...facts }, ledgerDir)
        return {
          gate: gate.id,
          obligation: obligation.id,
          mode: 'command',
          met: facts.exitCode === obligation.expect.expectExit && facts.timedOut !== true,
          exitCode: facts.exitCode ?? -1,
          durationMs: facts.durationMs,
          weak: false,
          stdoutSha256: facts.stdoutSha256 ?? '',
          outputTail: facts.outputTail,
        }
      }

      if (obligation.expect.mode === 'file') {
        const file = resolveInside(dir, obligation.expect.path)
        const hash = core.fileSha256(file)
        if (hash === null) throw new Error(`declared file does not exist: ${obligation.expect.path}`)
        const fingerprint = await core.computeFingerprint(dir)
        core.appendLedger(
          dir,
          { ...base, fingerprint, path: file, fileSha256: hash, stdoutSha256: null, outputTail: '' },
          ledgerDir,
        )
        return {
          gate: gate.id,
          obligation: obligation.id,
          mode: 'file',
          met: true,
          exitCode: -1,
          durationMs: 0,
          weak: false,
          stdoutSha256: hash,
          outputTail: '',
        }
      }

      if (!allowAttest) throw new Error('attest evidence is disabled in this profile; declare a command or file')
      const fingerprint = await core.computeFingerprint(dir)
      core.appendLedger(
        dir,
        { ...base, fingerprint, weak: true, stdoutSha256: null, outputTail: tail(args.note ?? '') },
        ledgerDir,
      )
      return {
        gate: gate.id,
        obligation: obligation.id,
        mode: 'attest',
        met: false,
        exitCode: -1,
        durationMs: 0,
        weak: true,
        stdoutSha256: '',
        outputTail: tail(args.note ?? ''),
      }
    },
  })

  register({
    name: 'gate_verify',
    description:
      'Re-check every obligation of one gate against recorded evidence and the current workspace. Reports blockers such as MISSING_EVIDENCE, COMMAND_FAILED, STALE_EVIDENCE, FILE_CHANGED, and WEAK_ONLY. Runs no commands. With close:true it also closes the gate, and only when this same check passes; a failing check is returned with closed:false and the gate stays open.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['gate'],
      properties: {
        gate: { type: 'string' },
        close: { type: 'boolean', description: 'Close the gate on PASS; a failing check is returned, not written.' },
        dir: DIR_PROP,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          gate: { type: 'string' },
          verdict: { type: 'string' },
          closed: { type: 'boolean' },
          closedAt: { type: 'string' },
          blockers: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                code: { type: 'string' },
                obligation: { type: 'string' },
                detail: { type: 'string' },
              },
            },
          },
          rendered: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.rendered }],
    },
    async execute(args, exec) {
      const dir = workspaceDir(ctx, exec, args.dir)
      const gate = core.readGate(dir, args.gate, ledgerDir)
      if (!gate) throw new Error(`unknown gate: ${args.gate}`)
      if (gate.status === 'retired') {
        return {
          gate: gate.id,
          verdict: 'RETIRED',
          closed: false,
          blockers: [],
          rendered: `Gate ${gate.id} was retired${gate.retiredAt ? ` at ${gate.retiredAt}` : ''}: ${gate.retireReason ?? '(no reason recorded)'}`,
        }
      }
      if (gate.status === 'closed') {
        return {
          gate: gate.id,
          verdict: 'PASS',
          closed: true,
          closedAt: gate.closedAt,
          blockers: [],
          rendered: `Gate ${gate.id} is already closed${gate.closedAt ? ` at ${gate.closedAt}` : ''}.`,
        }
      }
      const fingerprint = await core.computeFingerprint(dir)
      const records = core.readLedger(dir, { ledgerDir, gate: gate.id, limit: 0 })
      const evaluation = core.evaluateGate({ gate, records, fingerprint, allowAttest })
      const rendered = core.renderEvaluation(evaluation)
      if (args.close !== true) {
        return { gate: gate.id, verdict: evaluation.verdict, closed: false, blockers: evaluation.blockers, rendered }
      }
      if (evaluation.verdict !== 'PASS') {
        return {
          gate: gate.id,
          verdict: evaluation.verdict,
          closed: false,
          blockers: evaluation.blockers,
          rendered: `${rendered}\nNot closed: ${evaluation.blockers.length} blocker(s) remain.`,
        }
      }
      const closed = core.closeGate(gate, evaluation, { by: 'agent' })
      core.saveGate(dir, closed, ledgerDir)
      return {
        gate: gate.id,
        verdict: 'PASS',
        closed: true,
        closedAt: closed.closedAt,
        blockers: [],
        rendered: `${rendered}\nGate ${gate.id} closed PASS at ${closed.closedAt}.`,
      }
    },
  })

  register({
    name: 'gate_retire',
    description:
      'Retire a gate that should never close: its proof method is wrong, its work was dropped, or a newer gate supersedes it. Retirement is not a PASS — it removes the gate from the open set so it stops asking for evidence, keeps a mandatory reason, and is written to the ledger as a lifecycle record.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['gate', 'reason'],
      properties: {
        gate: { type: 'string' },
        reason: { type: 'string', description: 'Why this gate is being retired; required and kept for audit.' },
        supersededBy: { type: 'string', description: 'Optional gate id that replaces this one.' },
        dir: DIR_PROP,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          gate: { type: 'string' },
          status: { type: 'string' },
          retiredAt: { type: 'string' },
          supersededBy: { type: 'string' },
        },
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: `Gate ${value.gate} retired${value.supersededBy ? ` (superseded by ${value.supersededBy})` : ''}.`,
        },
      ],
    },
    execute(args, exec) {
      const dir = workspaceDir(ctx, exec, args.dir)
      const gate = core.readGate(dir, args.gate, ledgerDir)
      if (!gate) throw new Error(`unknown gate: ${args.gate}`)
      if (gate.status === 'closed') throw new Error(`gate ${gate.id} is closed; only open gates can be retired`)
      if (gate.status === 'retired') throw new Error(`gate ${gate.id} is already retired`)
      const retired = core.retireGate(gate, {
        reason: args.reason,
        supersededBy: args.supersededBy,
        by: 'agent',
      })
      core.saveGate(dir, retired, ledgerDir)
      core.appendLedger(
        dir,
        {
          v: core.LEDGER_SCHEMA,
          ts: core.nowIso(),
          gate: gate.id,
          action: 'retire',
          reason: retired.retireReason,
          supersededBy: retired.supersededBy ?? null,
          cwd: dir,
          sessionId: sessionIdOf(exec?.agent),
        },
        ledgerDir,
      )
      return {
        gate: gate.id,
        status: retired.status,
        retiredAt: retired.retiredAt,
        ...(retired.supersededBy ? { supersededBy: retired.supersededBy } : {}),
      }
    },
  })

  register({
    name: 'gate_status',
    description:
      'Report gates in the workspace: per-obligation proof state, open or closed, and how many obligations still lack evidence. Set evidence:true to also list the most recent ledger records (time, exit code, hashes) for audit.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        gate: { type: 'string', description: 'Optional gate id; omit to list every gate.' },
        evidence: { type: 'boolean', description: 'Also return the most recent ledger records.' },
        limit: { type: 'integer', description: 'Evidence records to return, default 20, max 100.' },
        dir: DIR_PROP,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          gates: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                status: { type: 'string' },
                met: { type: 'integer' },
                total: { type: 'integer' },
                pending: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          records: {
            type: 'array',
            items:               {
                type: 'object',
                additionalProperties: false,
                properties: {
                  ts: { type: 'string' },
                  gate: { type: 'string' },
                  obligation: { type: 'string' },
                  mode: { type: 'string' },
                  weak: { type: 'boolean' },
                  exitCode: { type: 'integer' },
                  durationMs: { type: 'integer' },
                  stdoutSha256: { type: 'string' },
                  fileSha256: { type: 'string' },
                },
              }
          },
        },
      },
      render: (_args, value) => {
        const lines = value.gates.length === 0
          ? ['No gates in this workspace.']
          : value.gates.map(
              (gate) =>
                `${gate.id} "${gate.title}" ${gate.status}: ${gate.met}/${gate.total} proven${gate.pending.length ? `; unproven: ${gate.pending.join(', ')}` : ''}`,
            )
        if (value.records && value.records.length) {
          lines.push('', 'Evidence:')
          for (const record of value.records) {
            lines.push(
              `${record.ts} ${record.gate}/${record.obligation} ${record.mode} exit=${String(record.exitCode)}${record.weak ? ' WEAK' : ''} sha=${String(record.stdoutSha256 ?? record.fileSha256 ?? '').slice(0, 12)}`,
            )
          }
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    execute(args, exec) {
      const dir = workspaceDir(ctx, exec, args.dir)
      const gates = core.statusOf(dir, { id: args.gate, ledgerDir })
      const payload = {
        gates: gates.map((gate) => ({
          id: gate.id,
          title: gate.title,
          status: gate.status,
          met: gate.met,
          total: gate.total,
          pending: gate.obligations.filter((obligation) => !obligation.proven).map((obligation) => obligation.id),
        })),
      }
      if (args.evidence === true) {
        const limit = Math.min(Math.max(Number.isInteger(args.limit) ? args.limit : 20, 1), 100)
        payload.records = core.readLedger(dir, { ledgerDir, gate: args.gate, limit }).map((record) => ({
          ts: record.ts,
          gate: record.gate,
          obligation: record.obligation,
          mode: record.mode,
          weak: record.weak === true,
          exitCode: typeof record.exitCode === 'number' ? record.exitCode : -1,
          durationMs: typeof record.durationMs === 'number' ? record.durationMs : 0,
          stdoutSha256: typeof record.stdoutSha256 === 'string' ? record.stdoutSha256 : '',
          ...(typeof record.fileSha256 === 'string' ? { fileSha256: record.fileSha256 } : {}),
        }))
      }
      return payload
    },
  })

  ctx.effect(() => () => {
    for (const entry of reminders.values()) {
      safeDispose(entry.disposeContext)
      safeDispose(entry.disposePreStep)
    }
    reminders.clear()
    for (const dispose of sections.values()) safeDispose(dispose)
    sections.clear()
  })

  // A reload must re-arm agents that already exist, otherwise the session
  // keeps the previous module's closures (observed: stale reminder text).
  try {
    const agents = ctx.get?.('agents')
    for (const agent of agents?.list?.() ?? []) attachReminder(agent)
  } catch {
    // The list is best-effort; new agents are armed by agent/created.
  }

  log(`[dsh-gate] loaded: ledger=${ledgerDir} attest=${allowAttest}`)
}
