# Personal AI Analytics

**Task Explorer** uses one point per canonical GitHub issue or pull request. Set a period, filter by repository or task name, then select points to compare whole-task resources. A model filter finds tasks that used that model and preserves their other resources. Clustered points open a task picker. Tasks with missing axis values can still be selected through the main picker. Activity shows the same resource definitions for the displayed calendar period. The human entry badge retains entry-level overlap.

## Measurement semantics

- **Human tracked time** sums completed human records clipped to the period. It stays separate from AI execution. There is no estimated human time by model.
- **Human turns** counts deduplicated, published user observations for the supported native agents. The CLI publishes an opaque request key tied to the user observation and native session. Worker operations, API responses, and session counters do not add turns. A request marker in the selected period provides the denominator. Activity linked only through an out-of-period observation may have measured resources with an unavailable turn count. A complete Git read with no published AI observations for a human-only task shows zero published turns. That count cannot establish total untracked activity.
- **AI execution** adds the durations of confirmed operations by completion time. Intervals can overlap. The calendar still draws the actual interval strips. Derived prefixes and unavailable records retain their coverage limitations.
- **Native tokens** sums the published total category by unique measurement key. Model-less measurements stay in an Unknown model bucket. Shared measurements appear once per linked task and must not be summed across the comparison. Session totals stay attached to tasks without per-turn allocation.
- **Per-turn ratios** divide deduplicated task tokens, cumulative execution, or estimated cost by all confirmed human interactions in the same scope. A session counter or shared measurement can contribute once without allocation to individual turns when all its published request dependencies are in scope. Resources may be partial. A missing denominator or a measured resource that depends on turns outside the selected population leaves that ratio unavailable. Model-level turns still require separate model evidence.
- **All recorded history** uses the existing authorized Git history reader and its normal read limits. It applies the same scope to task discovery, comparison, and ratios. It covers published records, with no assumption about unpublished or deleted activity.

## Estimated API cost

The existing optional OpenRouter host grant enables a single anonymous catalog GET. The service worker caches normalized public rates for seven days. Only the fixed catalog URL reaches OpenRouter. Calculation and matching run locally. Task data and usage are absent from the request. A failure retains last-known prices where available, delays retry for one hour, and leaves analytics working offline.

Exact catalog IDs, canonical version slugs and unambiguous bare names match locally. Variant prices apply only to an exact variant ID. The calculator reconciles non-cached input, cache reads, cache writes and output against the native total. Inclusive reasoning stays within output. A published per-response measurement can apply a supported context threshold. Aggregate counters and unrepresented specialized conditions use a disclosed approximate token-price estimate. Missing usage or rates yields a partial or unavailable estimate with priced coverage, rather than an implied zero. Historic tasks use the displayed catalog snapshot date. The estimate does not represent a subscription charge or actual bill.

Personal analytics reads the verified personal Git branch through the existing worker and immutable blob cache. Reports and team tracking retain their own workflows. The same Git history is available while the CLI is offline.
