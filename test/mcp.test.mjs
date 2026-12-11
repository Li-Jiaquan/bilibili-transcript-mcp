import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const mcpEntry = path.join(repoRoot, 'bin', 'mcp-server.mjs')

test('MCP server handles initialize, tools/list, and graceful stdin EOF with in-flight calls', async () => {
  const proc = spawn(process.execPath, [mcpEntry], { stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  proc.stdout.on('data', (d) => (stdout += d.toString('utf8')))
  proc.stderr.on('data', (d) => (stderr += d.toString('utf8')))

  const send = (obj) => proc.stdin.write(JSON.stringify(obj) + '\n')
  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0.1' } },
  })
  send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  send({ jsonrpc: '2.0', id: 3, method: 'ping', params: {} })
  // Close stdin immediately to verify inFlight graceful exit does not drop responses!
  proc.stdin.end()

  const exitCode = await new Promise((resolve) => proc.once('close', resolve))
  assert.equal(exitCode, 0, `stderr: ${stderr}`)
  const msgs = stdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line))

  assert.equal(msgs.length, 3)
  assert.equal(msgs[0].id, 1)
  assert.equal(msgs[0].result.protocolVersion, '2025-03-26')
  assert.deepEqual(
    msgs[1].result.tools.map((t) => t.name),
    ['fetch_bilibili_transcript', 'extract_bilibili_hardsub', 'open_bilibili_browser', 'check_bilibili_status'],
  )
  assert.equal(msgs[2].id, 3)
})
