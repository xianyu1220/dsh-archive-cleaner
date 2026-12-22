import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  addPending,
  pendingFile,
  readPending,
  writePending,
} from '../lib/pending.js'

const SESSION_A = 'session-4ab687b9-608d-4e19-a7fa-4d167f45e354'
const SESSION_B = 'mnemon-review-v1-99eb68d0-834c-4024-aa5b-12a15ebe269f'

async function home(t) {
  const root = await mkdtemp(join(tmpdir(), 'archive-cleaner-pending-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  return root
}

test('pendingFile lives under storages/archive-cleaner', async (t) => {
  const root = await home(t)
  assert.equal(pendingFile(root), join(root, 'storages', 'archive-cleaner', 'pending.json'))
})

test('readPending reads missing and malformed files as empty', async (t) => {
  const root = await home(t)
  assert.deepEqual(await readPending(root), [])
  await writePending(root, [SESSION_A])
  const file = pendingFile(root)
  const raw = await readFile(file, 'utf8')
  assert.match(raw, new RegExp(SESSION_A))
  assert.deepEqual(await readPending(root), [SESSION_A])
})

test('writePending drops invalid ids and removes an empty file', async (t) => {
  const root = await home(t)
  await writePending(root, [SESSION_A, '../escape', SESSION_A])
  assert.deepEqual(await readPending(root), [SESSION_A])
  await writePending(root, [])
  assert.deepEqual(await readPending(root), [])
})

test('addPending appends once and keeps order', async (t) => {
  const root = await home(t)
  await addPending(root, SESSION_A)
  await addPending(root, SESSION_B)
  await addPending(root, SESSION_A)
  assert.deepEqual(await readPending(root), [SESSION_A, SESSION_B])
})
