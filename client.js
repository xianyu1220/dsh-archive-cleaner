/**
 * Browser half of the archive cleaner bundle: one settings page that lists
 * archived sessions grouped by workspace and permanently deletes the
 * selection through the Host routes.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-archive-cleaner',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useState } = React

    let MenuItemButton = null
    try {
      const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
      if (primitives && primitives.MenuItemButton) MenuItemButton = primitives.MenuItemButton
    } catch {
      MenuItemButton = null
    }

    const STATE_URL = '/plugins/archive-cleaner/state'
    const DELETE_URL = '/plugins/archive-cleaner/delete'
    const DELETE_SESSION_URL = '/plugins/archive-cleaner/delete-session'

    const MUTED = 'rgba(127, 127, 127, 0.85)'
    const LINE = '1px solid rgba(127, 127, 127, 0.3)'

    function formatBytes(bytes) {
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

    function formatTime(ms) {
      if (!Number.isFinite(ms) || ms <= 0) return '未知'
      try {
        return new Date(ms).toLocaleString()
      } catch {
        return '未知'
      }
    }

    async function readJson(response) {
      const text = await response.text()
      let parsed = null
      try {
        parsed = text === '' ? null : JSON.parse(text)
      } catch {
        parsed = null
      }
      return { response, parsed }
    }

    async function loadState() {
      const response = await fetch(STATE_URL, { credentials: 'same-origin', cache: 'no-store' })
      const { parsed } = await readJson(response)
      if (!response.ok) {
        throw new Error(parsed && parsed.message ? parsed.message : `读取失败 (HTTP ${response.status})`)
      }
      return parsed
    }

    async function deleteSessions(sessionIds) {
      const response = await fetch(DELETE_URL, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionIds }),
      })
      const { parsed } = await readJson(response)
      if (!response.ok) {
        throw new Error(parsed && parsed.message ? parsed.message : `删除失败 (HTTP ${response.status})`)
      }
      return parsed
    }

    function Checkbox({ checked, onChange, label }) {
      return h('input', {
        type: 'checkbox',
        checked,
        'aria-label': label,
        onChange: (event) => { onChange(event.target.checked) },
        style: { width: '14px', height: '14px', margin: 0, accentColor: 'currentColor', cursor: 'pointer' },
      })
    }

    function Row({ row, checked, onToggle }) {
      const title = row.title && row.title.trim() !== '' ? row.title : `未命名会话 · ${String(row.id).slice(0, 12)}`
      return h('label', {
        style: {
          display: 'flex', alignItems: 'center', gap: '10px', padding: '7px 8px',
          borderBottom: '1px solid rgba(127, 127, 127, 0.14)', cursor: 'pointer',
        },
      },
        h(Checkbox, { checked, onChange: onToggle, label: title }),
        h('span', { style: { flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: '2px' } },
          h('span', {
            style: { fontSize: '13px', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            title,
          }, title),
          h('span', { style: { fontSize: '11px', color: MUTED, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
            `${row.logDirs > 0 ? '日志' : '日志缺失'} · 最后活动 ${formatTime(row.lastActivityMs)}`),
        ),
        h('span', { style: { fontSize: '11px', color: MUTED, flex: '0 0 auto' } }, formatBytes(row.bytes)),
      )
    }

    function ArchiveCleanerSection() {
      const [status, setStatus] = useState('loading')
      const [error, setError] = useState('')
      const [data, setData] = useState(null)
      const [selected, setSelected] = useState(() => new Set())
      const [confirming, setConfirming] = useState(false)
      const [busy, setBusy] = useState(false)
      const [report, setReport] = useState(null)

      const refresh = useCallback(async () => {
        setStatus('loading')
        setError('')
        try {
          const snapshot = await loadState()
          setData(snapshot)
          setSelected(new Set())
          setStatus('ready')
        } catch (failure) {
          setError(String(failure && failure.message ? failure.message : failure))
          setStatus('error')
        }
      }, [])

      useEffect(() => { void refresh() }, [refresh])

      const rows = data && Array.isArray(data.rows) ? data.rows : []
      const groups = data && Array.isArray(data.groups) ? data.groups : []
      const selectedRows = rows.filter((row) => selected.has(row.id))
      const selectedBytes = selectedRows.reduce((sum, row) => sum + row.bytes, 0)

      const toggle = useCallback((id, checked) => {
        setSelected((current) => {
          const next = new Set(current)
          if (checked) next.add(id)
          else next.delete(id)
          return next
        })
      }, [])

      const toggleAll = useCallback((checked) => {
        setSelected(checked ? new Set(rows.map((row) => row.id)) : new Set())
      }, [rows])

      const toggleGroup = useCallback((group, checked) => {
        setSelected((current) => {
          const next = new Set(current)
          for (const row of group.rows) {
            if (checked) next.add(row.id)
            else next.delete(row.id)
          }
          return next
        })
      }, [])

      const runDelete = useCallback(async () => {
        const ids = selectedRows.map((row) => row.id)
        if (ids.length === 0) return
        setBusy(true)
        try {
          const result = await deleteSessions(ids)
          const results = Array.isArray(result.results) ? result.results : []
          const failures = results.filter((item) => !item.ok)
          const deferred = results.filter((item) => item.ok && item.deferred).length
          setReport({
            deleted: result.deleted || 0,
            failed: failures.length,
            deferred,
            failures,
          })
          setConfirming(false)
          await refresh()
        } catch (failure) {
          setReport({ deleted: 0, failed: 1, failures: [{ id: '', reason: String(failure && failure.message ? failure.message : failure) }] })
          setConfirming(false)
          setBusy(false)
          return
        }
        setBusy(false)
      }, [refresh, selectedRows])

      const header = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        h('div', { style: { fontSize: '15px', fontWeight: 600 } }, '归档清理'),
        h('div', { style: { fontSize: '12px', color: MUTED, lineHeight: 1.6 } },
          '列出全部已归档会话，可全选后永久删除。删除会移除会话日志目录、投影缓存、工作区记账与归档标记，无法撤销。'),
      )

      if (status === 'loading') {
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px', padding: '2px 0' } },
          header, h('div', { style: { fontSize: '12px', color: MUTED } }, '正在读取归档会话…'))
      }

      if (status === 'error') {
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px', padding: '2px 0' } },
          header,
          h('div', { style: { fontSize: '12px', color: '#e5534b' } }, `读取失败：${error}`),
          h('button', {
            type: 'button',
            onClick: () => { void refresh() },
            style: { alignSelf: 'flex-start', fontSize: '12px', padding: '5px 12px', borderRadius: '6px', border: LINE, background: 'transparent', color: 'inherit', cursor: 'pointer' },
          }, '重试'))
      }

      const summary = h('div', {
        style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '12px', color: MUTED },
      },
        h('span', null, `共 ${rows.length} 条归档会话 · 合计 ${formatBytes(data && data.totalBytes ? data.totalBytes : 0)}`),
        h('button', {
          type: 'button', disabled: busy,
          onClick: () => { void refresh() },
          style: { marginLeft: 'auto', fontSize: '12px', padding: '4px 10px', borderRadius: '6px', border: LINE, background: 'transparent', color: 'inherit', cursor: busy ? 'default' : 'pointer' },
        }, '刷新'),
      )

      if (rows.length === 0) {
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px', padding: '2px 0' } },
          header, summary,
          h('div', { style: { fontSize: '12px', color: MUTED, padding: '16px 0' } }, '暂无归档会话。'))
      }

      const list = h('div', { style: { border: LINE, borderRadius: '8px', overflow: 'hidden' } },
        h('label', {
          style: { display: 'flex', alignItems: 'center', gap: '10px', padding: '8px', borderBottom: LINE, fontSize: '12px', cursor: 'pointer' },
        },
          h(Checkbox, { checked: rows.length > 0 && selected.size === rows.length, onChange: toggleAll, label: '全选' }),
          h('span', null, `全选（${selected.size} / ${rows.length} 条，${formatBytes(selectedBytes)}）`),
        ),
        groups.map((group) => {
          const allChecked = group.rows.length > 0 && group.rows.every((row) => selected.has(row.id))
          return h('div', { key: group.workspaceId || 'ungrouped' },
            h('label', {
              style: { display: 'flex', alignItems: 'center', gap: '10px', padding: '7px 8px', fontSize: '12px', background: 'rgba(127, 127, 127, 0.08)', cursor: 'pointer' },
            },
              h(Checkbox, { checked: allChecked, onChange: (checked) => { toggleGroup(group, checked) }, label: `全选 ${group.workspaceTitle}` }),
              h('span', { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 } },
                h('span', { style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, group.workspaceTitle),
                h('span', { style: { color: MUTED } }, `${group.rows.length} 条 · ${formatBytes(group.bytes)}`),
              ),
            ),
            group.rows.map((row) => h(Row, {
              key: row.id,
              row,
              checked: selected.has(row.id),
              onToggle: (checked) => { toggle(row.id, checked) },
            })),
          )
        }),
      )

      const actions = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('button', {
          type: 'button',
          disabled: busy || selectedRows.length === 0,
          onClick: () => { setReport(null); setConfirming(true) },
          style: {
            alignSelf: 'flex-start', fontSize: '13px', padding: '7px 16px', borderRadius: '6px',
            border: '1px solid rgba(229, 83, 75, 0.6)',
            color: selectedRows.length === 0 ? MUTED : '#e5534b',
            background: 'transparent',
            cursor: selectedRows.length === 0 || busy ? 'default' : 'pointer',
          },
        }, `删除所选（${selectedRows.length} 条 · ${formatBytes(selectedBytes)}）`),
        confirming ? h('div', {
          style: { border: '1px solid rgba(229, 83, 75, 0.6)', borderRadius: '8px', padding: '12px', display: 'flex', flexDirection: 'column', gap: '10px' },
        },
          h('div', { style: { fontSize: '13px', fontWeight: 600 } }, `确认永久删除这 ${selectedRows.length} 条会话？`),
          h('div', { style: { fontSize: '12px', color: MUTED, lineHeight: 1.6 } },
            '将删除会话日志目录、投影缓存、工作区记账与归档标记。此操作不可撤销，附件与工作区文件不受影响。'),
          h('div', { style: { display: 'flex', gap: '8px' } },
            h('button', {
              type: 'button', disabled: busy, onClick: () => { void runDelete() },
              style: { fontSize: '12px', padding: '6px 14px', borderRadius: '6px', border: 'none', background: '#e5534b', color: '#fff', cursor: busy ? 'default' : 'pointer' },
            }, busy ? '正在删除…' : '确认删除'),
            h('button', {
              type: 'button', disabled: busy, onClick: () => { setConfirming(false) },
              style: { fontSize: '12px', padding: '6px 14px', borderRadius: '6px', border: LINE, background: 'transparent', color: 'inherit', cursor: busy ? 'default' : 'pointer' },
            }, '取消'),
          ),
        ) : null,
        report ? h('div', { style: { fontSize: '12px', lineHeight: 1.7 } },
          h('div', { style: { color: report.failed === 0 ? '#3fb950' : '#d29922' } },
            `已删除 ${report.deleted} 条${report.failed > 0 ? `，失败 ${report.failed} 条` : ''}${report.deferred > 0 ? `；其中 ${report.deferred} 条已从列表隐藏，记账会在后台回收` : ''}。`),
          report.failures.length > 0 ? h('ul', { style: { margin: '6px 0 0', paddingLeft: '18px', color: MUTED } },
            report.failures.map((failure, index) => h('li', { key: index },
              `${failure.id || '(请求)'}：${failure.reason || '未知原因'}`))) : null,
        ) : null,
      )

      return h('div', {
        style: { display: 'flex', flexDirection: 'column', gap: '12px', padding: '2px 0', maxWidth: '760px' },
      }, header, summary, list, actions)
    }

    function DeleteSessionMenuItem({ sessionId, displayTitle, useMenuOpenState }) {
      const [, setMenuOpen] = useMenuOpenState()
      const [busy, setBusy] = useState(false)

      const onSelect = useCallback(async () => {
        setMenuOpen(false)
        const name = displayTitle && String(displayTitle).trim() !== '' ? String(displayTitle) : String(sessionId)
        const message = `永久删除「${name}」？\n\n将删除会话日志、投影缓存、工作区记账与归档标记。\n此操作不可撤销，附件与工作区文件不受影响。`
        const confirmed = typeof window.confirm === 'function' ? window.confirm(message) : true
        if (!confirmed) return
        setBusy(true)
        try {
          const response = await fetch(DELETE_SESSION_URL, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId }),
          })
          const { parsed } = await readJson(response)
          if (!response.ok || (parsed && parsed.ok === false)) {
            const reason = parsed && (parsed.reason || parsed.message) ? (parsed.reason || parsed.message) : `HTTP ${response.status}`
            throw new Error(reason)
          }
          if (parsed && parsed.deferred && typeof window.alert === 'function') {
            window.alert('已删除，侧栏中的记录已隐藏。后台会在下次启动或会话退出内存时自动回收记账。')
          }
        } catch (failure) {
          const reason = String(failure && failure.message ? failure.message : failure)
          if (typeof window.alert === 'function') window.alert(`删除失败：${reason}`)
        } finally {
          setBusy(false)
        }
      }, [displayTitle, sessionId, setMenuOpen])

      const text = busy ? '正在删除…' : '永久删除'
      if (MenuItemButton) {
        return h(MenuItemButton, { separatorBefore: true, onSelect }, text)
      }
      return h('button', {
        type: 'button',
        role: 'menuitem',
        disabled: busy,
        onClick: onSelect,
        style: {
          display: 'block', width: '100%', textAlign: 'left', padding: '6px 10px',
          border: 'none', background: 'transparent', color: '#e5534b',
          fontSize: '13px', cursor: busy ? 'default' : 'pointer',
        },
      }, text)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'archive-cleaner',
          order: 55,
          label: () => '归档清理',
        }, ArchiveCleanerSection))
        ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
          name: 'sidebar.workspaces.session.menu.item',
          id: 'archive-cleaner.delete-session',
          order: 560,
        }, DeleteSessionMenuItem))
      },
    }
  },
})
