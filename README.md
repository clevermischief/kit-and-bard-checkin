# Kit & Bard weekly check-in receiver

Public, auditable Cloudflare Worker receiver for the optional, off-by-default anonymous weekly check-in sent by self-hosted [Kit & Bard](https://github.com/clevermischief/kit-and-bard) installations. See Kit & Bard's [Privacy & your data](https://kitandbard.com/privacy) statement for how the dashboard handles check-ins.

The dashboard sends a check-in only after opt-in. The receiver accepts a random installation ID (UUID v4), version, enabled module versions, CPU architecture, and connection mode. It rejects extra fields and stops reading after 2 KiB. No IP address, user agent, or forwarding header is used as an identifier, rate-limit key, or database field. The network provider still sees connection metadata and request paths.

A single D1 upsert and SQLite triggers maintain weekly counts transactionally. Changing a version within a week moves one count. Reports in later weeks leave earlier totals intact. `DELETE` removes the installation and records one withdrawal atomically. The active count ignores rows after 56 days of inactivity, and an hourly scheduled trigger deletes expired rows. Past weekly counts contain no installation IDs. Provider recovery snapshots can have a separate retention window.

## Endpoints

- `POST /v1/checkin` — validate and record a weekly check-in (`204 No Content`).
- `DELETE /v1/checkin/:id` — remove an installation ID and record one weekly withdrawal (`204 No Content`).
- `GET /v1/stats` — return active install count and weekly aggregates; requires `Authorization: Bearer <CHECKIN_ADMIN_TOKEN>`.
- `GET /healthz` — check that required bindings are configured (`200 OK` or `503 Service Unavailable`).

## Verification

Run the offline tests with `npm test` under Node 24. They apply `migrations/0001_counts.sql` in temporary in-memory SQLite and cover concurrent submissions, expiry, opt-out, access controls, oversized input, and rate limiting. This does not test a live Cloudflare binding.

## Deployment

Configuration lives in [`cloudflare.config.ts`](cloudflare.config.ts) and uses the Cloudflare CLI (`cf`):

1. Create a dedicated D1 database named `kit-and-bard-checkin` (`cf d1 create kit-and-bard-checkin`) and apply [`migrations/0001_counts.sql`](migrations/0001_counts.sql) (`cf d1 migrations apply kit-and-bard-checkin --remote`). Keep this database isolated from any other service.
2. Deploy the Worker (`npm run deploy` / `cf deploy`), set `CHECKIN_ADMIN_TOKEN` as a Worker secret (`cf workers secrets update`), and confirm the hourly cleanup trigger (`17 * * * *`) and disabled observability/invocation logging.
3. Configure provider budget alerts. The Worker admission rate limit is per route class and location, not a spending cap.
4. Verify the custom domain, HTTPS, logging settings, and rollback path before routing traffic. Test a synthetic check-in, a repeat submission, and a confirmed `DELETE` opt-out, and confirm an unavailable database returns `503`.

## Related repository & license

- Main application: [clevermischief/kit-and-bard](https://github.com/clevermischief/kit-and-bard)
- License: [MIT License](LICENSE)

