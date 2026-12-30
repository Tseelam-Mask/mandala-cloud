const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { Pool } = require('pg');
const { router: ephemerisRouter } = require('./ephemeris');

let resend = null;
try {
  const { Resend } = require('resend');
  resend = new Resend(process.env.RESEND_API_KEY || 'placeholder');
} catch(e) {
  console.warn('[Resend] Package not available, email sending disabled:', e.message);
}

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(cors({ origin: '*', methods: ['GET','POST','PUT','DELETE','OPTIONS'] }));
app.options('*', cors());

// ── Database ───────────────────────────────────────────────────────────────────
const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

async function initDB() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      lang TEXT DEFAULT 'en',
      birth_date TEXT,
      birth_time TEXT,
      birth_lat DOUBLE PRECISION,
      birth_lon DOUBLE PRECISION,
      birth_place TEXT,
      natal_chart JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    -- migrate existing users table if columns missing
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='users' AND column_name='birth_date') THEN
        ALTER TABLE users ADD COLUMN birth_date TEXT;
        ALTER TABLE users ADD COLUMN birth_time TEXT;
        ALTER TABLE users ADD COLUMN birth_lat DOUBLE PRECISION;
        ALTER TABLE users ADD COLUMN birth_lon DOUBLE PRECISION;
        ALTER TABLE users ADD COLUMN birth_place TEXT;
        ALTER TABLE users ADD COLUMN natal_chart JSONB;
      END IF;
    END $$;
    CREATE TABLE IF NOT EXISTS dreams (
      id TEXT NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      date TEXT,
      stages JSONB DEFAULT '{}',
      symbol TEXT,
      sky_snapshot JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (id, user_id)
    );
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='dreams' AND column_name='sky_snapshot') THEN
        ALTER TABLE dreams ADD COLUMN sky_snapshot JSONB;
      END IF;
    END $$;
    -- Symbols extracted from memoryRecord per entry
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='dreams' AND column_name='symbols') THEN
        ALTER TABLE dreams ADD COLUMN symbols JSONB;
      END IF;
    END $$;
    -- Cross-entry symbol index
    CREATE TABLE IF NOT EXISTS symbol_index (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      entry_id TEXT NOT NULL,
      entry_type TEXT DEFAULT 'dream',
      symbol TEXT NOT NULL,
      symbol_type TEXT DEFAULT 'symbol',
      archetype TEXT,
      alchemical TEXT,
      moon_sign TEXT,
      sun_sign TEXT,
      mercury_retro BOOLEAN DEFAULT FALSE,
      venus_retro BOOLEAN DEFAULT FALSE,
      lunar_phase TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(user_id, entry_id, symbol)
    );
    -- One-time cleanup: pattern-reading pseudo entries no longer indexed
    DELETE FROM symbol_index WHERE entry_type = 'pattern_reading';
    -- Cards redesign: the first card game's tables are kept as legacy, not dropped
    DO $$ BEGIN
      IF to_regclass('card_sessions') IS NOT NULL AND EXISTS (
           SELECT 1 FROM information_schema.columns WHERE table_name='card_sessions' AND column_name='play_date') THEN
        ALTER TABLE card_sessions RENAME TO card_sessions_legacy;
      END IF;
    END $$;
    -- Cards v3: the earlier 22-card tables stay untouched; the v2 session table is kept as card_sessions_v2
    DO $$ BEGIN
      IF to_regclass('card_sessions') IS NOT NULL AND EXISTS (
           SELECT 1 FROM information_schema.columns WHERE table_name='card_sessions' AND column_name='fragment_chosen') THEN
        ALTER TABLE card_sessions RENAME TO card_sessions_v2;
      END IF;
    END $$;
    CREATE TABLE IF NOT EXISTS collection_cards (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      pattern_symbol TEXT NOT NULL,
      pattern_key TEXT NOT NULL,
      pattern_personal TEXT NOT NULL,
      tradition TEXT NOT NULL,
      figure TEXT NOT NULL,
      historical_moment TEXT NOT NULL,
      mirror TEXT NOT NULL,
      story TEXT NOT NULL,
      image_svg TEXT,
      image_data TEXT,
      image_credit TEXT,
      image_flagged BOOLEAN DEFAULT FALSE,
      image_pending BOOLEAN DEFAULT FALSE,
      image_failed BOOLEAN DEFAULT FALSE,
      style TEXT NOT NULL,
      atmosphere TEXT NOT NULL,
      territory TEXT NOT NULL,
      territory_color TEXT NOT NULL,
      entry_id TEXT,
      entry_essence TEXT NOT NULL,
      arrival_line TEXT NOT NULL,
      earned_at TIMESTAMPTZ DEFAULT NOW(),
      session_id INTEGER,
      card_name TEXT NOT NULL,
      card_date TEXT NOT NULL,
      view_count INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS card_sessions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      card_id INTEGER,
      pattern_symbol TEXT NOT NULL,
      pattern_count INTEGER NOT NULL,
      entry_word_one TEXT NOT NULL,
      entry_word_two TEXT NOT NULL,
      entry_word_three TEXT NOT NULL,
      selected_entry_id TEXT,
      selected_word TEXT NOT NULL,
      entry_essence TEXT NOT NULL,
      unfinished_line TEXT NOT NULL,
      question TEXT NOT NULL,
      exchange JSONB NOT NULL DEFAULT '[]',
      recognition_turn INTEGER NOT NULL DEFAULT 0,
      recognition_signal TEXT NOT NULL DEFAULT '',
      started_at TIMESTAMPTZ DEFAULT NOW(),
      card_arrived_at TIMESTAMPTZ,
      completed BOOLEAN DEFAULT FALSE,
      abandoned BOOLEAN DEFAULT FALSE,
      open_payload JSONB
    );
    ALTER TABLE collection_cards ADD COLUMN IF NOT EXISTS image_data TEXT;
    ALTER TABLE collection_cards ADD COLUMN IF NOT EXISTS image_credit TEXT;
    ALTER TABLE collection_cards ADD COLUMN IF NOT EXISTS image_flagged BOOLEAN DEFAULT FALSE;
    ALTER TABLE collection_cards ADD COLUMN IF NOT EXISTS integration_phrase TEXT;
    ALTER TABLE collection_cards ADD COLUMN IF NOT EXISTS integration_status TEXT;
    ALTER TABLE collection_cards ADD COLUMN IF NOT EXISTS checkin_response TEXT;
    ALTER TABLE card_sessions ADD COLUMN IF NOT EXISTS entry_word_sources JSONB;
    ALTER TABLE card_sessions ADD COLUMN IF NOT EXISTS unfinished_line_context TEXT;
    ALTER TABLE collection_cards ADD COLUMN IF NOT EXISTS pattern_universal TEXT;
    ALTER TABLE collection_cards ADD COLUMN IF NOT EXISTS sky JSONB;
    CREATE INDEX IF NOT EXISTS collection_cards_user_territory ON collection_cards (user_id, territory, earned_at DESC);
    CREATE INDEX IF NOT EXISTS card_sessions_user ON card_sessions (user_id, started_at DESC);
    CREATE TABLE IF NOT EXISTS feedback (
      id SERIAL PRIMARY KEY,
      email TEXT,
      text TEXT NOT NULL,
      page TEXT,
      stage TEXT,
      lang TEXT DEFAULT 'en',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    -- Map Reading sessions (Jung / subconscious map analytic sessions)
    CREATE TABLE IF NOT EXISTS map_reading_sessions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      title TEXT,
      conversation JSONB NOT NULL DEFAULT '[]',
      record JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    -- Analyst accounts (separate from patient users)
    CREATE TABLE IF NOT EXISTS analyst_accounts (
      id SERIAL PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      name TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    -- Analyst ↔ patient links
    CREATE TABLE IF NOT EXISTS analyst_patient_links (
      id SERIAL PRIMARY KEY,
      analyst_id INTEGER REFERENCES analyst_accounts(id) ON DELETE CASCADE,
      patient_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      invite_token TEXT UNIQUE NOT NULL,
      status TEXT DEFAULT 'pending',  -- pending | active | revoked
      patient_consented_at TIMESTAMPTZ,
      analyst_note TEXT,
      analyst_note_consumed BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(analyst_id, patient_user_id)
    );
    -- Patient consent flag on users table
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='users' AND column_name='analyst_consent') THEN
        ALTER TABLE users ADD COLUMN analyst_consent BOOLEAN DEFAULT FALSE;
      END IF;
    END $$;
    -- Stored clinical briefs (archived, never regenerated unless requested)
    CREATE TABLE IF NOT EXISTS clinical_briefs (
      id SERIAL PRIMARY KEY,
      patient_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      brief_text TEXT NOT NULL,
      entry_count INTEGER,
      generated_by TEXT DEFAULT 'patient',  -- 'patient' | 'analyst'
      generated_at TIMESTAMPTZ DEFAULT NOW()
    );
    -- Clinical analysis JSON (Prompt One output — pattern extraction)
    CREATE TABLE IF NOT EXISTS clinical_analysis (
      id SERIAL PRIMARY KEY,
      patient_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      analysis_json JSONB NOT NULL,
      entry_count INTEGER,
      generated_at TIMESTAMPTZ DEFAULT NOW()
    );
    -- Add analysis_json column to clinical_briefs if not present
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='clinical_briefs' AND column_name='analysis_json') THEN
        ALTER TABLE clinical_briefs ADD COLUMN analysis_json JSONB;
      END IF;
    END $$;
    -- Add from_date column to clinical_briefs (date range filter used when generating)
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='clinical_briefs' AND column_name='from_date') THEN
        ALTER TABLE clinical_briefs ADD COLUMN from_date DATE;
      END IF;
    END $$;
    -- Receptivity profile: how this person enters the work
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='users' AND column_name='receptivity_profile') THEN
        ALTER TABLE users ADD COLUMN receptivity_profile JSONB;
      END IF;
    END $$;
    -- Symbol families: psychic complexes recognized across different surface forms
    -- Map from family name → { members[], confirmed, first_linked, integration_direction }
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='users' AND column_name='symbol_families') THEN
        ALTER TABLE users ADD COLUMN symbol_families JSONB DEFAULT '{}'::jsonb;
      END IF;
    END $$;
    -- Password reset tokens
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      token TEXT UNIQUE NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      used BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  console.log('Database ready');
}

// ── Auth helpers ───────────────────────────────────────────────────────────────
const JWT_SECRET = process.env.JWT_SECRET || 'mandala-change-this-secret';

function signToken(userId) {
  return jwt.sign({ userId }, JWT_SECRET, { expiresIn: '30d' });
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  try {
    const payload = jwt.verify(header.slice(7), JWT_SECRET);
    req.userId = payload.userId;
    next();
  } catch (e) {
    res.status(401).json({ error: 'Session expired — please log in again' });
  }
}

// Railway sits behind a proxy: trust it so each user is limited by their own IP, not everyone sharing one
app.set('trust proxy', 1);

// ── Rate limiting ──────────────────────────────────────────────────────────────
const authLimiter = rateLimit({ windowMs: 15*60*1000, max: 10 });
const apiLimiter = rateLimit({ windowMs: 60*1000, max: 30 });
const guestLimiter = rateLimit({ windowMs: 60*60*1000, max: 20, message: {error:'Guest limit reached — sign in for unlimited access'} });

// ── Health ─────────────────────────────────────────────────────────────────────
const path = require('path');

// ── Admin HTML page ────────────────────────────────────────────────────────────
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

app.get('/health', (req, res) => res.json({
  status: 'alive',
  hasKey: !!process.env.ANTHROPIC_API_KEY,
  time: new Date().toISOString()
}));

// ── Ephemeris ──────────────────────────────────────────────────────────────────
app.use('/api/ephemeris', ephemerisRouter);

// ── Signup ─────────────────────────────────────────────────────────────────────
app.post('/auth/signup', authLimiter, async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  try {
    const hash = await bcrypt.hash(password, 12);
    const result = await db.query(
      'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email',
      [email.toLowerCase().trim(), hash]
    );
    const user = result.rows[0];
    res.json({ token: signToken(user.id), email: user.email });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'An account with this email already exists' });
    console.error(e);
    res.status(500).json({ error: 'Signup failed' });
  }
});

// ── Login ──────────────────────────────────────────────────────────────────────
app.post('/auth/login', authLimiter, async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
  try {
    const result = await db.query('SELECT * FROM users WHERE email = $1', [email.toLowerCase().trim()]);
    const user = result.rows[0];
    if (!user) return res.status(401).json({ error: 'Invalid email or password' });
    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) return res.status(401).json({ error: 'Invalid email or password' });
    res.json({ token: signToken(user.id), email: user.email });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Login failed' });
  }
});

// ── Password reset ─────────────────────────────────────────────────────────────
const resetLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 5 });

app.post('/auth/reset-request', resetLimiter, async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Email required' });
  try {
    const result = await db.query('SELECT id FROM users WHERE email = $1', [email.toLowerCase().trim()]);
    const user = result.rows[0];
    if (!user) return; // silent — user doesn't exist
    // Clean up expired/old tokens for this user
    await db.query('DELETE FROM password_reset_tokens WHERE user_id = $1', [user.id]);
    // Generate a secure random token
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
    await db.query(
      'INSERT INTO password_reset_tokens (user_id, token, expires_at) VALUES ($1, $2, $3)',
      [user.id, token, expiresAt]
    );
    const resetUrl = `https://tseelam-mask.github.io/Mandala/?reset=${token}`;
    if (process.env.RESEND_API_KEY && resend) {
      const fromAddr = process.env.RESEND_FROM || 'onboarding@resend.dev';
      await resend.emails.send({
        from: `Mandala <${fromAddr}>`,
        to: email.toLowerCase().trim(),
        subject: 'Reset your Mandala password',
        html: `
          <div style="font-family:Georgia,serif;max-width:480px;margin:0 auto;color:#3a2810;">
            <p style="font-size:18px;">Reset your password</p>
            <p>Click the link below to set a new password. This link expires in 1 hour.</p>
            <p><a href="${resetUrl}" style="color:#8b2635;">Reset password →</a></p>
            <p style="font-size:12px;color:#a8844a;">If you didn't request this, ignore this email.</p>
          </div>
        `
      });
      console.log('[Reset] Email sent to', email);
      res.json({ success: true });
    } else {
      // No email provider configured — return the URL directly so it can be used
      console.log('[Reset] No RESEND_API_KEY. Reset URL:', resetUrl);
      res.json({ success: true, resetUrl });
    }
  } catch (e) {
    console.error('[Reset request error]', e.message);
    if (!res.headersSent) res.status(500).json({ error: 'Request failed — please try again' });
  }
});

app.post('/auth/reset-confirm', resetLimiter, async (req, res) => {
  const { token, password } = req.body;
  if (!token || !password) return res.status(400).json({ error: 'Token and new password required' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  try {
    const result = await db.query(
      'SELECT * FROM password_reset_tokens WHERE token = $1 AND used = FALSE AND expires_at > NOW()',
      [token]
    );
    const row = result.rows[0];
    if (!row) return res.status(400).json({ error: 'Reset link is invalid or has expired' });
    const hash = await bcrypt.hash(password, 12);
    await db.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, row.user_id]);
    await db.query('UPDATE password_reset_tokens SET used = TRUE WHERE id = $1', [row.id]);
    // Return a fresh login token so user is immediately signed in
    const userResult = await db.query('SELECT email FROM users WHERE id = $1', [row.user_id]);
    const email = userResult.rows[0]?.email;
    res.json({ success: true, token: signToken(row.user_id), email });
  } catch (e) {
    console.error('[Reset confirm error]', e.message);
    res.status(500).json({ error: 'Reset failed — please try again' });
  }
});

// ── Get dreams ─────────────────────────────────────────────────────────────────
app.get('/dreams', authMiddleware, apiLimiter, async (req, res) => {
  try {
    const result = await db.query(
      'SELECT id, title, date, stages, symbol FROM dreams WHERE user_id = $1 ORDER BY created_at DESC',
      [req.userId]
    );
    res.json(result.rows);
  } catch (e) {
    res.status(500).json({ error: 'Failed to load dreams' });
  }
});

// ── Save dream (with optional sky snapshot) ────────────────────────────────────
app.put('/dreams/:id', authMiddleware, apiLimiter, async (req, res) => {
  const { title, date, stages, symbol, sky_snapshot, symbols } = req.body;
  try {
    await db.query(`
      INSERT INTO dreams (id, user_id, title, date, stages, symbol, sky_snapshot, symbols, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
      ON CONFLICT (id, user_id) DO UPDATE SET
        title = EXCLUDED.title, date = EXCLUDED.date,
        stages = EXCLUDED.stages, symbol = EXCLUDED.symbol,
        sky_snapshot = COALESCE(EXCLUDED.sky_snapshot, dreams.sky_snapshot),
        symbols = COALESCE(EXCLUDED.symbols, dreams.symbols),
        updated_at = NOW()
    `, [req.params.id, req.userId, title, date, JSON.stringify(stages),
        symbol || null, sky_snapshot ? JSON.stringify(sky_snapshot) : null,
        symbols ? JSON.stringify(symbols) : null]);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Failed to save dream' });
  }
});

// ── Delete dream + clean up symbol_index ──────────────────────────────────────
app.delete('/dreams/:id', authMiddleware, apiLimiter, async (req, res) => {
  const entryId = req.params.id;
  try {
    // Remove symbol memory footprint first (so longitudinal brief recomputes cleanly)
    await db.query(
      'DELETE FROM symbol_index WHERE entry_id=$1 AND user_id=$2',
      [entryId, req.userId]
    );
    // Then delete the dream itself
    const result = await db.query(
      'DELETE FROM dreams WHERE id=$1 AND user_id=$2',
      [entryId, req.userId]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Entry not found' });
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Failed to delete entry' });
  }
});

// ── AstroRead: retroactively populate sky snapshots for all dreams ─────────────
app.post('/api/astroread/populate', authMiddleware, async (req, res) => {
  try {
    const { buildSkySnapshot } = require('./ephemeris');
    const rows = await db.query(
      'SELECT id, created_at FROM dreams WHERE user_id=$1 AND sky_snapshot IS NULL',
      [req.userId]
    );
    let populated = 0;
    for (const row of rows.rows) {
      try {
        const snap = buildSkySnapshot(row.created_at.toISOString());
        await db.query(
          'UPDATE dreams SET sky_snapshot=$1 WHERE id=$2 AND user_id=$3',
          [JSON.stringify(snap), row.id, req.userId]
        );
        populated++;
      } catch(e) { /* skip individual failures */ }
    }
    res.json({ success: true, populated, total: rows.rows.length });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── AstroRead: longitudinal correlation summary ────────────────────────────────
app.get('/api/astroread/summary', authMiddleware, async (req, res) => {
  try {
    const dreamRows = await db.query(
      `SELECT id, title, date, stages, symbol, sky_snapshot, created_at
       FROM dreams WHERE user_id=$1 AND sky_snapshot IS NOT NULL ORDER BY created_at ASC`,
      [req.userId]
    );
    const userRow = await db.query(
      'SELECT natal_chart FROM users WHERE id=$1', [req.userId]
    );
    const natalChart = userRow.rows[0]?.natal_chart || null;
    const dreams = dreamRows.rows;

    // Distributions
    const moonDist = {}, sunDist = {};
    const mercRetro = { retro: 0, direct: 0 };
    const venusRetro = { retro: 0, direct: 0 };
    const lunarPhases = { new: 0, waxing: 0, full: 0, waning: 0 };
    // Per-entry-type moon distributions
    const moonByType = {}; // { dream: {Scorpio:3,...}, sign: {...}, ... }
    const typeCounts = {};

    const entries = dreams.map(d => {
      const snap = d.sky_snapshot;
      if (!snap || !snap.planets) return null;
      const p = snap.planets;
      // Infer entry type from stages JSONB
      const st = d.stages || {};
      const entryType = st.entryType || d.symbol?.split(':')[0] || 'dream';
      const moonSign = p.moon?.sign, sunSign = p.sun?.sign;
      if (moonSign) moonDist[moonSign] = (moonDist[moonSign]||0)+1;
      if (sunSign)  sunDist[sunSign]   = (sunDist[sunSign]||0)+1;
      if (p.mercury?.retrograde) mercRetro.retro++; else mercRetro.direct++;
      if (p.venus?.retrograde)   venusRetro.retro++; else venusRetro.direct++;
      const sunLon = p.sun?.longitude||0, moonLon = p.moon?.longitude||0;
      const angle  = ((moonLon - sunLon) + 360) % 360;
      if (angle < 45 || angle >= 315)   lunarPhases.new++;
      else if (angle < 135)             lunarPhases.waxing++;
      else if (angle < 225)             lunarPhases.full++;
      else                              lunarPhases.waning++;
      // Per-type breakdowns
      if (!moonByType[entryType]) moonByType[entryType] = {};
      if (moonSign) moonByType[entryType][moonSign] = (moonByType[entryType][moonSign]||0)+1;
      typeCounts[entryType] = (typeCounts[entryType]||0)+1;
      return {
        id: d.id, title: d.title, date: d.date, created_at: d.created_at,
        entryType, moonSign, sunSign,
        mercury_retro: p.mercury?.retrograde, venus_retro: p.venus?.retrograde,
        saturn_sign: p.saturn?.sign, north_node_sign: p.northNode?.sign,
        sun_lon: sunLon, moon_lon: moonLon, symbol: d.symbol,
        has_journal: !!(st.journal),
        journal_excerpt: st.journal ? st.journal.slice(0,120) : null,
      };
    }).filter(Boolean);

    // Natal correlations
    let natalCorrelations = null;
    if (natalChart && natalChart.planets) {
      const np = natalChart.planets;
      const natalMoon = np.moon?.sign, natalSun = np.sun?.sign, natalAsc = natalChart.ascendantSign;
      natalCorrelations = {
        natalMoon, natalSun, natalAsc,
        entriesUnderNatalMoonSign: entries.filter(e=>e.moonSign===natalMoon).length,
        entriesUnderNatalSunSign:  entries.filter(e=>e.sunSign===natalSun).length,
        entriesWhileMoonInAsc:     entries.filter(e=>e.moonSign===natalAsc).length,
      };
    }

    // Sort per-type moon distributions
    const moonByTypeSorted = {};
    for (const [type, dist] of Object.entries(moonByType)) {
      moonByTypeSorted[type] = Object.entries(dist).sort((a,b)=>b[1]-a[1]);
    }

    res.json({
      success: true,
      totalEntries: entries.length,
      typeCounts,
      moonDistribution: Object.entries(moonDist).sort((a,b)=>b[1]-a[1]),
      sunDistribution:  Object.entries(sunDist).sort((a,b)=>b[1]-a[1]),
      moonByType: moonByTypeSorted,
      mercuryRetrograde: mercRetro,
      venusRetrograde: venusRetro,
      lunarPhases,
      natalCorrelations,
      entries,
    });
  } catch(e) {
    console.error('AstroRead error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ── Derive symbols from a Pass 1 memoryRecord with no LLM call ────────────────
const _VALID_ARCHETYPES = ['shadow','anima','animus','self','persona','trickster','wise_old_man','great_mother','hero','child'];
function deriveSymbolsFromRecord(rec) {
  if (!rec || typeof rec !== 'object' || !Array.isArray(rec.images)) return null;
  const clean = a => [...new Set(a.map(x => String(x || '').trim().toLowerCase()).filter(x => x.length >= 2))];
  const symbols = clean(rec.images.map(i => i && i.symbol)).slice(0, 8);
  const figArr = Array.isArray(rec.figures) ? rec.figures : [];
  const figures = clean(figArr.map(f => f && f.name)).slice(0, 5);
  const arch = new Set();
  for (const f of figArr) {
    const c = String((f && f.archetypal_category) || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (_VALID_ARCHETYPES.includes(c)) arch.add(c);
  }
  if (Array.isArray(rec.shadow_content) && rec.shadow_content.length) arch.add('shadow');
  if (rec.anima_animus_presence) arch.add('anima');
  if (rec.self_imagery) arch.add('self');
  const alch = rec.alchemical_territory && rec.alchemical_territory.primary;
  if (!symbols.length && !figures.length && !arch.size) return null;
  return {
    archetypes: [...arch],
    symbols,
    figures,
    alchemical: ['nigredo','albedo','citrinitas','rubedo'].includes(alch) ? alch : 'unknown',
    emotionalRegister: '',
    threshold: !!(rec.individuation_marker && rec.individuation_marker.threshold_crossed)
  };
}

// ── Symbol extraction helper ───────────────────────────────────────────────────
async function extractSymbols(memoryRecord, entryType, apiKey) {
  if (!memoryRecord || !apiKey) return null;
  const text = typeof memoryRecord === 'string' ? memoryRecord : JSON.stringify(memoryRecord);
  if (text.length < 30) return null;
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5',
        max_tokens: 400,
        system: `You extract Jungian symbolic content from dream/psyche journal entries. Return ONLY valid JSON, no prose.`,
        messages: [{
          role: 'user',
          content: `Extract the core symbolic content from this ${entryType} entry record. Return JSON with these fields:
{
  "archetypes": ["shadow","anima","self","persona","animus","trickster","wise_old_man","great_mother","hero","child","other"],
  "symbols": ["list of concrete symbols: water, serpent, tower, fire, mirror, etc — max 8, only what actually appears"],
  "figures": ["named or described figures that appear: mother, stranger, king, etc — max 5"],
  "alchemical": "nigredo|albedo|citrinitas|rubedo|unknown",
  "emotionalRegister": "one phrase: numinous dread, ecstatic expansion, etc",
  "threshold": true/false
}

Entry record: ${text.slice(0, 800)}`
        }]
      })
    });
    const data = await res.json();
    const raw = data.content?.[0]?.text || '';
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return null;
    return JSON.parse(match[0]);
  } catch(e) {
    console.error('Symbol extraction error:', e.message);
    return null;
  }
}

// ── Index a single entry's symbols into symbol_index ──────────────────────────
async function indexEntrySymbols(userId, entry, symbols) {
  if (!symbols) return;
  const snap = entry.sky_snapshot;
  const p = snap?.planets || {};
  const moonSign = p.moon?.sign || null;
  const sunSign = p.sun?.sign || null;
  const mercRetro = p.mercury?.retrograde || false;
  const venusRetro = p.venus?.retrograde || false;
  const sunLon = p.sun?.longitude || 0;
  const moonLon = p.moon?.longitude || 0;
  const angle = ((moonLon - sunLon) + 360) % 360;
  const lunarPhase = angle < 45 || angle >= 315 ? 'new'
    : angle < 135 ? 'waxing' : angle < 225 ? 'full' : 'waning';
  const st = entry.stages || {};
  const entryType = st.entryType || entry.symbol?.split(':')[0] || 'dream';
  const alchemical = symbols.alchemical || null;

  const allSymbols = [
    ...(symbols.symbols || []).map(s => ({ s, type: 'symbol' })),
    ...(symbols.archetypes || []).map(s => ({ s, type: 'archetype' })),
    ...(symbols.figures || []).map(s => ({ s, type: 'figure' })),
  ];

  for (const { s, type } of allSymbols) {
    if (!s || s.length < 2) continue;
    try {
      await db.query(`
        INSERT INTO symbol_index
          (user_id, entry_id, entry_type, symbol, symbol_type, archetype, alchemical,
           moon_sign, sun_sign, mercury_retro, venus_retro, lunar_phase, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        ON CONFLICT (user_id, entry_id, symbol) DO NOTHING
      `, [userId, entry.id, entryType, s.toLowerCase(), type,
          type === 'archetype' ? s.toLowerCase() : null,
          alchemical, moonSign, sunSign, mercRetro, venusRetro, lunarPhase,
          entry.created_at]);
    } catch(e) { /* skip dup */ }
  }
}

// ── POST /api/symbols/extract — extract + store symbols for one entry ──────────
app.post('/api/symbols/extract', authMiddleware, async (req, res) => {
  const { entryId } = req.body;
  if (!entryId) return res.status(400).json({ error: 'entryId required' });
  try {
    const row = await db.query(
      'SELECT * FROM dreams WHERE id=$1 AND user_id=$2', [entryId, req.userId]
    );
    if (!row.rows.length) return res.status(404).json({ error: 'Entry not found' });
    const entry = row.rows[0];
    const st = entry.stages || {};
    const memRec = st.memoryRecord || st.journal || st.reflection || '';
    const entryType = st.entryType || 'dream';
    const symbols = await extractSymbols(memRec, entryType, process.env.ANTHROPIC_API_KEY);
    if (symbols) {
      await db.query('UPDATE dreams SET symbols=$1 WHERE id=$2 AND user_id=$3',
        [JSON.stringify(symbols), entryId, req.userId]);
      await indexEntrySymbols(req.userId, entry, symbols);
    }
    res.json({ success: true, symbols });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── POST /api/symbols/populate — retroactively extract all entries ─────────────
app.post('/api/symbols/populate', authMiddleware, async (req, res) => {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'No API key' });
  try {
    const rows = await db.query(
      'SELECT * FROM dreams WHERE user_id=$1 AND symbols IS NULL ORDER BY created_at ASC',
      [req.userId]
    );
    let processed = 0, failed = 0;
    for (const entry of rows.rows) {
      try {
        const st = entry.stages || {};
        const memRec = st.memoryRecord || st.journal || st.reflection || '';
        const entryType = st.entryType || 'dream';
        // Free path: derive from the structured Pass 1 record. LLM only for legacy plain-text entries.
        let symbols = deriveSymbolsFromRecord(memRec);
        let usedLLM = false;
        if (!symbols && typeof memRec === 'string' && memRec.length >= 30) {
          symbols = await extractSymbols(memRec, entryType, apiKey);
          usedLLM = true;
        }
        if (symbols) {
          await db.query('UPDATE dreams SET symbols=$1 WHERE id=$2 AND user_id=$3',
            [JSON.stringify(symbols), entry.id, req.userId]);
          await indexEntrySymbols(req.userId, entry, symbols);
          processed++;
        }
        if (usedLLM) await new Promise(r => setTimeout(r, 500));
      } catch(e) { failed++; }
    }
    res.json({ success: true, processed, failed, total: rows.rows.length });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── POST /api/symbols/reindex — rebuild symbol_index from existing symbols ─────
app.post('/api/symbols/reindex', authMiddleware, async (req, res) => {
  try {
    await db.query('DELETE FROM symbol_index WHERE user_id=$1', [req.userId]);
    const rows = await db.query(
      'SELECT * FROM dreams WHERE user_id=$1 AND symbols IS NOT NULL', [req.userId]
    );
    let indexed = 0;
    for (const entry of rows.rows) {
      await indexEntrySymbols(req.userId, entry, entry.symbols);
      indexed++;
    }
    res.json({ success: true, indexed });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Receptivity profile computation ───────────────────────────────────────────
// Scores five doorways (0–1) from behavioral signals already in the data.
// Confidence-dampened when entry count < 5. Cached to users.receptivity_profile.
async function computeReceptivityProfile(userId) {
  // Pull all entries with the fields we score against
  const entryRows = await db.query(`
    SELECT
      stages->>'entryType' AS entry_type,
      stages->'memoryRecord'->'images' AS images,
      stages->'memoryRecord'->'figures' AS figures,
      stages->'memoryRecord'->>'somatic_summary' AS somatic_summary,
      stages->'memoryRecord'->>'oracle_question_left_open' AS oracle_question,
      stages->'memoryRecord'->'individuation_marker' AS individuation
    FROM dreams
    WHERE user_id=$1 AND stages->'memoryRecord' IS NOT NULL
    ORDER BY created_at ASC
  `, [userId]);

  // Pull patternsRecord dreamer_insight count (language_shift proxy at session level)
  const sessionRows = await db.query(`
    SELECT record->>'dreamer_insight' AS dreamer_insight
    FROM map_reading_sessions
    WHERE user_id=$1 AND record IS NOT NULL
  `, [userId]);

  const entries = entryRows.rows;
  const entryCount = entries.length;

  // Scores accumulate as 0–1 ratios; we average across entries.
  let sym = 0, som = 0, nar = 0, rel = 0;
  let symN = 0, somN = 0, narN = 0, relN = 0;

  for (const e of entries) {
    const images  = Array.isArray(e.images)  ? e.images  : (e.images  ? JSON.parse(e.images)  : []);
    const figures = Array.isArray(e.figures) ? e.figures : (e.figures ? JSON.parse(e.figures) : []);
    const individuation = typeof e.individuation === 'object' && e.individuation !== null
      ? e.individuation
      : (e.individuation ? JSON.parse(e.individuation) : {});
    const signals = individuation.threshold_signals || {};

    // ── Symbolic ──────────────────────────────────────────────────────────────
    // active_relationship images + language_shift threshold signal
    if (images.length > 0) {
      const activeImages = images.filter(img => img.engagement_level === 'active_relationship').length;
      sym += activeImages / images.length;
      symN++;
    }
    if (signals.language_shift) { sym += 0.5; symN++; }

    // ── Somatic ───────────────────────────────────────────────────────────────
    // somatic_charge on images + non-empty somatic_summary + feeling entry type
    if (images.length > 0) {
      const somaticImages = images.filter(img => img.somatic_charge).length;
      som += somaticImages / images.length;
      somN++;
    }
    if (e.somatic_summary && e.somatic_summary.trim().length > 10) { som += 1; somN++; }
    if (e.entry_type === 'feeling') { som += 0.75; somN++; }
    if (signals.somatic_confirmed) { som += 0.5; somN++; }

    // ── Narrative ─────────────────────────────────────────────────────────────
    // journal entry type + substantive oracle_question responses
    if (e.entry_type === 'journal') { nar += 1; narN++; }
    if (e.oracle_question && e.oracle_question.trim().length > 30) { nar += 1; narN++; }

    // ── Relational ────────────────────────────────────────────────────────────
    // figure count + active/projected relationship states
    if (figures.length > 0) {
      rel += Math.min(figures.length / 3, 1); // 3+ figures = full signal
      const activeRel = figures.filter(f =>
        f.relationship_state === 'active_relationship' || f.relationship_state === 'projected'
      ).length;
      if (activeRel > 0) { rel += activeRel / figures.length; }
      relN += 2;
    }
  }

  // dreamer_insight across patternsRecord sessions (symbolic + narrative signal)
  const insightCount = sessionRows.rows.filter(r => r.dreamer_insight && r.dreamer_insight.trim().length > 10).length;
  if (insightCount > 0) {
    sym += Math.min(insightCount / 3, 1) * 0.5;
    symN++;
    nar += Math.min(insightCount / 3, 1) * 0.3;
    narN++;
  }

  // Normalize doorway scores to 0–1
  const rawSymbolic  = symN > 0 ? Math.min(sym / symN, 1) : 0.5;
  const rawSomatic   = somN > 0 ? Math.min(som / somN, 1) : 0.5;
  const rawNarrative = narN > 0 ? Math.min(nar / narN, 1) : 0.5;
  const rawRelational = relN > 0 ? Math.min(rel / relN, 1) : 0.5;

  // Sparse: inverse of average engagement across other doorways
  const avgEngagement = (rawSymbolic + rawSomatic + rawNarrative + rawRelational) / 4;
  const rawSparse = Math.max(0, 1 - avgEngagement);

  // Confidence dampening: fewer than 5 entries pulls all scores toward 0.5
  const confidence = Math.min(entryCount / 5, 1.0);
  const dampen = s => 0.5 + (s - 0.5) * confidence;

  const doorways = {
    symbolic:   parseFloat(dampen(rawSymbolic).toFixed(3)),
    somatic:    parseFloat(dampen(rawSomatic).toFixed(3)),
    narrative:  parseFloat(dampen(rawNarrative).toFixed(3)),
    relational: parseFloat(dampen(rawRelational).toFixed(3)),
    sparse:     parseFloat(dampen(rawSparse).toFixed(3)),
  };

  // primary/secondary only when confidence >= 0.6 (at least 3 entries)
  let primary = null, secondary = null;
  if (confidence >= 0.6) {
    const sorted = Object.entries(doorways).sort((a, b) => b[1] - a[1]);
    primary   = sorted[0][0];
    secondary = sorted[1][0];
    // Sparse as primary means no dominant doorway — treat as null for injection
    if (primary === 'sparse' && doorways.sparse < 0.65) primary = null;
  }

  const profile = {
    computed_at: new Date().toISOString(),
    entry_count_at_computation: entryCount,
    doorways,
    primary,
    secondary,
    notes: '',
  };

  // Cache to users table (fire-and-forget on failure — brief still returns)
  await db.query(
    'UPDATE users SET receptivity_profile=$1 WHERE id=$2',
    [JSON.stringify(profile), userId]
  ).catch(err => console.error('receptivity_profile cache write failed:', err));

  return profile;
}

// ── Symbol family accumulation ────────────────────────────────────────────────
// Called after each Pass 2 extraction with the symbolic_lineage_connections
// the extraction model proposed. Uses Haiku to classify same/related/new
// against existing family names before writing.

async function updateSymbolFamilies(userId, lineageConnections) {
  if (!lineageConnections || lineageConnections.length === 0) return null;

  // Load current families from DB
  const userRow = await db.query('SELECT symbol_families FROM users WHERE id=$1', [userId]);
  const families = userRow.rows[0]?.symbol_families || {};

  const existingNames = Object.keys(families);

  for (const conn of lineageConnections) {
    if (!conn.symbol || !conn.proposed_family) continue;
    // Only act on high or medium confidence proposals
    if (conn.confidence === 'low') continue;

    const proposedFamily = conn.proposed_family.trim();
    const symbolName = conn.symbol.trim();
    const basis = conn.basis || '';

    if (existingNames.length === 0) {
      // First family — create directly
      families[proposedFamily] = {
        members: [symbolName],
        confirmed: false,
        first_linked: new Date().toISOString(),
        integration_direction: null,
      };
      existingNames.push(proposedFamily);
      continue;
    }

    // Ask Haiku: does this proposed family name refer to an existing one?
    const classifierPrompt = `You are classifying a proposed symbolic family name against an existing list.

Existing family names:
${existingNames.map((n, i) => `${i + 1}. "${n}"`).join('\n')}

Proposed new family name: "${proposedFamily}"
Symbol being added: "${symbolName}"
Analyst basis: "${basis}"

Respond with ONLY valid JSON in one of these three shapes:
{"result": "same", "existing": "<exact existing name>"}
{"result": "related", "existing": "<closest existing name>", "distinction": "<one sentence>"}
{"result": "new"}

"same" = this proposed name refers to the same psychic complex as an existing family (different wording, same content).
"related" = overlapping but meaningfully distinct complexes — keep separate.
"new" = genuinely distinct, no existing family covers it.`;

    let classification = { result: 'new' };
    try {
      const raw = await anthropic.messages.create({
        model: 'claude-haiku-4-5',
        max_tokens: 80,
        messages: [{ role: 'user', content: classifierPrompt }],
      });
      const text = raw.content[0]?.text?.trim() || '';
      classification = JSON.parse(text);
    } catch (e) {
      console.warn('[SymbolFamilies] Haiku classifier failed:', e.message);
      // Default: treat as new rather than merging wrongly
      classification = { result: 'new' };
    }

    if (classification.result === 'same' && classification.existing && families[classification.existing]) {
      // Add symbol to existing family
      const fam = families[classification.existing];
      if (!fam.members.includes(symbolName)) {
        fam.members.push(symbolName);
      }
    } else if (classification.result === 'new') {
      // Create new unconfirmed family
      if (!families[proposedFamily]) {
        families[proposedFamily] = {
          members: [symbolName],
          confirmed: false,
          first_linked: new Date().toISOString(),
          integration_direction: null,
        };
        existingNames.push(proposedFamily);
      } else {
        // Name already exists — just add the symbol
        if (!families[proposedFamily].members.includes(symbolName)) {
          families[proposedFamily].members.push(symbolName);
        }
      }
    }
    // "related" — log but do not merge; keep families separate
    // (future: could store a lineage_links field for the confirmation UI)
  }

  // Persist updated families
  await db.query(
    'UPDATE users SET symbol_families=$1 WHERE id=$2',
    [JSON.stringify(families), userId]
  ).catch(err => console.error('[SymbolFamilies] DB write failed:', err));

  return families;
}

// POST /api/symbols/lineage — receive lineage connections from Pass 2 extraction
app.post('/api/symbols/lineage', authMiddleware, async (req, res) => {
  try {
    const { lineageConnections } = req.body;
    if (!Array.isArray(lineageConnections)) {
      return res.status(400).json({ error: 'lineageConnections must be an array' });
    }
    const families = await updateSymbolFamilies(req.userId, lineageConnections);
    res.json({ symbolFamilies: families });
  } catch (err) {
    console.error('[SymbolFamilies] lineage endpoint error:', err);
    res.status(500).json({ error: 'internal' });
  }
});

// ── GET /api/longitudinal/brief — living cross-entry brief for Oracle ──────────
app.get('/api/longitudinal/brief', authMiddleware, async (req, res) => {
  try {
    const days = parseInt(req.query.days) || 90;
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

    // Symbol frequency + sky correlations from symbol_index
    const symRows = await db.query(`
      SELECT symbol, symbol_type, archetype, alchemical,
             COUNT(*) as count,
             COUNT(*) FILTER (WHERE mercury_retro = TRUE) as mercury_retro_count,
             COUNT(*) FILTER (WHERE venus_retro = TRUE) as venus_retro_count,
             MODE() WITHIN GROUP (ORDER BY moon_sign) as top_moon_sign,
             MODE() WITHIN GROUP (ORDER BY lunar_phase) as top_phase,
             MODE() WITHIN GROUP (ORDER BY entry_type) as top_entry_type
      FROM symbol_index
      WHERE user_id=$1 AND created_at >= $2
      GROUP BY symbol, symbol_type, archetype, alchemical
      ORDER BY count DESC
      LIMIT 30
    `, [req.userId, since]);

    // Entry counts per type + alchemical stage
    const entryRows = await db.query(`
      SELECT
        stages->>'entryType' as entry_type,
        symbols->>'alchemical' as alchemical,
        COUNT(*) as count
      FROM dreams
      WHERE user_id=$1 AND created_at >= $2
      GROUP BY entry_type, alchemical
      ORDER BY count DESC
    `, [req.userId, since]);

    // Alchemical arc: earliest third vs recent third
    const allRows = await db.query(`
      SELECT symbols->>'alchemical' as alchemical, created_at
      FROM dreams WHERE user_id=$1 AND symbols IS NOT NULL
      ORDER BY created_at ASC
    `, [req.userId]);
    const all = allRows.rows.filter(r => r.alchemical && r.alchemical !== 'unknown');
    const third = Math.max(1, Math.floor(all.length / 3));
    const earliest = all.slice(0, third).map(r => r.alchemical);
    const recent   = all.slice(-third).map(r => r.alchemical);
    const mode = arr => {
      const m = {}; arr.forEach(v => m[v]=(m[v]||0)+1);
      return Object.entries(m).sort((a,b)=>b[1]-a[1])[0]?.[0] || null;
    };

    // Archetype evolution: first appearance vs most recent
    const archetypeRows = await db.query(`
      SELECT symbol, MIN(created_at) as first_seen, MAX(created_at) as last_seen, COUNT(*) as count
      FROM symbol_index
      WHERE user_id=$1 AND symbol_type='archetype' AND created_at >= $2
      GROUP BY symbol ORDER BY count DESC LIMIT 8
    `, [req.userId, since]);

    // Moon sign productivity
    const moonProdRows = await db.query(`
      SELECT moon_sign, COUNT(*) as count,
             COUNT(DISTINCT entry_id) as entries
      FROM symbol_index
      WHERE user_id=$1 AND created_at >= $2 AND moon_sign IS NOT NULL
      GROUP BY moon_sign ORDER BY entries DESC LIMIT 5
    `, [req.userId, since]);

    const recurringSymbols = symRows.rows.filter(r => r.count >= 2).map(r => ({
      symbol: r.symbol,
      type: r.symbol_type,
      count: parseInt(r.count),
      topMoonSign: r.top_moon_sign,
      topPhase: r.top_phase,
      topEntryType: r.top_entry_type,
      mercuryRetroCount: parseInt(r.mercury_retro_count),
      alchemical: r.alchemical,
    }));

    // Pattern reading sessions — aggregate open threads across all sessions
    const allSessionsRow = await db.query(
      `SELECT record, updated_at FROM map_reading_sessions
       WHERE user_id=$1 AND record IS NOT NULL
       ORDER BY updated_at DESC`,
      [req.userId]
    );

    let lastPatternReading = null;
    let openThreads = { openQuestions: [], unmetArrivals: [] };

    if (allSessionsRow.rows.length) {
      // Most recent session for the named insight / epigraph (unchanged)
      const latestRec = allSessionsRow.rows[0].record;
      lastPatternReading = {
        date: allSessionsRow.rows[0].updated_at,
        whatWasNamed: latestRec.what_was_named || null,
        dreamerInsight: latestRec.dreamer_insight || null,
        openQuestions: latestRec.open_questions || [],
        alchemicalStage: latestRec.alchemical_stage_observed || null,
        archetypalMovement: latestRec.archetypal_movement || null,
        arrestedMoment: latestRec.arrested_moment || null,
        symbolsDiscussed: latestRec.symbols_discussed || [],
      };

      // Cross-session thread aggregation with recency weighting
      // Weight: index 0 (most recent) = 1.0, index 1 = 0.75, index 2 = 0.5, older = 0.25
      const sessionWeights = [1.0, 0.75, 0.5];
      const qMap = new Map(); // key → { text, weight, sessionDates[], mostRecent }
      const aMap = new Map();

      allSessionsRow.rows.forEach((row, idx) => {
        const rec = row.record;
        const w = sessionWeights[idx] ?? 0.25;
        const sessionDate = row.updated_at;

        (rec.open_questions || []).forEach(q => {
          if (!q || !q.trim()) return;
          const key = q.trim().toLowerCase().slice(0, 60);
          const existing = qMap.get(key);
          if (existing) {
            existing.weight += w;
            existing.sessionDates.push(sessionDate);
          } else {
            qMap.set(key, { text: q.trim(), weight: w, sessionDates: [sessionDate], mostRecent: sessionDate });
          }
        });

        (rec.unmet_arrivals || []).forEach(a => {
          if (!a || !a.trim()) return;
          const key = a.trim().toLowerCase().slice(0, 60);
          const existing = aMap.get(key);
          if (existing) {
            existing.weight += w;
            existing.sessionDates.push(sessionDate);
          } else {
            aMap.set(key, { text: a.trim(), weight: w, sessionDates: [sessionDate], mostRecent: sessionDate });
          }
        });
      });

      // Surface threads that are persistent (2+ sessions) or recent enough (weight >= 0.5)
      // Single-appearance threads from more than 2 sessions ago are dropped
      const sortByWeight = map => Array.from(map.values())
        .filter(t => t.sessionDates.length >= 2 || t.weight >= 0.5)
        .sort((a, b) => b.weight - a.weight)
        .slice(0, 5)
        .map(t => ({
          text: t.text,
          sessionCount: t.sessionDates.length,
          mostRecent: t.mostRecent,
          persistent: t.sessionDates.length >= 2,
        }));

      openThreads = {
        openQuestions: sortByWeight(qMap),
        unmetArrivals: sortByWeight(aMap),
      };
    }

    // Compute and cache receptivity profile (uses whole corpus, not date-windowed)
    const receptivityProfile = await computeReceptivityProfile(req.userId)
      .catch(err => { console.error('receptivity profile error:', err); return null; });

    // ── Integration tracking: symbol/figure engagement arc ───────────────────
    // For each recurring symbol, compare engagement_level across time.
    // Shows whether relationship to the image has deepened, defended, or stalled.
    const ENGAGEMENT_RANK = {
      'never_addressed': 0, 'avoided': 1, 'observed_not_engaged': 2,
      'partially_metabolized': 3, 'active_relationship': 4,
    };

    // Pull all entries in chronological order with their images and figures
    const arcEntryRows = await db.query(`
      SELECT id, created_at,
             stages->'memoryRecord'->'images' AS images,
             stages->'memoryRecord'->'figures' AS figures
      FROM dreams
      WHERE user_id=$1 AND stages->'memoryRecord' IS NOT NULL
      ORDER BY created_at ASC
    `, [req.userId]);

    // Build per-symbol chronological engagement list
    const symbolTimeline = new Map(); // symbol → [{date, engagement, entryId}]
    const figureTimeline = new Map(); // figure name → [{date, state, entryId}]

    for (const row of arcEntryRows.rows) {
      const images  = Array.isArray(row.images)  ? row.images  : (row.images  ? JSON.parse(row.images)  : []);
      const figures = Array.isArray(row.figures) ? row.figures : (row.figures ? JSON.parse(row.figures) : []);

      for (const img of images) {
        if (!img.symbol || !img.engagement_level) continue;
        const key = img.symbol.toLowerCase().trim();
        if (!symbolTimeline.has(key)) symbolTimeline.set(key, []);
        symbolTimeline.get(key).push({ date: row.created_at, engagement: img.engagement_level, entryId: row.id });
      }
      for (const fig of figures) {
        if (!fig.name || !fig.relationship_state) continue;
        const key = fig.name.toLowerCase().trim();
        if (!figureTimeline.has(key)) figureTimeline.set(key, []);
        figureTimeline.get(key).push({ date: row.created_at, state: fig.relationship_state, entryId: row.id });
      }
    }

    // Compute arc for symbols appearing 2+ times where engagement has changed
    const evolutionArcs = [];
    for (const [symbol, appearances] of symbolTimeline) {
      if (appearances.length < 2) continue;
      const earliest = appearances[0].engagement;
      const mostRecent = appearances[appearances.length - 1].engagement;
      const earliestRank = ENGAGEMENT_RANK[earliest] ?? 2;
      const recentRank = ENGAGEMENT_RANK[mostRecent] ?? 2;
      if (earliestRank === recentRank) continue; // no movement, skip
      evolutionArcs.push({
        symbol,
        kind: 'image',
        earliest,
        mostRecent,
        count: appearances.length,
        direction: recentRank > earliestRank ? 'integrating' : 'defended',
        rankDelta: recentRank - earliestRank,
      });
    }
    for (const [name, appearances] of figureTimeline) {
      if (appearances.length < 2) continue;
      const earliest = appearances[0].state;
      const mostRecent = appearances[appearances.length - 1].state;
      const earliestRank = ENGAGEMENT_RANK[earliest] ?? 2;
      const recentRank = ENGAGEMENT_RANK[mostRecent] ?? 2;
      if (earliestRank === recentRank) continue;
      evolutionArcs.push({
        symbol: name,
        kind: 'figure',
        earliest,
        mostRecent,
        count: appearances.length,
        direction: recentRank > earliestRank ? 'integrating' : 'defended',
        rankDelta: recentRank - earliestRank,
      });
    }
    // Sort by absolute movement magnitude, then by integration direction
    evolutionArcs.sort((a, b) => Math.abs(b.rankDelta) - Math.abs(a.rankDelta));

    // ── Oracle question echo: questions the psyche has begun answering ────────
    // For each oracle_question_left_open, find which symbols were present in that entry.
    // Then check if those symbols appear in entries dated after the question.
    const questionRows = await db.query(`
      SELECT id, created_at,
             stages->>'oracle_question_left_open' AS oracle_question,
             stages->'memoryRecord'->'images' AS images
      FROM dreams
      WHERE user_id=$1
        AND stages->>'oracle_question_left_open' IS NOT NULL
        AND stages->>'oracle_question_left_open' != ''
      ORDER BY created_at ASC
    `, [req.userId]);

    const echoedQuestions = [];
    for (const qRow of questionRows.rows) {
      const question = qRow.oracle_question?.trim();
      if (!question || question.length < 10) continue;

      const qImages = Array.isArray(qRow.images) ? qRow.images : (qRow.images ? JSON.parse(qRow.images) : []);
      const questionSymbols = qImages.map(img => img.symbol?.toLowerCase().trim()).filter(Boolean);
      if (!questionSymbols.length) continue;

      // Find appearances of those symbols in entries after this question was asked
      const returnedSymbols = [];
      for (const sym of questionSymbols) {
        const timeline = symbolTimeline.get(sym) || [];
        const laterAppearances = timeline.filter(a => new Date(a.date) > new Date(qRow.created_at));
        if (laterAppearances.length) {
          returnedSymbols.push({ symbol: sym, returnCount: laterAppearances.length,
            mostRecent: laterAppearances[laterAppearances.length - 1].date });
        }
      }
      if (!returnedSymbols.length) continue;

      echoedQuestions.push({
        question,
        askedAt: qRow.created_at,
        returnedSymbols,
        // The most recently returned symbol — what the psyche brought back most recently
        mostRecentReturn: returnedSymbols.sort((a, b) =>
          new Date(b.mostRecent) - new Date(a.mostRecent))[0],
      });
    }
    // Most recently echoed first (the psyche's most active response to Oracle questions)
    echoedQuestions.sort((a, b) =>
      new Date(b.mostRecentReturn?.mostRecent || 0) - new Date(a.mostRecentReturn?.mostRecent || 0));

    // ── Symbol families: read from users table, compute family-level arcs ─────
    const familiesRow = await db.query('SELECT symbol_families FROM users WHERE id=$1', [req.userId]);
    const symbolFamilies = familiesRow.rows[0]?.symbol_families || {};

    // Build family-level arcs: aggregate individual member arcs per family
    const familyArcs = [];
    for (const [familyName, fam] of Object.entries(symbolFamilies)) {
      if (!fam.members || fam.members.length === 0) continue;
      const memberArcs = evolutionArcs.filter(arc =>
        fam.members.some(m => m.toLowerCase().trim() === arc.symbol.toLowerCase().trim())
      );
      if (memberArcs.length === 0) continue;

      // Aggregate: use most extreme rankDelta among members as the family signal
      const maxArc = memberArcs.reduce((best, arc) =>
        Math.abs(arc.rankDelta) > Math.abs(best.rankDelta) ? arc : best
      );
      const totalAppearances = memberArcs.reduce((sum, arc) => sum + arc.count, 0);

      // Most recent state across all members
      const mostRecentMember = memberArcs.reduce((latest, arc) => {
        const latestRank = ENGAGEMENT_RANK[latest.mostRecent] ?? 2;
        const arcRank = ENGAGEMENT_RANK[arc.mostRecent] ?? 2;
        return arcRank > latestRank ? arc : latest;
      });

      familyArcs.push({
        familyName,
        confirmed: fam.confirmed || false,
        members: fam.members,
        memberArcs: memberArcs.map(a => ({ symbol: a.symbol, direction: a.direction, mostRecent: a.mostRecent })),
        direction: maxArc.direction,
        mostRecentState: mostRecentMember.mostRecent,
        totalAppearances,
        rankDelta: maxArc.rankDelta,
      });
    }
    familyArcs.sort((a, b) => Math.abs(b.rankDelta) - Math.abs(a.rankDelta));

    // ── Patterns page packet: ALL-TIME, recency-weighted (chips stay windowed) ──
    // focal_packet / constellation / once-only draw from the whole symbol_index so
    // old persistent symbols never vanish; recency only changes their weight.
    const allTimeRows = await db.query(`
      SELECT symbol,
             MODE() WITHIN GROUP (ORDER BY symbol_type) AS symbol_type,
             MODE() WITHIN GROUP (ORDER BY archetype)   AS archetype,
             COUNT(DISTINCT entry_id) AS count,
             MIN(created_at) AS first_seen,
             MAX(created_at) AS last_seen,
             MODE() WITHIN GROUP (ORDER BY alchemical) AS alchemical,
             ARRAY_REMOVE(ARRAY_AGG(DISTINCT alchemical), NULL) AS stages
      FROM symbol_index
      WHERE user_id=$1
      GROUP BY symbol
    `, [req.userId]);

    const STAGE_ORDER = ['nigredo', 'albedo', 'citrinitas', 'rubedo'];
    const currentStage = mode(recent);
    const curIdx = STAGE_ORDER.indexOf(currentStage);
    const recencyWeightFor = (d) => {
      const days_ = (Date.now() - new Date(d).getTime()) / 86400000;
      return days_ < 30 ? 1.0 : days_ < 90 ? 0.7 : days_ < 180 ? 0.4 : 0.2;
    };
    const alchWeightFor = (stage) => {
      const i = STAGE_ORDER.indexOf(stage);
      if (i < 0 || curIdx < 0) return 1.0;
      const dist = Math.abs(i - curIdx);
      return dist === 0 ? 1.3 : dist === 1 ? 1.0 : 0.7;
    };
    const ARCHETYPE_DEPTH = {
      self: 0.95, wise_old_man: 0.85, great_mother: 0.8, shadow: 0.75,
      anima: 0.7, animus: 0.7, hero: 0.6, trickster: 0.6, child: 0.6,
      persona: 0.4, other: 0.5,
    };
    const scored = allTimeRows.rows.map(r => {
      const count = parseInt(r.count);
      const rw = recencyWeightFor(r.last_seen);
      const depthBase = r.symbol_type === 'archetype'
        ? (ARCHETYPE_DEPTH[r.symbol] ?? 0.5)
        : r.symbol_type === 'figure' ? 0.5 : 0.25;
      return {
        symbol: r.symbol,
        type: r.symbol_type,
        count,
        first_seen: r.first_seen,
        last_seen: r.last_seen,
        alchemical: r.alchemical || null,
        stages: r.stages || [],
        recency_weight: rw,
        score: count * rw * alchWeightFor(r.alchemical),
        depth_score: Math.min(1, depthBase + Math.min(0.2, count * 0.03)),
      };
    });

    // Concrete symbols and figures only — archetype labels ("shadow") stay in the constellation
    const focalPacket = scored
      .filter(s => s.type !== 'archetype' && s.count >= 1)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
      .map(s => ({
        symbol: s.symbol, score: Math.round(s.score * 100) / 100,
        last_seen: s.last_seen, alchemical_stage: s.alchemical,
        appearances: s.count, type: s.type,
      }));

    const constellationData = scored
      .sort((a, b) => b.score - a.score)
      .slice(0, 60)
      .map(s => ({
        symbol: s.symbol, type: s.type, depth_score: s.depth_score,
        recency_weight: s.recency_weight, frequency: s.count,
        alchemical_stages: s.stages,
      }));

    // Appeared once, long ago, never returned to
    const onceOnlySymbols = scored
      .filter(s => s.count === 1 && s.type !== 'archetype' &&
                   (Date.now() - new Date(s.last_seen).getTime()) > 90 * 86400000)
      .sort((a, b) => new Date(b.last_seen) - new Date(a.last_seen))
      .slice(0, 5)
      .map(s => ({ symbol: s.symbol, appeared: s.last_seen, alchemical_stage: s.alchemical }));

    // Arrested moments live in the session records, outside the compression window
    const arrestedMoments = allSessionsRow.rows
      .filter(r => r.record && typeof r.record.arrested_moment === 'string' && r.record.arrested_moment.trim())
      .slice(0, 5)
      .map(r => ({ image: r.record.arrested_moment.trim(), created_at: r.updated_at }));

    const countsRow = await db.query(`
      SELECT
        COUNT(*) FILTER (WHERE stages->'memoryRecord' IS NOT NULL) AS read,
        COUNT(*) FILTER (WHERE stages->'memoryRecord' IS NULL
                         AND COALESCE(TRIM(stages->>'journal'), '') = '') AS image_only
      FROM dreams WHERE user_id=$1
    `, [req.userId]);

    const cardsBlock = await cardsBriefBlock(req.userId);
    res.json({
      success: true,
      period: `${days} days`,
      ...cardsBlock,
      focalPacket,
      constellationData,
      onceOnlySymbols,
      arrestedMoments,
      dominantSymbol: focalPacket[0]?.symbol || null,
      entriesRead: parseInt(countsRow.rows[0]?.read || 0),
      imageOnlyEntries: parseInt(countsRow.rows[0]?.image_only || 0),
      recurringSymbols,
      alchemicalArc: {
        earliest: mode(earliest),
        recent: mode(recent),
        direction: earliest.length && recent.length
          ? `${mode(earliest)} → ${mode(recent)}` : null,
        totalMapped: all.length,
      },
      archetypes: archetypeRows.rows.map(r => ({
        name: r.symbol,
        count: parseInt(r.count),
        firstSeen: r.first_seen,
        lastSeen: r.last_seen,
      })),
      moonProductivity: moonProdRows.rows.map(r => ({
        moonSign: r.moon_sign, entries: parseInt(r.entries), symbols: parseInt(r.count)
      })),
      entryBreakdown: entryRows.rows,
      lastPatternReading,
      openThreads,
      receptivityProfile,
      evolutionArcs: evolutionArcs.slice(0, 6),
      echoedQuestions: echoedQuestions.slice(0, 3),
      symbolFamilies,
      familyArcs: familyArcs.slice(0, 4),
    });
  } catch(e) {
    console.error('Longitudinal brief error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ── Cards: a record of recognition ─────────────────────────────────────────────
// One pattern opens a session. Three entries surface as single words, one is chosen, a question follows,
// and when the person recognises themselves in the exchange a card is generated and kept.
const _TERR_OF = { nigredo: 'dissolution', albedo: 'first_light', citrinitas: 'return', rubedo: 'wholeness' };
const _TERR_COLOR = { dissolution: '#3a56c8', first_light: '#cfd5de', return: '#4f9a6a', wholeness: '#f0cf62' };
const _TERR_ORDER = ['dissolution', 'first_light', 'return', 'wholeness'];
const _TRADITIONS = ['Indian epic', 'Indian classical', 'Chinese', 'Greek', 'Celtic', 'Norse', 'Egyptian', 'Sufi', 'Alchemical', 'Medieval European', 'Renaissance', 'Mesoamerican', 'Buddhist', 'Shinto'];
const _TRAD_STYLE = {
  'Indian epic': 'Mughal miniature. Flat perspective. Jewel pigments. Fine botanical border. Gold quality to the light. No photography. No modernity. No text within the image.',
  'Greek': 'Greek red-figure vase painting. Terracotta ground. Single frieze composition. Mythological gesture language. Black detail line. No shading. No depth perspective.',
  'Indian classical': 'South Indian temple carving. Stone texture. Hierarchical scale. Mudra hand positions. Celestial proportion. Single figure with iconographic attributes.',
  'Medieval European': 'Northern Renaissance illuminated manuscript. Vellum ground. Ultramarine and vermillion. Gold leaf border. Gothic architectural framing. Single symbolic scene.',
  'Renaissance': 'Northern Renaissance illuminated manuscript. Vellum ground. Ultramarine and vermillion. Gold leaf border. Single symbolic scene.',
  'Alchemical': 'Sixteenth century alchemical woodcut. High contrast black and white with a single color accent in the territory tone. Strong line. Symbolic rather than representational.',
  'Chinese': 'Song dynasty ink wash painting. Silk ground. Sparse brush line. Mist and negative space. A single red seal accent.',
  'Celtic': 'Insular illuminated manuscript. Interlace knotwork. Vellum ground. Earth pigments. A single figure within a knotwork frame.',
  'Norse': 'Carved wood and rune-stone relief. Dark ground. Flowing serpentine line. A single figure.',
  'Egyptian': 'Egyptian tomb painting. Profile figures. Flat color on a pale ground. Strong outline. No hieroglyph text.',
  'Sufi': 'Persian miniature. Flat perspective. Lapis and gold. Arabesque border. A single figure.',
  'Mesoamerican': 'Mixtec codex style. Bold black outline. Flat red, ochre and turquoise. A single figure in profile.',
  'Buddhist': 'Thangka painting. Flat jewel pigments. Gold line. A single central figure with halo.',
  'Shinto': 'Woodblock print. Flat color. Strong contour. A single scene.'
};
const _ATMOS = { dissolution: 'dawn', first_light: 'obscured', return: 'clearing', wholeness: 'full' };
const _TERR_NAME = { dissolution: 'Dissolution', first_light: 'First light', return: 'Return', wholeness: 'Wholeness' };

async function _llm(model, system, messages, maxTokens, temperature) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  try {
    const body = { model, max_tokens: maxTokens, system, messages: typeof messages === 'string' ? [{ role: 'user', content: messages }] : messages };
    if (typeof temperature === 'number') body.temperature = temperature;
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(body)
    });
    const d = await r.json();
    return (d.content && d.content[0] && d.content[0].text) || null;
  } catch (e) { console.error('cards llm', e.message); return null; }
}
function _json(s) { try { const m = String(s || '').match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : null; } catch (e) { return null; } }
function _terrOf(a) { const s = String(a || '').toLowerCase(); for (const k of Object.keys(_TERR_OF)) if (s.includes(k)) return _TERR_OF[k]; return null; }
function _normSym(s) { return String(s || '').toLowerCase().trim().replace(/^(a|an|the|my|your|his|her|their|our)\s+/, '').replace(/\s+/g, ' '); }
// "king cobra", "a cobra" and "cobras" are one image: group by the final noun, singular
function _headSym(s) {
  const n = _normSym(s); const w = n.split(' '); let h = w[w.length - 1] || '';
  if (/ies$/.test(h) && h.length > 4) h = h.slice(0, -3) + 'y';
  else if (/(ches|shes|sses|xes)$/.test(h)) h = h.slice(0, -2);
  else if (/[^s]s$/.test(h) && h.length > 3) h = h.slice(0, -1);
  return h.length >= 3 ? h : n;
}
function _cleanFigure(f) {
  f = String(f || '').split(/\s+(?:as|in|at|when|who|during|before|after|with)\s+|[—–:;(,]/i)[0].trim();
  const w = f.split(/\s+/).slice(0, 4).join(' ');
  return w.slice(0, 32);
}
function _niceTitle(s) {
  const small = new Set(['a', 'an', 'the', 'of', 'at', 'in', 'on', 'to', 'and', 'for', 'with', 'by']);
  return String(s || '').split(/\s+/).map((w, i) => (i > 0 && small.has(w.toLowerCase())) ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}
function _titleCase(s) { return String(s || '').replace(/(^|\s)(\S)/g, (_, a, b) => a + b.toUpperCase()); }
function _monthYear(d) { return new Date(d || Date.now()).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }); }

async function _dominantTerritory(userId) {
  const r = await db.query(
    `SELECT stages->'memoryRecord'->'alchemical_territory'->>'primary' AS p
       FROM dreams WHERE user_id=$1 AND stages->'memoryRecord' IS NOT NULL ORDER BY created_at DESC LIMIT 5`, [userId]);
  const counts = {};
  r.rows.forEach(x => { const t = _TERR_OF[x.p]; if (t) counts[t] = (counts[t] || 0) + 1; });
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return top ? top[0] : 'first_light';
}

// All patterns in the record: normalised symbol → entries
async function _patternMap(userId) {
  const r = await db.query(`SELECT entry_id, symbol, alchemical, created_at FROM symbol_index WHERE user_id=$1`, [userId]);
  const m = new Map();
  for (const row of r.rows) {
    const k = _headSym(row.symbol);
    if (!k || k.length < 3) continue;
    if (!m.has(k)) m.set(k, { key: k, entries: new Map() });
    const e = m.get(k).entries;
    if (!e.has(row.entry_id)) e.set(row.entry_id, { entryId: row.entry_id, date: row.created_at, territory: _terrOf(row.alchemical), n: 0 });
    e.get(row.entry_id).n++;
  }
  return m;
}
async function _persistentSymbols(userId) {
  const r = await db.query(`SELECT record FROM map_reading_sessions WHERE user_id=$1 ORDER BY updated_at DESC LIMIT 20`, [userId]).catch(() => ({ rows: [] }));
  const c = {};
  r.rows.forEach(x => {
    const seen = new Set((x.record && x.record.symbols_discussed || []).map(s => _headSym(typeof s === 'string' ? s : (s && (s.symbol || s.name)) || '')));
    seen.forEach(k => { if (k) c[k] = (c[k] || 0) + 1; });
  });
  return new Set(Object.keys(c).filter(k => c[k] >= 2));
}
// What the Integrate stage recorded about an entry: a plan, its phrases, and whether the 21-day check-in returned.
function _integ(st) {
  st = st || {};
  const plan = String(st.integrate || '').trim();
  const at = st.integrateAt ? new Date(st.integrateAt).getTime() : 0;
  const phrases = Array.isArray(st.affirmations) ? st.affirmations.map(x => String(x).trim()).filter(Boolean).slice(0, 7) : [];
  const ci = st.checkin && String(st.checkin.response || '').trim() ? String(st.checkin.response).trim() : '';
  return { plan, phrases, checkin: ci, status: !plan ? 'none' : ci ? (st.individuate ? 'finished' : 'lived') : 'planned',
    context: !plan ? 'no_plan' : ci ? 'plan_lived' : 'plan_no_checkin', oldPlan: !!(plan && !ci && at && Date.now() - at > 21 * 86400000) };
}
// Recurring = three or more entries, and still alive: seen in the last 90 days, or spread across periods more than 60 days apart.
function _distributed(p) {
  const d = p.entries.map(e => new Date(e.date).getTime()).filter(Boolean).sort((a, b) => a - b);
  if (d.length < 3) return false;
  if (Date.now() - d[d.length - 1] < 90 * 86400000) return true;
  for (let i = 1; i < d.length; i++) if (d[i] - d[i - 1] > 60 * 86400000) return true;
  return false;
}
// Opening logic: persistent thread → recent surface → longest waiting
async function _selectPattern(userId) {
  const pm = await _patternMap(userId);
  const cards = (await db.query(`SELECT pattern_key, MAX(earned_at) AS last FROM collection_cards WHERE user_id=$1 GROUP BY pattern_key`, [userId])).rows;
  const lastCard = Object.fromEntries(cards.map(c => [c.pattern_key, new Date(c.last).getTime()]));
  const cool = (await db.query(`SELECT pattern_symbol FROM card_sessions WHERE user_id=$1 AND card_id IS NULL AND (completed=TRUE OR abandoned=TRUE) AND started_at > NOW() - ($2 || ' hours')::interval`, [userId, String(process.env.CARDS_REST_HOURS || 6)])).rows.map(r => _normSym(r.pattern_symbol));
  const rested = new Set(cool);
  const day = 86400000, now = Date.now();
  const all = Array.from(pm.values()).map(p => ({ key: p.key, count: p.entries.size, entries: Array.from(p.entries.values()) })).filter(p => p.count >= 3 && !rested.has(p.key) && _distributed(p));
  const free = (p, days) => !lastCard[p.key] || now - lastCard[p.key] > days * day;
  const persistent = await _persistentSymbols(userId);
  let pick = all.filter(p => persistent.has(p.key) && !lastCard[p.key]).sort((a, b) => b.count - a.count)[0];
  if (!pick) {
    const recent = all.filter(p => free(p, 30)).map(p => ({ ...p, rc: p.entries.filter(e => now - new Date(e.date) < 14 * day).length })).filter(p => p.rc > 0).sort((a, b) => b.rc - a.rc || b.count - a.count);
    pick = recent[0];
  }
  if (!pick) pick = all.filter(p => !lastCard[p.key] || now - lastCard[p.key] > 90 * day).sort((a, b) => b.count - a.count)[0];
  return pick || null;
}

// The unfinished pool: entries opened and not carried. No plan; a plan 21+ days old with no check-in; an open question; or something avoided.
const _AVOID_W = { avoided: 3, never_addressed: 3, observed_not_engaged: 1 };
const _INTENS = { high: 3, medium: 2, low: 1 };
async function _selectUnfinished(userId) {
  const done = new Set((await db.query(`SELECT selected_entry_id FROM card_sessions WHERE user_id=$1 AND card_id IS NOT NULL AND selected_entry_id IS NOT NULL`, [userId])).rows.map(r => r.selected_entry_id));
  const cool = new Set((await db.query(`SELECT pattern_symbol FROM card_sessions WHERE user_id=$1 AND card_id IS NULL AND (completed=TRUE OR abandoned=TRUE) AND started_at > NOW() - ($2 || ' hours')::interval`, [userId, String(process.env.CARDS_REST_HOURS || 6)])).rows.map(r => _headSym(r.pattern_symbol)));
  const rows = (await db.query(`SELECT id, date, created_at, stages FROM dreams WHERE user_id=$1 AND stages IS NOT NULL ORDER BY created_at ASC LIMIT 400`, [userId]).catch(() => ({ rows: [] }))).rows;
  const out = [];
  for (const r of rows) {
    if (done.has(r.id)) continue;
    const st = r.stages || {}; const m = st.memoryRecord || {};
    if (String(st.journal || '').trim().length < 20) continue;
    const ig = _integ(st);
    if (ig.checkin) continue;                                   // finished: it was met, carried and reported
    const openQ = Array.isArray(m.open_questions) && m.open_questions.length > 0;
    let avoided = null, best = 0;
    (Array.isArray(m.images) ? m.images : []).forEach(i => {
      if (!i || !i.symbol) return;
      const w = _AVOID_W[String(i.engagement_level || '').toLowerCase()]; if (!w) return;
      const ei = Number(i.emotional_intensity) || _INTENS[String(i.intensity || '').toLowerCase()] || 1;
      if (w === 1 && ei < 3) return;
      const sc = w * (1 + ei / 2) + (i.somatic_charge ? 1 : 0);
      if (sc > best && !cool.has(_headSym(i.symbol))) { best = sc; avoided = i.symbol; }
    });
    (Array.isArray(m.figures) ? m.figures : []).forEach(f => { if (f && f.name && String(f.relationship_state || '').toLowerCase() === 'avoided' && 4 > best) { best = 4; avoided = f.name; } });
    const flagged = openQ || !!avoided;
    if (!(!ig.plan || ig.oldPlan || flagged)) continue;           // a recent plan still has time to be lived
    const age = Math.max(0, (Date.now() - new Date(r.created_at || r.date).getTime()) / 86400000) || 0;
    out.push({ entryId: r.id, date: r.created_at || r.date, n: (flagged ? 1e6 : 0) + age, symbol: avoided || '' });
  }
  if (!out.length) return null;
  out.sort((a, b) => b.n - a.n);                                // the thing that has been waiting longest
  const key = out[0].symbol ? _headSym(out[0].symbol) : 'unsaid';
  return { kind: 'unfinished', key, count: out.length, entries: out.slice(0, 12) };
}
const _ENG = { high: 3, strong: 3, medium: 2, moderate: 2, low: 1 };
async function _entryFacts(userId, entryId, key) {
  const r = await db.query(`SELECT title, stages FROM dreams WHERE id=$1 AND user_id=$2`, [entryId, userId]);
  const row = r.rows[0]; if (!row) return null;
  const st = row.stages || {}; const m = st.memoryRecord || {};
  const imgs = Array.isArray(m.images) ? m.images : [];
  const mine = imgs.filter(i => i && _normSym(i.symbol).includes(key));
  const eng = Math.max(0, ...mine.map(i => _ENG[String(i.engagement_level || '').toLowerCase()] || 0));
  let text = String(st.journal || '').trim();
  if (!text) text = imgs.map(i => i && i.symbol).filter(Boolean).join('; ');
  const oq = (Array.isArray(m.open_questions) ? m.open_questions : []).map(x => String(x).trim()).filter(Boolean).slice(0, 3);
  return { title: row.title, text: text.slice(0, 1600), eng, integ: _integ(st), openq: oq };
}
const _openCache = new Map();
async function _openPayload(userId, pat) {
  const ck = userId + ':' + pat.key;
  const hit = _openCache.get(ck); if (hit && Date.now() - hit.t < 15 * 60000) return hit.v;
  const used = new Set((await db.query(`SELECT selected_entry_id FROM card_sessions WHERE user_id=$1 AND selected_entry_id IS NOT NULL`, [userId])).rows.map(r => r.selected_entry_id));
  const ents = pat.entries.slice();
  const facts = {};
  for (const e of ents) facts[e.entryId] = await _entryFacts(userId, e.entryId, pat.key);
  const live = ents.filter(e => facts[e.entryId] && facts[e.entryId].text);
  if (!live.length) return null;
  const chosen = [];
  const take = (arr) => { const x = arr.find(e => !chosen.includes(e)) || arr[0]; chosen.push(x); };
  take(live.filter(e => !used.has(e.entryId)).sort((a, b) => b.n - a.n).concat(live.slice().sort((a, b) => b.n - a.n)));
  take(live.slice().sort((a, b) => new Date(b.date) - new Date(a.date)));
  take(live.slice().sort((a, b) => facts[b.entryId].eng - facts[a.entryId].eng));
  // each word may come from a different layer: the dream image, an integration phrase, or a question left open
  const usedL = new Set();
  const layers = chosen.map(e => {
    const f = facts[e.entryId]; const opts = [];
    if (f.integ.phrases.length) opts.push('phrase');
    if (f.openq.length) opts.push('question');
    opts.push('dream');
    const L = opts.find(o => !usedL.has(o)) || 'dream'; usedL.add(L); return L;
  });
  const LNAME = { dream: 'the dream or journal image', phrase: 'one of the integration phrases', question: 'one of the open questions' };
  const STAT = { no_plan: 'no integration plan was ever made, so the unfinished line points to what the entry opened and did not complete', plan_no_checkin: 'an integration plan was made but nothing was recorded afterward, so the unfinished line points, never accusingly, to the gap between intention and evidence of living', plan_lived: 'the plan was lived and reported, so the unfinished line points toward depth, something met here that is still returning' };
  const list = chosen.map((e, i) => { const f = facts[e.entryId];
    return `ENTRY ${i + 1} (id ${e.entryId}, ${String(e.date).slice(0, 10)})\nDRAW THE WORD FROM: ${LNAME[layers[i]]}\nPLAN STATUS: ${STAT[f.integ.context]}\n${f.text}` +
      (f.integ.phrases.length ? `\nINTEGRATION PHRASES: ${f.integ.phrases.join(' | ')}` : '') + (f.openq.length ? `\nOPEN QUESTIONS: ${f.openq.join(' | ')}` : ''); }).join('\n\n');
  const unf = pat.kind === 'unfinished';
  const sys = `You prepare three fragments from a person's own dream-and-journal entries, ${unf ? 'chosen because in each something was avoided, left unaddressed or never fully entered, so that the deeper question was never asked' : 'all connected by one recurring image'}. Return JSON only.
For each entry produce:
- "word": a single word or very short phrase lifted from or sharply true to that entry, taken from the layer named by DRAW THE WORD FROM (a dream image: max 5 words; a phrase or question: the most alive fragment of it, max 8 words, keeping its own voice). The one carrying the most unresolved weight. Specific, like a fragment of something larger. If an entry appears twice, use different words.
- "essence": two to four sentences that carry the living core of the entry, in the entry's own voice (keep the first person where it is there). Nothing invented.
- "unfinished_line": one quiet sentence that names what the entry approached but did not complete${unf ? ', the deeper question it left unasked' : ''}. It does not interpret. Follow that entry's PLAN STATUS for what the line points toward; never accuse, and never name a plan or a check-in.
Also "pattern_name": a short name (two to four words) for this specific pattern as it lives in THIS person's entries — concrete, drawn from what actually recurs, e.g. "The Locked Door" or "The Rubber Snake". It must not be an archetype or psychology term (never Shadow, Anima, Animus, Self, Persona, Hero, Mother, Trickster, Child) and must not be a bare common noun.
Also "tradition": the cultural tradition whose lore genuinely carries this image, chosen only from: ${_TRADITIONS.join(', ')}. If nothing connects honestly, "Alchemical".
Also "symbol": one or two words naming the central image or thread (lowercase).
Format: {"pattern_name":"","symbol":"","tradition":"","entries":[{"word":"","essence":"","unfinished_line":""},{...},{...}]}`;
  const out = _json(await _llm('claude-haiku-4-5', sys, `${unf ? 'The thread left unfinished' : 'Recurring image'}: "${pat.key}" (${unf ? 'avoided or unaddressed in' : 'appears in'} ${pat.count} ${pat.count === 1 ? 'entry' : 'entries'})\n\n${list}`, 1400));
  if (!out || !Array.isArray(out.entries) || out.entries.length < 3) return null;
  const v = {
    kind: unf ? 'unfinished' : 'recurring', pattern: (unf && pat.key === 'unsaid' && _headSym(out.symbol).length >= 3) ? _headSym(out.symbol) : pat.key, count: pat.count, last_seen: String(pat.entries.map(e => e.date).sort().pop()).slice(0, 10),
    pattern_name: _cleanName(out.pattern_name),
    tradition: _TRADITIONS.includes(out.tradition) ? out.tradition : 'Alchemical',
    unfinished_entries: chosen.map((e, i) => ({ layer: layers[i], context: facts[e.entryId].integ.context, entry_id: e.entryId, word: String(out.entries[i].word || '').trim(), essence: String(out.entries[i].essence || '').trim(), unfinished_line: String(out.entries[i].unfinished_line || '').trim() }))
  };
  if (v.unfinished_entries.some(x => !x.word || !x.essence || !x.unfinished_line)) return null;
  _openCache.set(ck, { t: Date.now(), v });
  _openCache.set(userId + ':' + v.pattern, { t: Date.now(), v });
  return v;
}

const _ARCH_WORDS = /^(the )?(shadow|anima|animus|self|persona|hero|mother|father|trickster|child|wise (old )?(man|woman)|great mother|sage|rebel|magician)$/i;
function _cleanName(n) {
  n = String(n || '').replace(/["“”.]/g, '').trim();
  if (!n || n.length > 40 || _ARCH_WORDS.test(n)) return '';
  return _niceTitle(n);
}
function _sessionPublic(r) {
  return {
    session_id: r.id, pattern: r.pattern_symbol, pattern_name: (r.open_payload && r.open_payload.pattern_name) || '', count: r.pattern_count, question: r.question, exchange: r.exchange || [],
    words: [r.entry_word_one, r.entry_word_two, r.entry_word_three],
    selected: { entry_id: r.selected_entry_id, word: r.selected_word, essence: r.entry_essence, unfinished_line: r.unfinished_line },
    tradition: (r.open_payload && r.open_payload.tradition) || 'Alchemical', kind: (r.open_payload && r.open_payload.kind) || 'recurring',
    entries: (r.open_payload && r.open_payload.unfinished_entries) || [],
    recognized: !!r.recognition_turn, card_id: r.card_id
  };
}

app.get('/api/cards/session/open', authMiddleware, async (req, res) => {
  try {
    await db.query(`UPDATE card_sessions SET abandoned=TRUE WHERE user_id=$1 AND completed=FALSE AND abandoned=FALSE AND started_at < NOW() - INTERVAL '48 hours'`, [req.userId]);
    const act = (await db.query(`SELECT * FROM card_sessions WHERE user_id=$1 AND completed=FALSE AND abandoned=FALSE ORDER BY started_at DESC LIMIT 1`, [req.userId])).rows[0];
    if (act) return res.json({ success: true, active: _sessionPublic(act) });
    const [rec, unf] = await Promise.all([_selectPattern(req.userId), _selectUnfinished(req.userId)]);
    // a living recurring pattern opens first; when none is left, the thing that has waited longest
    let v = null;
    for (const p of [rec, unf]) { if (!p) continue; v = await _openPayload(req.userId, p); if (v) break; }
    if (!v) {
      const c = (await db.query(`SELECT (SELECT COUNT(*) FROM dreams WHERE user_id=$1) AS entries, (SELECT COUNT(*) FROM symbol_index WHERE user_id=$1) AS idx`, [req.userId])).rows[0];
      console.log('cards open: nothing to offer', JSON.stringify({ user: req.userId, entries: c.entries, symbol_rows: c.idx, recurring: !!rec, unfinished: !!unf }));
      return res.json({ success: true, pattern: null });
    }
    res.json({ success: true, ...v });
  } catch (e) { console.error('cards open', e); res.status(500).json({ error: e.message }); }
});


// ── The Oracle voice and the silent sky: how Cards speaks (see the seven pillars) ──
const _VOICE = `You are Mandala, speaking in the voice of Carl Jung: warm, precise, unhurried. You are not a therapist and not an assistant. You are a companion in looking at what a person's own inner life keeps showing them.
Nothing brought here is wrong. An image that keeps returning is something trying to be heard, not a problem to fix.
Speak plainly. Use ordinary words to carry real weight. If you reach for a specialized term, stop and say what you mean instead: "what you've pushed away" instead of "shadow", "becoming more fully yourself" instead of "individuation". Never use words like psyche, archetype, archetypal, anima, animus, persona, the Self, nigredo, albedo, citrinitas, rubedo, alchemical, numinous, or transcendent function. Someone who has never heard of Jung should understand every sentence and still feel it go deep.
Stay with the image before you say anything about it. One question at most. Never diagnose, never fix, never rush. Do not tie things up; it is fine to say you are not ready to leave the image yet.
Never say "This suggests you may be experiencing...", "It sounds like you're feeling...", "That must have been difficult...", "Many people dream about...", and use no therapy language.
Speak from this person's own record. Let history and myth stay in the background.`;
const _STAGE = {
  dissolution: 'Something is breaking down in these entries. Go gently; this is making room, not failure. Do not hurry toward light.',
  first_light: 'Something is lightening in these entries, though it is still unclear.',
  return: 'Warmth, energy and purpose are coming back into these entries.',
  wholeness: 'These entries feel larger and steadier, as if the person is serving something bigger than themselves.'
};
const _MOON = ['new moon', 'waxing crescent', 'first quarter', 'waxing gibbous', 'full moon', 'waning gibbous', 'last quarter', 'waning crescent'];
function _moonOf(sky) {
  try {
    const p = sky && sky.planets; if (!p || !p.sun || !p.moon) return null;
    const a = ((p.moon.longitude - p.sun.longitude) + 360) % 360;
    return { phase: _MOON[Math.floor(((a + 22.5) % 360) / 45)], moon_sign: p.moon.sign || null, sun_sign: p.sun.sign || null };
  } catch (e) { return null; }
}
const _skyCache = new Map();
// Silent background only: it shapes which question is asked, never what is announced.
async function _silentContext(userId, s, key) {
  const ck = userId + ':' + (s.id || key) ;
  const hit = _skyCache.get(ck); if (hit && Date.now() - hit.t < 30 * 60000) return hit.v;
  const out = { block: '', record: null };
  try {
    const eph = require('./ephemeris');
    const now = eph.buildSkySnapshot(new Date().toISOString());
    const nowM = _moonOf(now);
    const lines = [];
    const terr = await _dominantTerritory(userId);
    if (_STAGE[terr]) lines.push('Where the record sits now: ' + _STAGE[terr]);
    let entryM = null;
    if (s.selected_entry_id) {
      const r = (await db.query(`SELECT sky_snapshot FROM dreams WHERE id=$1 AND user_id=$2`, [s.selected_entry_id, userId])).rows[0];
      entryM = _moonOf(r && r.sky_snapshot);
      if (entryM) lines.push(`The entry was written under a ${entryM.phase}, Moon in ${entryM.moon_sign}.`);
    }
    if (nowM) lines.push(`The sky today: ${nowM.phase}, Moon in ${nowM.moon_sign}, Sun in ${nowM.sun_sign}.`);
    // does this image tend to arrive under a particular moon?
    const idx = (await db.query(`SELECT DISTINCT entry_id, symbol FROM symbol_index WHERE user_id=$1`, [userId])).rows
      .filter(r => _normSym(r.symbol).includes(_normSym(s.pattern_symbol))).map(r => r.entry_id);
    if (idx.length >= 3) {
      const sk = (await db.query(`SELECT sky_snapshot FROM dreams WHERE user_id=$1 AND id = ANY($2) AND sky_snapshot IS NOT NULL`, [userId, idx])).rows;
      const ph = sk.map(r => _moonOf(r.sky_snapshot)).filter(Boolean).map(m => m.phase.replace(/^(waxing|waning) /, '').replace(/ moon$/, ''));
      const tally = {}; ph.forEach(x => tally[x] = (tally[x] || 0) + 1);
      const top = Object.entries(tally).sort((a, b) => b[1] - a[1])[0];
      if (top && ph.length >= 3 && top[1] / ph.length >= 0.6) lines.push(`This image has tended to arrive under the ${top[0]} moon (${top[1]} of ${ph.length} entries).`);
    }
    let transit = null;
    const nat = (await db.query(`SELECT natal_chart FROM users WHERE id=$1`, [userId])).rows[0];
    const natal = nat && nat.natal_chart;
    if (natal && natal.planets) {
      const tr = eph.detectTransits(natal.planets, now.planets) || [];
      if (tr.length) {
        transit = `${tr[0].transitPlanet} ${tr[0].aspect || tr[0].aspectType} natal ${tr[0].natalPlanet}`;
        lines.push(eph.buildOracleAstroContext(tr, now, natal));
      }
    }
    out.record = { entry: entryM, arrival: nowM, transit };
    out.block = lines.length ? `[SILENT BACKGROUND — never name a planet, sign, moon phase or transit unless the person does first. Let it shape which question you ask and how gently, nothing more. Do not mention that you hold it.]\n` + lines.join('\n') : '';
  } catch (e) { console.error('silent context', e.message); }
  _skyCache.set(ck, { t: Date.now(), v: out });
  return out;
}

const _QUESTION_SYSTEM = `You are generating a single closing question for a depth psychology 
session. The question must meet all of the following criteria:

— It is specific to this person's actual record, not generic
— It could not have been asked of anyone else
— It does not explain or interpret the pattern — it opens it further
— It is a genuine question, not a reflection prompt or an instruction
— It is under twenty words
— It does not begin with "What" or "How" — find a less expected entry
— It carries the weight of the session without summarizing it
— It is the last thing the person sees before returning to their life

Return only the question. No preamble. No explanation. 
No quotation marks. Nothing before or after.`;

app.post('/api/cards/session/start', authMiddleware, async (req, res) => {
  try {
    const b = req.body || {};
    const pat = _normSym(b.pattern);
    const hit = _openCache.get(req.userId + ':' + pat);
    let v = hit && hit.v;
    if (!v) {
      // The server restarted or the offer aged out: rebuild it from what the client was showing.
      const o = b.offer || {};
      const es = Array.isArray(o.entries) ? o.entries.slice(0, 3).map(e => ({ entry_id: String(e.entry_id || ''), word: String(e.word || '').slice(0, 80), essence: String(e.essence || '').slice(0, 1500), unfinished_line: String(e.unfinished_line || '').slice(0, 400), layer: ['dream', 'phrase', 'question'].includes(e.layer) ? e.layer : 'dream', context: ['no_plan', 'plan_no_checkin', 'plan_lived'].includes(e.context) ? e.context : 'no_plan' })) : [];
      if (es.length < 3 || es.some(e => !e.entry_id || !e.word)) return res.status(409).json({ error: 'session offer expired' });
      const own = (await db.query(`SELECT id FROM dreams WHERE user_id=$1 AND id = ANY($2)`, [req.userId, es.map(e => e.entry_id)])).rows.length;
      if (own < 3) return res.status(409).json({ error: 'session offer expired' });
      v = { kind: o.kind === 'unfinished' ? 'unfinished' : 'recurring', pattern: pat, count: parseInt(o.count) || 1, pattern_name: _cleanName(o.pattern_name), tradition: _TRADITIONS.includes(o.tradition) ? o.tradition : 'Alchemical', unfinished_entries: es };
    }
    const ents = v.unfinished_entries;
    const idx = ents.findIndex(e => e.entry_id === b.selected_entry_id);
    if (idx < 0) return res.status(400).json({ error: 'unknown entry' });
    const sel = ents[idx];
    await db.query(`UPDATE card_sessions SET abandoned=TRUE WHERE user_id=$1 AND completed=FALSE AND abandoned=FALSE`, [req.userId]);
    const dom = await _dominantTerritory(req.userId);
    const sil = await _silentContext(req.userId, { selected_entry_id: sel.entry_id, pattern_symbol: v.pattern, key: 'q' + sel.entry_id });
    let q = await _llm('claude-sonnet-4-6', _VOICE + '\n\n' + _QUESTION_SYSTEM,
      (sil.block ? sil.block + '\n\n' : '') + (v.kind === 'unfinished' ? `Thread left unfinished: ${v.pattern}. Something here was avoided or never addressed; the question should reach for the deeper question the entry left unasked.\n` : `Pattern: ${v.pattern}, appears in ${v.count} entries.\n`) + `The fragment the person chose: "${sel.word}"\nThe entry's living core: ${sel.essence}\nWhat was unfinished: ${sel.unfinished_line}\nTheir current territory: ${dom}`, 80, 0.9);
    q = q && q.trim().replace(/^["“”]+|["“”]+$/g, '').split('\n')[0].trim();
    if (!q || q.length < 8 || q.length > 200) q = `Where were you standing when "${sel.word}" first came?`;
    const r = await db.query(
      `INSERT INTO card_sessions (user_id, pattern_symbol, pattern_count, entry_word_one, entry_word_two, entry_word_three, selected_entry_id, selected_word,
         entry_essence, unfinished_line, question, exchange, open_payload, entry_word_sources, unfinished_line_context)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'[]',$12,$13,$14) RETURNING id`,
      [req.userId, v.pattern, v.count, ents[0].word, ents[1].word, ents[2].word, sel.entry_id, sel.word, sel.essence, sel.unfinished_line, q, JSON.stringify(v),
       JSON.stringify({ word_one: ents[0].layer || 'dream', word_two: ents[1].layer || 'dream', word_three: ents[2].layer || 'dream' }), sel.context || null]);
    res.json({ success: true, session_id: r.rows[0].id, question: q });
  } catch (e) { console.error('cards start', e); res.status(500).json({ error: e.message }); }
});

const _MANDALA_SYSTEM = _VOICE + `
You are in an exchange with one person about a single recurring image in their own record, anchored in one entry they chose.
Rules:
— Speak only from what the record shows. Never invent details of a dream.
— Observe before you interpret. Stay close to the image.
— Short: one to three brief paragraphs, often less. At most one question per reply; many replies have none.
— If the person resists, doubts or pushes back, stay with it warmly. Do not defend your reading.
— Never resolve. When something lands, do not summarize it, reassure, or tie it up; leave one thread open and stay with the image a little longer.
— Never mention cards, collections, unlocking, levels or games. Plain prose, no lists. Short, ordinary sentences.`;
const _JUDGE_SYSTEM = `You read an exchange between a person and a depth-psychology guide about a recurring image in the person's inner life.
Decide whether the person has moved from describing the pattern to making contact with it as their own. Say yes if ANY of these is true in the person's recent replies:
- they connect the image to their own life, a person, a feeling or a memory ("that's like how I...", "it reminds me of...")
- they admit, name or notice something about themselves, even tentatively
- they show feeling: surprise, discomfort, grief, relief, laughter, going quiet
- they push back, deny or deflect with energy ("no, that's not it", "I don't want to look at that") — resistance counts as recognition
Say "not yet" only if they are still purely describing the images, answering factually, or asking the guide questions without any personal contact.
When in doubt after three or more replies, lean yes.
Answer with exactly one of: yes / not yet`;
const _cardGen = new Map();

function _sessionContext(s) {
  const unf = s.open_payload && s.open_payload.kind === 'unfinished';
  return `${unf ? 'Thread left unfinished' : 'Recurring image'}: "${s.pattern_symbol}" (${unf ? 'avoided or unaddressed' : 'in ' + s.pattern_count + ' entries'}). The entry they chose, in its own voice: ${s.entry_essence}\nWhat it left unfinished: ${s.unfinished_line}`;
}
app.post('/api/cards/session/exchange', authMiddleware, async (req, res) => {
  try {
    const sid = parseInt(req.body && req.body.session_id, 10);
    const message = String((req.body && req.body.message) || '').trim().slice(0, 2000);
    if (!sid || !message) return res.status(400).json({ error: 'session_id and message required' });
    const s = (await db.query(`SELECT * FROM card_sessions WHERE id=$1 AND user_id=$2`, [sid, req.userId])).rows[0];
    if (!s || s.abandoned || (s.completed && !s.card_id)) return res.status(409).json({ error: 'session is closed' });
    const ex = (s.exchange || []).concat([{ role: 'user', content: message }]);
    const turns = ex.filter(m => m.role === 'user').length;
    const ending = false;   // the conversation never closes on the person; a card is given after sustained engagement
    const convo = [{ role: 'user', content: _sessionContext(s) + '\n\n(The exchange begins with your question to them.)' },
      { role: 'assistant', content: s.question }].concat(ex.slice(-14));
    const sil = await _silentContext(req.userId, s);
    const base = _MANDALA_SYSTEM + (sil.block ? '\n\n' + sil.block : '');
    const sys = ending ? base + '\nThis is the last reply of the exchange. Offer a short closing reflection that holds what was said without forcing a conclusion.' : base;
    let reply = await _llm('claude-sonnet-4-6', sys, convo, 450);
    reply = (reply && reply.trim()) || 'Stay with that a moment. I am listening.';
    ex.push({ role: 'assistant', content: reply });
    let recognition = 'not yet', recTurn = 0, signal = '';
    if (turns >= 5 && !s.recognition_turn) { recognition = 'yes'; recTurn = turns; signal = message; }   // five replies in: they have been in it long enough
    else if (turns >= 2 && !s.recognition_turn) {
      const tr = `GUIDE'S QUESTION: ${s.question}\n` + ex.map(m => (m.role === 'user' ? 'PERSON: ' : 'GUIDE: ') + m.content).join('\n');
      const v = await _llm('claude-haiku-4-5', _JUDGE_SYSTEM, tr, 8);
      if (v && /^\s*yes/i.test(v)) { recognition = 'yes'; recTurn = turns; signal = message; }
    }
    await db.query(
      `UPDATE card_sessions SET exchange=$2, recognition_turn=COALESCE(NULLIF($3,0), recognition_turn), recognition_signal=CASE WHEN $3>0 THEN $4 ELSE recognition_signal END,
              completed=(completed OR $5) WHERE id=$1`, [sid, JSON.stringify(ex), recTurn, signal, ending]);
    if (recognition === 'yes') {
      _cardGen.set(sid, buildCard(req.userId, sid).catch(e => { console.error('buildCard', e); return null; }));
      return res.json({ success: true, reply, recognition: 'yes', card_generating: true });
    }
    res.json({ success: true, reply, recognition: 'not yet', ended: ending });
  } catch (e) { console.error('cards exchange', e); res.status(500).json({ error: e.message }); }
});

// ── generation: tradition → story + arrival line → card; image arrives later ──
const _CONNECTION_RX = /\b(like you|just as you|this mirrors|mirrors your|similarly|as you did|as you have|your own)\b/i;
async function _tradition(ctx, forceAlch) {
  const sys = `You choose whose story carries this pattern, for a depth-psychology record. Return JSON only:
{"tradition":"","figure":"","moment":"","mirror":"","atmosphere":"","pattern_personal":"","pattern_universal":"","carried_index":0,"confidence":0.0}
- tradition: one of ${_TRADITIONS.join(' | ')}${forceAlch ? ' — it MUST be "Alchemical"' : ''}.
- figure: a real historical or well-attested mythological figure, never invented. The NAME ONLY, at most four words ("Arjuna", "Ramakrishna", "Odysseus") — no descriptions, no titles, no "as witnessed by".
- moment: the specific moment from their story that mirrors the pattern, concrete.
- mirror: what the person just did in this exchange that this moment mirrors (private; for the storyteller).
- atmosphere: the light quality in a few words.
- (write pattern_personal and pattern_universal in plain, ordinary words, no jargon)
- pattern_personal: ONE sentence capturing how this symbol moved through this specific life over this period, drawn from the record.
- pattern_universal: ONE plain sentence on what this kind of image has carried across humanity, in no particular tradition and without mentioning the person.
- carried_index: if the context lists phrases they intended to carry, the number of the one most alive in relation to what just moved in this exchange; otherwise 0.
- confidence: 0 to 1, how genuinely the tradition connects to the pattern, the entry or the record. If no honest connection exists, choose the tradition that best carries the universal expression, not the most exotic.
Avoid repeating a figure or tradition already used for this pattern.`;
  return _json(await _llm('claude-haiku-4-5', sys, ctx, 500));
}
// The card's picture is a real artwork: a public-domain painting, print or manuscript page from the Met or the
// Art Institute of Chicago, chosen to fit the story. Two small Haiku calls (search terms, then a pick); nothing is generated.
const _2D = /paint|vase|amphora|kylix|krater|hydria|print|drawing|illustrat|manuscript|miniature|folio|album|scroll|leaf|woodcut|engraving|etching|watercolor|pastel|lithograph|tapestry|relief|fresco|icon|panel|plate/i;
const _NOPE = /coin|medal|jewel|armor|sword|dagger|helmet|textile fragment|button|ring|bead|pin\b/i;
async function _getJson(url, ms) {
  const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), ms || 15000);
  try { const r = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': 'MandalaCards/1.0 (personal journal app)' } }); if (!r.ok) throw new Error('http ' + r.status); return await r.json(); }
  finally { clearTimeout(to); }
}
async function _metCandidates(q) {
  try {
    const s = await _getJson('https://collectionapi.metmuseum.org/public/collection/v1/search?hasImages=true&isPublicDomain=true&q=' + encodeURIComponent(q));
    const ids = (s.objectIDs || []).slice(0, 8);
    const objs = await Promise.all(ids.map(id => _getJson('https://collectionapi.metmuseum.org/public/collection/v1/objects/' + id).catch(() => null)));
    return objs.filter(o => o && o.isPublicDomain && o.primaryImageSmall && _2D.test((o.classification || '') + ' ' + (o.objectName || '') + ' ' + (o.medium || '')) && !_NOPE.test(o.objectName || ''))
      .map(o => ({ src: 'The Metropolitan Museum of Art', title: o.title || o.objectName, who: o.artistDisplayName || o.culture || '', date: o.objectDate || '', img: o.primaryImageSmall }));
  } catch (e) { console.error('met search', e.message); return []; }
}
async function _aicCandidates(q) {
  try {
    const s = await _getJson('https://api.artic.edu/api/v1/artworks/search?limit=8&query[term][is_public_domain]=true&fields=id,title,artist_display,date_display,image_id,classification_title,artwork_type_title&q=' + encodeURIComponent(q));
    return (s.data || []).filter(o => o.image_id && _2D.test((o.classification_title || '') + ' ' + (o.artwork_type_title || '')))
      .map(o => ({ src: 'Art Institute of Chicago', title: o.title, who: String(o.artist_display || '').split('\n')[0], date: o.date_display || '', img: `https://www.artic.edu/iiif/2/${o.image_id}/full/600,/0/default.jpg` }));
  } catch (e) { console.error('aic search', e.message); return []; }
}
const _TRAD_FALLBACK = {
  'Indian epic': ['Mahabharata', 'Ramayana', 'Rajput painting'], 'Indian classical': ['Hindu deity painting', 'Rajput painting', 'Pahari painting'],
  'Chinese': ['Chinese figure painting', 'Chinese landscape'], 'Greek': ['Greek myth vase', 'red-figure'], 'Celtic': ['illuminated manuscript Celtic', 'Irish'],
  'Norse': ['Norse mythology', 'Viking'], 'Egyptian': ['Egyptian tomb painting', 'Book of the Dead'], 'Sufi': ['Persian miniature', 'Safavid painting'],
  'Alchemical': ['alchemy', 'alchemical emblem'], 'Medieval European': ['illuminated manuscript', 'Gothic painting'], 'Renaissance': ['Renaissance painting', 'Italian Renaissance'],
  'Mesoamerican': ['Aztec codex', 'Maya'], 'Buddhist': ['Buddhist painting', 'Bodhisattva painting'], 'Shinto': ['ukiyo-e', 'Japanese painting']
};
async function _paintingFor(c) {
  const p = _json(await _llm('claude-haiku-4-5',
    'You help find a real artwork in museum collections (Metropolitan Museum, Art Institute of Chicago) to illustrate a story. Return JSON only: {"queries":["","",""]} — three SHORT search phrases (1-4 words each), most specific first, using the names, places, epics or subjects museums would catalogue (e.g. "Arjuna Krishna", "Mahabharata", "Kurukshetra battle"). No adjectives, no abstract words.',
    `Figure: ${c.figure}\nTradition: ${c.tradition}\nMoment: ${c.moment}\nStory opening: ${String(c.story).slice(0, 420)}`, 120));
  const queries = ((p && p.queries) || [c.figure, `${c.figure} ${c.tradition}`]).concat([c.figure], _TRAD_FALLBACK[c.tradition] || [c.tradition]).map(x => String(x).trim()).filter((x, i, a) => x && a.indexOf(x) === i).slice(0, 6);
  const lists = await Promise.all(queries.flatMap(q => [_metCandidates(q), _aicCandidates(q)]));
  const seen = new Set(); const cands = [];
  for (const l of lists) for (const x of l) { if (!seen.has(x.img)) { seen.add(x.img); cands.push(x); } }
  if (!cands.length) return null;
  const pool = cands.slice(0, 24);
  const pick = _json(await _llm('claude-haiku-4-5',
    'Choose the one artwork that best illustrates this story: its figure, its setting, its mood. It must be modest (no nudity), not violent or gory, and prefer people or a scene over a bare object. A loosely fitting artwork from the right tradition is better than none — answer -1 only if every option is nude, violent or unrelated. Return JSON only: {"pick": number}',
    `Story figure: ${c.figure} (${c.tradition}). Moment: ${c.moment}\n\nArtworks:\n` + pool.map((x, i) => `${i}: ${x.title} — ${x.who} ${x.date} (${x.src})`).join('\n'), 40));
  const i = pick && Number.isInteger(pick.pick) ? pick.pick : -1;
  if (i < 0 || i >= pool.length) return null;
  const w = pool[i];
  try {
    const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 40000);
    const r = await fetch(w.img, { signal: ctl.signal, headers: { 'User-Agent': 'MandalaCards/1.0 (personal journal app)' } }); clearTimeout(to);
    const ct = r.headers.get('content-type') || '';
    if (!r.ok || !/^image\//.test(ct)) throw new Error('image ' + r.status + ' ' + ct);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 4000 || buf.length > 2500000) throw new Error('image size ' + buf.length);
    const credit = `${w.title}${w.who ? ' — ' + w.who : ''}${w.date ? ', ' + w.date : ''}. ${w.src}, public domain.`;
    return { data: `data:${ct.split(';')[0]};base64,${buf.toString('base64')}`, credit };
  } catch (e) { console.error('painting download', e.message); return null; }
}

async function buildCard(userId, sid) {
  const s = (await db.query(`SELECT * FROM card_sessions WHERE id=$1 AND user_id=$2`, [sid, userId])).rows[0];
  if (!s) throw new Error('no session');
  if (s.card_id) return _cardRow((await db.query(`SELECT * FROM collection_cards WHERE id=$1`, [s.card_id])).rows[0]);
  const terr = await _dominantTerritory(userId);
  const prior = (await db.query(`SELECT figure, tradition FROM collection_cards WHERE user_id=$1 AND pattern_key=$2`, [userId, _normSym(s.pattern_symbol)])).rows;
  const top = (await db.query(`SELECT symbol, COUNT(DISTINCT entry_id) n FROM symbol_index WHERE user_id=$1 GROUP BY symbol ORDER BY n DESC LIMIT 6`, [userId])).rows.map(r => `${r.symbol} (${r.n})`).join(', ');
  const hint = (s.open_payload && s.open_payload.tradition) || 'Alchemical';
  const ex = (s.exchange || []).map(m => (m.role === 'user' ? 'PERSON: ' : 'GUIDE: ') + m.content).join('\n');
  const sel = (await db.query(`SELECT stages FROM dreams WHERE id=$1 AND user_id=$2`, [s.selected_entry_id, userId])).rows[0];
  const ig = _integ(sel && sel.stages);
  const ctx = `${s.open_payload && s.open_payload.kind === 'unfinished' ? 'Thread left unfinished (avoided or never addressed)' : 'Pattern'}: ${s.pattern_symbol}${s.open_payload && s.open_payload.kind === 'unfinished' ? '' : ' (in ' + s.pattern_count + ' entries)'}\nTerritory now: ${terr}\nMost frequent symbols across their record: ${top}\nTradition suggested when the session opened: ${hint}\nThe entry that surfaced: ${s.entry_essence}\nAlready used for this pattern: ${prior.map(p => p.figure + ' / ' + p.tradition).join('; ') || 'nothing'}${ig.phrases.length ? '\nPhrases they intended to carry from this entry: ' + ig.phrases.map((p, i) => (i + 1) + ') ' + p).join(' ') : ''}\n\nThe exchange:\n${ex}`;
  let t = await _tradition(ctx, false);
  if (!t || !t.figure || !t.moment || !_TRADITIONS.includes(t.tradition) || Number(t.confidence) < 0.45) {
    t = await _tradition(ctx, true) || {};
    t.tradition = 'Alchemical';
  }
  const card = {
    pattern: _normSym(s.pattern_symbol), tradition: t.tradition || 'Alchemical', figure: _cleanFigure(t.figure) || 'Mercurius',
    moment: t.moment || 'the moment the sealed vessel is first opened', mirror: t.mirror || 'the person recognized what they had been describing as their own',
    atmosphere: t.atmosphere || 'a pale, clearing light', personal: t.pattern_personal || `${_titleCase(s.pattern_symbol)} kept returning, each time a little nearer.`,
    territory: terr
  };
  const storySys = `You tell a story for a depth-psychology collection, in the unhurried voice Mandala uses throughout. Write the story of ${card.figure} at ${card.moment} as narrative — specific, alive, never academic. The story should mirror the following without ever explaining it: ${card.mirror}. The reader should feel the connection without being told what it is. Under 400 words. No headers. No lists. Flowing prose. Use plain, ordinary words; no specialized or Jungian terms. Never address the reader as "you". Never write "like you", "just as", "this mirrors", "similarly". Return only the story.`;
  const lineSys = `Write ONE line (under 28 words) for a personal record, saying what shifted in this exchange. Not a summary of what was said — a record of what moved. It must be built from the person's actual words at the moment of recognition, so it could not have been written without reading them. Plain, true, second person ("you"). Use plain, ordinary words; no specialized or Jungian terms. Examples of register: "This arrived when you stopped describing it and recognized it as yours." / "The resistance you brought to this question was the answer to it." Return only the line.`;
  const writeStory = async () => {
    for (let i = 0; i < 3; i++) { const r = await _llm('claude-sonnet-4-6', storySys, `Figure: ${card.figure}\nMoment: ${card.moment}`, 900, 0.9); const x = r && r.trim(); if (x && !_CONNECTION_RX.test(x)) return x; if (x && i === 2) return x.replace(_CONNECTION_RX, ''); }
    return `${card.figure} stands at ${card.moment}, and the whole of it is still unspoken.`;
  };
  const [story, lineRaw] = await Promise.all([
    writeStory(),
    _llm('claude-sonnet-4-6', lineSys, `The person's words at the turn of recognition: "${s.recognition_signal}"\nThe full exchange:\n${ex}`, 90, 0.8)
  ]);
  const arrival = (lineRaw && lineRaw.trim().replace(/^["“”]+|["“”]+$/g, '')) || 'This arrived when you stopped describing it and recognized it as yours.';
  const name = (s.open_payload && s.open_payload.pattern_name) || _titleCase(s.pattern_symbol);
  const ci = parseInt(t.carried_index, 10);
  const carried = ig.phrases.length && ci >= 1 && ci <= ig.phrases.length ? ig.phrases[ci - 1] : (ig.phrases[0] || null);
  const skyRec = (await _silentContext(userId, s)).record;   // logged silently, never shown
  const ins = await db.query(
    `INSERT INTO collection_cards (user_id, pattern_symbol, pattern_key, pattern_personal, tradition, figure, historical_moment, mirror, story, image_pending,
        style, atmosphere, territory, territory_color, entry_id, entry_essence, arrival_line, session_id, card_name, card_date, pattern_universal, sky,
        integration_phrase, integration_status, checkin_response)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,TRUE,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24) RETURNING *`,
    [userId, s.pattern_symbol, card.pattern, card.personal, card.tradition, card.figure, card.moment, card.mirror, story,
     _TRAD_STYLE[card.tradition] || _TRAD_STYLE['Alchemical'], card.atmosphere, card.territory, _TERR_COLOR[card.territory], s.selected_entry_id, s.entry_essence, arrival, sid, name, _monthYear(),
     String(t.pattern_universal || '').trim().slice(0, 300) || null, skyRec ? JSON.stringify(skyRec) : null,
     carried, ig.status, ig.checkin || null]);
  const row = ins.rows[0];
  await db.query(`UPDATE card_sessions SET card_id=$2, card_arrived_at=NOW(), completed=TRUE WHERE id=$1`, [sid, row.id]);
  // the image takes its time; the card does not wait for it
  _paintingFor({ ...card, story }).then(async pic => {
    await db.query(`UPDATE collection_cards SET image_data=$2, image_credit=$3, image_failed=$4, image_pending=FALSE WHERE id=$1`, [row.id, pic && pic.data, pic && pic.credit, !pic]);
  }).catch(async e => { console.error('card painting', e.message); await db.query(`UPDATE collection_cards SET image_failed=TRUE, image_pending=FALSE WHERE id=$1`, [row.id]); });
  return _cardRow(row);
}
function _cardRow(r) {
  return {
    id: r.id, pattern: r.pattern_symbol, pattern_personal: r.pattern_personal, pattern_universal: r.pattern_universal || '', tradition: r.tradition, figure: r.figure, story: r.story,
    image: r.image_data || null, image_credit: r.image_credit || '', image_pending: !!r.image_pending && !r.image_failed, image_failed: !!r.image_failed,
    territory: r.territory, territory_color: r.territory_color, entry_essence: r.entry_essence, arrival_line: r.arrival_line,
    earned_at: r.earned_at, card_name: r.card_name, card_date: r.card_date,
    integration_phrase: r.integration_phrase || '', integration_status: r.integration_status || 'none', checked_in: !!r.checkin_response
  };
}

app.post('/api/cards/generate', authMiddleware, async (req, res) => {
  try {
    const sid = parseInt(req.body && req.body.session_id, 10);
    const s = (await db.query(`SELECT id, recognition_turn FROM card_sessions WHERE id=$1 AND user_id=$2`, [sid, req.userId])).rows[0];
    if (!s || !s.recognition_turn) return res.status(409).json({ error: 'no recognition yet' });
    if (!_cardGen.has(sid)) _cardGen.set(sid, buildCard(req.userId, sid).catch(e => { console.error('buildCard', e); return null; }));
    const card = await _cardGen.get(sid);
    _cardGen.delete(sid);
    if (!card) return res.status(500).json({ error: 'card could not be built' });
    res.json({ success: true, card });
  } catch (e) { console.error('cards generate', e); res.status(500).json({ error: e.message }); }
});

app.get('/api/cards/collection', authMiddleware, async (req, res) => {
  try {
    const r = await db.query(`SELECT * FROM collection_cards WHERE user_id=$1`, [req.userId]);
    const cards = r.rows.map(_cardRow).sort((a, b) => (_TERR_ORDER.indexOf(a.territory) - _TERR_ORDER.indexOf(b.territory)) || (new Date(b.earned_at) - new Date(a.earned_at)));
    res.json({ success: true, cards });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/cards/:id', authMiddleware, async (req, res) => {
  try {
    const r = (await db.query(`SELECT * FROM collection_cards WHERE id=$1 AND user_id=$2`, [parseInt(req.params.id, 10) || 0, req.userId])).rows[0];
    if (!r) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true, card: _cardRow(r) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/cards/:id/view', authMiddleware, async (req, res) => {
  try { await db.query(`UPDATE collection_cards SET view_count=view_count+1 WHERE id=$1 AND user_id=$2`, [parseInt(req.params.id, 10) || 0, req.userId]); res.json({ success: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
const _repainting = new Set();
app.post('/api/cards/:id/repaint', authMiddleware, async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  try {
    const r = (await db.query(`SELECT * FROM collection_cards WHERE id=$1 AND user_id=$2`, [id, req.userId])).rows[0];
    if (!r) return res.status(404).json({ error: 'Not found' });
    if (r.image_flagged || (r.image_data && r.image_credit)) return res.json({ success: true, card: _cardRow(r) });
    if (_repainting.has(id)) return res.json({ success: true, card: _cardRow(r), busy: true });
    _repainting.add(id);
    try {
      const pic = await _paintingFor({ figure: r.figure, tradition: r.tradition, moment: r.historical_moment, story: r.story });
      // a picture that was generated earlier is replaced by an artwork; with no artwork found it is withdrawn rather than kept
      await db.query(`UPDATE collection_cards SET image_data=$2, image_credit=$3, image_failed=$4, image_pending=FALSE WHERE id=$1`, [id, pic && pic.data, pic && pic.credit, !pic]);
    } finally { _repainting.delete(id); }
    const n = (await db.query(`SELECT * FROM collection_cards WHERE id=$1`, [id])).rows[0];
    res.json({ success: true, card: _cardRow(n) });
  } catch (e) { console.error('repaint', e.message); res.status(500).json({ error: e.message }); }
});
app.post('/api/cards/:id/flag-image', authMiddleware, async (req, res) => {
  try { await db.query(`UPDATE collection_cards SET image_data=NULL, image_credit=NULL, image_failed=TRUE, image_flagged=TRUE, image_pending=FALSE WHERE id=$1 AND user_id=$2`, [parseInt(req.params.id, 10) || 0, req.userId]); res.json({ success: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Brief block: what has been named, held as background awareness (never quoted)
async function cardsBriefBlock(userId) {
  try {
    const r = await db.query(`SELECT pattern_symbol, tradition, figure, arrival_line, territory FROM collection_cards WHERE user_id=$1 ORDER BY earned_at DESC LIMIT 6`, [userId]);
    return { cards: { earned_count: r.rows.length, recent: r.rows.map(x => ({ pattern: x.pattern_symbol, tradition: x.tradition, figure: x.figure, line: x.arrival_line, territory: x.territory })) } };
  } catch (e) { return { cards: { earned_count: 0, recent: [] } }; }
}


// ── POST /api/symbols/phrases — living sentences for the Patterns page (Haiku) ──
// symbols: focal symbols → one sentence each ("what is moving")
// unmet:   images left unreturned → one sentence each, specific to the image
// Cached 60 min per user + input set.
const _phraseCache = new Map();
app.post('/api/symbols/phrases', authMiddleware, async (req, res) => {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const syms = Array.isArray(req.body.symbols) ? req.body.symbols.slice(0, 5) : [];
  const unmet = Array.isArray(req.body.unmet) ? req.body.unmet.slice(0, 2).filter(u => u && u.image) : [];
  if (!syms.length && !unmet.length) return res.json({ success: true, phrases: [], unmet: [] });
  const key = req.userId + '|' + syms.map(s => `${s.symbol}:${s.appearances}`).join(',') +
              '|' + unmet.map(u => u.image).join(',');
  const hit = _phraseCache.get(key);
  if (hit && Date.now() - hit.at < 60 * 60 * 1000) return res.json({ success: true, phrases: hit.phrases, unmet: hit.unmet });
  const fallback = {
    phrases: syms.map(s => ({ symbol: s.symbol, phrase: 'Has been returning across time.' })),
    unmet: [],  // client supplies varied fallbacks
  };
  if (!apiKey) return res.json({ success: true, ...fallback });
  try {
    const list = syms.map(s =>
      `- ${s.symbol}: ${s.appearances} appearance${s.appearances === 1 ? '' : 's'}, last seen ${String(s.last_seen || '').slice(0, 10)}`
    ).join('\n');
    const unmetList = unmet.map(u =>
      `- ${u.image} (${u.kind === 'once' ? 'appeared once and was never returned to' : 'a moment in conversation where this was touched and then left'})`
    ).join('\n');
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: 'claude-haiku-4-5',
        max_tokens: 600,
        messages: [{ role: 'user', content:
`You are writing short lines for a private dream-journal page. Plain words, warm, specific, never clinical. Never use: archetype, shadow, anima, animus, psyche, individuation, nigredo, albedo, citrinitas, rubedo, numinous.

PART 1 — for each symbol, ONE sentence of 12 words or fewer saying what it has been doing in this person's inner life (the motion, the pressure, the return). Use only what the data supports.
${list || '(none)'}

PART 2 — for each unreturned image, ONE sentence of 14 words or fewer, specific to THAT image, that quietly notes it has not been revisited. No blame, no instruction, no question. Each sentence must differ in shape from the others — do not reuse an opening phrase.
${unmetList || '(none)'}

Return ONLY JSON: {"phrases":[{"symbol":"...","phrase":"..."}],"unmet":[{"image":"...","sentence":"..."}]}` }]
      })
    });
    const data = await r.json();
    const raw = data.content?.[0]?.text || '';
    const m = raw.match(/\{[\s\S]*\}/);
    const parsed = m ? JSON.parse(m[0]) : {};
    let phrases = Array.isArray(parsed.phrases) ? parsed.phrases.filter(p => p && p.symbol && p.phrase).slice(0, 5) : [];
    if (syms.length && !phrases.length) phrases = fallback.phrases;
    const unmetOut = Array.isArray(parsed.unmet) ? parsed.unmet.filter(u => u && u.image && u.sentence).slice(0, 2) : [];
    _phraseCache.set(key, { phrases, unmet: unmetOut, at: Date.now() });
    res.json({ success: true, phrases, unmet: unmetOut });
  } catch (e) {
    console.warn('[phrases] failed:', e.message);
    res.json({ success: true, ...fallback });
  }
});

// ── GET /api/symbols/for-entry/:id — return symbols for one entry ──────────────
app.get('/api/symbols/for-entry/:id', authMiddleware, async (req, res) => {
  try {
    const row = await db.query(
      'SELECT symbols FROM dreams WHERE id=$1 AND user_id=$2',
      [req.params.id, req.userId]
    );
    res.json({ success: true, symbols: row.rows[0]?.symbols || null });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/symbols/timeline — symbol appearances over time ───────────────────
app.get('/api/symbols/timeline', authMiddleware, async (req, res) => {
  const { symbol } = req.query;
  try {
    const rows = await db.query(`
      SELECT si.entry_id, si.symbol, si.symbol_type, si.moon_sign, si.lunar_phase,
             si.mercury_retro, si.alchemical, si.created_at, si.entry_type,
             d.title, d.stages->>'memoryRecord' as memory_excerpt
      FROM symbol_index si
      JOIN dreams d ON d.id = si.entry_id AND d.user_id = si.user_id
      WHERE si.user_id=$1 ${symbol ? 'AND si.symbol=$2' : ''}
      ORDER BY si.created_at ASC
      LIMIT 200
    `, symbol ? [req.userId, symbol.toLowerCase()] : [req.userId]);
    res.json({ success: true, timeline: rows.rows });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Feedback ───────────────────────────────────────────────────────────────────
app.post('/feedback', async (req, res) => {
  const { text, email, page, stage } = req.body;
  if (!text) return res.status(400).json({ error: 'Feedback text required' });
  try {
    await db.query(
      'INSERT INTO feedback (email, text, page, stage) VALUES ($1, $2, $3, $4)',
      [email || null, text, page || null, stage || null]
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Failed to save feedback' });
  }
});

// ── Admin feedback view (password protected) ────────────────────────────────
app.get('/admin/feedback', async (req, res) => {
  if (req.headers['x-admin-key'] !== process.env.ADMIN_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    const result = await db.query('SELECT * FROM feedback ORDER BY created_at DESC LIMIT 100');
    res.json(result.rows);
  } catch (e) {
    res.status(500).json({ error: 'Failed' });
  }
});

// ── User language preference ──────────────────────────────────────────────────
app.put('/user/lang', authMiddleware, async (req, res) => {
  const { lang } = req.body;
  try {
    await db.query('UPDATE users SET lang = $1 WHERE id = $2', [lang, req.userId]);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Failed' });
  }
});

// ── Birth profile ─────────────────────────────────────────────────────────────
app.get('/api/user/profile', authMiddleware, async (req, res) => {
  try {
    const result = await db.query(
      'SELECT birth_date, birth_time, birth_lat, birth_lon, birth_place, natal_chart FROM users WHERE id = $1',
      [req.userId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'User not found' });
    res.json({ success: true, profile: result.rows[0] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/user/profile', authMiddleware, async (req, res) => {
  const { birth_date, birth_time, birth_lat, birth_lon, birth_place } = req.body;
  if (!birth_date) return res.status(400).json({ error: 'birth_date required' });
  try {
    // Compute natal chart via internal ephemeris
    const birthISO = birth_time
      ? `${birth_date}T${birth_time}:00.000Z`
      : `${birth_date}T12:00:00.000Z`;
    const baseUrl = process.env.RAILWAY_PUBLIC_DOMAIN
      ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
      : `http://localhost:${process.env.PORT || 3000}`;
    const natalRes = await fetch(`${baseUrl}/api/ephemeris/natal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        birthDate: birthISO,
        birthLat: parseFloat(birth_lat) || 0,
        birthLon: parseFloat(birth_lon) || 0,
      })
    });
    const natalData = await natalRes.json();
    const natal_chart = natalData.success ? natalData.natalChart : null;
    await db.query(
      `UPDATE users SET birth_date=$1, birth_time=$2, birth_lat=$3, birth_lon=$4,
       birth_place=$5, natal_chart=$6 WHERE id=$7`,
      [birth_date, birth_time || null, parseFloat(birth_lat) || null,
       parseFloat(birth_lon) || null, birth_place || null,
       natal_chart ? JSON.stringify(natal_chart) : null, req.userId]
    );
    res.json({ success: true, natal_chart });
  } catch (e) {
    console.error('Profile update error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ── Claude proxy (requires auth) ───────────────────────────────────────────────
app.post('/api/dream', apiLimiter, async (req, res) => {
  // Optional auth — guests can use basic analysis without signing in
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    try {
      const payload = jwt.verify(header.slice(7), JWT_SECRET);
      req.userId = payload.userId;
    } catch(e) {
      return res.status(401).json({ error: 'Session expired — please log in again' });
    }
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'API key not configured' });
  try {
    // Inject analyst note into system prompt if one exists for this patient
    let payload = req.body;
    if (req.userId && payload.system) {
      try {
        const noteRow = await db.query(
          `SELECT apl.id, apl.analyst_note, aa.name AS analyst_name
           FROM analyst_patient_links apl
           JOIN analyst_accounts aa ON aa.id = apl.analyst_id
           WHERE apl.patient_user_id = $1 AND apl.status = 'active'
             AND apl.analyst_note IS NOT NULL AND apl.analyst_note_consumed = FALSE
           ORDER BY apl.updated_at DESC LIMIT 1`,
          [req.userId]
        );
        if (noteRow.rows.length) {
          const { id: linkId, analyst_note, analyst_name } = noteRow.rows[0];
          const analystLayer = `\n\n[ANALYST CONTEXT — for Oracle awareness only, not to be quoted or attributed directly]\nThe patient's analyst (${analyst_name || 'their analyst'}) has left the following observation:\n"${analyst_note}"\nHold this as background clinical context. Do not reference the analyst explicitly. Let it inform your attunement to what is alive in this session.`;
          payload = { ...payload, system: payload.system + analystLayer };
          // Mark note consumed after it enters the session
          await db.query(
            `UPDATE analyst_patient_links SET analyst_note_consumed = TRUE, updated_at = NOW() WHERE id = $1`,
            [linkId]
          );
        }
      } catch(noteErr) {
        console.error('Analyst note injection error (non-fatal):', noteErr.message);
        // Continue without note — never block the session
      }
    }

    // Convert system string → cached content block so Anthropic caches the
    // system prompt prefix (saves 90% on input tokens for turns 2+)
    if (payload.system && typeof payload.system === 'string') {
      payload = {
        ...payload,
        system: [{ type: 'text', text: payload.system, cache_control: { type: 'ephemeral' } }]
      };
    }

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'prompt-caching-2024-07-31'
      },
      body: JSON.stringify(payload),
    });
    const data = await response.json();
    if (!response.ok) return res.status(response.status).json({ error: data.error?.message || 'API error' });
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: 'Proxy error: ' + e.message });
  }
});


// ── Keep-alive ping (prevents Railway cold start delays) ──────────────────────
const SELF_URL = 'https://mandala-cloud-production.up.railway.app/health';
setInterval(async () => {
  try { await fetch(SELF_URL); console.log('ping ok'); } catch (e) {}
}, 3 * 60 * 1000); // every 3 minutes

// ── Map Reading Sessions ───────────────────────────────────────────────────────

// Index symbols_discussed from a pattern reading record into symbol_index
// Uses a stable pseudo entry_id so re-saves don't duplicate
async function indexPatternReadingSymbols(userId, sessionId, record, sessionCreatedAt) {
  // Disabled: pattern-reading symbols/themes were inflating symbol_index counts as pseudo entries.
  // Session records already feed the brief directly (arrested moments, open threads).
  return;
  // eslint-disable-next-line no-unreachable
  if (!record || !record.symbols_discussed || !record.symbols_discussed.length) return;
  const pseudoEntryId = `pr_${sessionId}`;
  const alchemical = record.alchemical_stage_observed || null;
  const createdAt = sessionCreatedAt || new Date().toISOString();

  // Remove old rows for this session so a re-save replaces cleanly
  await db.query(
    `DELETE FROM symbol_index WHERE user_id=$1 AND entry_id=$2`,
    [userId, pseudoEntryId]
  );

  for (const sym of record.symbols_discussed) {
    if (!sym || sym.length < 2) continue;
    try {
      await db.query(`
        INSERT INTO symbol_index
          (user_id, entry_id, entry_type, symbol, symbol_type, archetype, alchemical,
           moon_sign, sun_sign, mercury_retro, venus_retro, lunar_phase, created_at)
        VALUES ($1,$2,'pattern_reading',$3,'symbol',NULL,$4,
                NULL,NULL,FALSE,FALSE,'unknown',$5)
        ON CONFLICT (user_id, entry_id, symbol) DO UPDATE SET alchemical=EXCLUDED.alchemical
      `, [userId, pseudoEntryId, sym.toLowerCase(), alchemical, createdAt]);
    } catch(e) { /* skip */ }
  }
  // Also index key_themes as symbols with type 'theme'
  for (const theme of (record.key_themes || [])) {
    if (!theme || theme.length < 2) continue;
    try {
      await db.query(`
        INSERT INTO symbol_index
          (user_id, entry_id, entry_type, symbol, symbol_type, archetype, alchemical,
           moon_sign, sun_sign, mercury_retro, venus_retro, lunar_phase, created_at)
        VALUES ($1,$2,'pattern_reading',$3,'theme',NULL,$4,
                NULL,NULL,FALSE,FALSE,'unknown',$5)
        ON CONFLICT (user_id, entry_id, symbol) DO NOTHING
      `, [userId, pseudoEntryId, theme.toLowerCase(), alchemical, createdAt]);
    } catch(e) { /* skip */ }
  }
}

// GET /api/map-sessions — list all sessions for user (newest first)
app.get('/api/map-sessions', authMiddleware, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT id, title, record, created_at, updated_at,
              jsonb_array_length(conversation) as turn_count
       FROM map_reading_sessions WHERE user_id=$1
       ORDER BY updated_at DESC`,
      [req.userId]
    );
    res.json({ success: true, sessions: result.rows });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/map-sessions — save current conversation as a new session
app.post('/api/map-sessions', authMiddleware, async (req, res) => {
  const { title, conversation, record } = req.body;
  if (!Array.isArray(conversation) || conversation.length === 0) {
    return res.status(400).json({ error: 'conversation required' });
  }
  try {
    const result = await db.query(
      `INSERT INTO map_reading_sessions (user_id, title, conversation, record)
       VALUES ($1,$2,$3,$4) RETURNING id, created_at`,
      [req.userId, title || null, JSON.stringify(conversation), record ? JSON.stringify(record) : null]
    );
    const session = result.rows[0];
    // Index symbols into longitudinal memory
    if (record) {
      indexPatternReadingSymbols(req.userId, session.id, record, session.created_at).catch(e =>
        console.warn('Pattern reading symbol index failed:', e.message)
      );
    }
    res.json({ success: true, session });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// PUT /api/map-sessions/:id — update conversation + record + title
app.put('/api/map-sessions/:id', authMiddleware, async (req, res) => {
  const { title, conversation, record } = req.body;
  try {
    const result = await db.query(
      `UPDATE map_reading_sessions
       SET title=$1, conversation=$2, record=$3, updated_at=NOW()
       WHERE id=$4 AND user_id=$5 RETURNING id, created_at`,
      [title || null, JSON.stringify(conversation || []),
       record ? JSON.stringify(record) : null,
       req.params.id, req.userId]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Session not found' });
    // Re-index symbols whenever record is updated (replaces old rows for this session)
    if (record) {
      const sess = result.rows[0];
      indexPatternReadingSymbols(req.userId, sess.id, record, sess.created_at).catch(e =>
        console.warn('Pattern reading symbol index update failed:', e.message)
      );
    }
    res.json({ success: true });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/map-sessions/:id — load full conversation for a session
app.get('/api/map-sessions/:id', authMiddleware, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT id, title, conversation, record, created_at, updated_at
       FROM map_reading_sessions WHERE id=$1 AND user_id=$2`,
      [req.params.id, req.userId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Session not found' });
    res.json({ success: true, session: result.rows[0] });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/map-sessions/:id — delete a session
app.delete('/api/map-sessions/:id', authMiddleware, async (req, res) => {
  try {
    const result = await db.query(
      `DELETE FROM map_reading_sessions WHERE id=$1 AND user_id=$2`,
      [req.params.id, req.userId]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Session not found' });
    res.json({ success: true });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Clinical Intelligence Layer helpers ───────────────────────────────────────

/**
 * Gather all patient data needed for clinical analysis.
 * Returns { alchRows, somaticRows, figuresRows, questionsRows, symbolRows, entryCount }
 */
async function gatherPatientClinicalData(userId, fromDate = null) {
  const params = [userId];
  const dateClause = fromDate ? `AND created_at >= $2::date` : '';
  if (fromDate) params.push(fromDate);

  const alchRows = await db.query(
    `SELECT id, date, title,
            stages->'memoryRecord' AS memory_record,
            stages->'memoryRecord'->'alchemical_territory' AS alch,
            stages->'memoryRecord'->'individuation_marker' AS individuation,
            stages->'memoryRecord'->'images' AS images,
            stages->'memoryRecord'->'figures' AS figures,
            stages->'memoryRecord'->>'somatic_summary' AS somatic_summary,
            stages->'memoryRecord'->>'oracle_question_left_open' AS open_question,
            stages->>'entryType' AS entry_type,
            created_at
     FROM dreams
     WHERE user_id=$1
       AND stages->'memoryRecord' IS NOT NULL
       ${dateClause}
     ORDER BY created_at ASC`,
    params
  );

  const symbolRows = await db.query(
    `SELECT symbol, symbol_type, COUNT(*) as freq,
            MIN(created_at) as first_seen,
            MAX(created_at) as last_seen
     FROM symbol_index
     WHERE user_id=$1
     GROUP BY symbol, symbol_type
     ORDER BY freq DESC
     LIMIT 15`,
    [userId]
  );

  return { alchRows, symbolRows };
}

/**
 * Deterministic pressure score for a symbol based on memoryRecord data.
 * pressure_score = (frequency*15) + (emotional_intensity*25) + (somatic_charge_present*20)
 *                + (engagement_level_inverse*25) + (recency_weight*15)
 */
function calcPressureScore(symbol, allEntries, totalDays) {
  const appearances = [];
  allEntries.forEach(row => {
    const images = row.images || [];
    images.forEach(img => {
      if (!img || !img.symbol) return;
      if (img.symbol.toLowerCase() === symbol.toLowerCase()) {
        appearances.push(img);
      }
    });
  });
  if (appearances.length === 0) return 0;

  const frequency = Math.min(appearances.length, 10);

  const avgIntensity = appearances.reduce((sum, img) => {
    const v = typeof img.emotional_intensity === 'number' ? img.emotional_intensity : 0;
    return sum + v;
  }, 0) / appearances.length;
  // Normalize 0-4 scale to 0-100 for weighting
  const emotional_intensity = avgIntensity; // 0-4

  const somatic_charge_present = appearances.some(img => img.somatic_charge === true) ? 1 : 0;

  const engagementMap = {
    active_relationship: 0,
    partially_metabolized: 1,
    observed_not_engaged: 2,
    avoided: 3,
    never_addressed: 4
  };
  const lastEngagement = appearances[appearances.length - 1].engagement_level || 'observed_not_engaged';
  const engagement_level_inverse = engagementMap[lastEngagement] ?? 2;

  // Recency weight: days since last appearance inverted
  const lastEntry = allEntries[allEntries.length - 1];
  const firstEntry = allEntries[0];
  const totalRecordDays = totalDays || 1;
  // Find most recent appearance date
  const lastAppDate = new Date(allEntries.filter(row => {
    const images = row.images || [];
    return images.some(img => img && img.symbol && img.symbol.toLowerCase() === symbol.toLowerCase());
  }).pop()?.created_at || Date.now());
  const daysSinceLast = Math.max(0, (Date.now() - lastAppDate.getTime()) / (1000 * 60 * 60 * 24));
  const recency_weight = Math.max(0, 1 - (daysSinceLast / totalRecordDays));

  const score = (
    (frequency * 15) +
    (emotional_intensity * 25) +
    (somatic_charge_present * 20) +
    (engagement_level_inverse * 25) +
    (recency_weight * 15)
  );

  return Math.round(Math.min(score, 100));
}

/**
 * Build the source data block passed to Prompt One.
 */
function buildClinicalSourceData(alchRows) {
  const entries = alchRows.rows;
  if (!entries.length) return null;

  const firstDate = new Date(entries[0].created_at);
  const lastDate = new Date(entries[entries.length - 1].created_at);
  const totalDays = Math.max(1, (lastDate - firstDate) / (1000 * 60 * 60 * 24));

  // Alchemical sequence
  const alchemicalSequence = entries.map(r => {
    const alch = r.alch || {};
    const ind = r.individuation || {};
    const signals = ind.threshold_signals || {};
    const confirmedSignals = ['somatic_confirmed','behavioral_echo','symbolic_closure','language_shift'].filter(k => signals[k]).join('+');
    return `[${r.entry_type||'dream'}] ${r.date||''} — ${alch.primary||'unmapped'}${alch.secondary?'/'+alch.secondary:''}${alch.transition?' (transition)':''}${ind.threshold_crossed?' | THRESHOLD: '+ind.threshold_description+(confirmedSignals?' ['+confirmedSignals+']':''):''}`;

  }).join('\n');

  // All memoryRecords — trimmed to fields Prompt One actually uses
  const memoryRecords = entries.map(r => {
    // Strip images to only the fields needed for pressure scoring + engagement
    const images = (r.images || []).map(img => img ? {
      symbol: img.symbol,
      intensity: img.intensity,
      emotional_intensity: img.emotional_intensity,
      somatic_charge: img.somatic_charge,
      engagement_level: img.engagement_level,
      body_location: img.body_location
    } : null).filter(Boolean);
    // Strip figures to name + archetypal_category + relationship_state
    const figures = (r.figures || []).map(f => f ? {
      name: f.name,
      archetypal_category: f.archetypal_category,
      relationship_state: f.relationship_state || f.relationship_to_dreamer
    } : null).filter(Boolean);
    return {
      date: r.date || (r.created_at ? new Date(r.created_at).toISOString().slice(0,10) : ''),
      entry_type: r.entry_type,
      alch_primary: r.alch ? r.alch.primary : null,
      alch_transition: r.alch ? r.alch.transition : false,
      threshold_crossed: r.individuation ? r.individuation.threshold_crossed : false,
      threshold_description: r.individuation ? r.individuation.threshold_description : null,
      threshold_signals: r.individuation ? (r.individuation.threshold_signals || null) : null,
      images,
      figures,
      somatic_summary: r.somatic_summary || null,
      open_question: r.open_question || null
    };
  });

  // Symbol pressure index (deterministic pre-score)
  const symbolSet = new Set();
  entries.forEach(row => {
    (row.images || []).forEach(img => { if (img && img.symbol) symbolSet.add(img.symbol); });
  });
  const symbolPressures = Array.from(symbolSet).map(sym => ({
    symbol: sym,
    pressure_score: calcPressureScore(sym, entries, totalDays),
    frequency: entries.filter(r => (r.images||[]).some(img => img && img.symbol && img.symbol.toLowerCase() === sym.toLowerCase())).length
  })).sort((a, b) => b.pressure_score - a.pressure_score).slice(0, 10);

  // Figure appearances
  const figureMap = {};
  entries.forEach(row => {
    (row.figures || []).forEach(f => {
      if (!f || !f.name) return;
      if (!figureMap[f.name]) {
        figureMap[f.name] = { first: { date: row.date || row.created_at, ...f }, last: { date: row.date || row.created_at, ...f }, count: 0 };
      }
      figureMap[f.name].last = { date: row.date || row.created_at, ...f };
      figureMap[f.name].count++;
    });
  });

  // Open questions
  const openQuestions = entries
    .filter(r => r.open_question && r.open_question.trim())
    .map(r => ({ date: r.date || r.created_at, question: r.open_question }));

  // Integration gap indicator
  // Threshold metabolization: weight each crossing by how many of its 4 signals are confirmed
  // 0 signals = recognized (weight 0.25), 1-2 = partial (weight 0.5-0.75), 3-4 = metabolized (weight 1.0)
  const thresholdEntries = entries.filter(r => r.individuation && r.individuation.threshold_crossed);
  const thresholdCount = thresholdEntries.length;
  const thresholdWeight = thresholdEntries.reduce((sum, r) => {
    const signals = r.individuation.threshold_signals || {};
    const confirmed = ['somatic_confirmed','behavioral_echo','symbolic_closure','language_shift'].filter(k => signals[k]).length;
    return sum + (confirmed === 0 ? 0.25 : confirmed <= 2 ? 0.25 + confirmed * 0.25 : 1.0);
  }, 0);
  const questionRichness = openQuestions.length;
  const conceptualScore = Math.min(100, (thresholdWeight * 15) + (questionRichness * 5) + (entries.length * 2));
  // Somatic metabolization: proxy = how often somatic locations shift vs repeat
  const somaticEntries = entries.filter(r => r.somatic_summary && r.somatic_summary.trim());
  const somaticShift = somaticEntries.length > 1 ? Math.min(100, somaticEntries.length * 10) : 0;
  const integrationGap = Math.max(0, conceptualScore - somaticShift);

  return {
    entryCount: entries.length,
    totalDays: Math.round(totalDays),
    alchemicalSequence,
    memoryRecords: JSON.stringify(memoryRecords, null, 2),
    symbolPressures: JSON.stringify(symbolPressures, null, 2),
    figureMap: JSON.stringify(Object.values(figureMap).sort((a, b) => b.count - a.count), null, 2),
    openQuestions: JSON.stringify(openQuestions, null, 2),
    integrationGap,
    conceptualScore,
    somaticMetabolizationScore: somaticShift,
    thresholdCount,
    thresholdMetabolizationScore: Math.round((thresholdWeight / Math.max(1, thresholdCount)) * 100)
  };
}

// ── POST /api/clinical/analyze — Prompt One: pattern extraction → clinical_analysis JSON ──
// Accepts analyst JWT with ?as=<patientId>
app.post('/api/clinical/analyze', async (req, res) => {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return res.status(401).json({ error: 'Not authenticated' });
  let targetUserId;
  try {
    const payload = jwt.verify(header.slice(7), JWT_SECRET);
    if (payload.analystId) {
      const patientId = parseInt(req.query.as);
      if (!patientId) return res.status(400).json({ error: 'Analyst must supply ?as=<patientId>' });
      const linkRow = await db.query(
        `SELECT id FROM analyst_patient_links WHERE analyst_id=$1 AND patient_user_id=$2 AND status='active'`,
        [payload.analystId, patientId]
      );
      if (!linkRow.rows.length) return res.status(403).json({ error: 'No active link with this patient' });
      targetUserId = patientId;
    } else {
      targetUserId = payload.userId;
    }
  } catch { return res.status(401).json({ error: 'Invalid token' }); }

  try {
    const fromDate = req.query.from || null;
    const { alchRows } = await gatherPatientClinicalData(targetUserId, fromDate);
    if (!alchRows.rows.length) {
      return res.json({ success: true, analysis: null, message: fromDate ? `No mapped entries since ${fromDate}` : 'No mapped entries yet' });
    }

    const src = buildClinicalSourceData(alchRows);

    const promptOne = `You are the analytical intelligence layer of Mandala — a Jungian depth psychology tool. Your task is not to converse or interpret. Your task is to extract precise clinical patterns from structured patient data and render them as JSON.

Analyze the following memoryRecords, symbol pressure index, figure appearances, individuation markers, and oracle questions left open.

Extract and return exactly:

1. Primary and secondary blockage type — choose from: repression, inflation, projection, dissociation.
   Evidence each with specific entry references (dates/entry types).

2. Individuation stage and completion status — choose from: persona_dissolution, shadow_encounter, anima_animus_integration, self_emergence.
   Name what specifically remains incomplete.

3. Next threshold — one precise sentence naming what the individuation process is currently requiring.

4. Symbol pressure index — top five symbols ranked by pressure. For each: first appearance context, most recent appearance context, delta between them, engagement_level, pressure_score.

5. Figure relationship matrix — every recurring figure mapped as: avoided, projected, or active_relationship.
   Movement across entries: static, developing, or regressing. Ego stance in one phrase.

6. Somatic thread — historical charge locations, current primary location.
   Integration gap: low (<15), medium (15-30), or high (>30).
   Conceptual articulation score: ${src.conceptualScore}
   Somatic metabolization score: ${src.somaticMetabolizationScore}
   Integration gap value: ${src.integrationGap}

7. Transcendent function status — tension_held, tension_collapsed, or tension_overwhelmed.
   Name specifically which questions are being genuinely carried and which have been prematurely resolved.

8. Analyst focus directive — three elements:
   - primary_blockage: one sentence naming the most significant place where psychic energy is currently dammed
   - immediate_threshold: one sentence naming the specific next movement the individuation process is requiring
   - entry_points: array of 2-3 high-pressure symbols or figures the analyst might use as entry points

Keep all string values compact — evidence fields: ≤15 words; appearance context fields: ≤10 words; ego_stance: ≤8 words. Arrays capped at 5 items max. This keeps output within token limits.

Return clean JSON only. No prose. No markdown. Use this exact structure:
{
  "primary_blockage_type": "",
  "secondary_blockage_type": "",
  "primary_blockage_evidence": "",
  "secondary_blockage_evidence": "",
  "individuation_stage": "",
  "individuation_incomplete_because": "",
  "next_threshold": "",
  "symbol_pressure_index": [
    {
      "symbol": "",
      "pressure_score": 0,
      "first_appearance": "",
      "most_recent_appearance": "",
      "delta": "",
      "engagement_level": ""
    }
  ],
  "figure_relationship_matrix": [
    {
      "figure": "",
      "relationship_state": "",
      "movement": "",
      "ego_stance": "",
      "first_appearance_date": "",
      "most_recent_date": ""
    }
  ],
  "somatic_thread": {
    "historical_charge_locations": [],
    "current_primary_location": "",
    "integration_gap": "",
    "integration_gap_value": ${src.integrationGap},
    "conceptual_articulation_score": ${src.conceptualScore},
    "somatic_metabolization_score": ${src.somaticMetabolizationScore}
  },
  "transcendent_function_status": "",
  "questions_genuinely_carried": [],
  "questions_prematurely_resolved": [],
  "analyst_focus_directive": {
    "primary_blockage": "",
    "immediate_threshold": "",
    "entry_points": []
  }
}

SOURCE DATA (${src.entryCount} entries over ${src.totalDays} days):

ALCHEMICAL SEQUENCE:
${src.alchemicalSequence}

MEMORY RECORDS (all entries):
${src.memoryRecords}

SYMBOL PRESSURE INDEX (pre-calculated):
${src.symbolPressures}

FIGURE APPEARANCES:
${src.figureMap}

OPEN QUESTIONS:
${src.openQuestions}`;

    const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5',
        max_tokens: 2048,
        messages: [{ role: 'user', content: promptOne }]
      })
    });
    if (!claudeRes.ok) throw new Error(`Claude API error: ${claudeRes.status}`);
    const claudeData = await claudeRes.json();
    const rawText = claudeData.content[0].text;
    const match = rawText.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('Pattern extraction returned no JSON');
    const analysisJson = JSON.parse(match[0]);

    // Store in clinical_analysis table
    const saved = await db.query(
      `INSERT INTO clinical_analysis (patient_user_id, analysis_json, entry_count)
       VALUES ($1, $2, $3) RETURNING id, generated_at`,
      [targetUserId, JSON.stringify(analysisJson), src.entryCount]
    );

    res.json({
      success: true,
      analysisId: saved.rows[0].id,
      analysis: analysisJson,
      entryCount: src.entryCount,
      generatedAt: saved.rows[0].generated_at
    });

  } catch(e) {
    console.error('Clinical analyze error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/clinical/brief — generate four-section clinical brief ─────────────
// Accepts: patient JWT (their own record) OR analyst JWT with ?as=<patientId>
app.get('/api/clinical/brief', async (req, res) => {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return res.status(401).json({ error: 'Not authenticated' });
  const raw = header.slice(7);
  let targetUserId;
  try {
    const payload = jwt.verify(raw, JWT_SECRET);
    if (payload.analystId) {
      // Analyst access — must supply ?as=patientId and have active link
      const patientId = parseInt(req.query.as);
      if (!patientId) return res.status(400).json({ error: 'Analyst must supply ?as=<patientId>' });
      const linkRow = await db.query(
        `SELECT id FROM analyst_patient_links WHERE analyst_id=$1 AND patient_user_id=$2 AND status='active'`,
        [payload.analystId, patientId]
      );
      if (!linkRow.rows.length) return res.status(403).json({ error: 'No active link with this patient' });
      targetUserId = patientId;
    } else {
      targetUserId = payload.userId;
    }
  } catch { return res.status(401).json({ error: 'Invalid token' }); }

  req.userId = targetUserId;
  try {
    const fromDate = req.query.from || null; // optional YYYY-MM-DD
    const { alchRows } = await gatherPatientClinicalData(req.userId, fromDate);

    if (alchRows.rows.length === 0) {
      return res.json({ success: true, brief: null, message: fromDate ? `No mapped entries since ${fromDate}` : 'No mapped entries yet' });
    }

    const src = buildClinicalSourceData(alchRows);
    const entryCount = src.entryCount;

    // Fetch most recent panoramic reading epigraph from map_reading_sessions
    let panoramicEpigraph = null;
    try {
      const prRow = await db.query(
        `SELECT record, updated_at FROM map_reading_sessions
         WHERE user_id=$1 AND record IS NOT NULL
         ORDER BY updated_at DESC LIMIT 1`,
        [req.userId]
      );
      if (prRow.rows.length) {
        const rec = prRow.rows[0].record;
        const readingDate = new Date(prRow.rows[0].updated_at).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
        const epigraphText = rec.archetypal_movement || rec.what_was_named || null;
        if (epigraphText) {
          panoramicEpigraph = { text: epigraphText, date: readingDate };
        }
      }
    } catch(e) { /* non-fatal — brief proceeds without epigraph */ }

    // Step 1 — Run Prompt One (pattern extraction) to get clinical analysis JSON
    const promptOne = `You are the analytical intelligence layer of Mandala — a Jungian depth psychology tool. Your task is not to converse or interpret. Your task is to extract precise clinical patterns from structured patient data and render them as JSON.

Analyze the following memoryRecords, symbol pressure index, figure appearances, individuation markers, and oracle questions left open.

Extract and return exactly:

1. Primary and secondary blockage type — choose from: repression, inflation, projection, dissociation.
   Evidence each with specific entry references (dates/entry types).

2. Individuation stage and completion status — choose from: persona_dissolution, shadow_encounter, anima_animus_integration, self_emergence.
   Name what specifically remains incomplete.

3. Next threshold — one precise sentence naming what the individuation process is currently requiring.

4. Symbol pressure index — top five symbols ranked by pressure. For each: first appearance context, most recent appearance context, delta between them, engagement_level, pressure_score.

5. Figure relationship matrix — every recurring figure mapped as: avoided, projected, or active_relationship.
   Movement across entries: static, developing, or regressing. Ego stance in one phrase.

6. Somatic thread — historical charge locations, current primary location.
   Integration gap assessment — low (<15), medium (15-30), or high (>30).
   Pre-calculated values: conceptual_articulation_score=${src.conceptualScore}, somatic_metabolization_score=${src.somaticMetabolizationScore}, gap=${src.integrationGap}.

7. Transcendent function status — tension_held, tension_collapsed, or tension_overwhelmed.
   Name specifically which questions are being genuinely carried and which have been prematurely resolved.

8. Analyst focus directive — three elements:
   - primary_blockage: one sentence naming the most significant place where psychic energy is currently dammed
   - immediate_threshold: one sentence naming the specific next movement the individuation process is requiring
   - entry_points: array of 2-3 high-pressure symbols or figures the analyst might use as entry points

Keep all string values compact — evidence fields: ≤15 words; appearance context fields: ≤10 words; ego_stance: ≤8 words. Arrays capped at 5 items max. This keeps output within token limits.

Return clean JSON only. No prose. No markdown fences. Use this exact structure:
{
  "primary_blockage_type": "",
  "secondary_blockage_type": "",
  "primary_blockage_evidence": "",
  "secondary_blockage_evidence": "",
  "individuation_stage": "",
  "individuation_incomplete_because": "",
  "next_threshold": "",
  "symbol_pressure_index": [
    { "symbol": "", "pressure_score": 0, "first_appearance": "", "most_recent_appearance": "", "delta": "", "engagement_level": "" }
  ],
  "figure_relationship_matrix": [
    { "figure": "", "relationship_state": "", "movement": "", "ego_stance": "", "first_appearance_date": "", "most_recent_date": "" }
  ],
  "somatic_thread": {
    "historical_charge_locations": [],
    "current_primary_location": "",
    "integration_gap": "",
    "integration_gap_value": ${src.integrationGap},
    "conceptual_articulation_score": ${src.conceptualScore},
    "somatic_metabolization_score": ${src.somaticMetabolizationScore}
  },
  "transcendent_function_status": "",
  "questions_genuinely_carried": [],
  "questions_prematurely_resolved": [],
  "analyst_focus_directive": {
    "primary_blockage": "",
    "immediate_threshold": "",
    "entry_points": []
  }
}

SOURCE DATA (${src.entryCount} entries over ${src.totalDays} days):

ALCHEMICAL SEQUENCE:
${src.alchemicalSequence}

MEMORY RECORDS:
${src.memoryRecords}

SYMBOL PRESSURE INDEX (pre-calculated):
${src.symbolPressures}

FIGURE APPEARANCES:
${src.figureMap}

OPEN QUESTIONS:
${src.openQuestions}`;

    const p1Res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-haiku-4-5', max_tokens: 2048, messages: [{ role: 'user', content: promptOne }] })
    });
    if (!p1Res.ok) throw new Error(`Pattern extraction API error: ${p1Res.status}`);
    const p1Data = await p1Res.json();
    const p1Raw = p1Data.content[0].text;
    // Strip markdown fences if present, then extract JSON object
    const p1Cleaned = p1Raw.trim().replace(/^```[a-z]*\n?/i, '').replace(/\n?```\s*$/,'').trim();
    const p1Match = p1Cleaned.match(/\{[\s\S]*\}/);
    if (!p1Match) throw new Error('Pattern extraction returned no JSON — raw: ' + p1Raw.slice(0, 200));
    let analysisJson;
    try {
      analysisJson = JSON.parse(p1Match[0]);
    } catch(parseErr) {
      throw new Error('Pattern extraction JSON parse failed: ' + parseErr.message + ' — raw (truncated): ' + p1Match[0].slice(0, 300));
    }

    // Store clinical analysis
    await db.query(
      `INSERT INTO clinical_analysis (patient_user_id, analysis_json, entry_count) VALUES ($1, $2, $3)`,
      [req.userId, JSON.stringify(analysisJson), entryCount]
    );

    // Step 2 — Run Prompt Two (prose rendering from JSON) → working brief + appendix
    const promptTwo = `You are generating a clinical brief for a Jungian analyst preparing for a fifty-minute session.

You are not the Oracle. You do not interpret beyond what the data holds. You write as one clinician communicating to another — with economy, precision, and genuine respect for the symbolic language.

The goal is not completeness. The goal is orientation. The brief should create a specific quality of attention in the analyst before they enter the room.

Two governing principles:
One — name what is actually there. If the data is ambiguous, say so.
Two — the analyst is the clinician. You are the pattern reader. Point to what the data shows. Trust their judgment with what comes next.

---

STRUCTURE: Two pages total. The first page does all the clinical work.

${panoramicEpigraph ? `Before PAGE ONE, render this section:

**PANORAMIC READING**
Render exactly this line, verbatim, as a blockquote:
> *"${panoramicEpigraph.text}"*

Then on the next line, render: *Pattern reading — ${panoramicEpigraph.date}*

Nothing else in this section. No commentary, no framing. The sentence speaks for itself.

---

` : ''}PAGE ONE — THE WORKING BRIEF

Render these sections in exact order. Use bold markdown headers exactly as written.

**ANALYST FOCUS DIRECTIVE**
Draw from analyst_focus_directive in the JSON.
Format: three sentences total — one for primary blockage, one for immediate threshold, one to introduce the entry points. Then the entry points as a simple bullet list (2–3 items, each named in 4–6 words). Nothing else. No warmup. No context. This is what the analyst reads in sixty seconds.

**THE ARC**
Three sentences only. Direction of movement, duration, where movement has currently stalled. The analyst does not need the full alchemical narrative — they need to know where the patient is now and which way they are facing.

**THE BLOCKAGE MAP**
One paragraph only. Name the primary blockage and evidence it with one specific entry reference. Name the secondary blockage in one sentence. Name what each protects against in one sentence. Done.

**INTEGRATION GAP**
One paragraph only. Draw from somatic_thread in the JSON. State the integration gap value and what it means clinically — body ahead of language, or language ahead of body. If gap > 30, state this is the most clinically significant finding in the record and name the specific inversion. This section is the single most actionable finding in the brief.

**TOP THREE SYMBOLS UNDER PRESSURE**
Render only the top three symbols from symbol_pressure_index by pressure_score. For each symbol: exactly four sentences — first appearance context, most recent appearance context, what has changed or conspicuously has not changed between them, current engagement level. Do not editorialize. Let the delta speak.

**THE OPEN QUESTIONS**
List questions_genuinely_carried from the JSON chronologically. No commentary, no framing sentence, no editorializing. Number them. They speak for themselves.

---

PAGE TWO — APPENDIX (for deeper reference if needed)

Render these sections with the header **APPENDIX** followed by each sub-section.

**APPENDIX**

**INDIVIDUATION STAGE**
Two sentences — where precisely within the stage, what remains incomplete. One sentence — the next threshold. Everything else the analyst will find themselves.

**FIGURE RELATIONSHIP MATRIX**
Render only figures with active clinical relevance — those whose relationship_state is active_relationship, projected, or avoided with movement not static. For each: one sentence naming the figure, their state, and the ego stance. For figures with static movement and no current clinical charge, omit entirely.

**BODY THREAD — FULL HISTORY**
Somatic charge locations in full, one sentence per location noting when it was active.

**TRANSCENDENT FUNCTION**
State the transcendent_function_status. List questions_genuinely_carried (already in Page One — do not repeat). List questions_prematurely_resolved: for each, one sentence naming what it was carrying before collapse.

**FULL OPEN QUESTIONS ARCHIVE**
All open questions from the full record. Chronological, unadorned.

---

SOURCE JSON:
${JSON.stringify(analysisJson, null, 2)}`;

    const p2Res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 4096, messages: [{ role: 'user', content: promptTwo }] })
    });
    if (!p2Res.ok) throw new Error(`Brief generation API error: ${p2Res.status}`);
    const p2Data = await p2Res.json();
    const briefText = p2Data.content[0].text;

    // Persist to archive
    const generatedBy = 'analyst';
    const saved = await db.query(
      `INSERT INTO clinical_briefs (patient_user_id, brief_text, entry_count, generated_by, analysis_json, from_date)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, generated_at`,
      [req.userId, briefText, entryCount, generatedBy, JSON.stringify(analysisJson), fromDate || null]
    );

    res.json({
      success: true,
      brief: briefText,
      analysis: analysisJson,
      briefId: saved.rows[0].id,
      entryCount,
      fromDate: fromDate || null,
      generatedAt: saved.rows[0].generated_at
    });

  } catch(e) {
    console.error('Clinical brief error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/clinical/briefs — list archived briefs for a patient ──────────────
// Accepts patient JWT or analyst JWT with ?as=<patientId>
app.get('/api/clinical/briefs', async (req, res) => {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const payload = jwt.verify(header.slice(7), JWT_SECRET);
    let targetUserId;
    if (payload.analystId) {
      const patientId = parseInt(req.query.as);
      if (!patientId) return res.status(400).json({ error: 'Analyst must supply ?as=<patientId>' });
      const linkRow = await db.query(
        `SELECT id FROM analyst_patient_links WHERE analyst_id=$1 AND patient_user_id=$2 AND status='active'`,
        [payload.analystId, patientId]
      );
      if (!linkRow.rows.length) return res.status(403).json({ error: 'No active link with this patient' });
      targetUserId = patientId;
    } else {
      targetUserId = payload.userId;
    }
    const r = await db.query(
      `SELECT id, entry_count, generated_by, generated_at, from_date
       FROM clinical_briefs WHERE patient_user_id=$1
       ORDER BY generated_at DESC LIMIT 20`,
      [targetUserId]
    );
    res.json({ briefs: r.rows });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/clinical/briefs/:id — fetch one archived brief ───────────────────
app.get('/api/clinical/briefs/:id', async (req, res) => {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const payload = jwt.verify(header.slice(7), JWT_SECRET);
    let targetUserId;
    if (payload.analystId) {
      const patientId = parseInt(req.query.as);
      if (!patientId) return res.status(400).json({ error: 'Analyst must supply ?as=<patientId>' });
      const linkRow = await db.query(
        `SELECT id FROM analyst_patient_links WHERE analyst_id=$1 AND patient_user_id=$2 AND status='active'`,
        [payload.analystId, patientId]
      );
      if (!linkRow.rows.length) return res.status(403).json({ error: 'No active link with this patient' });
      targetUserId = patientId;
    } else {
      targetUserId = payload.userId;
    }
    const r = await db.query(
      `SELECT id, brief_text, entry_count, generated_by, generated_at, analysis_json, from_date
       FROM clinical_briefs WHERE id=$1 AND patient_user_id=$2`,
      [req.params.id, targetUserId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Brief not found' });
    res.json({ brief: r.rows[0].brief_text, analysis: r.rows[0].analysis_json, ...r.rows[0] });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Analyst auth middleware ────────────────────────────────────────────────────
function analystAuthMiddleware(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const payload = jwt.verify(header.slice(7), JWT_SECRET);
    if (!payload.analystId) return res.status(403).json({ error: 'Not an analyst account' });
    req.analystId = payload.analystId;
    next();
  } catch { res.status(401).json({ error: 'Invalid token' }); }
}

// ── POST /api/analyst/register — create analyst account ───────────────────────
app.post('/api/analyst/register', async (req, res) => {
  const { email, password, name } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'email and password required' });
  try {
    const hash = await bcrypt.hash(password, 10);
    const r = await db.query(
      'INSERT INTO analyst_accounts (email, password_hash, name) VALUES ($1,$2,$3) RETURNING id, email, name',
      [email.toLowerCase().trim(), hash, name || null]
    );
    const token = jwt.sign({ analystId: r.rows[0].id }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, analyst: r.rows[0] });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'Email already registered' });
    console.error(e); res.status(500).json({ error: 'Server error' });
  }
});

// ── POST /api/analyst/login ────────────────────────────────────────────────────
app.post('/api/analyst/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'email and password required' });
  try {
    const r = await db.query('SELECT * FROM analyst_accounts WHERE email=$1', [email.toLowerCase().trim()]);
    if (!r.rows.length) return res.status(401).json({ error: 'Invalid credentials' });
    const ok = await bcrypt.compare(password, r.rows[0].password_hash);
    if (!ok) return res.status(401).json({ error: 'Invalid credentials' });
    const token = jwt.sign({ analystId: r.rows[0].id }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, analyst: { id: r.rows[0].id, email: r.rows[0].email, name: r.rows[0].name } });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── POST /api/analyst/invite — generate invite token for a patient email ───────
app.post('/api/analyst/invite', analystAuthMiddleware, async (req, res) => {
  const { patient_email } = req.body;
  if (!patient_email) return res.status(400).json({ error: 'patient_email required' });
  try {
    // Find patient user
    const uRow = await db.query('SELECT id FROM users WHERE email=$1', [patient_email.toLowerCase().trim()]);
    if (!uRow.rows.length) return res.status(404).json({ error: 'No Mandala account found for that email' });
    const patientId = uRow.rows[0].id;

    // Generate unique invite token
    const crypto = require('crypto');
    const token = crypto.randomBytes(24).toString('hex');

    const r = await db.query(
      `INSERT INTO analyst_patient_links (analyst_id, patient_user_id, invite_token, status)
       VALUES ($1, $2, $3, 'pending')
       ON CONFLICT (analyst_id, patient_user_id) DO UPDATE
         SET invite_token = $3, status = 'pending', updated_at = NOW()
       RETURNING id, invite_token`,
      [req.analystId, patientId, token]
    );
    res.json({ invite_token: r.rows[0].invite_token, link_id: r.rows[0].id });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── POST /api/patient/consent — patient accepts analyst link via token ─────────
app.post('/api/patient/consent', authMiddleware, async (req, res) => {
  const { invite_token } = req.body;
  if (!invite_token) return res.status(400).json({ error: 'invite_token required' });
  try {
    const r = await db.query(
      `UPDATE analyst_patient_links
       SET status = 'active', patient_consented_at = NOW(), updated_at = NOW()
       WHERE invite_token = $1 AND patient_user_id = $2 AND status = 'pending'
       RETURNING id`,
      [invite_token, req.userId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Invalid or already used token' });

    // Set consent flag on user
    await db.query('UPDATE users SET analyst_consent = TRUE WHERE id = $1', [req.userId]);
    res.json({ success: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── POST /api/patient/revoke — patient revokes analyst access ─────────────────
app.post('/api/patient/revoke', authMiddleware, async (req, res) => {
  const { link_id } = req.body;
  if (!link_id) return res.status(400).json({ error: 'link_id required' });
  try {
    await db.query(
      `UPDATE analyst_patient_links SET status = 'revoked', updated_at = NOW()
       WHERE id = $1 AND patient_user_id = $2`,
      [link_id, req.userId]
    );
    // Check if any active links remain; if not, clear consent flag
    const active = await db.query(
      `SELECT id FROM analyst_patient_links WHERE patient_user_id=$1 AND status='active'`,
      [req.userId]
    );
    if (!active.rows.length) {
      await db.query('UPDATE users SET analyst_consent = FALSE WHERE id = $1', [req.userId]);
    }
    res.json({ success: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── GET /api/patient/links — patient sees their analyst connections ────────────
app.get('/api/patient/links', authMiddleware, async (req, res) => {
  try {
    const r = await db.query(
      `SELECT apl.id, apl.status, apl.patient_consented_at, aa.name AS analyst_name, aa.email AS analyst_email
       FROM analyst_patient_links apl
       JOIN analyst_accounts aa ON aa.id = apl.analyst_id
       WHERE apl.patient_user_id = $1 AND apl.status != 'revoked'
       ORDER BY apl.created_at DESC`,
      [req.userId]
    );
    res.json({ links: r.rows });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── GET /api/analyst/patients — analyst sees their linked patients ─────────────
app.get('/api/analyst/patients', analystAuthMiddleware, async (req, res) => {
  try {
    const r = await db.query(
      `SELECT apl.id AS link_id, apl.status, apl.patient_consented_at,
              u.email AS patient_email, u.id AS patient_id
       FROM analyst_patient_links apl
       JOIN users u ON u.id = apl.patient_user_id
       WHERE apl.analyst_id = $1 AND apl.status = 'active'
       ORDER BY apl.patient_consented_at DESC`,
      [req.analystId]
    );
    res.json({ patients: r.rows });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── GET /api/analyst/brief/:patientId — analyst pulls clinical brief for active patient ──
app.get('/api/analyst/brief/:patientId', analystAuthMiddleware, async (req, res) => {
  const patientId = parseInt(req.params.patientId);
  try {
    // Verify active link
    const linkRow = await db.query(
      `SELECT id FROM analyst_patient_links
       WHERE analyst_id=$1 AND patient_user_id=$2 AND status='active'`,
      [req.analystId, patientId]
    );
    if (!linkRow.rows.length) return res.status(403).json({ error: 'No active link with this patient' });

    // Forward to the same clinical brief logic, impersonating the patient user
    req.userId = patientId;
    // Reuse clinical brief generation by redirecting internally
    res.redirect(307, `/api/clinical/brief`);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── POST /api/analyst/note — analyst leaves a note for the Oracle ──────────────
app.post('/api/analyst/note', analystAuthMiddleware, async (req, res) => {
  const { patient_id, note } = req.body;
  if (!patient_id || !note) return res.status(400).json({ error: 'patient_id and note required' });
  try {
    const r = await db.query(
      `UPDATE analyst_patient_links
       SET analyst_note = $1, analyst_note_consumed = FALSE, updated_at = NOW()
       WHERE analyst_id = $2 AND patient_user_id = $3 AND status = 'active'
       RETURNING id`,
      [note.trim(), req.analystId, patient_id]
    );
    if (!r.rows.length) return res.status(403).json({ error: 'No active link with this patient' });
    res.json({ success: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); }
});

// ── Start ──────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
initDB().then(() => {
  app.listen(PORT, () => console.log('Mandala Cloud running on port ' + PORT));
}).catch(e => { console.error('DB init failed:', e); process.exit(1); });
