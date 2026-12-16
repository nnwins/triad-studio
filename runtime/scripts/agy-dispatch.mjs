import { fork, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TRI_BODY_DIR, atomicWriteJson } from './tri-body-telemetry.mjs'

// Runs one agy executor turn for Studio. Like codex-dispatch.mjs, a detached
// worker owns the job so it survives a Studio restart. Studio passes a JSON
// spec: { summary, model, effort, mode, autoApprove, prompt, turnId,
// resume?: { jobId, conversationId, resumeId, phase }, resumedFrom? }.
function resolveAgyBin() {
  const local = join(homedir(), '.local', 'bin', 'agy')
  if (process.env.AGY_BIN && existsSync(process.env.AGY_BIN)) return process.env.AGY_BIN
  return existsSync(local) ? local : 'agy'
}

const readMeta = path => JSON.parse(readFileSync(path, 'utf8'))

if (!process.send) {
  const [flag, raw] = process.argv.slice(2)
  if (flag !== '--spec' || !raw) throw new Error('Expected --spec <json>')
  const worker = fork(fileURLToPath(import.meta.url), [], { detached: true, stdio: 'ignore' })
  worker.send(JSON.parse(raw))
  const ready = once(worker, 'message')
  const failed = once(worker, 'exit').then(() => { throw new Error('Cannot start agy worker') })
  const [id] = await Promise.race([ready, failed])
  console.log('Job ID:', id)
  worker.disconnect()
  worker.unref()
} else {
  const [spec] = await once(process, 'message')
  const id = spec.resume?.jobId ?? 'task-' + randomUUID()
  const dir = join(TRI_BODY_DIR, 'jobs', id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const metaPath = join(dir, 'meta.json')
  const logPath = join(dir, 'agy.log')
  const outputPath = join(dir, 'output.txt')

  const args = ['--model', spec.model, '--effort', spec.effort, '--mode', spec.mode]
  if (spec.autoApprove) args.push('--dangerously-skip-permissions')
  args.push('--output-format', 'stream-json')
  if (spec.resume) args.push('--conversation', spec.resume.conversationId)
  // The prompt goes into the log, not the metadata, the same way Codex jobs record it.
  appendFileSync(logPath, JSON.stringify({ event: 'triad_prompt', ts: new Date().toISOString(), prompt: spec.prompt }) + '\n', { mode: 0o600 })
  const child = spawn(resolveAgyBin(), [...args, '-p', spec.prompt], { stdio: ['ignore', 'pipe', 'pipe'] })

  let stdout = ''
  let stderr = ''
  child.stdout.on('data', d => { stdout += d; appendFileSync(logPath, d) })
  child.stderr.on('data', d => {
    stderr += d
    appendFileSync(logPath, JSON.stringify({ event: 'triad_stderr', text: String(d) }) + '\n')
  })
  const stopped = new Promise(resolve => {
    child.on('error', err => { stderr += err.message; resolve(null) })
    child.on('close', code => resolve(code))
  })

  const meta = spec.resume
    ? { ...readMeta(metaPath), studioResumeId: spec.resume.resumeId, status: 'running', phase: spec.resume.phase,
        pid: child.pid, finishedAt: undefined, exitCode: undefined, deniedActions: undefined }
    : { id, studioTurnId: spec.turnId, domain: 'coding', summary: spec.summary, provider: 'agy', role: 'executor',
        model: spec.model, args, kind: 'task', pid: child.pid, cwd: process.cwd(), startedAt: new Date().toISOString(),
        status: 'running', ...(spec.resumedFrom ? { resumedFrom: spec.resumedFrom } : {}) }
  atomicWriteJson(metaPath, meta)
  process.send(id)

  const exitCode = await stopped
  let result = null
  for (const line of stdout.split('\n')) {
    try {
      const event = JSON.parse(line)
      if (event.event === 'result') result = event.result
    } catch { /* partial or non-JSON line */ }
  }
  const response = typeof result?.response === 'string' ? result.response.trim() : ''
  const denied = Array.isArray(result?.denied_actions) ? result.denied_actions : []
  // Headless agy exits 0 and reports success even when it auto-denied a tool,
  // so the result event decides the outcome, not the exit code alone.
  const ok = exitCode === 0 && result && (response || denied.length)
  const output = response || (ok ? '执行者没有给出最终说明，部分操作被拒绝，请人工核对。' : '')
  if (output) writeFileSync(outputPath, output, 'utf8')
  const current = readMeta(metaPath)
  if (current.pid === child.pid && current.status === 'running') {
    atomicWriteJson(metaPath, {
      ...current,
      status: ok ? 'completed' : 'failed',
      phase: !ok ? `agy exited ${exitCode ?? 1}${stderr.trim() ? ': ' + stderr.trim().split('\n')[0].slice(0, 200) : ''}`
        : denied.length ? 'needs review' : 'done',
      exitCode: exitCode ?? 1,
      finishedAt: new Date().toISOString(),
      ...(denied.length ? { deniedActions: denied.map(a => ({ action: String(a.action ?? ''), displayName: String(a.display_name ?? '') })) } : {})
    })
  }
}
