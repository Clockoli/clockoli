# Time off

Open **Time off** to see when teammates are away, browse the whole year, and add or remove your own time off directly from the calendar.

## Configure the team

Under **Settings → Time repositories → Time off tasks**, an administrator can choose existing tracked tasks by title/URL or paste a task URL. Up to 100 URLs can be configured per repository. Other members can see the list, but only admins can change it. Shared settings are stored in .clockoli/time-off.json on the repository's default branch.

Configuring a time off task also classifies its historical time entries as time off. Task URLs and descriptions are visible to anyone with repository read access, so avoid private medical or personal details.

## Year calendar and daily details

The annual calendar shows **12 month rows**. Days with exactly one teammate away show their **GitHub avatar**; days with multiple absences show the number of distinct people away. All dates before today are strongly faded and subtly hatched, including days without any time off. Your own time off has a bright yellow outline. In the current year, today's day number and exact date have a matching high-contrast fill. The cell still shows the avatar or number of people away, and the normal selection and own-time-off indicators remain visible. Other dates retain their normal colors, including adjacent days and the same day number in other months. Small corner marks identify Saturdays and Sundays without changing the absence colors. Month names stay visible when the calendar is scrolled horizontally.

**Hover over a day** to see the list of teammates in the right panel instantly, including the weekday. **Clicking a day** also selects it for new time off and pins its details until the pointer leaves the calendar. When not inspecting the calendar or using the day details panel, the panel returns to today's date or the last explicitly clicked date. Moving the pointer into the details panel keeps the inspected date available for deletion. The right panel shows each person's small GitHub avatar, name, hours on the right, optional description, and a delete icon only for your own saved records. There are no separate Planned/Taken count headings or task titles in the day details.

Above the calendar, type a GitHub username to see autocomplete suggestions from the locally loaded time off records and connected account. Select a suggestion to show **only that user's time off** in the year grid and daily details; use the **×** control to show everyone again. Searching makes no GitHub API requests. The year totals at the top right show the number of **distinct days taken and planned** by the selected user, or **your own** days when nobody is selected. If a day has multiple entries, it counts once; a day with any unfinished time off is counted as planned. The time-repository filter also applies to these totals. The **My time off** toggle is checked when the calendar is filtered to your own entries; click it again to show everyone. Choosing another GitHub user switches off the toggle and displays that user's name next to the totals.

Navigate between years, filter by time repository, or choose **This year**. Successful year scans are cached locally in IndexedDB, and revisiting a year does not make another GitHub request. **Refresh** is the explicit way to fetch updated data. Caches are scoped to the account and configured time repositories; changing time off settings invalidates them. Incomplete remote reads show a warning and do not replace a complete cached year.

## Add time off

1. Click one or more dates in the annual calendar. Click a selected day again to remove it from the selection. You can also **Shift-click** a range of weekdays; weekends can be selected individually. The selection summary next to the Add and Delete buttons shows the number of selected days and their exact dates, combining consecutive dates into ranges without including skipped days. Choose **Clear selection** or press Escape outside a dialog to deselect all dates, including selections made in other years.
2. **Add time off (N days)** counts only selected dates where **you do not already have time off**, including across your connected time repositories. Dates where you already have time off stay selected for possible deletion, but do not increase Add's count. If all selected dates already have your time off, Add stays disabled and its tooltip explains why.
3. Click **Add time off** to open a short dialog containing **only eligible new dates**. Choose the **Time repository** and **Type** (configured time off task) when there is more than one option. Clockoli automatically selects the only available repository or task and hides its selector. Set **Hours per day** (8 by default) and an optional **Description**. The selected dates are shown for confirmation; there is no second calendar or manual start time.
4. Save. Clockoli immediately queues the complete plan locally. Your teammates will see it after GitHub synchronization. Up to 50 days across a 500-day span can be saved together.

Clockoli automatically chooses a free continuous interval, preferring 09:00 or the next available slot later that day. If neither fits, it uses the latest earlier start that fits within the same local day. It checks local time immediately and verifies against GitHub when syncing. If the requested hours cannot fit, it reports a conflict and avoids overlapping or partially saving the plan.

## Remove a day

Hover over or click a day with your own saved time off. In the right-hand details, use the **trash icon beside your entry**, then confirm. **Only that one entry is removed**, even if it belongs to a group spanning many days.

To remove several dates at once, select days in the year calendar. If one or more selected days contain your own saved time off, a **Delete time off (N days)** button appears alongside Add. The count is the number of selected dates with **your own** time off, not all selected dates or the number of underlying entries. Confirm to delete all your time off entries for those dates, including historical and future entries. Other dates in your time off groups and everyone else's time off remain untouched. You can delete a newly added time off entry **immediately**, even while its creation is still pending in the local queue. The calendar updates at once; dependent add/delete operations are replayed in order during background synchronization. If a GitHub conflict occurs, it remains visible for recovery rather than blocking your next action.

For each repository, the batch is queued locally and saved in **one guarded atomic GitHub commit**, checking the exact task, group ID and timestamps of every targeted entry. If your selection includes multiple repositories, each repository gets its own atomic operation; a failure in one is reported instead of hiding partial success. The **My upcoming time off** list shows compact date ranges and hours, omitting repeated month names and the current year when unambiguous (for example, Dec 3–4, 7–11, 14–16). Nonconsecutive dates remain separate and ranges across years retain their year labels. Click a plan to highlight its dates in the calendar without selecting them for adding or deleting time off; click again or press Escape to clear the preview. There is no separate Past time off list or editing flow.

## Notifications through GitHub

In **Settings → Time repositories → Time off notifications**, each participant can choose whether to receive notifications when teammates plan, change or cancel upcoming time off. This preference is enabled by default, including for existing participants, and saved in `.clockoli/preferences.json` in the user's own personal branch. No repository administrator approval or extra GitHub App permissions are needed. A restored branch owned by another GitHub account cannot change that owner's preference or send on their behalf.

After a time off calendar operation or a change to upcoming time off through Activity is successfully committed, Clockoli publishes one comment on that commit, mentioning the opted-in teammates in the same repository (excluding the author). It uses verified personal branch identities and current repository access, excluding former teammates even if their storage branch remains. Notifications contain the affected dates, days and hours, but never the private description. Historical changes and changes that do not affect availability are not announced. GitHub determines whether the mention is delivered by email, in its Inbox or through its mobile app. Disabling the Clockoli preference stops explicit mentions; it does not change independent GitHub watch or subscription settings.

The notification queue is separate from pending time writes. A failed comment never rolls back saved time off. Clockoli checks for an operation marker before posting and records the attempt durably; after an ambiguous response it checks for the existing comment rather than blindly posting again. This avoids duplicates in normal retries but can leave a notification undelivered if GitHub cannot confirm the outcome. GitHub does not offer a global idempotency key for commit comments, so exactly-once delivery across independently restored copies is not guaranteed. Delivery errors can be checked in the notification settings. No issues, actions, or separate server are required.

## Reporting and billing

Time off is **Planned** until its end timestamp and then becomes **Taken**. Only taken time off contributes to tracked-time totals; time off is never billable. Reports includes Work / Time off / Planned totals and the Time type filter. Exports include the time type, and Top tasks excludes time-off tasks from working-time rankings.

Clockoli does not manage allowances, holiday policies, requests or approvals.
