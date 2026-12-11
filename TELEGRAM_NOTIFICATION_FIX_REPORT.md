# Telegram Notification Lifecycle Fix Report

**Date:** 2026-12-11  
**Target Runtime:** Vercel Serverless Functions (`api/index.js` → `server.js`)  
**Status:** Implemented and verified locally with isolated/non-mutating tests. Not committed, pushed, or deployed.

---

## 1. Root Cause

In `server.js`, outgoing Telegram notifications and database notification logging were executed as un-awaited fire-and-forget promises:

1. `POST /book`: `notifyAdminTelegram(booking).catch(...)` was invoked **after** `res.render('result', ...)`.
2. `POST /admin/bookings/:id/status` and `POST /admin/bookings/:id/reschedule`: `sendCustomerStatusTelegram(booking).catch(...)` was invoked without `await` immediately before `res.redirect(...)`.
3. Inside `notifyAdminTelegram` and `sendCustomerStatusTelegram`, `Notification.log(...).catch(() => {})` was also un-awaited, and `sendTelegramMessage` had no `fetch` timeout (`AbortController`).

On Vercel Serverless Functions, the execution context freezes once the HTTP response finishes, risking dropped Telegram API requests and lost `notifications` table log entries.

---

## 2. Modified Files

- [`server.js`](file:///d:/Web-developer/Telegram/Mini Room Nail & Eyelash/server.js):
  - Added `fetchTelegramWithTimeout` (`2500ms` `AbortController` timeout per Telegram API HTTP request).
  - Updated `sendTelegramMessage` to return structured `{ ok, ... }` results and log failures/timeouts safely without exposing `TELEGRAM_BOT_TOKEN` or the bot URL.
  - Added `isDuplicateNotification` (`30s` TTL `Map` cache) in `notifyAdminTelegram` (`adminNew:<bookingId>`) and `sendCustomerStatusTelegram` (`customerStatus:<bookingId>:<status>:<date>:<time>`) to prevent duplicate sends on rapid retries/double submits while still allowing rescheduled times to notify.
  - Awaited `Notification.log(...)` inside `try/catch` (recording `'sent'` or `'failed'`) before resolving.
  - Added `runNotificationTask(taskFn, timeoutMs = 3500)` and invoked it **before** `res.render` in `POST /book` and **before** `res.redirect` in `POST /admin/bookings/:id/status` and `POST /admin/bookings/:id/reschedule`.
  - Exposed `app._telegram` helper hooks for isolated unit testing.
- [`package-lock.json`](file:///d:/Web-developer/Telegram/Mini Room Nail & Eyelash/package-lock.json):
  - Synchronized root `engines` (`>=22.0.0`) with `package.json` via `npm install --package-lock-only --offline`.

---

## 3. Exact Lifecycle Strategy Used

`runNotificationTask(taskFn)` handles both Vercel runtime capabilities without adding external Vercel packages:

1. **Runtime `waitUntil` Detection (Preferred when available):**
   - Checks `globalThis[Symbol.for('@vercel/request-context')]?.get?.()`.
   - If `typeof reqCtx.waitUntil === 'function'` is present in the active Vercel runtime, it registers the error-guarded notification promise with `reqCtx.waitUntil(safeTask)` and returns immediately so the customer/admin response is not delayed while Vercel keeps the function alive until completion.
2. **Bounded `await` Fallback (Deterministic in all Node/Express environments):**
   - When `waitUntil` is not exposed by the runtime (local Node, standard Express serverless adapters, or test environments), `runNotificationTask` awaits `Promise.race([safeTask, timeoutPromise(3500)])` **before** calling `res.render(...)` or `res.redirect(...)`.
   - This guarantees both the Telegram API `fetch` (`2500ms` abort timeout) and `Notification.log(...)` complete within the HTTP request lifecycle before a serverless container can freeze.

---

## 4. Error, Timeout, and Duplicate Handling

- **Booking & Admin Mutation Isolation:** `Booking.create(...)` and `booking.save()` execute *before* `runNotificationTask`. All Telegram and `Notification.log` errors are caught inside `sendTelegramMessage`, `notifyAdminTelegram`, `sendCustomerStatusTelegram`, and `runNotificationTask`—a Telegram outage or timeout never rolls back a booking, fails a status update/reschedule, or emits an unhandled promise rejection.
- **Timeouts:** Each `fetch` attempt to `api.telegram.org` uses `AbortController` (`2500ms`), and `runNotificationTask` enforces a `3500ms` overall safety ceiling (`unref()` timers so they never hold the event loop open).
- **Secret Safety:** Timeout and network errors log only the sanitized reason (`Timed out after 2500ms` or `err.message`), never the bot token or request URL.
- **Deduplication:** `recentNotificationKeys` suppresses duplicate sends for identical `(bookingId, event)` or `(bookingId, status, date, time)` within 30 seconds.

---

## 5. Dependency Changes

- `package.json`: **No dependency changes.**
- `package-lock.json`: Synced `packages[""].engines.node` to `>=22.0.0` via `npm install --package-lock-only --offline` (`0` vulnerabilities, `deps match: true`, no unrelated packages upgraded, no new packages added).

---

## 6. Test Results (All Executed After Final Code Edit)

### A. Telegram Notification Lifecycle Tests (Isolated In-Memory Mocks — Zero Production Writes)
- **8/8 PASSED, 0 FAILED:**
  1. `POST /book` succeeds and awaits Telegram notification + logs `'sent'` when Telegram succeeds (`status=200`, `tgCalls=1`).
  2. `POST /book` succeeds (`status=200`, `NL-FAIL01`) and logs `'failed'` when Telegram fails with network error.
  3. `POST /admin/bookings/:id/status` succeeds (`status=302`, `type=success`, `saves=1`) when Telegram API returns `502`.
  4. `POST /admin/bookings/:id/reschedule` succeeds (`status=302`, `type=success`, `saves=1`) when Telegram fails.
  5. Duplicate notifications suppressed (`2` admin alerts + `2` identical status alerts + `1` rescheduled time = `3` Telegram calls).
  6. `runNotificationTask` uses `waitUntil` when `Symbol.for('@vercel/request-context')` exposes it (`mode=waitUntil`).
  7. `AbortController` timeout aborts cleanly (`111.8ms` for `100ms` test timeout) without throwing.
  8. `TELEGRAM_BOT_TOKEN` never leaked in logged warnings/errors; `0` unhandled promise rejections.

### B. Application Regression & Security Suite (Non-Mutating Against Live Read-Only Queries)
- **21/21 PASSED, 0 FAILED** (Homepage EN/KM & cache headers, Services SSR & `/api/services` pagination, `/book` & `/api/available-slots` `no-store`, `POST /book` 400 validation, `/status` & `/api/status` `no-store`, Admin 401 auth, Admin views `7days`/`all`/`today`/`upcoming`/`calendar`, Admin AJAX pagination, shared `moveGroupModal`, Calendar lazy-load fix, Calendar APIs & retention dry-run, optimized favicons, CSS, `Server-Timing`/`X-Response-Time`, secret isolation, responsive layout checks).

### C. Telegram Worker Unit Tests (`node scratch/test_worker_unit.mjs`)
- **7/7 PASSED, 0 FAILED** (`/health`, 403 invalid webhook secret, 200 valid webhook ack, duplicate update skip, `@bot_username` group command, non-command group ignore, group migration).

---

## 7. Remaining Limitations

1. **Per-Instance Deduplication:** `recentNotificationKeys` lives in Node memory per serverless instance, so identical concurrent retries hitting two different Vercel instances would not share the 30s dedup map.
2. **Worst-Case Latency on Telegram Outage:** When `waitUntil` is unavailable in the runtime and `api.telegram.org` stalls/drops packets, the bounded fallback awaits up to `2500ms–3500ms` before finishing the HTTP response (prevents silent notification loss without risking Vercel's `10s` function timeout).
3. **Live Vercel Verification Pending:** Whether Vercel's `"framework": null` + `api/index.js` exposes `@vercel/request-context` `waitUntil` or uses the bounded `await` fallback can only be observed on a live Vercel Preview deployment.
