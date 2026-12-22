import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { purgeSession } from '../index.js'
import { pendingFile } from '../lib/pending.js'

const SESSION = 'session-4ab687b9-608d-4e19-a7fa-4d167f45e354'
const WORKSPACE = 'ws-1'

async function home(t) {
  const root = await mkdtemp(join(tmpdir(), 'archive-cleaner-host-'))
  t.after(async () => {
    delete process.env.DSH_HOME
    await rm(root, { recursive: true, force: true })
  })
  process.env.DSH_HOME = root
  await mkdir(join(root, 'sessions', '--ws--', SESSION), { recursive: true })
  await writeFile(join(root, 'sessions', '--ws--', SESSION, 'session.v4.jsonl'), '{}')
  await mkdir(join(root, 'storages', 'session_projcache', 'sessions'), { recursive: true })
  await writeFile(join(root, 'storages', 'session_projcache', 'sessions', SESSION + '.json'), '{}')
  return root
}

function fakeContext({ resident, archived, archiveThrows = false }) {
  const calls = { archived: [], unarchived: [], detached: [], unpinned: [] }
  const workspace = {
    id: WORKSPACE,
    title: '测试工作区',
    path: '/tmp/ws',
    sessionIds: [SESSION],
    detachSession: async (id) => { calls.detached.push(id) },
  }
  return {
    calls,
    ctx: {
      sessions: { get: (id) => (resident && id === SESSION ? { id } : undefined) },
      workspaceRegistry: {
        get archivedSessionIds() { return archived ? [SESSION] : [] },
        get pinnedSessionIds() { return [] },
        list: () => [workspace],
        archiveSession: async (id) => {
          if (archiveThrows) throw Object.assign(new Error('active'), { name: 'WorkspaceActiveSessionError' })
          calls.archived.push(id)
        },
        unarchiveSession: async (id) => { calls.unarchived.push(id) },
        unpinSession: async (id) => { calls.unpinned.push(id) },
      },
    },
  }
}

test('resident session: archived to hide, files removed, cleanup deferred', async (t) => {
  const root = await home(t)
  const { ctx, calls } = fakeContext({ resident: true, archived: false })
  const result = await purgeSession(ctx, SESSION, { requireArchived: false })
  assert.equal(result.ok, true)
  assert.equal(result.deferred, true)
  assert.equal(result.hidden, true)
  assert.deepEqual(calls.archived, [SESSION], 'archiving hides the row immediately')
  assert.deepEqual(calls.unarchived, [], 'the marker waits for the deferred pass')
  assert.equal(result.removedDirs, 1)
  const pending = JSON.parse(await readFile(pendingFile(root), 'utf8'))
  assert.deepEqual(pending.ids, [SESSION])
})

test('resident session with running work is refused and left untouched', async (t) => {
  const root = await home(t)
  const { ctx, calls } = fakeContext({ resident: true, archived: false, archiveThrows: true })
  const result = await purgeSession(ctx, SESSION, { requireArchived: false })
  assert.equal(result.ok, false)
  assert.match(result.reason, /仍在运行/)
  assert.deepEqual(calls.archived, [])
  const leftover = join(root, 'sessions', '--ws--', SESSION, 'session.v4.jsonl')
  await readFile(leftover, 'utf8')
})

test('idle non-resident session finishes immediately', async (t) => {
  const root = await home(t)
  const { ctx, calls } = fakeContext({ resident: false, archived: true })
  const result = await purgeSession(ctx, SESSION, { requireArchived: true })
  assert.equal(result.ok, true)
  assert.equal(result.deferred, false)
  assert.deepEqual(calls.unarchived, [SESSION])
  assert.deepEqual(calls.detached, [SESSION])
  await assert.rejects(readFile(pendingFile(root), 'utf8'))
})

test('archive-only deletion refuses a session outside the archive set', async (t) => {
  await home(t)
  const { ctx } = fakeContext({ resident: false, archived: false })
  const result = await purgeSession(ctx, SESSION, { requireArchived: true })
  assert.equal(result.ok, false)
  assert.match(result.reason, /不在归档集合/)
})

test('invalid ids are rejected before touching storage', async () => {
  const { ctx } = fakeContext({ resident: false, archived: false })
  const result = await purgeSession(ctx, '../escape', { requireArchived: false })
  assert.equal(result.ok, false)
  assert.match(result.reason, /非法的会话 ID/)
})
