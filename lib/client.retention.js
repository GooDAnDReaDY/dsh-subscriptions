/* global window */
// #1179-#1183: the Insights pane. One lazy chunk keeps client.js under the
// #1094 budget while the five retention tools share the same data load.
window.__ModuleLoader__.load({
  id: '@goodandready/dsh-subscriptions',
  chunk: 'client.retention.js',
  factory: (require) => {
    /**
     * @param {object} deps
     * @param {Function} deps.h
     * @param {object} deps.React
     * @param {Function} deps.Fragment
     */
    function createRetention(deps) {
      const h = deps.h
      const React = deps.React
      const Fragment = deps.Fragment

      function money(value) {
        return '$' + (Number(value) || 0).toFixed(2)
      }

      function dateText(ts) {
        if (!ts) return '-'
        try { return new Date(ts).toLocaleString() } catch { return '-' }
      }

      function accountIndex(accounts, ref, provider) {
        const row = (accounts || []).find((a) => a && (a.ref === ref || (!ref && a.provider === provider)))
        return row && row.index ? row.index : 1
      }

      function resetAt(account) {
        return (account && account.quota && account.quota.resetAt) || (account && account.resetAt) || 0
      }

      // Literal keys keep the translation coverage check honest; the cause and
      // action strings themselves come from the server.
      function incidentLabel(t, cause) {
        switch (cause) {
          case 'auth': return t('incident_auth')
          case 'quota': return t('incident_quota')
          case 'rate_limit': return t('incident_rate_limit')
          case 'proxy': return t('incident_proxy')
          case 'network': return t('incident_network')
          case 'config': return t('incident_config')
          case 'client': return t('incident_client')
          case 'vendor': return t('incident_vendor')
          case 'fallback': return t('incident_fallback')
          default: return t('incident_unknown')
        }
      }

      function incidentAction(t, action) {
        switch (action) {
          case 'reauth': return t('incidentAction_reauth')
          case 'test': return t('incidentAction_test')
          case 'diagnostics': return t('incidentAction_diagnostics')
          case 'settings': return t('incidentAction_settings')
          case 'update': return t('incidentAction_update')
          default: return t('incidentAction_wait')
        }
      }

      function advisorLabel(t, code) {
        switch (code) {
          case 'repair_auth': return t('advisor_repair_auth')
          case 'account_cooldown': return t('advisor_account_cooldown')
          case 'account_quota': return t('advisor_account_quota')
          case 'low_roi': return t('advisor_low_roi')
          case 'rate_limit_cluster': return t('advisor_rate_limit_cluster')
          default: return t('advisor_error_rate')
        }
      }

      function advisorHint(t, code) {
        switch (code) {
          case 'repair_auth': return t('advisorHint_repair_auth')
          case 'account_cooldown': return t('advisorHint_account_cooldown')
          case 'account_quota': return t('advisorHint_account_quota')
          case 'low_roi': return t('advisorHint_low_roi')
          case 'rate_limit_cluster': return t('advisorHint_rate_limit_cluster')
          default: return t('advisorHint_error_rate')
        }
      }

      function advisorAction(t, action) {
        switch (action) {
          case 'reauth': return t('advisorAction_reauth')
          case 'test': return t('advisorAction_test')
          case 'planner': return t('advisorAction_planner')
          case 'accounts': return t('advisorAction_accounts')
          default: return t('advisorAction_diagnostics')
        }
      }

      function repairLabel(t, code) {
        if (code === 'auth') return t('repair_auth')
        if (code === 'quarantine') return t('repair_quarantine')
        return t('repair_cooldown')
      }

      function repairHint(t, code) {
        if (code === 'auth') return t('repairHint_auth')
        if (code === 'quarantine') return t('repairHint_quarantine')
        return t('repairHint_cooldown')
      }

      function repairAction(t, action) {
        if (action === 'reauth') return t('repairAction_reauth')
        if (action === 'diagnostics') return t('repairAction_diagnostics')
        return t('repairAction_test')
      }

      function RetentionPanel(props) {
        const t = props.t
        const [section, setSection] = React.useState('report')
        const [data, setData] = React.useState({ loading: true, weekly: null, incidents: [], recommendations: [], quotaLanes: null, proxyPool: [], error: '' })
        const [accounts, setAccounts] = React.useState(Array.isArray(props.accounts) ? props.accounts : [])
        const [busy, setBusy] = React.useState('')
        const [notice, setNotice] = React.useState('')
        const [planRef, setPlanRef] = React.useState('')
        const [perDay, setPerDay] = React.useState(20)
        const [perRequest, setPerRequest] = React.useState(2000)
        const [plan, setPlan] = React.useState(null)

        const reload = () => {
          setData((d) => Object.assign({}, d, { loading: true, error: '' }))
          return Promise.all([
            fetch('/dsh-subscriptions/analytics/weekly', { cache: 'no-store' }).then((r) => r.json()),
            fetch('/dsh-subscriptions/status', { cache: 'no-store' }).then((r) => r.json()).catch(() => null),
          ]).then(([weekly, status]) => {
            setData({
              loading: false,
              weekly: weekly && weekly.ok ? weekly.weekly : null,
              incidents: (weekly && weekly.incidents) || [],
              recommendations: (weekly && weekly.recommendations) || [],
              quotaLanes: status && status.quotaLanes ? status.quotaLanes : null,
              proxyPool: status && Array.isArray(status.proxyPool) ? status.proxyPool : [],
              error: weekly && weekly.ok ? '' : ((weekly && weekly.error && weekly.error.message) || t('insightsLoadFailed')),
            })
            if (status && Array.isArray(status.accounts)) setAccounts(status.accounts)
          }).catch((e) => setData((d) => Object.assign({}, d, { loading: false, error: String(e && e.message || e) })))
        }

        React.useEffect(() => { reload() }, [])
        React.useEffect(() => {
          if (section !== 'planner' || planRef) return
          const first = accounts.find((a) => a && a.configured)
          if (first) setPlanRef(first.ref)
        }, [section, accounts, planRef])
        React.useEffect(() => {
          if (section !== 'planner' || !planRef) return
          let live = true
          fetch('/dsh-subscriptions/quota/plan?ref=' + encodeURIComponent(planRef)
            + '&requestsPerDay=' + encodeURIComponent(perDay)
            + '&tokensPerRequest=' + encodeURIComponent(perRequest), { cache: 'no-store' })
            .then((r) => r.json())
            .then((j) => { if (live) setPlan(j && j.ok ? j.plan : null) })
            .catch(() => { if (live) setPlan(null) })
          return () => { live = false }
        }, [section, planRef, perDay, perRequest])

        const runProbe = (provider, index) => {
          const key = provider + ':' + index
          setBusy(key)
          setNotice('')
          return fetch('/dsh-subscriptions/probe?mode=check', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider, index }),
          }).then((r) => r.json()).then((j) => {
            setNotice(j && j.ok ? t('repairProbeOk') : t('repairProbeFailed'))
          }).catch(() => setNotice(t('repairProbeFailed')))
            .finally(() => { setBusy(''); reload() })
        }

        const runAction = (action, item) => {
          const index = item.index || accountIndex(accounts, item.ref, item.provider)
          if (action === 'reauth') {
            if (props.connect) props.connect(item.provider, index).catch((e) => setNotice(String(e && e.message || e)))
            return
          }
          if (action === 'diagnostics') {
            if (props.runWizard) props.runWizard(item.provider, index, item.ref || null)
            return
          }
          if (action === 'settings' || action === 'update') {
            if (props.setTab) props.setTab('advanced')
            return
          }
          if (action === 'planner') {
            setPlanRef(item.ref || '')
            setSection('planner')
            return
          }
          if (action === 'accounts') {
            if (props.setTab) props.setTab('accounts')
            return
          }
          if (action === 'wait') return
          runProbe(item.provider, index)
        }

        const weekly = data.weekly
        const tabs = [
          ['report', t('insightsReport')],
          ['incidents', t('insightsIncidents')],
          ['planner', t('insightsPlanner')],
          ['advisor', t('insightsAdvisor')],
          ['repair', t('insightsRepair')],
        ]
        return h('div', { className: 'dsub-retention' },
          h('div', { className: 'dsub-ret-tabs' },
            tabs.map(([id, label]) => h('button', {
              key: id, type: 'button',
              className: 'dsub-mini' + (section === id ? ' dsub-btnActive' : ''),
              onClick: () => setSection(id),
            }, label)),
            h('button', { type: 'button', className: 'dsub-mini', onClick: reload }, data.loading ? '…' : '↻'),
          ),
          data.error ? h('div', { className: 'dsub-bad' }, data.error) : null,
          notice ? h('div', { className: 'dsub-sub' }, notice) : null,
          section === 'report' ? h(ReportView, { t, weekly, loading: data.loading, quotaLanes: data.quotaLanes, proxyPool: data.proxyPool }) : null,
          section === 'incidents' ? h(IncidentsView, { t, incidents: data.incidents, accounts, runAction, busy }) : null,
          section === 'planner' ? h(PlannerView, {
            t, accounts, planRef, setPlanRef, perDay, setPerDay, perRequest, setPerRequest, plan,
          }) : null,
          section === 'advisor' ? h(AdvisorView, { t, recommendations: data.recommendations, runAction }) : null,
          section === 'repair' ? h(RepairView, {
            t, accounts, busy, runAction, runProbe, notice,
          }) : null,
        )
      }

      function ReportView(props) {
        const t = props.t
        if (props.loading && !props.weekly) return h('div', { className: 'dsub-sub' }, t('loading'))
        const week = props.weekly
        const totals = (week && week.totals) || {}
        if (!totals.requests) return h('div', { className: 'dsub-empty' },
          h('div', { className: 'dsub-emptyTitle' }, '📈 ' + t('insightsNoData')),
          h('div', { className: 'dsub-sub' }, t('insightsNoDataHint')),
        )
        const max = Math.max(1, ...(week.days || []).map((d) => d.requests || 0))
        return h('div', null,
          h('div', { className: 'dsub-ret-cards' },
            h('div', { className: 'dsub-stat-box' }, h('div', { className: 'dsub-stat-val' }, String(totals.requests)), h('div', { className: 'dsub-stat-lbl' }, t('insightsRequests'))),
            h('div', { className: 'dsub-stat-box' }, h('div', { className: 'dsub-stat-val' }, money(totals.equivalentCost)), h('div', { className: 'dsub-stat-lbl' }, t('insightsApiValue'))),
            h('div', { className: 'dsub-stat-box' }, h('div', { className: 'dsub-stat-val' }, totals.roiLabel || 'n/a'), h('div', { className: 'dsub-stat-lbl' }, t('insightsRoi'))),
            h('div', { className: 'dsub-stat-box' }, h('div', { className: 'dsub-stat-val' }, String(totals.fallbacks || 0)), h('div', { className: 'dsub-stat-lbl' }, t('insightsFallbacks'))),
          ),
          h('div', { className: 'dsub-ret-chart' },
            (week.days || []).map((day) => h('div', { key: day.day, className: 'dsub-ret-barWrap', title: day.day + ': ' + day.requests },
              h('div', { className: 'dsub-ret-bar', style: { height: Math.max(3, Math.round((day.requests / max) * 52)) + 'px' } }),
              h('span', { className: 'dsub-ret-day' }, day.day.slice(5)),
            ))),
          h('div', { className: 'dsub-sub' },
            (week.topProvider ? t('insightsTopProvider') + ' ' + week.topProvider.key + ' · ' : '')
            + (week.topModel ? t('insightsTopModel') + ' ' + week.topModel.key : '')),
          h('div', { className: 'dsub-sub' }, t('insightsWeekCost') + ': ' + money(totals.weeklyCost) + ' · ' + t('insightsErrors') + ': ' + (totals.errors || 0)),
          props.quotaLanes && props.quotaLanes.usage ? h('div', { className: 'dsub-sub' },
            t('lanesUsage') + ': ' + t('laneInteractive') + ' ' + (props.quotaLanes.usage.interactive ? props.quotaLanes.usage.interactive.requests : 0) + ' · '
            + t('laneSubagent') + ' ' + (props.quotaLanes.usage.subagent ? props.quotaLanes.usage.subagent.requests : 0) + ' · '
            + t('laneBackground') + ' ' + (props.quotaLanes.usage.background ? props.quotaLanes.usage.background.requests : 0)
            + ' · ' + t('laneReserve') + ' ' + (Number(props.quotaLanes.reserveForInteractivePct) || 0) + '%',
          ) : null,
          h('div', { className: 'dsub-sub' }, t('proxyQuarantine') + ': '
            + ((props.proxyPool || []).filter((row) => row && (row.vendorQuarantined || []).length).map((row) => row.entry + ' (' + row.vendorQuarantined.join(', ') + ')').join(' · ') || t('proxyQuarantineNone'))),
        )
      }

      function IncidentsView(props) {
        const t = props.t
        if (!props.incidents.length) return h('div', { className: 'dsub-sub' }, t('insightsNoIncidents'))
        return h('div', { className: 'dsub-ret-list' },
          props.incidents.map((item) => h('div', { key: item.id, className: 'dsub-ret-row' },
            h('div', { className: 'dsub-ret-rowMain' },
              h('div', { className: 'dsub-h' }, incidentLabel(t, item.cause) + ' · ' + (item.provider || '?')),
              h('div', { className: 'dsub-sub' },
                dateText(item.ts) + (item.model ? ' · ' + item.model : '') + (item.status ? ' · HTTP ' + item.status : '') + (item.error ? ' · ' + item.error : '')),
            ),
            h('button', {
              type: 'button', className: 'dsub-mini',
              disabled: props.busy === item.provider + ':' + accountIndexFor(props.accounts, item),
              onClick: () => props.runAction(item.action, item),
            }, props.busy === item.provider + ':' + accountIndexFor(props.accounts, item)
              ? t('checking') : incidentAction(t, item.action)),
          )),
        )
      }

      function accountIndexFor(accounts, item) {
        return item.index || accountIndex(accounts, item.ref, item.provider)
      }

      function PlannerView(props) {
        const t = props.t
        const configured = (props.accounts || []).filter((a) => a && a.configured)
        const resets = configured.map((a) => ({ account: a, at: resetAt(a) })).filter((r) => r.at > Date.now())
          .sort((a, b) => a.at - b.at)
        return h('div', null,
          h('div', { className: 'dsub-row' },
            h('select', {
              className: 'dsub-select', value: props.planRef,
              onChange: (e) => props.setPlanRef(e.target.value),
            },
            h('option', { value: '' }, t('insightsPickAccount')),
            configured.map((a) => h('option', { key: a.ref, value: a.ref }, a.provider + ' #' + (a.index || 1)))),
            h('input', {
              className: 'dsub-inp', type: 'number', min: 0, value: props.perDay,
              onChange: (e) => props.setPerDay(Number(e.target.value) || 0),
              'aria-label': t('insightsPerDay'),
            }),
            h('span', { className: 'dsub-sub' }, t('insightsPerDayShort')),
            h('input', {
              className: 'dsub-inp', type: 'number', min: 0, value: props.perRequest,
              onChange: (e) => props.setPerRequest(Number(e.target.value) || 0),
              'aria-label': t('insightsTokensPerRequest'),
            }),
            h('span', { className: 'dsub-sub' }, t('insightsTokensShort')),
          ),
          !configured.length ? h('div', { className: 'dsub-sub' }, t('insightsNoAccounts')) : null,
          props.plan ? h('div', { className: 'dsub-ret-plan' },
            h('div', { className: 'dsub-h' }, t('insightsPlanTitle') + ' · ' + props.plan.provider),
            props.plan.insufficientData
              ? h('div', { className: 'dsub-sub' }, t('insightsPlanNoBurn'))
              : h(Fragment, null,
                h('div', { className: 'dsub-sub' },
                  t('insightsQuotaNow') + ': ' + Math.round(props.plan.quotaPercent) + '% · '
                  + t('insightsDaysLeft') + ': ' + props.plan.daysToExhaustion + ' · '
                  + t('insightsResetAt') + ': ' + dateText(props.plan.resetAt)),
                h('div', { className: props.plan.enoughUntilReset === false ? 'dsub-bad' : 'dsub-ok' },
                  props.plan.enoughUntilReset === false ? t('insightsNotEnough') : t('insightsEnough')),
              )) : null,
          resets.length ? h('div', { className: 'dsub-ret-resets' },
            h('div', { className: 'dsub-h' }, t('insightsUpcomingResets')),
            resets.slice(0, 8).map((r) => h('div', { key: r.account.ref, className: 'dsub-sub' },
              r.account.provider + ' #' + (r.account.index || 1) + ' · ' + dateText(r.at))),
          ) : null,
        )
      }

      function AdvisorView(props) {
        const t = props.t
        if (!props.recommendations.length) return h('div', { className: 'dsub-sub' }, t('insightsNoAdvice'))
        return h('div', { className: 'dsub-ret-list' },
          props.recommendations.map((rec) => h('div', { key: rec.id, className: 'dsub-ret-row dsub-ret-' + (rec.severity || 'info') },
            h('div', { className: 'dsub-ret-rowMain' },
              h('div', { className: 'dsub-h' }, advisorLabel(t, rec.code)),
              h('div', { className: 'dsub-sub' }, advisorHint(t, rec.code)
                + (rec.provider ? ' · ' + rec.provider + (rec.index ? ' #' + rec.index : '') : '')),
            ),
            h('button', {
              type: 'button', className: 'dsub-mini',
              onClick: () => props.runAction(rec.action, rec),
            }, advisorAction(t, rec.action)),
          )),
        )
      }

      function RepairView(props) {
        const t = props.t
        const now = Date.now()
        const issues = (props.accounts || []).filter((a) => a && a.configured).map((a) => {
          if (a.isRevoked || a.authWarning || a.refreshError) return { account: a, code: 'auth', action: 'reauth' }
          if (a.quarantineUntil && a.quarantineUntil > now) return { account: a, code: 'quarantine', action: 'diagnostics' }
          if (a.cooldownUntil && a.cooldownUntil > now) return { account: a, code: 'cooldown', action: 'test' }
          return null
        }).filter(Boolean)
        if (!issues.length) return h('div', { className: 'dsub-ok' }, t('repairAllGood'))
        return h('div', null,
          h('div', { className: 'dsub-row' },
            h('div', { className: 'dsub-h' }, t('repairTitle') + ' · ' + issues.length),
            h('button', {
              type: 'button', className: 'dsub-mini', disabled: Boolean(props.busy),
              onClick: async () => {
                for (const issue of issues) {
                  if (issue.code === 'auth') continue
                  await props.runProbe(issue.account.provider, issue.account.index || 1)
                }
              },
            }, props.busy ? t('checking') : t('repairCheckAll')),
          ),
          h('div', { className: 'dsub-ret-list' },
            issues.map((issue) => h('div', { key: issue.account.ref, className: 'dsub-ret-row' },
              h('div', { className: 'dsub-ret-rowMain' },
                h('div', { className: 'dsub-h' }, repairLabel(t, issue.code) + ' · ' + issue.account.provider + ' #' + (issue.account.index || 1)),
                h('div', { className: 'dsub-sub' }, repairHint(t, issue.code)),
              ),
              h('button', {
                type: 'button', className: 'dsub-mini',
                disabled: props.busy === issue.account.provider + ':' + (issue.account.index || 1),
                onClick: () => props.runAction(issue.action, issue.account),
              }, repairAction(t, issue.action)),
            )),
          ),
        )
      }

      function RoiPanel({ t }) {
        const [data, setData] = React.useState({ loading: true, rows: [], totals: null, upcomingRenewals: [], error: '' })
        const [edits, setEdits] = React.useState({})
        const [busy, setBusy] = React.useState('')
        const load = async () => {
          try {
            const res = await fetch('/dsh-subscriptions/roi')
            const json = await res.json().catch(() => ({}))
            if (!res.ok || !json.ok) throw new Error((json.error && json.error.message) || ('HTTP ' + res.status))
            setData({ loading: false, rows: json.accounts || [], totals: json.totals || null, upcomingRenewals: json.upcomingRenewals || [], error: '' })
          } catch (e) { setData((d) => Object.assign({}, d, { loading: false, error: String((e && e.message) || e) })) }
        }
        React.useEffect(() => { load() }, [])
        const editOf = (row) => Object.assign({
          monthlyCostUsd: row.monthlyCostUsd == null ? '' : String(row.monthlyCostUsd),
          renewalDay: row.renewalDay == null ? '' : String(row.renewalDay),
        }, edits[row.ref] || {})
        const change = (ref, key, value) => setEdits((m) => Object.assign({}, m, { [ref]: Object.assign({}, editOf({ ref }), m[ref] || {}, { [key]: value }) }))
        const save = async (row) => {
          const e = editOf(row)
          setBusy(row.ref); setData((d) => Object.assign({}, d, { error: '' }))
          try {
            const body = { monthlyCostUsd: e.monthlyCostUsd === '' ? null : Number(e.monthlyCostUsd), renewalDay: e.renewalDay === '' ? null : Number(e.renewalDay) }
            const res = await fetch('/dsh-subscriptions/accounts/' + encodeURIComponent(row.ref) + '/billing-meta', {
              method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
            })
            const json = await res.json().catch(() => ({}))
            if (!res.ok || !json.ok) throw new Error((json.error && json.error.message) || ('HTTP ' + res.status))
            await load()
          } catch (err) { setData((d) => Object.assign({}, d, { error: String((err && err.message) || err) })) }
          setBusy('')
        }
        const verdictLabel = (verdict) => {
          if (verdict === 'high_value') return t('roiVerdict_high_value')
          if (verdict === 'pays_for_itself') return t('roiVerdict_pays_for_itself')
          if (verdict === 'underutilized') return t('roiVerdict_underutilized')
          if (verdict === 'idle_cancel_candidate') return t('roiVerdict_idle_cancel_candidate')
          if (verdict === 'free') return t('roiVerdict_free')
          return t('roiVerdict_unpriced')
        }
        const verdictClass = (verdict) => verdict === 'high_value' ? 'dsub-ok' : (verdict === 'underutilized' ? 'dsub-warn' : (verdict === 'idle_cancel_candidate' ? 'dsub-bad' : 'dsub-sub'))
        const rows = data.rows || []
        return h('div', { className: 'dsub-block', 'data-roi-panel': '1' },
          h('div', { className: 'dsub-h' }, t('roiTitle')),
          h('div', { className: 'dsub-sub' }, t('roiHint') + (data.totals ? ' · ROI ' + (data.totals.roiMultiplier == null ? 'n/a' : data.totals.roiMultiplier + 'x') + ' · ' + t('roiPaid') + ' $' + data.totals.actualPaidUsd + ' / ' + t('roiApi') + ' $' + data.totals.apiEquivalentUsd : '')),
          data.error ? h('div', { className: 'dsub-bad' }, data.error) : null,
          rows.length ? h('div', { style: { marginTop: 6 } }, rows.map((row) => {
            const e = editOf(row)
            return h('div', { key: row.ref, className: 'dsub-row', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
              h('span', { className: 'dsub-h' }, (row.label || row.ref) + ' · ' + row.provider),
              h('span', { className: verdictClass(row.verdict) }, verdictLabel(row.verdict)),
              h('span', { className: 'dsub-sub' }, t('roiMultiplier') + ': ' + (row.roiMultiplier == null ? 'n/a' : row.roiMultiplier + 'x') + ' · ' + t('roiRenewal') + ': ' + (row.nextRenewalDate || '-') + (row.renewalInDays != null ? ' (' + row.renewalInDays + 'd)' : '')),
              h('input', { className: 'dsub-inp', style: { width: 90 }, type: 'number', min: 0, placeholder: t('roiPaid'), value: e.monthlyCostUsd, onChange: (ev) => change(row.ref, 'monthlyCostUsd', ev.target.value) }),
              h('input', { className: 'dsub-inp', style: { width: 60 }, type: 'number', min: 1, max: 31, placeholder: t('roiRenewal'), value: e.renewalDay, onChange: (ev) => change(row.ref, 'renewalDay', ev.target.value) }),
              h('button', { type: 'button', className: 'dsub-mini', disabled: busy === row.ref, onClick: () => save(row) }, busy === row.ref ? t('checking') : t('roiSave')),
            )
          })) : (data.loading ? null : h('div', { className: 'dsub-sub' }, t('roiEmpty'))),
          (data.upcomingRenewals || []).length ? h('div', { className: 'dsub-sub', style: { marginTop: 6 } },
            t('roiUpcoming') + ': ' + data.upcomingRenewals.map((row) => (row.label || row.ref) + ' ' + row.nextRenewalDate).join(', '),
          ) : null,
        )
      }

      // #1262: dry-run route simulator form. Read-only: the endpoint evaluates
      // the real routing rules without acquiring leases or spending tokens.
      function RouteSimulatorPanel(props) {
        const t = props.t
        const [model, setModel] = React.useState('')
        const [provider, setProvider] = React.useState('')
        const [contextTokens, setContextTokens] = React.useState('')
        const [hasTools, setHasTools] = React.useState(false)
        const [hasImages, setHasImages] = React.useState(false)
        const [atTime, setAtTime] = React.useState('')
        const [accounts, setAccounts] = React.useState([])
        const [overrides, setOverrides] = React.useState({})
        const [result, setResult] = React.useState(null)
        const [busy, setBusy] = React.useState(false)
        const [error, setError] = React.useState('')

        React.useEffect(() => {
          fetch('/dsh-subscriptions/config', { cache: 'no-store' })
            .then((res) => res.json())
            .then((data) => {
              const list = Array.isArray(data.accounts) ? data.accounts : []
              setAccounts(list)
              const catalog = Array.isArray(data.modelsCatalog) ? data.modelsCatalog : []
              if (catalog.length && catalog[0] && catalog[0].id) setModel((current) => current || catalog[0].id)
            })
            .catch((err) => setError(String(err && err.message || err)))
        }, [])

        const providers = Array.from(new Set(accounts.map((a) => a && a.provider).filter(Boolean)))
        const toggleOverride = (ref, checked) => {
          setOverrides((current) => {
            const next = Object.assign({}, current)
            if (checked) next[ref] = '429'
            else delete next[ref]
            return next
          })
        }
        const run = () => {
          setBusy(true)
          setError('')
          const body = { model, hasTools, hasImages }
          if (provider) body.provider = provider
          if (contextTokens !== '' && Number.isFinite(Number(contextTokens))) body.contextTokens = Number(contextTokens)
          if (atTime) body.atTime = atTime
          if (Object.keys(overrides).length) body.overrides = overrides
          return fetch('/dsh-subscriptions/routing/simulate', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }).then(async (res) => {
            const data = await res.json().catch(() => ({}))
            if (!res.ok || !data.ok) throw new Error((data.error && data.error.message) || ('HTTP ' + res.status))
            setResult(data)
          }).catch((err) => {
            setResult(null)
            setError(String(err && err.message || err))
          }).finally(() => setBusy(false))
        }

        const selected = result && result.selected
        const chain = (result && Array.isArray(result.fallbackChain)) ? result.fallbackChain : []
        const rules = (result && Array.isArray(result.matchedRules)) ? result.matchedRules : []
        const candidates = (result && Array.isArray(result.candidates)) ? result.candidates : []
        return h(Fragment, null, h(GatewayPanel, props), h(RoiPanel, props), h('div', { className: 'dsub-section-card', 'data-panel': 'route-simulator' },
          h('div', { className: 'dsub-section-title' }, t('routeSimulatorTitle')),
          h('div', { className: 'dsub-section-desc' }, t('routeSimulatorHint')),
          h('div', { className: 'dsub-row' },
            h('input', {
              className: 'dsub-inp dsub-grow',
              value: model,
              placeholder: t('routeSimulatorModel'),
              'aria-label': t('routeSimulatorModel'),
              onChange: (e) => setModel(e.target.value),
            }),
            h('select', {
              className: 'dsub-select',
              value: provider,
              'aria-label': t('routeSimulatorProvider'),
              onChange: (e) => setProvider(e.target.value),
            },
              h('option', { value: '' }, t('routeSimulatorProvider')),
              providers.map((p) => h('option', { key: p, value: p }, p)),
            ),
            h('input', {
              type: 'number',
              className: 'dsub-inp',
              style: { width: 110, minWidth: 110 },
              min: 0,
              value: contextTokens,
              placeholder: t('routeSimulatorContext'),
              'aria-label': t('routeSimulatorContext'),
              onChange: (e) => setContextTokens(e.target.value),
            }),
          ),
          h('div', { className: 'dsub-row', style: { gap: 12, flexWrap: 'wrap' } },
            h('label', { className: 'dsub-sub' }, h('input', { type: 'checkbox', checked: hasTools, onChange: (e) => setHasTools(e.target.checked) }), ' ' + t('routeSimulatorTools')),
            h('label', { className: 'dsub-sub' }, h('input', { type: 'checkbox', checked: hasImages, onChange: (e) => setHasImages(e.target.checked) }), ' ' + t('routeSimulatorImages')),
            h('input', {
              type: 'text',
              className: 'dsub-inp',
              style: { width: 190, minWidth: 190 },
              value: atTime,
              placeholder: t('routeSimulatorAtTime'),
              'aria-label': t('routeSimulatorAtTime'),
              onChange: (e) => setAtTime(e.target.value),
            }),
          ),
          accounts.length ? h('div', { className: 'dsub-sub', style: { marginTop: 6 } },
            t('routeSimulatorOverridesHint'),
            h('div', { className: 'dsub-row', style: { gap: 10, flexWrap: 'wrap' } },
              accounts.map((account) => {
                const ref = account.ref || ((account.provider || '') + ':' + (account.index || 1))
                return h('label', { key: ref, className: 'dsub-sub', style: { display: 'flex', alignItems: 'center', gap: 4 } },
                  h('input', { type: 'checkbox', checked: Boolean(overrides[ref]), onChange: (e) => toggleOverride(ref, e.target.checked) }),
                  ' ' + t('routeSimulatorOverrides') + ': ' + (account.provider || '') + ' #' + (account.index || 1),
                )
              }),
            ),
          ) : null,
          h('div', { className: 'dsub-row', style: { marginTop: 8 } },
            h('button', { type: 'button', className: 'dsub-mini dsub-btn-primary', disabled: busy || !model, onClick: run }, busy ? t('routeSimulatorRunning') : t('routeSimulatorRun')),
          ),
          error ? h('div', { className: 'dsub-bad' }, error) : null,
          result ? h('div', { style: { marginTop: 10 } },
            h('div', { className: selected ? 'dsub-ok' : 'dsub-bad' },
              selected
                ? t('routeSimulatorSelected') + ': ' + selected.provider + ' ' + selected.ref + ' · ' + selected.model + (selected.reason ? ' (' + selected.reason + ')' : '')
                : t('routeSimulatorNone'),
            ),
            h('div', { className: 'dsub-sub' },
              t('routeSimulatorFallback') + ': ' + (chain.length ? chain.map((row) => row.provider + (row.model ? ':' + row.model : '')).join(' -> ') : '—'),
            ),
            rules.length ? h('div', { className: 'dsub-sub' }, t('routeSimulatorRules') + ': ' + rules.map((rule) => rule.type + (rule.id ? ':' + rule.id : (rule.account ? ':' + rule.account : ''))).join(', ')) : null,
            h('div', { className: 'dsub-sub', style: { marginTop: 6 } }, t('routeSimulatorCandidates') + ': ' + candidates.length),
            candidates.map((row) => h('div', { key: row.ref, className: 'dsub-sub', style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
              h('span', { className: 'dsub-h' }, String(row.ref || '')),
              h('span', null, row.provider || ''),
              row.eligible
                ? h('span', { className: 'dsub-ok' }, t('routeSimulatorEligible') + ' · ' + t('routeSimulatorScore') + ' ' + row.score)
                : h('span', { className: 'dsub-bad' }, t('routeSimulatorExcluded') + ': ' + row.excludedReason),
            )),
          ) : null,
        ))
      }


      function GatewayPanel({ t }) {
        const [status, setStatus] = React.useState(null)
        const [activity, setActivity] = React.useState(null)
        const [name, setName] = React.useState('')
        const [preset, setPreset] = React.useState('balanced')
        const [secret, setSecret] = React.useState('')
        const [copied, setCopied] = React.useState(false)
        const [error, setError] = React.useState('')
        const [busy, setBusy] = React.useState(false)
        const load = async () => {
          try {
            const [res, actRes] = await Promise.all([
              fetch('/dsh-subscriptions/gateway/status'),
              fetch('/dsh-subscriptions/gateway/activity?limit=25'),
            ])
            const data = await res.json().catch(() => ({}))
            if (data.gateway) setStatus(data.gateway)
            const ad = await actRes.json().catch(() => ({}))
            if (ad.ok) setActivity(ad)
          } catch (e) { setError(String((e && e.message) || e)) }
        }
        React.useEffect(() => { load() }, [])
        const createToken = async () => {
          setBusy(true); setError(''); setCopied(false)
          try {
            const res = await fetch('/dsh-subscriptions/gateway/tokens', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: name || 'external-client', preset: preset || 'balanced' }),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok || !data.ok) throw new Error((data.error && data.error.message) || ('HTTP ' + res.status))
            setSecret(data.token || '')
            await load()
          } catch (e) { setError(String((e && e.message) || e)) }
          setBusy(false)
        }
        const revoke = async (id) => {
          setError('')
          try {
            const res = await fetch('/dsh-subscriptions/gateway/tokens/' + encodeURIComponent(id), { method: 'DELETE' })
            const data = await res.json().catch(() => ({}))
            if (!res.ok) throw new Error((data.error && data.error.message) || ('HTTP ' + res.status))
            await load()
          } catch (e) { setError(String((e && e.message) || e)) }
        }
        const togglePause = async (row) => {
          setError('')
          try {
            const action = row.paused ? 'resume' : 'pause'
            const res = await fetch('/dsh-subscriptions/gateway/tokens/' + encodeURIComponent(row.id) + '/' + action, { method: 'POST' })
            const data = await res.json().catch(() => ({}))
            if (!res.ok) throw new Error((data.error && data.error.message) || ('HTTP ' + res.status))
            await load()
          } catch (e) { setError(String((e && e.message) || e)) }
        }
        const base = status && status.address
          ? ('http://' + status.address.host + ':' + status.address.port)
          : ('http://' + ((status && status.host) || '127.0.0.1') + ':' + ((status && status.port) || 3091))
        const tokenValue = secret || '<YOUR_TOKEN>'
        const snippet = "export OPENAI_BASE_URL='" + base + "/v1'\nexport OPENAI_API_KEY='" + tokenValue + "'\nexport ANTHROPIC_BASE_URL='" + base + "'\nexport ANTHROPIC_API_KEY='" + tokenValue + "'"
        const copy = async () => {
          try {
            const clip = typeof navigator !== 'undefined' && navigator.clipboard
            if (!clip || typeof clip.writeText !== 'function') throw new Error('clipboard unavailable')
            await clip.writeText(snippet); setCopied(true)
          } catch (e) { setError(String((e && e.message) || e)) }
        }
        const tokens = (status && status.tokens) || []
        return h('div', { className: 'dsub-block', 'data-gateway-panel': '1', style: { marginBottom: 12 } },
          h('div', { className: 'dsub-h' }, t('gatewayTokens')),
          h('div', { className: 'dsub-sub' }, t('gatewayStatus') + ': ' + ((status && status.status) || 'disabled') + (status && status.error ? ' — ' + (status.error.message || status.error.code) : '')),
          h('div', { className: 'dsub-row', style: { gap: 8, flexWrap: 'wrap', marginTop: 6 } },
            h('input', { className: 'dsub-inp', value: name, placeholder: t('gatewayTokenName'), 'aria-label': t('gatewayTokenName'), onChange: (e) => setName(e.target.value) }),
            h('input', { className: 'dsub-inp', value: preset, placeholder: t('gatewayTokenPreset'), 'aria-label': t('gatewayTokenPreset'), onChange: (e) => setPreset(e.target.value) }),
            h('button', { type: 'button', className: 'dsub-mini dsub-btn-primary', disabled: busy, onClick: createToken }, busy ? t('checking') : t('gatewayCreateToken')),
          ),
          secret ? h('div', { className: 'dsub-sub', style: { marginTop: 6 } }, t('gatewayTokenSecret') + ' ' + secret) : null,
          error ? h('div', { className: 'dsub-bad' }, error) : null,
          tokens.length ? h('div', { className: 'dsub-sub', style: { marginTop: 6 } },
            tokens.map((row) => h('div', { key: row.id, className: 'dsub-row', style: { gap: 8, alignItems: 'center' } },
              h('span', null, (row.name || row.id) + ' · ' + (row.preset || 'balanced') + ' · ' + (row.revokedAt ? 'revoked' : row.paused ? t('gatewayPaused') : row.masked || row.id)),
              row.revokedAt ? null : h(Fragment, null,
                h('button', { type: 'button', className: 'dsub-mini', onClick: () => togglePause(row) }, row.paused ? t('gatewayResume') : t('gatewayPause')),
                h('button', { type: 'button', className: 'dsub-mini', onClick: () => revoke(row.id) }, t('gatewayRevoke')),
              ),
            )),
          ) : null,
          h('div', { className: 'dsub-row', style: { marginTop: 8 } },
            h('button', { type: 'button', className: 'dsub-mini', onClick: copy }, t('gatewayCopySnippet')),
            copied ? h('span', { className: 'dsub-ok' }, '✓') : null,
          ),
          h('pre', { className: 'dsub-sub', style: { whiteSpace: 'pre-wrap', marginTop: 6 } }, snippet),
          h('div', { className: 'dsub-h', style: { marginTop: 10 } }, t('gatewayActivity')),
          h('div', { className: 'dsub-sub' }, t('gatewayActivityHint')),
          activity && Array.isArray(activity.clients) && activity.clients.length
            ? h('div', { className: 'dsub-sub', style: { marginTop: 6 } },
              activity.clients.map((c) => h('div', { key: c.id || c.name, className: 'dsub-row', style: { gap: 8, flexWrap: 'wrap' } },
                h('span', { className: 'dsub-h' }, c.name || c.id || 'anonymous'),
                c.paused ? h('span', { className: 'dsub-bad' }, t('gatewayPaused')) : null,
                h('span', null, t('gatewayRequests') + ': ' + c.requests + ' · ' + t('gatewayTokensUsed') + ': ' + c.totalTokens + ' · ' + money(c.costUsd)),
                h('span', { className: 'dsub-sub' }, 'RPM ' + c.rpmUsed + '/' + (c.rpmLimit || '∞') + ' · TPM ' + c.tpmUsed + '/' + (c.tpmLimit || '∞')),
              )),
            ) : null,
          activity && Array.isArray(activity.entries) && activity.entries.length
            ? h('div', { className: 'dsub-sub', style: { marginTop: 6 } },
              activity.entries.map((row) => h('div', { key: row.id, className: 'dsub-row', style: { gap: 8, flexWrap: 'wrap' } },
                h('span', null, dateText(row.ts)),
                h('span', { className: row.ok ? 'dsub-ok' : 'dsub-bad' }, String(row.status || '')),
                h('span', null, (row.endpoint || '') + (row.model ? ' · ' + row.model : '') + (row.provider ? ' · ' + row.provider : '') + (row.account ? ' · ' + row.account : '')),
                h('span', { className: 'dsub-sub' }, (row.ttftMs != null ? 'TTFT ' + row.ttftMs + 'ms · ' : '') + row.totalTokens + ' tk · ' + money(row.costUsd)),
                row.error ? h('span', { className: 'dsub-bad' }, row.error.code + ': ' + row.error.message) : null,
              )),
            ) : h('div', { className: 'dsub-sub', style: { marginTop: 6 } }, t('gatewayNoActivity')),
        )
      }

      return { RetentionPanel, RouteSimulatorPanel, GatewayPanel, RoiPanel }
    }

    // #1262: also expose a directly lazy-loadable component so the routing
    // settings pane can render the simulator without growing client.js.
    const React = require('react')
    const shared = createRetention({ h: React.createElement, React, Fragment: React.Fragment })
    return { createRetention, RouteSimulatorPanel: shared.RouteSimulatorPanel, GatewayPanel: shared.GatewayPanel, RoiPanel: shared.RoiPanel }
  },
})
