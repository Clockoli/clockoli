# Git AI analytics in the extension

Activity and Top tasks read AI Record v1 from the configured private personal
branches. The repository, account and branch are selected by the existing
tracking configuration. The browser obtains filenames from one commit tree
and caches parsed files by blob SHA in extension-local IndexedDB. Ref ETags
avoid tree reads when the branch has not changed. The reader replaces the
snapshot after validating all changed blobs and shared measurement edges.
Temporary network errors may use the last snapshot under the same authorization.
The regular Activity and Top tasks refresh covers AI changes even when the CLI
or its computer is offline.

A first read must inspect the branch's AI blobs because the v1 file list contains
no execution bounds or index of cross-day measurement references. The browser
then limits the presentation to the requested dates. Measurement keys are
unique within a verified personal branch. Execution totals use operation
completion, while the calendar strip and AI elapsed time use confirmed
intervals clipped to the display range. Human time and billing use their
existing records and calculations.

Activity task details provide an expandable model breakdown. The personal Task Explorer filter keeps full resources for each matching task.
The extension displays the exact validated model identifier present in the
record. Unknown and mixed measurement models keep their own buckets. A shared
session counter appears once in the relevant totals without allocation to a
request; a model label on a usage row alone cannot identify the model for an
execution interval. See [Personal AI Analytics](ai-analytics.md) for coverage and cost semantics.

The legacy bridge implementation remains available for rollback. The normal
analytics reader has no bridge fallback. To roll back an unpacked deployment,
restore the previous source revision at the same unpacked extension path and
reload Clockoli in Chrome. This retains its extension ID, account and tracking
state.
