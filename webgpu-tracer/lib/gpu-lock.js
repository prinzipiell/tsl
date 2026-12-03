/**
 * A machine-wide GPU lock, so runs of webgpu-trace, and other GPU jobs that take the same lock, never time the GPU while
 * another one uses it. It waits for as long as the others take, and is held from the call until the process exits.
 *
 *   const lock = await acquireGpuLock({ onWait: (what) => note(`Waiting for the GPU, ${what}`) })
 *   lock.waited // seconds; lock.held is false where the lock couldn't be used, and lock.reason says why
 *
 * The lock is an atomic mkdir of /tmp/gpu-lock/gpu.lock, with its owner's pid, start and command in `owner`. Waiters
 * queue in /tmp/gpu-lock/queue, a ticket each named after its arrival and pid, rewritten as they wait, and get the lock
 * in arrival order. A lock is taken over only once its owner has exited, never by age. A command run with GPU_LOCK_HELD
 * set to the owner's pid runs inside that owner's lock.
 */
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

// /tmp on macOS and Linux, shared by every user; the user's temp folder on Windows, which has no /tmp
const DIR = globalThis.process.platform === 'win32' ? join(tmpdir(), 'gpu-lock') : '/tmp/gpu-lock'
const LOCK = join(DIR, 'gpu.lock')
const QUEUE = join(DIR, 'queue')
const POLL_MS = 2000
// the lock's mtime stays fresh, for lock tools that take a lock over by its age
const HEARTBEAT_MS = 60_000
// waiters rewrite their ticket every poll, so an older one belongs to a waiter that is gone
const TICKET_STALE_MS = 30_000
// a lock without an owner file for this long was left by an owner that died while taking it
const OWNERLESS_STALE_MS = 60_000

// the page deletes the global `process` when it opens: import this module before
const nodeProcess = globalThis.process

const alive = (pid) => {
  if (!pid) return false
  try {
    nodeProcess.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

const read = (file) => {
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    return ''
  }
}

const owner = () => read(`${LOCK}/owner`)
const ownerPid = () => Number(owner().split(' ')[0])

// The owner's command on one line, short, with when it started: its programs and files by name, without the shell or
// node that runs them. A `sh -c` script's newlines count as spaces.
function holder() {
  const [, start, ...command] = owner().split(/\s+/)
  if (command.length === 0) return 'a job starting'
  const words = command.map((word) => (word.includes('/') ? basename(word) : word))
  while (['sh', 'bash', 'zsh', 'node', '-c'].includes(words[0])) words.shift()
  const text = words.join(' ')
  const short = text.length > 48 ? `${text.slice(0, 47)}…` : text
  const time = new Date(start)
  return Number.isNaN(time.getTime()) ? short : `${short}, since ${time.toTimeString().slice(0, 5)}`
}

// The folders, open to every user as /tmp is, so runs from another account share the lock.
function ensureDirs() {
  for (const dir of [DIR, QUEUE]) {
    try {
      mkdirSync(dir)
    } catch (error) {
      if (error.code === 'EEXIST') continue
      throw error
    }
    chmodSync(dir, 0o1777)
  }
}

/**
 * Waits for the GPU lock and takes it, `{ held, nested, waited, reason }`: `nested` when the process runs inside a lock
 * its parent holds, `waited` the seconds it waited, `reason` why the lock couldn't be used. Where it can't, it waits for
 * the job holding it to end, then goes on without it. `onWait(what)` hears what it waits for, `held by <job>, since
 * <time>` or `behind <n> queued jobs`, as it starts waiting and whenever that changes.
 */
export async function acquireGpuLock({ onWait = () => {} } = {}) {
  const held = nodeProcess.env.GPU_LOCK_HELD
  if (held && Number(held) === ownerPid()) return { held: true, nested: true, waited: 0, reason: null }
  const command = nodeProcess.argv.slice(1).join(' ')
  const ticketName = `${String(Date.now()).padStart(15, '0')}-${nodeProcess.pid}`
  const ticket = `${QUEUE}/${ticketName}`
  const start = Date.now()
  const waited = () => Math.round((Date.now() - start) / 1000)
  let mine = false
  const release = () => {
    try {
      rmSync(ticket, { force: true })
      if (mine) rmSync(LOCK, { recursive: true, force: true })
    } catch {}
    mine = false
  }
  let told = null
  const tell = (what) => {
    if (what !== told) onWait(what)
    told = what
  }
  const sleep = () => new Promise((resolve) => setTimeout(resolve, POLL_MS))

  // live tickets queued before this one; dead ones are cleared on the way
  const ahead = () => {
    let count = 0
    for (const name of readdirSync(QUEUE).sort()) {
      if (name === ticketName) break
      const file = `${QUEUE}/${name}`
      try {
        if (alive(Number(name.split('-')[1])) && Date.now() - statSync(file).mtimeMs < TICKET_STALE_MS) count++
        else rmSync(file, { force: true })
      } catch {}
    }
    return count
  }
  const abandoned = () => {
    if (!owner()) return Date.now() - statSync(LOCK).mtimeMs > OWNERLESS_STALE_MS
    return !alive(ownerPid()) && !alive(-Number(read(`${LOCK}/group`)))
  }
  const tryAcquire = () => {
    writeFileSync(ticket, `${command}\n`)
    const queued = ahead()
    // between two holders the lock is free a moment, with the next one queued: only a first wait says so
    if (queued > 0) {
      if (owner()) tell(`held by ${holder()}`)
      else if (told === null) tell(`behind ${queued} queued ${queued === 1 ? 'job' : 'jobs'}`)
      return false
    }
    try {
      mkdirSync(LOCK)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      try {
        if (abandoned()) rmSync(LOCK, { recursive: true, force: true })
        else tell(`held by ${holder()}`)
      } catch {}
      return false
    }
    mine = true
    writeFileSync(`${LOCK}/owner`, `${nodeProcess.pid} ${new Date().toISOString()} ${command}\n`)
    rmSync(ticket, { force: true })
    return true
  }

  try {
    ensureDirs()
    nodeProcess.on('exit', release)
    while (!tryAcquire()) await sleep()
  } catch (error) {
    release()
    nodeProcess.off('exit', release)
    // the lock can't be taken here, by this user: wait for the job holding it all the same
    while (owner() && alive(ownerPid())) {
      tell(`held by ${holder()}`)
      await sleep()
    }
    return { held: false, nested: false, waited: waited(), reason: `${DIR} can't be used: ${error.message}` }
  }
  setInterval(() => {
    try {
      writeFileSync(`${LOCK}/heartbeat`, '')
      rmSync(`${LOCK}/heartbeat`)
    } catch {}
  }, HEARTBEAT_MS).unref()
  return { held: true, nested: false, waited: waited(), reason: null }
}
