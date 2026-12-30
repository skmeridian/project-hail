-- The account for asking Hail, for people and their AI assistants.
--
-- An administrator of the database runs this once after `hail migrate`, and
-- again after an update of Hail. It can be repeated.
--
--   psql "$HAIL_DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/postgres/reader.sql
--
-- It makes the role `hail_reader` and the schema `hail_read` with one view
-- for each table that `hail status` reads. The views have the names of the
-- tables and hold only what an answer may contain: names of repositories,
-- commits, times, counts, and codes and names of tools from closed lists. The
-- role may read the views and nothing else, so no payload, error, patch,
-- prompt, comment, finding or name of a person can be read with it.
--
-- Then give each reader an account of their own, with a password that is used
-- nowhere else:
--
--   CREATE ROLE status_alice LOGIN PASSWORD '...' IN ROLE hail_reader;
--
-- and put its connection string into HAIL_READ_DATABASE_URL.
--
-- A migration that changes a column behind a view is refused by Postgres. Run
-- `DROP SCHEMA hail_read CASCADE`, migrate, and run this file again.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hail_reader') THEN
    CREATE ROLE hail_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hail_publisher') THEN
    CREATE ROLE hail_publisher NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;
GRANT hail_reader TO hail_publisher;

-- The one way in for changes from the website: `hail publish-status` may hand
-- one over and do nothing else with it. Readers cannot.
CREATE SCHEMA IF NOT EXISTS hail_site;
CREATE OR REPLACE FUNCTION hail_site.keep(change_id uuid, change_raw text, change_signature text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('hail.site_change.queue', 0));
  IF EXISTS (SELECT 1 FROM site_change WHERE id = change_id) THEN
    RETURN false;
  END IF;
  IF (SELECT count(*) FROM site_change WHERE state = 'waiting') >= 200 THEN
    RETURN false;
  END IF;
  INSERT INTO site_change (id, raw, signature) VALUES (change_id, change_raw, change_signature)
    ON CONFLICT (id) DO NOTHING;
  RETURN FOUND;
END
$$;
-- It runs with the rights of its owner, so it looks only where Hail's tables are.
DO $$
BEGIN
  EXECUTE format('ALTER FUNCTION hail_site.keep(uuid, text, text) SET search_path = %I, pg_temp', current_schema());
END
$$;
REVOKE ALL ON SCHEMA hail_site FROM PUBLIC;
REVOKE ALL ON SCHEMA hail_site FROM hail_reader;
REVOKE ALL ON FUNCTION hail_site.keep(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION hail_site.keep(uuid, text, text) FROM hail_reader;
GRANT USAGE ON SCHEMA hail_site TO hail_publisher;
GRANT EXECUTE ON FUNCTION hail_site.keep(uuid, text, text) TO hail_publisher;

-- The same for the site on this computer, which has no store of its own.
CREATE OR REPLACE FUNCTION hail_site.keep_here(change_id uuid, change_raw text, change_signature text, change_before text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  change_account text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('hail.site_change.queue', 0));
  IF EXISTS (SELECT 1 FROM site_change WHERE id = change_id) THEN
    RETURN 'kept';
  END IF;
  change_account := change_raw::jsonb ->> 'account';
  IF (SELECT count(*) FROM site_change
      WHERE before IS NOT NULL AND state = 'waiting' AND received_at > now() - interval '1 hour') >= 50
     OR (SELECT count(*) FROM site_change WHERE state = 'waiting') >= 200 THEN
    RETURN 'full';
  END IF;
  IF (SELECT count(*) FROM site_change
      WHERE before IS NOT NULL AND received_at > now() - interval '1 hour'
        -- Another row may hold a text that is no JSON, and must not stop this one.
        AND CASE WHEN before IS NOT NULL THEN raw::jsonb ->> 'account' END = change_account) >= 20 THEN
    RETURN 'too-many';
  END IF;
  INSERT INTO site_change (id, raw, signature, before)
    VALUES (change_id, change_raw, change_signature, COALESCE(change_before, '[]'))
    ON CONFLICT (id) DO NOTHING;
  RETURN 'kept';
END
$$;
DO $$
BEGIN
  EXECUTE format('ALTER FUNCTION hail_site.keep_here(uuid, text, text, text) SET search_path = %I, pg_temp', current_schema());
END
$$;
REVOKE ALL ON FUNCTION hail_site.keep_here(uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION hail_site.keep_here(uuid, text, text, text) FROM hail_reader;
GRANT EXECUTE ON FUNCTION hail_site.keep_here(uuid, text, text, text) TO hail_publisher;

-- Publisher-only configuration and outcome facts. Raw signed requests stay hidden.
CREATE OR REPLACE VIEW hail_site.runtime_config AS
  SELECT key, value FROM runtime_config WHERE key = 'site.settings';
CREATE OR REPLACE VIEW hail_site.site_change AS
  SELECT id, state, reason, received_at, settled_at FROM site_change;
CREATE OR REPLACE VIEW hail_site.asked_here AS
  SELECT id, raw, before, state, reason, received_at, settled_at
  FROM site_change WHERE before IS NOT NULL AND received_at >= now() - interval '30 days';
REVOKE ALL ON ALL TABLES IN SCHEMA hail_site FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA hail_site FROM hail_reader;
GRANT SELECT ON hail_site.runtime_config, hail_site.site_change, hail_site.asked_here TO hail_publisher;

CREATE SCHEMA IF NOT EXISTS hail_read;

-- The reason codes of Hail. Written by `pnpm reader:write` from
-- src/core/statusReasons.ts, and a test compares the two.
CREATE OR REPLACE FUNCTION hail_read.known(value text) RETURNS boolean LANGUAGE sql IMMUTABLE AS
$$ SELECT value = ANY ('{
account-busy,
agent-paused,
agent-reads-outside,
all-carried,
already,
already-armed,
already-merged,
already-queued,
already-requested-failed,
already-requested-pending,
already-requested-rate-limited,
already-requested-stale,
already-requested-transient,
already-requested-unreadable,
already-shadowed,
approval-at-head-failed,
approval-at-head-pending,
approval-at-head-rate-limited,
approval-at-head-stale,
approval-at-head-transient,
approval-at-head-unreadable,
approvals-after-push,
approvals-missing,
attempts-exhausted,
auth,
author-untrusted,
base-branch-failed,
base-branch-pending,
base-branch-rate-limited,
base-branch-stale,
base-branch-transient,
base-branch-unreadable,
base-changed,
base-changes-lost,
base-changes-uncompared,
base-drift-unknown,
base-not-allowed,
base-stacked,
behind-base,
behind-base-human,
blocking-findings,
branch-head-differs,
branch-rule-refused,
branch-updated,
budget,
budget-agent_runs,
budget-cost_usd,
budget-exhausted,
budget-failed,
budget-pending,
budget-rate-limited,
budget-rounds,
budget-stale,
budget-tokens,
budget-transient,
budget-unreadable,
budget-wall_clock,
build-agent-blocked,
build-agent-failed,
build-agent-interrupted,
build-agent-too-large,
build-already-done,
build-attempts-used,
build-base-conflict,
build-base-moved,
build-base-unread,
build-branch-names-used,
build-branch-taken,
build-building,
build-checks-failed,
build-checks-unread,
build-closes-other-issues,
build-disabled,
build-done,
build-failure-repeated,
build-has-pull-request,
build-held,
build-interrupted,
build-label-gone,
build-look-failed,
build-merge-unread,
build-merged,
build-merged-elsewhere,
build-needs-approval,
build-new-round,
build-no-agent,
build-no-budget,
build-no-change,
build-no-change-partial,
build-no-commit,
build-no-place,
build-no-room,
build-no-usable-answer,
build-no-usable-plan,
build-not-a-part,
build-not-next,
build-not-opted-in,
build-not-proven,
build-not-startable,
build-open,
build-open-count-unread,
build-opening,
build-opening-stuck,
build-opted-in,
build-over-limit,
build-parent-closed,
build-parent-gone,
build-parent-not-opted-in,
build-part-missing,
build-part-row-conflict,
build-part-stopped,
build-part-too-big,
build-part-waiting,
build-parts-at-work,
build-paths-unread,
build-paused,
build-plan,
build-plan-approval,
build-plan-outdated,
build-plan-unclear,
build-plan-unusable,
build-planned,
build-planner-failed,
build-planner-interrupted,
build-policy-refused,
build-proof-approver-unread,
build-proof-failed,
build-proof-pending,
build-proof-rate-limited,
build-proof-stale,
build-proof-transient,
build-proof-unread,
build-proof-unreadable,
build-protected-path,
build-publish,
build-pull-closed,
build-pull-declined,
build-pull-goes-on,
build-pull-gone,
build-pull-refused,
build-pull-reopened,
build-push-denied,
build-push-refused,
build-question,
build-rank-unread,
build-ready,
build-result-lost,
build-retry-later,
build-row-moved,
build-runs-lost,
build-saved,
build-scan-incomplete,
build-secret-found,
build-size-unread,
build-split,
build-split-approval,
build-split-created,
build-split-done,
build-split-paused,
build-split-proposed,
build-split-unsupported,
build-stopped,
build-text-changed,
build-turns-spent,
build-unchecked,
build-unproven,
build-unsupported,
build-work-too-large,
change-superseded,
changes-requested,
changes-without-findings,
check-declined,
check-failed,
check-fails-on-base,
check-fails-without-fix,
check-not-compared,
checkout-unreadable,
checkouts-left,
checks-failed,
checks-green,
checks-green-failed,
checks-green-pending,
checks-green-rate-limited,
checks-green-stale,
checks-green-transient,
checks-green-unreadable,
checks-head-mismatch,
checks-missing,
checks-need-human,
checks-not-configured,
checks-not-reported,
checks-not-run,
checks-other-workflow,
checks-pending,
checks-red,
checks-reported,
checks-rerun,
checks-rerun-exhausted,
checks-rerun-unavailable,
checks-stuck,
checks-timeout,
checks-transient,
checks-unreadable,
checks-workflow-changed,
checks-workflow-differs,
checks-workflow-outdated,
checks-wrong-head,
ci-scripts-pending,
claims-abandoned,
claims-untestable,
clean,
closed,
command-role-unread,
comment-gone,
commit-not-recorded,
commits-not-signed,
condition-not-composed,
conflict,
conflict-protected,
consent-failed,
consent-off,
consent-pending,
consent-rate-limited,
consent-stale,
consent-transient,
consent-unreadable,
contains-base,
decision-unanswered,
decline-rejected,
denied,
draft,
drift-leave,
drift-proceed,
drift-require-human,
drift-unknown,
dry-run,
duplicate-command,
eligibility-unverified,
email-push-refused,
external-agent-approved,
external-agent-changes,
external-agent-declined,
external-agent-unavailable,
external-agent-waits,
external-changes,
external-declined,
external-limited,
external-missing,
external-no-late-findings,
external-not-configured,
external-parked,
external-pending,
external-review-failed,
external-review-pending,
external-review-rate-limited,
external-review-stale,
external-review-transient,
external-review-unreadable,
external-stale,
external-stalled,
external-unreadable,
facts-changed,
facts-changed-often,
failed,
failed-again,
file-list-truncated,
file-list-unreadable,
findings-not-decreasing,
findings-open,
fix-answer-not-posted,
fix-answered,
fix-pushed,
fix-shadowed,
fix-test-not-seen,
fix-too-large,
fix-unusable-retry,
fixer-no-change,
foreign-commit,
foreign-pull,
forge-forbidden,
forge-not-found,
forge-not-mergeable,
forge-protection-refused,
fork-head,
freeze,
gate-failed,
gate-not-configured,
gate-pass,
gate-pending,
gate-rate-limited,
gate-stale,
gate-transient,
gate-unreadable,
granted,
granter-untrusted,
handler-error,
head-moved,
head-unknown,
held-in-queue,
held-not-left,
hold,
hold-cleared,
hold-failed,
hold-lifted,
hold-pending,
hold-rate-limited,
hold-reminder,
hold-stale,
hold-transient,
hold-unreadable,
host-rules-bypass,
host-rules-failed,
host-rules-pending,
host-rules-rate-limited,
host-rules-stale,
host-rules-transient,
host-rules-unreadable,
human-review-failed,
human-review-pending,
human-review-rate-limited,
human-review-stale,
human-review-transient,
human-review-unreadable,
in-merge-queue,
instruction-pending,
internal-error,
invalid-notice,
issue-absent,
issue-closed,
issue-facts-unread,
issue-is-pull,
issue-repository-moved,
issue-repository-unknown,
issue-unreadable,
kill-switch,
kill-switch-failed,
kill-switch-off,
kill-switch-pending,
kill-switch-rate-limited,
kill-switch-stale,
kill-switch-transient,
kill-switch-unreadable,
kind-retired,
known-failures-wait,
last-pusher-unknown,
lifted,
limit-external-max-rounds-per-head,
limit-external-max-rounds-per-pr,
limit-external-max-unanswered-per-head,
limit-external-max-unanswered-per-pr,
limit-file-max-lines,
limit-fix-max-changed-lines-per-round,
limit-fix-max-growth,
limit-fix-max-rounds-per-head,
limit-fix-max-rounds-per-pr,
limit-max-elapsed,
limit-pr-max-changed-lines,
limit-pr-max-files,
limit-review-max-rounds-per-head,
limit-review-max-rounds-per-pr,
limit-update-max-attempts-per-file,
limit-update-max-rounds-per-pr,
lockfile,
loop-governor,
lost-again,
lost-base-changes-failed,
lost-base-changes-pending,
lost-base-changes-rate-limited,
lost-base-changes-stale,
lost-base-changes-transient,
lost-base-changes-unreadable,
manual,
markers-left,
measured,
merge-already-done,
merge-armed,
merge-config-invalid,
merge-dry-run,
merge-enqueued,
merge-freeze,
merge-marked-ready,
merge-merged,
merge-method-not-allowed,
merge-mode,
merge-outcome-unknown,
merge-queue-closed,
merge-queue-required,
merge-queue-unknown,
merge-queued,
merge-rejected,
merge-shadowed,
merge-turn,
merge-turn-over,
merge-unconfirmed,
merge-waited,
merge-waited-often,
mergeability-unknown,
mergeable-failed,
mergeable-pending,
mergeable-rate-limited,
mergeable-stale,
mergeable-transient,
mergeable-unreadable,
merged,
merged-other-head,
mode-unsupported,
new-comments,
no-answer,
no-change,
no-check,
no-checks-allowed,
no-checks-configured,
no-comment,
no-conflict,
no-consent,
no-fixer,
no-handler,
no-hold,
no-merge-executor,
no-push,
no-repository,
no-result,
no-review-at-head,
no-review-role,
no-such-reviewer,
no-thread,
no-usable-runner,
no-verdict-at-head,
no-worker-for-external-agent,
no-worker-for-external-review,
no-worker-for-fixer,
no-worker-for-internal-review,
no-worker-for-measure,
no-worker-for-merge,
no-worker-for-resolve-conflict,
no-worker-for-scan,
no-worker-for-update-branch,
not-a-command,
not-available-for-an-unpushed-commit,
not-configured,
not-measured-yet,
not-now,
not-open,
not-opted-in,
not-owned,
not-published,
not-text,
not-visible-yet,
nothing-follows,
nothing-to-fix,
nothing-to-scan,
on-editor-not-trusted,
on-editor-unknown,
on-hidden,
on-not-allowed,
on-rate-limited,
on-role-too-low,
on-role-unread,
only-minor-findings,
open-failed,
open-pending,
open-rate-limited,
open-stale,
open-transient,
open-unreadable,
opted-out,
oscillation,
outcome-unknown,
outdated,
outside-conflict,
outside-window,
own-account-unknown,
ownership-lost,
pause-cleared,
pending-instruction-failed,
pending-instruction-pending,
pending-instruction-rate-limited,
pending-instruction-stale,
pending-instruction-transient,
pending-instruction-unreadable,
policy-error,
policy-invalid,
policy-never,
policy-require-human,
posted,
pr-closed,
pr-gone,
pr-not-open,
provider-auth,
provider-outdated,
provider-usage-exhausted,
pull-closed,
pull-number-differs,
pull-request-failed,
pull-request-pending,
pull-request-rate-limited,
pull-request-stale,
pull-request-transient,
pull-request-unreadable,
push-permission-unknown,
push-refused,
queue-ahead-not-passed,
queue-base-behind,
queue-base-conflict,
queue-changes-requested,
queue-check-pending,
queue-entry-gone,
queue-entry-unreadable,
queue-entry-wrong-head,
queue-evicted,
queue-failed,
queue-failed-at-head,
queue-failure-open,
queue-look,
queue-not-left,
queue-pending,
queue-rate-limited,
queue-removal-unclear,
queue-repair-limit,
queue-rerun,
queue-reviews-not-passed,
queue-stale,
queue-stuck,
queue-transient,
queue-unmergeable,
queue-unreadable,
queued-twin,
rate-limited,
rate-limited-too-long,
re-read-failed,
read-transient,
rebase-loses-signatures,
recorded-pull-missing,
refused,
repaired-pass,
repeated-finding,
replan-build-failed,
replan-not-built,
repo-not-configured,
repository-not-listed,
request-gone,
requeue-limit,
required-stage-off,
required-unbound,
required-unread,
required-unreadable,
required-workflow,
result-missing,
resumed,
retries-exhausted,
retry-brake,
review-advisory,
review-advisory-unusable,
review-changes,
review-check,
review-check-not-published,
review-not-configured,
review-pass,
review-policy-failed,
review-policy-pending,
review-policy-rate-limited,
review-policy-stale,
review-policy-transient,
review-policy-unreadable,
review-unusable-retry,
reviewer-flip-flop,
risky-change-approved-failed,
risky-change-approved-pending,
risky-change-approved-rate-limited,
risky-change-approved-stale,
risky-change-approved-transient,
risky-change-approved-unreadable,
risky-change-approver-unread,
risky-change-stale,
risky-change-unapproved,
risky-changes-approved-failed,
risky-changes-approved-pending,
risky-changes-approved-rate-limited,
risky-changes-approved-stale,
risky-changes-approved-transient,
risky-changes-approved-unreadable,
role-too-low,
role-unreadable,
rule-branch-naming,
rule-branch-naming-failed,
rule-branch-naming-pending,
rule-branch-naming-rate-limited,
rule-branch-naming-stale,
rule-branch-naming-transient,
rule-branch-naming-unreadable,
rule-changelog-fragment-required,
rule-changelog-fragment-required-failed,
rule-changelog-fragment-required-pending,
rule-changelog-fragment-required-rate-limited,
rule-changelog-fragment-required-stale,
rule-changelog-fragment-required-transient,
rule-changelog-fragment-required-unreadable,
rule-commit-signoff,
rule-commit-signoff-failed,
rule-commit-signoff-pending,
rule-commit-signoff-rate-limited,
rule-commit-signoff-stale,
rule-commit-signoff-transient,
rule-commit-signoff-unreadable,
rule-conventional-title,
rule-conventional-title-failed,
rule-conventional-title-pending,
rule-conventional-title-rate-limited,
rule-conventional-title-stale,
rule-conventional-title-transient,
rule-conventional-title-unreadable,
rule-dependency-added-needs-approval,
rule-dependency-added-needs-approval-failed,
rule-dependency-added-needs-approval-pending,
rule-dependency-added-needs-approval-rate-limited,
rule-dependency-added-needs-approval-stale,
rule-dependency-added-needs-approval-transient,
rule-dependency-added-needs-approval-unreadable,
rule-description-not-empty,
rule-description-not-empty-failed,
rule-description-not-empty-pending,
rule-description-not-empty-rate-limited,
rule-description-not-empty-stale,
rule-description-not-empty-transient,
rule-description-not-empty-unreadable,
rule-error,
rule-forbidden-paths,
rule-forbidden-paths-failed,
rule-forbidden-paths-pending,
rule-forbidden-paths-rate-limited,
rule-forbidden-paths-stale,
rule-forbidden-paths-transient,
rule-forbidden-paths-unreadable,
rule-human-approvals,
rule-human-approvals-failed,
rule-human-approvals-pending,
rule-human-approvals-rate-limited,
rule-human-approvals-stale,
rule-human-approvals-transient,
rule-human-approvals-unreadable,
rule-linked-issue,
rule-linked-issue-failed,
rule-linked-issue-pending,
rule-linked-issue-rate-limited,
rule-linked-issue-stale,
rule-linked-issue-transient,
rule-linked-issue-unreadable,
rule-lockfile-only-change,
rule-lockfile-only-change-failed,
rule-lockfile-only-change-pending,
rule-lockfile-only-change-rate-limited,
rule-lockfile-only-change-stale,
rule-lockfile-only-change-transient,
rule-lockfile-only-change-unreadable,
rule-no-new-skip-markers,
rule-no-new-skip-markers-failed,
rule-no-new-skip-markers-pending,
rule-no-new-skip-markers-rate-limited,
rule-no-new-skip-markers-stale,
rule-no-new-skip-markers-transient,
rule-no-new-skip-markers-unreadable,
rule-required-labels,
rule-required-labels-failed,
rule-required-labels-pending,
rule-required-labels-rate-limited,
rule-required-labels-stale,
rule-required-labels-transient,
rule-required-labels-unreadable,
rule-tests-changed-with-source,
rule-tests-changed-with-source-failed,
rule-tests-changed-with-source-pending,
rule-tests-changed-with-source-rate-limited,
rule-tests-changed-with-source-stale,
rule-tests-changed-with-source-transient,
rule-tests-changed-with-source-unreadable,
rule-visual-approval,
rule-visual-approval-failed,
rule-visual-approval-pending,
rule-visual-approval-rate-limited,
rule-visual-approval-stale,
rule-visual-approval-transient,
rule-visual-approval-unreadable,
runners-paused,
runners-paused-too-long,
scan-again,
scan-failed,
scan-first,
scan-incomplete,
scanned,
scans-finished,
secret-push-refused,
secret-scan-incomplete,
secrets-clean-failed,
secrets-clean-pending,
secrets-clean-rate-limited,
secrets-clean-stale,
secrets-clean-transient,
secrets-clean-unreadable,
secrets-found,
secrets-in-commit,
settled-failed,
settled-pending,
settled-rate-limited,
settled-stale,
settled-transient,
settled-unreadable,
shadow,
shadow-commit-gone,
shadow-commit-too-large,
shadow-decided,
shadow-review-changes,
shadow-to-gate,
shadowed,
shared-branch,
size-limit,
size-limit-passed,
size-unmeasurable,
source-not-file,
sources-disagree,
stacked,
stage-off,
stale,
step-not-started,
stop-unreadable,
strategy-failed,
strategy-not-allowed,
strategy-pending,
strategy-rate-limited,
strategy-stale,
strategy-transient,
strategy-unreadable,
superseded,
threads-resolved-failed,
threads-resolved-pending,
threads-resolved-rate-limited,
threads-resolved-stale,
threads-resolved-transient,
threads-resolved-unreadable,
threads-to-fixer,
threads-unanswered,
threads-unresolved,
timeline-too-large,
trusted-author-failed,
trusted-author-pending,
trusted-author-rate-limited,
trusted-author-stale,
trusted-author-transient,
trusted-author-unreadable,
unchecked-on-this-forge,
uncovered-files,
undecided,
unhandled,
unknown-rule,
unknown-scope,
unpushed-left,
unreadable,
unreviewed-merge,
untrusted-author,
update-already-shadowed,
update-conflict,
update-no-progress,
update-refused,
update-shadowed,
usage-exhausted,
visual-check-empty,
visual-check-failed,
visual-check-pending,
vuln-check-unavailable,
vulns-blocked,
vulns-over-policy,
vulns-within-policy-failed,
vulns-within-policy-pending,
vulns-within-policy-rate-limited,
vulns-within-policy-stale,
vulns-within-policy-transient,
vulns-within-policy-unreadable,
window-failed,
window-invalid,
window-pending,
window-rate-limited,
window-stale,
window-transient,
window-unreadable,
work-was-lost,
worker-shutdown,
workflow-push-refused,
workspace-tampered,
write-not-visible-yet,
writes-off,
wrong-head,
wrong-start-head
  }'::text[]) $$;

-- A stored reason. What is on the list passes, also with one of the fixed
-- endings. Anything else, however much it looks like a code, becomes empty,
-- and the answer says that it does not know the reason. The name of a budget
-- is the operator's own and becomes `budget-rule`.
CREATE OR REPLACE FUNCTION hail_read.code(value text) RETURNS text LANGUAGE sql IMMUTABLE AS
$$ SELECT CASE
     WHEN value IS NULL THEN NULL
     WHEN hail_read.known(value)
       OR hail_read.known(regexp_replace(value, '-again$', ''))
       OR hail_read.known(regexp_replace(value, '-expired(-again)?$', ''))
       OR hail_read.known(regexp_replace(value, '^no-progress-', '')) THEN value
     WHEN value ~ '^budget-[a-z0-9_-]+$' THEN 'budget-rule'
     ELSE '' END $$;

-- A commit, or empty.
CREATE OR REPLACE FUNCTION hail_read.sha(value text) RETURNS text LANGUAGE sql IMMUTABLE AS
$$ SELECT CASE WHEN value IS NULL OR value ~ '^[0-9a-f]{7,64}$' THEN value ELSE '' END $$;

-- The reasons in a list of conditions, and nothing else of it.
CREATE OR REPLACE FUNCTION hail_read.reasons(list jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS
$$ SELECT COALESCE(jsonb_agg(jsonb_build_object('reason', COALESCE(hail_read.code(r->>'reason'), ''))), '[]')
     FROM jsonb_array_elements(CASE jsonb_typeof(list) WHEN 'array' THEN list ELSE '[]' END) r $$;

-- The conditions of a finished step, each as one code. It stands in `detail`,
-- or in `id` where `detail` is a sentence.
CREATE OR REPLACE FUNCTION hail_read.blockers(list jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS
$$ SELECT COALESCE(jsonb_agg(jsonb_build_object('id', COALESCE(hail_read.code(
            CASE WHEN b->>'detail' ~ '^[a-z][a-z0-9_-]*$' THEN b->>'detail' ELSE b->>'id' END), ''))), '[]')
     FROM jsonb_array_elements(CASE jsonb_typeof(list) WHEN 'array' THEN list ELSE '[]' END) b $$;

-- The state of each pull request at the last poll.
CREATE OR REPLACE FUNCTION hail_read.polled(prs jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS
$$ SELECT COALESCE(jsonb_object_agg(key, jsonb_build_object('state',
            CASE WHEN value->>'state' IN ('open', 'closed', 'merged') THEN value->>'state' END))
            FILTER (WHERE key ~ '^[0-9]+$'), '{}')
     FROM jsonb_each(CASE jsonb_typeof(prs) WHEN 'object' THEN prs ELSE '{}' END) $$;

CREATE OR REPLACE VIEW hail_read.thread AS
  SELECT thread_key, repo, pr, forge, hail_read.sha(head_sha) AS head_sha, closed_at, updated_at,
         order_kind, order_position FROM thread;

CREATE OR REPLACE VIEW hail_read.opt_in AS
  SELECT thread_key, shadow, opted_in_at, created_at, at_stated FROM opt_in;

-- Whether the newest consent command says off, and when. Not who wrote it.
CREATE OR REPLACE VIEW hail_read.command_consent AS
  SELECT thread_key, shadow, state, commented_at, updated_at FROM command_consent;

CREATE OR REPLACE VIEW hail_read.job AS
  SELECT id, CASE WHEN kind IN ('run.cleanup-workspace', 'run.external-agent', 'run.external-review',
           'run.build-look', 'run.fixer', 'run.internal-review', 'run.measure', 'run.merge', 'run.notice',
           'run.resolve-conflict', 'run.review-check', 'run.scan', 'run.update-branch') THEN kind ELSE 'event' END AS kind,
         thread_key, state, available_at, claimed_at, heartbeat_at, finished_at, created_at,
         hail_read.code(wait_reason) AS wait_reason,
         jsonb_build_object('headSha', hail_read.sha(payload->>'headSha')) AS payload,
         CASE WHEN outcome IS NOT NULL THEN jsonb_build_object(
           'kind', CASE WHEN outcome->>'kind' IN ('done', 'failed', 'superseded', 'ignored') THEN outcome->>'kind' END,
           'reason', hail_read.code(outcome->>'reason'),
           'blockers', hail_read.blockers(outcome->'blockers')) END AS outcome
    FROM job;

-- The tools of the agents that Hail knows. Written by `pnpm reader:write` from
-- src/runners/process/toolNames.ts. Any other name becomes `other`.
CREATE OR REPLACE FUNCTION hail_read.tool(value text) RETURNS text LANGUAGE sql IMMUTABLE AS
$$ SELECT CASE WHEN value IS NULL OR value = ANY ('{
Agent,Bash,BashOutput,Edit,Glob,Grep,KillShell,MultiEdit,NotebookEdit,Read,Skill,Task,TodoWrite,WebFetch,WebSearch,Write,apply_edit,command_execution,exec,file_change,grep,list_dir,mcp_tool_call,read_file,run_command,run_terminal_cmd,run_terminal_command,search,search_replace,web_search,write
  }'::text[]) THEN value ELSE 'other' END $$;

CREATE OR REPLACE VIEW hail_read.agent_run AS
  SELECT job_id, thread_key, started_at, last_activity_at, finished_at,
         hail_read.tool(tool) AS tool, tool_since, idle_limit_ms,
         md5(id) AS id, state, CASE WHEN failure IS NOT NULL THEN 'yes' END AS failure,
         CASE WHEN effort ~ '^[A-Za-z0-9.:/_-]{1,64}$' THEN effort END AS effort
    FROM agent_run;

-- What each run used. Of the names only the model, and only when it looks like one.
-- The id of a run is a fingerprint in both views: enough to join them.
CREATE OR REPLACE VIEW hail_read.usage_ledger AS
  SELECT md5(run_id) AS run_id, thread_key,
         CASE WHEN role IN ('plan', 'build', 'review', 'fix', 'resolve', 'external', 'external-reviewer')
              THEN role ELSE 'other' END AS role,
         CASE WHEN model ~ '^[A-Za-z0-9.:/_-]{1,64}$' THEN model END AS model,
         state, input_tokens, output_tokens, cost_usd, estimated, started_at
    FROM usage_ledger;

-- The issues that Hail plans and builds: numbers, times and codes. Not the
-- plan, the parts' texts, the branch, or who asked, answered or ordered.
CREATE OR REPLACE VIEW hail_read.build_item AS
  SELECT forge, repo_id, repo, issue, state, hail_read.code(reason) AS reason, opted_at, updated_at,
         next_try_at, question_at, plan_number, pull_number, parent_issue, part, waits_for, attempts, round,
         CASE WHEN held IS NOT NULL THEN 'held' END AS held,
         (SELECT COALESCE(jsonb_agg(jsonb_build_object(
              'number', CASE WHEN jsonb_typeof(p->'number') = 'number' THEN p->'number' END,
              'round', CASE WHEN jsonb_typeof(p->'round') = 'number' THEN p->'round' END,
              'issue', CASE WHEN jsonb_typeof(p->'issue') = 'number' THEN p->'issue' END,
              'done', p->'done' = 'true')), '[]') FROM jsonb_array_elements(parts) p) AS parts,
         CASE WHEN result IS NOT NULL THEN 'true'::jsonb END AS result,
         place, order_kind, order_position,
         CASE WHEN accepted_comment_id IS NOT NULL THEN 'known' END AS accepted_comment_id,
         result_at
    FROM build_item;

-- The worker processes, without the names of their machines and their ids.
-- A version that does not look like one of Hail's own becomes `unknown`.
CREATE OR REPLACE VIEW hail_read.worker_presence AS
  SELECT ARRAY(SELECT need FROM unnest(capabilities) need WHERE need IN ('agent', 'workspace')) AS capabilities,
         last_seen_at, ended_at,
         CASE WHEN version ~ '^[0-9]{1,6}[.][0-9]{1,6}[.][0-9]{1,6}(-(alpha|beta|rc|pre)([.][0-9]{1,6})?)?( [(]([0-9a-f]{7,64}|unknown)([+]changed)?[)])?$'
              THEN version ELSE 'unknown' END AS version,
         started_at FROM worker_presence;

CREATE OR REPLACE VIEW hail_read.thread_wait AS
  SELECT thread_key, hail_read.code(reason) AS reason, created_at, expires_at FROM thread_wait;

CREATE OR REPLACE VIEW hail_read.effect AS
  SELECT thread_key, kind, state, hail_read.sha(head) AS head, updated_at,
         jsonb_build_object('shadow', detail->'shadow' = 'true',
                            'state', CASE WHEN detail->>'state' = 'merged' THEN 'merged' END,
                            'reason', hail_read.code(detail->>'reason'),
                            'retryLimit', hail_read.code(detail->>'retryLimit'),
                            'retryAtCeiling', detail->'retryAtCeiling' = 'true',
                            'front', CASE WHEN jsonb_typeof(detail->'front') = 'number' THEN detail->'front' END,
                            'shared', detail->'shared' = 'true') AS detail
    FROM effect WHERE kind IN ('notice.terminal', 'merge', 'fix-push', 'command.on-refused', 'merge-line');

CREATE OR REPLACE VIEW hail_read.shadow_decision AS
  SELECT thread_key, head_sha, outcome, decided_at,
         jsonb_build_object('because', hail_read.reasons(detail->'because'),
                            'onlyIf', hail_read.reasons(detail->'onlyIf')) AS detail
    FROM shadow_decision;

CREATE OR REPLACE VIEW hail_read.limit_grant AS
  SELECT thread_key, shadow, hail_read.sha(head) AS head, granted_at FROM limit_grant;

CREATE OR REPLACE VIEW hail_read.hold AS
  SELECT thread_key, placed_at, lifted_at,
         -- Whether it is a stop by `off`, and whether Hail knows who asked. Neither the id nor the account.
         CASE WHEN starts_with(id, 'stop:') THEN 'stop:' ELSE '' END AS id, said_at,
         CASE WHEN placed_by_id = '' THEN '' ELSE 'known' END AS placed_by_id FROM hold;

-- The name of an external reviewer is the operator's own, so all of them are `external`.
CREATE OR REPLACE VIEW hail_read.verdict AS
  SELECT thread_key, shadow, seq, hail_read.sha(head_sha) AS head_sha,
         CASE WHEN source IN ('internal', 'internal-unpushed', 'decline') THEN source ELSE 'external' END AS source,
         CASE WHEN verdict IN ('pass', 'changes') THEN verdict ELSE '' END AS verdict, recorded_at
    FROM verdict;

CREATE OR REPLACE VIEW hail_read.poll_cursor AS
  SELECT repo_key, updated_at, jsonb_build_object('prs', hail_read.polled(cursor->'prs')) AS cursor
    FROM poll_cursor;

-- The pauses of agents and of everything: which one only as a hash, why only in
-- the four words that Hail stores by itself.
CREATE OR REPLACE VIEW hail_read.breaker AS
  SELECT scope, md5(scope_id) AS scope_id,
         CASE WHEN reason IN ('usage-exhausted', 'budget', 'auth', 'outdated') THEN reason ELSE 'other' END AS reason,
         opened_at, until
    FROM breaker WHERE scope IN ('runner', 'global');

-- One key only: whether merging is stopped.
CREATE OR REPLACE VIEW hail_read.runtime_config AS
  SELECT key, to_jsonb(value <> 'false'::jsonb) AS value FROM runtime_config WHERE key = 'merge.kill_switch';

-- The one time of each saved planner answer. The answer itself stays hidden.
CREATE OR REPLACE VIEW hail_read.plan_answer AS
  SELECT forge, repo_id, issue, created_at FROM plan_answer;

REVOKE ALL ON SCHEMA hail_read FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA hail_read FROM PUBLIC;
GRANT USAGE ON SCHEMA hail_read TO hail_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA hail_read TO hail_reader;

COMMIT;
