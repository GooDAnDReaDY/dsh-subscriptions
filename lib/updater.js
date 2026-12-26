import { ignoreError } from './catch-log.js'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isLoopback, isTrustedSettingsRequest, writeJson } from './http.js'
import { readJsonLimited } from './http-json.js'
import { validProfileName } from './kit/dsh-home.js'

const UPDATE_TIMEOUT_MS = 10 * 60_000
const VERSION_CACHE_MS = 5 * 60_000
let latestCache

export { isLoopback }

export function isTrustedUpdateRequest(request, targetCtx) {
  return isTrustedSettingsRequest(request, targetCtx)
}

function profileNameFromArgv(argv) {
  for (let index = 2; index < argv.length; index += 1) {
    if (argv[index] === '--profile') return argv[index + 1]
    if (argv[index]?.startsWith('--profile=')) return argv[index].slice('--profile='.length)
  }
  return argv[2] === 'web' ? 'web' : undefined
}

function nonEmptyEnv(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function isFilePath(candidate) {
  try {
    return existsSync(candidate) && statSync(candidate).isFile()
  } catch (err) {
    ignoreError('updater.js: inspect profile path', err)
    return false
  }
}

/** A name that is a single segment directly under `<home>/profiles`. */
function profileNameInsideHome(profileDir, home) {
  const root = resolve(home, 'profiles')
  const relativePath = relative(root, profileDir)
  if (relativePath === '' || relativePath.startsWith('..') || isAbsolute(relativePath)) return undefined
  const segments = relativePath.split(sep).filter(Boolean)
  return segments.length === 1 && validProfileName(segments[0]) ? segments[0] : undefined
}

function findDshCliEntry() {
  const value = process.argv[1]
  if (value === undefined || value === '') return undefined
  const entry = value.startsWith('file:') ? fileURLToPath(value) : resolve(process.cwd(), value)
  if (!existsSync(entry)) return undefined
  for (let directory = dirname(entry); ; directory = dirname(directory)) {
    const manifestPath = resolve(directory, 'package.json')
    if (existsSync(manifestPath)) {
      try {
        // mimosa-ignore
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
        const bin = typeof manifest.bin === 'string'
          ? manifest.bin
          : typeof manifest.bin === 'object' && manifest.bin !== null
            ? manifest.bin.dsh
            : undefined
        if (manifest.name === '@deepseek-ai/dsh' && typeof bin === 'string'
          && !isAbsolute(bin) && resolve(directory, bin) === resolve(entry)) return entry
      } catch (err) {
        ignoreError('updater.js: manifest parse while locating the CLI', err)
      }
    }
    const parent = dirname(directory)
    if (parent === directory) return undefined
  }
}

/**
 * #1251: DSH_HOME and DSH_PROFILE_DIR are operator process configuration, not
 * HTTP input. Still, only an absolute path without `..` segments is accepted so
 * a malformed environment cannot climb out of the expected tree. A relative or
 * traversal-shaped value falls back instead of being resolved against cwd.
 */
function operatorDirectory(value, fallback) {
  const raw = nonEmptyEnv(value)
  if (!raw) return fallback
  const segments = raw.split(/[\\/]+/).filter(Boolean)
  if (!isAbsolute(raw) || segments.includes('..')) return fallback
  return normalize(raw)
}

/**
 * #1251: resolve the CLI working directory, the profile name passed to
 * `dsh plugin --profile ...`, and the CLI entry from one consistent view of
 * DSH_HOME / DSH_PROFILE_DIR / --profile. The previous fallback always used
 * `<DSH_HOME>/profiles/web`, so a named profile ran in the web profile
 * directory (or in ~/.dsh when DSH_HOME was set on an isolated host).
 *
 * Explicit DSH_PROFILE_DIR stays authoritative. A malformed profile name is
 * rejected and falls back to the web profile, so it can never traverse outside
 * the profiles root. A path conflict (the target exists as a file) disables
 * the automatic update instead of spawning a child in the wrong place.
 */
export function resolveProfileTarget(options = {}) {
  const env = options.env ?? process.env
  const argv = Array.isArray(options.argv) ? options.argv : process.argv
  const home = operatorDirectory(env.DSH_HOME, resolve(homedir(), '.dsh'))
  const selectedRaw = profileNameFromArgv(argv)
  const selected = validProfileName(selectedRaw) ? selectedRaw : undefined
  const explicitDir = operatorDirectory(env.DSH_PROFILE_DIR, '')
  const profileDir = explicitDir || join(home, 'profiles', selected ?? 'web')

  let profileName
  if (explicitDir) {
    // The explicit directory wins for cwd; derive the name from it when it is
    // a normal profile directory, otherwise keep the operator's choice.
    profileName = profileNameInsideHome(profileDir, home)
      ?? selected
      ?? (validProfileName(basename(profileDir)) ? basename(profileDir) : 'web')
  } else {
    profileName = selected ?? 'web'
  }

  const profileConflict = isFilePath(profileDir)
  return {
    profileName,
    profileDir,
    ...(profileConflict ? { profileConflict: true, canAutoUpdate: false } : {}),
  }
}

function getRuntime() {
  const target = resolveProfileTarget()
  const cliEntry = target.profileConflict === true ? undefined : findDshCliEntry()
  return cliEntry === undefined ? target : { ...target, cliEntry }
}

const EXACT_PACKAGE_SPEC = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

/** Only exact registry specs may reach the `dsh plugin add` process. */
export function assertExactPackageSpec(packageSpec) {
  const value = String(packageSpec || '')
  if (!EXACT_PACKAGE_SPEC.test(value)) {
    throw new Error('Invalid package specification for automatic update.')
  }
  return value
}

export function parseSemver(value) {
  const match = String(value).match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/)
  if (match === null) return undefined
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4]?.split('.') ?? [],
  }
}

function comparePrerelease(left, right) {
  if (left.length === 0 || right.length === 0) return left.length === right.length ? 0 : left.length === 0 ? 1 : -1
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (a === undefined || b === undefined) return a === b ? 0 : a === undefined ? -1 : 1
    if (a === b) continue
    const aNumeric = /^\d+$/.test(a)
    const bNumeric = /^\d+$/.test(b)
    if (aNumeric && bNumeric) {
      const aNumber = BigInt(a)
      const bNumber = BigInt(b)
      if (aNumber !== bNumber) return aNumber > bNumber ? 1 : -1
      continue
    }
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1
    return a > b ? 1 : -1
  }
  return 0
}

export function isNewerVersion(currentValue, candidateValue) {
  const current = parseSemver(currentValue)
  const candidate = parseSemver(candidateValue)
  if (current === undefined || candidate === undefined) return false
  for (let index = 0; index < 3; index += 1) {
    if (candidate.core[index] !== current.core[index]) return candidate.core[index] > current.core[index]
  }
  return comparePrerelease(candidate.prerelease, current.prerelease) > 0
}

export async function fetchLatestVersion(packageName, registry = 'https://registry.npmjs.org') {
  if (latestCache?.packageName === packageName && latestCache.registry === registry && Date.now() < latestCache.expiresAt) {
    return latestCache.version
  }
  try {
    const response = await fetch(`${registry.replace(/\/$/, '')}/${encodeURIComponent(packageName)}/latest`, {
      signal: AbortSignal.timeout(8_000),
    })
    if (!response.ok) return undefined
    const value = await readJsonLimited(response, 8 * 1024 * 1024)
    if (typeof value?.version !== 'string' || value.version === '') return undefined
    latestCache = { packageName, registry, version: value.version, expiresAt: Date.now() + VERSION_CACHE_MS }
    return value.version
  } catch {
    return undefined
  }
}

export async function readCurrentVersion(manifestUrl) {
  const value = JSON.parse(await readFile(manifestUrl, 'utf8'))
  if (typeof value?.version !== 'string' || value.version === '') throw new Error('Cannot read current plugin version.')
  return value.version
}

export async function getUpdaterStatus(options, target = getRuntime()) {
  const current = await readCurrentVersion(options.manifestUrl)
  const latest = await fetchLatestVersion(options.packageName, options.registry ?? 'https://registry.npmjs.org')
  return {
    ok: true,
    packageName: options.packageName,
    currentVersion: current,
    ...(latest === undefined ? {} : { latestVersion: latest }),
    latestCheckFailed: latest === undefined,
    updateAvailable: latest !== undefined && isNewerVersion(current, latest),
    profileName: target.profileName,
    canAutoUpdate: target.cliEntry !== undefined && target.profileConflict !== true,
    // #1251: expose the refusal so the UI can explain why an update is
    // unavailable instead of failing inside the child process.
    ...(target.profileConflict === true ? { profileConflict: true } : {}),
  }
}

export function readLockPid(lockPath) {
  try {
    if (!existsSync(lockPath)) return undefined
    const stat = statSync(lockPath)
    if (stat.isDirectory()) return undefined
    const content = readFileSync(lockPath, "utf8").trim()
    if (!content) return undefined
    try {
      const parsed = JSON.parse(content)
      if (parsed && typeof parsed.pid === "number") return parsed.pid
    } catch (err) {
      ignoreError('updater.js: invalid lockfile JSON, falling back to text', err)
    }
    const num = parseInt(content, 10)
    if (!isNaN(num) && num > 0) return num
    const match = String(content).match(/\b(\d{1,8})\b/)
    if (match) return Number(match[1])
    return undefined
  } catch {
    return undefined
  }
}

export function isPidAlive(pid) {
  if (typeof pid !== "number" || isNaN(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === "EPERM"
  }
}

export function checkAndCleanLock(profileDir, childPid) {
  const lockPath = resolve(profileDir, "package.json.lock")
  if (!existsSync(lockPath)) return { locked: false }
  const pid = readLockPid(lockPath)
  if (pid !== undefined) {
    if (isPidAlive(pid)) {
      if (childPid !== undefined && pid === childPid) {
        try {
          rmSync(lockPath, { recursive: true, force: true })
          return { locked: false, cleaned: true }
        } catch {
          return { locked: true, pid }
        }
      }
      return { locked: true, pid }
    }
    try {
      rmSync(lockPath, { recursive: true, force: true })
      return { locked: false, cleaned: true }
    } catch {
      return { locked: true, pid }
    }
  }
  if (childPid !== undefined) {
    try {
      rmSync(lockPath, { recursive: true, force: true })
      return { locked: false, cleaned: true }
    } catch (err) {
      ignoreError('updater.js: fallback lockfile cleanup', err)
    }
  }
  return { locked: true }
}

export async function installExactPackage(target, packageSpec, options = {}) {
  if (target.cliEntry === undefined) throw new Error('Automatic update is unavailable in this runtime.')
  if (target.profileConflict === true || isFilePath(target.profileDir)) {
    const error = new Error('The DSH profile directory resolves to a file; automatic update was skipped.')
    error.code = 'EPROFILE'
    throw error
  }
  const spec = assertExactPackageSpec(packageSpec)
  const lockStatus = checkAndCleanLock(target.profileDir)
  if (lockStatus.locked) {
    const error = new Error('Another plugin installation is currently in progress.')
    error.status = 409
    error.code = 'ELOCKED'
    throw error
  }
  await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [
      '--',
      target.cliEntry, 'plugin', '--profile', target.profileName, 'add',
      '--ignore-scripts',
      `--registry=${options.registry ?? 'https://registry.npmjs.org/'}`,
      '--',
      spec,
    ], {
      cwd: target.profileDir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1' },
    })
    let detail = ''
    child.stdout?.on('data', chunk => { detail = (detail + String(chunk)).slice(-4_000) })
    child.stderr?.on('data', chunk => { detail = (detail + String(chunk)).slice(-4_000) })
    let timedOut = false
    const timeoutMs = options.timeoutMs ?? UPDATE_TIMEOUT_MS
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGTERM') } catch (err) { ignoreError("updater.js: ignore if process is already terminated", err) }
      setTimeout(() => {
        try { child.kill('SIGKILL') } catch (err) { ignoreError("updater.js: ignore if process is already terminated", err) }
        checkAndCleanLock(target.profileDir, child.pid)
      }, 500).unref?.()
      reject(new Error('Update timed out; use the normal DSH update flow.'))
    }, timeoutMs)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', (code) => {
      clearTimeout(timer)
      if (timedOut) {
        checkAndCleanLock(target.profileDir, child.pid)
        return
      }
      if (code === 0) resolvePromise()
      else reject(new Error(detail.trim() || `Update exited with code ${String(code)}.`))
    })
  })
}

/**
 * Install `latestVersion`, and put `currentVersion` back if that install fails.
 * A failed update used to leave the profile on a half-written or rejected
 * package; the rollback keeps the previously working version installed.
 */
export async function updateWithRollback({ target, currentVersion, latestVersion, options = {}, install = installExactPackage }) {
  try {
    await install(target, `${options.packageName}@${latestVersion}`, options)
    return { updatedVersion: latestVersion, rollback: null }
  } catch (error) {
    let rollback = 'failed'
    try {
      await install(target, `${options.packageName}@${currentVersion}`, options)
      rollback = 'restored'
    } catch (rollbackError) {
      error.rollbackError = String(rollbackError?.message || rollbackError)
    }
    error.rollback = rollback
    throw error
  }
}

export function registerPluginUpdater(ctx, options) {
  let installing = false
  const endpoints = Array.isArray(options.endpoint)
    ? options.endpoint
    : [options.endpoint, ...(Array.isArray(options.aliases) ? options.aliases : [])]

  const handler = async (request, response) => {
      try {
        const target = getRuntime()
        // #965: status leaks version/profile metadata; gate every method.
        if (!isTrustedUpdateRequest(request, ctx)) {
          writeJson(response, 403, { ok: false, error: { code: 'forbidden', message: 'Rejected non-local or cross-origin update request.' } })
          return
        }
        if (request.method === 'GET' || request.method === 'HEAD') {
          const payload = await getUpdaterStatus(options, target)
          writeJson(response, 200, payload)
          return
        }
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'GET, HEAD, POST' })
          response.end()
          return
        }
        if (installing) {
          writeJson(response, 409, { ok: false, error: { code: 'busy', message: 'This plugin is already updating.' } })
          return
        }
        // #1251: a profile path conflict is not an installation opportunity.
        if (target.profileConflict === true) {
          writeJson(response, 409, { ok: false, error: { code: 'profile_conflict', message: 'The DSH profile directory resolves to a file; automatic update was skipped.' } })
          return
        }
        const profileLock = checkAndCleanLock(target.profileDir)
        if (profileLock.locked) {
          writeJson(response, 409, { ok: false, error: { code: 'busy', message: 'Another plugin installation is currently in progress in this profile.' } })
          return
        }
        installing = true
        try {
          const before = await getUpdaterStatus(options, target)
          if (before.latestVersion === undefined) {
            writeJson(response, 503, { ok: false, error: { code: 'unavailable', message: 'The latest version is temporarily unavailable.' } })
            return
          }
          if (!before.updateAvailable) {
            writeJson(response, 200, { ok: true, ...before })
            return
          }
          const result = await updateWithRollback({
            target,
            currentVersion: before.currentVersion,
            latestVersion: before.latestVersion,
            options,
          })
          writeJson(response, 200, {
            ok: true,
            ...before,
            updatedVersion: result.updatedVersion,
            restartRequired: true,
          })
        } finally {
          installing = false
        }
      } catch (error) {
        if (error?.status === 409 || error?.code === 'ELOCKED') {
          writeJson(response, 409, { ok: false, error: { code: 'busy', message: error.message || 'Another plugin installation is currently in progress.' } })
          return
        }
        if (error?.code === 'EPROFILE') {
          writeJson(response, 409, { ok: false, error: { code: 'profile_conflict', message: error.message } })
          return
        }
        ctx.logger?.warn?.(`plugin updater failed: ${String(error)}`)
        const rolledBack = error?.rollback === 'restored'
        const suffix = rolledBack
          ? ' Previous version restored.'
          : error?.rollback === 'failed' ? ' Rolling back also failed: ' + String(error.rollbackError || 'unknown error') : ''
        writeJson(response, 503, {
          ok: false,
          error: { code: 'update_failed', message: String(error?.message || error) + suffix },
          ...(error?.rollback ? { rollback: error.rollback } : {}),
        })
      }
  }

  const unregisters = endpoints.map((ep) => ctx.webServer.register({
    kind: 'exact',
    path: ep,
    handler,
  }))

  return () => {
    for (const un of unregisters) {
      if (typeof un === 'function') un()
    }
  }
}
