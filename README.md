<img src="vscode/lanekit-tile.svg" width="72" height="72" alt="LaneKit">

# LaneKit

**Work on several things at once in one repository, each in a lane of its own.**

A lane is a second checkout of your repository, in a folder beside it, on its own branch, with
its own port and its own copy of whatever else a running app needs: its `.env`, its database,
its uploads. Two features, or two AI agents, can be in flight side by side without sharing a
process, a file or a database row, and each lands back on `main` only once its tests pass.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/lanes-dark.png">
  <img alt="The LaneKit page on Piano Sheets, chosen in the switcher along the top beside Home and api, whose dot says something runs there; under it, a line of what waits on you: Claude needs you in dark-mode, midi-export ready to land, #8 waits on your review. Piano Sheets' header says it is up to date with origin/main and has 3 agents, 1 needing you; under it the Log and Landing tabs, Landing counting a lane in each group, and Land midi-export… at the row's end. The log, as Sapling's Interactive Smartlog draws one: main as a line of rings and three lanes, each on a line of its own in its own colour that curves into main where it started. page-turns needs verifying, OpenCode running an edit in it. midi-export is ready to land, verified with the tests, Claude done in it, its pull request open and approved under its newest commit, which is chosen; the pointer is on it, showing Verify and Land…, solid as the next step, and its ⋯ is open on Request review, Merge on GitHub, Set aside and Drop. dark-mode has uncommitted changes and Claude needs you there, asking to run Bash, above its files, ticked, with Commit… and Amend under them. On the right, the chosen commit's details: its words, its lane, hash, author and age, Edit message, Uncommit and its files. Along the bottom, the command bar: api's lane being verified, running the tests, with its clock." src="docs/images/lanes-light.png">
</picture>

<sub>`lane web`: every lane of every repository on one page, each on a line of its own that
curves into main where it started, as Sapling's Interactive Smartlog draws a stack, with the
agent at work in each. A lane's buttons show when the pointer is on it, as here on midi-export:
its next step solid, the rest behind ⋯.</sub>

## The idea, in one picture

Each lane is a folder next to your repository. It is a real checkout (a git worktree), so you
can open it in an editor, run its server and its tests, while another lane does the same:

```
~/code/
├── piano-sheets/                 the main checkout, on main           port 8300
├── piano-sheets-midi-export/     a lane: branch midi-export           port 8301
└── piano-sheets-dark-mode/       a lane: branch dark-mode             port 8302
```

Every lane starts from `main`, and comes back to it with a merge commit of its own:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/lanes-graph-dark.svg">
  <img alt="main as a line of commits. Two lanes start from it with lane new: midi-export, which verify says is VERIFIED and lane land brings back as a merge commit of its own, and dark-mode, still in progress." src="docs/images/lanes-graph-light.svg">
</picture>

## The loop

| | you run | what happens |
|---|---|---|
| **1. Start** | `./piano-sheets lane new midi-export` | a folder beside the repository, a branch, the next free port, and the lane's own `.env` |
| **2. Work** | `cd ../piano-sheets-midi-export` | edit, run, commit; nothing here touches `main` or any other lane |
| **3. Verify** | `./piano-sheets verify`, in the lane | rebases onto `main`, runs the tests the change earns, and records the result against the commit. It never merges |
| **4. Land** | `./piano-sheets lane land midi-export`, in `main` | merges with `--no-ff` once the lane is verified, stops the lane's server, removes its folder, keeps its branch |

`./piano-sheets` is the project's shim: a small script, named after the project, that finds
lanekit on the machine and hands over. What each step prints, from a real run:

<details>
<summary><b>1.</b> <code>lane new</code> makes the lane</summary>

```
$ ./piano-sheets lane new midi-export
[lane] creating piano-sheets-midi-export on a new branch "midi-export" from main
HEAD is now at 4b69b8e Split a long score into pages
[lane] copied 1 gitignored path the checkout needs but git does not carry
[lane] this lane serves on 8301

────────────────────────────────────────────────────────────────
  lane "midi-export" ready
────────────────────────────────────────────────────────────────

  cd ~/code/piano-sheets-midi-export

  port     8301
  branch   midi-export (from main)
```
</details>

<details>
<summary><b>2.</b> <code>lane list</code> and <code>lane queue</code> say what is in flight, and what should land first</summary>

```
$ ./piano-sheets lane list

  LANE         PORT  SERVER
  main         —                the integration branch
  dark-mode    8302  ○ down 1 ahead
  midi-export  8301  ○ down 1 ahead

$ ./piano-sheets lane queue

  LANE         TIER  VERDICT
  dark-mode    1     commit first  server or tooling only
  midi-export  1     land now  server or tooling only
```

The queue asks git to merge every pair of lanes in memory, so it can say which would collide
before either lands, and in which order to land them so nothing has to be verified twice.
</details>

<details>
<summary><b>3.</b> <code>verify</code> checks the lane as it would merge</summary>

```
$ ./piano-sheets verify
[verify   0s] already on top of main
[verify   0s] 0 generated artifacts checked
[verify   0s] 1 file changed — server or tooling only
[verify   0s] tier 1: the check script
[verify   0s] running ./check…
  check: nothing is checked yet. Put this project's tests in ./check.

────────────────────────────────────────────────────────────────────
  VERIFIED  ·  midi-export  ·  tier 1 green on a5aacd3061  ·  0s
────────────────────────────────────────────────────────────────────

  Nothing has been merged. From a checkout of main:
    git merge --no-ff midi-export
```
</details>

<details>
<summary><b>4.</b> <code>lane land</code> merges it and clears it away</summary>

```
$ ./piano-sheets lane land midi-export
[lane] merging midi-export into main at ~/code/piano-sheets
[lane] merged — main is at 84e06c5
[lane] removed midi-export — branch "midi-export" kept

────────────────────────────────────────────────────────────────
  LANDED  ·  midi-export  ·  main at 84e06c5
────────────────────────────────────────────────────────────────
```

`land` refuses a lane whose last green verification is not about the commit it would merge, one that
should land after another, and a `main` with uncommitted changes.
</details>

## Getting started

You need git 2.38 or newer and Node 18 or newer, on macOS or Linux. lanekit lives on the
machine, not in your repository: it has no dependencies, and a Python, Go or Swift project
does not grow a `node_modules` to use it.

```
git clone https://github.com/Oerba-Labs/lanekit.git ~/.lanekit
git -C ~/.lanekit switch --track origin/stable       # optional: only the commits whose tests passed
ln -s ~/.lanekit/dev/lane.mjs ~/.local/bin/lane      # optional: one `lane` for every repository
```

Or install the editor extension (*In your editor*, below), which clones it there for you and keeps it
up to date.

With `lane` on your PATH, it does in a repository with lanes what the project's shim does, and
anywhere it starts one: `lane init` and `lane adopt`, below.

### In a repository you already have: let your agent do it

In Claude Code, OpenCode or any agent that can run commands, from the repository, say:

> Install lanekit in this repository by following
> https://github.com/Oerba-Labs/lanekit/blob/main/INSTALL.md

[INSTALL.md](INSTALL.md) is written for the agent. It writes the files that are the same for
every project with `adopt`, reads your repository for the rest (how the app picks its port,
what a lane must have its own copy of, what the tests are), makes a trial lane to prove it,
and tells you what it decided. To do it yourself, run `lane adopt` in the repository (or
`node ~/.lanekit/bin/adopt.mjs`): `--check` says what it would write first, and `--commit` commits
what it wrote, and only that, so every lane starts with it. Then follow the same document.

Or from LaneKit's page, which lists a repository it finds without lanes under *Without lanes*:
**Give it lanes…** shows what `lane adopt` would write, asks, then writes and commits it, and the
repository joins the others.

### A new project, with lanes from its first commit

```
lane init "Piano Sheets"                  # or node ~/.lanekit/bin/init.mjs "Piano Sheets"
cd piano-sheets
./piano-sheets lane new first-idea
```

`init` writes the config, the shim, a `check` script for the tests, a `.gitignore` and a
README, and makes the first commit. Its port window sits above any other project beside it.

### What your repository gains

| file | what it is |
|---|---|
| `lane.config.json` | what a lane of this project owns and borrows: [the config](#the-config) |
| `./<project>` | the shim, the one command everything goes through |
| `./check` | what verifying runs: put the project's tests in it |
| `.claude/commands/`, `.opencode/commands/` | `/lane` and `/land` for Claude Code and OpenCode |

## Working with an agent

`/lane <what the work is>` starts a lane and moves the agent into it; `/land` verifies the lane,
reports honestly, and asks before merging. They are committed with the repository, so they
exist in every checkout, every lane and every agent's sandbox. Two agents given one lane each
cannot overwrite each other's files, restart each other's servers or migrate each other's
database, and the queue says which should land first.

Each agent says what it is doing, and the page draws it on the lane it works in: thinking,
running a tool, done, or waiting on you, which turns its lane's line amber, as dark-mode's is in
the picture at the top. *In your editor*, below, says how the agents report, and what a click
on one does there.

### LaneKit in Claude Code, as a plugin

In Claude Code, LaneKit is also a plugin, from a marketplace in this repository that follows
`stable` (the commits whose tests passed):

```
/plugin marketplace add Oerba-Labs/lanekit
/plugin install lanekit@lanekit
```

It brings every project the same words, whether or not the repository has its own commands:

- **Skills.** You start `/lanekit:lane <what the work is>`, `/lanekit:land` and
  `/lanekit:land-ready` yourself, and Claude never does. Claude may reach for
  `/lanekit:lanes` (what is going on, and to work in a lane rather than the main checkout),
  `/lanekit:review <number>` and `/lanekit:resolve-conflicts` when the conversation calls for them.
  No skill allows landing, dropping, pushing or sending a review by itself, so Claude Code asks
  you first, unless you have allowed those tools yourself.
- **Tools** (an MCP server, `lanekit`). They let the agent work lanes the way the page does:
  `lanes`, `new_lane` (with `carry`, and `pr` to review one), `commit`, `verify` (`gate`, its old name, still answers), `pull`, `rebase`,
  `resolve`, `push`, `pull_request`, `review`, `land` and `drop`. The page's own rules apply, so
  a land before it is verified is refused, in the same words. `lanes` only reads.
  `land` and `drop` say that they remove something. The tools that reach GitHub say so too.
- **Hooks.** The agent's state goes to the page and the editor (Thinking, Running, Needs you)
  with nothing set up by hand. Where lanekit's own hooks are in `~/.claude/settings.json` already,
  the plugin's stay quiet, so each event is said once.

It runs the machine's lanekit where there is one (`$LANEKIT`, `/opt/lanekit`, `~/.lanekit`, as
the editor finds it), so the agent, the editor and `lane` agree. Elsewhere it runs its own copy.

## See every lane at once

```
./piano-sheets lane web              # this repository, on http://127.0.0.1:13338
node ~/.lanekit/dev/lane.mjs web --scan ~/code
```

The page in the picture above, for every repository in a folder:

- **A repository with no lanes yet** is listed apart, under *Without lanes*, with **Give it
  lanes…**: it shows what `lane adopt` would write, asks, then writes it and commits only that, and
  opens what is left to decide (how the app picks its port, its tests), which INSTALL.md walks through.
- **More than one repository** brings a switcher along the top: *Home*, then each repository with the
  number of lanes in it, and a dot on one not shown while something runs there. Choosing one shows it
  alone and gives the page its name for a title (*api · LaneKit*). The address keeps the choice
  (`?repo=api`), so a browser tab can stay open on each; `[` and `]` step through them, *Home* among
  them. A Cmd- or Ctrl-click on one, or the ↗ beside its **Fetch**, opens it in a tab of its own.
- **Home** shows each repository as a card of how it stands, without its log: how many lanes it has
  (and how many are set aside or finished), main against origin and anything in its checkout that
  would stop a land, its landing order by group with each lane's name, its agents with any waiting on
  you first, and what is running in it. A card whose agent needs you is edged in amber. A click on a
  card, or Enter on it (`j` and `k` move between them), opens its repository; a lane's name opens it
  with that lane in front; in the editor, **Open in a tab** gives it a tab of its own.
- **Pull requests waiting on your review**, anywhere on GitHub (`gh search prs
  --review-requested=@me`, asked every few minutes while a page is open), are listed above Home's
  cards, newest first, each a link to it, with its repository (one of yours here opens from its
  name), its author and its age. A repository's card, and its own header, say how many of its own
  wait on you.
- **Each repository** opens with its **landing order**, grouped by what each lane needs: *Ready*,
  *Needs verifying*, *Commit first*, *Waiting* (each with the lanes it waits for: "dark-mode after
  midi-export"), *Rebase first*, *Part-way* (a rebase not finished), and *Quiet*. An order only holds
  between lanes that change the same files, so it is said only there, the costlier first; two such
  lanes are joined by a bracket in the margin. **Land next** lands the first ready one, after a
  check. A lane with nothing in it, or one set aside, is not in it.
- **A lane nobody has touched for a while is *quiet***: two weeks, or `lane.staleAfterDays` in its
  config, since its newest commit, its newest uncommitted change, or (with neither) its making. It
  says "Quiet for 4 weeks" first among its facts, and moves to the end of the landing order.
- **A lane not being worked on** can be **set aside**: out of the landing order and the log, listed
  apart under *Set aside* with **Bring back**, and nothing removed (it is kept in the clone's own git
  settings). Or **dropped**, after a check: what serves on its port stops and its folder goes, and its
  branch is kept, with the page saying whether origin has a copy or the branch here is the only one.
  A lane with uncommitted work is not dropped; commit or discard it first. `lane new <name>
  --existing` brings a dropped lane back from its branch; deleting the branch is a step of its own.
- **Each lane** is drawn from its name down, in a colour of its own: its name as a tag at the top of
  its line, with its state and its buttons, then its uncommitted files, then its commits as dots on the
  line, newest first, as rings, filled only where something is at work now (a press under way, an agent
  thinking or running), and the line curves into main's at the commit it started from; the mark on its
  line folds it to its name, and unfolds it (`z` too). The colour is the
  one its terminals wear in the editor, from its name (two lanes whose names fall on one colour take
  two), and a merge on main reads *Landed* with the lane it brought as a tag in that lane's colour,
  git's own words in its tooltip. A
  commit is its words and its age (*22m*, *3d*); its hash is in its tooltip. Under the name, quietly:
  its last verification, whether it is pushed (or what origin has of it that it lacks), its pull request when
  `gh` is signed in, and what serves on its port while anything does. While a press runs in it, it says
  so live: *Verifying · running the tests… · 12 s*. Where its tests wrote JUnit, the verification says their counts
  (*Verification failed · tier 1 · 2 passed, 1 failed, 1 skipped*). A failed verification shows the tests that did not
  pass, then the failing step and its last lines, kept with the run, so it is still there tomorrow.
- **Approach**, the third tab beside Log and Landing, shows every lane by how far it has come and whom it waits on. Left to
  right is Started, Uncommitted, Committed, Verifying and Verified, then main; only Verifying moves within a stage, since its
  steps are the only ones anybody can know. The top band is what waits on you, an agent that needs you, a failed
  verification nobody is at work on, a lane ready to land, and its tab counts them; when it is empty, nothing needs you. A
  dashed line joins two lanes that conflict, as soon as they do, uncommitted files included, with the file and an arrow
  to the one that lands first. A lane chosen says what it changes under the field, and Verify and Land are asked there. It
  needs the width, so the side bar and a narrow window keep the Log.
- **A commit chosen opens its details beside the log**, as Interactive Smartlog's right-hand side
  does: its whole message, its lane, hash, author and age, the files it changed (each opens its
  difference in the editor), and what can be done with it: as icons its terminal (in the editor),
  **View changes**, **New lane here** and **Copy hash**, and on a lane's newest commit **Edit message** and
  **Uncommit**. In the side bar, or a window narrower than about 760 pixels, the details open under
  the row instead. A double click opens a commit's changes.
- **A commit's commands sit beside it**, after its words and its age, as ISL sets them, when the
  pointer is on it: **Uncommit** on a lane's newest, its terminal on a lane's newest and main's (in
  the editor), and a new lane from it and its hash to the clipboard, as icons. Words longer than a line's worth are clipped; the whole of them
  is in the tooltip and the details. Each command carries an icon of its own.
- **The command bar along the bottom** says what is running, with its step and a clock, how the
  last command went (✓ or ✗, as you would type it), and what waits its turn: a press made while
  its repository is busy joins a line, is checked again when its turn comes, and can be cancelled;
  one under way is stopped where it is with its ×, with whatever it ran. A press can be cancelled
  with its ×. The output opens with a click, and by itself when something you pressed fails.
- **What a press will do is drawn at once**, before it has: a commit appears in its lane, dashed,
  as its files leave the list; a rebased lane moves above its new commit; a new lane appears where
  it will start. The next reading after it ends says what really happened.
- **What changes moves, rather than jumping**, whoever changed it: you, or an agent in a lane. What
  stays slides to its new place; a new commit fades in, washed in the accent so a glance finds it; a
  file committed, a lane dropped or a question answered fades from where it was; a lane that lands
  slides into main's line as its merge commit arrives and `main`'s tag slides up to it; a state, a
  verification or a count that changes ticks over; lanes that swap places pass each other dimmed. A lane
  with something running in it, and main while it is pulled or fetched, has a light running down
  its line. Nothing waits for the motion, and with *reduce motion* set on the machine nothing
  slides: things only fade.
- **Its buttons show when the pointer or the keyboard is on it**, the way Sapling's Interactive
  Smartlog does, so a page of lanes reads calmly until you reach for one, and sit beside its name
  and state, never across the page from them; the lane is washed meanwhile, so its rows read as one.
  Where the column is too narrow for them beside the state (the details pane open in a window of
  middling width), every button but the next step is its icon alone, under the name. They are lane's own commands, run as a terminal would
  run them, with their output underneath: **Verify**, **Land**, **Sweep**, **Rebase** (a lane that is
  behind), **Push** (one with commits origin lacks), **Pull** (one whose copy on origin has commits
  somebody else pushed: a colleague, GitHub's *Update branch*, a suggestion from review), **Pull
  request** (one pushed without one), **Pull** for main (main behind origin), **Push** for main (main
  ahead of origin) and **Fetch**, an icon the size of the terminal's beside it. A button is drawn even while what it needs is not there yet, held,
  with what it waits for as its title: **Verify** until the lane has a commit and nothing uncommitted,
  **Land** until it is verified on its newest commit and first among those it collides with, and
  both of Land and Pull while main's checkout is on another branch, part-way through something, or
  has uncommitted files. A push never replaces commits on origin that are not the lane's own: a
  rebased lane's old commits are each the same change as one of its new ones, and anything else is
  somebody's work, which is brought in first. Land and Sweep check first with `--dry-run` and ask; a push that would
  replace origin's copy of a rebased branch asks too, and so does a push of main. A rebase that conflicts stops with the files named, and waits for **Continue** or
  **Abort**. The one thing to do next is solid (**Verify** when it needs verifying, **Land** when it is
  ready, **Rebase** when it conflicts with main); what is done now and then, **Push**, **Pull
  request**, **Set aside** and **Drop**, sits behind **⋯** at the toolbar's end.
- **Its state is said once**, beside its name ("Needs verifying", "Ready to land"), with the verification's
  last result under it only where there is one. A lane whose agent waits on you says so there too
  ("Claude needs you"), in amber, so a glance down the page finds it.
- **A new lane starts from a commit.** Point at any commit, of main or of a lane, choose **New lane
  here**, and type its name in that row: the lane starts from that commit, on top of it.
- **A lane can be dragged onto a commit of main** to rebase it there: while it is dragged, a ghost
  of it is drawn where it would start, and the drop asks first. A lane with uncommitted work, or
  in the middle of something, stays where it is. **Back onto an older commit** is allowed, and the
  question says so: the lane keeps its own commits and leaves main's newer ones out from under it,
  a place to work from (to see whether a newer commit of main broke it, or to keep going while main
  is broken) but never to land from, since verifying moves a lane onto main's newest before it tests.
  If its commits need what it leaves behind, the rebase stops on the files that conflict, and
  **Abort** puts it back exactly; a pushed lane moved back asks before its next push replaces
  origin's copy.
- **What is uncommitted is a node of its own on the lane's line**: each file ticked, in the colour
  of what happened to it (M, A, D, U), with **Select all**, **Deselect all** and **Discard…** above
  (Discard asks, and throws away only the ticked files), and **+ Commit…** and **↓ Amend** under
  them, which open the message form for the ticked files: **Commit** or **Amend**, a title, and a
  description. Amend and Edit message start from the newest commit's own words. Clicking a tick only
  ticks; clicking a file opens its difference.
- **What is uncommitted in the main checkout** is drawn the same way, on main's line just above the
  commit it was begun on, rather than said in a word above: each file ticked, **Select all**,
  **Deselect all**, **Discard…**, and under them **Move to a new lane…**, which makes a lane from that
  commit with the ticked files and takes them out of the main checkout (`lane new <name> --carry`).
  There is no Commit there: nothing reaches main without a verification. Until it is clean, Land and Pull
  wait, and say so.
- **A rebase stopped on a conflict** lists its files, each with **✓ Resolved**, which LaneKit
  refuses while a conflict marker is left in the file; then **Continue** carries on.
- **A pull request has badges** under its lane's newest commit: its checks (✓, ✗ or •), Open,
  Draft, Merged or Closed, its review in a few words ("Waiting on carol · 1 of 2", "Approved by
  alice", "Changes requested by bob", with everyone in it on hover), its review threads not yet
  resolved, its comments, and its number, each a link to it. How many approvals it needs, whether
  its code owners must approve and whether every thread must be resolved come from main's rules on
  GitHub. **Pull request…** (behind ⋯, once a lane is pushed) opens one from its commits' own words,
  as a draft if ticked, with reviewers if named; on an open one, **Request review…** asks more, and
  **Ready for review** takes a draft out of draft.
- **Where main takes its changes by pull request** (GitHub says it may not be pushed to), a lane
  lands by its pull request instead of **Land**, and its state and its one solid button follow it:
  *Ready for a pull request* (**Pull request…**, pushing it first), *Not all on #12 yet* (**Push**),
  *Draft pull request* (**Ready for review**), *Waiting for review* (**Request review…** while
  nobody is asked), *Changes requested*, *Checks failing* or *Behind main on GitHub* (**Rebase**),
  and *Approved: ready to merge* (**Merge…**, and **Merge feature…** in the landing order). Merge
  asks, then merges it on GitHub (a merge commit where the repository allows one, as Land makes, so
  the lane is then landed and swept as usual; squashed or rebased otherwise, and the lane says
  *Merged on GitHub*, to drop) and brings main here up to it. It merges only at the lane's own
  commit, and never steps past a rule. A pull request merged on GitHub some other way is said too.
- **Review somebody's pull request in a lane of its own.** Next to each pull request that waits on
  your review, on Home and in a repository's header, **Review in a lane** checks it out as
  `review-<number>`, with its own port and its own `.env`, ready to run and verify. Its lane says
  *Reviewing #8 by kim*. **Review…**, its one solid button, opens a form for your words, with
  **Approve**, **Request changes** and **Comment**, and sends the review to GitHub. When the author
  pushes again, its next step is **Pull** (also behind ⋯ as **Pull what its author pushed**). That
  is a fast-forward, or the author's newest outright when the lane has no commits of yours, as
  after a force-push. It is never pushed, landed or given a pull request of its own, and it stays
  out of the landing order. Once the pull request is merged or closed, its next step is **Drop…**.
  Once its lane is made, the button becomes **Its review lane**, which opens it.
- **A pull request merged while work went on in its lane** says *Merged on GitHub, with work since*:
  the commits made after the one GitHub merged, and the files not committed, are in no pull request
  now. Commit and Push are held there, and its one solid button is **Move to a new lane…**, which
  makes a lane from main's newest commit, replays those commits onto it, moves the files, and leaves
  the old lane exactly as it was merged, to drop or sweep (`lane new <name> --carry --from <lane>
  --after <commit>`). If any of it no longer applies, nothing moves. A landed lane with something
  begun in it since offers the same, under *Finished lanes*.
- **Origin's main** wears a tag where it is; when origin has commits main lacks, a dashed row above
  main's newest says how many, with **Pull**, which fetches first and then fast-forwards; it is there
  whenever origin is ahead, held and saying why while it cannot run. Main's line ends dashed where
  its history goes on.
- **Main is pushed only where the repository takes it.** With commits origin lacks (a land makes
  one), **Push** beside the repository's name asks, then sends them as a fast-forward, never forced.
  On GitHub, main's rules are read first: where it takes its changes by pull request, through a merge
  queue, only from some people, only once checks pass, or takes no merge commits, there is no Push,
  and the header says which, unless its ruleset lets you past or you are an admin of a protection that
  does not hold admins. Where GitHub cannot say (another host, `gh` signed out), the push is tried and
  the remote's own answer shown.
- **Main's line shows its newest twenty-five commits**, and its foot says how many of how many ("25 of
  1,204 shown") beside **25 older commits**, which reads that much further back each time, as far
  as 500. Once it reads further back, **Newest only** goes back to the twenty-five, at the foot and beside
  the repository's name; where it reaches main's first commit the line stops there. How far back is
  kept for every page LaneKit answers, the side bar's and each tab's, until it is asked back or
  restarts. A lane that forked further back than the log reads is listed under *Forked from further
  back*, with **Show where it forked**, which reads down to its commit in one press and shows it
  there; a lane can be dragged onto any commit the log shows.
- **It stays current by itself:** while it is open, each repository is fetched every five minutes,
  so "behind origin" is true without anybody asking; nothing is pulled or merged by it.
- **The keyboard:** `j` and `k` move between lanes, `Enter` opens one, `g` (or `v`) verifies, `l` lands, `r`
  rebases, `p` pushes (or pulls what origin has of it), `c` commits, `u` uncommits, `o` is its terminal
  and `a` starts an agent in it (in the editor), `f` fetches, `n` names a new lane from the lane's
  newest commit (or main's), `[` and `]` show the repository before or the next, `Esc` closes the
  details, `?` lists them; in the message form,
  `⌘ Enter` commits.
- **What waits on you is one line under the switcher** on a repository's page: an agent that needs you,
  a lane that failed verification, a lane ready to land, a pull request waiting on your review, each opening what it
  names. Home's cards say the same for every repository.
- **On a wide screen the page keeps to a column** of about 1,080 pixels, so Fetch and Land next stay
  near what they act on; a question's buttons sit beside its words; and the landing order stays under
  the bar as the log scrolls past it. Paths are said from home (`~/code/piano-sheets`), the whole path
  in the tooltip.

It listens on the loopback only. `--ssh-host <host>` adds a link that opens a lane in VS Code over
Remote-SSH, and `--browser-editor <prefix>` one to a browser editor.

## In your editor

`vscode/` is LaneKit's extension for VS Code and for browser editors such as code-server. The
LaneKit icon in the activity bar opens the same page in an **editor tab** of its own, the way
Sapling's Interactive Smartlog sits in the editor, and closes the side bar again; set
`lanekit.opensIn` to `sideBar` to keep it in the side bar instead, laid out for a narrow column, as
in the picture. There its clicks drive the editor:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/lanekit-sidebar-dark.png">
  <img alt="LaneKit in the editor's side bar, on Piano Sheets, with the switcher above it and what waits on you under that: Claude needs you in dark-mode, midi-export ready to land, #8 waits on your review. The header's 3 agents, 1 needing you, a terminal and Fetch; the Log and Landing tabs with Land midi-export…. page-turns under the pointer, OpenCode running in it, offering Verify, its next step, over its corner, and a ⋯ for the rest; midi-export verified and ready to land, Claude done in it, with its pull request's badges; dark-mode's uncommitted files ticked, Claude needing you there to run Bash. All three curve into main. The command bar along the bottom, verifying." src="docs/images/lanekit-sidebar-light.png" width="320" align="right">
</picture>

- a commit opens as the diffs of what it changed; a lane's **Changes** opens everything it
  holds that the integration branch does not, committed or not, against its files as they are,
  so you can edit them in the diff; an uncommitted file opens its own difference;
- a click on a lane's name is its terminal; nothing says where you are, since work goes on in many
  places at once;
- **a repository in a tab of its own**: each tab is titled with the repository its switcher shows
  (*api · LaneKit*), and a Cmd- or middle-click on one in the switcher, the ↗ beside its **Fetch**, the
  status bar's menu, or **LaneKit: Show a Repository in a Tab of Its Own…** opens one for that
  repository alone, or brings forward the one already open. A lane asked for from the status bar
  goes to the tab showing its repository, and each tab comes back on its repository after a reload;
- in the side bar, or any window narrower than about 760 pixels, where there is no room for a
  toolbar, the pointer on a lane shows the next thing to do, as its icon, and a **⋯** that opens the
  rest; **Changes** and **Agent** are icons too, their words their tooltips; and the side bar's own top
  line (Keys, and whether the page is up to date) is there only while LaneKit does not answer;
- **the terminal icon** is the way to a lane's terminal (it was called Goto, after Interactive
  Smartlog's): your terminal follows and takes the focus: a shell waiting at its prompt in another
  checkout is sent `cd` to the same folder in the lane; one running something (a server, an agent)
  is never typed into, and the terminal you last used in the lane comes forward instead, or one
  opens there. Each file you have open from another checkout reopens from that lane, where it was; a
  file with unsaved changes stays where it is, and nothing on disk changes. It is on every lane's
  toolbar, on the repository's heading for its main checkout, on a lane's newest commit (and main's)
  under the pointer, in the details, and `o`. A terminal LaneKit opens in a lane is named for it and
  wears a colour of its own that all of the lane's terminals share;
- **Agent** starts Claude Code or OpenCode in the lane, in a terminal named for both
  (`midi-export · Claude`), so the terminal list says which agent works where. Where tmux 3 or newer
  is installed the agent runs in a tmux session of its own, which the terminal only shows: closing
  the terminal, or the editor, detaches the agent rather than ending it, and a click on the agent
  finds the terminal showing it or attaches a new one. The session ends when the agent does.
  `lanekit.agentsInTmux` turns it off;
- **the agents at work** are drawn on the lane each works in, Claude Code's and OpenCode's alike:
  **Thinking**, **Running** a tool, **Needs you** (a permission or a question, and what it asks to
  use), **Done** or **Failed**, since when; a click on one brings forward its terminal. One coming
  to need you is said in a notification with **Show**, unless its terminal is the one in front, and
  the status bar counts the agents and those waiting on you, a click listing them all. An agent in
  a repository without lanes, or in no repository, is counted and said too, named by its folder.
  Each agent says this itself, into your own `~/.local/state/lanekit/agents/`, nothing in any
  repository: its state, the name of its tool, its folder, its machine and its process, never what
  the tool was given or what anybody said. An agent that ends, or dies, drops off. It says so
  through a hook in your Claude Code settings and a plugin among your OpenCode plugins (OpenCode 1's
  `lanekit.js`, and for OpenCode 2, which runs it in each terminal's OpenCode, `lanekit/tui.js`), installed
  once a machine: the extension asks the first time it finds lanes on a machine
  (`lanekit.reportAgents` answers instead, `always` or `never`), or run
  `node ~/.lanekit/bin/agent-reports.mjs`;
- a rebase that stopped on a conflict opens its files (**Conflicts**), where each conflict can be
  accepted one way, the other, or both; a file and line in a failed verification's output opens there;
- the status bar names the lane the file in front of you is in, and what it needs ("ready to
  land"); a click opens that lane's menu: Terminal, Changes, Start agent, Verify, Land, Rebase, Push, **New
  lane from here** (on top of this one), or the lane in a new window of its own;
- the palette's **LaneKit: …** commands act on the lane in front of you, with the page's own
  checks, and a press that ends while LaneKit is out of sight says how it ended;
- `lanekit.opensIn`, `tab` by default, says where the icon, the status bar's lane menu and a
  notification's **Show** open LaneKit: an editor tab, or `sideBar`;
- `lanekit.gateOnCommit`, off by default, verifies a lane by itself when a commit lands in it;
- `lanekit.updates`, `ask` by default, says whether LaneKit keeps the copy of lanekit it runs from up
  to date by itself (below): `always`, `never`, or ask once, the first time there is something new.

No server and no port: the extension runs the page's service itself, reads git in a worker
thread so the editor never waits, tells every page open when anything changed, and finds
repositories in the folders the window has open, a lane's own folder included. It runs lanekit
from the checkout on the machine (`lanekit.path`, else the places the shim looks: `$LANEKIT`,
`/opt/lanekit`, `~/.lanekit`), so it and the `lane` commands are always one version. It stays
off in a folder the editor has not been told to trust, since it runs the repository's own
commands.

**Installing it.** In code-server, Cursor, VSCodium or Windsurf, it is *LaneKit* (`lanekit.lanekit`)
in the Extensions view, from Open VSX. In VS Code, install it once from its newest release:

```
curl -fsSLo /tmp/lanekit.vsix https://github.com/Oerba-Labs/lanekit/releases/latest/download/lanekit.vsix
code --install-extension /tmp/lanekit.vsix
```

What that installs is only a loader: on a machine with no lanekit, it offers to install it in
`~/.lanekit` (a clone, which the projects' shims find too) or to use a copy you have, and a LaneKit
command asked for meanwhile does what it was asked once lanekit is there. It is not in the VS Code
Marketplace, and needs no store to stay current.

**Keeping it current.** It keeps the copy of lanekit it runs from up to date by itself: fetched
every few hours, fast-forwarded only while it has no uncommitted changes and no commits of its own,
and the window offered a reload to use what came. A copy it installed follows `stable`, the commits
of main whose tests passed on Linux and macOS, and is kept current without asking; one you cloned
follows whatever its branch follows, and is asked about once (`lanekit.updates`). And the extension
with it: where the copy holds a newer version of the extension itself, it is built there and
installed as any `.vsix` is, so every part of LaneKit comes from `stable`. Never another extension
in its place (a fork's, say), never one the editor is too old for, and not in a remote window, whose
editor installs on its own machine. **LaneKit: Update lanekit Now** does it whenever asked, and says
why when it leaves a copy as it is.

To build the `.vsix` yourself, from any copy of lanekit:

```
node ~/.lanekit/vscode/pack.mjs       # writes vscode/lanekit-<version>.vsix, no dependencies
code --install-extension ~/.lanekit/vscode/lanekit-<version>.vsix
```

<br clear="right">

## Commands

```
./<project> lane new <name>      start a lane: a folder, a branch, a port, its own state
./<project> lane new <name> --carry [-- <file>…]   …with what is uncommitted in the main checkout, moved into it
./<project> lane new <name> --carry --from <lane> [--after <commit>]   …with a lane's files, and its commits after one
./<project> lane new --pr <n>    review somebody's pull request in a lane of its own, review-<n>
./<project> lane list            what exists, each lane's port, and what is serving
./<project> lane queue [name]    which lane should land next, and which would collide
./<project> lane turns           where the project verifies in turns (gate.turns): whose turn it is, and who waits;
                                 drop <name> takes a lane out of the line, or ends its hold for its landing
./<project> verify               in a lane: is this branch ready to merge? (gate, its old name, too)
./<project> lane land <name>     in main: merge a lane that is verified, then sweep it
./<project> lane nightly         run the full suite (gate.full) on main's newest commit, in a scratch copy;
                                 --force again on a commit that passed; --install / --uninstall its nightly job,
                                 asked [y/N] at a terminal (--yes where there is none)
./<project> lane rebase <name>   replay a lane onto main as it is now; --continue or --abort after a conflict
./<project> lane push <name>     send a lane's branch to origin; --force-with-lease once it was rebased,
                                 never over somebody else's commits there unless --force
./<project> lane pr <name>       open a pull request for a pushed lane, through gh: --draft, --reviewer
                                 alice,org/team (on an open one too), --ready for a draft, --push first
./<project> lane merge <name>    merge a lane's pull request on GitHub, at its own commit, then bring main here up to it
./<project> lane pull [name]     fast-forward main to origin (or a lane to its copy there), fetched first;
                                 in a review lane, what its author pushed since
./<project> lane review <name>   say on GitHub what you make of a review lane's pull request: --approve,
                                 --request-changes or --comment, -m <words>
./<project> lane push --main     send main to origin, a fast-forward, where its rules on GitHub allow
./<project> lane commit <name>   commit what is uncommitted: -m <message>, --amend, --reword, -- <file>…
./<project> lane uncommit <name> take the newest commit back out, its changes left uncommitted
./<project> lane discard <name> -- <file>…   throw away what is uncommitted in those files; --main for the main checkout's
./<project> lane resolve <name> -- <file>…   mark conflicted files resolved, once no marker is left
./<project> lane aside <name>    set a lane aside: out of the landing order, nothing removed
./<project> lane resume <name>   bring a lane set aside back
./<project> lane drop <name>     remove a lane's folder and keep its branch; --dry-run says what it would do
./<project> lane sweep [name]    remove lanes whose branch has landed
./<project> lane web             a page of every lane (in your editor: LaneKit's side bar)
./<project> check                what verifying runs
```

`lane new` takes `--base <ref>` to start from something other than the integration branch,
`--existing` to make a lane of a branch that is there already (one dropped earlier), `--carry` to
move work begun elsewhere into it (it moves all of it, or, where any of it no longer applies,
nothing),
`--pr <n>` to check out somebody's pull request to review (from this repository, following its
branch; from a fork, GitHub's copy of its head; never with `--base`, `--existing` or `--carry`),
`--install` to build the lane's own copies of what would otherwise be shared, `--no-seed` to
skip filling what it must own, and `--no-provision` to make the folder and stop. `verify` takes
`--fast` (tier 1 whatever the change earns; it says `INCOMPLETE` rather than `VERIFIED`),
`--tier <n>` and `--json`, and, where the project verifies in turns, `--queue` (ask for the turn and return at once).
`land` and `sweep` take `--dry-run`, and so does `lane nightly --install`.

## What the tests said: `$LAB_RESULTS`

A verification can say more than whether its steps passed. Each step is given `LAB_RESULTS`, the path of a
folder, and its tests may write JUnit XML there: what they write is counted, and the verification says
how many passed, failed, errored and were skipped, and names the first five that did not pass. From a
real run, with `node --test` in `./check`:

```
$ ./piano-sheets verify
[verify   0s] already on top of main
[verify   0s] 0 generated artifacts checked
[verify   0s] 1 file changed — server or tooling only
[verify   0s] tier 1: the tests
[verify   0s] running ./check…
.X.X.
  …the failure, as the test runner prints it…
[verify   1s] tests: 2 passed, 1 failed, 1 skipped
  failed   test::a long score splits into pages

[verify] running ./check failed


────────────────────────────────────────────────────────────────────
  FAILED  ·  midi-export  ·  tier 1 failed  ·  1s
────────────────────────────────────────────────────────────────────
```

Most test runners write JUnit when asked:

| runner | in `./check` |
|---|---|
| pytest | `pytest -q --junitxml "$LAB_RESULTS/pytest.xml"` |
| `node --test` | `node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination="$LAB_RESULTS/node.xml"` |
| Go | `go test -v ./... 2>&1 \| go-junit-report -set-exit-code -iocopy -out "$LAB_RESULTS/go.xml"` |
| Jest | `JEST_JUNIT_OUTPUT_DIR="$LAB_RESULTS" jest --reporters=default --reporters=jest-junit` |

`./check` run by hand has no `LAB_RESULTS`: `results=${LAB_RESULTS:-.lab-results}`, with
`.lab-results/` in `.gitignore`, gives it somewhere to write. The files can be anywhere under the
folder, so a repository of several parts can give each part a folder of its own.

- **Whoever runs the tests chooses the folder.** Verifying gives its steps `.lanekit/results/` in the
  checkout it verifies, which git ignores in a repository `lane adopt` or `lane init` set up (where it does
  not, the checkout's own git directory instead, so a verification never leaves the tree dirty for the next), and
  empties it before the steps run, so nothing is counted from an earlier run. Where the environment the
  verification starts in sets `LAB_RESULTS` already, as a CI job's may, verifying uses that folder as it is:
  it removes nothing from it, and reads only the files the steps wrote or rewrote.
- **The exit code is the verdict.** The counts say what the tests said; they never pass or fail a
  verification. A step that exits 0 while its JUnit names a failure still passes, with the counts beside it.
- **A file that is not well-formed XML is said once**, plainly, with what is wrong with it, and its
  tests are not counted; the others still are. A file with a DOCTYPE is refused the same way, so nothing
  in a file expands into anything else. XML that is not JUnit (a coverage report) is passed over.
- **What is read is bounded:** at most 200 files, four folders down, 32 MB of one file and 128 MB in
  all. A file past a bound is not read, and the verification says so. Symbolic links are not followed.
- **A project whose tests write no JUnit** is reported exactly as before.

The counts are kept with the run (`verify --json` prints them), and shown wherever a verification's result is:
beside the lane's verification on the page and in the editor, with the failing tests above a failed step's last
lines; in the editor's notice when a verification ends out of sight (*LaneKit: midi-export failed (exit 1);
tests: 2 passed, 1 failed, 1 skipped.*); and first in the answer of the agents' `verify` tool. lanekit
reads JUnit itself, with no XML library, so it still has no dependencies. Anything else that runs the
same `./check` with `LAB_RESULTS` set, a CI job say, can read the same files.

### Where the time goes

Every run keeps each step's seconds (`steps` in its record), and, where the tests' JUnit gives each a `time`, the ten
slowest (`tests.slowest`: name, file or suite where the JUnit says, seconds). Verifying names the five slowest when the
slowest took a second or more, and says each step's seconds where there are several.

A passing run that took at least twice the median of its tier's last ten passing runs in the repository (every lane's,
with five at least to go on, and five seconds longer at least) says so, and keeps it with the run (`slowdown`):

```
[verify 1100s] slower than usual: this took 1,100s, 44 times the 25s that tier 1's last 10 passing runs here took at the median
  tests that grew most, against a usual run (25s, 11 Oct):
    0.4s → 612s  selftest::backup  (selftests)
    new → 450s   selftest::restore  (selftests)
  This does not fail verifying. A busy machine slows it too: if the next run is as slow, it is the project.
```

It is compared with one usual run, the one nearest the median, and names the steps and tests whose time grew most. Only
the slowest ten are kept, so a test that was not among them then is said as *new* where that run kept every test it
timed, and as *at most* the tenth's time where it kept ten. It never fails a verification; once slow runs are most of
the ten, slow is what is usual, and it is not said again. lanekit's own `./check` writes `lanekit.xml` into
`$LAB_RESULTS` when it is set, and runs `node --test` exactly as before when it is not.

The page says it too: *4.4× slower than usual* beside the verification's words, a lane's or a full suite's, and either
opens under it how much slower, the usual run's time and day, the tests that grew most, each step's seconds and the
slowest tests (any verification's, slow or not).

## The full suite: `gate.full`

Verifying runs the tier a change earns, and a project can make that tier cheap: run only the tests a change touches,
say, and those not already passed with the same inputs. Then nothing runs everything, unless the project says when.
`gate.full` says what the full suite is and when it runs (the owner, 26 Oct 2026):

```json
"gate": {
  "full": {
    "when": "nightly",
    "at": "03:00",
    "label": "every selftest",
    "steps": [{ "what": "running ./check --all --tier 2", "command": "{repo}/check", "args": ["--all", "--tier", "2"] }]
  }
}
```

- **`before-land`**: verifying runs the full steps too, in the lane, after its tier and only when the tier passed, and a
  lane lands only once a passing full run names its commit, from its worktree, as a passing tier run must. One
  `verify` does both; `VERIFIED` says both passed. A verification of a commit whose full run passed already runs only
  the tier again. `lanes`, `lane queue <name>` and a refused land say which of the two is missing.
- **`after-land`**: once `land` has merged, it starts the full steps on main's newest commit and returns. They run by
  themselves in a scratch copy of main (never in the main checkout), and their result is recorded as main's. A failure
  undoes nothing: `lanes` says it first, before any lane, until a run on main passes. Only main's newest commit is
  tested (the owner, 26 Oct): a land made while a run is under way starts none of its own, and when that run ends, if
  main has moved, it runs once more on main's newest, naming the lands it stands for (`after b and c landed`). So
  three lands in quick succession make two runs at most, the last on the newest commit, and one run at most is ever
  waiting. While one runs behind main, `lanes` says main's newest runs when it ends; nothing is recorded for that run
  until it begins, so a failure on an older commit is still said first.
- **`nightly`**: `lane nightly` runs the full steps on main's newest commit in a scratch copy, and says so and stops
  when that commit has passed already (`--force` runs it again). `lane nightly --install` schedules it at `at`, local
  time: on a Mac it shows the LaunchAgent it would write to `~/Library/LaunchAgents/dev.lanekit.nightly.<slug>.plist`,
  then asks `Install it? [y/N]`, and only `y` or `yes` writes and loads it (`--dry-run` only shows it). Without a
  terminal to ask at (an agent, a script) it refuses and says so, unless `--yes` says the person has seen it and said
  yes. `--uninstall` takes the LaunchAgent away, asking the same way. Elsewhere `--install` prints a crontab line to add
  with `crontab -e`, since lanekit edits no crontab. Nothing is scheduled unless you ask: `init` and `adopt` never do
  it, and the agents' MCP tools cannot. `lanes` says when the last run is more than 36 hours old, and when this Mac has
  no job.

The job names the lanekit that installed it, by its path, and the node it found on the PATH:

- **A lane's lanekit is refused.** A lanekit worktree that is not its main checkout (`node ../lanekit-<lane>/dev/lane.mjs
  nightly --install`) goes when that lane lands and is swept, and the job with it; so does a lanekit inside some lane,
  and one in the full suite's scratch copy is checked out afresh by each run. `--install` refuses it and names the main
  checkout's lanekit to install from instead, which is the one the shim runs (`../lanekit`, then `~/.lanekit`).
- **A version manager's node is said plainly.** Where `node` on the PATH is nvm's (`~/.nvm/versions/node/v22.23.2/...`),
  or fnm's, volta's, asdf's, mise's or nodenv's, the job runs that exact file, and stops running when that version is
  switched out or removed; `--install` says so, and that `lanes` will then say `FULL SUITE OVERDUE`. It does not pick
  another node itself, since lanekit is tested on node 22 and another may be newer: put the one you want first on the
  PATH and install again.
- **Its PATH is yours, in your order.** The job carries the PATH `--install` ran with, so every program a step calls is
  the one your shell finds; node's and git's folders are added after it only where it lacks them. Put first, git's
  `/usr/bin` once made a Mac's job run Apple's python3 3.9 ahead of Homebrew's (27 Oct).

Left out, nothing runs and nothing reads differently. A full run is a record of its own in `.lanekit/runs`, kind
`full`, with what a tier's run keeps: each step's seconds, a failing step's last lines, what the tests' JUnit in
`$LAB_RESULTS` said, and a slow-down against the full suite's own recent runs. `lanes` (and `lane list`) say main's:

```
FULL SUITE FAILED on main at 4e1c2a9 (nightly, 6 hours ago): "running ./check --all --tier 2" exited 1. Tests: 410 passed, 2 failed; failed selftest::backup. main is not known to pass every selftest: fix it in a lane; `lane nightly` runs it again on main now.
Full suite (every selftest, nightly at 03:00): passed on main at 4e1c2a9, 6 hours ago, in 840s (412 passed).
Full suite (every selftest, nightly at 03:00): running on main at 4e1c2a9 since 5 minutes ago.
Full suite (every selftest, nightly at 03:00): no run on main yet; `lane nightly` runs one now.
Full suite (every selftest, nightly at 03:00): the run on main at 4e1c2a9 (nightly, 6 hours ago) was void: the machine slept 3 times through it, so its times mean nothing and what it showed failing is no verdict on main; `lane nightly` runs it again.
FULL SUITE OVERDUE: it runs nightly at 03:00, and the newest run began 2 days ago; …
Full suite (every selftest, after each land): running on 9b0e3d1, 4 commits before main's newest since 2 minutes ago, after a landed; main's newest commit runs when it ends.
```

The page says main's on a line under main's newest commit (*Full suite failed · every selftest · 410 passed, 2 failed ·
6 h ago*), a failure first in the line of what waits on you and on Home's card, and opens its failing tests and last
lines from its words. Where it runs before a land, a lane's full suite is a state of its own under its verification,
and Land, held, says *the full suite has not passed on this commit*.

**A run the machine slept through is void, not failed.** On a Mac, the system's sleep count (`pmset -g stats`) is read
when a run begins and when it ends. A MacBook on battery that launchd wakes at night can be woken for two seconds and
asleep again for a quarter of an hour, hours on end, and every test that times itself counts the sleep and fails; the
run is then recorded `void` (its failures kept for reading, `slept: { count }` beside them), shown as a line of its own
and never in capitals, and it is not main's newest verdict: a failure or a pass before it still stands, and
`FULL SUITE OVERDUE` is measured from the newest run that was not void, or where every run is void from the first of
them, so a machine asleep every night ends there.
`dev/full.mjs` exits 3 for it (0 passed, 1 failed). `lane nightly` makes a void run once more at once, two attempts in
all, and says so if the second is void too; an after-land run has the same bound (a commit with a verdict, or void twice, is settled). A run that passed through a sleep stays
`passed`, with the sleep noted, and is never a baseline for a slow-down. A clock cannot tell this (Node's `hrtime`
keeps counting through sleep on macOS), which is why the system's counter is read; where it cannot be read, or off a
Mac, a failed run is failed as before. To make the sleep less likely, a run on a Mac holds it awake with `caffeinate -i -s
-w <pid>` and begins its log with the power source and, where it can be read, the lid. `caffeinate -s` holds the Mac
awake on AC power only, so on battery the log says macOS may sleep it anyway, and a shut lid is not known to be held
off either: the count is what decides. Before-land runs (`verify`) go through no sleep check and are as they were.

The scratch copy is a `git clone --shared` of the main checkout (it borrows main's objects, so it costs little), in
lanekit's cache folder (`~/Library/Caches/lanekit/full/`, `~/.cache/lanekit/full/`, or `LANEKIT_CACHE`), checked out at
the commit and cleaned with `git clean -ffdx` before each run, then given `lane.copyOnCreate` and `lane.linkOnCreate`
as a lane is. It is not a worktree, so it is never listed as a lane. One run uses it at a time: a land while one is
under way leaves it to run main's newest commit next, and `lane nightly` leaves it be. Each run's output is in a log beside it, which `lanes`
names when a run failed. The steps come from the commit's own `lane.config.json`.

## Verifying in turns: `gate.turns`

A project whose verifying is heavy can verify one lane at a time on a machine and no more: two side by side each slow
the other, and a test that times itself fails in both. With `gate.turns`, `verify` in a lane asks for a turn instead of
starting, and lanekit takes the turns itself:

- **A ticket, and one runner.** The ask writes a ticket in the person's state folder on that machine
  (`~/.local/state/lanekit/turns/<machine>/`, or `LANEKIT_TURNS`) and starts the runner where none is running: one process,
  detached, which verifies the lanes one at a time, exactly as each lane's own `verify` would, and exits when nobody
  waits. A tree that is not clean is refused at the ask, as it always was.
- **Nobody has to wait for it.** `verify` follows its ticket, saying its place and then showing the verifying as it
  runs; leave it, or ask with `--queue`, and the lane is verified all the same, its result recorded where `land` reads
  it. So a lane asked for by an agent whose session has since ended is still verified.
- **The order.** First asked, first verified; except that a lane the landing order holds behind another (`hold the
  gate`) waits while that other has a ticket too. A project's full suite under way on main (`gate.full`) is waited for, while the process it wrote down is still a full
run: a number since given to another program is not.
- **A green waits for its landing.** A lane that comes out green holds the turn for `landWithin` minutes, or until it
  lands, its commit moves or `lane turns drop` lets it go: a landing during the next lane's verifying would void that one
  where a project lands only on a green since the last landing (`greenOnNewest`). Nothing lands by itself; the hold only
  keeps the machine free while a person says yes.
- **Every verifying waits**, `--fast` too: one at a time is the point.

`lane turns` shows whose turn it is and who waits, in the order asked, and the last turns of this repository's lanes
that did not pass; where tickets wait with nothing to take them (the machine restarted), it starts the runner.
`lanes` says each lane's place, and, from the reports agents make of themselves, which lanes no session is working
in. The runner's own log is `runner.log` in that folder, and each turn's output is kept in `logs/` beside it; `lane
turns` names the runner's process, and stopping it stops the verifying under way, its tests with it, written down as
stopped. A lane asked for again while its ticket waits keeps its place and the newer arguments, unless they would
narrow it (`--fast`, a lower `--tier`).

The folder is the person's alone (made `0700`, its files `0600`), and lanekit refuses one another account owns or may
write in, since a ticket says what the runner runs; it believes a ticket only in the shape it writes them, a lane of
its own checkout and the flags `verify` takes. `<machine>` is the Mac's hardware UUID or Linux's machine-id, not the
hostname, which moves with the network. The verifying itself rebases the lane onto the integration branch, at its
turn, which may be a while after the ask. **The runner verifies every lane in the environment of the process that
started it**, and inside that process's sandbox if it ran in one, for as long as it lives: right for one person's
machine with one shell setup, not for sessions that run sandboxed, which should leave `gate.turns` off.

## The config

`lane.config.json`, at the root of the repository, holds everything that differs between
projects. A web app with a server, a SQLite database per lane and a slower build for changes
to its front end might say:

```json
{
  "name": "Piano Sheets",
  "slug": "piano-sheets",
  "integrationBranch": "main",
  "roots": { "server": "server", "app": "web" },
  "gate": {
    "sides": { "app": ["web/"] },
    "seam": ["server/api/", "web/src/api/"],
    "generated": [],
    "tiers": {
      "1": { "label": "the tests", "steps": [{ "what": "running ./check", "command": "{repo}/check", "args": [] }] },
      "2": { "label": "the tests and the web build", "steps": [
        { "what": "running ./check", "command": "{repo}/check", "args": [] },
        { "what": "building the web app", "command": "npm", "args": ["run", "build"], "cwd": "web" }
      ] }
    }
  },
  "lane": {
    "portBase": 8301,
    "portCeiling": 8399,
    "copyOnCreate": [".env"],
    "linkOnCreate": ["node_modules"],
    "env": { "file": ".env", "portKey": "PORT", "perLane": { "DATABASE_PATH": "{lane}/data/app.db" } },
    "makeDirs": ["{lane}/data"],
    "seed": [{ "what": "migrating the lane's database", "command": "npm", "args": ["run", "migrate"] }],
    "provision": [{ "what": "installing dependencies", "command": "npm", "args": ["ci"] }],
    "runHint": "npm run dev"
  }
}
```

| key | what it decides |
|---|---|
| `name`, `slug` | what is shown, and the form safe in a path: the shim and every lane folder are named from it |
| `integrationBranch` | what a lane starts from, and what "landed" means |
| `roots` | the project's directories, used as `{server}` and `{app}` in verifying's steps; refused if one names nothing |
| `gate.tiers` | what verifying runs. Tier 1 is every change; tier 2 is earned by a change to `gate.sides.app` or to `gate.seam`, the files one side shares with the other |
| `gate.generated` | committed files a generator owns: regenerated and compared, so a stale one is caught |
| `gate.full` | optional: the full suite, and when it runs: `when` is `nightly` (with `at`, `"HH:MM"` local time), `weekly` (with `on`, a day, and `at`), `after-land` or `before-land`; a nightly or weekly run may name `again`, a second time of day for a run the first did not make; `label` names it; `steps` as a tier's. Left out, nothing runs it ([the full suite](#the-full-suite-gatefull)) |
| `gate.greenOnNewest` | optional: `true` counts a green toward a land only when no lane has landed on the integration branch since: a landing is a merge on its own line, which `land` always makes, so a commit made on the branch directly (a record written there) does not void a green. A lane verified before another landed then says `gate now`, and `land` refuses it (`newest`, which `--force` does not waive) until it is verified again, which rebases first. Left out or `false`, a green names the lane's own commit and a lane that merges cleanly lands on it: a merge no verification ran. A project whose branch takes squashed pull requests, which are not merges, is not covered by it |
| `gate.turns` | optional: `true`, or `{ "landWithin": <minutes> }`, verifies one lane at a time on a machine, each in its turn, started by lanekit itself ([verifying in turns](#verifying-in-turns-gateturns)). A green holds the turn for `landWithin` minutes (15 where `true`; 0 holds none; at most 240) or until its lane lands. Left out or `false`, a lane is verified when it is asked, as always |
| `verify` | the same as `gate`, by its new name: either is read, never both. `init` and `adopt` write `gate`, which a lanekit older than this one reads too |
| `lane.portBase`, `portCeiling` | the window a lane's port comes from. A machine can take a share of it with `LANEKIT_PORTS="<slug>=<first>-<last>"`, which narrows it and never widens it |
| `lane.staleAfterDays` | optional: after how many days with nothing done in it a lane is called quiet; fourteen when left out |
| `lane.copyOnCreate` | files git ignores that a running checkout needs: copied into each lane, never shared |
| `lane.linkOnCreate` | big folders every lane can share, linked from the main checkout; `lane new --install` builds the lane's own and runs `lane.provision` |
| `lane.env` | the file a lane writes its port into (`portKey`), and values each lane must have its own of (`perLane`) |
| `lane.makeDirs` | folders the lane's values point at, made when it is |
| `lane.seed` | what fills what a lane owns, its database or its media: run on every `lane new` |
| `lane.runHint` | how to start the app, printed when a lane is made |

In any of these, `{lane}` is the lane's folder, `{main}` the main checkout, `{port}` the lane's
port and `{name}` its name; in a step of `verify`, `{repo}` is the checkout being verified.
[INSTALL.md](INSTALL.md) says how to find each answer in a repository.

## Two decisions worth knowing

**Nothing is written down.** There is no registry of lanes. Git already knows which worktrees
exist, and each lane's environment file already records what it was given, so a lane is found
rather than remembered. A second copy would be right until somebody removed a worktree by hand.

**A port is free only if no lane claims it *and* nothing is serving on it.** A lane removed by
hand leaves its server running; a new lane handed that port would spend the afternoon talking
to a server running out of a folder that no longer exists. It answers, which is what makes it
expensive.

## Contributing

`node --test` runs the tests, on scratch repositories; `test/e2e-*.test.mjs` drive the page itself
in a headless Chrome over the DevTools protocol, a Chrome to each file so the files run side by side,
and are skipped where there is none (`LANEKIT_CHROME` names one). [docs/use-cases.md](docs/use-cases.md) lists what LaneKit is for and the tests that show
each works. lanekit is plain JavaScript with no dependencies and no build step, and is kept that way.

A push to main runs the tests on Linux and macOS ([test.yml](.github/workflows/test.yml)) and, when
they pass, moves `stable` to it: what every editor's own copy of lanekit is brought up to. The
extension is released by a tag `vscode-v<version>`, the version in `vscode/package.json`
([extension.yml](.github/workflows/extension.yml)): the tests, the `.vsix` from `pack.mjs` on a GitHub
release (also as `lanekit.vsix`, which `releases/latest/download/` always names), and Open VSX where its
token is set (`OVSX_PAT`). An installed extension updates itself from `stable` whatever is released, so
a release is for a first install and for Open VSX, and needs making only when `vscode/extension.js`,
`vscode/updates.js` or the manifest changes.

## Licence

lanekit is released under the Apache License, Version 2.0 ([LICENSE](LICENSE)). Copyright 2026
Andrei Villasana.
