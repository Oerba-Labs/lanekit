#!/usr/bin/env node
/**
 * Run a project's full suite on main, in a scratch copy, and record it in the main checkout (lib/full.mjs).
 *
 *     node <lanekit>/dev/full.mjs [--sha <commit>] [--why nightly|weekly|after-land] [--scheduled] [--landed <lane>] [--wait] [--force] [--log <file>]
 *
 * WHO RUNS THIS. `lane nightly`, typed or started by its LaunchAgent or crontab line at `gate.full.at`; and `lane land`,
 * for a project whose full suite runs after-land, detached, once the land has merged (`--why after-land`). An after-land
 * run tests main's newest commit, and runs once more when main moved while it ran; a run already under way is left to
 * do that, and this one ends (lib/full.mjs, followMain; the owner, 26 Oct). `lane nightly` in such a project follows main
 * the same way once its own run ends. `--wait` waits for a run under way instead of leaving it be. A person types
 * `lane nightly`; this file is what it and the schedule run.
 *
 * A RUN THE MACHINE SLEPT THROUGH IS VOID (lib/sleep.mjs): the sleep count rose while it ran and it failed, so its failures
 * say nothing of main (a laptop on battery counts a night's sleep as test time). A nightly run that is void is made once
 * more at once, two attempts in all (FULL_ATTEMPTS; LANEKIT_FULL_ATTEMPTS overrides it); if the second is void too it
 * ends there, saying so, and `lanes` shows the void run and, a day and a half on, FULL SUITE OVERDUE. An after-land run
 * has the same bound: followMain settles a commit on a verdict, or on that many void runs of it. While it runs on a Mac the machine is held awake (caffeinate).
 *
 * `--scheduled` IS THE SCHEDULE'S OWN, for a weekly full suite or one with `again`: it runs only when the period's run has
 * not counted and it is within an hour after `at` or `again` (lib/full.mjs, scheduledTurnOf), and otherwise says why in
 * the log and exits 0; with `again`, a void run is left to the next of those times rather than made again at once.
 *
 * Run from anywhere in the repository, a lane included: the main checkout is found from it, and its config is read.
 * It exits 0 when the suite passed, or there was nothing to run (main's commit passed already, or another run holds the
 * scratch copy); 1 when it failed or could not start; 3 when the last run was void (the machine slept through it).
 */

import path from 'node:path'

import { loadConfig } from '../lib/config.mjs'
import { followMain, fullOf, fullResultLines, FULL_ATTEMPTS, runFullOnMain, scheduledTurnOf } from '../lib/full.mjs'
import { mainRepoFrom } from '../lib/lanes.mjs'
import { listRuns } from '../lib/runs.mjs'

const DIM = '\x1b[2m'
const RED = '\x1b[31m'
const GREEN = '\x1b[32m'
const YELLOW = '\x1b[33m'
const OFF = '\x1b[0m'

const started = Date.now()
const elapsed = () => `${Math.round((Date.now() - started) / 1000)}s`
const log = (message) => console.log(`${DIM}[full ${elapsed().padStart(4)}]${OFF} ${message}`)

const argv = process.argv.slice(2)
const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined)
const why = flag('--why') ?? 'nightly'
if (!['nightly', 'weekly', 'after-land'].includes(why)) {
    console.error(`\n${RED}  --why is nightly, weekly or after-land, not "${why}"${OFF}\n`)
    process.exit(2)
}

let mainRepo
let config
try {
    mainRepo = mainRepoFrom(process.cwd())
    config = loadConfig(mainRepo)
} catch (error) {
    console.error(`\n${RED}  ${error.message.split('\n')[0]}${OFF}\n`)
    process.exit(1)
}
const base = config.integrationBranch

// A log file is read later, by somebody who was not there: each run in it begins with when, why and where.
if (flag('--log')) console.log(`\n── ${new Date().toISOString()}  ${why}${flag('--landed') ? ` of ${flag('--landed')}` : ''}  ${mainRepo}`)

const banner = (word, colour, detail) => {
    const rule = '─'.repeat(68)
    console.log(`\n${rule}\n  ${colour}${word}${OFF}  ·  ${detail}\n${rule}\n`)
}

/** A run's banner, as it ends: passed, void (the machine slept), or failed and what to do. */
const said = (record) => {
    const [first, ...rest] = fullResultLines(record, base)
    for (const line of rest) console.log(line)
    if (record.result === 'passed') return banner('FULL SUITE PASSED', GREEN, `${first}  ·  ${elapsed()}`)
    if (record.result === 'void') {
        banner('FULL SUITE VOID', YELLOW, `${first}  ·  ${elapsed()}`)
        console.log(`  The machine slept through it, so its failures are no verdict on ${base}, and lanes does not call it red.${record.why === 'nightly' || record.why === 'weekly' ? '' : ' lane nightly runs it again.'}\n`)
        return
    }
    banner('FULL SUITE FAILED', RED, `${first}  ·  ${elapsed()}`)
    console.log(`  Nothing was changed: ${base} is as it was${record.why === 'after-land' ? `, ${landedSaid(record)} and all` : ''}. Fix it in a lane; lane nightly runs it again.\n`)
}
const landedSaid = (record) => {
    const names = [...(record.coalesced ?? []), record.landed].filter(Boolean)
    return names.length ? `${names.join(' and ')} landed` : 'the land'
}
const VOID_EXIT = 3
const exitWith = (record) => process.exit(!record || record.result === 'passed' ? 0 : record.result === 'void' ? VOID_EXIT : 1)
const followsMain = fullOf(config)?.when === 'after-land'
const following = () => followMain({
    mainRepo, config, landed: flag('--landed') ?? null, landedSha: flag('--sha') ?? null,
    logFile: flag('--log') ? path.resolve(flag('--log')) : null, log, ended: said
})
const busySaid = (busy, what) => log(`${YELLOW}a full run is under way already${busy ? ` (process ${busy.pid}, on ${String(busy.sha).slice(0, 10)}, ${busy.why})` : ''}: ${what}${OFF}`)

// After a land: main's newest commit, and again while main moves on; a run under way is left to do that.
if (why === 'after-land' && !argv.includes('--wait')) {
    const followed = await following()
    if (followed.refused) {
        console.error(`\n${RED}  ${followed.refused}${OFF}\n`)
        process.exit(1)
    }
    if (followed.busy) busySaid(followed.busy, `it runs ${base}'s newest commit when it ends, and this land's with it`)
    else if (!followed.records.length) log(`${base}'s newest commit has had its full run already: nothing to run`)
    exitWith(followed.records.at(-1))
}

// Started by a schedule that asks (weekly, or with `again`): only when the period's run has not counted, and only near
// one of its times, so a job launchd starts late on waking does not take the machine in somebody's working morning.
const full = fullOf(config)
const scheduled = argv.includes('--scheduled')
if (scheduled && full && (full.when === 'nightly' || full.when === 'weekly')) {
    const turn = scheduledTurnOf({ full, runs: listRuns(mainRepo), config, mainRepo })
    if (!turn.go) {
        log(`not run: ${turn.why}`)
        process.exit(0)
    }
}

const once = () => runFullOnMain({
    mainRepo, config, why,
    sha: flag('--sha'),
    landed: flag('--landed') ?? null,
    force: argv.includes('--force'),
    wait: argv.includes('--wait'),
    logFile: flag('--log') ? path.resolve(flag('--log')) : null,
    log
})

let done = await once()
// A nightly run the machine slept through is made again, within FULL_ATTEMPTS: the sleep was the machine's, not main's.
// One the schedule started with an `again` is left to that time instead: made at once, it would run when the machine
// woke, which is somebody's morning.
for (let attempt = 1; (why === 'nightly' || why === 'weekly') && done.record?.result === 'void'; attempt++) {
    if (scheduled && full?.again) {
        log(`${YELLOW}the machine slept through it: it is made again within an hour after ${full.again}, or after ${full.at}, whichever comes first with the machine awake${OFF}`)
        break
    }
    if (attempt >= FULL_ATTEMPTS) {
        log(`${YELLOW}void on ${attempt === 1 ? 'its one attempt' : `all ${attempt} attempts`}: the machine slept through ${attempt === 1 ? 'it' : 'each'}, so it is not run again tonight${OFF}`)
        break
    }
    said(done.record)
    log(`${YELLOW}the machine slept through that run: running it again (attempt ${attempt + 1} of ${FULL_ATTEMPTS})${OFF}`)
    done = await once()
}

if (done.refused) {
    console.error(`\n${RED}  ${done.refused}${OFF}\n`)
    process.exit(1)
}
if (done.skipped) {
    log(`${base} at ${done.skipped.sha.slice(0, 10)} passed ${done.skipped.label} already (${done.skipped.startedAt}): not run again; --force runs it anyway`)
    process.exit(0)
}
if (done.busy) {
    busySaid(done.busy, 'not starting another')
    process.exit(0)
}

const { record } = done
said(record)
// In a project whose full suite runs after each land, a land made while this ran left its commit to this run: followed.
if (followsMain) {
    const followed = await following()
    exitWith(followed.records.at(-1) ?? record)
}
exitWith(record)
