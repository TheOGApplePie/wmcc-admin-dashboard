# WMCC Admin Dashboard

Internal CMS for the Waterdown Muslim Community Centre website. Built with Next.js 16,
TypeScript, Supabase, and FullCalendar.

## Features

- Draft/published events with multiple schedules, recurring sessions, and poster inheritance
- Announcements
- Social campaigns, approvals, post scheduling, and event-based reminder generation
- Community feedback
- In-app notifications
- Team and permission management

## Local development

See [event schedules and migration guidance](docs/event-schedules.md) for the new schema, public-site reader changes, campaign compatibility, and cutover checks.

### Requirements

- Node.js 22 or newer (also configure this runtime in Vercel)
- Access to the WMCC Supabase project

Install dependencies and start the development server:

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

Available checks and production commands:

```bash
npm run lint
npx tsc --noEmit
npm run build
npm start
```


## Environment variables

Create `.env.local` in the project root. For local development (`npm run dev`), use the DEV Supabase project:

```env
NEXT_PUBLIC_DEV_SUPABASE_URL=https://ctxugrkzpzyuwfezsmdz.supabase.co
NEXT_PUBLIC_DEV_SUPABASE_PUBLISHABLE_KEY=
DEV_SUPABASE_SECRET_KEY=
```

For deployed builds, configure the following variables in the applicable Vercel project. Obtain values from the corresponding service dashboards and keep secrets out of Git.

```env
# Supabase
NEXT_PUBLIC_SUPABASE_URL=
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=
SUPABASE_SECRET_KEY=

# Cron authentication
CRON_SECRET=

# Social delivery
SOCIAL_DELIVERY_ENABLED=false
META_GRAPH_API_VERSION=
# Optional explicit account selection: dev or prod; blank uses runtime defaults
INSTAGRAM_ENV=
INSTAGRAM_DEV_ACCOUNT_ID=
INSTAGRAM_DEV_ACCESS_TOKEN=
INSTAGRAM_PROD_ACCOUNT_ID=
INSTAGRAM_PROD_ACCESS_TOKEN=
INSTAGRAM_TOKEN_ENCRYPTION_KEY=
WHATSAPP_SERVICE_URL=
WHATSAPP_API_TOKEN=
TIKTOK_ACCESS_TOKEN=
TIKTOK_BRAND_ORGANIC=false
```

For the DEV dashboard, set the Supabase URL and keys from the same project. Get the new keys from **Settings → API Keys → Publishable and secret API keys**. Configure the secret key on the server. Redeploy after changing the public key so Next.js includes it in the browser build. Verify signed-in dashboard reads, signed uploads, and an authorized server operation in DEV. [Supabase migration guide](https://supabase.com/docs/guides/getting-started/migrating-to-new-api-keys)

Configure these values separately in Vercel Production; `.env.local` is not uploaded
by the GitHub workflows. `CRON_SECRET` must match the secret configured in the active Lightsail scheduler; requests
use `Authorization: Bearer <CRON_SECRET>`. The WhatsApp API token is a different
secret, shared only between the CMS and the separate sender service.

`INSTAGRAM_TOKEN_ENCRYPTION_KEY` is a 32-byte key represented as 64 hexadecimal
characters. Keep it stable across deployments so refreshed tokens remain readable.
Provider credentials and this key stay on the application servers, not in GitHub
Actions. Instagram uses the Instagram Login API at `graph.instagram.com`.

### Instagram account selection

| Runtime | Account ID and token |
| --- | --- |
| Vercel Production | `INSTAGRAM_PROD_ACCOUNT_ID`, `INSTAGRAM_PROD_ACCESS_TOKEN` |
| Vercel Preview or Development | `INSTAGRAM_DEV_ACCOUNT_ID`, `INSTAGRAM_DEV_ACCESS_TOKEN` |
| Outside Vercel, `NODE_ENV=production` | PROD pair, including local `next start` |
| Other local modes, including `npm run dev` | DEV pair |

Set `INSTAGRAM_ENV=dev` or `INSTAGRAM_ENV=prod` to override the defaults above.
Change it in `.env.local` and restart the local server; on Vercel, update the
server environment variable and redeploy. Invalid values fail rather than selecting
an account. With the override unset or blank, `VERCEL_ENV` takes precedence over
`NODE_ENV`. Configure the matching account ID
and token together. Missing selected credentials cause an error; the app never
falls back to the other account or the former `INSTAGRAM_ACCOUNT_ID` and
`INSTAGRAM_ACCESS_TOKEN` names. `INSTAGRAM_LOGIN_MODE` is unused.

Publishing, token refresh, and health notifications use the same account selection.
The encryption key and API version are shared settings. Refreshed credentials are
stored per account ID. To rotate a token, replace the selected environment token
and restart or redeploy; the app detects the changed seed fingerprint.

Each environment has one Instagram destination: changing credentials redirects
all Instagram work processed there, including queued posts, to the selected account.

## Database

Supabase migrations live in [`supabase/migrations`](supabase/migrations) and must be applied in
numeric order. Migrations `023` and `024` must remain separate because PostgreSQL must commit
the new enum value before later statements use it.

The application relies on Supabase Auth, PostgreSQL row-level security, and
`has_perm(module, action)` for authorization. After changing permission migrations, verify role
presets and user overrides in the target environment.

Selected social integration migrations are:

| Migration | Purpose |
| --- | --- |
| `034` | Copy details between campaign posts |
| `035` | Link CMS users to their WhatsApp accounts |
| `036` | Record the approving publisher and expose permission checks for the sender |
| `037` | Store refreshed Instagram tokens encrypted, accessible only to the service role |
| `038` | Align post fields and channel requirements, publish Instagram hashtags, and drop obsolete post columns |

Migration 037 only adds credential storage. Publishing uses the existing social-post
claim, pending-state, completion, and recovery functions. Migration 038 replaces
the save RPC signature and worker claim result, updates copying and generation,
and drops post `description`, `cover_media_url`, `overlay_text`,
`call_to_action_link`, and `call_to_action_caption`, including stored values.
Deploy the matching application code with this migration; older save requests are
incompatible. Campaign and event fields are unaffected.

## Social scheduling

Campaigns can be standalone or linked to an event. Event campaigns preview reminders
at 28, 21, 14, 10, 7, 4, 2 and 0 days before each occurrence in Toronto time.
The day-of reminder is eight hours before the event, clamped to midnight on the
same date. Recurring overlaps favor the nearer occurrence. Instagram Feed, Story
and Reel reminders are retained for the winning occurrence.

Posts use a selected exact time rather than fixed morning, afternoon or evening
slots. Drafts do not reserve time; submitted and approved posts do. An exact
platform collision moves the newer reservation forward in ten-minute increments
and alerts the user. Automatic reminders stay within the event campaign boundary;
manual event-linked posts may be scheduled after the event ends.

An editor with `social.edit` can save drafts and submit a campaign or post for
approval. Publishers receive a dashboard notification and can review, approve,
or request revisions. Approval requires `social.publish` and `social.edit`.
Campaign creation offers **Save as draft** and, depending on permissions, either
**Save and publish** or **Save and request approval**. The campaign calendar can
show event occurrences alongside posts and filter by platform, status, and campaign;
the no-filter view includes cancelled posts and archived campaigns.
Valid approved event-campaign defaults authorize future rolling generation.
Approve and post now creates separate immediate posts; it does not send future
milestone reminders early. Failed or uncertain deliveries may require review.

Reducing a recurrence count shows the affected post count and offers **Delete**
(default) or **Move to draft**. Posts already in flight or sent are preserved.
Deleting affected posts requires `social.delete`; moving them to draft requires
`social.edit`.
Moved occurrences beyond the new end must first be restored or removed. Save a
count reduction separately from changes to the recurrence pattern or dates.

### Post content

| Format | Media | Published text |
| --- | --- | --- |
| Instagram Story | One finished 4:5 JPEG | Text is part of the image; no caption, hashtag, or alt-text fields |
| Instagram Feed | One to ten 4:5 JPEGs | Caption, optional hashtags, and alt text per image |
| Instagram Reel | One MP4 video; 9:16 recommended | Caption and optional hashtags |
| WhatsApp | Optional JPEG poster from `event-posters/public/` | Required message; include links in the message |
| TikTok Reel | One video | Caption |

Instagram Feed/Reel hashtags are appended at delivery; combined text is limited
to 2,200 characters and 30 hashtags. The WhatsApp sender supports text and JPEG
posters, not videos or interactive buttons. Provider availability and credentials
must be checked separately; see [provider readiness](docs/social-provider-readiness.md).

### Cron routes and monitoring

Lightsail invokes the authenticated CMS endpoints; `vercel.json` has no cron
entries. Keep the existing scheduler and do not enable the checked-in GitHub
workflows in parallel without coordinating the cutover.

| Route | Purpose |
| --- | --- |
| `/api/cron/generation` | Extend approved event campaigns within the generation window |
| `/api/cron/delivery` | Claim due posts, deliver them, and follow up provider processing |
| `/api/cron/instagram-health` | Check Instagram credentials and renew eligible tokens |

Generation marks successful campaigns due again after one day; the scheduler must
invoke generation at least daily for a daily rolling window. Delivery claims at
most one post per channel per run, so a backlog can take multiple runs to clear.
`SOCIAL_DELIVERY_ENABLED=false` bypasses delivery without claiming posts;
generation and Instagram health remain independent.

Cron logs are structured JSON with run IDs and summaries. Monitor missing runs
and HTTP failures; an individual failure returns HTTP 503. Pending provider
processing and scheduled retries are reflected in the summary. Delivery failure notifications are currently separate
from the state change and can be lost if notification insertion fails. Such failures are logged and make the run return HTTP 503, while other claimed work can continue.

See [social campaign planning and rollout](docs/social-campaign-planning.md) for
the approval flow, recurrence behavior, migration order and verification limits.

## Deployment

The dashboard is deployed through Vercel. The social redesign requires the matching
dashboard code and migrations 061–083. The migrations have been reported as applied;
verify the target database's migration history for each environment before deploying.
Migration 079 revokes the old generator's access, so the new dashboard and generation
endpoint must be deployed before normal generation can resume. Migration 060 has
separate event RPC lockdown prerequisites: deploy the server-boundary dashboard
before revoking the older authenticated RPCs.

After deployment, verify provider configuration, editor and publisher permissions,
campaign approval, generation and delivery cron responses, and a controlled delivery.
Review overdue posts before enabling or resuming automated sending. Keep the existing
Lightsail scheduler and do not enable a second scheduler without coordinating ownership.
See [social campaign planning and rollout](docs/social-campaign-planning.md) and
[provider readiness](docs/social-provider-readiness.md) for further details.

## Documentation

- [Social campaign planning and rollout](docs/social-campaign-planning.md) covers
  the current scheduling and approval design, recurrence changes, rollout limits,
  and a manual acceptance checklist.
- [Event schedules](docs/event-schedules.md) and [event workspace](docs/event-workspace.md)
  describe event authoring and recurrence.
- [Processing boundaries](docs/processing-boundaries.md) and
  [database performance](docs/database-performance/README.md) document application
  responsibilities and release verification.

The `phase-a` documents record historical planning and may not reflect current behavior.

## Scheduled announcements

Choose **Go live now** or **Schedule for later** when creating or editing an announcement.
Scheduling requires a future go-live date and time in Toronto time; it stays hidden until
that instant. You can switch a scheduled announcement to live now, or move a live one
back to a future schedule. Changes take effect when you save. The end date must follow
the go-live time.
The Scheduled tab previews upcoming announcements; the dashboard refreshes every 30 seconds.

Apply `supabase/migrations/026_scheduled_announcements.sql` after migration 025
and before deploying. It adds `publish_at` and checks the publication window on each
public database read; no cron job is needed. Existing announcements have no scheduled
go-live time and retain their current publication behavior.

The public website is maintained separately. Its queries must filter
`publish_at IS NULL OR publish_at <= current time` and `expires_at > current time` if
using a service-role client or authenticated staff session, which can read hidden rows.
Public-site caches must refresh or expire at the scheduled time for visitors to see the
announcement then. Database eligibility alone cannot refresh a cached page.

Announcement reordering also requires `supabase/migrations/027_atomic_announcement_order.sql`.
It updates the entire submitted order in one transaction and rejects missing or inaccessible rows.

## Shared media picker

Announcements, events, and social posts share a storage browser with folder navigation,
filtering of loaded items, pagination, and uploads. Browsing and upload authorization
use the current module's edit permission.

Image-only contexts open `event-posters/public`; video-only contexts open `videos/public`.
Uploads go to the current bucket and folder using a signed upload URL and unique filenames:

- Images: up to 5 MB; JPG/JPEG only. PNG and other image formats are excluded
  from uploads and picker selection.
- Instagram feed/carousel images: exact 4:5 displayed ratio, e.g. 1080 × 1350,
  checked before scheduling and publishing. Every carousel image must comply.
- Instagram Stories: one finished JPEG with an exact 4:5 displayed ratio,
  e.g. 1080 × 1350; checked at selection, upload, scheduling, and publishing.
- WhatsApp: one optional JPG/JPEG poster from `event-posters/public/`, with no
  aspect-ratio restriction; the picker stays within that folder and its subfolders.
- Video uploads: up to 50 MB; Instagram Reels and TikTok accept MP4 only in this app. Meta validates video codecs, frame rate, bitrate, and
  duration; the app does not preflight all video properties.

Uploads are saved immediately, even if the picker is cancelled. They are selected automatically
when the selection limit permits. **Use selected media** requires a non-empty selection and
is disabled during loading/uploading or after a listing error. Listing failures offer retry;
upload success and failure messages appear inside the picker.

The picker does not crop or convert incompatible images. Existing stored files are
not deleted by these restrictions.
