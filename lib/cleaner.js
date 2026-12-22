/**
 * Pure helpers for the archive cleaner: session-id validation, path guards,
 * log-directory discovery, size accounting, projection-cache reads, and
 * grouping. No Cordis or HTTP knowledge lives here so the module is unit
 * testable against temporary directories.
 */

import { isAbsolute, join, relative } from 'node:path'
import { readdir, readFile, rm, stat } from 'node:fs/promises'

/** Session ids the plugin is willing to touch. */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/

/**
 * Whether a value is a well-formed session id.
 * @param {unknown} value - candidate id.
 * @returns {boolean} true for a safe id.
 */
export function isSessionId(value) {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value)
}

/**
 * Whether `child` resolves strictly inside `parent` (never equal to it).
 * @param {string} parent - container directory.
 * @param {string} child - candidate path.
 * @returns {boolean} true when the child stays inside the parent.
 */
export function isPathInside(parent, child) {
  if (typeof parent !== 'string' || typeof child !== 'string') return false
  const rel = relative(parent, child)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * `stat` that resolves to null instead of throwing for a missing path.
 * @param {string} path - filesystem path.
 * @returns {Promise<import('node:fs').Stats | null>} stats or null.
 */
export async function statOrNull(path) {
  try {
    return await stat(path)
  } catch {
    return null
  }
}

/**
 * Recursive size of one directory.
 * @param {string} dir - directory to measure.
 * @returns {Promise<{ bytes: number, mtimeMs: number }>} byte total and the newest mtime seen.
 */
export async function directorySize(dir) {
  let bytes = 0
  let mtimeMs = 0
  const info = await statOrNull(dir)
  if (info === null) return { bytes, mtimeMs }
  if (!info.isDirectory()) return { bytes: info.size, mtimeMs: info.mtimeMs }
  mtimeMs = info.mtimeMs
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return { bytes, mtimeMs }
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      const child = await directorySize(full)
      bytes += child.bytes
      if (child.mtimeMs > mtimeMs) mtimeMs = child.mtimeMs
    } else if (entry.isFile()) {
      const child = await statOrNull(full)
      if (child === null) continue
      bytes += child.size
      if (child.mtimeMs > mtimeMs) mtimeMs = child.mtimeMs
    }
  }
  return { bytes, mtimeMs }
}

/**
 * Find every stored directory for one session under the sessions root.
 * Layout is `sessions/<encoded workspace>/<session id>/`, but the workspace
 * segment is never reconstructed here: the root is scanned instead.
 * @param {string} sessionsRoot - the `sessions` directory.
 * @param {string} sessionId - exact directory name to look for.
 * @returns {Promise<string[]>} absolute directories that belong to the id.
 */
export async function listSessionDirs(sessionsRoot, sessionId) {
  if (!isSessionId(sessionId)) return []
  let entries
  try {
    entries = await readdir(sessionsRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const found = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const candidate = join(sessionsRoot, entry.name, sessionId)
    const info = await statOrNull(candidate)
    if (info !== null && info.isDirectory() && isPathInside(sessionsRoot, candidate)) {
      found.push(candidate)
    }
  }
  return found
}

/**
 * Read the title and cwd out of one persisted projection-cache record.
 * @param {string} cacheRoot - `<home>/storages/session_projcache/sessions`.
 * @param {string} sessionId - session id.
 * @returns {Promise<{ title: string | null, cwd: string | null } | null>} metadata or null.
 */
export async function readProjectionRow(cacheRoot, sessionId) {
  if (!isSessionId(sessionId)) return null
  const file = join(cacheRoot, sessionId + '.json')
  if (!isPathInside(cacheRoot, file)) return null
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return null
  }
  try {
    const document = JSON.parse(text)
    const record = document && typeof document === 'object' ? document.record : null
    if (!record || typeof record !== 'object') return null
    const rows = record.rows && typeof record.rows === 'object' ? record.rows : {}
    const title = rows.title && typeof rows.title.val === 'string' ? rows.title.val : null
    const identity = record.identity && typeof record.identity === 'object' ? record.identity : {}
    const cwd = typeof identity.cwd === 'string' && identity.cwd !== '' ? identity.cwd : null
    const createdAt = typeof identity.createdAt === 'number' ? identity.createdAt : null
    return { title, cwd, createdAt }
  } catch {
    return null
  }
}

/**
 * Remove one session's stored log directories, guarded by the sessions root.
 * @param {string} sessionsRoot - the `sessions` directory.
 * @param {string} sessionId - session id whose directories are removed.
 * @returns {Promise<number>} number of directories removed.
 */
export async function removeSessionDirs(sessionsRoot, sessionId) {
  const dirs = await listSessionDirs(sessionsRoot, sessionId)
  let removed = 0
  for (const dir of dirs) {
    if (!isPathInside(sessionsRoot, dir)) continue
    await rm(dir, { recursive: true, force: true })
    removed += 1
  }
  return removed
}

/**
 * Remove one session's projection-cache row, guarded by the cache root.
 * @param {string} cacheRoot - `<home>/storages/session_projcache/sessions`.
 * @param {string} sessionId - session id.
 * @returns {Promise<boolean>} true when a row file existed and was removed.
 */
export async function removeProjectionRow(cacheRoot, sessionId) {
  if (!isSessionId(sessionId)) return false
  const file = join(cacheRoot, sessionId + '.json')
  if (!isPathInside(cacheRoot, file)) return false
  const info = await statOrNull(file)
  if (info === null) return false
  await rm(file, { force: true })
  return true
}

/**
 * Group archived rows by owning workspace for display.
 * @param {Array<{ workspaceId: string | null, workspaceTitle: string, bytes: number }>} rows - archived rows.
 * @returns {Array<{ workspaceId: string | null, workspaceTitle: string, rows: object[], bytes: number }>} stable groups.
 */
export function groupRows(rows) {
  const groups = new Map()
  for (const row of rows) {
    const key = row.workspaceId === null || row.workspaceId === undefined ? '<ungrouped>' : row.workspaceId
    let group = groups.get(key)
    if (group === undefined) {
      group = {
        workspaceId: row.workspaceId ?? null,
        workspaceTitle: row.workspaceTitle || '未分组',
        rows: [],
        bytes: 0,
      }
      groups.set(key, group)
    }
    group.rows.push(row)
    group.bytes += row.bytes
  }
  return [...groups.values()]
}

/**
 * Human-readable byte size used by the page.
 * @param {number} bytes - byte count.
 * @returns {string} formatted size.
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}
