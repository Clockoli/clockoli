# AI Analytics

The extension’s **AI Analytics** page provides Overview, Tasks, Agents & Models, and Timeline. Its Git data, scopes, and time and token arithmetic are shared with Activity. Choose a date preset or a custom range of up to 366 days, then filter by person, task repository, task, agent, or reported model. The page follows the Reports timezone preference. Activity links retain the calendar’s local date basis.

**People** initially shows the signed-in account’s connected storage. **Team activity** discovers personal branches through the same branch-metadata validation as Reports. A teammate can be selected after discovery. Team reads require the existing repository grant and a valid branch ownership marker. PAT mode remains personal. An interactive read skips team expansion if a time repository has more than 24 verified personal branches and identifies the result as partial. The repository filter uses the work item’s GitHub repository; multiple configured time repositories can contribute to the same canonical task.

## Metric catalog

| UI metric | Calculation and evidence | Scope and limits |
|---|---|---|
| Human tracked | Sum of completed human record intervals, clipped to the period. | Date, person, repository and task scope applies. Agent and model filters never allocate human time. The active timer remains in Activity. |
| AI execution | Sum of native `ai.execution`, with completion-time membership. | Count each measurement key once. Aggregate-only execution contributes without placement on the timeline. |
| AI elapsed | Union of confirmed timestamped intervals, clipped to the period. | The team view unions all users. Sum of individual elapsed separately unions each user before summing. |
| Native tokens | Sum of native reported totals by unique measurement key. | Request and session totals retain their original scope. Input excluding cache reads, cache reads, cache writes, output and reasoning remain distinct. Reasoning can be part of output. |
| AI requests | Deduplicated logical request IDs observed in the period or linked to in-period measurements. | Model counts include requests supported by model-level resources. A request can appear under multiple models and tasks. The global count is deduplicated. |
| AI-assisted tasks | Canonical tasks linked to selected published activity, including tasks with zero human time. | Assisted share uses the number of distinct tasks with completed human time as its denominator. |
| AI during / outside tracked time | Intersection / difference of the timestamped AI union and the union of tracked human work in the selected context. | Same-task overlap intersects only linked tasks within the same owner/storage scope. Team “any tracked work” includes all selected members. Outside time describes tracking overlap. |
| Human with / without AI | For each person, union tracked intervals, intersect with the scoped AI union, then sum the durations. | Percentages use the sum of individual human interval unions. The human tracking KPI uses the recorded sum, including explicitly overlapping human records. |
| AI execution / human tracked | Measured AI execution divided by completed human tracked time. | Undefined at a zero or unknown denominator. |
| Parallel execution | Sweep timestamped interval boundaries after unioning each request or agent. | Peak requests use intervals with a verifiable single owner request. Peak agents use distinct agent types. Average requests uses the elapsed interval union of the comparable request population. |
| Activity heatmap | Assign elapsed time to weekday/hour in the reporting timezone, respecting DST and midnight. | Uses unions of timestamped intervals with no time-of-day estimate for aggregate-only usage. |
| Median, mean and P90 | Statistics of confirmed timestamped durations grouped by observed logical request. | Derived from the measured subset, not whole-session or inferred request envelopes. A missing cohort is shown as unavailable. |
| Tokens per request / execution hour | Native totals per compatible set of requests or per measured execution hour. | Shown only with compatible populations. Shared measurements and session-level totals are excluded from these ratios. |
| Measured input cache share | Cache reads ÷ (cache reads + non-cached input). | Only measurements with both counters qualify. Shown per agent. It does not estimate costs. |
| Period comparison | Same filters applied to the immediately preceding range of the same number of calendar days. | Percentage is unavailable with a zero denominator or incomplete scope. Calendar days account for timezone changes. |

Missing values are shown as a dash with contextual labels. Model names are the exact published identifiers. **Unknown** covers missing model identifiers and **Multiple models · unallocated** preserves execution that could not be split. A resource shared by tasks appears in each linked task’s detail once; global totals count it once. Technical charts and insights are deterministic.

## Implementation

- `service-worker.js` delegates personal and approved team branch reads to the existing Git reader. The page requests one envelope covering the selected and preceding periods. It receives only canonical work references, normalized resources, and completed human intervals.
- `ai-work.js` provides the shared period clipping, interval union summary, and integer-token summation used by Activity and Analytics. `ai-analytics.js` derives analytics-specific overlap, daily/hourly groupings, cohort metrics, and concurrency.
- `src/analytics/` owns presentation. Tab navigation, task details, sorts, and filters reuse the loaded envelope. Freshness hooks recheck Git on visible activity, and unchanged blobs remain cached through the existing reader. No new data store, authentication mechanism or matching step is involved.
