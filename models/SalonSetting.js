const { supabase } = require('../config/supabase');
const cache = require('../utils/cache');

const SETTINGS_CACHE_KEY = 'salon_settings:default';
const SETTINGS_CACHE_TTL_MS = 60 * 1000;
const SETTINGS_COLUMNS = 'id, salon_name, salon_phone, opening_time, closing_time, slot_interval_minutes, working_days, break_start, break_end, days_off, max_concurrent_staff, created_at, updated_at';

const DEFAULT_PRIMARY_PHONE = '+855 77 681 075';
const DEFAULT_SECONDARY_PHONE = '+855 96 867 1755';

function parseSalonPhones(rawPhone) {
  const parts = String(rawPhone || '')
    .split(/\s*[\/,|]\s*/)
    .map(p => p.trim())
    .filter(Boolean);
  const salonPhone = parts[0] || DEFAULT_PRIMARY_PHONE;
  const salonPhone2 = parts[1] || DEFAULT_SECONDARY_PHONE;
  return {
    salonPhone,
    salonPhone2,
    salonPhones: [salonPhone, salonPhone2].filter(Boolean)
  };
}

function toCamelSettings(row) {
  if (!row) return null;
  const { salonPhone, salonPhone2, salonPhones } = parseSalonPhones(row.salon_phone);
  const s = {
    id: String(row.id),
    _id: String(row.id),
    salonName: row.salon_name || 'Mini Room Nail & Eyelash',
    salonPhone,
    salonPhone2,
    salonPhones,
    openingTime: row.opening_time || '09:00',
    closingTime: row.closing_time || '19:00',
    slotIntervalMinutes: Number(row.slot_interval_minutes || 30),
    workingDays: Array.isArray(row.working_days) ? row.working_days.map(Number) : [0, 1, 2, 3, 4, 5, 6],
    breakStart: row.break_start || '12:30',
    breakEnd: row.break_end || '13:30',
    daysOff: Array.isArray(row.days_off) ? row.days_off : [],
    maxConcurrentStaff: Number(row.max_concurrent_staff || 2),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };

  s.save = async function () {
    const combinedPhone = [this.salonPhone, this.salonPhone2]
      .map(p => String(p || '').trim())
      .filter(Boolean)
      .join(' / ');
    const payload = {
      salon_name: this.salonName,
      salon_phone: combinedPhone || DEFAULT_PRIMARY_PHONE,
      opening_time: this.openingTime,
      closing_time: this.closingTime,
      slot_interval_minutes: this.slotIntervalMinutes,
      working_days: this.workingDays,
      break_start: this.breakStart,
      break_end: this.breakEnd,
      days_off: this.daysOff,
      max_concurrent_staff: this.maxConcurrentStaff
    };

    const { data, error } = await supabase
      .from('salon_settings')
      .update(payload)
      .eq('id', this.id)
      .select(SETTINGS_COLUMNS)
      .single();

    if (error) {
      throw new Error(`Failed to save salon settings to Supabase: ${error.message}`);
    }
    cache.set(SETTINGS_CACHE_KEY, data, SETTINGS_CACHE_TTL_MS);
    return toCamelSettings(data);
  };

  return s;
}

const SalonSetting = {
    invalidateCache() {
      cache.del(SETTINGS_CACHE_KEY);
    },

  async getSettings(options = {}) {
      if (!options.bypassCache) {
        const cached = cache.get(SETTINGS_CACHE_KEY);
        if (cached) {
          return toCamelSettings(cached);
        }
      }

      const { data, error } = await supabase
        .from('salon_settings')
        .select(SETTINGS_COLUMNS)
        .limit(1);

      if (error) {
        console.error('[Supabase Error] getSettings:', error.message);
      }

      if (data && data.length > 0) {
        cache.set(SETTINGS_CACHE_KEY, data[0], SETTINGS_CACHE_TTL_MS);
        return toCamelSettings(data[0]);
      }

      // Default settings fallback & creation
      const defaultSettings = {
        salon_name: process.env.SALON_NAME || 'Mini Room Nail & Eyelash',
        salon_phone: process.env.SALON_PHONE || `${DEFAULT_PRIMARY_PHONE} / ${DEFAULT_SECONDARY_PHONE}`,
        opening_time: '09:00',
        closing_time: '19:00',
        slot_interval_minutes: 30,
        working_days: [0, 1, 2, 3, 4, 5, 6],
        break_start: '12:30',
        break_end: '13:30',
        days_off: [],
        max_concurrent_staff: 2
      };

      const { data: created, error: createError } = await supabase
        .from('salon_settings')
        .insert([defaultSettings])
        .select()
        .single();

      if (createError) {
        console.warn('[Supabase Warning] Could not persist default settings:', createError.message);
        return toCamelSettings({ id: 'local-default', ...defaultSettings });
      }

      return toCamelSettings(created);
    }
  };

  module.exports = SalonSetting;
