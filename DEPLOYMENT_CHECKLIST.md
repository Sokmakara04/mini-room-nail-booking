# Deployment Checklist

**Project:** Mini Room Nail & Eyelash Booking System  
**Target Stack:** Vercel (Serverless `bom1`) + Supabase PostgreSQL (`ap-south-1`) + Cloudflare Worker

---

## 1. Required Environment Variables (Names Only)

Configure these in **Vercel Project Settings -> Environment Variables** (Production, and Staging/Preview as appropriate):

- `NODE_ENV` (set to `production` in Production)
- `SUPABASE_URL`
- `SUPABASE_ANON_KEY` (if used by client/public helpers)
- `SUPABASE_SERVICE_ROLE_KEY` (Serverless/backend only — never expose to frontend)
- `ADMIN_USERNAME` (explicitly required in production)
- `ADMIN_PASSWORD` (explicitly required in production; minimum 8 characters, not `123` or `admin123`)
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_ADMIN_CHAT_ID` (or configured admin notification chat ID variable)
- `TELEGRAM_WEBHOOK_SECRET` (if webhook verification is enabled)
- `TZ` (`Asia/Phnom_Penh`, if configured)

---

## 2. Required SQL Migrations & Execution Order

Run in **Supabase Dashboard -> SQL Editor** in this **exact order** (do not reverse):

1. **First:** `supabase/migration-service-groups.sql`
   - Creates the `service_groups` table and adds `services.group_id`.
   - *Note:* Does not enable RLS/policies on `service_groups` (safe for server-side `service_role`; add RLS policies if `anon` client queries are ever introduced).
2. **Second:** `supabase/migration-performance-indexes.sql`
   - Creates performance indexes including `idx_services_group_active_price` on `services.group_id` (depends on Migration 1).

---

## 3. Supabase Setup Requirements

- Verify Supabase project region (`ap-south-1` Mumbai) matches Vercel region `bom1`.
- Confirm Storage bucket policies (`supabase/storage-setup.sql`) remain intact for service image uploads (`4 MB` limit).
- Confirm Row Level Security (RLS) is enabled on sensitive tables and `SUPABASE_SERVICE_ROLE_KEY` is only in Vercel server env vars.

---

## 4. Vercel Setup Requirements

- Node.js runtime: `>= 22.0.0` (matches `package.json` `engines.node`).
- `vercel.json` settings verified:
  - `"framework": null`
  - `"outputDirectory": "public"`
  - `"regions": ["bom1"]`
  - `includeFiles: "views/**"`
  - `"maxDuration": 10`
- Confirm `.vercelignore` excludes local scratch scripts and worker files.

---

## 5. Cloudflare Worker Setup Requirements

- Verify `telegram-worker/wrangler.toml` and Cloudflare Worker secrets (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`) match production values.
- Confirm Telegram webhook URL points to the active Cloudflare Worker endpoint with the configured secret token.

---

## 6. Preview Verification Steps

1. Deploy a **Vercel Preview** build from the feature/release branch.
2. **Safety check:** If Preview uses production `SUPABASE_*` credentials, perform **read-only** checks only (do not submit test bookings or mutate services).
3. Verify in a real browser at `1440px`, `1366px`, `768px`, and `390px`:
   - `/` (Homepage)
   - `/services` and pagination (`?page=2`)
   - `/book` and `/api/available-slots`
   - `/status`
   - `/admin` (login, stats cards, 7-day & all-bookings AJAX pagination, search/filters, calendar tab, services & shared `#moveGroupModal`, mobile card layout, no horizontal overflow).

---

## 7. Production Deployment Steps

1. Execute SQL Migration 1 (`migration-service-groups.sql`) then Migration 2 (`migration-performance-indexes.sql`) in Supabase.
2. Verify all required Production Environment Variables in Vercel (including strong `ADMIN_USERNAME` and `ADMIN_PASSWORD`).
3. Commit and push approved changes to GitHub / deploy to Vercel Production.
4. Verify Vercel build logs show `bom1` function deployment and `views/**` bundled cleanly.

---

## 8. Post-Deployment Smoke Tests

- `GET /health` returns `200` with `Cache-Control: no-store...`.
- `GET /` and `GET /services` load fast with `s-maxage` cache headers and no `404` on `service_groups`.
- `GET /admin` rejects unauthenticated/invalid credentials with `401` and loads cleanly after login with `no-store` headers.
- Verify `X-Response-Time` and `Server-Timing` headers are present and no secrets appear in Vercel function logs.
- Verify Telegram notification delivery on a safe controlled test booking (if applicable) and confirm no duplicate messages.

---

## 9. Rollback Considerations

- **Application Rollback:** Use Vercel Dashboard -> Deployments -> **Instant Rollback** to the previous working deployment if any runtime or UI regression occurs.
- **Database Rollback:** The two migrations are additive (`service_groups` table, `group_id` column, and indexes); existing queries remain backward-compatible and `ServiceGroup.js` handles missing-table states gracefully.
