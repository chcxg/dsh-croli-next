/**
 * dsh-croli-next 的 Web 端：输入框左边的「积分 chip」+ 点开的小面板。
 *
 * 形态与 dsh-meme 一致：宿主把一个 <script> 里的多个插件拼在一起，所以整包套一层 IIFE，
 * 注册 id 必须留在 load() 的实参字面量里（静态检查器要能看到），模块工厂再从 IIFE 里返回。
 */
window.__ModuleLoader__.load({
  id: 'dsh-croli-next',
  factory: (() => {
    /**
     * 子路径部署（如反代挂在 /app/<id>/ 下）时，插件自己的 HTTP 路由也要带同一前缀，
     * 否则请求会落到 SPA 兜底、拿回 index.html。前缀从加载本 bundle 的 <script src> 反推。
     */
    const detectAppBase = () => {
      try {
        const doc = typeof document === 'undefined' ? null : document
        if (!doc) return ''
        const fromPath = (p) => {
          const m = /^(.*?)\/plugins\//.exec(String(p || ''))
          return m ? m[1].replace(/\/+$/, '') : null
        }
        const src = doc.currentScript && doc.currentScript.src
        if (src) {
          const base = fromPath(new URL(src, doc.baseURI || location.href).pathname)
          if (base !== null) return base
        }
        for (const el of doc.querySelectorAll('script[src]')) {
          const base = fromPath(new URL(el.src, doc.baseURI || location.href).pathname)
          if (base !== null) return base
        }
      } catch {
        // 非浏览器环境：用根路径
      }
      return ''
    }

    return (require) => {
      var module = { exports: {} }
      var exports = module.exports
      Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

      const React = require('react')
      const h = React.createElement
      const { useState, useEffect, useCallback } = React

      const API = `${detectAppBase()}/dsh-croli-next/api`

      /** @param {string} path @param {RequestInit} [init] */
      async function call(path, init) {
        const res = await fetch(`${API}${path}`, init)
        let payload = null
        try {
          payload = await res.json()
        } catch {
          payload = null
        }
        if (!res.ok) throw new Error(payload?.error || `HTTP ${res.status}`)
        return payload
      }

      /** 60 秒轮询一次额度；页面隐藏时不打请求。 */
      function useCredits() {
        const [data, setData] = useState(null)
        const [error, setError] = useState('')
        const refresh = useCallback(async () => {
          try {
            const next = await call('/credits')
            setData(next)
            setError('')
          } catch (err) {
            setError(String(err?.message ?? err))
          }
        }, [])
        useEffect(() => {
          let alive = true
          const tick = async () => {
            if (typeof document !== 'undefined' && document.hidden) return
            if (alive) await refresh()
          }
          void tick()
          const timer = setInterval(tick, 60_000)
          return () => {
            alive = false
            clearInterval(timer)
          }
        }, [refresh])
        return { data, error, refresh, setError }
      }

      const styles = {
        chip: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          height: 24,
          padding: '0 8px',
          borderRadius: 999,
          border: '1px solid color-mix(in oklab, currentColor 18%, transparent)',
          background: 'transparent',
          color: 'inherit',
          font: 'inherit',
          fontSize: 12,
          opacity: 0.75,
          cursor: 'pointer',
          whiteSpace: 'nowrap',
        },
        panel: {
          position: 'fixed',
          right: 24,
          bottom: 96,
          width: 300,
          padding: 12,
          borderRadius: 10,
          border: '1px solid color-mix(in oklab, currentColor 14%, transparent)',
          background: 'var(--dsh-surface, #ffffff)',
          color: 'inherit',
          boxShadow: '0 8px 28px rgba(0, 0, 0, 0.18)',
          fontSize: 12,
          zIndex: 70,
        },
        row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '3px 0' },
        muted: { opacity: 0.6 },
        button: {
          font: 'inherit',
          fontSize: 12,
          padding: '3px 8px',
          borderRadius: 6,
          border: '1px solid color-mix(in oklab, currentColor 20%, transparent)',
          background: 'transparent',
          color: 'inherit',
          cursor: 'pointer',
        },
        done: { opacity: 0.5 },
      }

      function TaskRow({ task }) {
        return h(
          'div',
          { style: styles.row },
          h('span', { style: task.done ? styles.done : null }, task.key === 'daily-checkin' ? '每日签到' : task.key),
          h('span', { style: styles.muted }, task.done ? '已完成' : task.reward ? `+${task.reward}` : '进行中'),
        )
      }

      function Panel({ data, error, refresh, close }) {
        const [tasks, setTasks] = useState(null)
        const [busy, setBusy] = useState('')
        const [note, setNote] = useState('')

        const loadTasks = useCallback(async () => {
          try {
            setTasks(await call('/tasks'))
          } catch (err) {
            setNote(String(err?.message ?? err))
          }
        }, [])

        useEffect(() => {
          void loadTasks()
        }, [loadTasks])

        const doCheckin = async () => {
          setBusy('checkin')
          setNote('')
          try {
            const result = await call('/checkin', { method: 'POST' })
            setNote(result.message || (result.outcome === 'claimed' ? '签到成功' : '已处理'))
            await Promise.all([refresh(), loadTasks()])
          } catch (err) {
            setNote(String(err?.message ?? err))
          } finally {
            setBusy('')
          }
        }

        const trial = data?.trial
        const limit = Number(trial?.dailyLimitCredits) || 0
        const used = Number(trial?.usedCredits) || 0

        return h(
          'div',
          { style: styles.panel, role: 'dialog', 'aria-label': 'Croli 积分' },
          h(
            'div',
            { style: { ...styles.row, marginBottom: 6 } },
            h('strong', null, 'Croli'),
            h('button', { style: styles.button, onClick: close, title: '关闭' }, '关闭'),
          ),
          h(
            'div',
            { style: styles.row },
            h('span', null, '积分余额'),
            h('span', null, data?.balance ?? (error ? '读取失败' : '—')),
          ),
          h(
            'div',
            { style: styles.row },
            h('span', null, '今日免额'),
            h('span', { style: styles.muted }, limit > 0 ? `${Math.max(0, limit - used)} / ${limit}` : '—'),
          ),
          tasks?.enabled
            ? h(
                'div',
                { style: { marginTop: 6 } },
                ...(tasks.tasks.length ? tasks.tasks.map((task) => h(TaskRow, { key: task.key || task.id, task })) : [
                  h('div', { key: 'empty', style: styles.muted }, '今天没有可做的任务'),
                ]),
              )
            : h('div', { style: { ...styles.muted, marginTop: 6 } }, '积分任务未开启'),
          h(
            'div',
            { style: { ...styles.row, marginTop: 8 } },
            h(
              'button',
              { style: styles.button, onClick: () => { void refresh(); void loadTasks() } },
              '刷新',
            ),
            h(
              'button',
              { style: styles.button, disabled: busy === 'checkin', onClick: doCheckin },
              busy === 'checkin' ? '签到中…' : '签到',
            ),
          ),
          note ? h('div', { style: { ...styles.muted, marginTop: 6 } }, note) : null,
          error ? h('div', { style: { color: '#c0392b', marginTop: 6 } }, error) : null,
        )
      }

      function makeCreditsChip() {
        return function CreditsChip() {
          const { data, error, refresh } = useCredits()
          const [open, setOpen] = useState(false)
          const text = error ? '积分不可用' : data?.text || '积分 —'
          return h(
            React.Fragment,
            null,
            h(
              'button',
              {
                type: 'button',
                style: styles.chip,
                title: error || 'Croli 积分 / 每日任务',
                onClick: () => setOpen((value) => !value),
              },
              text,
            ),
            open ? h(Panel, { data, error, refresh, close: () => setOpen(false) }) : null,
          )
        }
      }

      function apply(ctx) {
        const slots = ctx.get('slots')
        if (slots === undefined || slots === null) return
        const CreditsChip = makeCreditsChip()
        slots.inject('conversation.input.left', () =>
          slots.register(
            { name: 'conversation.input.left', id: 'croli-next-credits', order: 6, label: 'Croli 积分' },
            () => h(CreditsChip),
          ),
        )
      }

      exports.apply = apply
      exports.inject = []
      return module.exports
    }
  })(),
})
