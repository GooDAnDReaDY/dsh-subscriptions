import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { userInfo } from 'node:os'

const execFileAsync = promisify(execFile)
const SERVICE = 'Claude Code-credentials'

export async function runWithInput(file, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr })
      else reject(Object.assign(new Error(stderr || ('security exited with ' + code)), { code }))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'"
}

export function validClaudeBlob(blob) {
  if (!blob || typeof blob !== 'object') return false
  if (typeof blob.accessToken !== 'string' || !blob.accessToken) return false
  if (typeof blob.refreshToken !== 'string' || !blob.refreshToken) return false
  return Number.isFinite(Number(blob.expiresAt))
}

/** Claude Code stores the OAuth blob under claudeAiOauth (or oauth). */
export function extractClaudeOauth(raw) {
  if (!raw || typeof raw !== 'object') return null
  const nested = raw.claudeAiOauth && typeof raw.claudeAiOauth === 'object'
    ? raw.claudeAiOauth
    : (raw.oauth && typeof raw.oauth === 'object' ? raw.oauth : null)
  const blob = nested || raw
  return validClaudeBlob(blob) ? blob : null
}

function wrapperKey(raw) {
  if (raw && raw.claudeAiOauth && typeof raw.claudeAiOauth === 'object') return 'claudeAiOauth'
  if (raw && raw.oauth && typeof raw.oauth === 'object') return 'oauth'
  return null
}

/**
 * Detect the two Claude OAuth token shapes that the UI can paste. An
 * access-only token must not be copied into refreshToken, and a refresh-only
 * token must trigger an initial refresh instead of being used as an access key.
 */
export function claudeBlobFromPastedTokens(apiKey, refreshToken) {
  const api = String(apiKey || '').trim()
  const refresh = String(refreshToken || '').trim()
  const access = api.startsWith('sk-ant-oat') ? api : (refresh.startsWith('sk-ant-oat') ? refresh : '')
  const refreshOnly = refresh.startsWith('sk-ant-ort') ? refresh : (api.startsWith('sk-ant-ort') ? api : '')
  if (access) {
    return {
      accessToken: access,
      refreshToken: refreshOnly,
      expiresAt: 0,
      ...(refreshOnly ? {} : { apiKeyOnly: true }),
    }
  }
  if (refreshOnly) return { accessToken: '', refreshToken: refreshOnly, expiresAt: 1 }
  return null
}

export function mergeClaudeCredentials(current, cli) {
  if (!validClaudeBlob(current)) return validClaudeBlob(cli) ? { ...cli } : null
  if (!validClaudeBlob(cli)) return { ...current }
  const currentExpiry = Number(current.expiresAt) || 0
  const cliExpiry = Number(cli.expiresAt) || 0
  if (cli.accessToken && cli.accessToken !== current.accessToken && cliExpiry > currentExpiry) {
    return { ...current, ...cli }
  }
  return { ...current }
}

export function canWriteClaudeKeychain(currentBlob, expectedAccessToken) {
  return Boolean(currentBlob && expectedAccessToken && currentBlob.accessToken === expectedAccessToken)
}

/**
 * @param {{exec?: any, service?: string, account?: string}} [options]
 */
async function readClaudeKeychainRaw({ exec = execFileAsync, service = SERVICE, account } = {}) {
  if (process.platform !== 'darwin') return null
  const accounts = account ? [account] : [userInfo().username, '']
  for (const acct of accounts) {
    const args = ['find-generic-password', '-s', service]
    if (acct) args.push('-a', acct)
    args.push('-w')
    try {
      const { stdout } = await exec('/usr/bin/security', args)
      const raw = JSON.parse(String(stdout || '').trim())
      const oauth = extractClaudeOauth(raw)
      if (oauth) return { raw, oauth, account: acct || null, key: wrapperKey(raw) }
    } catch (err) {
      if (err) continue
    }
  }
  return null
}

/**
 * macOS-only read; returns null on any failure so accounts stay usable.
 * @param {{exec?: any, service?: string, account?: string}} [options]
 */
export async function readClaudeKeychain(options = {}) {
  const raw = await readClaudeKeychainRaw(options)
  return raw ? raw.oauth : null
}

/**
 * Write back only when the stored blob still owns the expected old access token.
 * @param {any} blob
 * @param {string} expectedAccessToken
 * @param {{exec?: any, service?: string, account?: string, run?: any}} [options]
 */
export async function writeClaudeKeychain(blob, expectedAccessToken, { exec = execFileAsync, service = SERVICE, account, run = runWithInput } = {}) {
  if (process.platform !== 'darwin') return false
  if (!validClaudeBlob(blob) || !expectedAccessToken) return false
  const current = await readClaudeKeychainRaw({ exec, service, account })
  if (!current || !canWriteClaudeKeychain(current.oauth, expectedAccessToken)) return false
  try {
    // Preserve sibling fields (mcpOAuth, ...) when Claude Code uses a wrapper.
    const payload = current.key ? { ...current.raw, [current.key]: blob } : blob
    const targetAccount = current.account || account || userInfo().username
    // #965: never put the token blob on the security(1) argv; feed the whole
    // command through interactive mode on stdin so `ps` cannot see secrets.
    const command = 'add-generic-password -U -s ' + shellQuote(service)
      + ' -a ' + shellQuote(targetAccount) + ' -w ' + shellQuote(JSON.stringify(payload)) + '\n'
    await run('/usr/bin/security', ['-i'], command)
    return true
  } catch { return false }
}
