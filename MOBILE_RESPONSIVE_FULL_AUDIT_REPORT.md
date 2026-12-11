# Mobile Responsiveness & Full Scroll Audit Report

**Project:** Mini Room Nail & Eyelash Booking System  
**Date:** 2026-12-11  
**Status:** Local fixes applied and verified (`36/36` automated tests passing; no commit/push/deploy/SQL executed).

---

## 1. Root Causes Identified

1. **Bootstrap 5 `<form>`-Wrapped Scrollable Modals (`views/admin.ejs` + `public/styles.css`):**
   - All 7 Admin modals wrap `.modal-header`, `.modal-body`, and `.modal-footer` inside a `<form>` inside `.modal-content`. Without flex-column sizing on `.modal-dialog-scrollable .modal-content > form`, `.modal-body` could not shrink or scroll vertically and `.modal-content` clipped long forms and `.modal-footer` buttons on mobile.
   - Bootstrap's default `100vh` modal height could also be taller than the visible mobile viewport when browser toolbars or virtual keyboards are open (`100dvh` fixes this).
2. **`modal-body row g-3` Negative Margin & Flex-Wrap Conflict (`views/admin.ejs`):**
   - Five Admin modals (`#addServiceModal`, `#editServiceModal`, `#addGroupModal`, `#editGroupModal`, `#rescheduleModal`) combined `.modal-body` and `.row g-3` on the same element (`<div class="modal-body row g-3">`). Bootstrap's `.row` adds `-0.5rem` horizontal margins and `display: flex; flex-wrap: wrap;`, causing horizontal overflow and broken scroll height calculation inside `.modal-body` on mobile.
3. **Dual `overflow-x: hidden` on `html` and `body` (`public/styles.css`):**
   - Applying `overflow-x: hidden` alone on both `html` and `body` creates a dual scroll container on mobile browsers and breaks `position: sticky` (`.salon-nav`).
4. **Unscrollable Mobile Drawer (`public/styles.css`):**
   - `.salon-mobile-drawer` (`position: absolute; top: 100%;`) had no `max-height` or `overflow-y: auto`, clipping lower drawer links on short mobile screens.
5. **Nested Touch-Scroll Traps (`public/styles.css` & `views/admin.ejs`):**
   - `.service-radio-grid` (`max-height: 520px; overscroll-behavior: contain`) on `views/book.ejs` and `#calBookingsList` (`max-height: 580px`) on `views/admin.ejs` trapped vertical touch swipes on mobile viewports.
6. **Duplicate Modal Wrapper (`views/book.ejs`):**
   - `#profileModal` had a duplicate `<div class="modal-dialog modal-dialog-centered">` above `<div class="modal-dialog modal-dialog-centered modal-dialog-scrollable">`, causing an unclosed `<div>` (`78` open vs `77` closed).

---

## 2. All Affected Admin Sections

- **Admin Header & Mobile Drawer (`#adminMenuToggle`, `#adminMobileDrawer`):** Drawer now scrolls vertically within `calc(100dvh - 68px)`, closes on `Escape`, and returns focus to `#adminMenuToggle`.
- **Appointments Tab (Desktop Table, Mobile Cards, AJAX Pagination, Search & Filters):** Verified `.table-responsive` horizontal scroll on desktop, `.admin-mobile-cards` stacked cards on mobile, and `.salon-pagination-bar` responsive column layout (`<= 576px`).
- **Calendar Tab (`#calGrid`, `#calBookingsList`):** Responsive 7-column calendar (`768px`, `480px`) and `#calBookingsList` nested scroll trap removed below `992px`.
- **Services & Service Groups Tabs:** Responsive desktop tables + mobile card layouts preserved, shared `#moveGroupModal` scrollable.
- **All 7 Admin Modals (`#addServiceModal`, `#editServiceModal`, `#addGroupModal`, `#editGroupModal`, `#rescheduleModal`, `#moveGroupModal`, `#deleteBookingModal`):** All use `modal-dialog-scrollable`, `100dvh` max-height, proper `<div class="modal-body"><div class="row g-3">...</div></div>` nesting, and `aria-label="Close"` on `.btn-close`.
- **Salon Settings, Days Off & Data Retention:** Verified responsive form grids (`col-md-6`, `flex-column flex-sm-row`).

---

## 3. All Affected Customer Pages

- **Homepage (`views/home.ejs`):** Dual `overflow-x: clip` progressive enhancement, scrollable `.salon-mobile-drawer`, `modal-dialog-scrollable` on `#profileModal`, bottom padding for `.mobile-bottom-nav`.
- **Services Catalog (`views/services.ejs`):** Responsive group chips, AJAX pagination, scrollable `#profileModal`, `<script type="application/json" id="servicesInitialState">` clean JS parsing.
- **Booking Form (`views/book.ejs`):** Removed `.service-radio-grid` mobile nested scroll trap (`< 768px`), fixed duplicate `#profileModal` `modal-dialog` wrapper, `modal-dialog-scrollable` on `#profileModal`.
- **Booking Status (`views/status.ejs`) & Result (`views/result.ejs`):** Responsive layout, `viewport-fit=cover`, scrollable `#profileModal` on `status.ejs`.

---

## 4. Files Changed (Local Working Tree)

- `public/styles.css`
- `views/admin.ejs`
- `views/book.ejs`
- `views/home.ejs`
- `views/services.ejs`
- `views/status.ejs`

---

## 5. Exact CSS & JavaScript Fixes

- `public/styles.css`:
  - `html` & `body`: added `overflow-x: clip;` after `overflow-x: hidden;`.
  - `.salon-mobile-drawer`: added `max-height: calc(100dvh - 68px); overflow-y: auto; -webkit-overflow-scrolling: touch; overscroll-behavior: contain;`.
  - `@media (max-width: 767.98px)`: `.service-radio-grid { max-height: none; overflow-y: visible; overscroll-behavior: auto; }`.
  - `.modal-dialog-scrollable`: `max-height: calc(100dvh - 1.5rem);` and flex-column rules for `.modal-dialog-scrollable .modal-content > form`.
  - `@media (max-width: 991.98px)`: `#calBookingsList { max-height: none !important; overflow-y: visible !important; }`.
- `views/admin.ejs`:
  - Wrapped `.row g-3` inside `<div class="modal-body">` for all 5 form-grid modals; added `modal-dialog-scrollable` to `#moveGroupModal`; added `aria-label="Close"` to all 8 `.btn-close` buttons; added `Escape` key handler returning focus to `#adminMenuToggle`.
- `views/book.ejs`, `views/home.ejs`, `views/services.ejs`, `views/status.ejs`:
  - Added `modal-dialog-scrollable` to `#profileModal` (and removed duplicate `.modal-dialog` wrapper in `views/book.ejs`).

---

## 6. Viewport & Scroll Test Results

- **Automated Responsive CSS & HTML Structure Verification (`post_opt_verify_and_bench.js`):** **PASS** (`21/21`).
- **Template Tag Balance (`div`, `form`, `nav`, `table`, `ul`, `section`, `main`, `header`, `footer`) & CSS Braces (`275 / 275`):** **PASS** across all 6 templates.
- **Live Browser Screenshots (`1440px`, `1366px`, `1024px`, `768px`, `430px`, `390px`, `375px`, `360px`):**
  - **Not captured locally:** `playwright` is not installed (`playwright: NOT_INSTALLED`) and Chrome DevTools MCP is unavailable (`DevToolsActivePort` `ENOENT`). Real-browser touch-scroll and visual checks across all 8 viewports remain to be verified on Vercel Preview/Production.

---

## 7. Accessibility Findings

- Added `aria-label="Close"` to all `.btn-close` buttons in `views/admin.ejs` (alert banner + 7 modals).
- Added `Escape` key close handler for `#adminMobileDrawer` that restores focus to `#adminMenuToggle` and resets `aria-expanded="false"`.
- Bootstrap 5 modals automatically trap focus while open and restore focus to the triggering button on close.

---

## 8. Automated Test Results (Run After Final Code Edit)

| Suite | Result |
| --- | --- |
| EJS Compilation (`6/6` templates) & Pure Inline JS (`vm.Script`) | **PASS** (`6/6`) |
| HTML Tag Balance & CSS Brace Balance (`275 / 275`) | **PASS** |
| JS Syntax (`node -c`) & `vercel.json` Parse | **PASS** |
| Application Regression, Security & Benchmark (`post_opt_verify_and_bench.js`, `task-733`) | **21/21 PASS** (`0` FAIL) |
| Telegram Notification Lifecycle Tests (`telegram_notif_lifecycle_tests.js`) | **8/8 PASS** |
| Telegram Worker Unit Tests (`scratch/test_worker_unit.mjs`, `task-731`) | **7/7 PASS** |
| **Combined Automated Baseline** | **36/36 PASS** |

---

## 9. Remaining Issues

- Real-browser visual and touch-scrolling verification across `360px`–`1440px` viewports could not be automated locally and must be verified in a real browser once approved for push/deployment.
- Pending Supabase SQL migrations (`migration-service-groups.sql` then `migration-performance-indexes.sql`) remain unexecuted awaiting approval.
