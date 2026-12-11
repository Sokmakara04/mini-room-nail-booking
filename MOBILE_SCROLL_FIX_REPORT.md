# Mobile Scroll Fix Report

**Project:** Mini Room Nail & Eyelash Booking System  
**Branch:** `preview/final-review` (local fixes applied on top of commit `c0a5726`, not yet committed)  
**Date:** 2026-12-11

---

## 1. Root Causes Identified

1. **Bootstrap 5 Scrollable Modals Wrapping `.modal-body` Inside `<form>` (`views/admin.ejs` + `public/styles.css`):**
   - All 7 Admin modals (`#addServiceModal`, `#editServiceModal`, `#addGroupModal`, `#editGroupModal`, `#rescheduleModal`, `#moveGroupModal`, `#deleteBookingModal`) place `<form>` directly inside `.modal-content`, wrapping `.modal-header`, `.modal-body`, and `.modal-footer`.
   - Bootstrap 5's `.modal-dialog-scrollable .modal-content` sets `max-height: 100%; overflow: hidden; display: flex; flex-direction: column;`, expecting `.modal-body` to be a direct flex child. Because `<form>` was a block element without flex-column sizing (`min-height: 0; overflow: hidden;`), `.modal-body` could not shrink or scroll vertically, and `.modal-content`'s `overflow: hidden` clipped long forms and bottom `.modal-footer` buttons on mobile screens.
   - `#moveGroupModal` and `#profileModal` (on customer pages) also lacked `modal-dialog-scrollable`, and Bootstrap's default `100vh` modal height could extend behind mobile browser toolbars instead of respecting `100dvh`.
   - Five Admin modals (`#addServiceModal`, `#editServiceModal`, `#addGroupModal`, `#editGroupModal`, `#rescheduleModal`) combined `.modal-body` and `.row g-3` on the same element (`<div class="modal-body row g-3">`), causing negative horizontal margins and `flex-wrap` scroll height bugs inside `.modal-body`.
   - `#profileModal` in `views/book.ejs` had a duplicate `<div class="modal-dialog modal-dialog-centered">` wrapper.
2. **Dual `overflow-x: hidden` on `html` and `body` (`public/styles.css`):**
   - Having `overflow-x: hidden` alone on both `html` and `body` creates dual scroll containers on mobile browsers, interferes with `position: sticky` (`.salon-nav`), and can lock vertical touch scrolling.
3. **Unscrollable Mobile Navigation Drawer (`public/styles.css`):**
   - `.salon-mobile-drawer` (`position: absolute; top: 100%;` inside sticky `.salon-nav`) had no `max-height` or `overflow-y: auto`, causing drawer items below the fold on short mobile viewports (`360px`–`430px` or landscape) to be unreachable.
4. **Mobile Nested Scroll Traps (`public/styles.css` & `views/admin.ejs`):**
   - `.service-radio-grid` (`max-height: 520px; overflow-y: auto; overscroll-behavior: contain;`) on `views/book.ejs` and `#calBookingsList` (`max-height: 580px; overflow-y: auto;`) on `views/admin.ejs` created tall inner scroll containers on mobile that trapped vertical finger swipes instead of letting the user scroll down to the rest of the form/page.

---

## 2. Affected Pages & Components

- **Admin Dashboard (`views/admin.ejs`):** All 7 modals (`#addServiceModal`, `#editServiceModal`, `#addGroupModal`, `#editGroupModal`, `#rescheduleModal`, `#moveGroupModal`, `#deleteBookingModal`) and `#calBookingsList` on mobile (`< 992px`).
- **Customer Website (`views/home.ejs`, `views/services.ejs`, `views/book.ejs`, `views/status.ejs`):**
  - Main page vertical scrolling & sticky navbar (`html`, `body`).
  - `.salon-mobile-drawer` on short mobile viewports.
  - `#profileModal` on small screens.
  - `.service-radio-grid` in `views/book.ejs` on mobile (`< 768px`).

---

## 3. Files Changed

- `public/styles.css`
- `views/admin.ejs`
- `views/home.ejs`
- `views/services.ejs`
- `views/book.ejs`
- `views/status.ejs`

---

## 4. Exact CSS & HTML Fixes Applied

- **`public/styles.css`:**
  - Added `overflow-x: clip;` after `overflow-x: hidden;` on `html` and `body` (progressive enhancement: prevents horizontal overflow without breaking `position: sticky` or creating a dual scroll container).
  - Added `max-height: calc(100dvh - 68px); overflow-y: auto; -webkit-overflow-scrolling: touch; overscroll-behavior: contain;` to `.salon-mobile-drawer`.
  - Disabled the `.service-radio-grid` nested scroll box on mobile (`@media (max-width: 767.98px) { .service-radio-grid { max-height: none; overflow-y: visible; overscroll-behavior: auto; } }`).
  - Added `.modal-dialog-scrollable` height constraint (`max-height: calc(100dvh - 1.5rem);`) and flex-column rules for `.modal-dialog-scrollable .modal-content > form` so `.modal-header` and `.modal-footer` stay fixed while `.modal-body` scrolls smoothly (`overflow-y: auto; -webkit-overflow-scrolling: touch; overscroll-behavior: contain;`).
  - Added `@media (max-width: 991.98px) { #calBookingsList { max-height: none !important; overflow-y: visible !important; } }`.
- **`views/admin.ejs`:** Added `modal-dialog-scrollable` to `#moveGroupModal` (all 7 admin modals now have `modal-dialog-scrollable`).
- **`views/home.ejs`, `views/services.ejs`, `views/book.ejs`, `views/status.ejs`:** Added `modal-dialog-scrollable` to `#profileModal`.

---

## 5. Responsive & Browser Test Results

- **Automated Viewport / Responsive CSS & HTML Checks (`post_opt_verify_and_bench.js`):** **PASS** (`21/21`).
- **Live Browser Screenshots (`1440px`, `1366px`, `768px`, `430px`, `390px`, `375px`, `360px`):**
  - **Not captured locally:** `playwright` is not installed (`playwright: NOT_INSTALLED`) and Chrome DevTools MCP is unavailable (`DevToolsActivePort` `ENOENT`). No screenshots were fabricated; live touch-scroll verification across these viewports should be performed on **Vercel Preview**.

---

## 6. Regression Test Results (Run After Final Edits)

- **EJS Compilation (`6/6` templates):** **PASS** (`home.ejs`, `services.ejs`, `book.ejs`, `status.ejs`, `result.ejs`, `admin.ejs`)
- **JS Syntax (`node -c`) & `vercel.json` Parse:** **PASS**
- **Application Regression, Security & Benchmark (`post_opt_verify_and_bench.js`):** **21/21 PASS** (`0` FAIL)
- **Telegram Notification Lifecycle Tests (`telegram_notif_lifecycle_tests.js`):** **8/8 PASS**
- **Telegram Worker Unit Tests (`scratch/test_worker_unit.mjs`):** **7/7 PASS**
- **Combined Automated Suites:** **36/36 PASS**

---

## 7. Remaining Issues

- Live mobile browser touch-scrolling & visual inspection (`360px`–`1440px`) on Vercel Preview after committing/pushing these local fixes to `preview/final-review`.
- Pending Supabase SQL migrations (`migration-service-groups.sql` then `migration-performance-indexes.sql`) remain unexecuted awaiting approval.
