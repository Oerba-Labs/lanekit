/**
 * Gate turns: one verifying at a time on this machine, each in its turn, started by lanekit rather than by whoever asked
 * (`gate.turns` in lane.config.json; the owner, 15 Dec 2026).
 *
 * WHY. A project whose verifying is heavy (homelab's runs Docker selftests for up to an hour) can verify one lane at a
 * time on a machine and no more, or each slows and flakes the others. Until this, the sessions sharing the machine kept
 * that rule themselves: each asked `pgrep` whether a gate was running, asked the others by message for a place, and left a
 * waiter script of its own to start its gate when the one ahead ended. That cost a night of five waiters that found
 * themselves, three gates begun at once, five hours queued; and a lane whose session had ended was in nobody's order at
 * all, and waited unseen until somebody read the processes in each lane's folder by hand.
 *
 * A TICKET, A RUNNER, AND NOTHING ELSE. Verifying a lane of such a project writes a ticket into this machine's turns
 * folder and makes sure a runner is there: one process (dev/turns.mjs), started detached where none is, which takes the
 * tickets one at a time, runs the lane's verifying exactly as the lane's own command would, writes down how it ended, and
 * exits once no ticket is left. Whoever asked follows the log (dev/gate.mjs) or does not (--queue): the runner does not
 * care, so a verifying asked for by a session that has since ended is still run, and still recorded where `land` reads.
 * Verifying rebases the lane onto the integration branch first, as it always has; at its turn, which may come long after
 * the ask, and it refuses a lane with uncommitted changes then, as it would have at the ask.
 *
 * HELD FOR ITS LANDING (the owner, 15 Dec: up to fifteen minutes). A green holds the turn for `landWithin` minutes, or
 * until the lane's commit is on the integration branch, its commit moves, its folder goes, or a person lets it go (`lane
 * turns drop`), whichever comes first. Nothing here lands anything: the hold only keeps the green's lane in view while a
 * person decides.
 *
 * A HOLD DOES NOT BLOCK THE NEXT START (19 Dec 2026). Until then it did: the runner started nothing while a green was held,
 * so that a landing could not void the next verifying. That guarded the wrong thing. It guarded against a landing during
 * the next gate and cost, every time nobody said yes, the whole of landWithin with lanes waiting behind it: of 14 holds
 * from 16 Dec 19:10 to 19 Dec 02:33, 5 ended landed, 7 ran out and 2 ended on a new commit, and all three long waits of
 * those days were behind one. Now the next ticket is started at once, and a landing on the integration branch while it
 * verifies (any landing, not only the held lane's: greenOnNewest voids a green for any, and `lane land` would refuse it)
 * stops it, its whole process group, and puts it back at the front of the line to start again on the newest. It is
 * recorded as nothing: no ending, no run, so it is neither a green nor a red of the branch, and whoever follows it keeps
 * following, since the same ticket is run again. Several greens may be held at once; `lane turns` names each.
 *
 * THE ORDER. First asked, first run; except that a lane the landing order holds behind another (queue.mjs, `hold the
 * gate`: they collide, and the other lands first) waits while that other has a ticket of its own, since the other's
 * landing would void it. A lane asked for again while its ticket waits keeps its place; it takes the newer ask's
 * arguments, unless they would narrow a full verifying to `--fast` or a lower tier.
 *
 * EVERY VERIFYING WAITS, `--fast` included (the owner, 15 Dec): one at a time is the point. A project's full suite on main
 * (full.mjs) is not a ticket, but a ticket of that project waits while one is under way.
 *
 * ONE MACHINE'S, ONE PERSON'S. The folder is the person's own state folder, one for each machine, by an id that does not
 * move as a hostname does (LANEKIT_TURNS names another, for the tests). It is the person's alone (0700, its files 0600),
 * and refused where another account owns it or may write in it, since what is written there decides what the runner runs
 * and its logs hold whole verifyings' output; a ticket is believed only in the shape `ask` writes, naming a lane of its
 * checkout and the arguments verify takes. A project without `gate.turns` never reads or writes it, and verifies at once.
 *
 * WHOSE CONTEXT. The runner verifies with the environment of the process that started it, and inside whatever sandbox
 * that process ran in, for every ticket it takes while it lives, not only that process's own: on one person's machine,
 * with one shell setup and no sandbox, that is what each of their terminals would have run. A project whose sessions run
 * sandboxed should leave turns off, or start the runner from outside any sandbox (`lane turns`): lanekit lifts no sandbox.
 *
 * No dependency: node's own modules and the files beside this one.
 */

import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { PACKAGE_ROOT, loadConfig } from './config.mjs'
import { lanes as lanesOf } from './lanes.mjs'
import { planQueue } from './queue.mjs'
import { listRuns, runSince } from './runs.mjs'

/** Minutes a green holds the turn for its landing where `gate.turns` is `true` or names none: the owner's, 15 Dec. At
    most 240 (config.mjs): a hold is a person's few minutes, never the afternoon. */
export const LAND_WITHIN = 15

const RUNNER_LOG_MOST = 1024 * 1024
const LOGS_KEPT = 40
const ENDED_KEPT_DAYS = 30
const DAY = 24 * 60 * 60 * 1000

/** The project's gate turns, `{ landWithin }` in minutes, or null where it has none (left out, or false). */
export const turnsOf = (config) => {
    const turns = config?.gate?.turns
    if (!turns) return null
    return { landWithin: turns === true ? LAND_WITHIN : (turns.landWithin ?? LAND_WITHIN) }
}

// ---------------------------------------------------------------------------
// the folder
// ---------------------------------------------------------------------------

/**
 * This machine, by a name that does not move: a Mac's hardware UUID, Linux's machine-id, else its hostname. A Mac's
 * hostname changes with the network it is on ("-2" where the name is taken), and a line split in two is two runners, two
 * verifyings at once.
 */
let machine = null
export const machineOf = () => {
    if (machine) return machine
    let id = null
    if (process.platform === 'darwin') {
        const asked = spawnSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8' })
        id = /"IOPlatformUUID" = "([0-9A-Fa-f-]{36})"/.exec(asked.stdout ?? '')?.[1] ?? null
    } else {
        for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
            let read = ''
            try { read = fs.readFileSync(file, 'utf8').trim() } catch { /* not here */ }
            if (/^[0-9a-f]{32}$/.test(read)) { id = read; break }
        }
    }
    machine = id ? id.toLowerCase() : os.hostname().replace(/[^A-Za-z0-9._-]/g, '_')
    return machine
}

/**
 * Where this machine's turns are kept: LANEKIT_TURNS, else the person's own state folder, as agents.mjs puts its, in a
 * folder for the machine. A home can be shared by several machines (a person's workspaces), and a ticket names a folder
 * and a process of one machine's, which mean nothing on another, so each keeps its own line and its own runner.
 */
export const turnsDir = (env = process.env) => env.LANEKIT_TURNS ||
    path.join(env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'lanekit', 'turns', machineOf())

/** The turns folder, made where it is not, and refused where it is not the person's own and theirs alone to write. */
const ownFolder = (dir) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (typeof process.getuid !== 'function') return dir
    const stat = fs.lstatSync(dir)
    if (!stat.isDirectory()) throw new Error(`${dir} is not a folder: the turns folder must be one, and not a link`)
    if (stat.uid !== process.getuid()) throw new Error(`${dir} belongs to another account: lanekit takes turns only in a folder of the person's own`)
    if (stat.mode & 0o022) throw new Error(`${dir} may be written by other accounts (mode ${(stat.mode & 0o777).toString(8)}): chmod 700 it, since what is written there decides what is run`)
    return dir
}

// The tests make minutes and polls short; nothing else sets these.
const minuteMs = (env) => Number(env.LANEKIT_TURNS_MINUTE_MS) || 60 * 1000
const pollMs = (env) => Number(env.LANEKIT_TURNS_POLL_MS) || 2000

const ticketsDir = (dir) => path.join(dir, 'tickets')
const endedDir = (dir) => path.join(dir, 'ended')
const logsDir = (dir) => path.join(dir, 'logs')
const runnerFile = (dir) => path.join(dir, 'runner.json')
const turnFile = (dir) => path.join(dir, 'turn.json')
const letGoFile = (dir, id) => path.join(dir, `let-go.${id}.json`)

/** A file written whole or not at all, the person's alone: beside it first (never over a file there), then renamed. */
const writeJson = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const beside = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    fs.writeFileSync(beside, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    fs.renameSync(beside, file)
}
const readJson = (file) => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}
/** A log, appended to, the person's alone, and never through a link. */
const openToAppend = (file) => fs.openSync(file,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0), 0o600)

/** Whether a process of this machine's is still there. */
export const alive = (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}
/** Whether a process is there and its command is the one expected: a number reused after a restart is somebody else's. */
const running = (pid, command) => {
    if (!alive(pid)) return false
    const asked = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' })
    if (asked.error) return true
    return command.test(asked.stdout ?? '')
}
const RUNNER_COMMAND = /turns\.mjs run/
const GATE_COMMAND = /gate\.mjs/

// ---------------------------------------------------------------------------
// what a file may say
// ---------------------------------------------------------------------------

const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/
const ARG = /^(--fast|--json|--no-rebase|--tier|[0-9])$/

/**
 * A ticket as `ask` writes it, or null: its id, project and lane plain names (they make file names), its checkout and
 * folder absolute, the folder that checkout itself or its lane of that name beside it (as lanes.mjs finds lanes), and its
 * arguments only those verify takes. Whatever else a file in the folder says is not believed.
 */
export const cleanTicket = (raw) => {
    if (!raw || typeof raw !== 'object') return null
    const { id, repo, slug, lane, worktree, args, queuedAt } = raw
    if (![id, slug, lane].every((one) => typeof one === 'string' && SAFE.test(one) && !one.includes('..'))) return null
    if (typeof repo !== 'string' || !path.isAbsolute(repo) || typeof worktree !== 'string' || !path.isAbsolute(worktree)) return null
    if (path.normalize(repo) !== repo || path.normalize(worktree) !== worktree) return null
    const itsLane = worktree === repo || (path.dirname(worktree) === path.dirname(repo) && path.basename(worktree) === `${path.basename(repo)}-${lane}`)
    if (!itsLane) return null
    if (!Array.isArray(args) || args.length > 6 || !args.every((arg) => typeof arg === 'string' && ARG.test(arg))) return null
    if (!Number.isFinite(queuedAt)) return null
    return { ...raw }
}
const insideLogs = (dir, file) => typeof file === 'string' && path.dirname(file) === logsDir(dir) && /^[A-Za-z0-9][A-Za-z0-9._-]*\.log$/.test(path.basename(file))
const cleanEnded = (dir, raw) => {
    const ticket = cleanTicket(raw?.ticket)
    return ticket ? { ...raw, ticket, log: insideLogs(dir, raw.log) ? raw.log : null } : null
}

/** One lane of one checkout, as a file's name: two clones of one project never share it. */
const laneKey = (repo, slug, lane) =>
    `${slug}-${crypto.createHash('sha256').update(repo).digest('hex').slice(0, 8)}--${lane}`
const endedFile = (dir, { repo, slug, lane }) => path.join(endedDir(dir), `${laneKey(repo, slug, lane)}.json`)

const mintTicketId = (lane) =>
    `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}-${crypto.randomBytes(2).toString('hex')}-${lane}`

// ---------------------------------------------------------------------------
// reading
// ---------------------------------------------------------------------------

/** The tickets waiting, first asked first: only those in the shape `ask` writes, each in the file of its own id. */
export const ticketsOf = (env = process.env) => {
    const dir = ticketsDir(turnsDir(env))
    let names
    try { names = fs.readdirSync(dir) } catch { return [] }
    return names.filter((name) => name.endsWith('.json'))
        .map((name) => {
            const ticket = cleanTicket(readJson(path.join(dir, name)))
            return ticket && `${ticket.id}.json` === name ? ticket : null
        })
        .filter(Boolean)
        .sort((a, b) => (a.queuedAt - b.queuedAt) || a.id.localeCompare(b.id))
}

/** The runner, `{ pid, since, alive }`, or null where none has been. */
export const runnerOf = (env = process.env) => {
    const held = readJson(runnerFile(turnsDir(env)))
    return held && Number.isInteger(held.pid) ? { pid: held.pid, since: held.since ?? null, alive: running(held.pid, RUNNER_COMMAND) } : null
}

/** The turn being taken, or null: none while no runner is there to take it, whatever its file says. */
export const turnOf = (env = process.env) => {
    const runner = runnerOf(env)
    if (!runner?.alive) return null
    const dir = turnsDir(env)
    const turn = readJson(turnFile(dir))
    const ticket = cleanTicket(turn?.ticket)
    if (!turn || !ticket || turn.runner !== runner.pid) return null
    const holds = (Array.isArray(turn.holds) ? turn.holds : []).slice(0, 20)
        .map((hold) => ({ ...hold, ticket: cleanTicket(hold?.ticket), log: insideLogs(dir, hold?.log) ? hold.log : null }))
        .filter((hold) => hold.ticket)
    return { ...turn, ticket, log: insideLogs(dir, turn.log) ? turn.log : null, holds }
}

/** How a lane's last turn ended, or null. */
export const endedOf = ({ repo, slug, lane }, env = process.env) => {
    const dir = turnsDir(env)
    return cleanEnded(dir, readJson(endedFile(dir, { repo, slug, lane })))
}

/** Every lane's last turn of one checkout, by lane. */
export const endedIn = (repo, env = process.env) => {
    const dir = turnsDir(env)
    let names
    try { names = fs.readdirSync(endedDir(dir)) } catch { return {} }
    const found = {}
    for (const name of names.filter((one) => one.endsWith('.json'))) {
        const ended = cleanEnded(dir, readJson(path.join(endedDir(dir), name)))
        if (ended?.ticket.repo === repo) found[ended.ticket.lane] = ended
    }
    return found
}

/**
 * The machine's turns as a page or `lanes` shows them, for one checkout: what is being verified or held, and for whom,
 * the tickets in the order asked, and how each of this checkout's lanes' last turn ended. `mine` marks this checkout's.
 */
export const turnsShown = (repo, env = process.env) => {
    const runner = runnerOf(env)
    const turn = turnOf(env)
    const waiting = ticketsOf(env)
    const shown = (ticket) => ({ id: ticket.id, project: ticket.slug, lane: ticket.lane, queuedAt: ticket.queuedAt, mine: ticket.repo === repo })
    return {
        runner: runner?.alive ? { pid: runner.pid, since: runner.since } : null,
        // The turn: what is verifying now, or, where nothing is, the first green held for its landing (older readers).
        turn: turn ? { ...shown(turn.ticket), phase: turn.phase, startedAt: turn.startedAt, until: turn.until ?? null, sha: turn.sha ?? null } : null,
        // Every green held for its landing, which no longer stops the next verifying from starting.
        held: (turn?.holds ?? []).map((hold) => ({ ...shown(hold.ticket), until: hold.until, sha: hold.sha ?? null })),
        waiting: waiting.map(shown),
        // Tickets with no runner to take them: a runner was stopped (a reboot) and nobody has asked since.
        stranded: !runner?.alive && waiting.length > 0,
        ended: endedIn(repo, env)
    }
}

const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`
const timeSaid = (ms) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
const nameOf = (one, repo) => (one.repo === repo || one.mine ? one.lane : `${one.project ?? one.slug}/${one.lane}`)

/** A lane's place, in words: "verifying since 20:41", "held for its landing until 21:15", "waiting: 2nd of 3". */
export const placeOf = (shown, lane) => {
    const held = shown.held?.find((one) => one.mine && one.lane === lane)
    if (held) return { state: 'landing', said: `verified; held for its landing until ${timeSaid(held.until)}` }
    if (shown.turn?.mine && shown.turn.lane === lane && shown.turn.phase === 'verifying') {
        return { state: 'verifying', said: `being verified in the machine's turn, since ${timeSaid(shown.turn.startedAt)}` }
    }
    const at = shown.waiting.findIndex((one) => one.mine && one.lane === lane)
    if (at < 0) return null
    const before = (shown.turn && shown.turn.phase !== 'landing' ? 1 : 0) + at
    return {
        state: 'waiting',
        said: `waiting for a turn to verify: ${ordinal(at + 1)} of ${shown.waiting.length} waiting${before ? `, ${before} ahead` : ''}${shown.stranded ? '; nothing is taking turns (lane turns starts it)' : ''}`
    }
}

/** The machine's turns in lines a person reads: what is under way, then who waits, in order. */
export const turnsLines = (shown) => {
    const lines = []
    if (shown.turn && shown.turn.phase !== 'landing') {
        const who = nameOf(shown.turn)
        lines.push(shown.turn.phase === 'full' ? `${shown.turn.project}'s full suite on main: under way since ${timeSaid(shown.turn.startedAt)}, and its lanes wait for it`
            : `${who}: verifying, since ${timeSaid(shown.turn.startedAt)}`)
    }
    for (const one of shown.held ?? []) lines.push(`${nameOf(one)}: verified, held for its landing until ${timeSaid(one.until)}; the next lane is not kept waiting`)
    shown.waiting.forEach((one, i) => lines.push(`${ordinal(i + 1)} waiting: ${nameOf(one)}, asked at ${timeSaid(one.queuedAt)}`))
    if (shown.stranded) lines.push('nothing is taking turns: `lane turns` starts it')
    if (!lines.length) lines.push('nothing verifying and nobody waiting')
    return lines
}

// ---------------------------------------------------------------------------
// asking
// ---------------------------------------------------------------------------

const tierOf = (args) => (args.includes('--tier') ? Number(args[args.indexOf('--tier') + 1]) : null)
/** Whether a newer ask's arguments would narrow the waiting ticket's: --fast over a whole verifying, or a lower tier. */
const narrows = (asked, waiting) => (asked.includes('--fast') && !waiting.includes('--fast')) ||
    (tierOf(asked) !== null && tierOf(waiting) !== null && tierOf(asked) < tierOf(waiting))

/**
 * A ticket for a lane's verifying, `{ ticket, again }`: a new one at the back, or the one already waiting for this lane,
 * which keeps its place and takes these arguments (`again`), unless they would narrow a full verifying asked for before.
 * One being verified now is not that ticket: its commit may be older than what is asked for, so a new one waits behind
 * it. A lane asked for again in the very moment its turn begins may be verified twice, which costs time and nothing else.
 */
export const ask = ({ repo, slug, lane, worktree, args = [], env = process.env, now = Date.now() }) => {
    const dir = ownFolder(turnsDir(env))
    const waiting = ticketsOf(env).find((ticket) => ticket.repo === repo && ticket.lane === lane)
    if (waiting) {
        const again = { ...waiting, args: narrows(args, waiting.args) ? waiting.args : args, askedAgainAt: now, asker: process.pid }
        writeJson(path.join(ticketsDir(dir), `${waiting.id}.json`), again)
        return { ticket: again, again: true }
    }
    const ticket = { id: mintTicketId(lane), repo, slug, lane, worktree, args, queuedAt: now, asker: process.pid, host: os.hostname() }
    if (!cleanTicket(ticket)) throw new Error(`${worktree} cannot be queued: lanekit queues a checkout, or a lane beside it named <checkout>-<lane>, with the arguments verify takes`)
    writeJson(path.join(ticketsDir(dir), `${ticket.id}.json`), ticket)
    return { ticket, again: false }
}

/**
 * The runner, made sure of: nothing where one is there, else one started detached (its own process group, so a session
 * that ends takes nothing of it with it), writing to the turns folder's runner.log. `{ pid, started }`.
 */
export const startRunner = ({ env = process.env, node = process.execPath, kit = PACKAGE_ROOT } = {}) => {
    const runner = runnerOf(env)
    if (runner?.alive) return { pid: runner.pid, started: false }
    const dir = ownFolder(turnsDir(env))
    const logFile = path.join(dir, 'runner.log')
    try { if (fs.lstatSync(logFile).size > RUNNER_LOG_MOST) fs.renameSync(logFile, `${logFile}.1`) } catch { /* none yet */ }
    const out = openToAppend(logFile)
    try {
        const child = spawn(node, [path.join(kit, 'dev', 'turns.mjs'), 'run'], { cwd: dir, detached: true, stdio: ['ignore', out, out], env })
        child.unref()
        return { pid: child.pid, started: true }
    } finally {
        fs.closeSync(out)
    }
}

/**
 * Let a lane's turn go: its waiting ticket taken away, or, where it holds the turn for its landing, the hold ended. A
 * verifying under way is not stopped: it ends by itself, and stopping it halfway would leave its tests' containers to
 * whatever they were doing. Any session of the checkout may let any of its lanes go: the line is shared, as the lanes are.
 * `{ dropped, letGo, running }`.
 */
export const letGo = ({ repo, lane, env = process.env }) => {
    const dir = turnsDir(env)
    const said = { dropped: 0, letGo: false, running: false }
    for (const ticket of ticketsOf(env).filter((one) => one.repo === repo && one.lane === lane)) {
        fs.rmSync(path.join(ticketsDir(dir), `${ticket.id}.json`), { force: true })
        said.dropped++
    }
    const turn = turnOf(env)
    const held = (turn?.holds ?? []).find((hold) => hold.ticket.repo === repo && hold.ticket.lane === lane)
    if (held) {
        writeJson(letGoFile(ownFolder(dir), held.ticket.id), { id: held.ticket.id, at: Date.now() })
        said.letGo = true
    }
    if (turn?.phase === 'verifying' && turn.ticket.repo === repo && turn.ticket.lane === lane) said.running = true
    return said
}

// ---------------------------------------------------------------------------
// the order
// ---------------------------------------------------------------------------

/**
 * The ticket to run next: the first asked whose lane is not held behind another lane that has a ticket of its own.
 * `behind(ticket)` names, of the ticket's own checkout, the lanes the landing order puts before it.
 */
export const pickNext = (tickets, behind) => {
    for (const ticket of tickets) {
        const ahead = behind(ticket)
        const waitsFor = tickets.find((other) => other !== ticket && other.repo === ticket.repo && ahead.includes(other.lane))
        if (!waitsFor) return ticket
    }
    return tickets[0] ?? null
}

/** For each checkout with two tickets or more, its landing order: which lanes each lane is held behind. */
const behindOf = (tickets, log) => {
    const plans = new Map()
    for (const repo of new Set(tickets.map((ticket) => ticket.repo))) {
        if (tickets.filter((ticket) => ticket.repo === repo).length < 2) continue
        try {
            const config = loadConfig(repo)
            const plan = planQueue(repo, lanesOf(repo, config.integrationBranch).filter((lane) => lane.exists), config)
            const position = new Map(plan.entries.map((entry) => [entry.name, entry.position ?? 0]))
            plans.set(repo, new Map(plan.entries.map((entry) => [entry.name,
                entry.verdict === 'hold the gate'
                    ? entry.collisions.map((collision) => collision.lane).filter((other) => (position.get(other) ?? 0) < (entry.position ?? 0))
                    : []])))
        } catch (error) {
            log(`could not read ${repo}'s landing order, so its tickets go first asked: ${error.message}`)
        }
    }
    return (ticket) => plans.get(ticket.repo)?.get(ticket.lane) ?? []
}

// ---------------------------------------------------------------------------
// the runner
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const gitIn = (cwd, args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 20000, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } })
    return { ok: result.status === 0, out: (result.stdout ?? '').trim() }
}

/**
 * The runner's lock: taken, or not where a live runner has it. Made whole beside it and linked into place, so a racing
 * taker never reads it half written; a dead runner's (or a reused process number's) is taken away only if it is still
 * the one read. The taker looks again a moment later, and before each turn, and stops where it is not its own.
 */
const takeLock = (dir) => {
    const file = runnerFile(dir)
    for (let tries = 0; tries < 5; tries++) {
        const beside = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
        fs.writeFileSync(beside, JSON.stringify({ pid: process.pid, since: Date.now(), host: os.hostname() }), { flag: 'wx', mode: 0o600 })
        try {
            fs.linkSync(beside, file)
            return true
        } catch (error) {
            if (error.code !== 'EEXIST') throw error
        } finally {
            fs.rmSync(beside, { force: true })
        }
        const held = readJson(file)
        if (held && running(held.pid, RUNNER_COMMAND)) return false
        if (JSON.stringify(readJson(file)) === JSON.stringify(held)) fs.rmSync(file, { force: true })
    }
    return false
}
const holdsLock = (dir) => readJson(runnerFile(dir))?.pid === process.pid
const releaseLock = (dir) => {
    if (holdsLock(dir)) fs.rmSync(runnerFile(dir), { force: true })
}

/** A full suite of this checkout's under way on main (full.mjs writes it down as `running`, with its process). */
const fullUnderWay = (repo) => {
    try {
        return listRuns(repo).find((run) => run.kind === 'full' && run.result === 'running' && (!run.host || run.host === os.hostname()) && alive(run.pid)) ?? null
    } catch {
        return null
    }
}

/** The banner a verifying ends on, "FAILED · rebase · 3s", from its log: what a person reads of how it ended. */
// eslint-disable-next-line no-control-regex
const stripAnsi = (text) => text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
export const bannerOf = (text) => {
    const found = [...stripAnsi(text).matchAll(/^ {2}(VERIFIED|FAILED|SLEPT|INCOMPLETE) {2}·  (.+)$/gm)].pop()
    return found ? `${found[1]} · ${found[2].trim()}` : null
}

/** Old logs and old endings cleared away: the newest LOGS_KEPT logs, endings of the last ENDED_KEPT_DAYS days. */
const tidy = (dir) => {
    try {
        const names = fs.readdirSync(logsDir(dir)).filter((name) => name.endsWith('.log')).sort()
        for (const name of names.slice(0, Math.max(0, names.length - LOGS_KEPT))) fs.rmSync(path.join(logsDir(dir), name), { force: true })
    } catch { /* no logs yet */ }
    try {
        for (const name of fs.readdirSync(endedDir(dir)).filter((one) => one.endsWith('.json'))) {
            const ended = readJson(path.join(endedDir(dir), name))
            if (!Number.isFinite(ended?.endedAt) || Date.now() - ended.endedAt > ENDED_KEPT_DAYS * DAY) fs.rmSync(path.join(endedDir(dir), name), { force: true })
        }
    } catch { /* no endings yet */ }
    // Tickets in no shape `ask` writes are never run, and are taken away so they do not wait for ever.
    try {
        for (const name of fs.readdirSync(ticketsDir(dir)).filter((one) => one.endsWith('.json'))) {
            const ticket = cleanTicket(readJson(path.join(ticketsDir(dir), name)))
            if (!ticket || `${ticket.id}.json` !== name) fs.rmSync(path.join(ticketsDir(dir), name), { force: true })
        }
    } catch { /* no tickets */ }
}

/**
 * A turn a runner left when it was stopped outright: its verifying waited for, where that is still running, and an ending
 * written for it, so whoever follows it hears it stopped rather than that its ticket is gone.
 */
const settleLeftTurn = async (dir, env, log) => {
    const turn = readJson(turnFile(dir))
    if (!turn || turn.runner === process.pid) return
    const ticket = cleanTicket(turn.ticket)
    if (Number.isInteger(turn.child) && running(turn.child, GATE_COMMAND)) {
        log(`a verifying left by a runner that was stopped is still running (process ${turn.child}): waiting for it to end`)
        while (running(turn.child, GATE_COMMAND)) await sleep(pollMs(env))
    }
    if (ticket && turn.phase === 'verifying' && readJson(endedFile(dir, ticket))?.ticket?.id !== ticket.id) {
        writeJson(endedFile(dir, ticket), {
            ticket, code: null, startedAt: turn.startedAt ?? null, endedAt: Date.now(), sha: null, run: null,
            said: 'stopped: its runner was stopped while it was being verified; verify it again', log: insideLogs(dir, turn.log) ? turn.log : null
        })
    }
    fs.rmSync(turnFile(dir), { force: true })
}

/**
 * The turn's file as the runner has it now: what verifies (or waits for the project's full suite), and every green held
 * for its landing. With nothing verifying, the first hold is written as the turn (phase 'landing') for readers of the old shape.
 */
const publish = (dir, current) => {
    const holds = current.holds.map(({ ticket, sha, until, startedAt, log }) => ({ ticket, sha, until, startedAt, log }))
    const now = current.verifying
    if (now) writeJson(turnFile(dir), { runner: process.pid, ...now, holds })
    else if (holds.length) writeJson(turnFile(dir), { runner: process.pid, ...holds[0], phase: 'landing', holds })
    else fs.rmSync(turnFile(dir), { force: true })
}

/** Why a held green's hold is over, or null: the order the hold has always asked its questions in. */
const holdEnded = (hold, dir, env) => {
    const { ticket, sha, until, base, landWithin } = hold
    const letGoNow = readJson(letGoFile(dir, ticket.id))
    if (letGoNow?.id === ticket.id) { fs.rmSync(letGoFile(dir, ticket.id), { force: true }); return 'let go' }
    if (spawnSync('git', ['merge-base', '--is-ancestor', sha, base], { cwd: ticket.repo, timeout: 20000 }).status === 0) return 'landed'
    if (!fs.existsSync(ticket.worktree)) return 'its folder is gone'
    if (gitIn(ticket.worktree, ['rev-parse', 'HEAD']).out !== sha) return 'its commit moved'
    if (Date.now() >= until) return `not landed within ${landWithin} minute${landWithin === 1 ? '' : 's'}`
    return null
}

/** Ends the holds that are over, saying why on the lane's ending; whatever else is verifying is not touched. */
const settleHolds = (dir, env, log, current) => {
    const over = current.holds.map((hold) => [hold, holdEnded(hold, dir, env)]).filter(([, why]) => why)
    if (!over.length) return
    current.holds = current.holds.filter((hold) => !over.some(([gone]) => gone === hold))
    // Kept until the next verifying starts, so a landing seen a poll later still names the lane whose hold it ended.
    current.landedHolds.push(...over.filter(([, why]) => why === 'landed').map(([hold]) => hold))
    for (const [hold, why] of over) {
        // Only the ending this hold belongs to: the lane may have been verified again since, and that ending is not touched.
        if (endedOf(hold.ticket, env)?.ticket?.id === hold.ticket.id) writeJson(endedFile(dir, hold.ticket), { ...hold.ended, held: { until: hold.until, ended: Date.now(), why } })
        log(`${hold.ticket.slug}/${hold.ticket.lane}: hold ended, ${why}`)
    }
    publish(dir, current)
}

/** The newest merge on the integration branch's own line that `snapshot` does not hold, as `landingSinceOf` (queue.mjs) asks it, or ''. */
const landedSince = (repo, base, snapshot) => {
    const found = gitIn(repo, ['rev-list', '--first-parent', '--merges', '-n', '1', base, `^${snapshot}`, '--'])
    return found.ok ? found.out : ''
}

/**
 * One turn: the ticket's verifying run as the lane's own command would run it, then, on a green, its landing held for
 * (without the next ticket waiting for it). Resolves true where a landing stopped the verifying and the ticket was put
 * back at the front of the line, to be run again on the newest.
 */
const take = async (ticket, { dir, env, node, kit, log, current }) => {
    fs.rmSync(path.join(ticketsDir(dir), `${ticket.id}.json`), { force: true })
    fs.mkdirSync(logsDir(dir), { recursive: true, mode: 0o700 })
    const logFile = path.join(logsDir(dir), `${ticket.id}.log`)
    const startedAt = Date.now()
    current.landedHolds = []
    current.verifying = { ticket, phase: 'verifying', startedAt, log: logFile }
    publish(dir, current)
    log(`${ticket.slug}/${ticket.lane}: verifying${ticket.args.length ? ` (${ticket.args.join(' ')})` : ''}`)

    let config = null
    try { config = loadConfig(ticket.repo) } catch { /* its config is gone: no hold, no restart */ }
    const base = config?.integrationBranch ?? 'main'
    // A landing voids a green only where the project asks for one since the last landing; else there is nothing to restart for.
    const snapshot = config?.gate?.greenOnNewest === true ? gitIn(ticket.repo, ['rev-parse', base]).out : ''
    let restart = null
    const landing = () => {
        if (!snapshot) return null
        const landed = landedSince(ticket.repo, base, snapshot)
        if (!landed) return null
        const subject = gitIn(ticket.repo, ['log', '-1', '--format=%s', landed]).out.slice(0, 120)
        const heldLane = [...current.holds, ...current.landedHolds].find((hold) => spawnSync('git', ['merge-base', '--is-ancestor', hold.sha, landed], { cwd: ticket.repo, timeout: 20000 }).status === 0)
        return `${heldLane ? `${heldLane.ticket.lane} landed` : 'a lane landed'} on ${base} (${landed.slice(0, 10)}: ${subject}) while it was being verified, which voids a green made before it`
    }

    let code = null
    const out = openToAppend(logFile)
    try {
        if (!fs.existsSync(ticket.worktree)) {
            fs.writeSync(out, `${ticket.worktree} is gone, so there is nothing to verify.\n`)
        } else {
            const child = spawn(node, [path.join(kit, 'dev', 'gate.mjs'), ...ticket.args], {
                cwd: ticket.worktree, stdio: ['ignore', out, out],
                // A group of its own, so stopping the runner stops the whole verifying, its tests too.
                detached: process.platform !== 'win32',
                // LANEKIT_TURN: this is the turn, so the gate runs at once rather than asking for one.
                env: { ...env, LANEKIT_TURN: ticket.id, GIT_TERMINAL_PROMPT: '0' }
            })
            Object.assign(current, { child, ticket, startedAt, log: logFile })
            current.verifying = { ...current.verifying, child: child.pid }
            publish(dir, current)
            let killer = null
            const stopGate = () => {
                // The gate first, alone: told at the same moment as its steps, it can see a step fail before it hears the signal,
                // and write that failure down as a red of the branch (seen under load). Once it has gone, the rest of its
                // process group (its steps, their tests) is stopped the same way a stopped runner stops it, so nothing is left.
                child.once('exit', () => { try { process.kill(-child.pid, 'SIGTERM') } catch { /* nothing left */ } })
                try { process.kill(child.pid, 'SIGTERM') } catch { /* gone already */ }
                killer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch { /* gone */ } }, 30000)
            }
            const watch = setInterval(() => {
                // A landing is looked for before the holds are, so a hold the landing ends is still there to be named by it.
                if (!restart) {
                    restart = landing()
                    if (restart) { log(`${ticket.slug}/${ticket.lane}: ${restart}: stopping it to start again on ${base}'s newest`); stopGate() }
                }
                // Held greens end by themselves while this verifies.
                try { settleHolds(dir, env, log, current) } catch { /* the folder is gone */ }
            }, pollMs(env))
            try {
                code = await new Promise((resolve) => {
                    child.on('error', () => resolve(-1))
                    child.on('close', (exit) => resolve(exit ?? -1))
                })
            } finally {
                clearInterval(watch)
                clearTimeout(killer)
            }
            current.child = null
            // A landing in the moment between the last look and the end voids a green just the same.
            if (!restart && code === 0) restart = landing()
            if (restart) fs.writeSync(out, `\n[turns] ${restart}: stopped, to start again on ${base}'s newest.\n`)
        }
    } finally {
        fs.closeSync(out)
    }

    if (restart) {
        // Put back as it was asked, unless the lane was asked for again meanwhile (that newer ticket stands in its place).
        // No ending and no run is written for it: it is neither a green nor a red, and whoever follows it keeps following.
        if (!ticketsOf(env).some((one) => one.repo === ticket.repo && one.lane === ticket.lane)) writeJson(path.join(ticketsDir(dir), `${ticket.id}.json`), ticket)
        log(`${ticket.slug}/${ticket.lane}: restarted, at the front of the line`)
        return true
    }

    let text = ''
    try { text = fs.readFileSync(logFile, 'utf8') } catch { /* nothing written */ }
    let run = null
    try { run = fs.existsSync(ticket.worktree) ? runSince(ticket.worktree, startedAt) : null } catch { /* no runs folder */ }
    const sha = fs.existsSync(ticket.worktree) ? gitIn(ticket.worktree, ['rev-parse', 'HEAD']).out || null : null
    const ended = { ticket, code, startedAt, endedAt: Date.now(), sha, said: bannerOf(text), run: run?.id ?? null, log: logFile }
    writeJson(endedFile(dir, ticket), ended)
    log(`${ticket.slug}/${ticket.lane}: ${ended.said ?? `ended, exit ${code}`}`)

    // Held for its landing: only a green that certifies the commit (a narrowed run, --fast, certifies nothing).
    const turns = config ? turnsOf(config) : null
    const certifies = code === 0 && run?.result === 'passed' && !run.narrowed && run.sha === sha
    if (!certifies || !turns?.landWithin) return false
    const until = Date.now() + turns.landWithin * minuteMs(env)
    current.holds = current.holds.filter((hold) => !(hold.ticket.repo === ticket.repo && hold.ticket.lane === ticket.lane))
    current.holds.push({ ticket, sha, until, startedAt, log: logFile, ended, base, landWithin: turns.landWithin })
    current.verifying = null
    publish(dir, current)
    log(`${ticket.slug}/${ticket.lane}: green on ${sha.slice(0, 10)}, held for its landing until ${new Date(until).toISOString()}; the next ticket starts without waiting for it`)
    return false
}

/**
 * The runner's whole life: take the lock, take turns until no ticket is left, let the lock go. A ticket asked for just as
 * it lets go is not stranded: the asker found the lock held and started nobody, so the runner looks once more after
 * letting go, and takes the lock again if there is one. Stopped (a signal), it stops the verifying under way, its whole
 * process group, and writes down that it did. Resolves once it has nothing left to do, or another runner has the lock.
 */
export const runRunner = async ({ env = process.env, node = process.execPath, kit = PACKAGE_ROOT, log = (line) => console.log(`[turns ${new Date().toISOString()}] ${line}`) } = {}) => {
    const dir = ownFolder(turnsDir(env))
    if (!takeLock(dir)) { log('another runner is taking the turns'); return }
    await sleep(200)
    if (!holdsLock(dir)) { log('another runner took the lock in the same moment: leaving the turns to it'); return }
    const current = { child: null, holds: [], landedHolds: [], verifying: null }
    const stop = (signal) => {
        if (current.child?.pid) {
            try { process.kill(-current.child.pid, 'SIGTERM') } catch { /* gone already */ }
            const ticket = current.ticket
            try {
                writeJson(endedFile(dir, ticket), {
                    ticket, code: null, startedAt: current.startedAt, endedAt: Date.now(), sha: null, run: null,
                    said: `stopped: its runner was stopped (${signal}) while it was being verified; verify it again`, log: current.log
                })
            } catch { /* the folder is gone */ }
        }
        try { fs.rmSync(turnFile(dir), { force: true }) } catch { /* gone */ }
        releaseLock(dir)
        log(`stopped by ${signal}`)
        process.exit(143)
    }
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => stop(signal))
    try {
        await settleLeftTurn(dir, env, log)
        tidy(dir)
        for (;;) {
            if (!holdsLock(dir)) { log('the lock is no longer this runner\'s: leaving the turns to the one that has it'); return }
            const tickets = ticketsOf(env)
            if (!tickets.length && current.holds.length) {
                // Nothing to verify, greens still held: they end by themselves, and are looked at until they do.
                settleHolds(dir, env, log, current)
                await sleep(pollMs(env))
                continue
            }
            if (!tickets.length) {
                fs.rmSync(turnFile(dir), { force: true })
                releaseLock(dir)
                if (!ticketsOf(env).length || !takeLock(dir)) return
                continue
            }
            const next = pickNext(tickets, behindOf(tickets, log))
            const full = fullUnderWay(next.repo)
            if (full) {
                // Shown as the turn, so a person reads why nothing is being verified: the project's own full suite.
                current.verifying = { ticket: next, phase: 'full', startedAt: Date.parse(full.startedAt) || Date.now() }
                publish(dir, current)
                log(`${next.slug}/${next.lane} waits for ${next.slug}'s full suite, under way in process ${full.pid}`)
                while (fullUnderWay(next.repo)) { settleHolds(dir, env, log, current); await sleep(pollMs(env)) }
                current.verifying = null
                publish(dir, current)
                continue
            }
            await take(next, { dir, env, node, kit, log, current })
            current.verifying = null
            publish(dir, current)
        }
    } finally {
        fs.rmSync(turnFile(dir), { force: true })
        releaseLock(dir)
    }
}

// ---------------------------------------------------------------------------
// following a ticket
// ---------------------------------------------------------------------------

/**
 * Wait for a ticket's turn, saying its place whenever that changes, then show its verifying as it runs, from its log,
 * and resolve to how it ended (its exit code). A runner gone while the ticket waits is started again. Leaving this takes
 * nothing out of the queue: the ticket is run all the same.
 */
export const follow = async ({ ticket, env = process.env, node = process.execPath, kit = PACKAGE_ROOT, say = console.log, write = (text) => process.stdout.write(text) }) => {
    let offset = 0
    let placeSaid = null
    let missing = 0
    let startedAt = 0
    const show = (file) => {
        if (!file) return
        let text = ''
        try {
            const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
            try {
                const size = fs.fstatSync(fd).size
                if (size > offset) {
                    const buffer = Buffer.alloc(size - offset)
                    fs.readSync(fd, buffer, 0, buffer.length, offset)
                    offset = size
                    text = buffer.toString('utf8')
                }
            } finally {
                fs.closeSync(fd)
            }
        } catch { /* not written yet */ }
        if (text) write(text)
    }
    for (;;) {
        const ended = endedOf(ticket, env)
        if (ended?.ticket?.id === ticket.id) {
            show(ended.log)
            if (ended.code === null && ended.said) say(ended.said)
            return ended.code ?? 1
        }
        const turn = turnOf(env)
        if (turn?.ticket?.id === ticket.id && turn.phase !== 'full') {
            if (placeSaid !== 'turn') { say('its turn: verifying now'); placeSaid = 'turn' }
            show(turn.log)
        } else {
            const waiting = ticketsOf(env)
            const at = waiting.findIndex((one) => one.id === ticket.id)
            if (at < 0) {
                // Between its ticket going and its turn being written, or its ending: asked again before believing it gone.
                if (++missing > 20) {
                    const left = readJson(turnFile(turnsDir(env)))
                    say(left?.ticket?.id === ticket.id
                        ? 'its runner was stopped outright while verifying it (the machine restarted, or it was killed): verify it again'
                        : 'its ticket is gone, and no turn of it ended: `lane turns drop` took it, or the turns folder was cleared')
                    return 1
                }
            } else {
                missing = 0
                // A runner gone while it waits (stopped, or the machine restarted) is started again, at most every few seconds.
                if (!runnerOf(env)?.alive && Date.now() - startedAt > 5000) { startRunner({ env, node, kit }); startedAt = Date.now() }
                // A green held for its landing is not ahead of anyone: the next ticket starts at once.
                const ahead = !turn || turn.phase === 'landing' ? null
                    : turn.phase === 'full' ? `${turn.ticket.slug}'s full suite on main, under way`
                        : `${nameOf(turn.ticket, ticket.repo)} verifying`
                const words = `waiting for its turn: ${ordinal(at + 1)} in line${ahead ? `, after ${ahead}` : ''}${at ? ` and ${waiting.slice(0, at).map((one) => nameOf(one, ticket.repo)).join(', ')}` : ''}`
                if (words !== placeSaid) { say(words); placeSaid = words }
            }
        }
        await sleep(Math.min(500, pollMs(env)))
    }
}
