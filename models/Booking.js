const { supabase } = require('../config/supabase');

function generateBookingReference() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = 'NL-';
  for (let i = 0; i < 6; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

function toCamelBooking(row) {
  if (!row) return null;
  const b = {
    id: String(row.id),
    _id: String(row.id),
    bookingReference: row.booking_reference,
    customerName: row.customer_name,
    phone: row.phone,
    serviceId: row.service_id ? String(row.service_id) : '',
    service: row.service,
    serviceKm: row.service_km || '',
    price: Number(row.price),
    durationMinutes: Number(row.duration_minutes),
    date: row.date,
    time: row.time,
    endTime: row.end_time,
    notes: row.notes || '',
    adminNotes: row.admin_notes || '',
    telegramId: row.telegram_id || '',
    source: row.source || 'website',
    language: row.language || 'en',
    status: row.status || 'pending',
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };

  b.save = async function () {
    const payload = {
      customer_name: this.customerName,
      phone: this.phone,
      service_id: this.serviceId || null,
      service: this.service,
      service_km: this.serviceKm,
      price: this.price,
      duration_minutes: this.durationMinutes,
      date: this.date,
      time: this.time,
      end_time: this.endTime,
      notes: this.notes,
      admin_notes: this.adminNotes,
      telegram_id: this.telegramId,
      source: this.source,
      language: this.language,
      status: this.status
    };

    const { data, error } = await supabase
      .from('bookings')
      .update(payload)
      .eq('id', this.id)
      .select()
      .single();

    if (error) {
      throw new Error(`Failed to update booking #${this.bookingReference}: ${error.message}`);
    }
    return toCamelBooking(data);
  };

  return b;
}

const BOOKING_DEFAULT_COLUMNS = 'id, booking_reference, customer_name, phone, service_id, service, service_km, price, duration_minutes, date, time, end_time, notes, admin_notes, telegram_id, source, language, status, created_at, updated_at';

function sanitizeOrValue(val) {
  return String(val || '').replace(/[,()]/g, ' ').trim();
}

function applyBookingFilters(query, filter = {}) {
  // Date filter (handles string equality, or $gte, $lte, $gt, $lt range objects)
  if (filter.date) {
    if (typeof filter.date === 'string') {
      query = query.eq('date', filter.date);
    } else if (typeof filter.date === 'object') {
      if (filter.date.$gte) query = query.gte('date', filter.date.$gte);
      if (filter.date.$gt) query = query.gt('date', filter.date.$gt);
      if (filter.date.$lte) query = query.lte('date', filter.date.$lte);
      if (filter.date.$lt) query = query.lt('date', filter.date.$lt);
      if (filter.date.$eq) query = query.eq('date', filter.date.$eq);
    }
  }

  // CreatedAt filter (for retention query and recently created check)
  if (filter.createdAt && typeof filter.createdAt === 'object') {
    if (filter.createdAt.$gte) query = query.gte('created_at', filter.createdAt.$gte);
    if (filter.createdAt.$gt) query = query.gt('created_at', filter.createdAt.$gt);
    if (filter.createdAt.$lte) query = query.lte('created_at', filter.createdAt.$lte);
    if (filter.createdAt.$lt) query = query.lt('created_at', filter.createdAt.$lt);
  }

  // Status filter
  if (filter.status) {
    if (typeof filter.status === 'object' && filter.status.$in) {
      query = query.in('status', filter.status.$in);
    } else if (typeof filter.status === 'string') {
      query = query.eq('status', filter.status);
    }
  }

  // ID exclusion ($ne)
  const excludeId = filter._id?.$ne || filter.id?.$ne;
  if (excludeId) {
    query = query.neq('id', String(excludeId));
  }

  // Direct bookingReference match
  if (filter.bookingReference && typeof filter.bookingReference === 'string') {
    query = query.eq('booking_reference', filter.bookingReference);
  }

  // Direct phone match
  if (filter.phone && typeof filter.phone === 'string') {
    query = query.eq('phone', filter.phone);
  }

  // Raw PostgREST OR expression (e.g. 7-day window + pending beyond)
  if (filter.$rawOr && typeof filter.$rawOr === 'string') {
    query = query.or(filter.$rawOr);
  }

  // $or searches (Admin search, Status lookup, Telegram bot search)
  if (Array.isArray(filter.$or) && filter.$or.length > 0) {
    const orParts = [];
    for (const condition of filter.$or) {
      if (condition.bookingReference) {
        const raw = condition.bookingReference.$regex ? condition.bookingReference.$regex.source || String(condition.bookingReference.$regex) : String(condition.bookingReference);
        const clean = sanitizeOrValue(raw.replace(/^\^|\$$|\\/g, ''));
        if (clean) orParts.push(`booking_reference.ilike.%${clean}%`);
      }
      if (condition.phone) {
        const raw = condition.phone.$regex ? condition.phone.$regex.source || String(condition.phone.$regex) : String(condition.phone);
        const clean = sanitizeOrValue(raw.replace(/^\^|\$$|\\/g, ''));
        if (clean) orParts.push(`phone.ilike.%${clean}%`);
      }
      if (condition.customerName) {
        const raw = condition.customerName.$regex ? condition.customerName.$regex.source || String(condition.customerName.$regex) : String(condition.customerName);
        const clean = sanitizeOrValue(raw.replace(/^\^|\$$|\\/g, ''));
        if (clean) orParts.push(`customer_name.ilike.%${clean}%`);
      }
    }
    if (orParts.length > 0) {
      query = query.or(orParts.join(','));
    }
  }

  return query;
}

class BookingQuery {
  constructor(filter = {}) {
    this.filter = filter;
    this.sortFields = [];
    this.limitCount = null;
    this.selectCols = BOOKING_DEFAULT_COLUMNS;
  }

  select(columns) {
    if (columns) this.selectCols = columns;
    return this;
  }

  sort(sortObj) {
    if (sortObj) {
      for (const [key, dir] of Object.entries(sortObj)) {
        let dbCol = 'created_at';
        if (key === 'date') dbCol = 'date';
        else if (key === 'time') dbCol = 'time';
        else if (key === 'createdAt') dbCol = 'created_at';
        else if (key === 'status') dbCol = 'status';
        this.sortFields.push({ column: dbCol, ascending: dir !== -1 });
      }
    }
    return this;
  }

  limit(n) {
    this.limitCount = n;
    return this;
  }

  lean() {
    return this.exec();
  }

  then(resolve, reject) {
    return this.exec().then(resolve, reject);
  }

  async exec() {
    let query = supabase.from('bookings').select(this.selectCols);
    query = applyBookingFilters(query, this.filter);

    // Sorting
    if (this.sortFields.length > 0) {
      for (const s of this.sortFields) {
        query = query.order(s.column, { ascending: s.ascending });
      }
    } else {
      query = query.order('created_at', { ascending: false });
    }

    // Limiting
    if (this.limitCount) {
      query = query.limit(this.limitCount);
    }

    const { data, error } = await query;
    if (error) {
      console.error('[Supabase Error] Booking.find failed:', error.message);
      return [];
    }

    return (data || []).map(toCamelBooking);
  }
}

const Booking = {
  find(filter = {}) {
    return new BookingQuery(filter);
  },

  async findPaginated({ filter = {}, sort = { date: 1, time: 1, createdAt: -1 }, page = 1, limit = 15, columns = BOOKING_DEFAULT_COLUMNS } = {}) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 15, 100));
    const safePage = Math.max(1, Number(page) || 1);
    const from = (safePage - 1) * safeLimit;
    const to = from + safeLimit - 1;

    let query = supabase.from('bookings').select(columns, { count: 'exact' });
    query = applyBookingFilters(query, filter);

    if (sort && Object.keys(sort).length > 0) {
      for (const [key, dir] of Object.entries(sort)) {
        let dbCol = 'created_at';
        if (key === 'date') dbCol = 'date';
        else if (key === 'time') dbCol = 'time';
        else if (key === 'createdAt') dbCol = 'created_at';
        else if (key === 'status') dbCol = 'status';
        query = query.order(dbCol, { ascending: dir !== -1 });
      }
    } else {
      query = query.order('created_at', { ascending: false });
    }

    query = query.range(from, to);

    const { data, count, error } = await query;
    if (error) {
      if ((error.code === 'PGRST103' || (error.message && error.message.includes('Requested range not satisfiable'))) && safePage > 1) {
        const totalExact = await this.countDocuments(filter);
        if (totalExact === 0) {
          return { items: [], total: 0, page: 1, limit: safeLimit, totalPages: 1, hasPrev: false, hasNext: false };
        }
        const clamped = Math.max(1, Math.ceil(totalExact / safeLimit));
        return this.findPaginated({ filter, sort, page: clamped, limit: safeLimit, columns });
      }
      console.error('[Supabase Error] Booking.findPaginated failed:', error.message);
      return { items: [], total: 0, page: safePage, limit: safeLimit, totalPages: 1, hasPrev: false, hasNext: false };
    }

    const total = Number(count || 0);
    const totalPages = Math.max(1, Math.ceil(total / safeLimit));
    const items = (data || []).map(toCamelBooking);

    // If requested page exceeded totalPages (e.g., after deletions), clamp and refetch only if needed
    if (safePage > totalPages && total > 0) {
      return this.findPaginated({ filter, sort, page: totalPages, limit: safeLimit, columns });
    }

    return {
      items,
      total,
      page: Math.min(safePage, totalPages),
      limit: safeLimit,
      totalPages,
      hasPrev: safePage > 1,
      hasNext: safePage < totalPages
    };
  },

  async getDashboardStats(today) {
    const [todayCount, pendingCount, confirmedCount, totalCount] = await Promise.all([
      this.countDocuments({ date: today }),
      this.countDocuments({ status: 'pending' }),
      this.countDocuments({ status: 'confirmed' }),
      this.countDocuments()
    ]);
    return { todayCount, pendingCount, confirmedCount, totalCount };
  },

  async findById(id) {
    if (!id) return null;
    const cleanId = String(id).trim();
    const { data, error } = await supabase
      .from('bookings')
      .select('*')
      .eq('id', cleanId)
      .maybeSingle();

    if (error || !data) return null;
    return toCamelBooking(data);
  },

  async findOne(filter = {}) {
    let query = supabase.from('bookings').select('*').limit(1);

    if (filter.bookingReference) {
      query = query.eq('booking_reference', filter.bookingReference);
    }
    if (filter.customerName) {
      query = query.eq('customer_name', filter.customerName);
    }
    if (filter.phone) {
      query = query.eq('phone', filter.phone);
    }
    if (filter.date) {
      query = query.eq('date', filter.date);
    }
    if (filter.id || filter._id) {
      query = query.eq('id', String(filter.id || filter._id));
    }

    const { data, error } = await query;
    if (error || !data || data.length === 0) return null;
    return toCamelBooking(data[0]);
  },

  async create(bookingData) {
    const ref = bookingData.bookingReference || generateBookingReference();
    const payload = {
      booking_reference: ref,
      customer_name: (bookingData.customerName || '').trim(),
      phone: (bookingData.phone || '').trim(),
      service_id: bookingData.serviceId ? String(bookingData.serviceId) : null,
      service: (bookingData.service || '').trim(),
      service_km: (bookingData.serviceKm || '').trim(),
      price: Number(bookingData.price || 0),
      duration_minutes: Number(bookingData.durationMinutes || 45),
      date: bookingData.date,
      time: bookingData.time,
      end_time: bookingData.endTime,
      notes: (bookingData.notes || '').trim(),
      admin_notes: (bookingData.adminNotes || '').trim(),
      telegram_id: (bookingData.telegramId || '').trim(),
      source: bookingData.source || 'website',
      language: bookingData.language || 'en',
      status: bookingData.status || 'pending'
    };

    if (bookingData.id || bookingData._id) {
      payload.id = String(bookingData.id || bookingData._id);
    }

    const { data, error } = await supabase
      .from('bookings')
      .insert([payload])
      .select()
      .single();

    if (error) {
      throw new Error(`Failed to create booking in Supabase: ${error.message}`);
    }

    return toCamelBooking(data);
  },

  async countDocuments(filter = {}) {
    let query = supabase.from('bookings').select('id', { count: 'exact', head: true });
    query = applyBookingFilters(query, filter);

    const { count, error } = await query;
    if (error) {
      console.error('[Supabase Error] countDocuments bookings:', error.message);
      return 0;
    }
    return count || 0;
  },

  async findByIdAndDelete(id) {
    if (!id) return null;
    const cleanId = String(id).trim();

    // Validate UUID format to prevent parameter manipulation or SQL injection
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(cleanId)) {
      return null;
    }

    const { data, error } = await supabase
      .from('bookings')
      .delete()
      .eq('id', cleanId)
    .select(BOOKING_DEFAULT_COLUMNS)
    .maybeSingle();

  if(error) {
    console.error('[Supabase Error] Booking.findByIdAndDelete failed:', error.message);
    throw new Error(`Failed to delete booking: ${error.message}`);
  }

  return toCamelBooking(data);
},

  async deleteMany(filter = {}) {
    let query = supabase.from('bookings').delete();

    if (filter.date) {
      query = query.eq('date', filter.date);
    }
    if (filter.customerName) {
      query = query.eq('customer_name', filter.customerName);
    }
    if (filter.phone) {
      query = query.eq('phone', filter.phone);
    }

    const { data, error } = await query.select();
    if (error) {
      console.error('[Supabase Error] deleteMany bookings:', error.message);
      return { deletedCount: 0 };
    }
    return { deletedCount: data ? data.length : 0 };
  }
};

module.exports = Booking;
