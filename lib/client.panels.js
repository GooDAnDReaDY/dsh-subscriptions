function ignoreClientErr(label) {
  return function onIgnoredClientError(err) {
    if (typeof console !== 'undefined' && console.debug) {
      console.debug('[dsh-subscriptions:client] ignored ' + label + ': ' + (err && err.message || err))
    }
  }
}

/* global window */
window.__ModuleLoader__.load({
  id: '@goodandready/dsh-subscriptions',
  chunk: 'client.panels.js',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    function WebhookTestButton(props) {
      const t = (props && props.t) || ((k) => k)
      const [state, setState] = React.useState({ busy: false, message: '', error: null })
      const send = () => {
        setState({ busy: true, message: '', error: null })
        fetch('/dsh-subscriptions/webhook/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
          .then(async (res) => {
            const data = await res.json().catch(() => ({}))
            if (!res.ok || !data.delivered) throw new Error((data.error && data.error.message) || ('HTTP ' + res.status))
            setState({ busy: false, message: t('delivered'), error: null })
          })
          .catch((err) => setState({ busy: false, message: '', error: String(err && err.message || err) }))
      }
      return h('div', { className: 'dsub-row' },
        h('button', { type: 'button', className: 'dsub-mini', disabled: state.busy, onClick: send }, state.busy ? '…' : t('sendTest')),
        state.message ? h('span', { className: 'dsub-ok' }, state.message) : null,
        state.error ? h('span', { className: 'dsub-bad' }, state.error) : null,
      )
    }

    // #736: vault snapshot list with create/restore. Payload stays server-side.
    function VaultSnapshotsPanel(props) {
      const t = (props && props.t) || ((k) => k)
      const [state, setState] = React.useState({ snapshots: [], stats: null, message: '', error: null, busy: false })
      const pull = () => {
        fetch('/dsh-subscriptions/vault/snapshots', { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => setState((st) => Object.assign({}, st, { snapshots: data.snapshots || [], stats: data.stats || null, error: null })))
          .catch((err) => setState((st) => Object.assign({}, st, { error: String(err && err.message || err) })))
      }
      React.useEffect(() => { pull() }, [])
      const call = (url, body) => fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      }).then(async (res) => {
        const data = await res.json().catch(() => ({}))
        if (!res.ok || !data.ok) throw new Error((data.error && data.error.message) || ('HTTP ' + res.status))
        return data
      })
      const create = () => {
        setState((st) => Object.assign({}, st, { busy: true, message: '', error: null }))
        call('/dsh-subscriptions/vault/snapshots', { label: 'manual' })
          .then((data) => { setState((st) => Object.assign({}, st, { busy: false, message: t('created') + ' ' + data.snapshot.id })); pull() })
          .catch((err) => setState((st) => Object.assign({}, st, { busy: false, error: String(err && err.message || err) })))
      }
      const restore = (id) => {
        setState((st) => Object.assign({}, st, { busy: true, message: '', error: null }))
        call('/dsh-subscriptions/vault/snapshots/restore', { id })
          .then((data) => { setState((st) => Object.assign({}, st, { busy: false, message: t('restoredSlots') + ' ' + data.slotCount })); pull() })
          .catch((err) => setState((st) => Object.assign({}, st, { busy: false, error: String(err && err.message || err) })))
      }
      return h('div', { className: 'dsub-section-card' },
        h('div', { className: 'dsub-section-title' }, t('vaultSnapshots'), h('button', { type: 'button', className: 'dsub-mini', onClick: create, disabled: state.busy }, state.busy ? '…' : t('createSnapshot'))),
        h('div', { className: 'dsub-section-desc' }, t('vaultSnapshotsHint')),
        state.stats ? h('div', { className: 'dsub-dim' }, state.stats.count + ' ' + t('panelSnapshots') + ' · ' + state.stats.bytes + ' ' + t('panelBytes') + ' · ' + state.stats.path) : null,
        state.snapshots.length ? state.snapshots.map((snap) => h('div', { className: 'dsub-row', key: snap.id },
          h('span', { className: 'dsub-h' }, snap.id),
          h('span', { className: 'dsub-dim' }, (snap.label || '-') + ' · ' + snap.slotCount + ' ' + t('panelSlots') + ' · ' + snap.createdAt),
          h('button', { type: 'button', className: 'dsub-mini', disabled: state.busy, onClick: () => restore(snap.id) }, t('restoreSnapshot')),
        )) : h('div', { className: 'dsub-empty' },
          h('div', { className: 'dsub-emptyTitle' }, '🗄️ ' + t('noSnapshots')),
          h('div', { className: 'dsub-sub' }, t('noSnapshotsHint')),
          h('button', { type: 'button', className: 'dsub-mini', onClick: create, disabled: state.busy }, state.busy ? '…' : t('createSnapshot')),
        ),
        state.message ? h('div', { className: 'dsub-ok' }, state.message) : null,
        state.error ? h('div', { className: 'dsub-bad' }, state.error) : null,
      )
    }

    // #724: provider pack manager. Displays ids/models only; headers are masked.
    function ProviderPacksPanel(props) {
      const t = (props && props.t) || ((k) => k)
      const [state, setState] = React.useState({ packs: [], text: '', message: '', error: null, busy: false })
      const publicPack = (pack) => {
        const copy = Object.assign({}, pack)
        if (copy.clientSecret) copy.clientSecret = '••••'
        if (copy.headers && typeof copy.headers === 'object') {
          copy.headers = Object.fromEntries(Object.keys(copy.headers).map((key) => [key, '••••']))
        }
        return copy
      }
      const pull = () => {
        fetch('/dsh-subscriptions/config', { cache: 'no-store' })
          .then((res) => res.json())
          .then((cfg) => setState((st) => Object.assign({}, st, { packs: (cfg.config && cfg.config.providerPacks) || [] })))
          .catch((err) => setState((st) => Object.assign({}, st, { error: String(err && err.message || err) })))
      }
      React.useEffect(() => { pull() }, [])
      const parse = () => {
        const raw = JSON.parse(state.text || '{}')
        return raw && raw.pack ? raw.pack : raw
      }
      const validate = (pack) => fetch('/dsh-subscriptions/provider-packs/validate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pack }),
      }).then(async (res) => {
        const data = await res.json()
        if (!res.ok || !data.ok) throw new Error((data.error && data.error.message) || ('HTTP ' + res.status))
        return data.pack
      })
      const save = () => {
        setState((st) => Object.assign({}, st, { busy: true, message: '', error: null }))
        Promise.resolve().then(parse)
          .then(async (pack) => {
            const checked = await validate(pack)
            const cfg = await fetch('/dsh-subscriptions/config', { cache: 'no-store' }).then((res) => res.json())
            const packs = ((cfg.config && cfg.config.providerPacks) || []).filter((p) => p && p.id !== pack.id)
            packs.push(pack)
            const res = await fetch('/dsh-subscriptions/config', {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ config: Object.assign({}, cfg.config, { providerPacks: packs }), revision: cfg.revision }),
            })
            if (!res.ok) throw new Error('HTTP ' + res.status)
            setState((st) => Object.assign({}, st, { packs, busy: false, message: t('saved') + ' ' + checked.id, text: '' }))
          })
          .catch((err) => setState((st) => Object.assign({}, st, { busy: false, error: String(err && err.message || err) })))
      }
      const exportPacks = () => setState((st) => Object.assign({}, st, { text: JSON.stringify(st.packs.map(publicPack), null, 2), message: t('exported') }))
      return h('div', { className: 'dsub-section-card' },
        h('div', { className: 'dsub-section-title' }, t('providerPacks'), h('button', { type: 'button', className: 'dsub-mini', onClick: pull }, '↻')),
        h('div', { className: 'dsub-section-desc' }, t('providerPacksHint')),
        state.packs.length ? state.packs.map((pack) => h('div', { className: 'dsub-row', key: pack.id },
          h('span', { className: 'dsub-h' }, pack.id),
          h('span', { className: 'dsub-dim' }, (pack.displayName || '') + ' · ' + ((pack.models || []).length) + ' ' + t('panelModels')),
        )) : h('div', { className: 'dsub-dim' }, t('noPacks')),
        h('textarea', {
          className: 'dsub-inp',
          style: { width: '100%', minHeight: 120, fontFamily: 'ui-monospace,monospace', padding: 8 },
          value: state.text,
          placeholder: '{"id":"acme","displayName":"Acme AI","authUrl":"https://…","tokenUrl":"https://…","baseUrl":"https://…","clientId":"…","models":[{"id":"acme-1"}]}',
          onChange: (e) => setState((st) => Object.assign({}, st, { text: e.target.value, message: '', error: null })),
        }),
        h('div', { className: 'dsub-row' },
          h('button', { type: 'button', className: 'dsub-mini', disabled: state.busy, onClick: save }, state.busy ? '…' : t('validateAndSave')),
          h('button', { type: 'button', className: 'dsub-mini', onClick: exportPacks }, t('exportPacks')),
        ),
        state.message ? h('div', { className: 'dsub-ok' }, state.message) : null,
        state.error ? h('div', { className: 'dsub-bad' }, state.error) : null,
      )
    }

    // #713: read-only source chain panel. Never renders key values.
    function SourcesPanel(props) {
      const t = (props && props.t) || ((k) => k)
      const [state, setState] = React.useState({ loading: true, data: null, error: null })
      const pull = () => {
        fetch('/dsh-subscriptions/sources', { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => setState({ loading: false, data, error: null }))
          .catch((err) => setState({ loading: false, data: null, error: String(err && err.message || err) }))
      }
      React.useEffect(() => {
        // #960: only poll while the routing pane is active and the tab visible.
        if (props.active === false) return undefined
        pull()
        const id = setInterval(() => {
          if (typeof globalThis.document === 'undefined' || globalThis.document.visibilityState !== 'hidden') pull()
        }, 30 * 1000)
        return () => clearInterval(id)
      }, [props.active])
      const sourceLabel = (source) => source === 'api-key' ? t('apiKeySource') : (source === 'oauth' ? t('oauthSource') : (source === 'ollama' ? t('ollamaSource') : t('sourceNone')))
      return h('div', { className: 'dsub-section-card' },
        h('div', { className: 'dsub-section-title' }, t('sources'), h('button', { type: 'button', className: 'dsub-mini', onClick: pull }, state.loading ? '…' : '↻')),
        h('div', { className: 'dsub-section-desc' }, t('sourcesHint')),
        state.error ? h('div', { className: 'dsub-bad' }, state.error) : null,
        state.data && state.data.keyRotation && !state.data.keyRotation.available
          ? h('div', { className: 'dsub-dim' }, t('keyRotationOffline') + (state.data.keyRotation.reason ? ': ' + state.data.keyRotation.reason : ''))
          : null,
        state.data && state.data.keyRotation && state.data.keyRotation.available
          ? h('div', { className: 'dsub-dim' }, t('keyRotationHealth') + ': ' + state.data.keyRotation.healthyKeys + '/' + state.data.keyRotation.totalKeys + ' ' + t('panelHealthyKeys'))
          : null,
        (state.data && state.data.providers ? state.data.providers : []).map((row) => h('div', { className: 'dsub-row', key: row.provider },
          h('span', { className: 'dsub-h' }, row.provider),
          h('span', { className: 'dsub-pillTag' }, sourceLabel(row.selected)),
          row.candidates.map((c, i) => h('span', { key: i, className: 'dsub-dim' },
            sourceLabel(c.source) + (c.available ? ' ✓' : ' ✕'))),
        )),
        state.data && !(state.data.providers || []).length ? h('div', { className: 'dsub-empty' },
          h('div', { className: 'dsub-emptyTitle' }, '🔀 ' + t('noSourcesTitle')),
          h('div', { className: 'dsub-sub' }, t('noSourcesHint')),
          props.onAdd ? h('button', { type: 'button', className: 'dsub-mini', onClick: props.onAdd }, t('emptyAccountsAction')) : null,
        ) : null,
      )
    }

    // #789/#807/#812/#802: account dashboard, model editor, lazy usage and speed controls.
    function AccountsDashboardPanel(props) {
      const t = (props && props.t) || ((k) => k)
      const [data, setData] = React.useState(null)
      const [provider, setProvider] = React.useState('')
      const [query, setQuery] = React.useState('')
      const [sort, setSort] = React.useState('risk')
      const [usage, setUsage] = React.useState({})
      const [speed, setSpeed] = React.useState('standard')
      const [analytics, setAnalytics] = React.useState(null)
      const [compact, setCompact] = React.useState(false)
      const [editing, setEditing] = React.useState(false)
      const [draft, setDraft] = React.useState({})
      const usageRef = React.useRef({ inflight: {}, gen: {} })
      const pull = () => fetch('/dsh-subscriptions/config', { cache: 'no-store' })
        .then((res) => res.json())
        .then((cfg) => {
          setData(cfg)
          setSpeed((cfg.config && cfg.config.codexSubagentSpeed) || 'standard')
          setDraft(JSON.parse(JSON.stringify((cfg.config && cfg.config.modelOverrides) || {})))
          if (!provider && cfg.accounts && cfg.accounts.length) setProvider(cfg.accounts[0].provider)
        })
        .catch(ignoreClientErr('client.panels.js: pull'))
      React.useEffect(() => {
        pull()
        fetch('/dsh-subscriptions/analytics', { cache: 'no-store' })
          .then((res) => res.json())
          .then((out) => setAnalytics((out && out.analytics) || null))
          .catch(ignoreClientErr('client.panels.js: pull'))
      }, [])
      const saveOverrides = () => {
        if (!data || !data.config) return
        fetch('/dsh-subscriptions/config', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ config: Object.assign({}, data.config, { modelOverrides: draft }), revision: data.revision }),
        }).then(() => { setEditing(false); pull() }).catch(ignoreClientErr('client.panels.js: saveOverrides'))
      }
      const cancelOverrides = () => {
        setDraft(JSON.parse(JSON.stringify((data && data.config && data.config.modelOverrides) || {})))
        setEditing(false)
      }
      const loadUsage = (row) => {
        const key = row.provider + ':' + row.index
        if (usageRef.current.inflight[key]) return
        const gen = (usageRef.current.gen[key] || 0) + 1
        usageRef.current.gen[key] = gen
        usageRef.current.inflight[key] = true
        setUsage((m) => Object.assign({}, m, { [key]: { loading: true } }))
        fetch('/dsh-subscriptions/usage?provider=' + encodeURIComponent(row.provider) + '&index=' + encodeURIComponent(row.index), { cache: 'no-store' })
          .then((res) => res.json())
          .then((out) => {
            if (usageRef.current.gen[key] !== gen) return
            setUsage((m) => Object.assign({}, m, { [key]: { value: out, loading: false } }))
          })
          .catch((e) => {
            if (usageRef.current.gen[key] === gen) setUsage((m) => Object.assign({}, m, { [key]: { loading: false, error: String(e && e.message || e) } }))
          })
          .finally(() => { usageRef.current.inflight[key] = false })
      }
      const saveSpeed = (value) => {
        setSpeed(value)
        if (!data || !data.config) return
        fetch('/dsh-subscriptions/config', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ config: Object.assign({}, data.config, { codexSubagentSpeed: value }), revision: data.revision }),
        }).then(pull).catch(ignoreClientErr('client.panels.js: setSubagentSpeed'))
      }
      const accounts = (data && data.accounts) || []
      const selected = provider || (accounts[0] && accounts[0].provider) || ''
      const rows = accounts.filter((row) => row.provider === selected).sort((a, b) => {
        if (sort === 'name') return String(a.label || a.email || a.ref).localeCompare(String(b.label || b.email || b.ref))
        if (sort === 'quota') return (b.usagePercent || 0) - (a.usagePercent || 0)
        return (b.usagePercent || 0) + (b.errors || 0) * 5 - ((a.usagePercent || 0) + (a.errors || 0) * 5)
      })
      const models = ((data && data.modelsCatalog) || []).filter((m) => m.provider === selected)
      const q = query.trim().toLowerCase()
      const shown = models.filter((m) => !q || [m.id, m.name, m.alias].some((v) => String(v || '').toLowerCase().includes(q)))
      const providers = Array.from(new Set(accounts.map((row) => row.provider).filter(Boolean)))
      return h('div', { className: 'dsub-section-card' },
        h('div', { className: 'dsub-section-title' }, t('accountsDashboard'), h('button', { type: 'button', className: 'dsub-mini', onClick: pull }, '↻')),
        h('div', { className: 'dsub-row' },
          h('select', { className: 'dsub-select', value: selected, onChange: (e) => setProvider(e.target.value) },
            providers.map((id) => h('option', { key: id, value: id }, id))),
          h('select', { className: 'dsub-select', value: sort, onChange: (e) => setSort(e.target.value) },
            ['risk', 'quota', 'name'].map((id) => h('option', { key: id, value: id }, t('sort' + id[0].toUpperCase() + id.slice(1))))),
          h('span', { className: 'dsub-sub' }, t('speedSubagent') + ':'),
          h('select', { className: 'dsub-select', value: speed, onChange: (e) => saveSpeed(e.target.value) },
            h('option', { value: 'standard' }, t('speedStandard')), h('option', { value: 'fast' }, t('speedFast'))),
        ),
        rows.map((row, i) => {
          const key = row.provider + ':' + row.index
          const u = usage[key]
          return h('div', { key: key + ':' + i, className: 'dsub-group', style: { padding: '8px' } },
            h('div', { className: 'dsub-row' },
              h('span', { className: 'dsub-h' }, '#' + row.index + ' ' + (row.label || row.email || row.ref)),
              h('span', { className: 'dsub-pillTag' }, row.quarantineUntil > Date.now() ? t('statusQuarantined') : (row.cooldownUntil > Date.now() ? t('statusCooling') : t('statusHealthy')))),
            compact ? null : h('div', { className: 'dsub-sub' }, t('quotaUsed') + ': ' + (row.usagePercent == null ? '—' : row.usagePercent + '%') + ' · ' + t('requests') + ' ' + (row.requests || 0) + ' · ' + t('errors') + ' ' + (row.errors || 0)),
            compact ? null : h('div', { className: 'dsub-row' },
              h('button', { type: 'button', className: 'dsub-mini', onClick: () => loadUsage(row) }, u && u.loading ? '…' : t('loadUsage')),
              u && u.error ? h('span', { className: 'dsub-bad' }, u.error) : null,
              u && u.value ? h('span', { className: 'dsub-dim' }, JSON.stringify(u.value).slice(0, 180)) : null),
          )
        }),
        h('div', { className: 'dsub-row' },
          h('label', { className: 'dsub-sub' }, h('input', { type: 'checkbox', checked: compact, onChange: (e) => setCompact(e.target.checked) }), ' ' + t('compact')),
        ),
        h('div', { className: 'dsub-h' }, t('heatmap')),
        ((analytics && analytics.heatmap) || []).filter((row) => row.provider === selected).slice(0, 12).map((row) => h('div', { key: row.ref + ':' + row.model, className: 'dsub-row', style: { gap: 2 } },
          h('span', { className: 'dsub-dim', style: { width: '130px', minWidth: '130px', overflow: 'hidden', textOverflow: 'ellipsis' } }, row.ref + ' · ' + row.model),
          (row.hours || []).map((count, i) => h('span', {
            key: i,
            title: count + ' req',
            style: { display: 'inline-block', width: 8, height: 18, background: 'rgba(88,166,255,' + Math.min(1, (count || 0) / 10 + 0.1) + ')' },
          })))),
        h('div', { className: 'dsub-row' },
          h('span', { className: 'dsub-h' }, t('modelEditor') + ' · ' + t('discovered') + ' ' + models.length + ' · ' + t('shown') + ' ' + shown.length),
          h('button', { type: 'button', className: 'dsub-mini', onClick: () => setEditing(!editing) }, t('editModels')),
          editing ? h('button', { type: 'button', className: 'dsub-mini', onClick: saveOverrides }, t('save')) : null,
          editing ? h('button', { type: 'button', className: 'dsub-mini', onClick: cancelOverrides }, t('cancel')) : null,
        ),
        h('input', { className: 'dsub-grow', value: query, placeholder: t('searchModels'), onChange: (e) => setQuery(e.target.value) }),
        shown.slice(0, 40).map((m) => h('div', { key: m.id, className: 'dsub-row' },
          h('span', { className: 'dsub-h' }, m.independent ? '★ ' : ''),
          editing
            ? h('input', {
              className: 'dsub-grow',
              value: (draft[m.id] && draft[m.id].name) || '',
              placeholder: m.name || m.id,
              onChange: (e) => setDraft((d) => Object.assign({}, d, { [m.id]: Object.assign({}, d[m.id], { name: e.target.value }) })),
            })
            : h('span', { className: 'dsub-sub' }, (draft[m.id] && draft[m.id].name) || m.name || m.id),
          editing ? h('input', {
            type: 'number',
            className: 'dsub-inp',
            style: { width: '90px', minWidth: '90px' },
            value: (draft[m.id] && draft[m.id].contextWindow) || '',
            placeholder: 'ctx',
            onChange: (e) => setDraft((d) => Object.assign({}, d, { [m.id]: Object.assign({}, d[m.id], { contextWindow: Number(e.target.value) || undefined }) })),
          }) : null,
          editing ? h('select', {
            className: 'dsub-select',
            value: (draft[m.id] && draft[m.id].reasoningEffort) || '',
            onChange: (e) => setDraft((d) => Object.assign({}, d, { [m.id]: Object.assign({}, d[m.id], { reasoningEffort: e.target.value || undefined }) })),
          }, ['', 'low', 'medium', 'high'].map((level) => h('option', { key: level || 'default', value: level }, level || 'effort'))) : null,
          editing ? h('label', { className: 'dsub-dim' },
            h('input', {
              type: 'checkbox',
              checked: !!(draft[m.id] && draft[m.id].hidden),
              onChange: (e) => setDraft((d) => Object.assign({}, d, { [m.id]: Object.assign({}, d[m.id], { hidden: e.target.checked }) })),
            }), ' ' + t('hidden')) : null,
          h('span', { className: 'dsub-dim' }, m.id))),
      )
    }

    // #802: composer Speed toggle, scoped to the current session.
    function SpeedToggle(props) {
      const t = (props && props.t) || ((k) => k)
      const sessionId = (props && (props.sessionId || (props.session && props.session.id))) || 'default'
      const [mode, setMode] = React.useState('standard')
      // #974: visibility is a display setting; the mode stays untouched.
      const [visible, setVisible] = React.useState(false)
      React.useEffect(() => {
        let alive = true
        fetch('/dsh-subscriptions/speed?sessionId=' + encodeURIComponent(sessionId), { cache: 'no-store' })
          .then((res) => res.json())
          .then((out) => {
            if (!alive || !out) return
            setMode(out.mode || 'standard')
            setVisible(Boolean(out && out.showSpeedToggle))
          })
          .catch(ignoreClientErr('client.panels.js: fetchSpeedStatus'))
        const onConfig = (event) => {
          const next = event && event.detail && event.detail.showSpeedToggle
          if (typeof next === 'boolean') setVisible(next)
        }
        if (typeof window !== 'undefined') window.addEventListener('dsh-subscriptions:config', onConfig)
        return () => {
          alive = false
          if (typeof window !== 'undefined') window.removeEventListener('dsh-subscriptions:config', onConfig)
        }
      }, [sessionId])
      const toggle = () => {
        const next = mode === 'fast' ? 'standard' : 'fast'
        setMode(next)
        fetch('/dsh-subscriptions/speed', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, mode: next }),
        }).then((res) => res.json()).then((out) => { if (out && out.mode) setMode(out.mode) }).catch(ignoreClientErr('client.panels.js: toggleSpeedMode'))
      }
      if (!visible) return null
      return h('button', {
        type: 'button',
        className: 'dsub-mini',
          title: t('codexSpeed'),
        onClick: toggle,
        }, mode === 'fast' ? t('fastShort') : t('speedLabel'))
    }

    // #901 media-block helpers
    function mediaItems(block) {
      const content = Array.isArray(block && block.content) ? block.content : []
      const text = content
        .filter((part) => part && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n')
      const images = content
        .filter((part) => part && part.type === 'image' && part.attachment)
        .map((part) => part.attachment)
      const videos = []
      for (const match of text.matchAll(/https?:\/\/\S+\.(?:mp4|webm|mov)\S*/g)) videos.push(match[0])
      return { text, images, videos }
    }
    // #901 end media-block helpers

    function MediaImageList(props) {
      const images = (props && props.images) || []
      const loadImage = props && props.loadImage
      const key = images.map((image) => String((image && image.attachmentId) || '')).join('|')
      const [urls, setUrls] = React.useState([])
      React.useEffect(() => {
        let alive = true
        if (typeof loadImage !== 'function') { setUrls([]); return () => { alive = false } }
        Promise.all(images.map((image) => Promise.resolve()
          .then(() => loadImage(image))
          .then((url) => (typeof url === 'string' ? url : ''))
          .catch(() => '')))
          .then((list) => { if (alive) setUrls(list) })
        return () => { alive = false }
      }, [key, loadImage])
      const shown = urls.filter(Boolean)
      if (!shown.length) return null
      return h('div', { className: 'dsub-mediaRow' },
        shown.map((url, index) => h('img', {
          key: index,
          src: url,
          alt: '',
          className: 'dsub-mediaThumb',
          style: { maxWidth: '100%', borderRadius: 8, marginTop: 8 },
        })))
    }

    // #801/#901: inline image/video result row for generated media. The host owns
    // `tool.call.images` (its read_image toolview declares it), so this row renders
    // the durable attachments itself through the entry's loadImage prop instead of
    // declaring or dispatching a slot it does not own.
    function GeneratedMediaRow(props) {
      const media = mediaItems(props && props.block)
      return h('div', { className: 'dsub-section-card' },
        media.text ? h('div', { className: 'dsub-sub' }, media.text.slice(0, 500)) : null,
        media.images.length ? h(MediaImageList, { images: media.images, loadImage: props && props.loadImage }) : null,
        media.videos.map((url, i) => h('video', { key: i, src: url, controls: true, style: { maxWidth: '100%', marginTop: 8 } })),
      )
    }

    
    // #1031: Central Subscriptions Dashboard Panel (main: 'subscriptions-panel')
    function SubscriptionsPanel(props) {
      const t = (props && props.t) || ((k) => k)
      const close = (props && props.close) || (() => {})
      const [tab, setTab] = React.useState('accounts')
      const [accounts, setAccounts] = React.useState([])
      const [savings, setSavings] = React.useState(null)
      const [trace, setTrace] = React.useState(null)
      const [analytics, setAnalytics] = React.useState(null)
      const [timeframe, setTimeframe] = React.useState('30d')
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState(null)

      const pull = () => {
        setLoading(true)
        setError(null)
        Promise.all([
          fetch('/dsh-subscriptions/accounts', { cache: 'no-store' }).then((r) => r.json()).catch(() => ({ accounts: [] })),
          fetch('/dsh-subscriptions/analytics/savings', { cache: 'no-store' }).then((r) => r.json()).catch(() => ({})),
          fetch('/dsh-subscriptions/routing/trace?limit=30', { cache: 'no-store' }).then((r) => r.json()).catch(() => ({})),
          fetch('/dsh-subscriptions/analytics', { cache: 'no-store' }).then((r) => r.json()).catch(() => ({})),
        ]).then(([accRes, savRes, trRes, anRes]) => {
          setAccounts(accRes.accounts || [])
          setSavings(savRes.savings || null)
          setTrace(trRes.trace || null)
          setAnalytics(anRes.analytics || null)
          setLoading(false)
        }).catch((err) => {
          setError(String(err && err.message || err))
          setLoading(false)
        })
      }

      React.useEffect(() => {
        pull()
      }, [])

      const currentTf = (savings && savings.timeframes && savings.timeframes[timeframe]) || savings || {}

      return h('div', { className: 'dsub-dash-panel' },
        h('div', { className: 'dsub-dash-header' },
          h('div', null,
            h('div', { className: 'dsub-dash-title' }, '⚡ ' + t('dashTitle')),
            h('div', { className: 'dsub-dash-sub' }, t('dashSubtitle')),
          ),
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
            h('button', { type: 'button', className: 'dsub-mini', onClick: pull, disabled: loading }, loading ? '…' : ('🔄 ' + t('refreshAllQuotas'))),
            h('button', { type: 'button', className: 'dsub-mini', onClick: close, title: t('closeModal') }, '✕'),
          ),
        ),
        error ? h('div', { className: 'dsub-bad', style: { marginBottom: 12 } }, error) : null,
        h('div', { className: 'dsub-tabs', style: { marginBottom: 16 } },
          [
            ['accounts', '👥 ' + t('tabAccounts')],
            ['trace', '🧭 ' + t('tabTrace')],
            ['savings', '💰 ' + t('tabSavings')],
            ['activity', '📊 ' + t('tabActivity')],
          ].map(([id, label]) => h('button', {
            key: id,
            type: 'button',
            className: 'dsub-tab' + (tab === id ? ' dsub-tabActive' : ''),
            onClick: () => setTab(id),
          }, label)),
        ),
        tab === 'accounts' ? h('div', null,
          accounts.length ? h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 12 } },
            accounts.map((acc, idx) => {
              const prov = (acc.provider || 'llm').toUpperCase()
              const pct = acc.usagePercent != null ? Math.round(acc.usagePercent) : null
              const rem = pct != null ? Math.max(0, 100 - pct) : 100
              const isCooling = acc.cooldownUntil && acc.cooldownUntil > Date.now()
              const isQuarantine = acc.quarantineUntil && Number(acc.quarantineUntil) > Date.now()
              const accSav = savings && savings.byAccount && savings.byAccount[acc.ref]
              let statusLabel = '🟢 ' + t('healthActive')
              if (isQuarantine) statusLabel = '⛔ ' + (acc.quarantineReason || t('healthQuarantine'))
              else if (isCooling) statusLabel = '⏸ ' + t('subsCooldown')
              else if (!acc.configured) statusLabel = '⚪ ' + t('notConnected')

              return h('div', { key: acc.ref || idx, className: 'dsub-card', style: { padding: '12px 14px' } },
                h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 } },
                  h('span', { style: { fontWeight: 700, fontSize: '13px' } }, prov + ' #' + (acc.index || 1) + (acc.label ? ' · ' + acc.label : '')),
                  h('span', { style: { fontSize: '11px' } }, statusLabel),
                ),
                pct != null ? h('div', { style: { marginBottom: 8 } },
                  h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '11.5px', marginBottom: 2 } },
                    h('span', { className: 'dsub-dim' }, t('usageRemaining')),
                    h('span', { style: { fontWeight: 600 } }, rem + '%'),
                  ),
                  h('div', { className: 'dsub-barTrack', style: { height: 5 } },
                    h('div', { className: 'dsub-barFillGrad', style: { width: rem + '%' } }),
                  ),
                ) : null,
                accSav ? h('div', { className: 'dsub-sub', style: { display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6, fontSize: '11px' } },
                  h('span', null, '💰 $' + accSav.equivalentCost.toFixed(2) + ' value'),
                  accSav.roiLabel !== 'n/a' ? h('span', { style: { fontWeight: 600 } }, '· ' + accSav.roiLabel + ' ROI') : null,
                  accSav.cacheSavingsCost > 0 ? h('span', { style: { color: 'var(--dsw-alias-state-success-primary)' } }, '· ⚡ $' + accSav.cacheSavingsCost.toFixed(2) + ' cache') : null,
                ) : null,
              )
            })
          ) : h('div', { className: 'dsub-dim' }, t('noAccountsConfigured'))
        ) : null,
        tab === 'trace' ? h('div', null,
          trace ? h('div', null,
            trace.countsByReason ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 12 } },
              Object.entries(trace.countsByReason).map(([reason, count]) => h('span', {
                key: reason,
                className: 'dsub-pillTag',
                style: { background: 'var(--dsw-alias-bg-layer-3)', fontSize: '11px', padding: '3px 8px' },
              }, reason + ': ' + count))
            ) : null,
            trace.recentDecisions && trace.recentDecisions.length ? h('table', { className: 'dsub-table-clean' },
              h('thead', null,
                h('tr', null,
                  h('th', null, t('healthTime') || 'Time'),
                  h('th', null, t('healthProvider') || 'Provider'),
                  h('th', null, t('healthModel') || 'Model'),
                  h('th', null, t('routingReason') || 'Reason'),
                  h('th', null, t('healthLatency') || 'Latency'),
                  h('th', null, t('cacheHit') || 'Cache Hit'),
                ),
              ),
              h('tbody', null,
                trace.recentDecisions.map((dec, i) => h('tr', { key: i },
                  h('td', { className: 'dsub-dim' }, new Date(dec.ts).toLocaleTimeString()),
                  h('td', { style: { fontWeight: 600 } }, (dec.provider || '—').toUpperCase()),
                  h('td', null, h('code', { style: { fontSize: '11px' } }, dec.model || '—')),
                  h('td', null, h('span', { className: 'dsub-pillTag' }, dec.reason || 'round_robin')),
                  h('td', null, dec.ms + ' ms'),
                  h('td', null, dec.cacheHit ? '⚡ YES' : '—'),
                ))
              )
            ) : h('div', { className: 'dsub-dim' }, t('noRoutingHistory') || 'No routing decisions recorded yet.')
          ) : h('div', { className: 'dsub-dim' }, t('loading') || 'Loading…')
        ) : null,
        tab === 'savings' ? h('div', null,
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 } },
            h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t('timeframeScope') || 'Timeframe'),
            h('div', { style: { display: 'flex', gap: 4 } },
              ['24h', '7d', '30d', 'all'].map((tf) => h('button', {
                key: tf,
                type: 'button',
                className: 'dsub-mini' + (timeframe === tf ? ' dsub-btnActive' : ''),
                onClick: () => setTimeframe(tf),
              }, tf.toUpperCase()))
            ),
          ),
          h('div', { className: 'dsub-dash-kpis' },
            h('div', { className: 'dsub-dash-card' },
              h('div', { className: 'dsub-dash-kpi-val', style: { color: 'var(--dsw-alias-brand-primary)' } }, '$' + (currentTf.equivalentCost != null ? Number(currentTf.equivalentCost).toFixed(2) : '0.00')),
              h('div', { className: 'dsub-dash-kpi-lbl' }, t('deliveredValue')),
            ),
            h('div', { className: 'dsub-dash-card' },
              h('div', { className: 'dsub-dash-kpi-val', style: { color: 'var(--dsw-alias-state-success-primary)' } }, '$' + (currentTf.cacheSavingsCost != null ? Number(currentTf.cacheSavingsCost).toFixed(2) : '0.00')),
              h('div', { className: 'dsub-dash-kpi-lbl' }, t('cacheSavings')),
            ),
            h('div', { className: 'dsub-dash-card' },
              h('div', { className: 'dsub-dash-kpi-val' }, '$' + (currentTf.subscriptionCost != null ? Number(currentTf.subscriptionCost).toFixed(2) : '0.00')),
              h('div', { className: 'dsub-dash-kpi-lbl' }, t('subBaseline')),
            ),
            h('div', { className: 'dsub-dash-card' },
              h('div', { className: 'dsub-dash-kpi-val', style: { fontWeight: 800 } }, currentTf.roiLabel || 'n/a'),
              h('div', { className: 'dsub-dash-kpi-lbl' }, t('roiLabel')),
            ),
          ),
          savings && savings.byProvider && Object.keys(savings.byProvider).length ? h('div', { style: { marginTop: 16 } },
            h('div', { style: { fontWeight: 600, fontSize: '13px', marginBottom: 8 } }, t('savingsByProvider') || 'Breakdown by Provider'),
            h('table', { className: 'dsub-table-clean' },
              h('thead', null,
                h('tr', null,
                  h('th', null, t('healthProvider') || 'Provider'),
                  h('th', null, t('statsRequests')),
                  h('th', null, t('deliveredValue')),
                  h('th', null, t('cacheSavings')),
                  h('th', null, t('roiLabel')),
                ),
              ),
              h('tbody', null,
                Object.entries(savings.byProvider).map(([p, s]) => h('tr', { key: p },
                  h('td', { style: { fontWeight: 600 } }, p.toUpperCase()),
                  h('td', null, s.requests),
                  h('td', null, '$' + s.equivalentCost.toFixed(2)),
                  h('td', { style: { color: 'var(--dsw-alias-state-success-primary)' } }, '$' + s.cacheSavingsCost.toFixed(2)),
                  h('td', null, s.roiLabel),
                ))
              ),
            )
          ) : null,
        ) : null,
        tab === 'activity' ? h('div', null,
          analytics && analytics.hourly ? h('div', { className: 'dsub-card', style: { padding: 14 } },
            h('div', { style: { fontWeight: 600, fontSize: '13px', marginBottom: 8 } }, '📈 24h Request Activity'),
            h('div', { className: 'dsub-chart-bars', style: { height: 80 } },
              analytics.hourly.map((b, idx) => {
                const maxReq = Math.max(1, ...analytics.hourly.map((x) => x.requests || 0))
                const hPct = Math.round(((b.requests || 0) / maxReq) * 100)
                return h('div', {
                  key: idx,
                  className: 'dsub-chart-col',
                  title: b.label + ': ' + b.requests + ' reqs',
                  style: { height: Math.max(4, hPct) + '%' },
                })
              })
            ),
          ) : h('div', { className: 'dsub-dim' }, t('noActivityRecorded') || 'No activity recorded yet.')
        ) : null,
      )
    }

    // #1267/#1268: runtime-monitor toggles live in a lazy panel so the main
    // client bundle stays under its size floor.
    function QualityFlightSettings(props) {
      const t = (props && props.t) || ((k) => k)
      const draft = (props && props.draft) || {}
      const setDraft = (props && props.setDraft) || (() => {})
      const setQuality = (enabled) => setDraft((d) => Object.assign({}, d, {
        qualitySentinel: Object.assign({}, d.qualitySentinel || {}, { enabled }),
      }))
      const setFlight = (patch) => setDraft((d) => Object.assign({}, d, {
        diagnostics: Object.assign({}, d.diagnostics || {}, {
          flightRecorder: Object.assign({}, (d.diagnostics && d.diagnostics.flightRecorder) || {}, patch),
        }),
      }))
      const flight = (draft.diagnostics && draft.diagnostics.flightRecorder) || {}
      return h(React.Fragment, null,
        h('div', { className: 'dsub-row', style: { marginTop: 8 } },
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: !(draft.qualitySentinel && draft.qualitySentinel.enabled === false), onChange: (e) => setQuality(e.target.checked) }),
            h('span', null, t('qualitySentinel')),
          ),
          h('div', { className: 'dsub-sub' }, t('qualitySentinelHint')),
        ),
        h('div', { className: 'dsub-row', style: { marginTop: 8, flexWrap: 'wrap' } },
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: flight.enabled !== false, onChange: (e) => setFlight({ enabled: e.target.checked }) }),
            h('span', null, t('flightRecorderTitle')),
          ),
          h('select', { className: 'dsub-select', value: flight.mode || 'shape-only', onChange: (e) => setFlight({ mode: e.target.value }) },
            h('option', { value: 'shape-only' }, t('flightRecorderModeShapeOnly')),
            h('option', { value: 'redacted-full' }, t('flightRecorderModeRedacted')),
          ),
          h('div', { className: 'dsub-sub' }, t('flightRecorderHint')),
        ),
      )
    }

    // #1267: RAM-only failure list with one-click sanitized bug-report export.
    function FlightRecorderPanel(props) {
      const t = (props && props.t) || ((k) => k)
      const copyText = (props && props.copyText) || (() => {})
      const [state, setState] = React.useState({ entries: [], detail: null, error: null, busy: false, enabled: true, mode: 'shape-only' })
      const refresh = () => {
        fetch('/dsh-subscriptions/flight-recorder', { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (!data.ok) throw new Error((data.error && data.error.message) || 'HTTP error')
            setState((st) => Object.assign({}, st, {
              entries: data.entries || [],
              enabled: data.enabled !== false,
              mode: data.mode || 'shape-only',
              error: null,
            }))
          })
          .catch((err) => setState((st) => Object.assign({}, st, { error: String(err && err.message || err) })))
      }
      React.useEffect(() => { refresh() }, [])
      const openEntry = (id) => {
        fetch('/dsh-subscriptions/flight-recorder/' + encodeURIComponent(id), { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (!data.ok) throw new Error((data.error && data.error.message) || 'HTTP error')
            setState((st) => Object.assign({}, st, { detail: data.entry, error: null }))
          })
          .catch((err) => setState((st) => Object.assign({}, st, { error: String(err && err.message || err) })))
      }
      const clearAll = () => {
        setState((st) => Object.assign({}, st, { busy: true }))
        fetch('/dsh-subscriptions/flight-recorder/clear', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
          .then((res) => res.json())
          .then((data) => {
            if (!data.ok) throw new Error((data.error && data.error.message) || 'HTTP error')
            setState((st) => Object.assign({}, st, { busy: false, detail: null, entries: [], error: null }))
          })
          .catch((err) => setState((st) => Object.assign({}, st, { busy: false, error: String(err && err.message || err) })))
      }
      const copyReport = (id) => fetch('/dsh-subscriptions/flight-recorder/' + encodeURIComponent(id) + '/export', { cache: 'no-store' })
        .then((res) => res.text())
        .then((text) => copyText(text))
        .catch((err) => setState((st) => Object.assign({}, st, { error: String(err && err.message || err) })))
      const reasonLabel = (reason) => reason === 'http_error' ? t('flightReason_http_error')
        : reason === 'network_error' ? t('flightReason_network_error')
          : reason === 'sse_abort' ? t('flightReason_sse_abort')
            : reason === 'invalid_tool_call' ? t('flightReason_invalid_tool_call')
              : reason === 'debug_mark' ? t('flightReason_debug_mark') : t('flightReason_unknown')
      return h('div', { className: 'dsub-section-card', 'data-panel': 'flight-recorder' },
        h('div', { className: 'dsub-section-title' }, t('flightRecorderTitle'),
          h('span', { className: 'dsub-row', style: { marginTop: 0, gap: 4 } },
            h('button', { type: 'button', className: 'dsub-mini', onClick: refresh }, t('flightRecorderRefresh')),
            h('button', { type: 'button', className: 'dsub-mini', disabled: state.busy || !state.entries.length, onClick: clearAll }, t('flightRecorderClear')),
          ),
        ),
        h('div', { className: 'dsub-section-desc' }, t('flightRecorderHint')),
        h('div', { className: 'dsub-dim' }, (state.enabled ? t('flightRecorderEnabled') : t('flightRecorderDisabled')) + ' · ' + (state.mode === 'redacted-full' ? t('flightRecorderModeRedacted') : t('flightRecorderModeShapeOnly'))),
        state.entries.length === 0
          ? h('div', { className: 'dsub-empty' }, t('flightRecorderEmpty'))
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 } },
            state.entries.map((entry) => h('div', {
              key: entry.id,
              style: { padding: '6px 10px', background: 'var(--dsw-alias-bg-layer-2)', borderRadius: 6, fontSize: 11.5, borderLeft: '3px solid var(--dsw-alias-state-error-primary)' },
            },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' } },
                h('span', { style: { fontWeight: 600 } }, (entry.vendor || 'unknown').toUpperCase() + (entry.model ? ' · ' + entry.model : '') + (entry.accountRef ? ' · ' + entry.accountRef : '')),
                h('span', { className: 'dsub-dim' }, String(entry.timestamp || '').slice(11, 19)),
              ),
              h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginTop: 3 } },
                h('span', { className: 'dsub-pillTag' }, reasonLabel(entry.reason)),
                entry.responseStatus ? h('span', { className: 'dsub-dim' }, 'HTTP ' + entry.responseStatus) : null,
                entry.errorCode ? h('span', { className: 'dsub-dim' }, entry.errorCode) : null,
                entry.durationMs != null ? h('span', { className: 'dsub-dim' }, entry.durationMs + ' ms') : null,
                h('button', { type: 'button', className: 'dsub-mini', onClick: () => openEntry(entry.id) }, t('flightRecorderDetails')),
                h('a', { className: 'dsub-mini', href: '/dsh-subscriptions/flight-recorder/' + encodeURIComponent(entry.id) + '/export', target: '_blank', rel: 'noopener noreferrer' }, t('flightRecorderExport')),
              ),
            )),
          ),
        state.detail ? h('div', { style: { marginTop: 10 } },
          h('div', { className: 'dsub-row', style: { marginTop: 0 } },
            h('span', { className: 'dsub-h' }, t('flightRecorderDetails') + ' · ' + state.detail.id),
            h('button', { type: 'button', className: 'dsub-mini', onClick: () => copyReport(state.detail.id) }, t('flightRecorderCopy')),
            h('button', { type: 'button', className: 'dsub-mini', onClick: () => setState((st) => Object.assign({}, st, { detail: null })) }, t('flightRecorderClose')),
          ),
          h('pre', { className: 'dsub-diag', style: { maxHeight: 260, overflow: 'auto' } }, JSON.stringify(state.detail, null, 2)),
        ) : null,
        state.error ? h('div', { className: 'dsub-bad' }, state.error) : null,
      )
    }

    return { WebhookTestButton, VaultSnapshotsPanel, ProviderPacksPanel, SourcesPanel, AccountsDashboardPanel, SpeedToggle, GeneratedMediaRow, SubscriptionsPanel, FlightRecorderPanel, QualityFlightSettings }
  }
})
