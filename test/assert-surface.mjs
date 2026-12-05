/**
 * Surface assertion for the published tool set.
 *
 * Reads the host half and asserts the exact tool names, in order. Kept as a
 * file instead of an inline `node -e` so callers (gate obligations, CI) use a
 * single-quoted argv with no nested JSON escaping.
 *
 *   node test/assert-surface.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const expected = ['gate_open', 'gate_prove', 'gate_verify', 'gate_retire', 'gate_status']
const here = path.dirname(fileURLToPath(import.meta.url))
const source = fs.readFileSync(path.join(here, '..', 'index.js'), 'utf8')
const actual = [...source.matchAll(/name: '(gate_[a-z_]+)'/g)].map((match) => match[1])

const ok = actual.length === expected.length && actual.every((name, index) => name === expected[index])
console.log(JSON.stringify({ ok, expected, actual }))
process.exit(ok ? 0 : 1)
