# Social campaign planning and deployment

Event-linked campaigns use eight Toronto-local milestones: 28, 21, 14, 10, 7, 4, 2 and 0 days before each occurrence. The day-of reminder starts eight hours before the event, clamped to midnight on that day. Exact platform reservations move forward in ten-minute increments. Different recurring occurrences competing for the same platform and local date retain the nearer occurrence. Feed, Story and Reel each retain their own candidate for the winning occurrence. An unschedulable candidate is held for review and publishers are notified. Drafts do not reserve a time.

```mermaid
flowchart TD
  A[Choose event and channels] --> B[Server previews milestones and conflicts]
  B --> C[Edit posts and channel defaults]
  C --> D{Save or approve}
  D -->|Save draft| E[Persist editable posts]
  D -->|Approve and schedule| F[Validate publisher, content, event and reservations]
  D -->|Approve and post now| G[Create separate immediate channel posts]
  F --> H[Store approved policy and scheduled posts]
  G --> H
  G --> I[Existing delivery worker and provider reconciliation]
  H --> J[Rolling generation from approved policy]
  J --> K[Schedule valid reminders or hold and notify]
  L[Event changes or cancellation] --> M[Review affected reminders and defaults]
  L --> N[Offer cancellation post and recalculate suppressed reminders]
```

Campaign creation and changes are authorized and validated server-side; recurrence expansion and timezone calculations run on the server. Database transactions enforce exact reservations, optimistic revisions, idempotency, permissions and provider claim safety. Generation processes bounded batches, and the initial preview limits suppressed diagnostics to the first 100 entries while displaying the total. The campaign review screen reads persisted suppression diagnostics in pages. The reservation index is keyed by platform and instant; calendar reads use the generated display timestamp index. Event markers read only schedule dates, recurrence fields and event titles, with an active-schedule start index; recurrence expansion is bounded to the visible range on the server. Review query plans and request budgets on production-sized data before release, especially for dense recurring schedules.

Editors can save a campaign and submit it for approval in one transaction, or submit an individual draft post. Proposed posts reserve exact times; requesting revisions returns them to draft, releases their reservations, and notifies the submitter. Publishers can edit submitted post content, approve, or request revisions with a message. A linked-event change returns pending requests to draft for review. Changing campaign channels, defaults, or its linked event requires requesting revisions first. Notifications link to the campaign. The campaign page keeps the calendar visible with controls for campaign, platform, post status, and event visibility; settings open in a drawer.

The migrations were tested against disposable representative fixtures; the full upgrade was not rehearsed on a production-schema clone. For a normal numeric migration run, stop the old generation worker, apply 061–083 in order, deploy the new dashboard and workers, and then resume generation. Migration 079 revokes the old generator and 080 adds the approval tables required by the new dashboard, so the steps need a coordinated maintenance window. Migration 060 is a separate event RPC lockdown and retains its own deployment prerequisites. Verify the migration state of the target database before deployment.

When a recurrence count decreases, the server calculates the new final occurrence and asks whether to delete affected posts or move them to draft. Deleting requires `social.delete`; moving posts to draft requires `social.edit`. The schedule update and post changes commit together after the affected count is checked again. In-flight and sent posts are retained. A decrease must be saved separately from changes to the recurrence pattern or schedule dates. Moved occurrences beyond the new end must first be restored or removed; they are not silently deleted. Other material rule-shape changes conservatively hold future posts for that schedule for review. Date-based shortening and individual exclusions hold affected occurrences.

The generation endpoint does not schedule itself. Vercel's cron list is empty and the checked-in GitHub workflow is gated and weekly; the user confirmed that production cron jobs run on Lightsail. The generation function marks successful work due again after one day, so its caller must run at least daily to maintain a daily generation window.

## Manual acceptance

Use a non-production project and test provider accounts. Record the environment, results and evidence; keep delivery disabled until ready for controlled provider tests.

- As an editor without `social.publish`, create and edit a campaign and posts, submit for approval, and verify publishing is denied. As a publisher, follow the notification, review, approve or request revisions, and verify the resulting state and reservations.
- Preview one-off and recurring event campaigns across Toronto daylight-saving changes. Check the eight milestones, day-of midnight clamp, overlapping occurrences, all selected channels, and rolling generation without duplicates.
- Schedule posts at selected future times, exercise a collision and the ten-minute adjustment, and verify drafts do not reserve a time. Confirm automatic reminders stay within the event window and manual event-linked posts can be scheduled after the event.
- Reduce a recurrence count using each offered action; verify affected posts are deleted or moved to draft, and sent or in-flight work remains intact. Check cancellation and rescheduling prompts and affected reminders.
- Check calendar filters, event visibility, campaign settings, keyboard and mobile layouts, validation messages, and unsaved-change protection.
- Verify cron authentication, disabled-delivery behavior, generation and delivery summaries, provider-processing follow-up, failure notifications and safe handling of uncertain outcomes. With approved test accounts, perform controlled delivery on each enabled provider; see [provider readiness](social-provider-readiness.md).
