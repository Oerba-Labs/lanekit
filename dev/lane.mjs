#!/usr/bin/env node
/**
 * Lanes: create one, list them, clear away the ones that have landed.
 *
 * A lane is a git worktree with its own branch and its own copy of whatever a
 * running checkout needs that git does not carry — an environment file, a
 * database, a media directory, a port. The point is that two pieces of work can
 * be in flight without sharing a process, a file or a row.
 *
 * WHAT IS GENERIC AND WHAT IS THE PROJECT'S. Everything here is the former.
 * Which files to copy, which environment keys a lane must own, what to run to
 * provision one and where the port window is are all read from
 * `lane.config.json`, because they are the only parts that differ between two
 * projects — and in the two this package was built against they differ
 * completely: one provisions a Postgres database and migrates it, the other
 * copies nothing and lets a SQLite file be created on first write.
 */

import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { configFor, loadConfig } from '../lib/config.mjs'
import {
    askYes, cronLineFor, fullLabelOf, fullOf, isRealLaunchAgents, isScheduled, jobFor, kitRefusal, labelFor, mainFullLines, mainFullOf,
    nodeWarningLines, platformOf, plistFor, plistPathFor, scheduleSaid, startAfterLand
} from '../lib/full.mjs'
import { listRuns } from '../lib/runs.mjs'
import { ghApiNow, pushRuleFrom, pushTargetOf } from '../lib/github.mjs'
import { planQueue, landBlockers } from '../lib/queue.mjs'
import { changesOf } from '../lib/state.mjs'
import { letGo, startRunner, turnsLines, turnsOf, turnsShown } from '../lib/turns.mjs'
import {
    lanes, laneDirFor, mainRepoFrom, prefixFor,
    nextFreePort, portOf, listenersOn, writeEnv, readEnv, isUnder
} from '../lib/lanes.mjs'

const DIM = '\x1b[2m'
const RED = '\x1b[31m'
const GREEN = '\x1b[32m'
const YELLOW = '\x1b[33m'
const OFF = '\x1b[0m'

const log = (message) => console.log(`${DIM}[lane]${OFF} ${message}`)
const fail = (message) => {
    console.error(`\n${RED}  ${message}${OFF}\n`)
    process.exit(1)
}

const run = (command, args, cwd, what) => {
    const result = spawnSync(command, args, { cwd, stdio: 'inherit' })
    if (result.status !== 0) fail(`${what} failed (${command} exited ${result.status ?? 'on a signal'})`)
}

const git = (args, cwd) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

const gitQuiet = (args, cwd) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
    return { ok: result.status === 0, out: (result.stdout ?? '').trim() }
}

/**
 * Fill `{lane}`, `{main}`, `{port}` and `{name}` in a configured value.
 *
 * Braces rather than `$VAR` on purpose: these strings sit in a JSON file that a
 * person edits beside real environment variables, and `$CATALOG_DB` in that
 * context reads as "the variable", not "substitute here".
 */
const expand = (value, vars) =>
    value.replace(/\{(lane|main|port|name)\}/g, (whole, key) =>
        vars[key] === undefined ? whole : String(vars[key]))

// ---------------------------------------------------------------------------
// new
// ---------------------------------------------------------------------------

/** gh in a folder, never prompting, its colours off: what it printed is read, not shown. */
const ghIn = (cwd) => (args, stdio = 'pipe') => spawnSync('gh', args, {
    cwd, encoding: 'utf8', stdio: stdio === 'pipe' ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }
})

/**
 * A pull request to review, fetched for `lane new <name> --pr <n>`: its head into the branch <name>, from the remote
 * main is pushed to, as GitHub keeps every pull request's head there (refs/pull/<n>/head), a fork's included; and,
 * for one from this repository, its own branch as well, which the lane then follows. Only an open one: a merged or
 * closed pull request has nothing left to review.
 */
const fetchReview = (config, mainRepo, name, options) => {
    const number = String(options.pr)
    if (!/^[1-9][0-9]*$/.test(number)) fail(`"${options.pr}" is not a pull request's number.`)
    if (options.base || options.existing || options.carry) fail('--pr takes the pull request as it is: give no --base, --existing or --carry with it.')
    if (gitQuiet(['rev-parse', '--verify', `refs/heads/${name}`], mainRepo).ok) fail(`a branch called "${name}" already exists: name the review lane otherwise, or drop the one there.`)
    const gh = ghIn(mainRepo)
    if (gh(['--version']).error) fail('gh is not installed here, and a pull request is found through it.')
    const asked = gh(['pr', 'view', number, '--json', 'number,title,url,state,headRefName,isCrossRepository,author,baseRefName'])
    let pr = null
    try { pr = asked.status === 0 ? JSON.parse(asked.stdout) : null } catch { pr = null }
    if (!pr) fail(`GitHub has no pull request #${number} here: ${(asked.stderr ?? '').trim().split('\n')[0] || 'gh said nothing'}`)
    if (pr.state !== 'OPEN') fail(`#${number} is ${String(pr.state).toLowerCase()}: there is nothing left to review.`)
    const remote = pushTargetOf(mainRepo, config.integrationBranch)?.remote ?? 'origin'
    const author = pr.author?.login ?? 'somebody'
    log(`fetching #${number}, "${pr.title}" by ${author}, from ${remote}`)
    const fetched = spawnSync('git', ['fetch', '--quiet', remote, `refs/pull/${number}/head:refs/heads/${name}`,
        ...(pr.isCrossRepository ? [] : [`+refs/heads/${pr.headRefName}:refs/remotes/${remote}/${pr.headRefName}`])], {
        cwd: mainRepo, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes' }
    })
    if (fetched.status !== 0) fail(`could not fetch #${number} from ${remote}: ${(fetched.stderr ?? '').trim().split('\n').pop()}`)
    if (pr.baseRefName && pr.baseRefName !== config.integrationBranch) log(`${YELLOW}#${number} is into ${pr.baseRefName}, not ${config.integrationBranch}${OFF}: verifying tests it on ${config.integrationBranch}`)
    return { number: Number(number), title: pr.title, author, head: pr.headRefName, sameRepo: !pr.isCrossRepository, remote }
}

/**
 * `lane new <name> --dry-run`: what making the lane would do, in the order it does it, and nothing done. Nothing is
 * written, copied, linked, run or created, not the worktree, the branch, the environment file or a seed step; the port
 * named is the one the next lane would take now.
 */
const describeCreate = (config, { mainRepo, laneDir, name, base, existing, options }) => {
    const port = nextFreePort(config, mainRepo)
    const vars = { lane: laneDir, main: mainRepo, port, name }
    log(`would create the worktree ${laneDir} on ${existing ? `the branch "${name}" as it is` : `a new branch "${name}" from ${base}`}`)
    const copy = config.lane.copyOnCreate ?? []
    if (copy.length) log(`would copy ${copy.join(', ')} from the main checkout, where they exist`)
    const link = config.lane.linkOnCreate ?? []
    if (link.length && !options.install) log(`would link ${link.join(', ')} from the main checkout, where they exist`)
    log(`would write ${path.join(laneDir, config.lane.env.file)} with ${config.lane.env.portKey} = ${port}`)
    for (const [key, template] of Object.entries(config.lane.env.perLane ?? {})) log(`  and ${key} = ${expand(template, vars)}`)
    for (const template of config.lane.makeDirs ?? []) log(`would make the folder ${expand(template, vars)}`)
    const steps = []
    if (options.provision && options.seed) steps.push(...(config.lane.seed ?? []).map((step) => ['seed', step]))
    if (!options.provision) log('would skip provisioning (--no-provision)')
    else if (options.install || !link.length) steps.push(...(config.lane.provision ?? []).map((step) => ['provision', step]))
    for (const [kind, step] of steps) log(`would ${kind}: ${step.what} (${expand(step.command, vars)} ${(step.args ?? []).map((arg) => expand(arg, vars)).join(' ')})`.replace(/ \)$/, ')'))
    log('dry run: nothing was created')
    return null
}

const create = (config, name, options) => {
    const mainRepo = mainRepoFrom(process.cwd())
    const laneDir = laneDirFor(mainRepo, name)
    const base = options.base ?? config.integrationBranch

    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
        fail(`"${name}" cannot be a lane name.\n\n` +
            '  It becomes a directory and a branch, so it is lowercase letters,\n' +
            '  digits and dashes, starting with a letter or digit.')
    }
    if (fs.existsSync(laneDir)) fail(`${laneDir} already exists.`)
    // --pr fetches a branch before anything else and --carry moves work: neither can be looked at without being done.
    if (options.dryRun && options.pr) fail('lane new --dry-run does not look at --pr: fetching the pull request is the first thing it does.')
    // A pull request to review (--pr <n>): its head fetched into a branch of the lane's own first, as gh pr checkout
    // fetches it, and then made a lane of as it is.
    const review = options.pr ? fetchReview(config, mainRepo, name, options) : null
    const existing = gitQuiet(['rev-parse', '--verify', `refs/heads/${name}`], mainRepo).ok
    if (existing && !options.existing && !review) {
        fail(`a branch called "${name}" already exists.\n\n` +
            `  lane new ${name} --existing makes a lane of it as it is (a lane dropped earlier, say),\n` +
            `  or pick another name.`)
    }
    if (!existing && options.existing) fail(`there is no branch called "${name}" to make a lane of.`)
    if (existing && options.base) fail('--existing takes the branch as it is: give no --base with it.')
    if (!gitQuiet(['rev-parse', '--verify', base], mainRepo).ok) {
        fail(`the base "${base}" does not resolve in ${mainRepo}.`)
    }

    // A dirty main is not refused — the lane branches from a ref, not from the
    // working tree — but saying so beats the user discovering it in the lane.
    // Unless they are what this lane is made to carry (--carry, below).
    const dirty = options.carrying ? '' : git(['status', '--porcelain'], mainRepo)
    if (dirty) {
        log(`${mainRepo} has uncommitted changes; they stay there — this lane branches from ${base} (lane new ${name} --carry takes them with it)`)
    }

    if (options.dryRun) return describeCreate(config, { mainRepo, laneDir, name, base, existing, options })

    if (review) {
        log(`creating ${path.basename(laneDir)} on "${name}", #${review.number} as its author pushed it`)
        run('git', ['worktree', 'add', laneDir, name], mainRepo, 'git worktree add')
        // Marked as a review, in the clone's own settings: out of the landing order, never pushed, and pulled from the
        // author. A pull request from this repository follows its branch, so a pull brings what its author pushes.
        git(['config', `branch.${name}.lanekitReview`, String(review.number)], mainRepo)
        if (review.sameRepo) {
            git(['config', `branch.${name}.remote`, review.remote], mainRepo)
            git(['config', `branch.${name}.merge`, `refs/heads/${review.head}`], mainRepo)
        }
        log(`reviewing #${review.number}, "${review.title}" by ${review.author}: ${review.sameRepo ? `it follows ${review.remote}/${review.head}` : 'from a fork, so lane pull fetches what its author pushes'}`)
    } else if (existing) {
        log(`creating ${path.basename(laneDir)} on the branch "${name}" as it is, ${git(['rev-list', '--count', `${config.integrationBranch}..${name}`], mainRepo)} commits of its own`)
        run('git', ['worktree', 'add', laneDir, name], mainRepo, 'git worktree add')
    } else {
        log(`creating ${path.basename(laneDir)} on a new branch "${name}" from ${options.startedFrom ?? base}`)
        run('git', ['worktree', 'add', laneDir, '-b', name, base], mainRepo, 'git worktree add')
    }

    // The files a checkout needs and git does not carry. Copied rather than
    // linked: a lane that shares its environment file with main is a lane whose
    // port and database are main's, which is the whole thing this prevents.
    const copied = []
    for (const rel of config.lane.copyOnCreate ?? []) {
        const from = path.join(mainRepo, rel)
        if (!fs.existsSync(from)) continue
        const to = path.join(laneDir, rel)
        fs.mkdirSync(path.dirname(to), { recursive: true })
        const stat = fs.statSync(from)
        if (stat.isDirectory()) fs.cpSync(from, to, { recursive: true })
        else fs.copyFileSync(from, to)
        copied.push(rel)
    }
    if (copied.length) log(`copied ${copied.length} gitignored ${copied.length === 1 ? 'path' : 'paths'} the checkout needs but git does not carry`)

    // Big, rebuildable, and identical between lanes: linked rather than copied.
    // A virtual environment cannot be copied at all — its scripts carry the
    // absolute path they were built for — and building one per lane costs
    // minutes and a few hundred megabytes each. The trade is the one worth
    // naming: lanes share these, so a lane that changes its dependencies
    // changes them for every lane. `--install` opts out and provisions instead.
    const linked = []
    if (!options.install) {
        for (const rel of config.lane.linkOnCreate ?? []) {
            const from = path.join(mainRepo, rel)
            if (!fs.existsSync(from)) continue
            const to = path.join(laneDir, rel)
            if (fs.existsSync(to)) continue
            fs.mkdirSync(path.dirname(to), { recursive: true })
            fs.symlinkSync(from, to)
            linked.push(rel)
        }
        if (linked.length) log(`linked ${linked.join(', ')} from the main checkout`)
    }

    const port = nextFreePort(config, mainRepo)
    const vars = { lane: laneDir, main: mainRepo, port, name }

    // The environment is written even when nothing will be run in this lane
    // yet. A lane that skipped this is not merely unprovisioned — it carries
    // main's port and main's database, and it is the copy that makes it lie.
    const envFile = path.join(laneDir, config.lane.env.file)
    const updates = {}
    for (const [key, template] of Object.entries(config.lane.env.perLane ?? {})) {
        updates[key] = expand(template, vars)
    }
    updates[config.lane.env.portKey] = String(port)
    fs.mkdirSync(path.dirname(envFile), { recursive: true })
    writeEnv(envFile, updates)
    log(`this lane serves on ${port}`)
    for (const [key, value] of Object.entries(updates)) {
        if (key !== config.lane.env.portKey) log(`  ${key} = ${value.replace(laneDir, '.')}`)
    }

    // Directories the environment now points at. Created here rather than left
    // to the app: a path that does not exist fails at the first write, which is
    // minutes into a run rather than now.
    for (const template of config.lane.makeDirs ?? []) {
        fs.mkdirSync(expand(template, vars), { recursive: true })
    }

    // Seeding is not provisioning. Provisioning builds what a lane can share with main
    // and is skipped when it is linked instead; seeding fills what the lane must own —
    // its database, its media — and a lane without it serves an empty catalogue that
    // answers every question sensibly and wrongly. So it runs whether or not anything
    // was linked, and only `--no-seed` or `--no-provision` leaves it out.
    if (options.provision && options.seed) {
        for (const step of config.lane.seed ?? []) {
            log(`${step.what}…`)
            const cwd = step.cwd ? path.join(laneDir, expand(step.cwd, vars)) : laneDir
            const args = (step.args ?? []).map((arg) => expand(arg, vars))
            run(expand(step.command, vars), args, cwd, step.what)
        }
    }

    if (!options.provision) {
        log('skipped provisioning — the worktree is ready, the stack is not')
    } else if (options.install || !(config.lane.linkOnCreate ?? []).length) {
        for (const step of config.lane.provision ?? []) {
            log(`${step.what}…`)
            const cwd = step.cwd ? path.join(laneDir, expand(step.cwd, vars)) : laneDir
            const args = (step.args ?? []).map((arg) => expand(arg, vars))
            run(expand(step.command, vars), args, cwd, step.what)
        }
    }

    const made = { name, laneDir, port, vars, from: review ? `#${review.number} by ${review.author}, as pushed` : options.startedFrom ?? base }
    if (!options.carrying) sayReady(config, made)
    return made
}

const sayReady = (config, { name, laneDir, port, vars, from }, notes = []) => {
    const rule = '─'.repeat(64)
    console.log(`\n${rule}`)
    console.log(`  ${GREEN}lane "${name}" ready${OFF}`)
    console.log(`${rule}\n`)
    console.log(`  cd ${laneDir}\n`)
    console.log(`  port     ${port}`)
    console.log(`  branch   ${name} (from ${from})`)
    if (config.lane.runHint) console.log(`  serve    ${expand(config.lane.runHint, vars)}`)
    for (const note of notes) console.log(`  ${note}`)
    console.log('')
}

// ---------------------------------------------------------------------------
// new --carry: work begun in the wrong place, moved into a lane of its own
// ---------------------------------------------------------------------------

/**
 * A new lane that carries work begun elsewhere: what is uncommitted in the main checkout (every file, or those named
 * after `--`), or with `--from <lane>`, what is uncommitted in that lane and, with `--after <commit>`, the commits it
 * made after that one, which is how a lane whose pull request was merged hands on what came after the merge.
 *
 * FROM THE MAIN CHECKOUT, the lane starts at the commit main's checkout is on, so the files land exactly as they were,
 * and the checkout is left without them: nothing is left there to stop a land or a pull. FROM A LANE, it starts from
 * the integration branch's newest commit, the commits are replayed onto it, then the files; the old lane is left as it
 * was at `--after` (its branch reset there, `--keep`, never losing a change) and has only what was merged, to drop.
 *
 * NOTHING IS HALF-MOVED. The lane is made first, and the work moved into it after; if the commits or the files do not
 * apply there, the new lane is taken away again and the work is where it was, as it was. The files are cleared where
 * they were begun only once the lane has them.
 */
const carry = (config, name, options) => {
    const mainRepo = mainRepoFrom(process.cwd())
    const base = config.integrationBranch
    if (options.base) fail('--carry starts the lane where the work was begun: give no --base with it.')
    if (options.existing) fail('--carry makes a new branch for the work: give no --existing with it.')
    if (options.after && !options.from) fail('--after takes commits from a lane: give --from <lane> with it.')
    if (fs.existsSync(laneDirFor(mainRepo, name))) fail(`${laneDirFor(mainRepo, name)} already exists.`)

    const from = options.from ? laneNamed(config, options.from, 'new --carry --from') : null
    const source = from ? from.path : mainRepo
    const label = from ? from.name : 'the main checkout'
    if (inRebase(source)) fail(`${label} is part-way through a rebase: finish or abort it first.`)
    if (fs.existsSync(path.join(path.resolve(source, gitQuiet(['rev-parse', '--git-dir'], source).out), 'MERGE_HEAD'))) fail(`${label} is part-way through a merge: finish or abort it first.`)
    if (!from) {
        const current = gitQuiet(['rev-parse', '--abbrev-ref', 'HEAD'], mainRepo).out
        if (current !== base) fail(`the main checkout is on "${current}", not ${base}: what is uncommitted there is not on ${base}'s line, so it is not carried from here.`)
    }

    const changed = changesOf(source, config, { limit: Infinity })
    const paths = options.paths ?? []
    const stray = paths.filter((file) => !changed.some((change) => change.path === file))
    if (stray.length) fail(`not uncommitted in ${label}: ${stray.join(', ')}`)
    const taking = paths.length ? changed.filter((change) => paths.includes(change.path)) : changed

    let commits = []
    if (options.after) {
        const after = options.after
        if (!/^[0-9a-f]{4,64}$/.test(after) || !gitQuiet(['cat-file', '-e', `${after}^{commit}`], source).ok) fail(`"${after}" is not a commit here.`)
        if (!gitQuiet(['merge-base', '--is-ancestor', after, 'HEAD'], source).ok) fail(`${after.slice(0, 7)} is not one of ${label}'s commits: its commits after it cannot be told apart.`)
        commits = gitQuiet(['rev-list', '--reverse', '--no-merges', `${after}..HEAD`], source).out.split('\n').filter(Boolean)
    }
    if (!taking.length && !commits.length) fail(`${label} has nothing uncommitted${options.after ? ', and no commits after that one,' : ''} to carry.`)

    // The lane, as lane new makes it: on main's checkout's own commit for its files, on main's newest for a lane's.
    const startAt = from ? base : git(['rev-parse', 'HEAD'], mainRepo)
    log(`making ${name} to carry ${[commits.length ? `${commits.length} ${commits.length === 1 ? 'commit' : 'commits'}` : null, taking.length ? `${taking.length} uncommitted ${taking.length === 1 ? 'file' : 'files'}` : null].filter(Boolean).join(' and ')} from ${label}`)
    const made = create(config, name, { ...options, base: startAt, carrying: true, startedFrom: from ? base : `${base}, where ${label} is` })
    const laneDir = made.laneDir
    const undo = (why) => {
        spawnSync('git', ['worktree', 'remove', '--force', laneDir], { cwd: mainRepo })
        spawnSync('git', ['branch', '-q', '-D', name], { cwd: mainRepo })
        fail(why)
    }

    if (commits.length) {
        const picked = spawnSync('git', ['cherry-pick', '--keep-redundant-commits', ...commits], { cwd: laneDir, stdio: 'inherit', env: { ...process.env, GIT_EDITOR: 'true' } })
        if (picked.status !== 0) {
            spawnSync('git', ['cherry-pick', '--abort'], { cwd: laneDir })
            undo(`the ${commits.length === 1 ? 'commit' : `${commits.length} commits`} ${label} made after ${options.after.slice(0, 7)} ${commits.length === 1 ? 'does' : 'do'} not apply to ${base} as it is now.\n\n` +
                `  Nothing was carried, and ${name} was not kept: ${label} is as it was. Rebase it by hand (git rebase --onto ${base} ${options.after.slice(0, 7)}, in the lane), or carry its files alone.`)
        }
        log(`replayed ${commits.length} ${commits.length === 1 ? 'commit' : 'commits'} on ${base}`)
    }

    if (taking.length) {
        // The files, applied to the new lane first and only then cleared where they were begun: if they do not apply,
        // nothing is cleared. What git tracks travels as a patch of every name a change touches (a rename's old one
        // too), what it does not as a copy of each file; every path said literally, never as a pattern.
        const literal = { ...process.env, GIT_LITERAL_PATHSPECS: '1' }
        const tracked = [...new Set(taking.filter((change) => change.status !== '?').flatMap((change) => (change.from ? [change.path, change.from] : [change.path])))]
        const fresh = taking.filter((change) => change.status === '?').map((change) => change.path)
        const loose = fresh.length
            ? spawnSync('git', ['ls-files', '--others', '--exclude-standard', '-z', '--', ...fresh], { cwd: source, encoding: 'utf8', env: literal }).stdout.split('\0').filter(Boolean)
            : []
        const emptied = () => { spawnSync('git', ['reset', '-q', '--hard'], { cwd: laneDir }); spawnSync('git', ['clean', '-q', '-f', '-d'], { cwd: laneDir }) }
        if (tracked.length) {
            const patch = spawnSync('git', ['diff', '--binary', '-M', 'HEAD', '--', ...tracked], { cwd: source, env: literal, maxBuffer: 1024 * 1024 * 1024 })
            if (patch.status !== 0) undo(`git could not read ${label}'s changes: nothing was carried, and ${name} was not kept.`)
            // Onto the very commit they were made on, from the main checkout; onto a newer one, from a lane, merged in three ways.
            const applied = patch.stdout.length
                ? spawnSync('git', ['apply', '--index', ...(from ? ['--3way'] : []), '-'], { cwd: laneDir, input: patch.stdout, encoding: 'buffer' })
                : { status: 0 }
            if (applied.status !== 0) {
                emptied()
                const said = String(applied.stderr ?? '').trim().split('\n').slice(0, 6).map((line) => `  ${line}`).join('\n')
                undo(`${label}'s changes do not apply on ${base} as it is now${said ? `:\n\n${said}` : '.'}\n\n  Nothing was carried, and ${name} was not kept: ${label} is as it was.`)
            }
        }
        for (const file of loose) {
            const to = path.join(laneDir, file)
            if (fs.existsSync(to)) { emptied(); undo(`${file} is in ${base} now as well, so ${label}'s own would replace it: nothing was carried, and ${name} was not kept.`) }
            fs.mkdirSync(path.dirname(to), { recursive: true })
            fs.cpSync(path.join(source, file), to, { verbatimSymlinks: true, errorOnExist: true, force: false })
        }
        // Then cleared where they were begun, as lane discard clears a file: back to its commit, or gone if it is new.
        const restored = tracked.length ? spawnSync('git', ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...tracked], { cwd: source, encoding: 'utf8', env: literal }) : { status: 0 }
        const cleaned = fresh.length ? spawnSync('git', ['clean', '-q', '-f', '-d', '--', ...fresh], { cwd: source, encoding: 'utf8', env: literal }) : { status: 0 }
        if (restored.status !== 0 || cleaned.status !== 0) {
            log(`${YELLOW}${name} has the files, and ${label} still has some of them too${OFF} — ${String(restored.stderr || cleaned.stderr || '').trim().split('\n')[0]}`)
        } else {
            log(`moved ${taking.length} uncommitted ${taking.length === 1 ? 'file' : 'files'} out of ${label}`)
        }
    }

    // The old lane, left as it was merged: its own copy of the commits carried goes, and what it did not carry stays.
    if (commits.length) {
        const reset = spawnSync('git', ['reset', '-q', '--keep', options.after], { cwd: source, encoding: 'utf8' })
        if (reset.status === 0) log(`${label} is back at ${options.after.slice(0, 7)}, as it was merged`)
        else log(`${YELLOW}${label} still has the commits it carried as well${OFF} — ${(reset.stderr ?? '').trim().split('\n')[0]}`)
    }
    const left = changesOf(source, config, { limit: Infinity }).length
    sayReady(config, made, [`carried  from ${label}${left ? `, which keeps ${left} uncommitted ${left === 1 ? 'file' : 'files'} it did not carry` : ', which has none of it now'}`])
}

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

const list = (config) => {
    const mainRepo = mainRepoFrom(process.cwd())
    const found = lanes(process.cwd(), config.integrationBranch)

    const rows = [{
        name: 'main', path: mainRepo, branch: config.integrationBranch,
        port: null, note: 'the integration branch'
    }]

    for (const lane of found) {
        const port = portOf(lane, config)
        const serving = port ? listenersOn(port).length > 0 : false
        let note = ''
        if (!lane.exists) note = 'directory is gone — git worktree prune'
        else {
            const contained = gitQuiet(
                ['merge-base', '--is-ancestor', lane.branch ?? lane.name, config.integrationBranch],
                mainRepo)
            if (contained.ok) note = `contained in ${config.integrationBranch}`
            else {
                const ahead = gitQuiet(
                    ['rev-list', '--count', `${config.integrationBranch}..${lane.branch ?? lane.name}`],
                    mainRepo)
                note = ahead.ok ? `${ahead.out} ahead` : ''
            }
        }
        rows.push({ ...lane, port, serving, note })
    }

    const width = Math.max(...rows.map((row) => row.name.length), 4)
    console.log('')
    console.log(`  ${'LANE'.padEnd(width)}  PORT  SERVER     `)
    for (const row of rows) {
        const port = row.port ? String(row.port) : '—'
        const server = row.name === 'main' ? '' : (row.serving ? `${GREEN}● up${OFF}  ` : `${DIM}○ down${OFF}`)
        console.log(`  ${row.name.padEnd(width)}  ${port.padEnd(4)}  ${server.padEnd(10)} ${DIM}${row.note}${OFF}`)
    }
    // Main's full suite, where it runs on main (gate.full: nightly, after-land): nothing at all for a project without one.
    const fullLines = mainFullLines(mainFullOf(listRuns(mainRepo), {
        config, mainRepo, headSha: gitQuiet(['rev-parse', config.integrationBranch], mainRepo).out,
        behindOf: (sha) => Number(gitQuiet(['rev-list', '--count', `${sha}..${config.integrationBranch}`], mainRepo).out) || 0
    }), config.integrationBranch)
    if (fullLines.length) console.log('')
    for (const line of fullLines) console.log(`  ${/^FULL SUITE/.test(line) ? `${RED}${line}${OFF}` : line}`)
    console.log('')
}

// ---------------------------------------------------------------------------
// queue
// ---------------------------------------------------------------------------

const VERDICT_COLOUR = {
    'land now': GREEN,
    'gate now': '',
    'hold the gate': YELLOW,
    'commit first': YELLOW,
    'rebase first': YELLOW,
    parked: DIM
}

const queue = (config, only) => {
    const mainRepo = mainRepoFrom(process.cwd())
    const found = lanes(process.cwd(), config.integrationBranch)
    if (!found.length) {
        console.log('\n  no lanes\n')
        return 0
    }

    const plan = planQueue(mainRepo, found, config)

    if (only) {
        const blockers = landBlockers(plan, only)
        if (!blockers.length) {
            console.log(`\n  ${GREEN}${only} is clear to land.${OFF}\n`)
            return 0
        }
        console.log(`\n  ${YELLOW}${only} is not clear to land:${OFF}\n`)
        for (const blocker of blockers) {
            console.log(`    ${blocker.id.padEnd(8)} ${blocker.why}${blocker.overridable ? `  ${DIM}(--force overrides this one)${OFF}` : ''}`)
        }
        console.log('')
        return 1
    }

    const width = Math.max(...plan.entries.map((entry) => entry.name.length), 4)
    console.log('')
    console.log(`  ${'LANE'.padEnd(width)}  TIER  VERDICT`)
    const ordered = [...plan.entries].sort((a, b) =>
        (a.position ?? 99) - (b.position ?? 99) || a.name.localeCompare(b.name))
    for (const entry of ordered) {
        const colour = VERDICT_COLOUR[entry.verdict] ?? ''
        const tier = entry.tier ? `${entry.tier}` : '—'
        console.log(`  ${entry.name.padEnd(width)}  ${tier.padEnd(4)}  ${colour}${entry.verdict}${OFF}  ${DIM}${entry.why ?? ''}${OFF}`)
        if (entry.green && entry.onNewest === false) {
            console.log(`  ${' '.repeat(width)}        ${DIM}green on ${String(entry.snapshot ?? '').slice(0, 10)}, from before ${plan.base}'s last landing${entry.landedSince ? ` (${String(entry.landedSince).slice(0, 10)})` : ''}: verify it again${OFF}`)
        }
        for (const collision of entry.collisions ?? []) {
            console.log(`  ${' '.repeat(width)}        ${DIM}collides with ${collision.lane}: ${collision.paths.slice(0, 3).join(', ')}${OFF}`)
        }
    }
    console.log('')
    // Where the project verifies one lane at a time on a machine: whose turn it is, and who waits.
    if (turnsOf(config)) {
        console.log(`  verifying on this machine, one lane at a time (gate.turns):`)
        for (const line of turnsLines(turnsShown(mainRepo))) console.log(`    ${line}`)
        console.log('')
    }
    return 0
}

/**
 * This machine's gate turns (lib/turns.mjs): `lane turns` shows whose turn it is and who waits, and starts the runner
 * where tickets wait with nothing to take them (a reboot stopped it); `lane turns drop <name>` takes a lane's ticket out
 * of the line, or ends the hold a green has on the turn for its landing. A verifying under way is never stopped here.
 */
const turnsCommand = (config, verb, name) => {
    const mainRepo = mainRepoFrom(process.cwd())
    if (!turnsOf(config)) fail(`${config.file} has no gate.turns: this project verifies each lane when it is asked, and keeps no line.`)
    if (verb === 'drop') {
        if (!name) fail('lane turns drop needs the lane\'s name.')
        const said = letGo({ repo: mainRepo, lane: name })
        if (said.dropped) log(`${name}'s ticket is out of the line: it will not be verified unless it is asked for again`)
        if (said.letGo) log(`${name}'s hold on the turn for its landing is let go: the next lane is verified now`)
        if (said.running) log(`${name} is being verified now; that is not stopped here, and ends by itself (one that hangs is stopped by stopping the runner: lane turns names it)`)
        if (!said.dropped && !said.letGo && !said.running) log(`${name} has no ticket and no turn: nothing to drop`)
        return 0
    }
    if (verb) fail(`lane turns takes "drop <name>", or nothing: "${verb}" is not one of them.`)
    const shown = turnsShown(mainRepo)
    if (shown.stranded) {
        const started = startRunner()
        log(`tickets were waiting with nothing to take them: started the runner (process ${started.pid})`)
    }
    console.log('')
    const now = turnsShown(mainRepo)
    for (const line of turnsLines(now)) console.log(`  ${line}`)
    if (now.runner) console.log(`  ${DIM}the runner is process ${now.runner.pid}: kill ${now.runner.pid} stops it, and the verifying under way with its tests, written down as stopped${OFF}`)
    const failed = Object.values(shown.ended).filter((ended) => ended.code !== 0)
        .sort((a, b) => b.endedAt - a.endedAt).slice(0, 5)
    if (failed.length) {
        console.log(`\n  ${DIM}the last turns of this repository's lanes that did not pass:${OFF}`)
        for (const ended of failed) console.log(`    ${ended.ticket.lane}: ${ended.said ?? `exit ${ended.code}`}  ${DIM}${ended.log ?? ''}${OFF}`)
    }
    console.log('')
    return 0
}

// ---------------------------------------------------------------------------
// land
// ---------------------------------------------------------------------------

/**
 * Merge a lane into the integration branch, then clear it away.
 *
 * THE PLAN IS RE-READ, never taken from a previous command. A plan read a
 * minute ago predates the merge about to be made, and the thing it is most
 * likely to be wrong about is whether somebody else just landed.
 *
 * CONTAINMENT IS READ PLAINLY rather than inferred from the merge's exit code,
 * because everything after it acts on the answer — the sweep removes a worktree
 * on the strength of "this landed", and a merge that reported success without
 * landing would take the work with it.
 */
const land = (config, name, options) => {
    const mainRepo = mainRepoFrom(process.cwd())
    const here = process.cwd()

    if (!name) fail('lane land needs a name.')

    const found = lanes(here, config.integrationBranch)
    const lane = found.find((candidate) => candidate.name === name)
    if (!lane) fail(`there is no lane called "${name}".`)
    if (lane.exists) refuseReview(lane, 'landed from here', 'it lands by its pull request, merged on GitHub once it is approved')

    if (isUnder(here, lane.path)) {
        fail(`${name} is the lane you are standing in.\n\n` +
            `  cd ${mainRepo} first — landing removes this worktree, and that would take\n` +
            '  the ground out from under the command doing it.')
    }

    const current = gitQuiet(['rev-parse', '--abbrev-ref', 'HEAD'], mainRepo)
    if (current.out !== config.integrationBranch) {
        fail(`${mainRepo} is on "${current.out}", not ${config.integrationBranch}.\n\n` +
            `  A land merges into ${config.integrationBranch}; switch to it first.`)
    }

    const dirtyMain = gitQuiet(['status', '--porcelain'], mainRepo).out
        .split('\n').filter(Boolean)
        .filter((line) => !(config.lane.linkOnCreate ?? []).some((rel) => line.includes(rel)))
    if (dirtyMain.length) {
        fail(`${config.integrationBranch} has uncommitted changes.\n\n` +
            dirtyMain.map((line) => `  ${line}`).join('\n') +
            '\n\n  A merge into a dirty branch mixes them into what landed.')
    }

    const plan = planQueue(mainRepo, found, config)
    const blockers = landBlockers(plan, name)
    const fatal = blockers.filter((blocker) => !(blocker.overridable && options.force))
    if (fatal.length) {
        const waived = blockers.length - fatal.length
        fail(`${name} cannot land yet.\n\n` +
            fatal.map((blocker) => `  ${blocker.id.padEnd(8)} ${blocker.why}`).join('\n') +
            (waived ? `\n\n  ${waived} overridden by --force.` : '') +
            '\n\n  `lane queue` shows the whole picture.')
    }
    if (blockers.length) log(`${blockers.length} blocker overridden by --force`)

    const entry = plan.entries.find((candidate) => candidate.name === name)
    const branch = lane.branch ?? name

    const full = fullOf(config)
    if (options.dryRun) {
        log(`would merge ${branch} into ${config.integrationBranch} (--no-ff), then sweep it`)
        log(`green: tier ${entry.tier} run on ${String(entry.snapshot).slice(0, 10)}`)
        if (full?.when === 'before-land') log(`and ${fullLabelOf(full)} passed on it`)
        if (full?.when === 'after-land') log(`then would start ${fullLabelOf(full)} on the merge, in the background`)
        return
    }

    log(`merging ${branch} into ${config.integrationBranch} at ${mainRepo}`)
    // --log: the merge's message lists the commits it brings, so git log and GitHub say what landed, not only from where.
    const merge = spawnSync('git', ['merge', '--no-ff', '--no-edit', '--log', branch],
        { cwd: mainRepo, encoding: 'utf8' })
    if (merge.status !== 0) {
        spawnSync('git', ['merge', '--abort'], { cwd: mainRepo })
        fail(`the merge conflicted and was aborted — ${config.integrationBranch} is as it was.\n\n` +
            `${(merge.stdout ?? '').trim().split('\n').slice(0, 8).map((l) => `  ${l}`).join('\n')}\n\n` +
            `  Resolve it deliberately from ${mainRepo}:\n` +
            `    git merge --no-ff ${branch}`)
    }

    // Read, not inferred. Everything below acts on this answer.
    const landed = gitQuiet(['merge-base', '--is-ancestor', branch, config.integrationBranch], mainRepo)
    if (!landed.ok) {
        fail(`the merge reported success but ${branch} is not contained in ${config.integrationBranch}.\n\n` +
            '  Nothing has been swept. Look before doing anything else.')
    }
    const at = gitQuiet(['rev-parse', '--short', 'HEAD'], mainRepo).out
    log(`merged — ${config.integrationBranch} is at ${at}`)

    if (options.sweep) sweep(config, name, { dryRun: false })
    else log('left the lane in place (--no-sweep)')

    // After-land (gate.full; the owner, 26 Oct 2026): the full suite on the commit just made, started and left running,
    // so a land returns now and not in minutes. It undoes nothing: lanes says how it went, loudly where it failed.
    let after = null
    if (full?.when === 'after-land') {
        try {
            after = startAfterLand({ mainRepo, config, sha: gitQuiet(['rev-parse', 'HEAD'], mainRepo).out, landed: name })
            log(`started ${fullLabelOf(full)} on ${config.integrationBranch} at ${at}, in a scratch copy, in the background: lanes says how it went`)
            log(`  its output: ${after.log}`)
        } catch (error) {
            log(`${RED}could not start ${fullLabelOf(full)} after the land${OFF}: ${error.message} — lane nightly runs it on ${config.integrationBranch}`)
        }
    }

    const rule = '─'.repeat(64)
    console.log(`\n${rule}`)
    console.log(`  ${GREEN}LANDED${OFF}  ·  ${name}  ·  ${config.integrationBranch} at ${at}`)
    console.log(`${rule}\n`)
}

// ---------------------------------------------------------------------------
// nightly
// ---------------------------------------------------------------------------

/**
 * Whether the person said yes to what was just shown: asked at a terminal, "[y/N]", where only y or yes is a yes; given
 * already by --yes; and with neither, refused, saying why, for nothing here can answer. A no writes nothing and exits 1:
 * what was asked for did not happen.
 */
const agreed = async (question, options) => {
    if (options.yes) return true
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        fail(`nothing was written: there is no terminal here to ask "${question} [y/N]" at, and it is asked first.\n\n` +
            '  Run it yourself at a terminal; or, if the person it runs for has seen the above and said yes, add --yes.')
    }
    if (await askYes(`  ${question} [y/N] `)) return true
    console.log('\n  Not done: nothing was written.\n')
    process.exitCode = 1
    return false
}

/**
 * The full suite on main now (lib/full.mjs, dev/full.mjs), or its nightly schedule installed or taken away.
 *
 * NOTHING IS INSTALLED UNASKED. `--install` shows what it writes, then asks "Install it? [y/N]" and writes only on a
 * yes (the owner, 26 Oct 2026): a LaunchAgent runs every night for months, under the person's login, so the person says
 * so having seen it, not an agent tidying up a task. Without a terminal to ask at (an agent, a script) it refuses, and
 * says so, unless `--yes` says the person has seen it already. `--uninstall` asks the same. `--dry-run` shows it and
 * writes nothing, as before. The MCP server has no tool for either, and is meant not to.
 *
 * On a Mac it is a LaunchAgent, loaded with launchctl, in the person's own LaunchAgents folder (LANEKIT_LAUNCH_AGENTS
 * names another, which launchd does not read, so nothing is loaded from there: the tests' scratch folder). Elsewhere it
 * is a crontab line, printed for the person to add: a crontab is theirs to edit, and one edited by a tool is one nobody
 * remembers the lines of. Either names this lanekit by its path, so a lane's lanekit is refused (kitRefusal), and either
 * names a node, which is said plainly when a version manager's (nodeWarningLines).
 */
const nightly = async (here, options) => {
    // Main's config, wherever it is asked from: the schedule and the runs are main's.
    const mainRepo = mainRepoFrom(process.cwd())
    const config = mainRepo === here.checkout ? here : loadConfig(mainRepo)
    const full = fullOf(config)
    if (!options.install && !options.uninstall) {
        if (!full) fail(`${config.file} has no gate.full, so nothing says what the full suite is.\n\n  The README's lane.config.json reference says how to give it one.`)
        const ran = spawnSync(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), 'full.mjs'), '--why', full.when === 'weekly' ? 'weekly' : 'nightly', ...(options.force ? ['--force'] : [])],
            { cwd: mainRepo, stdio: 'inherit' })
        process.exit(ran.status ?? 1)
    }

    const mac = platformOf() === 'darwin'
    const file = plistPathFor(config.slug)
    if (options.uninstall) {
        if (!mac) {
            console.log(`\n  lanekit wrote no crontab line: remove the one running ${labelFor(config.slug)}'s full suite with crontab -e, if you added it.\n`)
            return
        }
        if (!fs.existsSync(file)) {
            console.log(`\n  nothing to remove: there is no ${file}\n`)
            return
        }
        if (options.dryRun) {
            log(`would unload ${labelFor(config.slug)} and remove ${file}`)
            return
        }
        console.log(`\n  removes ${file}${isRealLaunchAgents() ? `, and unloads ${labelFor(config.slug)} (launchctl bootout)` : ''}: no nightly run of ${config.name ?? config.slug}'s full suite on this Mac after that.\n`)
        if (!(await agreed('Uninstall it?', options))) return
        if (isRealLaunchAgents()) spawnSync('launchctl', ['bootout', `gui/${process.getuid()}/${labelFor(config.slug)}`], { encoding: 'utf8' })
        fs.rmSync(file, { force: true })
        log(`removed ${file}${isRealLaunchAgents() ? `, and unloaded ${labelFor(config.slug)}` : ''}`)
        return
    }

    if (!full) fail(`${config.file} has no gate.full: there is no full suite to schedule.`)
    if (!isScheduled(full)) {
        fail(`gate.full.when is "${full.when}", so the full suite runs ${full.when === 'after-land' ? 'after each land' : 'before each land, as part of verifying'}: there is nothing to run at night.\n\n` +
            '  Make it "nightly" or "weekly", with an "at", to schedule it.')
    }
    const job = jobFor({ mainRepo, config })
    // A lane's lanekit, named by the job, goes when the lane is swept, and the job with it: refused, the right one named.
    const refusal = kitRefusal(job.kit)
    const refusedSaid = refusal && `${refusal.why}, and the job would run ${path.join(job.kit, 'dev', 'full.mjs')} each night.` +
        `\n\n  Install it from ${refusal.instead ? `the main checkout's lanekit: node ${path.join(refusal.instead, 'dev', 'lane.mjs')} nightly --install` : 'a lanekit of your own (the shim looks at ../lanekit, then ~/.lanekit)'}` +
        `${refusal.instead ? `\n  (or the project's shim, ./<project> lane nightly --install, which finds ../lanekit before ~/.lanekit)` : ''}.`
    if (refusal && !options.dryRun) fail(`refused: ${refusedSaid}`)
    const warned = () => {
        const lines = nodeWarningLines(job.node)
        if (lines.length) console.log(`${lines.map((line) => `  ${YELLOW}${line}${OFF}`).join('\n')}\n`)
        if (refusal) console.log(`  ${YELLOW}Without --dry-run this is refused: ${refusedSaid}${OFF}\n`)
    }
    if (!mac) {
        console.log(`\n  On this machine the nightly run is a crontab line, and lanekit does not edit your crontab.`)
        console.log(`  Add ${job.times.length === 1 ? 'this' : 'these'} with crontab -e (${scheduleSaid(full)}, local time${job.times.length === 1 && full.when === 'nightly' ? '' : `; it starts every day at ${job.times.map(({ hour, minute }) => `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`).join(' and ')}, and the run says whether one is due`}):\n`)
        console.log(`${cronLineFor(job)}\n`)
        warned()
        return
    }
    const plist = plistFor(job)
    console.log(`\n  ${options.dryRun ? 'would write' : 'writes'} ${file}:\n`)
    console.log(plist.split('\n').map((line) => `    ${line}`).join('\n'))
    console.log(`  It runs ${fullLabelOf(full)} on ${config.integrationBranch} ${full.when === 'nightly' && !full.again ? `at ${full.at} each night` : `${scheduleSaid(full)}`}, in a scratch copy, as lane nightly does,`)
    if (job.times.length > 1 || full.when === 'weekly') console.log(`  launchd starts it every day at ${job.times.map(({ hour, minute }) => `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`).join(' and ')}; the run goes only when the period's has not counted, within an hour after one of those times,`)
    console.log(`  writing to ${job.log}.`)
    if (isRealLaunchAgents()) console.log(`  Then it loads it: launchctl bootstrap gui/${process.getuid()} ${file}`)
    console.log('')
    warned()
    if (options.dryRun) return
    if (!(await agreed('Install it?', options))) return
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.mkdirSync(path.dirname(job.log), { recursive: true })
    const replacing = fs.existsSync(file)
    if (replacing && isRealLaunchAgents()) spawnSync('launchctl', ['bootout', `gui/${process.getuid()}/${job.label}`], { encoding: 'utf8' })
    fs.writeFileSync(file, plist)
    log(`${replacing ? 'replaced' : 'wrote'} ${file}`)
    if (!isRealLaunchAgents()) {
        log(`not loaded: ${path.dirname(file)} is not ~/Library/LaunchAgents (LANEKIT_LAUNCH_AGENTS names it), so launchd does not read it`)
        return
    }
    const loaded = spawnSync('launchctl', ['bootstrap', `gui/${process.getuid()}`, file], { encoding: 'utf8' })
    if (loaded.status !== 0) fail(`wrote ${file}, but launchctl could not load it: ${(loaded.stderr || loaded.stdout).trim()}\n\n  It loads at your next login; lane nightly --uninstall takes it away.`)
    log(`loaded ${job.label}: lanes says how each night's run went; lane nightly --uninstall takes it away`)
}

// ---------------------------------------------------------------------------
// sweep
// ---------------------------------------------------------------------------

/**
 * Clear away lanes whose branch is already contained in the integration branch.
 *
 * CONTAINMENT, NOT A GUESS. `merge-base --is-ancestor` is the only test — a
 * lane is finished when its commits are reachable from the branch it landed on,
 * whatever its name or date says. A ref is trivially contained in itself, so
 * sweeping toward a branch would find that branch's own lane "merged"; the
 * integration branch is therefore never a lane and never swept.
 *
 * THE BRANCH IS KEPT. The worktree, the port and the lane's files go; the
 * branch stays as the record of what landed.
 */
const sweep = (config, only, options) => {
    const mainRepo = mainRepoFrom(process.cwd())
    const here = process.cwd()
    const candidates = lanes(here, config.integrationBranch).filter((lane) => !only || lane.name === only)

    if (!candidates.length) {
        console.log(only ? `\n  no lane called "${only}"\n` : '\n  no lanes\n')
        return
    }

    let swept = 0
    let skipped = 0
    for (const lane of candidates) {
        const branch = lane.branch ?? lane.name
        const contained = gitQuiet(
            ['merge-base', '--is-ancestor', branch, config.integrationBranch], mainRepo)
        if (!contained.ok) {
            if (only) fail(`${lane.name} is not contained in ${config.integrationBranch} — it has not landed.`)
            continue
        }
        // A sweep with no name is a sweep of everything contained, and "contained" includes a lane made and not yet
        // committed to, whose uncommitted work `worktree remove --force` would take with it. So it leaves alone a lane
        // with changes, and one whose commit is still on the integration branch's first-parent line with nothing of
        // its own (lib/state.mjs's 'fresh', against 'landed', a commit that came in by a merge). A name is a person
        // saying which lane, as the Lanes page does for a landed one.
        if (!only) {
            const dirty = changesOf(lane.path, config, { limit: Infinity }).length
            if (dirty) {
                log(`${lane.name}: skipped — ${dirty} uncommitted ${dirty === 1 ? 'change' : 'changes'} would be lost; commit or discard them, or name the lane`)
                skipped++
                continue
            }
            const head = gitQuiet(['rev-parse', 'HEAD'], lane.path)
            const line = gitQuiet(['rev-list', '--first-parent', '--max-count=500', config.integrationBranch], mainRepo)
            if (head.ok && line.ok && line.out.split('\n').includes(head.out.trim())) {
                log(`${lane.name}: skipped — made, but nothing of its own committed yet (it has not landed); lane drop ${lane.name} puts it away`)
                skipped++
                continue
            }
        }
        if (isUnder(here, lane.path)) {
            fail(`${lane.name} is the lane you are standing in.\n\n` +
                `  cd ${mainRepo} first — removing it from inside takes the ground with it.`)
        }

        const port = portOf(lane, config)
        const holders = port ? listenersOn(port) : []
        if (holders.length) {
            if (options.dryRun) log(`${lane.name}: would stop ${holders.length} process on ${port}`)
            else {
                for (const pid of holders) {
                    try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ }
                }
                log(`${lane.name}: stopped ${holders.length} process on ${port}`)
            }
        }

        if (options.dryRun) {
            log(`${lane.name}: would remove ${lane.path} (branch kept)`)
            swept++
            continue
        }

        const removed = spawnSync('git', ['worktree', 'remove', '--force', lane.path],
            { cwd: mainRepo, encoding: 'utf8' })
        if (removed.status !== 0) {
            log(`${RED}${lane.name}: could not remove the worktree${OFF} — ${(removed.stderr ?? '').trim().split('\n')[0]}`)
            continue
        }
        log(`removed ${lane.name} — branch "${branch}" kept`)
        swept++
    }

    if (!swept) {
        console.log(skipped
            ? `\n  nothing swept — ${skipped} contained in ${config.integrationBranch} but left in place, as said above\n`
            : `\n  nothing to sweep — no lane is contained in ${config.integrationBranch}\n`)
    }
}

// ---------------------------------------------------------------------------
// rebase, push, pr, pull: what a lane needs between being made and landing
// ---------------------------------------------------------------------------

const laneNamed = (config, name, verb) => {
    if (!name) fail(`lane ${verb} needs a name.`)
    const lane = lanes(process.cwd(), config.integrationBranch).find((candidate) => candidate.name === name)
    if (!lane) fail(`there is no lane called "${name}".`)
    if (!lane.exists) fail(`${name}'s folder is gone: git worktree prune, in the main checkout, clears it away.`)
    return lane
}

const inRebase = (dir) => {
    const gitDir = gitQuiet(['rev-parse', '--git-dir'], dir)
    if (!gitDir.ok) return false
    const at = path.resolve(dir, gitDir.out)
    return fs.existsSync(path.join(at, 'rebase-merge')) || fs.existsSync(path.join(at, 'rebase-apply'))
}

const conflictsIn = (dir) => gitQuiet(['diff', '--name-only', '--diff-filter=U'], dir).out.split('\n').filter(Boolean)

/** Uncommitted paths, less the links to main's rebuildable directories, which nothing counts. */
const dirtIn = (dir, config) => gitQuiet(['status', '--porcelain'], dir).out.split('\n').filter(Boolean)
    .filter((line) => !(config.lane.linkOnCreate ?? []).some((rel) => line.includes(rel)))

const stoppedMidRebase = (name, dir) => {
    const files = conflictsIn(dir)
    fail(`${name} stopped part-way through the rebase: ${files.length} ${files.length === 1 ? 'file conflicts' : 'files conflict'}.\n\n` +
        files.map((file) => `  ${file}`).join('\n') +
        `\n\n  Resolve them (LaneKit opens them in the editor), then carry on:\n    lane rebase ${name} --continue\n` +
        `  or put the lane back as it was before the rebase:\n    lane rebase ${name} --abort`)
}

/**
 * Replay a lane's commits on the integration branch as it is now.
 *
 * STOPS ON A CONFLICT, IT DOES NOT ABORT. The gate aborts a rebase that conflicts, because
 * nobody is there to resolve it; this is asked for by a person, who can. The lane is left
 * part-way through the rebase with the conflicting files named, and `--continue` stages the
 * ones whose conflicts are resolved and carries on, while `--abort` puts the lane back.
 */
const rebase = (config, name, options) => {
    const lane = laneNamed(config, name, 'rebase')
    const dir = lane.path
    const env = { ...process.env, GIT_EDITOR: 'true' }
    const base = config.integrationBranch

    if (options.abort) {
        if (!inRebase(dir)) fail(`${name} is not part-way through a rebase.`)
        const aborted = spawnSync('git', ['rebase', '--abort'], { cwd: dir, stdio: 'inherit' })
        if (aborted.status !== 0) fail('git rebase --abort did not finish (above).')
        log(`${name} is back as it was before the rebase, at ${git(['rev-parse', '--short', 'HEAD'], dir)}`)
        return
    }

    if (options.continue) {
        if (!inRebase(dir)) fail(`${name} is not part-way through a rebase.`)
        const files = conflictsIn(dir)
        const marked = files.filter((file) => {
            try { return /^(<{7}|>{7})( |$)/m.test(fs.readFileSync(path.join(dir, file), 'utf8')) } catch { return false }
        })
        if (marked.length) {
            fail(`${marked.length} ${marked.length === 1 ? 'file still has' : 'files still have'} conflict markers:\n\n` +
                marked.map((file) => `  ${file}`).join('\n') + '\n\n  Resolve them, then carry on again.')
        }
        if (files.length) {
            git(['add', '--', ...files], dir)
            log(`staged ${files.length} resolved ${files.length === 1 ? 'file' : 'files'}`)
        }
        const carried = spawnSync('git', ['rebase', '--continue'], { cwd: dir, stdio: 'inherit', env })
        if (carried.status !== 0) {
            if (inRebase(dir) && conflictsIn(dir).length) stoppedMidRebase(name, dir)
            fail('git rebase --continue did not finish (above).')
        }
    } else {
        if (inRebase(dir)) fail(`${name} is already part-way through a rebase: lane rebase ${name} --continue, or --abort.`)
        const dirt = dirtIn(dir, config)
        if (dirt.length) {
            fail(`${name} has uncommitted changes.\n\n${dirt.map((line) => `  ${line}`).join('\n')}\n\n` +
                '  A rebase replays commits, and these are in none: commit or stash them first.')
        }
        // Onto main's newest commit, or onto another commit of main's line (--onto, a lane dragged there). The
        // lane's own commits are those since it forked, so main's commits between the two are never replayed.
        const onto = options.onto ?? base
        if (options.onto) {
            if (!/^[0-9a-f]{4,40}$/.test(options.onto) || !gitQuiet(['cat-file', '-e', `${options.onto}^{commit}`], dir).ok) fail(`"${options.onto}" is not a commit here.`)
            if (!gitQuiet(['merge-base', '--is-ancestor', options.onto, base], dir).ok) fail(`${options.onto} is not on ${base}: a lane is rebased onto a commit of ${base}.`)
        }
        const fork = gitQuiet(['merge-base', base, 'HEAD'], dir).out
        if (!fork) fail(`${name} shares no history with ${base}.`)
        const ontoSha = git(['rev-parse', onto], dir)
        if (fork === ontoSha) { log(`${name} is on ${options.onto ? options.onto.slice(0, 7) : `top of ${base}`} already`); return }
        const wasAt = git(['rev-parse', '--short', 'HEAD'], dir)
        log(`rebasing ${name} onto ${options.onto ? `${base}'s ${ontoSha.slice(0, 7)}` : base} ${DIM}(was ${wasAt}: git reset --hard ${wasAt} puts it back)${OFF}`)
        const replayed = spawnSync('git', ['rebase', '--onto', ontoSha, fork], { cwd: dir, stdio: 'inherit', env })
        if (replayed.status !== 0) {
            if (inRebase(dir)) stoppedMidRebase(name, dir)
            fail('git rebase did not finish (above).')
        }
    }
    const rule = '─'.repeat(64)
    console.log(`\n${rule}\n  ${GREEN}REBASED${OFF}  ·  ${name}  ·  on ${git(['rev-parse', '--short', `${git(['merge-base', base, 'HEAD'], dir)}`], dir)} of ${base}\n${rule}\n`)
}

/**
 * Commit what is uncommitted in a lane: a commit of its own with the message given, or with `--amend` into the
 * lane's newest commit, keeping its message unless one is given. Every file, or only those named after `--`.
 * `--amend` with a message and nothing uncommitted rewords the newest commit.
 *
 * AMEND ONLY WHAT IS THE LANE'S. A lane with no commits of its own has the integration branch's
 * commit at its head; amending that would rewrite main's history under every other lane.
 */
const commitIn = (config, name, options) => {
    const lane = laneNamed(config, name, 'commit')
    const dir = lane.path
    if (inRebase(dir)) fail(`${name} is part-way through a rebase: resolve and continue it instead.`)
    const message = (options.message ?? '').trim()
    if (!options.amend && !message) fail('a commit needs a message: -m "what it does"')
    const own = Number(gitQuiet(['rev-list', '--count', `${config.integrationBranch}..HEAD`], dir).out || 0)
    if (options.amend && !own) fail(`${name} has no commit of its own to amend: its newest commit is ${config.integrationBranch}'s.`)
    // A new message for the newest commit and nothing else, whatever is uncommitted: git commit --amend --only.
    if (options.reword) {
        if (!own) fail(`${name} has no commit of its own to reword: its newest commit is ${config.integrationBranch}'s.`)
        if (!message) fail('a reword needs the new message: -m "what it does"')
        if ((options.paths ?? []).length) fail('a reword changes the message only: name no files')
        const reworded = spawnSync('git', ['commit', '-q', '--amend', '--only', '-m', message], { cwd: dir, stdio: 'inherit', env: { ...process.env, GIT_EDITOR: 'true' } })
        if (reworded.status !== 0) fail('git commit did not finish (above).')
        const rule = '─'.repeat(64)
        console.log(`\n${rule}\n  ${GREEN}REWORDED${OFF}  ·  ${name}  ·  ${gitQuiet(['log', '-1', '--format=%h %s'], dir).out}\n${rule}\n`)
        return
    }
    const changed = changesOf(dir, config)
    const paths = options.paths ?? []
    const stray = paths.filter((file) => !changed.some((change) => change.path === file))
    if (stray.length) fail(`not uncommitted in ${name}: ${stray.join(', ')}`)
    if (!changed.length && !options.amend) fail(`${name} has nothing uncommitted to commit.`)
    if (!changed.length && options.amend && !message) fail(`${name} has nothing uncommitted to amend with: give a new message with -m to reword its newest commit.`)
    if (paths.length) git(['add', '-A', '--', ...paths], dir)
    else if (changed.length) git(['add', '-A'], dir)
    const args = ['commit', '-q', ...(options.amend ? ['--amend', ...(message ? ['-m', message] : ['--no-edit'])] : ['-m', message]),
        ...(paths.length ? ['--', ...paths] : [])]
    const made = spawnSync('git', args, { cwd: dir, stdio: 'inherit', env: { ...process.env, GIT_EDITOR: 'true' } })
    if (made.status !== 0) fail('git commit did not finish (above).')
    const head = gitQuiet(['log', '-1', '--format=%h %s'], dir).out
    const rule = '─'.repeat(64)
    console.log(`\n${rule}\n  ${GREEN}${options.amend ? 'AMENDED' : 'COMMITTED'}${OFF}  ·  ${name}  ·  ${head}\n${rule}\n`)
}

/**
 * Take a lane's newest commit back out, keeping what it changed as uncommitted work: `git reset --soft HEAD~1`.
 *
 * ONLY THE LANE'S OWN, never a commit of the integration branch. A commit already pushed may be uncommitted
 * too: the next push then asks before replacing origin's copy, as after a rebase.
 */
const uncommit = (config, name) => {
    const lane = laneNamed(config, name, 'uncommit')
    const dir = lane.path
    if (inRebase(dir)) fail(`${name} is part-way through a rebase: resolve and continue it instead.`)
    const own = Number(gitQuiet(['rev-list', '--count', `${config.integrationBranch}..HEAD`], dir).out || 0)
    if (!own) fail(`${name} has no commit of its own to uncommit: its newest commit is ${config.integrationBranch}'s.`)
    const sha = git(['rev-parse', 'HEAD'], dir)
    const was = gitQuiet(['log', '-1', '--format=%h %s'], dir).out
    git(['reset', '-q', '--soft', 'HEAD~1'], dir)
    const rule = '─'.repeat(64)
    console.log(`\n${rule}\n  ${GREEN}UNCOMMITTED${OFF}  ·  ${name}  ·  ${was}\n${rule}\n`)
    log(`what it changed is uncommitted again ${DIM}(git reset --soft ${sha.slice(0, 12)} puts the commit back)${OFF}`)
}

/**
 * Throw away what is uncommitted in the files named, in a lane: a changed or deleted file goes back to the lane's
 * newest commit, and a new one is removed.
 *
 * THE FILES NAMED, and only files that are uncommitted: there is no "discard everything" here, and nothing
 * committed is touched. What is thrown away is gone; nothing keeps a copy.
 */
const discard = (config, name, options) => {
    // With --main, the main checkout's own: what keeps it from taking a land or a pull.
    if (options.main && name) fail('lane discard --main is about the main checkout: give no lane with it.')
    const dir = options.main ? mainRepoFrom(process.cwd()) : laneNamed(config, name, 'discard').path
    if (options.main) name = 'the main checkout'
    const paths = options.paths ?? []
    if (!paths.length) fail(`lane discard needs the files: lane discard ${options.main ? '--main' : name} -- <file>…`)
    if (inRebase(dir)) fail(`${name} is part-way through a rebase: resolve and continue it, or abort it, instead.`)
    if (fs.existsSync(path.join(path.resolve(dir, gitQuiet(['rev-parse', '--git-dir'], dir).out), 'MERGE_HEAD'))) fail(`${name} is part-way through a merge: finish or abort it first.`)
    const changed = changesOf(dir, config)
    const named = paths.map((file) => changed.find((change) => change.path === file) ?? { path: file, status: null })
    const stray = named.filter((change) => !change.status).map((change) => change.path)
    if (stray.length) fail(`not uncommitted in ${name}: ${stray.join(', ')}`)
    const fresh = named.filter((change) => change.status === '?').map((change) => change.path)
    const tracked = named.filter((change) => change.status !== '?').map((change) => change.path)
    if (tracked.length) git(['restore', '--source=HEAD', '--staged', '--worktree', '--', ...tracked], dir)
    if (fresh.length) git(['clean', '-q', '-f', '-d', '--', ...fresh], dir)
    const left = changesOf(dir, config).filter((change) => paths.includes(change.path))
    if (left.length) fail(`these are still uncommitted after the discard: ${left.map((change) => change.path).join(', ')}`)
    log(`discarded ${paths.length === 1 ? paths[0] : `${paths.length} files`} in ${name}`)
}

/**
 * Mark files resolved in a lane stopped part-way through a rebase: `git add`, once each has no conflict markers
 * left. `lane rebase <name> --continue` carries on when every file is.
 */
const resolve = (config, name, options) => {
    const lane = laneNamed(config, name, 'resolve')
    const dir = lane.path
    const paths = options.paths ?? []
    if (!paths.length) fail(`lane resolve needs the files: lane resolve ${name} -- <file>…`)
    if (!inRebase(dir)) fail(`${name} is not part-way through a rebase: there is nothing to resolve.`)
    const unmerged = conflictsIn(dir)
    const stray = paths.filter((file) => !unmerged.includes(file))
    if (stray.length) fail(`not in conflict in ${name}: ${stray.join(', ')}`)
    for (const file of paths) {
        const full = path.join(dir, file)
        if (!fs.existsSync(full)) continue   // resolved by deleting it: git add records that
        const lines = fs.readFileSync(full, 'utf8').split('\n')
        const at = lines.findIndex((line) => /^(<{7}|>{7})(\s|$)/.test(line) || /^={7}$/.test(line))
        if (at !== -1) fail(`${file} still has a conflict marker at line ${at + 1}: resolve it there first.`)
    }
    git(['add', '-A', '--', ...paths], dir)
    const left = conflictsIn(dir)
    log(`marked ${paths.join(', ')} resolved in ${name}${left.length ? `; ${left.length} still in conflict` : `: every conflict is resolved, and lane rebase ${name} --continue carries on`}`)
}

/**
 * Set a lane aside, or bring it back: a person's word that it is not being worked on now. Nothing is removed or
 * stopped; the page leaves it out of the landing order and the log, and lists it apart. Kept in the clone's own git
 * settings (branch.<branch>.lanekitAside), so nothing is committed and every lane of the clone reads it.
 */
const ASIDE = (branch) => `branch.${branch}.lanekitAside`
const aside = (config, name) => {
    const lane = laneNamed(config, name, 'aside')
    const mainRepo = mainRepoFrom(process.cwd())
    const branch = lane.branch ?? name
    if (gitQuiet(['config', '--get', ASIDE(branch)], mainRepo).ok) { log(`${name} is set aside already`); return }
    git(['config', ASIDE(branch), new Date().toISOString()], mainRepo)
    log(`set ${name} aside: out of the landing order, listed apart, nothing removed ${DIM}(lane resume ${name} brings it back)${OFF}`)
}
const resume = (config, name) => {
    const lane = laneNamed(config, name, 'resume')
    const mainRepo = mainRepoFrom(process.cwd())
    const branch = lane.branch ?? name
    if (!gitQuiet(['config', '--get', ASIDE(branch)], mainRepo).ok) fail(`${name} is not set aside.`)
    git(['config', '--unset', ASIDE(branch)], mainRepo)
    log(`${name} is back in the landing order`)
}

/**
 * Drop a lane no longer wanted: stop what serves on its port, remove its folder, and keep its branch, so that
 * `lane new <name> --existing` brings it back. The lane's own work is in its branch and nowhere else unless it was
 * pushed, which it says.
 *
 * NOT A LANE WITH WORK IN NO COMMIT. Uncommitted changes would go with the folder, so a lane with any is refused:
 * commit them, or discard them, first. Nor one part-way through a rebase, nor the lane you are standing in. The
 * branch is never deleted here; that is a step of its own, which it names.
 */
const drop = (config, name, options) => {
    const lane = laneNamed(config, name, 'drop')
    const mainRepo = mainRepoFrom(process.cwd())
    const dir = lane.path
    const branch = lane.branch ?? name
    if (isUnder(process.cwd(), dir)) fail(`${name} is the lane you are standing in.\n\n  cd ${mainRepo} first — removing it from inside takes the ground with it.`)
    if (inRebase(dir)) fail(`${name} is part-way through a rebase: lane rebase ${name} --abort (or --continue) first.`)
    const changed = changesOf(dir, config)
    if (changed.length) {
        fail(`${name} has ${changed.length} uncommitted ${changed.length === 1 ? 'change' : 'changes'}, which would go with its folder:\n\n` +
            changed.slice(0, 10).map((change) => `  ${change.status === '?' ? '??' : change.status.padStart(2)} ${change.path}`).join('\n') +
            `\n\n  Commit them, or lane discard ${name} -- <file>… them, first.`)
    }
    const own = Number(gitQuiet(['rev-list', '--count', `${config.integrationBranch}..${branch}`], mainRepo).out || 0)
    const upstream = gitQuiet(['rev-parse', '--abbrev-ref', `${branch}@{upstream}`], mainRepo)
    const unpushed = upstream.ok ? Number(gitQuiet(['rev-list', '--count', `${upstream.out}..${branch}`], mainRepo).out || 0) : own
    const where = !own ? 'it has no commits of its own'
        : !upstream.ok ? `its ${own} ${own === 1 ? 'commit is' : 'commits are'} in the branch ${branch} here and nowhere else: it was never pushed`
            : unpushed ? `${upstream.out} has some of it; ${unpushed} ${unpushed === 1 ? 'commit is' : 'commits are'} only in the branch here`
                : `${upstream.out} has all of it as well`
    const port = portOf(lane, config)
    const holders = port ? listenersOn(port) : []
    if (options.dryRun) {
        if (holders.length) log(`${name}: would stop ${holders.length} process on ${port}`)
        log(`${name}: would remove ${dir}, and keep its branch ${branch} (${where})`)
        return
    }
    for (const pid of holders) {
        try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ }
    }
    if (holders.length) log(`${name}: stopped ${holders.length} process on ${port}`)
    const removed = spawnSync('git', ['worktree', 'remove', '--force', dir], { cwd: mainRepo, encoding: 'utf8' })
    if (removed.status !== 0) fail(`could not remove ${dir}: ${(removed.stderr ?? '').trim().split('\n')[0]}`)
    if (fs.existsSync(dir)) fail(`${dir} is still there after git worktree remove; nothing else was done.`)
    gitQuiet(['config', '--unset', ASIDE(branch)], mainRepo)
    const rule = '─'.repeat(64)
    console.log(`\n${rule}\n  ${GREEN}DROPPED${OFF}  ·  ${name}  ·  folder removed, branch ${branch} kept\n${rule}\n`)
    log(`${where}`)
    log(`lane new ${name} --existing brings it back; git branch -D ${branch} deletes the branch, when you are sure`)
}

/**
 * Push a lane's branch to origin.
 *
 * A BRANCH REBASED AFTER IT WAS PUSHED is refused until asked again with
 * `--force-with-lease`, which replaces origin's copy only if nobody pushed to it since this
 * lane last fetched: the question is the person's, and the lease keeps anybody else's work.
 */
const push = (config, name, options) => {
    const lane = laneNamed(config, name, 'push')
    const dir = lane.path
    const branch = lane.branch ?? name
    refuseReview(lane, 'pushed', 'say what should change in the review (lane review), and its author pushes it')
    if (!gitQuiet(['remote'], dir).out.split('\n').includes('origin')) fail('there is no remote called origin to push to.')
    const upstream = gitQuiet(['rev-parse', '--abbrev-ref', `${branch}@{upstream}`], dir)
    if (upstream.ok) {
        const [behind, ahead] = gitQuiet(['rev-list', '--left-right', '--count', `${upstream.out}...${branch}`], dir).out.split(/\s+/).map(Number)
        if (!ahead && !behind) { log(`${branch} is pushed already: origin has what this lane has`); return }
        // Behind and nothing new: somebody pushed to it, and pushing would take their commits away.
        if (behind && !ahead) {
            fail(`${upstream.out} has ${behind} ${behind === 1 ? 'commit' : 'commits'} this lane does not, and this lane has nothing new to send.\n\n` +
                `  lane pull ${name} brings ${behind === 1 ? 'it' : 'them'} here, as a fast-forward.`)
        }
        if (behind && !options.forceWithLease) {
            fail(`${upstream.out} has ${behind} ${behind === 1 ? 'commit' : 'commits'} this lane does not: it was rebased since it was pushed.\n\n` +
                `  lane push ${name} --force-with-lease replaces them, unless somebody pushed to it since this lane last fetched.`)
        }
        // The lease protects against a push since the last fetch, and LaneKit fetches every few minutes: so what is
        // there is looked at too. A rebased lane's old commits are each the same change as one of its new ones; any
        // other is somebody's work, and is not replaced unless --force says so.
        if (behind && !options.force) {
            // Not main's own commits, either: a lane moved back along main leaves main's newer ones on origin's copy.
            const mains = [config.integrationBranch, gitQuiet(['rev-parse', '--abbrev-ref', `${config.integrationBranch}@{upstream}`], dir).out].filter(Boolean)
            const theirs = Number(gitQuiet(['rev-list', '--count', '--left-only', '--cherry-pick', `${upstream.out}...${branch}`, '--not', ...mains], dir).out || 0)
            if (theirs) {
                fail(`${upstream.out} has ${theirs} ${theirs === 1 ? 'commit' : 'commits'} that ${theirs === 1 ? 'is' : 'are'} not this lane's, rebased or not: somebody pushed to it.\n\n` +
                    `  Bring ${theirs === 1 ? 'it' : 'them'} in first (git pull --rebase, in the lane), or add --force to replace ${theirs === 1 ? 'it' : 'them'} anyway.`)
            }
        }
    }
    const args = ['push', ...(options.forceWithLease ? ['--force-with-lease'] : []), ...(upstream.ok ? [] : ['-u']), 'origin', branch]
    log(`git ${args.join(' ')}`)
    const pushed = spawnSync('git', args, { cwd: dir, stdio: 'inherit' })
    if (pushed.status !== 0) fail('origin refused the push (above).')
    const rule = '─'.repeat(64)
    console.log(`\n${rule}\n  ${GREEN}PUSHED${OFF}  ·  ${name}  ·  origin/${branch} at ${git(['rev-parse', '--short', 'HEAD'], dir)}\n${rule}\n`)
}

/**
 * Push the integration branch to where it is pushed, from the main checkout: what lanes have landed, sent on.
 *
 * ONLY WHERE THE REPOSITORY TAKES IT. On GitHub its rules for the branch are read first (lib/github.mjs,
 * pushRuleOf): one that takes its changes by pull request, that only some may update, or that takes no merge
 * commit is refused here, with why, and never tried. Where GitHub cannot say (another host, gh missing or signed
 * out, a protection only an admin may read) the push is tried, and the remote's own refusal is shown as it said it.
 *
 * NEVER FORCED. A main behind its upstream is refused (lane pull first), and one that has diverged needs a person.
 */
const pushMain = async (config) => {
    const mainRepo = mainRepoFrom(process.cwd())
    const base = config.integrationBranch
    const target = pushTargetOf(mainRepo, base)
    if (!target) fail(`${base} has no upstream to push to: git push -u <remote> ${base}, by hand, gives it one.`)
    const upstream = gitQuiet(['rev-parse', '--abbrev-ref', `${base}@{upstream}`], mainRepo).out
    const [behind, ahead] = gitQuiet(['rev-list', '--left-right', '--count', `${upstream}...${base}`], mainRepo).out.split(/\s+/).map(Number)
    if (!ahead && !behind) { log(`${upstream} has everything ${base} has, as of the last fetch`); return }
    if (ahead && behind) fail(`${base} and ${upstream} have diverged: ${ahead} here, ${behind} there. That needs a person, not a push.`)
    if (behind) fail(`${upstream} has ${behind} ${behind === 1 ? 'commit' : 'commits'} ${base} does not: lane pull first.`)
    if (target.github) {
        const said = await pushRuleFrom(ghApiNow(target.github), base)
        if (said.allowed === false) fail(`${said.why}, so it is not pushed to straight from here. A lane reaches it by pull request: lane push <name>, then lane pr <name>.`)
        if (said.why) log(said.why)
    }
    const args = ['push', target.remote, `${base}:${target.merge}`]
    log(`git ${args.join(' ')}`)
    const pushed = spawnSync('git', args, { cwd: mainRepo, stdio: 'inherit' })
    if (pushed.status !== 0) fail(`${target.remote} refused the push (above).`)
    const rule = '─'.repeat(64)
    console.log(`\n${rule}\n  ${GREEN}PUSHED${OFF}  ·  ${base}  ·  ${upstream} at ${git(['rev-parse', '--short', base], mainRepo)}, ${ahead} ${ahead === 1 ? 'commit' : 'commits'}\n${rule}\n`)
}

/**
 * A lane's pull request, through `gh`: opened from its commits' own words (as a draft with `--draft`), with reviewers
 * asked for (`--reviewer alice,org/team`, on a new one or one open already), or a draft made ready for review
 * (`--ready`). `--push` pushes the lane first where origin lacks some of it, never forced: the press that opens a pull
 * request need not be a press of Push before it.
 */
const REVIEWER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\/[A-Za-z0-9._-]{1,100})?$/
const pr = (config, name, options = {}) => {
    const lane = laneNamed(config, name, 'pr')
    refuseReview(lane, 'given a pull request of its own', 'it is one already: lane review says what you make of it')
    const dir = lane.path
    const branch = lane.branch ?? name
    const reviewers = options.reviewers ?? []
    const odd = reviewers.find((reviewer) => !REVIEWER.test(reviewer))
    if (odd) fail(`"${odd}" is not a GitHub login, or an org/team.`)
    const gh = (args, stdio = 'pipe') => spawnSync('gh', args, { cwd: dir, encoding: 'utf8', stdio: stdio === 'pipe' ? ['ignore', 'pipe', 'pipe'] : 'inherit', env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } })
    const version = gh(['--version'])
    if (version.error) fail('gh is not installed here, and a pull request is made through it.')
    const existing = gh(['pr', 'view', branch, '--json', 'url,state,isDraft'])
    let open = null
    try { open = existing.status === 0 ? JSON.parse(existing.stdout) : null } catch { open = null }
    if (open?.state !== 'OPEN') open = null
    if (open) {
        if (!reviewers.length && !options.ready) { log(`${branch} has an open pull request already: ${open.url}`); return }
        if (options.ready && open.isDraft) {
            log(`gh pr ready ${branch}`)
            if (gh(['pr', 'ready', branch], 'inherit').status !== 0) fail('gh did not mark it ready for review (above).')
        } else if (options.ready) {
            log(`${open.url} is ready for review already`)
        }
        if (reviewers.length) {
            log(`gh pr edit ${branch} --add-reviewer ${reviewers.join(',')}`)
            if (gh(['pr', 'edit', branch, '--add-reviewer', reviewers.join(',')], 'inherit').status !== 0) fail('gh did not ask for the review (above).')
        }
        return
    }
    if (options.ready) fail(`${branch} has no open pull request to make ready: lane pr ${name} opens one.`)
    if (options.push) push(config, name, {})
    const upstream = gitQuiet(['rev-parse', '--abbrev-ref', `${branch}@{upstream}`], dir)
    if (!upstream.ok) fail(`${branch} is not pushed yet: lane push ${name} first.`)
    const ahead = gitQuiet(['rev-list', '--count', `${upstream.out}..${branch}`], dir).out
    if (ahead !== '0') fail(`${branch} has ${ahead} ${ahead === '1' ? 'commit' : 'commits'} origin does not: lane push ${name} first.`)
    const args = ['pr', 'create', '--base', config.integrationBranch, '--head', branch, '--fill',
        ...(options.draft ? ['--draft'] : []), ...reviewers.flatMap((reviewer) => ['--reviewer', reviewer])]
    log(`gh ${args.join(' ')}`)
    const made = gh(args, 'inherit')
    if (made.status !== 0) fail('gh did not make the pull request (above). gh auth status says whether it is signed in.')
}

/**
 * Merge a lane's pull request on GitHub, through gh, then bring main here up to it: how a lane lands where main takes
 * its changes by pull request, which lane land (a merge here) cannot do, since such a main is never pushed to.
 *
 * ONLY WHAT GITHUB WOULD MERGE, AT THIS LANE'S COMMIT. The pull request must be open, out of draft, not waiting on its
 * review, and at the commit the lane is at: gh is told that commit (--match-head-commit), so a push made since nobody
 * looked is not merged unseen. Whatever else GitHub holds it to (its checks, a merge queue) is gh's to say, word for
 * word, and never stepped past here: no --admin.
 *
 * A MERGE COMMIT WHERE THE REPOSITORY ALLOWS ONE, as lane land makes: the lane's commits are then main's, and the lane
 * reads as landed, to sweep, once main here has them. A squash or a rebase otherwise, and then it reads as merged on
 * GitHub, to drop.
 */
const merge = (config, name) => {
    const lane = laneNamed(config, name, 'merge')
    const dir = lane.path
    const branch = lane.branch ?? name
    const base = config.integrationBranch
    const gh = (args, stdio = 'pipe') => spawnSync('gh', args, { cwd: dir, encoding: 'utf8', stdio: stdio === 'pipe' ? ['ignore', 'pipe', 'pipe'] : 'inherit', env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } })
    if (gh(['--version']).error) fail('gh is not installed here, and a pull request is merged through it.')
    const json = (args) => { const asked = gh(args); try { return asked.status === 0 ? JSON.parse(asked.stdout) : null } catch { return null } }
    const pr = json(['pr', 'view', branch, '--json', 'number,state,isDraft,headRefOid,mergeStateStatus,reviewDecision,url'])
    if (!pr || pr.state !== 'OPEN') fail(`${branch} has no open pull request: lane pr ${name} opens one.`)
    if (pr.isDraft) fail(`#${pr.number} is a draft: lane pr ${name} --ready takes it out of draft, for its review.`)
    const head = git(['rev-parse', 'HEAD'], dir)
    if (pr.headRefOid && pr.headRefOid !== head) {
        fail(`#${pr.number} is at ${pr.headRefOid.slice(0, 7)}, and ${name} at ${head.slice(0, 7)}: lane push ${name} first, so what is merged is what is here.`)
    }
    if (pr.reviewDecision === 'CHANGES_REQUESTED') fail(`#${pr.number} has changes requested of it: ${pr.url}`)
    if (pr.reviewDecision === 'REVIEW_REQUIRED') fail(`#${pr.number} waits for its review: ${pr.url}`)
    if (pr.mergeStateStatus === 'DIRTY') fail(`#${pr.number} conflicts with ${base}: lane rebase ${name}, then lane push ${name} --force-with-lease.`)
    if (pr.mergeStateStatus === 'BEHIND') fail(`#${pr.number} is behind ${base}, which wants it up to date first: lane rebase ${name}, then lane push ${name} --force-with-lease.`)
    const allowed = json(['repo', 'view', '--json', 'mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed']) ?? {}
    const method = allowed.mergeCommitAllowed !== false ? '--merge' : allowed.squashMergeAllowed ? '--squash' : allowed.rebaseMergeAllowed ? '--rebase' : '--merge'
    const args = ['pr', 'merge', String(pr.number), method, '--match-head-commit', head]
    log(`gh ${args.join(' ')}`)
    if (gh(args, 'inherit').status !== 0) fail('GitHub did not merge it (above).')

    // Main here, brought up to it: fetched, and fast-forwarded where the main checkout is on it, clean, and not ahead.
    const mainRepo = mainRepoFrom(process.cwd())
    const target = pushTargetOf(mainRepo, base)
    const remote = target?.remote ?? 'origin'
    log(`git fetch ${remote}`)
    spawnSync('git', ['fetch', '--quiet', remote], { cwd: mainRepo, stdio: 'inherit' })
    const upstream = gitQuiet(['rev-parse', '--abbrev-ref', `${base}@{upstream}`], mainRepo)
    const onBase = gitQuiet(['rev-parse', '--abbrev-ref', 'HEAD'], mainRepo).out === base
    const [behind, ahead] = upstream.ok ? gitQuiet(['rev-list', '--left-right', '--count', `${upstream.out}...${base}`], mainRepo).out.split(/\s+/).map(Number) : [0, 0]
    let brought = false
    if (upstream.ok && onBase && !ahead && behind && !dirtIn(mainRepo, config).length) {
        brought = spawnSync('git', ['merge', '--ff-only', '--quiet', upstream.out], { cwd: mainRepo, stdio: 'inherit' }).status === 0
    }
    if (!brought) log(`${base} here is not at GitHub's yet: lane pull brings it, once the main checkout is on ${base} and clean`)
    const how = { '--merge': 'by a merge commit', '--squash': 'squashed', '--rebase': 'rebased' }[method]
    const rule = '─'.repeat(64)
    console.log(`\n${rule}\n  ${GREEN}MERGED${OFF}  ·  ${name}  ·  #${pr.number} into ${base} on GitHub, ${how}${brought ? `; ${base} here is at it` : ''}\n${rule}\n`)
    if (method !== '--merge') log(`squashed or rebased, its commits are not ${base}'s own: lane drop ${name} clears it away, keeping its branch`)
}

/**
 * Fetch where a branch is pushed, first, so a pull brings what is there now and not what was there at the last fetch.
 * A fetch that fails (no network, no key) is said, and the pull goes on with what the last one brought.
 */
const fetchFor = (cwd, branch) => {
    const remote = gitQuiet(['config', '--get', `branch.${branch}.remote`], cwd).out
    if (!remote || remote === '.') return
    log(`git fetch ${remote}`)
    const fetched = spawnSync('git', ['fetch', '--quiet', remote], {
        cwd, encoding: 'utf8', stdio: ['ignore', 'inherit', 'pipe'],
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes' }
    })
    if (fetched.status !== 0) log(`${YELLOW}could not fetch ${remote}${OFF} — ${(fetched.stderr ?? '').trim().split('\n').pop()}; pulling what the last fetch brought`)
}

/** The pull request a lane reviews (lane new --pr), from the clone's own settings; null for a lane of one's own. */
const reviewOf = (dir, branch) => gitQuiet(['config', '--get', `branch.${branch}.lanekitReview`], dir).out || null
/** A review lane is somebody else's work: what a lane of one's own does with its branch is refused, and why said. */
const refuseReview = (lane, what, instead) => {
    const number = reviewOf(lane.path, lane.branch ?? lane.name)
    if (number) fail(`${lane.name} is a review of #${number}, somebody else's work, so it is not ${what}: ${instead}.`)
}

/**
 * A review lane brought up to what its author has pushed: their branch, where the pull request is from this repository,
 * else GitHub's copy of its head (refs/pull/<n>/head), which a fork's has too. A fast-forward where it can be; and
 * where the lane is ahead as well, only if all it has is the gate's rebase of the same commits onto main, which is put
 * aside for the author's newest. Commits of the reviewer's own are never put aside.
 */
const refreshReview = (config, lane, number) => {
    const dir = lane.path
    const name = lane.name
    const branch = lane.branch ?? name
    const base = config.integrationBranch
    let target
    if (gitQuiet(['rev-parse', '--abbrev-ref', `${branch}@{upstream}`], dir).ok) {
        fetchFor(dir, branch)
        target = gitQuiet(['rev-parse', '--abbrev-ref', `${branch}@{upstream}`], dir).out
    } else {
        const remote = pushTargetOf(mainRepoFrom(process.cwd()), base)?.remote ?? 'origin'
        log(`git fetch ${remote} refs/pull/${number}/head`)
        const fetched = spawnSync('git', ['fetch', '--quiet', remote, `refs/pull/${number}/head`], {
            cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes' }
        })
        if (fetched.status !== 0) fail(`could not fetch #${number}: ${(fetched.stderr ?? '').trim().split('\n').pop()}`)
        target = git(['rev-parse', 'FETCH_HEAD'], dir)
    }
    const [behind, ahead] = gitQuiet(['rev-list', '--left-right', '--count', `${target}...HEAD`], dir).out.split(/\s+/).map(Number)
    if (!behind) { log(`#${number} has nothing new for ${name}`); return }
    const was = git(['rev-parse', '--short', 'HEAD'], dir)
    if (!ahead) {
        const merged = spawnSync('git', ['merge', '--ff-only', target], { cwd: dir, stdio: 'inherit' })
        if (merged.status !== 0) fail('git merge --ff-only did not finish (above): an uncommitted change in a file it brings stops it.')
    } else {
        const own = Number(gitQuiet(['rev-list', '--count', '--left-only', '--cherry-pick', `HEAD...${target}`, '--not', base], dir).out || 0)
        if (own) {
            fail(`${name} has ${own} ${own === 1 ? 'commit' : 'commits'} of your own on #${number}, which a pull would lose.\n\n` +
                '  Say them in the review instead (lane review), or keep them on a lane of your own, then pull again.')
        }
        const dirt = dirtIn(dir, config)
        if (dirt.length) fail(`${name} has uncommitted changes, which a pull would lose:\n\n${dirt.map((line) => `  ${line}`).join('\n')}`)
        git(['reset', '-q', '--hard', target], dir)
        log(`what verifying rebased onto ${base} is put aside for what #${number}'s author pushed`)
    }
    const rule = '─'.repeat(64)
    console.log(`\n${rule}\n  ${GREEN}PULLED${OFF}  ·  ${name}  ·  ${was} -> ${git(['rev-parse', '--short', 'HEAD'], dir)}, #${number} as its author pushed it\n${rule}\n`)
}

/**
 * Say what you make of the pull request a review lane holds, on GitHub, through gh: --approve, --request-changes with
 * what should change, or --comment, each with -m for its words. The review is yours; LaneKit only carries it.
 */
const reviewLane = (config, name, options) => {
    const lane = laneNamed(config, name, 'review')
    const number = reviewOf(lane.path, lane.branch ?? name)
    if (!number) fail(`${name} is not a review lane: lane new --pr <number> makes one of a pull request.`)
    const verdict = options.approve ? 'approve' : options.requestChanges ? 'request-changes' : options.comment ? 'comment' : null
    if (!verdict) fail('lane review needs what you make of it: --approve, --request-changes -m "what should change", or --comment -m "…"')
    const body = (options.message ?? '').trim()
    if (verdict !== 'approve' && !body) fail(`--${verdict} needs its words: -m "…"`)
    const gh = ghIn(lane.path)
    if (gh(['--version']).error) fail('gh is not installed here, and a review is given through it.')
    log(`gh pr review ${number} --${verdict}`)
    const said = gh(['pr', 'review', number, `--${verdict}`, ...(body ? ['--body', body] : [])], 'inherit')
    if (said.status !== 0) fail('GitHub did not take the review (above).')
    const done = { approve: 'approved', 'request-changes': 'changes requested', comment: 'commented on' }[verdict]
    const rule = '─'.repeat(64)
    console.log(`\n${rule}\n  ${GREEN}REVIEWED${OFF}  ·  ${name}  ·  #${number} ${done}\n${rule}\n`)
}

/**
 * Fast-forward a lane's branch to its copy on origin: what somebody else pushed to it (a colleague, GitHub's Update
 * branch, a suggestion committed from a review). Only a fast-forward: a lane that has commits of its own origin lacks
 * as well needs a person, and an uncommitted change in a file it would bring stops it, as git stops it.
 */
const pullLane = (config, name) => {
    const lane = laneNamed(config, name, 'pull')
    const dir = lane.path
    const branch = lane.branch ?? name
    if (inRebase(dir)) fail(`${name} is part-way through a rebase: finish or abort it first.`)
    const reviewing = reviewOf(dir, branch)
    if (reviewing) return refreshReview(config, lane, reviewing)
    if (!gitQuiet(['rev-parse', '--abbrev-ref', `${branch}@{upstream}`], dir).ok) fail(`${branch} is not pushed, so origin has nothing of it to pull.`)
    fetchFor(dir, branch)
    const upstream = gitQuiet(['rev-parse', '--abbrev-ref', `${branch}@{upstream}`], dir).out
    const [behind, ahead] = gitQuiet(['rev-list', '--left-right', '--count', `${upstream}...${branch}`], dir).out.split(/\s+/).map(Number)
    if (!behind) { log(`${branch} has everything ${upstream} has`); return }
    if (ahead) {
        fail(`${name} and ${upstream} have diverged: ${ahead} here, ${behind} there. That needs a person, not a fast-forward:\n` +
            '  git pull --rebase, in the lane, replays this lane\'s commits on theirs.')
    }
    const was = git(['rev-parse', '--short', 'HEAD'], dir)
    const merged = spawnSync('git', ['merge', '--ff-only', upstream], { cwd: dir, stdio: 'inherit' })
    if (merged.status !== 0) fail('git merge --ff-only did not finish (above): an uncommitted change in a file it brings stops it.')
    const rule = '─'.repeat(64)
    console.log(`\n${rule}\n  ${GREEN}PULLED${OFF}  ·  ${name}  ·  ${was} -> ${git(['rev-parse', '--short', 'HEAD'], dir)}, ${behind} ${behind === 1 ? 'commit' : 'commits'}\n${rule}\n`)
}

/**
 * Fast-forward the integration branch in the main checkout to what origin has, fetched first. Only a fast-forward: a
 * main that has diverged from origin needs a person. With a lane's name, that lane instead (pullLane).
 */
const pull = (config, name) => {
    if (name) return pullLane(config, name)
    const mainRepo = mainRepoFrom(process.cwd())
    const base = config.integrationBranch
    const current = gitQuiet(['rev-parse', '--abbrev-ref', 'HEAD'], mainRepo).out
    if (current !== base) fail(`${mainRepo} is on "${current}", not ${base}: a pull brings ${base}.`)
    const dirt = dirtIn(mainRepo, config)
    if (dirt.length) {
        fail(`${base} has uncommitted changes.\n\n${dirt.map((line) => `  ${line}`).join('\n')}\n\n` +
            '  Move them into a lane of their own (lane new <name> --carry), commit, or stash them first.')
    }
    const upstream = gitQuiet(['rev-parse', '--abbrev-ref', `${base}@{upstream}`], mainRepo)
    if (!upstream.ok) fail(`${base} has no upstream to pull from.`)
    fetchFor(mainRepo, base)
    const [behind, ahead] = gitQuiet(['rev-list', '--left-right', '--count', `${upstream.out}...${base}`], mainRepo).out.split(/\s+/).map(Number)
    if (!behind) { log(`${base} has everything ${upstream.out} has`); return }
    if (ahead) fail(`${base} and ${upstream.out} have diverged: ${ahead} here, ${behind} there. That needs a person, not a fast-forward.`)
    const was = git(['rev-parse', '--short', 'HEAD'], mainRepo)
    const merged = spawnSync('git', ['merge', '--ff-only', upstream.out], { cwd: mainRepo, stdio: 'inherit' })
    if (merged.status !== 0) fail('git merge --ff-only did not finish (above).')
    const rule = '─'.repeat(64)
    console.log(`\n${rule}\n  ${GREEN}PULLED${OFF}  ·  ${base}  ·  ${was} -> ${git(['rev-parse', '--short', 'HEAD'], mainRepo)}, ${behind} ${behind === 1 ? 'commit' : 'commits'}\n${rule}\n`)
}

// ---------------------------------------------------------------------------

const COMMANDS = { new: create, list, sweep, queue, turns: turnsCommand, land, nightly, rebase, push, pr, merge, pull, commit: commitIn, uncommit, discard, resolve, aside, resume, drop, review: reviewLane }

const main = () => {
    const argv = process.argv.slice(2)
    const command = argv[0]
    // The page reads every repository it is pointed at, each with its own config, so it
    // is started before this one's is looked for: /work above the checkouts has none.
    if (command === 'web') return import('./web.mjs').then((web) => web.main(argv.slice(1)))
    // An agent's hook saying what it is doing: it needs no config, and never fails the agent.
    if (command === 'report') return import('../lib/agents.mjs').then((agents) => agents.reportMain(argv.slice(1)))
    // A repository's first lanes: run where there is no config yet, so before one is looked for. They are
    // bin/init.mjs and bin/adopt.mjs, whole, with what was typed after them: one `lane` on the PATH does all of it.
    if (command === 'init' || command === 'adopt') {
        const ran = spawnSync(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', `${command}.mjs`), ...argv.slice(1)], { stdio: 'inherit' })
        process.exit(ran.status ?? 1)
    }
    if (!command || !(command in COMMANDS)) {
        console.error(`\n  usage: lane <init|adopt|new|list|sweep|queue|turns|land|nightly|rebase|push|pr|merge|pull|commit|uncommit|discard|resolve|aside|resume|drop|review|web> [name] [--base <ref>] [--carry [--from <lane>] [--after <commit>]] [--pr <number>] [--approve|--request-changes|--comment] [--install|--uninstall [--yes]] [--existing] [--no-provision] [--no-seed] [--no-sweep] [--force] [--dry-run] [--continue|--abort] [--onto <commit>] [--force-with-lease] [--main] [--draft] [--ready] [--push] [--reviewer <login,…>] [-m <message>] [--amend|--reword] [-- <file>…]\n`)
        process.exit(2)
    }

    const options = {
        base: argv.includes('--base') ? argv[argv.indexOf('--base') + 1] : undefined,
        provision: !argv.includes('--no-provision'),
        install: argv.includes('--install'),
        // lane nightly --uninstall: its schedule taken away (--install, above, writes it).
        uninstall: argv.includes('--uninstall'),
        // lane nightly --install / --uninstall without the question: the person has said yes already.
        yes: argv.includes('--yes'),
        existing: argv.includes('--existing'),
        seed: !argv.includes('--no-seed'),
        dryRun: argv.includes('--dry-run'),
        sweep: !argv.includes('--no-sweep'),
        force: argv.includes('--force'),
        continue: argv.includes('--continue'),
        abort: argv.includes('--abort'),
        forceWithLease: argv.includes('--force-with-lease'),
        main: argv.includes('--main'),
        draft: argv.includes('--draft'),
        ready: argv.includes('--ready'),
        push: argv.includes('--push'),
        reviewers: argv.includes('--reviewer') ? String(argv[argv.indexOf('--reviewer') + 1] ?? '').split(',').map((one) => one.trim()).filter(Boolean) : [],
        onto: argv.includes('--onto') ? argv[argv.indexOf('--onto') + 1] : undefined,
        // lane new --carry: work begun in the main checkout, or in a lane (--from), and its commits after one (--after).
        carry: argv.includes('--carry'),
        // lane new --pr <n>: a pull request to review, in a lane of its own; lane review says what you make of it.
        pr: argv.includes('--pr') ? argv[argv.indexOf('--pr') + 1] : undefined,
        approve: argv.includes('--approve'),
        requestChanges: argv.includes('--request-changes'),
        comment: argv.includes('--comment'),
        from: argv.includes('--from') ? argv[argv.indexOf('--from') + 1] : undefined,
        after: argv.includes('--after') ? argv[argv.indexOf('--after') + 1] : undefined,
        amend: argv.includes('--amend'),
        reword: argv.includes('--reword'),
        message: argv.includes('-m') ? argv[argv.indexOf('-m') + 1] : undefined,
        // The files a commit, a discard or a resolve is about: everything after `--`.
        paths: argv.includes('--') ? argv.slice(argv.indexOf('--') + 1) : []
    }
    // What follows a flag that takes a value is the value, not a name; what follows `--` is a file.
    const valued = new Set(['--base', '--onto', '-m', '--reviewer', '--from', '--after', '--pr'])
    const flags = argv.includes('--') ? argv.slice(1, argv.indexOf('--')) : argv.slice(1)
    const positional = flags.filter((arg, i, all) => !arg.startsWith('-') && !valued.has(all[i - 1]))
    const name = positional[0] !== options.base ? positional[0] : positional[1]

    let config
    try {
        config = configFor(process.cwd())
    } catch (error) {
        fail(error.message)
    }

    // A review lane is named for its pull request unless a name is given.
    if (command === 'new' && !name && options.pr) return create(config, `review-${options.pr}`, options)
    if (command === 'new' && !name) fail('lane new needs a name.')
    if (command === 'new' && options.carry && options.dryRun) fail('lane new --carry --dry-run is not offered: carrying moves work, and cannot be looked at without being done.')
    if (command === 'new' && options.carry) return carry(config, name, options)
    if (command === 'new' && (options.from || options.after)) fail('--from and --after go with --carry: lane new <name> --carry --from <lane>.')
    if (command === 'new') return create(config, name, options)
    if (command === 'list') return list(config)
    if (command === 'queue') return process.exit(queue(config, name))
    if (command === 'turns') return process.exit(turnsCommand(config, positional[0], positional[1]))
    if (command === 'land') return land(config, name, options)
    if (command === 'nightly') return nightly(config, options)
    if (command === 'rebase') return rebase(config, name, options)
    if (command === 'push' && options.main) {
        if (name) fail('lane push --main pushes the integration branch: give no lane with it.')
        return pushMain(config)
    }
    if (command === 'push') return push(config, name, options)
    if (command === 'pr') return pr(config, name, options)
    if (command === 'merge') return merge(config, name)
    if (command === 'pull') return pull(config, name)
    if (command === 'commit') return commitIn(config, name, options)
    if (command === 'uncommit') return uncommit(config, name, options)
    if (command === 'discard') return discard(config, name, options)
    if (command === 'resolve') return resolve(config, name, options)
    if (command === 'aside') return aside(config, name, options)
    if (command === 'resume') return resume(config, name, options)
    if (command === 'drop') return drop(config, name, options)
    if (command === 'review') return reviewLane(config, name, options)
    return sweep(config, name, options)
}

main()
