# Advanced sync recovery

Clockoli keeps time changes locally until GitHub accepts them and helps resolve conflicts without losing queued work.

**Do not clear browser data or discard pending time unless you have confirmed it is saved elsewhere.**

## Sync and conflict review

Completed additions check the starting month, preceding day, any crossed month boundary, and active timer; running Starts check the starting and preceding-day files. Monthly records and the task index update atomically. Accepted entry dates and timezones remain unchanged, even after midnight or a timezone change. Overlaps and concurrent GitHub changes leave operations queued for review.

Open **Activity → Review sync issues**. The **Resolve time conflict** dialog shows affected entries; multiple conflicts share a selectable list. Expand **All queued changes** to inspect waiting operations. **Resolve blocking Start** and **Go to unresolved conflict** return to the change that needs attention.

Entries display local dates and HH:MM, but validation uses their exact saved timestamps. Background retries do not reset the selected resolution. If the reviewed time or a dependency changes, actions are disabled until **Recheck GitHub**. Unknown operations offer recheck and **Technical details**, never automatic deletion.

## Edit or delete overlapping time

For a stopped timer overlapping saved time, the dialog shows the saved entry and **Pending time · saved in this browser**. Each card has its own **Edit saved time / Edit pending time** and **Delete saved time / Delete pending time** actions.

- **Edit** opens the standard **Edit time** form: task, Start/End dates and times, description, and Non-billable. Editing pending time keeps its record ID and queues one corrected completion. Editing saved time uses a guarded GitHub update before retrying the pending timer. Both paths reject overlaps, changed GitHub records, and unsafe dependencies. Saved-entry actions require the reviewed record ID and file SHA; recheck GitHub before editing or deleting an unverified saved entry.
- **Delete** requires confirmation. Deleting pending time irreversibly removes its local Start/Stop only after checking GitHub history, the task index, and the active timer for an existing record. A saved entry is deleted with a guarded GitHub write; any linked queued edit is removed only after that succeeds. Unrelated work stays queued. If a record is already saved, depends on another change, or cannot be verified, deletion is blocked.

Unlike ordinary **Add time**, conflict edits try to sync immediately. Save blocks repeat submissions and closes after confirmation; failures keep corrected time locally queued. A stopped timer remains recoverable at the pre-save `appendMonthly` stage if GitHub confirms it has not been saved.

## Start-time conflicts

For `editActiveStart`, **Undo the start-time change** restores the original Start; **Start after the saved entry** moves it past the overlap when safe. A still-running timer offers **Adjust running timer Start** (Start only). A locally stopped timer offers the full **Edit pending time** form or a guarded **Delete pending time** instead. Retrying the same rejected Start does not resolve an overlap.

For a queued `startTimer`, **Start after previous entry** moves Start to the end of one overlapping entry when no other timer is running on GitHub. **Save as completed time** lets you choose the actual End even if the newer timer has already stopped; any running GitHub timer remains untouched. If the same timer already has a completed entry on GitHub, Activity shows the saved entry instead. **Confirm saved time** verifies its ID and task index, then removes only the obsolete local Start without changing GitHub. If the history and index disagree or another queued change depends on that Start, confirmation is unavailable. The completion is checked for overlaps and keeps its original ID. **Discard queued start** loses unsaved time and is allowed only after GitHub confirms that no completed record or active timer with that ID exists and no other queued change depends on the Start.

## Interrupted Stops and task switches

If `completeTimer` or `completeTimerAndStart` fails at `verifyActive`, `appendMonthly`, or `commitCompletion`, **Edit pending time** can recover the unsaved completion with its original ID; **Delete pending time** is a separately verified, destructive choice. A task switch keeps its next timer queued and checks it independently against GitHub.

If a queued Start has a matching queued Stop and the same completed record already exists in both GitHub history and the task index, Clockoli automatically acknowledges both operations after verifying their contents. Later edits and other queued work are preserved. If the completions differ, Activity shows both versions; **Keep saved time** requires explicit confirmation and keeps subsequent edits. **Recheck GitHub** starts a new verification even after a failed or empty result.

If the same unchanged timer is still running on GitHub, Clockoli automatically retries the original Stop. If it changed, **Retry Stop** saves the displayed pending interval after checking the current active timer, history, and task index. **Technical details** shows the original sync error. Later queued operations keep their order.

Recovery also preserves later queued switches when their timer chain can be verified; an unrelated local running timer blocks unsafe recovery. If the completion was already saved, **Confirm saved time** verifies an exact match in the monthly file and task index, then clears only the local conflict. The next timer stays queued. For a switch that already reached `clearActive` or `startNext`, **Recover queued next timer** resumes the verified next Start. No recovery may overwrite a newer GitHub active timer or save the same completion twice.

## Other queued operations

- `discardActive`: recheck and retry removal without deleting another running timer.
- `addTime` / `bulkAddTimes`: retry after verification, replan free intervals where available, or explicitly discard only after checking GitHub.
- `editEntry` / `editEntries`: compare original and pending records, retry guarded edits, or discard the queued edit.
- `deleteEntry`: retry deletion; cancellation is allowed only if the original record still exists in both the monthly file and task index.

Closing the dialog never discards queued time. Saved entries that already overlap switch Timeline and Calendar to **List** for ordinary editing; queued conflicts use **Review sync issues**.

## Related guides

- [Add and edit time](editing-time.md) — normal editing and adding workflows
- [Sync and offline work](sync.md) — background syncing, retry, and conflict behavior
- [Troubleshooting](troubleshooting.md#synchronization-and-conflicts) — symptoms and first recovery steps

A queued Start followed by active-timer edits, a Stop or task switch, and individual completed-time edits can be acknowledged without another write when the saved record and task index match a verified state of that lifecycle. Only the matching prefix is removed; later edits and a switch's next Start remain queued. Recovery checks every monthly partition for duplicate IDs and reuses unchanged blobs by path and SHA within a sync pass. The task index avoids unnecessary history scans for new Starts. A different saved version still requires review.
