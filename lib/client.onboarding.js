/* global window */
// #1162-#1165: the first-run onboarding wizard, the empty overview prompts and
// the per-account health strip. They live in a chunk because client.js has a
// 150 000 B floor (#1094) and these are pure render helpers: every value and
// action arrives through props, so the section keeps the state.
window.__ModuleLoader__.load({
  id: '@goodandready/dsh-subscriptions',
  chunk: 'client.onboarding.js',
  factory: () => {
    /**
     * Build the onboarding components with the host's createElement.
     *
     * @param {object} deps
     * @param {Function} deps.h  createElement with portal handling
     */
    function createOnboarding(deps) {
      const h = deps.h
      const Fragment = deps.Fragment
      const React = deps.React

      function closeWizard(state) {
        state.setSetup({ open: false, step: 1, provider: '', method: 'browser' })
      }

      function startMethod(state, method) {
        const provider = state.setup.provider
        if (!provider) return
        state.setSetup((s) => Object.assign({}, s, { step: 3, method }))
        const action = method === 'browser' ? state.connect : (method === 'device' ? state.deviceStartLogin : state.importLocalCli)
        action(provider, 1).catch(state.fail)
      }

      /**
       * Three-step setup modal: provider, sign-in method, verification.
       *
       * @param {object} props
       * @param {Function} props.t
       * @param {object} props.state  setup/setSetup, names, device, loginLinks,
       *   checking, checkRes, doCheck, connect, deviceStartLogin, importLocalCli,
       *   fail, done
       */
      function SetupWizard(props) {
        const t = props.t
        const state = props.state
        const setup = state.setup
        if (!setup.open) return null
        const key = setup.provider + ':1'
        const dev = state.device[key]
        const link = state.loginLinks[key]
        const result = state.checkRes[key]
        return h('div', {
          className: 'dsub-modalWrap',
          onClick: (e) => { if (e.target === e.currentTarget) closeWizard(state) },
        },
          h('div', { className: 'dsub-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('setupTitle') },
            h('div', { className: 'dsub-modalHead' },
              h('div', { className: 'dsub-h' }, '🚀 ' + t('setupTitle')),
              h('button', {
                type: 'button', className: 'dsub-mini', 'aria-label': t('closeModal'),
                onClick: () => closeWizard(state),
              }, '✕'),
            ),
            h('div', { className: 'dsub-wizardSteps' },
              [1, 2, 3].map((step) => h('span', {
                key: step,
                className: 'dsub-wizardStep' + (setup.step === step ? ' dsub-wizardStepActive' : ''),
              }, String(step))),
            ),
            setup.step === 1 ? h('div', null,
              h('div', { className: 'dsub-sub', style: { margin: '8px 0' } }, t('wizardPickProvider')),
              h('div', { className: 'dsub-model-grid' },
                state.names.map((prov) => h('button', {
                  key: prov.id, type: 'button', className: 'dsub-mini',
                  onClick: () => state.setSetup((s) => Object.assign({}, s, { provider: prov.id, step: 2 })),
                }, prov.name))),
            ) : null,
            setup.step === 2 ? h('div', null,
              h('div', { className: 'dsub-sub', style: { margin: '8px 0' } }, t('wizardPickMethod')),
              h('div', { className: 'dsub-row', style: { flexWrap: 'wrap', gap: 8 } },
                h('button', { type: 'button', className: 'dsub-mini', onClick: () => startMethod(state, 'browser') }, t('wizardBrowser')),
                h('button', { type: 'button', className: 'dsub-mini', onClick: () => startMethod(state, 'device') }, t('wizardDevice')),
                h('button', { type: 'button', className: 'dsub-mini', onClick: () => startMethod(state, 'import') }, t('wizardImport')),
              ),
              h('div', { className: 'dsub-sub', style: { marginTop: 8 } }, t('wizardMethodHint')),
              h('button', {
                type: 'button', className: 'dsub-mini', style: { marginTop: 10 },
                onClick: () => state.setSetup((s) => Object.assign({}, s, { step: 1 })),
              }, t('wizardBack')),
            ) : null,
            setup.step === 3 ? h('div', null,
              h('div', { className: 'dsub-sub', style: { margin: '8px 0' } }, t('wizardVerifyHint')),
              dev && dev.userCode ? h('div', { className: 'dsub-row' },
                h('span', { className: 'dsub-sub' }, t('wizardDeviceCode') + ':'),
                h('code', { className: 'dsub-code' }, dev.userCode),
                dev.authUrl ? h('a', {
                  href: dev.authUrl, target: '_blank', rel: 'noopener noreferrer', className: 'dsub-mini',
                }, t('wizardOpenUrl')) : null,
              ) : null,
              link ? h('div', { className: 'dsub-row' },
                h('a', { href: link, target: '_blank', rel: 'noopener noreferrer', className: 'dsub-mini' }, t('wizardOpenUrl')),
              ) : null,
              h('div', { className: 'dsub-row', style: { marginTop: 10, flexWrap: 'wrap', gap: 8 } },
                h('button', {
                  type: 'button', className: 'dsub-mini', disabled: state.checking[key],
                  onClick: () => state.doCheck(setup.provider, 1),
                }, state.checking[key] ? t('checking') : t('wizardCheck')),
                h('button', { type: 'button', className: 'dsub-mini', onClick: state.done }, t('wizardDone')),
                h('button', {
                  type: 'button', className: 'dsub-mini',
                  onClick: () => state.setSetup((s) => Object.assign({}, s, { step: 2 })),
                }, t('wizardBack')),
              ),
              result ? h('div', {
                className: result.ok ? 'dsub-ok' : 'dsub-bad',
                style: { marginTop: 8 },
              },
                result.ok
                  ? (t('wizardConnected') + (result.latencyMs != null ? ' · ' + result.latencyMs + ' ms' : ''))
                  : ((result.error && (result.error.message || result.error.code)) || t('wizardFailed'))
              ) : null,
            ) : null,
            h('div', { className: 'dsub-row', style: { marginTop: 14, justifyContent: 'flex-end' } },
              h('button', { type: 'button', className: 'dsub-mini', onClick: () => closeWizard(state) }, t('wizardSkip')),
            ),
          ),
        )
      }

      /**
       * First-run helper: the three documented steps plus discovered CLI rows.
       *
       * @param {object} props
       * @param {Function} props.t
       * @param {object} props.state  busy, discovered, runDiscovery, setPickerOpen,
       *   importLocalCli, fail, start, runSmokeTest
       */
      function OnboardingPanel(props) {
        const t = props.t
        const state = props.state
        return h(
          'div', { className: 'dsub-group dsub-onboarding', 'data-pane': 'accounts', style: { marginBottom: '14px' } }
        ,
          h('div', { className: 'dsub-groupHead', style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
            '🚀 ' + t('onboardingTitle'),
            h('button', { type: 'button', className: 'dsub-mini dsub-btn-primary', onClick: state.start }, t('onboardingStart'))),
          h('ol', { className: 'dsub-onboard' },
            h('li', null, t('onboardingStep1') + ' ',
              h('button', { type: 'button', className: 'dsub-mini', onClick: state.setPickerOpen }, t('onboardingChooseProvider'))),
            h('li', null, t('onboardingStep2') + ' ',
              h('button', { type: 'button', className: 'dsub-mini', disabled: state.busy, onClick: state.runDiscovery },
                state.busy ? t('onboardingSearching') : t('onboardingFindLocal'))),
            h('li', null, t('onboardingStep3') + ' ',
              h('button', { type: 'button', className: 'dsub-mini', onClick: state.runSmokeTest }, t('runSmoke'))),
          ),
          state.discovered.length ? h('div', { className: 'dsub-sub', style: { marginTop: 8 } },
            t('onboardingFound') + ': ',
            state.discovered.slice(0, 8).map((row, idx) => h('button', {
              key: 'disc-' + idx,
              type: 'button',
              className: 'dsub-mini',
              style: { marginRight: 6, marginTop: 4 },
              onClick: () => state.importLocalCli(row.provider, Number(row.index) || 1).catch(state.fail),
            }, String(row.provider || 'cli') + (row.email ? ' · ' + row.email : '')))
          ) : null,
        )
      }

      /**
       * Overview prompts: no traffic yet, and a check-in-place health strip.
       *
       * @param {object} props
       * @param {Function} props.t
       * @param {object} props.state  connectedCount, telemetry, smoke, runSmokeTest,
       *   accounts, checkRes, checking, doCheck, badgeFor
       */
      function OverviewExtras(props) {
        const t = props.t
        const state = props.state
        return h(Fragment, null,
          state.connectedCount > 0 && state.telemetry && !state.telemetry.totalRequests ? h('div', {
            className: 'dsub-empty', 'data-pane': 'overview', style: { marginBottom: '14px' },
          },
            h('div', { className: 'dsub-emptyTitle' }, '📈 ' + t('emptyOverviewTitle')),
            h('div', { className: 'dsub-sub' }, t('emptyOverviewHint')),
            h('button', {
              type: 'button', className: 'dsub-mini',
              disabled: state.smoke.testing,
              onClick: state.runSmokeTest,
            }, state.smoke.testing ? t('checking') : t('runSmoke')),
          ) : null,
          state.accounts.length ? h('div', {
            className: 'dsub-group', 'data-pane': 'overview', style: { marginBottom: '14px' },
          },
            h('div', { className: 'dsub-groupHead' }, '🩺 ' + t('healthTitle')),
            h('div', { className: 'dsub-sub', style: { margin: '4px 0 8px' } }, t('healthHint')),
            h('div', { className: 'dsub-healthList' },
              state.accounts.map((account) => {
                const key = account.provider + ':' + (account.index || 1)
                const result = state.checkRes[key]
                const cooling = account.cooldownUntil && account.cooldownUntil > Date.now()
                const tone = account.isRevoked || account.validationUrl || account.authWarning
                  ? 'dsub-badge-bad'
                  : (cooling ? 'dsub-badge-warn' : 'dsub-badge-ok')
                return h('div', { className: 'dsub-row dsub-healthRow', key },
                  h('span', { className: 'dsub-healthName' }, account.provider + ' #' + (account.index || 1)),
                  h('span', { className: 'dsub-badge ' + tone }, state.badgeFor(account, t)),
                  h('button', {
                    type: 'button', className: 'dsub-mini',
                    disabled: state.checking[key],
                    onClick: () => state.doCheck(account.provider, account.index || 1),
                  }, state.checking[key] ? t('checking') : ('⚡ ' + t('testConnection'))),
                  result ? h('span', { className: result.ok ? 'dsub-ok' : 'dsub-bad' },
                    result.ok
                      ? (result.latencyMs != null ? result.latencyMs + ' ms' : 'ok')
                        + (result.quota && result.quota.remaining != null ? ' · ' + result.quota.remaining : '')
                        + (Array.isArray(result.cleared) && result.cleared.length ? ' · ' + result.cleared.join(', ') : '')
                      : ((result.error && (result.error.message || result.error.code)) || t('healthFailed'))
                  ) : null,
                  result && !result.ok ? h('button', {
                    type: 'button', className: 'dsub-mini',
                    onClick: () => state.runWizard(account.provider, account.index || 1),
                  }, '🩺 ' + t('openDiagnostics')) : null,
                )
              })
            ),
          ) : null,
        )
      }

      /**
       * A compact empty-state card.
       *
       * @param {object} props
       * @param {string} props.icon
       * @param {string} props.title
       * @param {string} props.hint
       * @param {string} props.action
       * @param {Function} props.onClick
       */
      function EmptyState(props) {
        return h('div', { className: 'dsub-empty' },
          h('div', { className: 'dsub-emptyTitle' }, props.icon + ' ' + props.title),
          h('div', { className: 'dsub-sub' }, props.hint),
          h('button', { type: 'button', className: 'dsub-mini', onClick: props.onClick }, props.action),
        )
      }

      /**
       * Settings search input and match feedback. The filter runs over the
       * already-rendered group tree (that is the #1043 contract) and jumps to
       * the first pane with a hit when the current one has none.
       *
       * @param {object} props
       * @param {Function} props.t
       * @param {object} props.rootRef        ref to the settings root
       * @param {string} props.query
       * @param {Function} props.setQuery
       * @param {string} props.tab
       * @param {Function} props.setTab
       * @param {boolean} props.dirty
       */
      function SettingsSearch(props) {
        const t = props.t
        const [info, setInfo] = React.useState({ matches: 0, query: '' })
        React.useEffect(() => {
          // #1165: panes mount lazily, so a query must first bring every group
          // into the DOM; otherwise settings on unopened tabs are invisible.
          const panes = ['overview', 'accounts', 'dashboard', 'routing', 'models', 'vault', 'notifications', 'advanced']
          if (props.query && props.mounted && panes.some((pane) => !props.mounted[pane])) props.mountAll()
          const root = props.rootRef.current
          if (!root) return
          const query = String(props.query || '').trim().toLowerCase()
          const groups = Array.from(root.querySelectorAll('.dsub-group, .dsub-details[data-pane], .dsub-block[data-pane]'))
          for (const mark of root.querySelectorAll('.dsub-searchHit')) mark.classList.remove('dsub-searchHit')
          let matches = 0
          let firstPane = ''
          for (const group of groups) {
            const hit = !query || (group.textContent || '').toLowerCase().includes(query)
            group.classList.toggle('dsub-hidden', !hit)
            if (!hit) continue
            matches += 1
            if (!firstPane) firstPane = group.getAttribute('data-pane') || ''
            if (query) {
              if (group.tagName === 'DETAILS') group.open = true
              for (const detail of group.querySelectorAll('details')) detail.open = true
              for (const row of group.querySelectorAll('.dsub-row')) {
                if ((row.textContent || '').toLowerCase().includes(query)) row.classList.add('dsub-searchHit')
              }
            }
          }
          setInfo({ matches, query })
          if (query && firstPane && firstPane !== props.tab
            && !groups.some((g) => g.getAttribute('data-pane') === props.tab && !g.classList.contains('dsub-hidden'))) {
            props.setTab(firstPane)
          }
        }, [props.query, props.tab, props.dirty, props.mounted])
        return h('div', { className: 'dsub-searchBar' },
          h('input', {
            type: 'search',
            className: 'dsub-search',
            placeholder: t('settingsSearch'),
            'aria-label': t('settingsSearch'),
            value: props.query,
            onChange: (e) => props.setQuery(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Escape') props.setQuery('') },
          }),
          props.query ? h('span', { className: 'dsub-sub dsub-searchInfo' },
            info.matches ? (info.matches + ' ' + (info.matches === 1 ? t('settingsMatchOne') : t('settingsMatches'))) : t('settingsNoMatches')) : null,
          props.query ? h('button', {
            type: 'button', className: 'dsub-mini', 'aria-label': t('clearSearch'),
            onClick: () => props.setQuery(''),
          }, '✕') : null,
        )
      }

      /**
       * Single lazy host for the first-run panel, overview prompts and setup
       * modal. Keeping them together costs one Suspense boundary in client.js.
       *
       * @param {object} props
       * @param {Function} props.t
       * @param {object} props.state
       */
      function OnboardingExtras(props) {
        const s = props.state
        const state = Object.assign({}, s, {
          fail: (e) => s.setErr(s.cleanErrorMessage(e.message || e)),
          start: () => s.setSetup({ open: true, step: 1, provider: '', method: 'browser' }),
        })
        state.done = () => {
          s.reload().catch(state.fail)
          s.setTab('accounts')
          closeWizard(state)
        }
        return h(Fragment, null,
          state.connectedCount === 0 ? h(OnboardingPanel, { t: props.t, state }) : null,
          h(OverviewExtras, { t: props.t, state }),
          h(SetupWizard, { t: props.t, state }),
        )
      }

      return { SettingsSearch, OnboardingExtras, EmptyState }
    }

    return { createOnboarding }
  },
})
