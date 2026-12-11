-- ==============================================================================
-- MIGRATION: Performance Indexes for Mini Room Nail & Eyelash (Vercel + Supabase)
-- Description: Adds composite and search indexes to accelerate paginated booking
--              queries, dashboard counts, slot availability checks, and catalog
--              sorting without altering table structure or modifying data.
-- Safe & Idempotent: Uses CREATE INDEX IF NOT EXISTS only (non-destructive).
-- ==============================================================================

-- 1. Bookings: Composite index for status-first filtering and pending-beyond-7-days queries
CREATE INDEX IF NOT EXISTS idx_bookings_status_date_time
  ON bookings (status, date, time);

-- 2. Bookings: Descending created_at index for recent bookings & created-date calendar filters
CREATE INDEX IF NOT EXISTS idx_bookings_created_at_desc
  ON bookings (created_at DESC);

-- 3. Bookings: Composite date + time + created_at index matching default admin sort
CREATE INDEX IF NOT EXISTS idx_bookings_date_time_created
  ON bookings (date ASC, time ASC, created_at DESC);

-- 4. Services: Composite covering sort index for customer homepage/catalog/booking queries
CREATE INDEX IF NOT EXISTS idx_services_active_cat_price
  ON services (is_active, category, price ASC);

-- 5. Services: Group + active + price index for group-filtered catalog pagination
CREATE INDEX IF NOT EXISTS idx_services_group_active_price
  ON services (group_id, is_active, price ASC);

-- 6. Optional Trigram GIN indexes to accelerate ILIKE '%...%' search on bookings
-- Wrapped in safe DO block in case extension permissions are restricted
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
  CREATE INDEX IF NOT EXISTS idx_bookings_ref_trgm ON bookings USING gin (booking_reference gin_trgm_ops);
  CREATE INDEX IF NOT EXISTS idx_bookings_name_trgm ON bookings USING gin (customer_name gin_trgm_ops);
  CREATE INDEX IF NOT EXISTS idx_bookings_phone_trgm ON bookings USING gin (phone gin_trgm_ops);
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'Skipping pg_trgm indexes: %', SQLERRM;
END $$;
