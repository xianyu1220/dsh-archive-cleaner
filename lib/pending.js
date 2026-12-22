/**
 * Deferred-cleanup bookkeeping for the archive cleaner.
 *
 * DSH keeps recently used Sessions resident in `ctx.sessions`, and a resident
 * Session is still returned by `sessions.list()` even after its log files are
 * gone. Detaching such a Session from its workspace right away makes it
 * reappear under "Ungrouped" until the process restarts, so the plugin keeps
 * the accounting and archive marker and retries the registry edits on the next
 * startup, when the Session is no longer resident.
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { isSessionId } from './cleaner.js'

/**
 * Path of the pending-cleanup file.
 * @param {string} home - harness home directory.
 * @returns {string} absolute file path.
 */
export function pendingFile(home) {
  return join(home, 'storages', 'archive-cleaner', 'pending.json')
}

/**
 * Read the pending Session ids; a missing or malformed file reads as empty.
 * @param {string} home - harness home directory.
 * @returns {Promise<string[]>} validated pending ids.
 */
export async function readPending(home) {
  let text
  try {
    text = await readFile(pendingFile(home), 'utf8')
  } catch {
    return []
  }
  try {
    const document = JSON.parse(text)
    const ids = Array.isArray(document?.ids) ? document.ids : []
    return [...new Set(ids.filter((id) => isSessionId(id)))]
  } catch {
    return []
  }
}

/**
 * Replace the pending Session ids; an empty list removes the file.
 * @param {string} home - harness home directory.
 * @param {string[]} ids - pending ids.
 * @returns {Promise<void>} resolution after durability.
 */
export async function writePending(home, ids) {
  const file = pendingFile(home)
  const unique = [...new Set(ids.filter((id) => isSessionId(id)))]
  if (unique.length === 0) {
    await rm(file, { force: true })
    return
  }
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify({ ids: unique }, null, 2), 'utf8')
}

/**
 * Add one id to the pending set, keeping existing entries.
 * @param {string} home - harness home directory.
 * @param {string} sessionId - session to defer.
 * @returns {Promise<void>} resolution after durability.
 */
export async function addPending(home, sessionId) {
  const current = await readPending(home)
  if (current.includes(sessionId)) return
  await writePending(home, [...current, sessionId])
}
