<p align="center">
  <img src="src/assets/clockoli.svg" width="96" alt="Clockoli logo">
</p>

<h1 align="center">Clockoli</h1>

<p align="center">
  <strong>Your code lives in Git. Why doesn't your time?</strong><br>
  The Git-native, open-source time tracker for teams.<br>
  Free forever. No subscriptions. No seat limits. No servers to run.
</p>

<p align="center">
  Track time on any web page with a browser extension that stores your records in private GitHub repositories you control.
</p>

<p align="center">
  <a href="https://chromewebstore.google.com/detail/clockoli/omkikhlcnbjpfbiicogjekhjgmbajmnl"><img src="docs/images/add-to-chrome.svg" width="280" height="52" alt="Add to Chrome — free"></a><br>
  <sub>Free for your entire team. No credit card required.</sub>
</p>

<p align="center">
  <a href="https://github.com/clockoli/clockoli/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/clockoli/clockoli/actions/workflows/ci.yml/badge.svg?branch=main"></a>
</p>

<p align="center">
  <a href="https://clockoli.com/">Website</a> ·
  <a href="#install">Firefox &amp; Safari (preview)</a> ·
  <a href="docs/getting-started.md">Getting started</a> ·
  <a href="docs/README.md">Documentation</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="https://clockoli.com/extension-privacy/">Privacy policy</a>
</p>

<p align="center">
  <img src="docs/images/timeline.png" width="860" alt="Clockoli Activity: a running timer for a GitHub issue above a timeline of the day's tracked tasks, grouped by project">
</p>

<a name="why-clockoli"></a>

## Time tracking without the SaaS tax

Most time trackers make you choose between a hosted service and a server you have to maintain yourself.

Clockoli takes a third approach. Your GitHub repository is your database. Your browser is your time tracker. Git is your change history.

<p align="center">
  <img src="docs/images/time-tracking-architectures.svg" width="860" alt="Three architectures side by side: SaaS sends time records through a vendor's server to a vendor's database; self-hosted sends them through your own server to your own database; Clockoli sends them directly from your browser to your GitHub repository, with no application server.">
</p>

Track any task, collaborate with your team, generate reports and invoices without another SaaS subscription or a server to maintain.

**Even if Clockoli disappears, your data doesn't.** You can read your records without us, and the source code is yours to fork.

- **Your time. Your data. Your repo.** Hours go to a private GitHub repository you choose, so you decide who can read them, how long they are kept and when they are deleted.
- **Your backup is one `git clone` away.** Clone your repository to copy all synchronized entries and their Git history. Each completed entry is one line of JSON in a monthly file, in a [documented format](docs/data-format-v1.md), so the copy stays readable without Clockoli.
- **Your timesheets are AI-ready by design.** Point an AI agent at the clone and ask which tasks ran over or how many hours to bill this month. No export step, no Clockoli API.
- **Version control for your time.** Each synchronized edit or deletion is a Git commit, so `git log` shows what changed and when, and an earlier version can be restored from history. Several edits made before a sync arrive as one commit.
- **We can't hold your data hostage. We don't have it.** The extension talks directly to GitHub. There is no Clockoli account or server, and your GitHub credentials stay in the extension.
- **Share your hours, not your rates.** Reports, billable amounts and invoices are calculated locally. Hourly rates and invoice details live only in browser storage: they are never written to the time repository, so teammates who share it never see them, and no tracker server holds them. The only copy outside the browser is a settings backup file you export yourself. Mixed-currency reports send only currency codes and dates to the [Frankfurter](https://frankfurter.dev/) exchange-rate service.
- **If it has a URL, you can track it.** GitHub issues and pull requests, documents, support tickets, dashboards: any HTTP(S) page address can be a task identity, and a title is optional.

Already using GitHub to manage your work? You don't need another account or another database to track your team's time. [Why Clockoli](docs/why-clockoli.md) explains the tradeoffs, and [clockoli.com](https://clockoli.com/#compare) compares it with Toggl Track, Clockify, Harvest, Kimai and solidtime.

## Install

**Chrome and other Chromium browsers (102+):** install from the Chrome Web Store. The extension updates automatically.

<p align="center">
  <a href="https://chromewebstore.google.com/detail/clockoli/omkikhlcnbjpfbiicogjekhjgmbajmnl"><img src="docs/images/add-to-chrome.svg" width="280" height="52" alt="Add to Chrome — free"></a>
</p>

<details>
<summary><strong>Firefox (140+) and Safari (18+, macOS) preview</strong>: manual install from a GitHub release</summary>

<br>

Firefox and Safari builds are still in testing. They are not listed on addons.mozilla.org or the Mac App Store, so these installs do not update automatically.

**Firefox**

1. Download `Clockoli-X.Y.Z-firefox-signed.xpi` from a [GitHub release](https://github.com/clockoli/clockoli/releases).
2. Open `about:addons`, choose the gear menu → **Install Add-on From File**, and select the file.

A release without a signed XPI can only be loaded temporarily, from `about:debugging#/runtime/this-firefox`.

**Safari**

1. Download `Clockoli-X.Y.Z-safari-extension.zip` from a [GitHub release](https://github.com/clockoli/clockoli/releases) and extract it.
2. In Safari Settings → Advanced, turn on **Show features for web developers**.
3. In Safari Settings → Developer, choose **Add Temporary Extension…** and select the extracted folder.

Safari removes temporary extensions after 24 hours or when you quit Safari; add the folder again to keep using Clockoli. A signed Safari app will remove this step.

</details>

Store reviews can make the Chrome Web Store version trail the latest GitHub release. [Install Clockoli](docs/install.md) covers every install path, including loading this repository unpacked for development.

## Quick start

1. **Connect GitHub.** Open **Settings**; the focused welcome screen opens by itself after installation. Clockoli uses GitHub [device flow](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#device-flow): you enter a one-time code on github.com and approve access, so you never create or paste a token. If your browser asks for access to GitHub, allow it.
2. **Connect a private time repository.** Paste a repository URL or `owner/name`, or create a new one from the Clockoli template, then confirm **Connect repository**.
3. **Track a task.** On a GitHub issue or pull request, use the stopwatch next to your avatar. On any other page, click the Clockoli toolbar button and choose **Track this task**. Choose **Stop and save** when you finish.

Your GitHub account signs you in, a source repository may own the issue you track, and a time repository stores your records. These can all be different. The [setup guide](docs/getting-started.md) explains repository access.

## Features

### Track

- Start a timer on any HTTP(S) page from the toolbar, or from the stopwatch built into GitHub issue and pull-request pages.
- Keep one running timer: starting another task stops the current one first. Timer changes are queued locally and synchronized with GitHub, so they survive going offline.
- See live **Today** and **This week** totals, and switch to a recent task from **Top tasks**.

<p align="center">
  <img src="docs/images/top-tasks.png" width="600" alt="Top tasks: recently tracked tasks with their totals and a play button to start each one">
</p>

### Correct

- Edit entries in a timeline, calendar or list. Drag and resize blocks; moving an entry into its neighbour adjusts the neighbour in the same commit.
- Delete entries, add completed entries in bulk on the Activity page, and merge task identities that refer to the same work.

<p align="center">
  <img src="docs/images/calendar.png" width="600" alt="Activity calendar: a week of tracked blocks that can be dragged and resized">
</p>

### Report and bill

- Report across personal and organization time repositories, with breakdowns by day, week, month, person, source or task.
- Export CSV or JSON timesheets, or print a report to PDF.
- Set effective-dated hourly rates per person **for each client**. Rates stay in your browser and are never written to the repository; mixed currencies are converted at each day's exchange rate.
- Create numbered, taxed invoices from a filtered report and print them or save them as PDF. Invoices are generated in the browser and never committed.

<p align="center">
  <img src="docs/images/reports.png" width="600" alt="Reports: hours per day stacked by person, with CSV, JSON, Print and Create invoice actions">
</p>

<a name="work-as-a-team"></a>

### Grow your team, not your bill

Clockoli has no per-seat fees or paid team plans. Everyone who tracks time needs a GitHub account and access to the shared repository.

- Teammates track into the same private repository, each on a personal branch, and Reports reads them as one view.
- If you administer a time repository, invite teammates to it from Settings.
- [Plan time off](docs/time-off.md) on a shared year calendar, see who is away, and notify teammates through GitHub.
- Import Clockify history with the optional [Clockify add-on](docs/add-ons.md), with a preview and explicit mapping of Clockify users to GitHub users.

The [documentation](docs/README.md) describes every behavior in detail, grouped by topic.

## Your data and permissions

Each completed entry is one JSON line in `times/{YYYY-MM}/{login}.jsonl`; a running timer lives in its own file under `active/`. The [data format](docs/data-format-v1.md) is versioned (`schema_version` 1).

Clockoli sends data only to GitHub, plus currency codes and dates to the [Frankfurter](https://frankfurter.dev/) exchange-rate service when a report converts currencies. It contains no analytics.

| Access | Why |
|---|---|
| `api.github.com` | Read and write time records in the repositories you connect; read titles of issues and pull requests you track. |
| `github.com/login` | GitHub device-flow sign-in. |
| `github.com/*` (content script) | Show the stopwatch button on GitHub pages and each participant's tracked time on issues and pull requests. |
| `api.frankfurter.dev` | Historical exchange rates for mixed-currency reports. |
| `activeTab` | Read the current tab's URL and title when you click the toolbar button. |
| `tabs` | Focus an open Activity tab instead of opening another, and notice an open team invitation page. |
| `alarms` | Retry queued writes to GitHub once a minute. |
| `favicon` (Chrome only) | Show each task's site icon. |
| `app.clockify.me` (optional) | Requested only when you enable the Clockify import add-on. |

Anyone who can read a time repository can read the URLs, titles, timestamps and descriptions in it. See [Data, privacy, and security](docs/data-and-privacy.md) for the full storage model.

<a name="current-limitations"></a>

## What's the catch?

- Chrome and other Chromium browsers are the supported platform. Firefox and Safari builds are still in testing and update manually.
- There is no mobile app, no reminders and no side-by-side conflict editor. Unresolved sync conflicts can need your action.
- Everyone who tracks time needs a GitHub account. GitHub outages and API rate limits affect Clockoli.
- Git history makes edits visible, but repository administrators can rewrite it. It is not a tamper-proof audit log.

## Documentation

The [documentation index](docs/README.md) groups every guide by topic. Common starting points:

- [Install Clockoli](docs/install.md)
- [Getting started](docs/getting-started.md)
- [Track a task](docs/tracking.md)
- [Add and edit time](docs/editing-time.md)
- [Time off](docs/time-off.md)
- [Reports](docs/reports.md) and [Invoicing](docs/invoicing.md)
- [Work as a team](docs/teams.md)
- [Data, privacy, and security](docs/data-and-privacy.md)
- [Packaged add-ons](docs/add-ons.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Browser release support](docs/browser-releases.md)

## License

Copyright (c) 2026 Manticore Software LTD (https://manticoresearch.com).
See [COPYRIGHT](COPYRIGHT) for the scope of the copyright notice.

Clockoli's original source code is licensed under the [GNU General Public License
v3.0 only (GPL-3.0-only)](LICENSE). Third-party components retain their
respective licenses; see [third-party notices](THIRD_PARTY_NOTICES.md) and
[licensing and source releases](docs/licensing.md).

The official browser releases include license notices, and each release is
accompanied by a corresponding source archive. The Clockoli name and logo
are not licensed as trademarks for misleading or unauthorized use.

## Development

Requires Node.js 20.19+ (CI uses Node.js 22) and Python 3 for release packaging. The extension has no runtime package dependencies; the timeline component and test tooling live in this repository as an npm workspace.

```bash
git clone https://github.com/Clockoli/clockoli.git
cd clockoli
npm ci
npx playwright install chromium
npm test
npm run test:browser
npm run check
```

Maintainers with access to the private regression tests should clone them into
`test-private/` **inside the Clockoli checkout** (that is, `clockoli/test-private/`). Obtain the clone URL through a private maintainer channel and set `PRIVATE_REGRESSION_REPO_URL` before running:

```bash
git clone "$PRIVATE_REGRESSION_REPO_URL" test-private
npm run test:private
```

The `test-private/` directory is ignored by the public repository. If you do
not have access to it, skip `npm run test:private`; the public commands above
work without the private checkout. See [CONTRIBUTING.md](CONTRIBUTING.md) for
focused private-test commands and testing guidance.

Public CI runs the public tests without a private checkout. On trusted pushes
to `main`, a separate job checks out the private suite with a read-only token
and tests the exact commit. Fork pull requests do not receive private-test
access.

### Try the extension locally (Chromium)

1. Open `chrome://extensions` in Chrome or another Chromium browser.
2. Enable **Developer mode** with the toggle in the top-right corner.
3. Select **Load unpacked** (top-left), choose your cloned `clockoli/` directory (the one containing `manifest.json`), and confirm.
4. The Settings welcome screen opens automatically. Select **Connect GitHub**. Clockoli shows a one-time code and tries to copy it. If copying succeeds, GitHub opens after a five-second countdown (or select **Open GitHub now**). Otherwise select **Copy** and **Open GitHub to enter code**. Paste the code on GitHub, approve Clockoli, and return to Settings; authorization is detected automatically.
5. Connect a private time repository. Choose **Create my own repository** → **Create a new time repository** (GitHub suggests `clockoli-data`), or **Join a team** for a shared repository. Enter its URL or `owner/name` in Settings and select **Check**. If prompted, select **Grant access**; on GitHub choose **Only select repositories** and include the time repository. Creating a repository alone does not grant app access. Confirm the offered action (**Initialize repository**, **Connect repository**, or **Join repository**) in Clockoli.
6. Pin Clockoli to the browser toolbar for use outside GitHub: open the puzzle-piece **Extensions** menu next to the address bar and select the pin next to **Clockoli**.

An unpacked extension does not update automatically. After pulling changes, select **Reload** on the Clockoli card in `chrome://extensions`; refresh open GitHub tabs after content-script changes. See [Getting started](docs/getting-started.md) for the full setup flow and [CONTRIBUTING.md](CONTRIBUTING.md) for browser verification and release packaging.

## Support and security

- Report bugs and request features in [GitHub Issues](https://github.com/clockoli/clockoli/issues).
- Report security vulnerabilities privately as described in [SECURITY.md](SECURITY.md).
- For anything else, email [contact@clockoli.com](mailto:contact@clockoli.com).

### Local task resources

In Settings, connect the **Clockoli CLI bridge** folder. After an authorized
attribution sync, Activity and Top tasks can read the last seven local dates
of attributed work. To rebuild the view from saved matches and a recent
complete browser snapshot, use `clockoli attribution calendar`. This local
command neither contacts a model nor changes a timer.

Click a daily total or the 6 px strip on the right of a calendar day.
A solid segment shows a task-linked execution interval in the task color. A hollow point marks
an event with unknown duration. A dash indicates no measurement.
Every entry with overlapping AI work shows **Human** for the entry duration
and **AI** for execution on the same task during that interval. The day header
includes all attributed AI execution, including work outside human entries.
Shared runs count once in the day total. Select a badge for exact entry times
and the full task totals for the indicated reporting period.
Parallel execution can exceed elapsed time. Details identify the local export
time, native Codex turns, measured Hermes workers and derived parent intervals.
Parent time excludes measured child intervals and stops at the last verified
event for incomplete turns. It adds no session-level token estimates. The
calendar truncates each compact day label to minutes. Open it for seconds.

The extension reads only `task-work.v1.json` from the existing local bridge
with read permission. No model key or agent folder is needed for this view.
It requires a single matching destination, branch and login. Missing, stale
(over 24 hours), malformed and out-of-scope files are ignored. This partial
view excludes unmatched activity, matching costs, raw prompts and logs.
