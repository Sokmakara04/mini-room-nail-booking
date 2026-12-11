# Final Pre-Deployment Review

**Project:** Mini Room Nail & Eyelash Booking System (Vercel + Supabase + Cloudflare Worker)  
**Review Date:** 2026-12-11  
**Overall Readiness:** **READY WITH WARNINGS** (Ready for Vercel Preview & Staging verification; Production requires executing the 2 pending SQL migrations in Supabase, setting strong production environment variables, and completing live browser visual verification).

---

## 1. Architecture and Code Quality

- **Express & Vercel Entry Point:** `api/index.js` exports the Express `app` from `server.js` cleanly for Vercel Serverless Functions. `server.js` configures `trust proxy`, Vercel-safe `views` and `public` paths, `4 MB` Multer upload limit, and `os.tmpdir()` backup paths in `utils/retention.js` so no writes fail on Vercel's read-only filesystem.
- **Static & Template Assets:** All 6 EJS templates (`home.ejs`, `services.ejs`, `book.ejs`, `status.ejs`, `result.ejs`, `admin.ejs`) compile cleanly with balanced HTML tags. `public/images/favicon.png` (`173,338 B -> 4,152 B`) and `public/favicon.ico` (`173,338 B -> 1,312 B`) were optimized.
- **Syntax & Dependencies:** `node -c` passes on `server.js` and all modified `.js` files; `package.json` (`engines.node: ">=22.0.0"`) and `package-lock.json` are synchronized (`npm ls --depth=0` exits `0`, `deps match: true`).

---

## 2. Customer Website Results

- **Endpoints Tested (Non-Mutating Local Benchmark `task-444`):**
  - `GET /`: `327.8ms` cold / `3.6ms` warm (`25,861 B`, `Q=2` cold / `0` warm)
  - `GET /services`: `272.3ms` cold / `3.5ms` warm (`46,851 B`, `Q=3` cold / `0` warm)
  - `GET /services?page=2`: `242.5ms` cold / `3.2ms` warm (`45,646 B`, `Q=3` cold / `0` warm)
  - `GET /api/services?page=1`: `132.0ms` cold / `1.1ms` warm (`9,269 B`, `Q=2` cold / `0` warm)
  - `GET /book`: `128.3ms` cold / `5.8ms` warm (`91,634 B`, `Q=3` cold / `0` warm)
  - `GET /api/available-slots`: `233.0ms` cold / `137.9ms` warm (`779 B`, `Q=3` cold / `1` warm)
  - `GET /status?query=012`: `313.9ms` cold / `123.5ms` warm (`23,100 B`, `Q=2` cold / `1` warm)
- **Caching Safety:** Public pages (`/`, `/services`, `/api/services`) use `s-maxage=30, stale-while-revalidate=120` (`/book` uses `15, 60`). Private/dynamic booking endpoints (`/api/available-slots`, `POST /book`, `/status`, `/api/status`) use `no-store, no-cache, must-revalidate, private`.

---

## 3. Admin Functionality Results

- **Layout Restored:** `views/admin.ejs` restored from `git HEAD` with targeted performance/AJAX additions (`146,116 B`, `285/285` divs, `25/25` forms, `2/2` navs).
- **Endpoints Tested (Non-Mutating Local Benchmark `task-444`):**
  - `GET /admin` (7days): `258.0ms` cold / `199.7ms` warm (`379,813 B`, `-33.6%` vs `572,337 B` baseline; `Q=8` cold / `5` warm)
  - `GET /admin?view=all`: `329.5ms` cold / `186.3ms` warm (`387,718 B`, `-33.2%` vs `580,246 B` baseline; `Q=8` cold / `5` warm)
  - `GET /admin/api/bookings?view=7days&page=1`: `138.6ms` cold / `197.9ms` warm (`1,027 B`, `Q=5`)
  - `GET /admin/api/calendar`: `121.6ms` cold / `123.2ms` warm (`364 B`, `Q=1`)
  - `GET /admin/api/calendar/bookings`: `132.1ms` cold / `126.2ms` warm (`730 B`, `Q=1`)
- **Pagination & UI:** Server-side Supabase `.range()` pagination + `PGRST103` handling, shared `#moveGroupModal`, `AbortController`, `history.pushState`/`popstate`, and `no-store` cache headers on all `/admin*` routes.

---

## 4. Supabase Schema & Migration Status

- **Live Schema Gap (Known Issue):** `service_groups` table currently returns `404` in the live Supabase database; `models/ServiceGroup.js` uses a 5-minute negative cache so pages do not stall repeatedly on 404s.
- **Pending SQL Migrations (NOT EXECUTED):**
  1. `supabase/migration-service-groups.sql` — **Must run first** (creates `service_groups` and `services.group_id`). Note: does not enable RLS/policies on `service_groups` (safe when accessed via `service_role`, worth noting if `anon` access is ever added).
  2. `supabase/migration-performance-indexes.sql` — **Must run second** (depends on `services.group_id` for `idx_services_group_active_price`).
- **Database Region Verified:** `db.gnejvulggljezzrtmxfn.supabase.co` `AAAA` resolves to `2406:da1a:1cb4:bf01:e32a:c559:259a:7d1a` (**AWS `ap-south-1`, Mumbai, India**).

---

## 5. Telegram Worker & Notification Review

- **Vercel Lifecycle Fix (`server.js`):** Replaced un-awaited fire-and-forget notification calls with deterministic bounded-await `runNotificationTask` (`3500ms` overall timeout, `2500ms` `AbortController` per `fetch`, `30s` deduplication map, awaited `Notification.log`, and zero secret logging). Does not rely on unsupported `@vercel/request-context` / `Symbol.for(...)` hacks.
- **Telegram Failure Isolation:** Booking creation (`POST /book`), admin status updates (`POST /admin/bookings/:id/status`), and rescheduling (`POST /admin/bookings/:id/reschedule`) all succeed even when Telegram API calls fail or time out.
- **Cloudflare Worker (`telegram-worker/`):** Unit tests pass (`7/7 PASS`), secret validation and `Asia/Phnom_Penh` timezone handling intact.

---

## 6. Performance Findings

- **Local Benchmark Comparison (Note: local warm-cache results reflect per-instance warm memory and are not production Vercel cold-start metrics):**
  - Customer `/`: `495.4ms -> 327.8ms` cold, `360.8ms -> 3.6ms` warm (`Q=2 -> 0` warm).
  - Customer `/services`: `502.7ms -> 272.3ms` cold, `454.8ms -> 3.5ms` warm (`Q=3 -> 0` warm).
  - Admin `/admin`: `1,228.6ms -> 258.0ms` cold, `1,181.5ms -> 199.7ms` warm (`379,813 B`, `-33.6%` HTML).
- **Observability:** `X-Response-Time` and `Server-Timing` headers added without logging secrets or customer PII.

---

## 7. Security Findings

- **Production Admin Credentials Hardened:** `adminAuth` in `server.js` enforces explicit `ADMIN_USERNAME` and a strong `ADMIN_PASSWORD` (`>= 8` chars, rejecting `'123'` / `'admin123'` and removing any `'Ramon11@'` fallback) when `NODE_ENV === 'production' || Boolean(process.env.VERCEL)`. Verified returning `401` (`[Security Error] Explicit ADMIN_USERNAME and strong ADMIN_PASSWORD (>=8 chars) are required in production.`) when weak/missing.
- **Secrets & Headers:** Service-role key remains server-side only; private routes enforce `no-store, no-cache, must-revalidate, private`.

---

## 8. Vercel Configuration & Compatibility

- `vercel.json` verified valid JSON:
  - `"framework": null`
  - `"outputDirectory": "public"`
  - `"regions": ["bom1"]` (matched to AWS `ap-south-1` Mumbai Supabase)
  - `includeFiles: "views/**"`
  - `"maxDuration": 10`
  - Catch-all rewrite to `/api/index` and immutable/long-lived cache headers for static assets.
- `.vercelignore` excludes local scratch, reports, and worker files cleanly.

---

## 9. Exact Test Results (Run After Final Edits)

| Suite | Scope | Result |
| --- | --- | --- |
| EJS Compilation (`6/6` templates) & HTML Tag Balance | `home`, `services`, `book`, `status`, `result`, `admin` | **PASS** (`6/6`) |
| JS Syntax (`node -c`) & `vercel.json` Parse & `npm ls --depth=0` | All modified `.js` files, `vercel.json`, `package-lock.json` | **PASS** |
| Application Regression & Security + Benchmark (`post_opt_verify_and_bench.js`, `task-444`) | Non-mutating routes, caching headers, pagination, security | **21/21 PASS** (`0` FAIL) |
| Telegram Lifecycle Tests (`telegram_notif_lifecycle_tests.js`) | Bounded-await, failure isolation, dedup, `0` unhandled rejections, no token leak | **8/8 PASS** |
| Telegram Worker Unit Tests (`scratch/test_worker_unit.mjs`, `task-442`) | Worker logic & helpers | **7/7 PASS** |
| Production Weak-Password Auth Check | `NODE_ENV=production` with weak/missing `ADMIN_PASSWORD` | **PASS** (`401` rejected) |
| **Combined Automated Suites** | **App + Telegram Lifecycle + Worker** | **36/36 PASS** |
| Live Browser Visual Check (`browser` subagent) | `1440px`, `1366px`, `768px`, `390px` screenshots | **BLOCKED** (`DevToolsActivePort` `ENOENT`) |

---

## 10. Critical Issues & Important Warnings

- **Critical (Pre-Production):**
  1. `service_groups` table does not yet exist in live Supabase (`404`); run `supabase/migration-service-groups.sql` then `supabase/migration-performance-indexes.sql` in order after approval.
  2. Production `ADMIN_USERNAME` and strong `ADMIN_PASSWORD` (`>= 8` chars) must be set in Vercel Environment Variables before deploying, otherwise `/admin` will return `401` by design.
- **Resolved Locally (Pending Approval to Commit/Push):**
  1. **Complete Mobile Responsiveness & Scroll Fixes (`MOBILE_RESPONSIVE_FULL_AUDIT_REPORT.md` & `MOBILE_SCROLL_FIX_REPORT.md`):** Fixed Bootstrap 5 `<form>`-wrapped `.modal-dialog-scrollable` clipping and `modal-body row g-3` nesting in Admin modals, added `modal-dialog-scrollable` to `#moveGroupModal` and `#profileModal` (removing duplicate wrapper in `views/book.ejs`), added `max-height: calc(100dvh - 68px); overflow-y: auto` + `Escape` focus-return to `.salon-mobile-drawer`, added `overflow-x: clip` progressive enhancement on `html`/`body`, added `aria-label="Close"` to Admin `.btn-close` buttons, and removed mobile nested scroll traps on `.service-radio-grid` and `#calBookingsList`. Verified `36/36 PASS` after edits (`task-731`, `task-733`).
- **Important Warnings:**
  1. Real-browser visual and touch-scroll inspection (`1440px`, `1366px`, `768px`, `430px`, `390px`, `375px`, `360px`) could not run locally (`playwright: NOT_INSTALLED`, Chrome DevTools `DevToolsActivePort` `ENOENT`) and must be verified on Vercel Preview.
  2. Vercel Preview deployments will share whichever `SUPABASE_*` env vars are configured in Vercel Preview settings — do not run mutating tests on Preview if it points to the production database.

---

## 11. Recommended Next Steps

1. Review `ADMIN_LAYOUT_RESTORATION_REPORT.md`, `FINAL_PRE_DEPLOYMENT_REVIEW.md`, and `DEPLOYMENT_CHECKLIST.md`.
2. Approve deploying to **Vercel Preview** first (read-only / safe verification) and visually inspect `/admin` and customer pages at desktop, tablet, and mobile viewports.
3. Approve and execute `supabase/migration-service-groups.sql` followed by `supabase/migration-performance-indexes.sql` in Supabase SQL Editor.
4. Proceed to Production deployment per `DEPLOYMENT_CHECKLIST.md`.
