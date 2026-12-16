import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { realpathSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'

test('classic preset on a clean HOME routes review → implementation → acceptance with bundled adapters', { timeout: 20000 }, async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'studio clean ')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  // New installs default to codex-lead; this test covers the classic adapters.
  mkdirSync(join(home, '.triad-studio'), { recursive: true })
  writeFileSync(join(home, '.triad-studio', 'config.json'), JSON.stringify({ roles: { preset: 'classic' } }))
  const stub = (name, code) => {
    const file = join(home, name + '.mjs')
    writeFileSync(file, '#!/usr/bin/env node\nimport fs from "node:fs";\n' + code, {mode: 0o700})
    return file
  }
  const agy = stub('agy', `
    const arg = process.argv.at(-1)
    if (!process.argv.includes('-p')) process.exit(0)
    if (process.argv.includes('--dangerously-skip-permissions')) process.exit(2)
    if (process.argv.join(' ').includes('--model claude-')) console.log('KEEP_NAV')
    else if (arg.includes('# 执行报告') && arg.includes('NAV_OK')) console.log(JSON.stringify({route:'direct', reply:'REVIEW_OK'}))
    else console.log(JSON.stringify({ route:'review_then_code', reply:'Start', claudePrompt:'Review', codexPrompt:'Build' }))
  `)
  const codex = stub('codex', `
    const args = process.argv
    if (args.includes('--version')) process.exit(0)
    if (!args.includes('workspace-write') || args.includes('danger-full-access')) process.exit(2)
    const prompt = fs.readFileSync(0, 'utf8')
    if (!prompt.includes('KEEP_NAV') || !prompt.includes('Build')) process.exit(3)
    fs.writeFileSync(args[args.indexOf('-o')+1], 'NAV_OK')
  `)
  const net = createServer().listen(0, '127.0.0.1')
  await once(net, 'listening')
  const port = net.address().port
  await new Promise(done => net.close(done))
  const child = spawn(process.execPath, ['dist-server/index.js'], {
    env: {PATH:process.env.PATH, HOME:home, PORT:String(port), AGY_BIN:agy, CODEX_BIN:codex},stdio:['ignore','pipe','inherit']
  })
  t.after(() => child.kill())
  await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) })
  const base = 'http://127.0.0.1:' + port + '/api/'
  assert.equal((await fetch(base + 'config', { headers:{Origin:'http://127.0.0.1:9999'} })).status, 403)
  const taskId = 'chat-' + randomUUID()
  const response = await fetch(base + 'intervene', { method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({ taskId, taskType:'event', text:'Build my menu', newChat:true, projectName:'App' }) })
  const result = await response.json()
  assert.equal(result.routedTo, 'review_then_code', JSON.stringify(result))
  const data = join(home, '.triad-studio')
  const record = join(data, 'interventions', taskId + '.jsonl')
  for (let i=0; i<100; i++) {
    if (readFileSync(record,'utf8').includes('REVIEW_OK')) break
    await delay(100)
  }
  const meta = JSON.parse(readFileSync(join(data,'jobs',result.jobId,'meta.json'),'utf8'))
  assert.equal(meta.status,'completed')
  assert.equal(meta.cwd,join(home,'Documents','Triad Studio','App'))
  assert.ok(readFileSync(record,'utf8').includes('REVIEW_OK'))
})
