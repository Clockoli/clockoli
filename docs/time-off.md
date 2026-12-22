# Time off

Use **Time off** to plan days away and see when teammates are absent. Your plans are saved as time entries in your GitHub repository.

![Clockoli Time off: annual team calendar with teammate avatars, year totals, daily details and upcoming plans](images/time-off.webp)

[View the screenshot at full size](images/time-off.webp).

## Set up time off tasks

Before anyone can plan time off, a **time repository administrator** must open **Settings → Time repositories → Time off tasks**, select an existing tracked task or paste its URL, and save. You can configure up to 100 task URLs in each repository. Other teammates can view these tasks but cannot change the shared list.

Clockoli recognizes time entries for those URLs as time off, including older entries. Each connected time repository can use different task URLs. The calendar combines the repositories you can access.

**Privacy:** Everyone with read access to a time repository can see time off dates, hours, task URLs and descriptions. Keep descriptions general; do not enter sensitive personal or medical details.

## See who is away

The calendar has one row per month and columns for days 1–31:

- **One person away:** their GitHub avatar appears on that day. **Several people away:** a number shows how many distinct people are away.
- **Your time off** has a yellow outline, even on days when other people are also away.
- **Past dates** are faded. **Today** has a distinct highlight. Small corner marks show weekends.

Hover over a date to see who is away in the panel on the right, with their hours and any description. Select a date to keep its details visible while you move to the panel. You can remove your own entry there, but not another person's.

Use **GitHub user** to find someone and show only their time off. Select **My time off** to see only yours; select it again to return to the team view. The **Taken** and **Planned** figures count distinct days for you, or for the selected GitHub user. Multiple entries on the same day count as one day.

Use the year arrows or **This year** to navigate. If you have several connected repositories with time off tasks, you can filter by **Time repository**. Clockoli caches completed years locally, so choose **Refresh** when you want the latest changes from GitHub.

## Plan your time off

1. **Select dates** in the calendar. Select a date again to deselect it. **Shift-click** a second date to add the weekdays in between; weekends can also be selected individually. The selection summary shows the dates you chose. Select **Clear selection** or press **Escape** outside a dialog to start over.
2. Select **Add time off (N days)**. The count includes only new days: dates where you already have your own time off, even in another connected repository, are skipped. The button is disabled if there are no eligible dates.
3. In the dialog, choose a **Time repository** and **Type** (the configured time off task), if more than one choice is available. Enter **Hours per day** (8 by default, from 0.25 to 24 in 15-minute steps), optionally a **Description**, and check **Non-billable** if the days should not be charged to clients. Time off is billable by default.
4. Check the displayed dates and select **Add time off**. The plan appears immediately in your calendar and **My upcoming time off**. Clockoli saves it in your browser first, then synchronizes with GitHub in the background. Teammates see the change after synchronization.

You can add up to **50 days** within a **500-day span** at once. Clockoli finds a free time slot for each selected day, starting at 09:00 when possible, without overlapping existing time entries. If it cannot fit the requested hours, it reports the problem instead of saving only part of the plan.

## Cancel or change time off

To remove **one entry**, hover over or select its date, then use the **trash icon** beside your entry in the daily details and confirm. If that entry was part of a longer plan, the other dates are kept.

To remove **several days**, select their dates in the calendar and choose **Delete time off (N days)**, then confirm. The button counts only selected days containing your own time off. It can remove past or future entries; other teammates' entries and unselected dates are not affected.

To **change dates or hours**, delete the affected entries and add a replacement plan. To change only the **Non-billable** status of an existing time off entry, use its entry in **Activity → List** or **Edit time**. There is no separate time off edit dialog or approval flow.

**My upcoming time off** lists your future plans as compact date ranges and total hours. Select a plan to highlight its dates in the calendar; this is a preview, not a selection for adding or deleting. Select it again or press **Escape** to clear the preview.

You do not need to wait for GitHub synchronization to remove newly added time off. Clockoli updates the local calendar immediately and synchronizes the changes in order.

## Notifications

Open **Settings → Time repositories → Time off notifications** to choose whether Clockoli should mention you when teammates plan, change or cancel upcoming time off. This preference is **on by default** for each participant, and each person can turn it off independently.

After a relevant change is committed to GitHub, Clockoli adds a comment to the commit mentioning eligible teammates who opted in. It includes the changed dates and hours, **not the description**. GitHub controls whether the mention appears in your Inbox, email or mobile notifications. Historical changes are not announced. If sending a comment fails, the saved time off is not rolled back.

## Reports, billing and synchronization

Time off is **Planned** until its recorded end time and **Taken** afterward. Both count in tracked hours and days. Time off is **billable by default** at the applicable client rate, including when the time off task is not part of that client's project. **Non-billable** time off still appears in the calendar and reports, but adds no invoice charges. Use **Reports → Time type** to separate work from time off. See [Reports](reports.md) and [Invoicing](invoicing.md).

Changes are kept locally while offline or waiting to sync. If a GitHub change conflicts with another edit, review the issue in **Activity → Review sync issues**. A cached team calendar may be out of date until you choose **Refresh**. See [Sync and offline work](sync.md).

Clockoli helps you track availability; it does **not** manage holiday allowances, leave requests, approvals or company policies.
