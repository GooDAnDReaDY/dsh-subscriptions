/* global window */
// #1179-#1183: the Insights pane. One lazy chunk keeps client.js under the
// #1094 budget while the five retention tools share the same data load.
window.__ModuleLoader__.load({
  id: '@goodandready/dsh-subscriptions',
  chunk: 'client.retention.js',
  factory: () => {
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
        const [data, setData] = React.useState({ loading: true, weekly: null, incidents: [], recommendations: [], error: '' })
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
          section === 'report' ? h(ReportView, { t, weekly, loading: data.loading }) : null,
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

      return { RetentionPanel }
    }

    return { createRetention }
  },
})
