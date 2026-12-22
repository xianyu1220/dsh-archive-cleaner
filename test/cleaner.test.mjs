import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  directorySize,
  formatBytes,
  groupRows,
  isPathInside,
  isSessionId,
  listSessionDirs,
  readProjectionRow,
  removeProjectionRow,
  removeSessionDirs,
} from '../lib/cleaner.js'

const SESSION = 'session-4ab687b9-608d-4e19-a7fa-4d167f45e354'

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'archive-cleaner-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  return root
}

test('isSessionId accepts only safe ids', () => {
  assert.equal(isSessionId(SESSION), true)
  assert.equal(isSessionId('mnemon-review-v1-99eb68d0-834c-4024-aa5b-12a15ebe269f'), true)
  assert.equal(isSessionId('../../etc'), false)
  assert.equal(isSessionId('a b'), false)
  assert.equal(isSessionId(''), false)
  assert.equal(isSessionId(42), false)
  assert.equal(isSessionId('-leading'), false)
})

test('isPathInside rejects escapes and the parent itself', () => {
  const parent = join('C:', 'root', 'sessions')
  assert.equal(isPathInside(parent, join(parent, 'a', 'b')), true)
  assert.equal(isPathInside(parent, parent), false)
  assert.equal(isPathInside(parent, join(parent, '..', 'other')), false)
  assert.equal(isPathInside(parent, join('C:', 'other')), false)
})

test('directorySize sums files recursively', async (t) => {
  const root = await workspace(t)
  await mkdir(join(root, 'nested'), { recursive: true })
  await writeFile(join(root, 'a.txt'), 'hello')
  await writeFile(join(root, 'nested', 'b.txt'), 'world!')
  const measured = await directorySize(root)
  assert.equal(measured.bytes, 11)
  assert.ok(measured.mtimeMs > 0)
  const missing = await directorySize(join(root, 'nope'))
  assert.deepEqual(missing, { bytes: 0, mtimeMs: 0 })
})

test('listSessionDirs finds the id in any workspace folder', async (t) => {
  const root = await workspace(t)
  const sessionsRoot = join(root, 'sessions')
  await mkdir(join(sessionsRoot, '--ws-a--', SESSION), { recursive: true })
  await mkdir(join(sessionsRoot, '--ws-b--', 'session-other'), { recursive: true })
  const found = await listSessionDirs(sessionsRoot, SESSION)
  assert.equal(found.length, 1)
  assert.equal(found[0], join(sessionsRoot, '--ws-a--', SESSION))
  assert.deepEqual(await listSessionDirs(sessionsRoot, 'nope'), [])
  assert.deepEqual(await listSessionDirs(join(root, 'missing'), SESSION), [])
  assert.deepEqual(await listSessionDirs(sessionsRoot, '../x'), [])
})

test('removeSessionDirs removes only the requested session', async (t) => {
  const root = await workspace(t)
  const sessionsRoot = join(root, 'sessions')
  await mkdir(join(sessionsRoot, '--ws-a--', SESSION), { recursive: true })
  await mkdir(join(sessionsRoot, '--ws-b--', SESSION), { recursive: true })
  await mkdir(join(sessionsRoot, '--ws-a--', 'session-keep'), { recursive: true })
  assert.equal(await removeSessionDirs(sessionsRoot, SESSION), 2)
  assert.deepEqual(await listSessionDirs(sessionsRoot, SESSION), [])
  assert.equal((await listSessionDirs(sessionsRoot, 'session-keep')).length, 1)
})

test('readProjectionRow extracts title and cwd', async (t) => {
  const root = await workspace(t)
  const cacheRoot = join(root, 'session_projcache', 'sessions')
  await mkdir(cacheRoot, { recursive: true })
  await writeFile(join(cacheRoot, SESSION + '.json'), JSON.stringify({
    version: 1,
    record: {
      identity: { cwd: 'C:\\work', createdAt: 1700000000000 },
      rows: { title: { ver: 1, seq: 3, val: '测试会话' } },
    },
  }))
  const row = await readProjectionRow(cacheRoot, SESSION)
  assert.deepEqual(row, { title: '测试会话', cwd: 'C:\\work', createdAt: 1700000000000 })
  assert.equal(await readProjectionRow(cacheRoot, 'session-missing'), null)

  await writeFile(join(cacheRoot, SESSION + '.json'), '{ not json')
  assert.equal(await readProjectionRow(cacheRoot, SESSION), null)
})

test('removeProjectionRow deletes only an existing row', async (t) => {
  const root = await workspace(t)
  const cacheRoot = join(root, 'session_projcache', 'sessions')
  await mkdir(cacheRoot, { recursive: true })
  await writeFile(join(cacheRoot, SESSION + '.json'), '{}')
  assert.equal(await removeProjectionRow(cacheRoot, SESSION), true)
  assert.equal(await removeProjectionRow(cacheRoot, SESSION), false)
})

test('groupRows keeps stable order and totals bytes', () => {
  const groups = groupRows([
    { id: 'a', workspaceId: 'ws-1', workspaceTitle: '工作区一', bytes: 10 },
    { id: 'b', workspaceId: 'ws-2', workspaceTitle: '工作区二', bytes: 5 },
    { id: 'c', workspaceId: 'ws-1', workspaceTitle: '工作区一', bytes: 7 },
    { id: 'd', workspaceId: null, workspaceTitle: '未分组', bytes: 1 },
  ])
  assert.deepEqual(groups.map((group) => group.workspaceTitle), ['工作区一', '工作区二', '未分组'])
  assert.deepEqual(groups.map((group) => group.rows.length), [2, 1, 1])
  assert.deepEqual(groups.map((group) => group.bytes), [17, 5, 1])
})

test('formatBytes renders readable sizes', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(1024), '1.0 KB')
  assert.equal(formatBytes(20.5 * 1024 * 1024), '20.5 MB')
  assert.equal(formatBytes(150 * 1024 * 1024), '150 MB')
  assert.equal(formatBytes(3 * 1024 * 1024 * 1024), '3.0 GB')
})
