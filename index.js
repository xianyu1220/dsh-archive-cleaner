/**
 * Host half of the archive cleaner bundle.
 *
 * Lists the registry's archived sessions with their on-disk footprint and
 * permanently deletes the selected ones: session log directories, the
 * projection-cache row, the workspace accounting entry, and the archive
 * marker. Workspace accounting and the archive marker go through the public
 * `workspaceRegistry` surface so nothing in `workspace.json` is hand-edited.
 *
 * Routes:
 *   GET  /plugins/archive-cleaner/state
 *   POST /plugins/archive-cleaner/delete   { sessionIds: string[] }
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  groupRows,
  isSessionId,
  listSessionDirs,
  directorySize,
  readProjectionRow,
  removeProjectionRow,
  removeSessionDirs,
} from './lib/cleaner.js'
import { addPending, readPending, writePending } from './lib/pending.js'

/** Services this plugin needs before `apply` runs. */
export const inject = ['webServer', 'workspaceRegistry', 'sessions']

const STATE_ROUTE = '/plugins/archive-cleaner/state'
const DELETE_ROUTE = '/plugins/archive-cleaner/delete'
const DELETE_SESSION_ROUTE = '/plugins/archive-cleaner/delete-session'
const MAX_BODY_BYTES = 256 * 1024

/**
 * Resolve the harness home the same way the rest of DSH does: an explicit
 * `$DSH_HOME` wins, otherwise `~/.dsh`.
 * @returns {string} absolute home directory.
 */
function resolveHome() {
  const configured = (process.env.DSH_HOME ?? '').trim()
  return configured === '' ? join(homedir(), '.dsh') : configured
}

/** @returns {{ home: string, sessionsRoot: string, cacheRoot: string }} storage roots. */
function storageRoots() {
  const home = resolveHome()
  return {
    home,
    sessionsRoot: join(home, 'sessions'),
    cacheRoot: join(home, 'storages', 'session_projcache', 'sessions'),
  }
}

/**
 * Answer one request with JSON.
 * @param {import('node:http').ServerResponse} res - response.
 * @param {number} status - HTTP status.
 * @param {unknown} payload - JSON-serializable body.
 */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(body)
}

/**
 * Whether the request may mutate state: same-origin browser calls pass, and
 * requests without an Origin header (local tools) pass because the listener is
 * loopback-bound by default.
 * @param {import('node:http').IncomingMessage} req - request.
 * @returns {boolean} true when accepted.
 */
function passesOriginCheck(req) {
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin === '') return true
  const host = req.headers.host
  if (typeof host !== 'string' || host === '') return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/**
 * Read and parse a bounded JSON request body.
 * @param {import('node:http').IncomingMessage} req - request.
 * @returns {Promise<unknown>} parsed body.
 */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * Build the page snapshot: archived sessions, their workspaces, and totals.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context.
 * @returns {Promise<object>} snapshot.
 */
async function collectState(ctx) {
  const { sessionsRoot, cacheRoot } = storageRoots()
  const pending = new Set(await readPending(resolveHome()))
  const workspaces = ctx.workspaceRegistry.list().map((workspace) => ({
    id: workspace.id,
    title: workspace.title,
    path: workspace.path,
    sessionIds: [...workspace.sessionIds],
  }))
  const archived = [...ctx.workspaceRegistry.archivedSessionIds].filter((sessionId) => !pending.has(sessionId))
  const rows = []
  for (const sessionId of archived) {
    const dirs = await listSessionDirs(sessionsRoot, sessionId)
    const projection = await readProjectionRow(cacheRoot, sessionId)
    const owner = workspaces.find((workspace) => workspace.sessionIds.includes(sessionId))
    let bytes = 0
    let lastActivityMs = 0
    for (const dir of dirs) {
      const measured = await directorySize(dir)
      bytes += measured.bytes
      if (measured.mtimeMs > lastActivityMs) lastActivityMs = measured.mtimeMs
    }
    rows.push({
      id: sessionId,
      title: projection?.title ?? null,
      cwd: projection?.cwd ?? owner?.path ?? null,
      workspaceId: owner?.id ?? null,
      workspaceTitle: owner?.title ?? '未分组',
      bytes,
      lastActivityMs,
      logDirs: dirs.length,
    })
  }
  const totalBytes = rows.reduce((sum, row) => sum + row.bytes, 0)
  return {
    ok: true,
    rows,
    groups: groupRows(rows),
    totalBytes,
    archivedCount: rows.length,
    home: resolveHome(),
  }
}

/**
 * Whether the Session is currently resident in `ctx.sessions`. A resident
 * Session is still listed by `sessions.list()` after its files are gone, so
 * registry edits for it must wait for the next startup.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context.
 * @param {string} sessionId - session id.
 * @returns {boolean} true when resident.
 */
function isResident(ctx, sessionId) {
  try {
    return ctx.sessions.get(sessionId) !== undefined
  } catch {
    return false
  }
}

/**
 * Apply the registry edits for one already-deleted Session: archive marker,
 * workspace accounting, and pin.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context.
 * @param {string} sessionId - session id.
 * @returns {Promise<{ detached: number, unpinned: boolean }>} applied edits.
 */
async function releaseRegistry(ctx, sessionId) {
  if (ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)) {
    await ctx.workspaceRegistry.unarchiveSession(sessionId)
  }
  let detached = 0
  for (const workspace of ctx.workspaceRegistry.list()) {
    if (!workspace.sessionIds.includes(sessionId)) continue
    await workspace.detachSession(sessionId)
    detached += 1
  }
  let unpinned = false
  try {
    if (ctx.workspaceRegistry.pinnedSessionIds.includes(sessionId)) {
      await ctx.workspaceRegistry.unpinSession(sessionId)
      unpinned = true
    }
  } catch {
    // A stale pin never blocks the deletion of the session itself.
  }
  return { detached, unpinned }
}

/**
 * Retry the deferred registry edits left behind by earlier deletions. Runs
 * once per plugin activation: a Session that is resident again is skipped and
 * stays pending for the next start.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context.
 * @returns {Promise<void>} resolution after the pending file is rewritten.
 */
async function finalizePending(ctx) {
  const home = resolveHome()
  let ids
  try {
    ids = await readPending(home)
  } catch {
    return
  }
  if (ids.length === 0) return
  const { sessionsRoot, cacheRoot } = storageRoots()
  const remaining = []
  for (const sessionId of ids) {
    if (isResident(ctx, sessionId)) {
      remaining.push(sessionId)
      continue
    }
    try {
      // A resident Session can rewrite its projection-cache row after the
      // deletion, so the cache is swept again here.
      await removeSessionDirs(sessionsRoot, sessionId)
      await removeProjectionRow(cacheRoot, sessionId)
      await releaseRegistry(ctx, sessionId)
    } catch {
      remaining.push(sessionId)
    }
  }
  try {
    await writePending(home, remaining)
  } catch {
    // The pending file is best effort; a lost write only repeats the work.
  }
}

/**
 * Finish the deferred cleanup for one id as soon as it leaves memory.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context.
 * @param {string} sessionId - disposed session id.
 * @returns {Promise<void>} resolution after the pending file is rewritten.
 */
async function finalizeOne(ctx, sessionId) {
  if (!isSessionId(sessionId) || isResident(ctx, sessionId)) return
  const home = resolveHome()
  let ids
  try {
    ids = await readPending(home)
  } catch {
    return
  }
  if (!ids.includes(sessionId)) return
  try {
    const { sessionsRoot, cacheRoot } = storageRoots()
    await removeSessionDirs(sessionsRoot, sessionId)
    await removeProjectionRow(cacheRoot, sessionId)
    await releaseRegistry(ctx, sessionId)
    await writePending(home, ids.filter((id) => id !== sessionId))
  } catch {
    // Stays pending; the activation pass retries it.
  }
}

/**
 * Permanently delete one session: its log directories, projection-cache row,
 * workspace accounting entry, archive marker, and pin.
 *
 * A Session that is still resident in `ctx.sessions` keeps being listed by the
 * Host even with its files gone, so it is archived first: the archive filter
 * hides the row immediately instead of leaving it under "Ungrouped". The
 * registry edits for such a row finish on the next startup, or earlier as soon
 * as the Session stops being resident.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context.
 * @param {string} sessionId - session to purge.
 * @param {{ requireArchived: boolean }} options - when true, only archived sessions qualify.
 * @returns {Promise<object>} per-session result.
 */
async function purgeSession(ctx, sessionId, options) {
  if (!isSessionId(sessionId)) {
    return { id: sessionId, ok: false, reason: '非法的会话 ID' }
  }
  let archived = ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)
  if (options.requireArchived && !archived) {
    return { id: sessionId, ok: false, reason: '不在归档集合中' }
  }
  const resident = isResident(ctx, sessionId)
  if (resident && !archived) {
    // Hiding the row instantly is only possible through the archive set, and
    // archiving refuses while the Session has work in progress.
    try {
      await ctx.workspaceRegistry.archiveSession(sessionId)
      archived = true
    } catch {
      return { id: sessionId, ok: false, reason: '会话仍在运行，请先停止后再删除' }
    }
  }
  const { sessionsRoot, cacheRoot } = storageRoots()
  const logDirs = (await listSessionDirs(sessionsRoot, sessionId)).length
  const removedDirs = await removeSessionDirs(sessionsRoot, sessionId)
  const removedCache = await removeProjectionRow(cacheRoot, sessionId)
  const hidden = archived
  if (resident) {
    await addPending(resolveHome(), sessionId)
    return {
      id: sessionId, ok: true, deferred: true, hidden, removedDirs, removedCache, detached: 0, unpinned: false, logDirs,
    }
  }
  const { detached, unpinned } = await releaseRegistry(ctx, sessionId)
  return { id: sessionId, ok: true, deferred: false, hidden: false, removedDirs, removedCache, detached, unpinned, logDirs }
}

/**
 * Register the plugin routes.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context.
 */
export function apply(ctx) {
  // Sessions deleted while resident finish their registry cleanup here, on the
  // first activation after a restart. Failures stay pending for the next one.
  void finalizePending(ctx).catch(() => {})

  // A pending row normally completes here: once the Session leaves memory the
  // deferred accounting edits can run without a restart.
  ctx.effect(() => ctx.on('session/disposed', (session) => {
    const sessionId = session && typeof session.id === 'string' ? session.id : undefined
    if (sessionId === undefined) return
    void finalizeOne(ctx, sessionId).catch(() => {})
  }), 'archive-cleaner: finalize on session disposal')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: STATE_ROUTE,
    handler: async (req, res) => {
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, message: '只支持 GET' })
        return
      }
      try {
        await finalizePending(ctx).catch(() => {})
        sendJson(res, 200, await collectState(ctx))
      } catch (error) {
        sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
      }
    },
  }), 'archive-cleaner: state route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: DELETE_ROUTE,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, message: '只支持 POST' })
        return
      }
      if (!passesOriginCheck(req)) {
        sendJson(res, 403, { ok: false, message: '跨源请求被拒绝' })
        return
      }
      let body
      try {
        body = await readJsonBody(req)
      } catch (error) {
        sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
        return
      }
      const requested = Array.isArray(body?.sessionIds) ? body.sessionIds : null
      if (requested === null) {
        sendJson(res, 400, { ok: false, message: '缺少 sessionIds' })
        return
      }
      const results = []
      for (const sessionId of requested.slice(0, 500)) {
        try {
          results.push(await purgeSession(ctx, sessionId, { requireArchived: true }))
        } catch (error) {
          results.push({ id: sessionId, ok: false, reason: String(error?.message ?? error) })
        }
      }
      const failed = results.filter((result) => !result.ok).length
      sendJson(res, 200, {
        ok: failed === 0,
        results,
        deleted: results.length - failed,
        failed,
      })
    },
  }), 'archive-cleaner: delete route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: DELETE_SESSION_ROUTE,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, message: '只支持 POST' })
        return
      }
      if (!passesOriginCheck(req)) {
        sendJson(res, 403, { ok: false, message: '跨源请求被拒绝' })
        return
      }
      let body
      try {
        body = await readJsonBody(req)
      } catch (error) {
        sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
        return
      }
      const sessionId = body?.sessionId
      if (typeof sessionId !== 'string') {
        sendJson(res, 400, { ok: false, message: '缺少 sessionId' })
        return
      }
      try {
        sendJson(res, 200, await purgeSession(ctx, sessionId, { requireArchived: false }))
      } catch (error) {
        sendJson(res, 500, { ok: false, id: sessionId, message: String(error?.message ?? error) })
      }
    },
  }), 'archive-cleaner: delete-session route')
}

/** Test seam: the purge work one deleted Session goes through. */
export { purgeSession }
