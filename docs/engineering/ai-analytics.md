# Personal AI Analytics

**Task Explorer** uses one point per canonical GitHub issue or pull request. Set a period, filter by repository or task name, then select points to compare whole-task resources. A model filter finds tasks that used that model and preserves their other resources. Clustered points open a task picker. Tasks with missing axis values can still be selected through the main picker. Activity shows the same resource definitions for the displayed calendar period. The human entry badge retains entry-level overlap.

## Measurement semantics

- **Human tracked time** sums completed human records clipped to the period. It stays separate from AI execution. There is no estimated human time by model.
- **Human turns** counts deduplicated, published user observations for the supported native agents. The CLI publishes an opaque request key tied to the user observation and native session. Worker operations, API responses, and session counters do not add turns. A request marker in the selected period provides the denominator. Activity linked only through an out-of-period observation may have measured resources with an unavailable turn count. A complete Git read with no published AI observations for a human-only task shows zero published turns. That count cannot establish total untracked activity.
- **AI execution** adds the durations of confirmed operations by completion time. Intervals can overlap. The calendar still draws the actual interval strips. Derived prefixes and unavailable records retain their coverage limitations.
- **Native tokens** sums the published total category by unique measurement key. Model-less measurements stay in an Unknown model bucket. Shared measurements appear once per linked task and must not be summed across the comparison. Session totals stay attached to tasks without per-turn allocation.
- **Per-turn ratios** require compatible resources and user observations for the same cohort. A session-only token counter or an out-of-period request suppresses the affected ratio. A model turn is counted only when an in-period request has measured time and usage pointing exclusively to that model. Other requests are not allocated across models.

## Estimated API cost

The existing optional OpenRouter host grant enables a single anonymous catalog GET. The service worker caches normalized public rates for about one day. Only the fixed catalog URL reaches OpenRouter. Calculation and matching run locally. Task data and usage are absent from the request. A failure retains last-known prices where available and leaves the analytics working.

Exact catalog IDs, canonical version slugs and unambiguous bare names match locally. Variant prices apply only to an exact variant ID. The calculator reconciles non-cached input, cache reads, cache writes and output against the native total. Inclusive reasoning stays within output. A published per-response measurement can apply a supported context threshold. Aggregate counters and unrepresented specialized conditions use a disclosed approximate token-price estimate. Missing usage or rates yields a partial or unavailable estimate with priced coverage, rather than an implied zero. Historic tasks use the displayed catalog snapshot date. The estimate does not represent a subscription charge or actual bill.

Personal analytics reads the verified personal Git branch through the existing worker and immutable blob cache. Reports and team tracking retain their own workflows. The same Git history is available while the CLI is offline.
