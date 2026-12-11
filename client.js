/**
 * dsh-croli-next 的 Web 端：输入框左边的「积分 chip」+ 设置里的「Croli 账户」页。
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

      const errorText = (err) => String(err?.message ?? err)

      /** 60 秒轮询一次额度；页面隐藏时不打请求。 */
      function useCredits() {
        const [data, setData] = useState(null)
        const [error, setError] = useState('')
        const refresh = useCallback(async (force) => {
          try {
            const next = await call(force ? '/credits?force=1' : '/credits')
            setData(next)
            setError('')
            return next
          } catch (err) {
            setError(errorText(err))
            return null
          }
        }, [])
        useEffect(() => {
          let alive = true
          const tick = async () => {
            if (typeof document !== 'undefined' && document.hidden) return
            if (alive) await refresh(false)
          }
          void tick()
          const timer = setInterval(tick, 60_000)
          return () => {
            alive = false
            clearInterval(timer)
          }
        }, [refresh])
        return { data, error, refresh }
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
          // 用宿主的设计变量取色：写死浅色背景 + 继承来的浅色字，在暗色主题下就是
          // 「白底白字 = 打开一片白」，什么都看不见。
          border: '1px solid var(--dsw-alias-border-l2, color-mix(in oklab, CanvasText 16%, transparent))',
          background: 'var(--dsw-alias-bg-overlay, Canvas)',
          color: 'var(--dsw-alias-label-primary, CanvasText)',
          boxShadow: '0 8px 28px rgba(0, 0, 0, 0.18)',
          fontSize: 12,
          font: 'inherit',
          zIndex: 70,
          maxHeight: '70vh',
          overflowY: 'auto',
        },
        card: {
          padding: 14,
          marginBottom: 12,
          borderRadius: 12,
          border: '1px solid color-mix(in oklab, currentColor 14%, transparent)',
          background: 'color-mix(in oklab, currentColor 4%, transparent)',
        },
        big: { fontSize: 26, fontWeight: 600, lineHeight: 1.2 },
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
        backdrop: {
          position: 'fixed',
          inset: 0,
          background: 'transparent',
          zIndex: 69,
        },
      }

      const TASK_LABEL = { 'daily-checkin': '每日签到', 'daily-first-chat': '每日首次对话' }
      const taskLabel = (task) => TASK_LABEL[task?.key] || task?.key || task?.id || '任务'

      function TaskRow({ task }) {
        return h(
          'div',
          { style: styles.row },
          h('span', { style: task.done ? styles.done : null }, taskLabel(task)),
          h(
            'span',
            { style: styles.muted },
            task.done ? '已完成' : task.claimable === false ? '自动发放' : task.reward ? `+${task.reward}` : '进行中',
          ),
        )
      }

      function TrialBar({ trial }) {
        const limit = Number(trial?.dailyLimitCredits) || 0
        const used = Number(trial?.usedCredits) || 0
        if (!trial?.active || limit <= 0) {
          return h('div', { style: styles.muted }, '今日免额：—')
        }
        const left = Math.max(0, limit - used)
        const percent = Math.min(100, Math.round((used / limit) * 100))
        return h(
          'div',
          null,
          h(
            'div',
            { style: styles.row },
            h('span', null, '今日免额'),
            h('span', { style: styles.muted }, `${left} / ${limit}`),
          ),
          h('div', {
            style: {
              height: 6,
              borderRadius: 999,
              background: 'color-mix(in oklab, currentColor 14%, transparent)',
              overflow: 'hidden',
            },
          }, h('div', {
            style: {
              width: `${percent}%`,
              height: '100%',
              background: 'color-mix(in oklab, currentColor 60%, transparent)',
            },
          })),
        )
      }

      /** 输入框左侧的 chip：一眼看余额，点开小面板。 */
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
            open
              ? h(
                  React.Fragment,
                  null,
                  // 点面板外面关掉：透明遮罩铺满视口，垫在面板下面。
                  h('div', { style: styles.backdrop, onClick: () => setOpen(false) }),
                  h(Panel, {
                    data,
                    error,
                    onRefresh: () => refresh(true),
                    close: () => setOpen(false),
                  }),
                )
              : null,
          )
        }
      }

      function Panel({ data, error, onRefresh, close }) {
        const [tasks, setTasks] = useState(null)
        const [busy, setBusy] = useState('')
        const [note, setNote] = useState('')

        const loadTasks = useCallback(async () => {
          try {
            setTasks(await call('/tasks'))
          } catch (err) {
            setNote(errorText(err))
          }
        }, [])

        useEffect(() => {
          void loadTasks()
        }, [loadTasks])

        // 浮层用 Esc 也能关掉。
        useEffect(() => {
          const onKeyDown = (event) => {
            if (event.key === 'Escape') close()
          }
          document.addEventListener('keydown', onKeyDown)
          return () => document.removeEventListener('keydown', onKeyDown)
        }, [close])

        const doCheckin = async () => {
          setBusy('checkin')
          setNote('')
          try {
            const result = await call('/checkin', { method: 'POST' })
            setNote(result.message || (result.outcome === 'claimed' ? '签到成功' : '已处理'))
            await Promise.all([onRefresh(), loadTasks()])
          } catch (err) {
            setNote(errorText(err))
          } finally {
            setBusy('')
          }
        }

        return h(
          'div',
          { style: styles.panel, role: 'dialog', 'aria-label': 'Croli 积分' },
          h(
            'div',
            { style: { ...styles.row, marginBottom: 6 } },
            h('strong', null, 'Croli'),
            h('button', { style: styles.button, onClick: close, title: '关闭' }, '关闭'),
          ),
          h('div', { style: styles.row }, h('span', null, '积分余额'), h('span', null, data?.balance ?? (error ? '读取失败' : '—'))),
          h(TrialBar, { trial: data?.trial }),
          tasks?.enabled
            ? h(
                'div',
                { style: { marginTop: 6 } },
                ...(tasks.tasks.length
                  ? tasks.tasks.map((task) => h(TaskRow, { key: task.key || task.id, task }))
                  : [h('div', { key: 'empty', style: styles.muted }, '今天没有可做的任务')]),
              )
            : h('div', { style: { ...styles.muted, marginTop: 6 } }, '积分任务未开启'),
          h(
            'div',
            { style: { ...styles.row, marginTop: 8 } },
            h('button', { style: styles.button, onClick: () => { void onRefresh(); void loadTasks() } }, '刷新'),
            h('button', { style: styles.button, disabled: busy === 'checkin', onClick: doCheckin }, busy === 'checkin' ? '签到中…' : '签到'),
          ),
          note ? h('div', { style: { ...styles.muted, marginTop: 6 } }, note) : null,
          error ? h('div', { style: { color: '#c0392b', marginTop: 6 } }, error) : null,
          h('div', { style: { ...styles.muted, marginTop: 6 } }, '设置 → Croli 账户 里有完整信息'),
        )
      }

      /**
       * 设置页里的「Croli 账户」：余额、今日免额、任务、邀请码、登录状态。
       * 用 settings.section 而不是 shell.bottom —— 后者是单例槽位，已被宿主自己的 inspector 占了。
       */
      function AccountPage() {
        const { data, error, refresh } = useCredits()
        const [status, setStatus] = useState(null)
        const [tasks, setTasks] = useState(null)
        const [invite, setInvite] = useState(null)
        const [busy, setBusy] = useState('')
        const [note, setNote] = useState('')

        const loadAll = useCallback(async () => {
          const results = await Promise.allSettled([call('/status'), call('/tasks'), call('/invite')])
          const [s, t, i] = results
          if (s.status === 'fulfilled') setStatus(s.value)
          if (t.status === 'fulfilled') setTasks(t.value)
          if (i.status === 'fulfilled') setInvite(i.value)
          const failed = results.find((item) => item.status === 'rejected')
          setNote(failed ? errorText(failed.reason) : '')
          await refresh(true)
        }, [refresh])

        useEffect(() => {
          void loadAll()
        }, [loadAll])

        const doCheckin = async () => {
          setBusy('checkin')
          setNote('')
          try {
            const result = await call('/checkin', { method: 'POST' })
            setNote(result.message || (result.outcome === 'claimed' ? '签到成功' : '已处理'))
            await loadAll()
          } catch (err) {
            setNote(errorText(err))
          } finally {
            setBusy('')
          }
        }

        const copyInvite = async () => {
          const link = invite?.link || invite?.url || ''
          if (!link) return
          try {
            await navigator.clipboard.writeText(link)
            setNote('邀请链接已复制')
          } catch (err) {
            setNote(errorText(err))
          }
        }

        const signedIn = Boolean(status?.signedIn)
        const uid = status?.uid ? `${String(status.uid).slice(0, 8)}…` : '—'

        return h(
          'div',
          null,
          h('h3', { style: { margin: '4px 0 12px' } }, 'Croli 账户'),
          h(
            'div',
            { style: styles.card },
            h('div', { style: styles.row },
              h('span', null, '积分余额'),
              h('button', { style: styles.button, onClick: () => void loadAll() }, '刷新'),
            ),
            h('div', { style: styles.big }, error ? '读取失败' : data?.balance ?? '—'),
            h('div', { style: { ...styles.muted, marginTop: 4 } },
              signedIn ? `已登录 · UID ${uid}` : '未登录：用「读 Croli 登录态」或「导入 Croli 登录令牌」工具登录',
            ),
            h('div', { style: { marginTop: 10 } }, h(TrialBar, { trial: data?.trial })),
            data?.at ? h('div', { style: { ...styles.muted, marginTop: 8 } }, `数据时间 ${new Date(data.at).toLocaleTimeString()}`) : null,
          ),
          h(
            'div',
            { style: styles.card },
            h('div', { style: styles.row },
              h('strong', null, '每日任务'),
              h('button', { style: styles.button, disabled: busy === 'checkin', onClick: doCheckin },
                busy === 'checkin' ? '签到中…' : '立即签到',
              ),
            ),
            tasks?.enabled
              ? tasks.tasks.length
                ? tasks.tasks.map((task) => h(TaskRow, { key: task.key || task.id, task }))
                : h('div', { style: styles.muted }, '今天没有可做的任务')
              : h('div', { style: styles.muted }, '积分任务未开启（上游未开放或账号不满足条件）'),
          ),
          h(
            'div',
            { style: styles.card },
            h('div', { style: styles.row }, h('strong', null, '邀请'), invite?.code ? h('button', { style: styles.button, onClick: copyInvite }, '复制链接') : null),
            invite?.code
              ? h('div', null,
                  h('div', { style: styles.row }, h('span', { style: styles.muted }, '邀请码'), h('span', null, invite.code)),
                  h('div', { style: styles.row }, h('span', { style: styles.muted }, '邀请链接'), h('span', { style: { ...styles.muted, wordBreak: 'break-all', textAlign: 'right' } }, invite.link || invite.url || '—')),
                  invite.invitedCount !== undefined
                    ? h('div', { style: styles.row }, h('span', { style: styles.muted }, '已邀请'), h('span', null, String(invite.invitedCount)))
                    : null,
                )
              : h('div', { style: styles.muted }, '邀请信息不可用'),
          ),
          h(
            'div',
            { style: { ...styles.row } },
            h('span', { style: styles.muted },
              status?.deviceReady ? `设备凭据就绪（${String(status.deviceId).slice(0, 8)}…）` : '设备凭据不可用',
            ),
            h('button', { style: styles.button, onClick: () => void loadAll() }, '全部刷新'),
          ),
          note ? h('div', { style: { ...styles.muted, marginTop: 8 } }, note) : null,
        )
      }

      function apply(ctx) {
        const slots = ctx.slots
        if (slots === undefined || slots === null) {
          console.warn('[dsh-croli-next] slots 服务未就绪，积分 chip 与账户页不会出现')
          return
        }
        try {
          const CreditsChip = makeCreditsChip()
          slots.inject('conversation.input.left', () =>
            slots.register(
              { name: 'conversation.input.left', id: 'croli-next-credits', order: 6 },
              (props) => h(CreditsChip, props),
            ),
          )
        } catch (error) {
          console.warn('[dsh-croli-next] 积分 chip 注册失败', error)
        }
        try {
          slots.inject('settings.section', () =>
            slots.register(
              { name: 'settings.section', id: 'croli-next-account', order: 6, label: 'Croli 账户' },
              () => h(AccountPage),
            ),
          )
        } catch (error) {
          console.warn('[dsh-croli-next] Croli 账户页注册失败', error)
        }
      }

      exports.inject = ['slots']
      exports.apply = apply
      return module.exports
    }
  })(),
})
