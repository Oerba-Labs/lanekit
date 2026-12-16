/**
 * A green on a commit older than the integration branch's newest (`gate.greenOnNewest` in lane.config.json; lib/queue.mjs),
 * asked of scratch repositories. Two lanes touching different files are both verified; one lands. With the setting on, the
 * other's green no longer counts: `lane queue` says "gate now" and why, `lane queue <name>` and `lane land` refuse it with
 * the `newest` blocker (which --force does not waive), the state says so for the page, and verifying it again (which
 * rebases first) makes it land. With the setting left out, it lands on its old green as before. And the config refuses a
 * setting that is not true or false.
 *
 *     node --test
 *
 * Needs git and node; leaves nothing.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'

import { loadConfig } from '../lib/config.mjs'
import { lanes as lanesOf } from '../lib/lanes.mjs'
import { landBlockers, planQueue } from '../lib/queue.mjs'
import { repoState } from '../lib/state.mjs'

const KIT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
let scratch
const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    LANEKIT_PORTS: ''
}
delete env.LAB_RESULTS
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
// eslint-disable-next-line no-control-regex
const plain = (text) => text.replace(/\x1b\[[0-9;]*m/g, '')
const run = (script, cwd, args) => {
    const done = spawnSync(process.execPath, [path.join(KIT, 'dev', script), ...args], { cwd, env, encoding: 'utf8' })
    return { code: done.status, out: plain(`${done.stdout}${done.stderr}`) }
}
const lane = (cwd, ...args) => run('lane.mjs', cwd, args)
const verify = (cwd) => run('gate.mjs', cwd, [])

/** A repository with lanes, `gate.greenOnNewest` as given (left out where undefined), and its first commit. */
const project = (slug, greenOnNewest) => {
    const repo = path.join(scratch, 'work', slug)
    fs.mkdirSync(repo, { recursive: true })
    const config = {
        name: slug, slug, integrationBranch: 'main', roots: {},
        gate: {
            sides: {}, seam: [], generated: [],
            tiers: { 1: { label: 'the quick tests', steps: [{ what: 'running the quick tests', command: 'sh', args: ['-c', 'true'] }] } },
            ...(greenOnNewest === undefined ? {} : { greenOnNewest })
        },
        lane: { portBase: 19701, portCeiling: 19799, copyOnCreate: [], linkOnCreate: [], env: { file: '.env', portKey: 'PORT', perLane: {} }, makeDirs: [], seed: [], provision: [] }
    }
    fs.writeFileSync(path.join(repo, 'lane.config.json'), JSON.stringify(config, null, 2))
    fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n.lanekit/\n')
    fs.writeFileSync(path.join(repo, 'app.txt'), 'one\n')
    git(repo, 'init', '-q', '-b', 'main')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'Begin')
    return repo
}
/** A lane of `repo` with one commit of its own, writing a file of its own name. */
const laneWith = (repo, name) => {
    const made = lane(repo, 'new', name)
    assert.equal(made.code, 0, made.out)
    const dir = path.join(path.dirname(repo), `${path.basename(repo)}-${name}`)
    fs.writeFileSync(path.join(dir, `${name}.txt`), `${name}\n`)
    git(dir, 'add', '-A')
    git(dir, 'commit', '-qm', `Add ${name}.txt`)
    return dir
}
/** Two lanes of different files, both verified, and the first landed: the second's green is now on an older main. */
const oneLanded = (repo) => {
    const first = laneWith(repo, 'first')
    const second = laneWith(repo, 'second')
    for (const dir of [first, second]) {
        const verified = verify(dir)
        assert.equal(verified.code, 0, verified.out)
    }
    const plan = planQueue(repo, lanesOf(repo, 'main'), loadConfig(repo))
    assert.deepEqual(plan.entries.map((entry) => [entry.name, entry.verdict]).sort(), [['first', 'land now'], ['second', 'land now']])
    const landed = lane(repo, 'land', 'first')
    assert.equal(landed.code, 0, landed.out)
    return second
}
const entryOf = (repo, name) => planQueue(repo, lanesOf(repo, 'main'), loadConfig(repo)).entries.find((entry) => entry.name === name)

before(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lanekit-newest-')))
})
after(() => { if (scratch) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) })

test('greenOnNewest: a green from before the last land is verified again before the lane lands, and then lands', () => {
    const repo = project('newest-on', true)
    const second = oneLanded(repo)
    const sha = git(second, 'rev-parse', 'HEAD')
    const base = git(repo, 'rev-parse', 'main')

    const entry = entryOf(repo, 'second')
    assert.equal(entry.green?.sha, sha, 'its green still names its commit')
    assert.equal(entry.onNewest, false)
    assert.equal(entry.verdict, 'gate now')
    const plan = planQueue(repo, lanesOf(repo, 'main'), loadConfig(repo))
    assert.deepEqual(landBlockers(plan, 'second'), [{
        id: 'newest',
        why: `its green names ${sha.slice(0, 10)}, and a lane landed on main since (${base.slice(0, 10)}): this project lands only what was verified after main's last landing — verify it again, which rebases first`
    }])
    assert.equal(entry.landedSince, base, 'the landing named is first\'s merge')

    const listed = lane(repo, 'queue')
    assert.match(listed.out, /second +1 +gate now/)
    assert.match(listed.out, new RegExp(`green on ${sha.slice(0, 10)}, from before main's last landing \\(${base.slice(0, 10)}\\): verify it again`))
    const asked = lane(repo, 'queue', 'second')
    assert.equal(asked.code, 1, asked.out)
    assert.match(asked.out, /newest +its green names/)
    assert.doesNotMatch(asked.out, /--force overrides/)

    const state = repoState(repo).lanes.find((one) => one.name === 'second')
    assert.equal(state.queue.onNewest, false)
    assert.equal(state.queue.verdict, 'gate now')

    for (const args of [['land', 'second'], ['land', 'second', '--force']]) {
        const refused = lane(repo, ...args)
        assert.notEqual(refused.code, 0, refused.out)
        assert.match(refused.out, /a lane landed on main since/)
    }
    assert.equal(git(repo, 'rev-parse', 'main'), base, 'a refused land leaves main as it was')

    const again = verify(second)
    assert.equal(again.code, 0, again.out)
    const fresh = entryOf(repo, 'second')
    assert.equal(fresh.onNewest, true, 'verifying rebased it onto main')
    assert.equal(fresh.verdict, 'land now')
    const landed = lane(repo, 'land', 'second')
    assert.equal(landed.code, 0, landed.out)
    assert.equal(git(repo, 'show', 'main:second.txt'), 'second')
})

test('greenOnNewest: a commit made on main directly, not a landing, leaves a green standing, and the lane lands on it', () => {
    const repo = project('newest-record', true)
    const dir = laneWith(repo, 'work')
    const verified = verify(dir)
    assert.equal(verified.code, 0, verified.out)
    // A record written on main, as homelab's claims and new items are: a commit of main's own, no merge.
    fs.mkdirSync(path.join(repo, 'records'), { recursive: true })
    fs.writeFileSync(path.join(repo, 'records', 'item.md'), 'an item\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'Owe an item')
    const entry = entryOf(repo, 'work')
    assert.ok(entry.green, 'its green still names its commit')
    assert.equal(entry.onNewest, true)
    assert.equal('landedSince' in entry, false)
    assert.equal(entry.verdict, 'land now')
    const landed = lane(repo, 'land', 'work')
    assert.equal(landed.code, 0, landed.out)
    assert.equal(git(repo, 'show', 'main:work.txt'), 'work')
    assert.equal(git(repo, 'show', 'main:records/item.md'), 'an item')
})

test('greenOnNewest: a record on main after a landing does not hide the landing', () => {
    const repo = project('newest-landed-then-record', true)
    oneLanded(repo)
    fs.writeFileSync(path.join(repo, 'note.md'), 'a note\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'Note the landing')
    const entry = entryOf(repo, 'second')
    assert.equal(entry.onNewest, false)
    assert.equal(entry.landedSince, git(repo, 'rev-parse', 'main~1'), 'the landing, not the record after it')
    assert.equal(entry.verdict, 'gate now')
})

test('greenOnNewest left out: a lane lands on a green from before the last land, as it always did', () => {
    const repo = project('newest-off', undefined)
    oneLanded(repo)
    const entry = entryOf(repo, 'second')
    assert.equal('onNewest' in entry, false)
    assert.equal(entry.verdict, 'land now')
    assert.equal('onNewest' in repoState(repo).lanes.find((one) => one.name === 'second').queue, false)
    const landed = lane(repo, 'land', 'second')
    assert.equal(landed.code, 0, landed.out)
})

test('greenOnNewest false reads as left out', () => {
    const repo = project('newest-false', false)
    oneLanded(repo)
    const entry = entryOf(repo, 'second')
    assert.equal('onNewest' in entry, false)
    assert.equal(entry.verdict, 'land now')
})

test('greenOnNewest is refused unless true or false', () => {
    const repo = project('newest-word', 'yes')
    assert.throws(() => loadConfig(repo), /gate\.greenOnNewest is "yes": it must be true, which lands a lane only on a verification made since main's last landing, false, or left out/)
})
