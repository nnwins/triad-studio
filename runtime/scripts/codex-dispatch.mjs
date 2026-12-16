import { fork, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TRI_BODY_DIR, atomicWriteJson } from './tri-body-telemetry.mjs'

// Keep the job alive across a Studio restart. A worker owns its log and
// reports the ID only once the server can read a complete metadata file.
if (!process.send) {
  const [domainFlag, domain, summaryFlag, summary, action, ...rest] = process.argv.slice(2)
  if (domainFlag !== '--domain' || summaryFlag !== '--summary' || action !== 'task' || rest.at(-2) !== '--background') {
    throw new Error('Expected a Studio background task')
  }
  const worker = fork(fileURLToPath(import.meta.url), [], { detached: true, stdio: 'ignore' })
  worker.send({ domain, summary, write: rest.length === 3 && rest[0] === '--write', prompt: rest.at(-1) })
  const ready = once(worker, 'message')
  const failed = once(worker, 'exit').then(() => { throw new Error('Cannot start Codex worker') })
  const [id] = await Promise.race([ready, failed])
  console.log('Job ID:', id)
  worker.disconnect()
  worker.unref()
} else {
  const [{ domain, summary, write, prompt }] = await once(process, 'message')
  const id = 'task-' + randomUUID()
  const dir = join(TRI_BODY_DIR, 'jobs', id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const metaPath = join(dir, 'meta.json')
  const args = ['exec', '--skip-git-repo-check', '--sandbox', write ? 'workspace-write' : 'read-only', '-o', join(dir, 'output.txt'), '-']
  const fd = openSync(join(dir, 'codex.log'), 'a', 0o600)
  const shim = fileURLToPath(new URL('./codex-exec-shim.mjs', import.meta.url))
  const child = spawn(process.execPath, [shim, ...args], { stdio: ['pipe', fd, fd] })
  closeSync(fd)
  const stopped = once(child, 'close')
  child.stdin.on('error', () => {}) // A missing CLI can close stdin early.
  child.stdin.end(prompt)
  // Classic jobs keep their original metadata; role-driven jobs also record who ran them.
  const roleMeta = process.env.TRIAD_CODEX_MODEL ? { provider: 'codex', role: 'executor', model: process.env.TRIAD_CODEX_MODEL } : {}
  const resumedFrom = process.env.TRIAD_RESUMED_FROM ? { resumedFrom: process.env.TRIAD_RESUMED_FROM } : {}
  const meta = { id, studioTurnId: process.env.TRIAD_STUDIO_TURN, domain, summary, args, kind: 'task',
    pid: child.pid, cwd: process.cwd(), startedAt: new Date().toISOString(), status: 'running', ...roleMeta, ...resumedFrom }
  atomicWriteJson(metaPath, meta)
  process.send(id)
  const [exitCode] = await stopped
  const current = JSON.parse(readFileSync(metaPath, 'utf8'))
  if (current.pid === child.pid && current.status === 'running' && !current.studioResumeId) {
    atomicWriteJson(metaPath, { ...meta, status: exitCode === 0 ? 'completed' : 'failed',
      exitCode, finishedAt: new Date().toISOString() })
  }
}
