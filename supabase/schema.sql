-- ============================================================================
-- 澎湖活地名 VGI 調查系統 — 正式上線版 Supabase (PostgreSQL) 資料庫與嚴格 RLS 結構 (V1.0)
-- 適用部署模式：GitHub Pages 靜態前端 + Supabase 免費雲端資料庫＋認證（免維護後端主機）
-- 執行順序：
--   1. 於 Supabase SQL Editor 完整執行本檔案（schema.sql）
--   2. 接著執行 seed_nsa_139.sql 匯入澎湖國家風景區管理處 139 處景點基準資料與系統文案
--   3. 於 Supabase Authentication 建立研究管理員帳號（勾選 Auto Confirm User），再執行：
--      INSERT INTO public.vgi_admins (user_id, label)
--      SELECT id, '研究管理員' FROM auth.users WHERE email = '你的管理員信箱'
--      ON CONFLICT (user_id) DO NOTHING;
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. 公開已核准空間點位表（嚴禁存放個資、聯絡資訊或工作階段編號）
CREATE TABLE IF NOT EXISTS public.vgi_places (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('approved', 'rejected')),
  township TEXT NOT NULL,
  lat DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN 23.05 AND 23.95),
  lon DOUBLE PRECISION NOT NULL CHECK (lon BETWEEN 119.15 AND 119.90),
  payload JSONB NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_vgi_places_status ON public.vgi_places (status);
CREATE INDEX IF NOT EXISTS idx_vgi_places_township ON public.vgi_places (township);

-- 2. 管理端專用內部關聯資訊表（完全隔絕匿名讀取）
CREATE TABLE IF NOT EXISTS public.vgi_places_internal (
  place_id TEXT PRIMARY KEY REFERENCES public.vgi_places(id) ON DELETE CASCADE,
  internal_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TEXT NOT NULL
);

-- 3. 受訪者填答、問卷與完訪註記待審佇列表（公開用戶端完全無法 SELECT / UPDATE / DELETE）
CREATE TABLE IF NOT EXISTS public.vgi_submissions (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('place', 'alias', 'cognition', 'note', 'survey', 'checkout')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'recorded')),
  session_id TEXT NOT NULL,
  place_id TEXT,
  profile_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  data_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  final_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
  confirmed_at TEXT NOT NULL DEFAULT '',
  checkout_json JSONB,
  admin_remark TEXT NOT NULL DEFAULT '',
  review_note TEXT NOT NULL DEFAULT '',
  reviewed_at TEXT NOT NULL DEFAULT '',
  edit_token_hash TEXT NOT NULL DEFAULT '',
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

ALTER TABLE public.vgi_submissions
  ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_vgi_subs_status ON public.vgi_submissions (status);
CREATE INDEX IF NOT EXISTS idx_vgi_subs_session ON public.vgi_submissions (session_id);
CREATE INDEX IF NOT EXISTS idx_vgi_subs_type ON public.vgi_submissions (type);
CREATE INDEX IF NOT EXISTS idx_vgi_subs_user_id ON public.vgi_submissions (user_id);

-- 3b. 一般參與者帳號資料表（保存自訂使用者名稱與個人問卷記憶，僅本人與授權管理員可讀）
CREATE TABLE IF NOT EXISTS public.vgi_profiles (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL DEFAULT '',
  survey_profile JSONB NOT NULL DEFAULT '{}'::jsonb,
  survey_completed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 4. 系統文案與研究參數設定表
CREATE TABLE IF NOT EXISTS public.vgi_site_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  config_json JSONB NOT NULL,
  updated_at TEXT NOT NULL
);

-- 5. 研究管理員授權名單表（必須對應 Supabase Auth authenticated user_id）
CREATE TABLE IF NOT EXISTS public.vgi_admins (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT '研究管理員',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. 匿名寫入速率限制視窗表
CREATE TABLE IF NOT EXISTS public.vgi_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  hit_count INTEGER NOT NULL DEFAULT 0,
  window_start TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- UTC+8 時間與安全輔助函式
-- ============================================================================
CREATE OR REPLACE FUNCTION public.vgi_utc8_now()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = public
AS $$
  SELECT TO_CHAR(NOW() AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD"T"HH24:MI:SS"+08:00"');
$$;

CREATE OR REPLACE FUNCTION public.is_vgi_admin()
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.vgi_admins WHERE user_id = auth.uid()
  );
$$;

CREATE OR REPLACE FUNCTION public.check_vgi_admin()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RETURN jsonb_build_object(
    'ok', public.is_vgi_admin(),
    'uid', auth.uid()
  );
END;
$$;

-- ============================================================================
-- 全面啟用 Row-Level Security (RLS)：公開瀏覽零個資曝險
-- ============================================================================
ALTER TABLE public.vgi_places ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vgi_places_internal ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vgi_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vgi_site_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vgi_admins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vgi_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vgi_profiles ENABLE ROW LEVEL SECURITY;

-- 公開空間點位：訪客僅可檢視已核准點位；僅白名單管理員可寫入
DROP POLICY IF EXISTS "Public read approved places" ON public.vgi_places;
CREATE POLICY "Public read approved places"
  ON public.vgi_places FOR SELECT
  TO anon, authenticated
  USING (status = 'approved');

DROP POLICY IF EXISTS "Admin manage places" ON public.vgi_places;
CREATE POLICY "Admin manage places"
  ON public.vgi_places FOR ALL
  TO authenticated
  USING (public.is_vgi_admin())
  WITH CHECK (public.is_vgi_admin());

-- 內部關聯資訊：僅白名單管理員可存取
DROP POLICY IF EXISTS "Admin manage places_internal" ON public.vgi_places_internal;
CREATE POLICY "Admin manage places_internal"
  ON public.vgi_places_internal FOR ALL
  TO authenticated
  USING (public.is_vgi_admin())
  WITH CHECK (public.is_vgi_admin());

-- 受訪者問卷、個資、電子信箱與待審提交：匿名與未授權用戶完全無法讀寫（強制經安全 RPC 寫入）
DROP POLICY IF EXISTS "Admin manage submissions" ON public.vgi_submissions;
CREATE POLICY "Admin manage submissions"
  ON public.vgi_submissions FOR ALL
  TO authenticated
  USING (public.is_vgi_admin())
  WITH CHECK (public.is_vgi_admin());

-- 系統文案：公開可讀，僅白名單管理員可更新
DROP POLICY IF EXISTS "Public read site config" ON public.vgi_site_config;
CREATE POLICY "Public read site config"
  ON public.vgi_site_config FOR SELECT
  TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "Admin manage site config" ON public.vgi_site_config;
CREATE POLICY "Admin manage site config"
  ON public.vgi_site_config FOR ALL
  TO authenticated
  USING (public.is_vgi_admin())
  WITH CHECK (public.is_vgi_admin());

-- 管理員名單：僅能查詢自身身分是否存在
DROP POLICY IF EXISTS "Read own admin status" ON public.vgi_admins;
CREATE POLICY "Read own admin status"
  ON public.vgi_admins FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

-- 參與者個人檔案：僅限帳號本人讀寫、授權管理員可查閱
DROP POLICY IF EXISTS "User manage own profile" ON public.vgi_profiles;
CREATE POLICY "User manage own profile"
  ON public.vgi_profiles FOR ALL
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Admin read all profiles" ON public.vgi_profiles;
CREATE POLICY "Admin read all profiles"
  ON public.vgi_profiles FOR SELECT
  TO authenticated
  USING (public.is_vgi_admin());

-- ============================================================================
-- 受控安全公開寫入 RPC（內建澎湖範圍校驗、誘捕檢查、工作階段速率限制與 editToken 防竄改）
-- ============================================================================
CREATE OR REPLACE FUNCTION public.vgi_check_rate_limit(
  p_key TEXT,
  p_max INT DEFAULT 45,
  p_window_sec INT DEFAULT 600
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_rec public.vgi_rate_limits%ROWTYPE;
BEGIN
  DELETE FROM public.vgi_rate_limits WHERE window_start < v_now - INTERVAL '1 hour';
  SELECT * INTO v_rec FROM public.vgi_rate_limits WHERE bucket_key = p_key FOR UPDATE;
  IF NOT FOUND OR v_rec.window_start < v_now - make_interval(secs => p_window_sec) THEN
    INSERT INTO public.vgi_rate_limits (bucket_key, hit_count, window_start)
    VALUES (p_key, 1, v_now)
    ON CONFLICT (bucket_key) DO UPDATE SET hit_count = 1, window_start = v_now;
  ELSE
    IF v_rec.hit_count >= p_max THEN
      RAISE EXCEPTION 'Rate limit exceeded';
    END IF;
    UPDATE public.vgi_rate_limits SET hit_count = v_rec.hit_count + 1 WHERE bucket_key = p_key;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.submit_vgi_survey(
  p_session_id TEXT,
  p_profile JSONB,
  p_honeypot TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sid TEXT := LEFT(TRIM(COALESCE(p_session_id, '')), 80);
  v_now TEXT := public.vgi_utc8_now();
  v_uid UUID := auth.uid();
  v_survey_id TEXT;
BEGIN
  IF LENGTH(TRIM(COALESCE(p_honeypot, ''))) > 0 THEN
    RAISE EXCEPTION 'Invalid submission';
  END IF;
  IF v_sid !~ '^[a-zA-Z0-9_-]{8,80}$' THEN
    RAISE EXCEPTION 'Invalid sessionId';
  END IF;
  PERFORM public.vgi_check_rate_limit('survey:' || v_sid, 20, 600);

  v_survey_id := 'survey-' || v_sid;
  INSERT INTO public.vgi_submissions (
    id, type, status, session_id, place_id, profile_json, data_json,
    final_confirmed, confirmed_at, checkout_json, admin_remark, user_id, created_at, updated_at
  ) VALUES (
    v_survey_id, 'survey', 'recorded', v_sid, NULL,
    COALESCE(p_profile, '{}'::jsonb), '{"questionnaireCompleted":true}'::jsonb,
    FALSE, '', NULL, '未點選完成送出（前台填答已進入後台待審核佇列）', v_uid, v_now, v_now
  )
  ON CONFLICT (id) DO UPDATE SET
    profile_json = EXCLUDED.profile_json,
    data_json = EXCLUDED.data_json,
    user_id = COALESCE(public.vgi_submissions.user_id, v_uid),
    updated_at = v_now;

  IF v_uid IS NOT NULL THEN
    INSERT INTO public.vgi_profiles (user_id, display_name, survey_profile, survey_completed, created_at, updated_at)
    VALUES (v_uid, '', COALESCE(p_profile, '{}'::jsonb), TRUE, v_now, v_now)
    ON CONFLICT (user_id) DO UPDATE SET
      survey_profile = EXCLUDED.survey_profile,
      survey_completed = TRUE,
      updated_at = v_now;
  END IF;

  RETURN jsonb_build_object('ok', true, 'id', v_survey_id, 'updatedAt', v_now);
END;
$$;

CREATE OR REPLACE FUNCTION public.submit_vgi_entry(
  p_sub_id TEXT DEFAULT NULL,
  p_edit_token TEXT DEFAULT NULL,
  p_type TEXT DEFAULT 'cognition',
  p_place_id TEXT DEFAULT NULL,
  p_session_id TEXT DEFAULT '',
  p_profile JSONB DEFAULT '{}'::jsonb,
  p_data JSONB DEFAULT '{}'::jsonb,
  p_honeypot TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_now TEXT := public.vgi_utc8_now();
  v_sid TEXT := LEFT(TRIM(COALESCE(p_session_id, '')), 80);
  v_uid UUID := auth.uid();
  v_id TEXT;
  v_token TEXT;
  v_hash TEXT;
  v_place_id TEXT := LEFT(TRIM(COALESCE(p_place_id, '')), 80);
  v_lat DOUBLE PRECISION;
  v_lon DOUBLE PRECISION;
  v_existing public.vgi_submissions%ROWTYPE;
  v_new_data JSONB;
  v_lv TEXT;
  v_name TEXT;
  v_note TEXT;
  v_usage TEXT;
  v_desc TEXT;
  v_disp_name TEXT := '';
  v_show_contrib BOOLEAN := FALSE;
  v_allowed BOOLEAN := FALSE;
BEGIN
  IF LENGTH(TRIM(COALESCE(p_honeypot, ''))) > 0 THEN
    RAISE EXCEPTION 'Invalid submission';
  END IF;

  IF COALESCE(TRIM(p_sub_id), '') <> '' THEN
    SELECT * INTO v_existing FROM public.vgi_submissions WHERE id = TRIM(p_sub_id);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Submission not found';
    END IF;
    IF v_existing.status <> 'pending' THEN
      RAISE EXCEPTION 'Submission already reviewed';
    END IF;
    v_hash := ENCODE(digest(COALESCE(p_edit_token, ''), 'sha256'), 'hex');
    v_allowed := (COALESCE(p_edit_token, '') <> '' AND v_hash = v_existing.edit_token_hash)
              OR (v_uid IS NOT NULL AND v_existing.user_id = v_uid);
    IF NOT v_allowed THEN
      RAISE EXCEPTION 'Unauthorized edit token';
    END IF;
    PERFORM public.vgi_check_rate_limit('edit:' || COALESCE(v_uid::text, v_existing.session_id), 60, 600);

    IF v_existing.type = 'cognition' THEN
      v_lv := COALESCE(NULLIF(p_data->>'level', ''), NULLIF(p_data->>'cognition', ''), v_existing.data_json->>'level');
      IF v_lv NOT IN ('active', 'passive', 'unknown') THEN
        RAISE EXCEPTION 'Invalid cognition level';
      END IF;
      v_new_data := v_existing.data_json || jsonb_build_object(
        'level', v_lv,
        'cognition', v_lv,
        'note', LEFT(COALESCE(p_data->>'note', v_existing.data_json->>'note', ''), 500)
      );
    ELSIF v_existing.type = 'alias' THEN
      v_name := LEFT(TRIM(COALESCE(p_data->>'name', p_data->>'aliasName', v_existing.data_json->>'name', '')), 80);
      IF LENGTH(v_name) = 0 THEN
        RAISE EXCEPTION 'Missing alias name';
      END IF;
      v_usage := COALESCE(NULLIF(p_data->>'usage', ''), v_existing.data_json->>'usage', 'active');
      IF v_usage NOT IN ('active', 'passive') THEN
        v_usage := 'active';
      END IF;
      v_new_data := v_existing.data_json || jsonb_build_object(
        'name', v_name,
        'aliasName', v_name,
        'kind', LEFT(TRIM(COALESCE(p_data->>'kind', v_existing.data_json->>'kind', '地方俗稱')), 24),
        'usage', v_usage,
        'cognition', COALESCE(NULLIF(p_data->>'cognition', ''), v_usage),
        'note', LEFT(COALESCE(p_data->>'note', v_existing.data_json->>'note', ''), 400)
      );
    ELSIF v_existing.type = 'note' THEN
      v_note := LEFT(TRIM(COALESCE(p_data->>'note', v_existing.data_json->>'note', '')), 1000);
      IF LENGTH(v_note) = 0 THEN
        RAISE EXCEPTION 'Missing note content';
      END IF;
      v_new_data := v_existing.data_json || jsonb_build_object(
        'kind', '田野備註',
        'note', v_note
      );
    ELSIF v_existing.type = 'place' THEN
      v_name := LEFT(TRIM(COALESCE(p_data->>'name', p_data->>'mainName', v_existing.data_json->>'name', '')), 100);
      IF LENGTH(v_name) = 0 THEN
        RAISE EXCEPTION 'Missing place name';
      END IF;
      v_lat := NULLIF(TRIM(COALESCE(p_data->>'lat', v_existing.data_json->>'lat', '')), '')::DOUBLE PRECISION;
      v_lon := NULLIF(TRIM(COALESCE(p_data->>'lon', v_existing.data_json->>'lon', '')), '')::DOUBLE PRECISION;
      IF v_lat IS NULL OR v_lon IS NULL OR v_lat < 23.05 OR v_lat > 23.95 OR v_lon < 119.15 OR v_lon > 119.90 THEN
        RAISE EXCEPTION 'Coordinates outside Penghu research bounds';
      END IF;
      v_usage := COALESCE(NULLIF(p_data->>'usage', ''), v_existing.data_json->>'usage', 'active');
      IF v_usage NOT IN ('active', 'passive') THEN
        v_usage := 'active';
      END IF;
      v_lv := COALESCE(NULLIF(p_data->>'cognition', ''), v_existing.data_json->>'cognition', v_usage);
      IF v_lv NOT IN ('active', 'passive', 'unknown') THEN
        v_lv := v_usage;
      END IF;
      v_desc := LEFT(COALESCE(p_data->>'desc', p_data->>'intro', v_existing.data_json->>'desc', ''), 1200);
      IF v_uid IS NOT NULL THEN
        SELECT display_name INTO v_disp_name FROM public.vgi_profiles WHERE user_id = v_uid;
      END IF;
      v_disp_name := LEFT(TRIM(COALESCE(NULLIF(v_disp_name, ''), p_data->>'contributorName', v_existing.data_json->>'contributorName', '')), 32);
      IF (v_uid IS NOT NULL OR v_existing.user_id IS NOT NULL) AND (p_data ? 'showContributor') THEN
        v_show_contrib := CASE WHEN p_data->>'showContributor' = 'true' THEN TRUE ELSE FALSE END;
      ELSE
        v_show_contrib := CASE WHEN v_existing.data_json->>'showContributor' = 'true' THEN TRUE ELSE FALSE END;
      END IF;
      v_new_data := v_existing.data_json || jsonb_build_object(
        'name', v_name,
        'mainName', LEFT(TRIM(COALESCE(p_data->>'mainName', v_existing.data_json->>'mainName', v_name)), 100),
        'parenAliases', COALESCE(p_data->'parenAliases', v_existing.data_json->'parenAliases', '[]'::jsonb),
        'extraAliases', COALESCE(p_data->'extraAliases', v_existing.data_json->'extraAliases', '[]'::jsonb),
        'aliases', COALESCE(p_data->'aliases', v_existing.data_json->'aliases', '[]'::jsonb),
        'township', LEFT(TRIM(COALESCE(p_data->>'township', v_existing.data_json->>'township', '馬公市')), 32),
        'category', LEFT(TRIM(COALESCE(p_data->>'category', v_existing.data_json->>'category', '其他地景或地標')), 40),
        'system', '群眾外包新增點位',
        'lat', ROUND(v_lat::numeric, 6),
        'lon', ROUND(v_lon::numeric, 6),
        'desc', v_desc,
        'intro', v_desc,
        'usage', v_usage,
        'cognition', v_lv,
        'contributorName', v_disp_name,
        'showContributor', v_show_contrib
      );
    ELSE
      RAISE EXCEPTION 'Unsupported edit type';
    END IF;

    UPDATE public.vgi_submissions
    SET data_json = v_new_data, final_confirmed = FALSE,
        admin_remark = '未點選完成送出（前台填答已進入後台待審核佇列）', updated_at = v_now
    WHERE id = v_existing.id;

    RETURN jsonb_build_object('ok', true, 'id', v_existing.id, 'data', v_new_data, 'updatedAt', v_now);
  END IF;

  IF v_sid !~ '^[a-zA-Z0-9_-]{8,80}$' THEN
    RAISE EXCEPTION 'Invalid sessionId';
  END IF;
  IF p_type NOT IN ('place', 'alias', 'cognition', 'note') THEN
    RAISE EXCEPTION 'Unsupported submission type';
  END IF;
  PERFORM public.vgi_check_rate_limit('submit:' || COALESCE(v_uid::text, v_sid), 45, 600);

  IF p_type = 'place' THEN
    IF LENGTH(TRIM(COALESCE(p_data->>'name', ''))) = 0 THEN
      RAISE EXCEPTION 'Missing place name';
    END IF;
    v_lat := (p_data->>'lat')::DOUBLE PRECISION;
    v_lon := (p_data->>'lon')::DOUBLE PRECISION;
    IF v_lat IS NULL OR v_lon IS NULL OR v_lat < 23.05 OR v_lat > 23.95 OR v_lon < 119.15 OR v_lon > 119.90 THEN
      RAISE EXCEPTION 'Coordinates outside Penghu research bounds';
    END IF;
    IF v_uid IS NOT NULL THEN
      SELECT display_name INTO v_disp_name FROM public.vgi_profiles WHERE user_id = v_uid;
    END IF;
    v_disp_name := LEFT(TRIM(COALESCE(NULLIF(v_disp_name, ''), p_data->>'contributorName', '')), 32);
    v_show_contrib := CASE
      WHEN v_uid IS NOT NULL AND p_data->>'showContributor' = 'true' THEN TRUE
      ELSE FALSE
    END;
  ELSE
    IF NOT EXISTS (SELECT 1 FROM public.vgi_places WHERE id = v_place_id AND status = 'approved') THEN
      RAISE EXCEPTION 'Target place not found';
    END IF;
    IF p_type = 'cognition' THEN
      v_lv := COALESCE(NULLIF(p_data->>'level', ''), p_data->>'cognition', '');
      IF v_lv NOT IN ('active', 'passive', 'unknown') THEN
        RAISE EXCEPTION 'Invalid cognition level';
      END IF;
    END IF;
  END IF;

  v_id := 'sub-' || ENCODE(gen_random_bytes(8), 'hex');
  IF p_type = 'place' THEN
    v_place_id := 'crowd-' || v_id;
  END IF;
  v_token := ENCODE(gen_random_bytes(16), 'hex');
  v_hash := ENCODE(digest(v_token, 'sha256'), 'hex');

  INSERT INTO public.vgi_submissions (
    id, type, status, session_id, place_id, profile_json, data_json,
    final_confirmed, confirmed_at, checkout_json, admin_remark,
    edit_token_hash, user_id, created_at, updated_at
  ) VALUES (
    v_id, p_type, 'pending', v_sid, v_place_id,
    COALESCE(p_profile, '{}'::jsonb),
    CASE
      WHEN p_type = 'place' THEN COALESCE(p_data, '{}'::jsonb) || jsonb_build_object(
        'system', '群眾外包新增點位',
        'contributorName', v_disp_name,
        'showContributor', v_show_contrib
      )
      ELSE COALESCE(p_data, '{}'::jsonb)
    END,
    FALSE, '', NULL, '未點選完成送出（前台填答已進入後台待審核佇列）',
    v_hash, v_uid, v_now, v_now
  );

  RETURN jsonb_build_object(
    'ok', true,
    'id', v_id,
    'placeId', v_place_id,
    'status', 'pending',
    'createdAt', v_now,
    'updatedAt', v_now,
    'editToken', v_token
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.submit_vgi_checkout(
  p_session_id TEXT,
  p_profile JSONB DEFAULT '{}'::jsonb,
  p_total_count INT DEFAULT 0,
  p_breakdown JSONB DEFAULT '{}'::jsonb,
  p_leave_contact BOOLEAN DEFAULT FALSE,
  p_contact_name TEXT DEFAULT '',
  p_email TEXT DEFAULT '',
  p_opinion TEXT DEFAULT '',
  p_honeypot TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sid TEXT := LEFT(TRIM(COALESCE(p_session_id, '')), 80);
  v_now TEXT := public.vgi_utc8_now();
  v_uid UUID := auth.uid();
  v_cid TEXT;
  v_name TEXT := CASE WHEN p_leave_contact THEN LEFT(TRIM(COALESCE(p_contact_name, '')), 80) ELSE '' END;
  v_mail TEXT := CASE WHEN p_leave_contact THEN LEFT(TRIM(COALESCE(p_email, '')), 120) ELSE '' END;
  v_opin TEXT := CASE WHEN p_leave_contact THEN LEFT(TRIM(COALESCE(p_opinion, '')), 1200) ELSE '' END;
  v_meta JSONB;
  v_remark TEXT;
BEGIN
  IF LENGTH(TRIM(COALESCE(p_honeypot, ''))) > 0 THEN
    RAISE EXCEPTION 'Invalid submission';
  END IF;
  IF v_sid !~ '^[a-zA-Z0-9_-]{8,80}$' THEN
    RAISE EXCEPTION 'Invalid sessionId';
  END IF;
  IF v_mail <> '' AND v_mail !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' THEN
    RAISE EXCEPTION 'Invalid email format';
  END IF;
  PERFORM public.vgi_check_rate_limit('checkout:' || v_sid, 20, 600);

  v_cid := 'checkout-' || v_sid;
  v_meta := jsonb_build_object(
    'confirmedAt', v_now,
    'totalCount', COALESCE(p_total_count, 0),
    'leaveContact', COALESCE(p_leave_contact, FALSE),
    'contactName', v_name,
    'email', v_mail,
    'opinion', v_opin
  );
  v_remark := CASE
    WHEN (v_name <> '' OR v_mail <> '' OR v_opin <> '') THEN '使用者已點選完成送出（最終確認完訪（含聯絡或意見回饋））'
    ELSE '使用者已點選完成送出（最終確認完訪）'
  END;

  INSERT INTO public.vgi_submissions (
    id, type, status, session_id, place_id, profile_json, data_json,
    final_confirmed, confirmed_at, checkout_json, admin_remark, user_id, created_at, updated_at
  ) VALUES (
    v_cid, 'checkout', 'recorded', v_sid, NULL,
    COALESCE(p_profile, '{}'::jsonb),
    jsonb_build_object(
      'totalCount', COALESCE(p_total_count, 0),
      'breakdown', COALESCE(p_breakdown, '{}'::jsonb),
      'leaveContact', COALESCE(p_leave_contact, FALSE),
      'contactName', v_name,
      'email', v_mail,
      'opinion', v_opin
    ),
    TRUE, v_now, v_meta, v_remark, v_uid, v_now, v_now
  )
  ON CONFLICT (id) DO UPDATE SET
    profile_json = EXCLUDED.profile_json,
    data_json = EXCLUDED.data_json,
    final_confirmed = TRUE,
    confirmed_at = v_now,
    checkout_json = v_meta,
    admin_remark = v_remark,
    user_id = COALESCE(public.vgi_submissions.user_id, v_uid),
    updated_at = v_now;

  UPDATE public.vgi_submissions
  SET final_confirmed = TRUE, confirmed_at = v_now, checkout_json = v_meta, admin_remark = v_remark,
      user_id = COALESCE(user_id, v_uid)
  WHERE session_id = v_sid AND id <> v_cid;

  RETURN jsonb_build_object('ok', true, 'id', v_cid, 'confirmedAt', v_now);
END;
$$;

-- ============================================================================
-- V1.1.0 參與者帳號檔案、個人點位追蹤與管理者公開匿名全域控制 RPC
-- ============================================================================
CREATE OR REPLACE FUNCTION public.upsert_vgi_profile(
  p_display_name TEXT DEFAULT NULL,
  p_survey_profile JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_now TEXT := public.vgi_utc8_now();
  v_existing public.vgi_profiles%ROWTYPE;
  v_name TEXT;
  v_surv JSONB;
  v_surv_done BOOLEAN;
  v_mode TEXT;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  SELECT * INTO v_existing FROM public.vgi_profiles WHERE user_id = v_uid;

  IF p_display_name IS NOT NULL THEN
    v_name := LEFT(TRIM(p_display_name), 32);
  ELSE
    v_name := COALESCE(v_existing.display_name, '');
  END IF;

  IF p_survey_profile IS NOT NULL THEN
    v_surv := p_survey_profile;
    v_surv_done := COALESCE(v_surv->>'role', '') <> '';
  ELSE
    v_surv := COALESCE(v_existing.survey_profile, '{}'::jsonb);
    v_surv_done := COALESCE(v_existing.survey_completed, FALSE);
  END IF;

  INSERT INTO public.vgi_profiles (
    user_id, display_name, survey_profile, survey_completed, created_at, updated_at
  ) VALUES (
    v_uid, v_name, v_surv, v_surv_done, COALESCE(v_existing.created_at, v_now), v_now
  )
  ON CONFLICT (user_id) DO UPDATE SET
    display_name = v_name,
    survey_profile = v_surv,
    survey_completed = v_surv_done,
    updated_at = v_now;

  IF p_display_name IS NOT NULL THEN
    UPDATE public.vgi_submissions
    SET data_json = data_json || jsonb_build_object('contributorName', v_name),
        updated_at = v_now
    WHERE user_id = v_uid AND type = 'place' AND status = 'pending';

    v_mode := COALESCE(
      (SELECT config_json->>'publicContributorDisplayMode' FROM public.vgi_site_config WHERE id = 1),
      'user_choice'
    );

    UPDATE public.vgi_places_internal
    SET internal_json = internal_json || jsonb_build_object('contributorName', v_name),
        updated_at = v_now
    WHERE internal_json->>'contributorUserId' = v_uid::text;

    UPDATE public.vgi_places p
    SET payload = p.payload || jsonb_build_object(
          'publicContributorName',
          CASE
            WHEN v_mode = 'all_anonymous' THEN ''
            WHEN v_mode = 'all_named' THEN v_name
            WHEN i.internal_json->>'showContributor' = 'true' THEN v_name
            ELSE ''
          END
        ),
        updated_at = v_now
    FROM public.vgi_places_internal i
    WHERE p.id = i.place_id
      AND i.internal_json->>'contributorUserId' = v_uid::text;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'userId', v_uid,
    'displayName', v_name,
    'surveyProfile', v_surv,
    'surveyCompleted', v_surv_done,
    'updatedAt', v_now
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.get_my_vgi_account()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_prof public.vgi_profiles%ROWTYPE;
  v_subs JSONB;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  SELECT * INTO v_prof FROM public.vgi_profiles WHERE user_id = v_uid;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', s.id,
        'type', s.type,
        'status', s.status,
        'placeId', s.place_id,
        'data', s.data_json,
        'finalConfirmed', s.final_confirmed,
        'reviewNote', s.review_note,
        'reviewedAt', s.reviewed_at,
        'createdAt', s.created_at,
        'updatedAt', s.updated_at
      )
      ORDER BY s.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_subs
  FROM (
    SELECT id, type, status, place_id, data_json, final_confirmed, review_note, reviewed_at, created_at, updated_at
    FROM public.vgi_submissions
    WHERE user_id = v_uid AND type IN ('place', 'alias', 'note', 'cognition')
    ORDER BY created_at DESC
    LIMIT 200
  ) s;

  RETURN jsonb_build_object(
    'ok', true,
    'userId', v_uid,
    'profile', jsonb_build_object(
      'displayName', COALESCE(v_prof.display_name, ''),
      'surveyProfile', COALESCE(v_prof.survey_profile, '{}'::jsonb),
      'surveyCompleted', COALESCE(v_prof.survey_completed, FALSE),
      'updatedAt', COALESCE(v_prof.updated_at, '')
    ),
    'submissions', v_subs
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_session_submissions(p_session_id TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_sid TEXT := LEFT(TRIM(COALESCE(p_session_id, '')), 80);
  v_now TEXT := public.vgi_utc8_now();
  v_disp TEXT := '';
  v_cnt INT := 0;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;
  IF v_sid !~ '^[a-zA-Z0-9_-]{8,80}$' THEN
    RAISE EXCEPTION 'Invalid sessionId';
  END IF;

  SELECT COALESCE(display_name, '') INTO v_disp FROM public.vgi_profiles WHERE user_id = v_uid;

  UPDATE public.vgi_submissions
  SET user_id = v_uid,
      data_json = CASE
        WHEN type = 'place' AND status = 'pending' AND v_disp <> ''
          THEN data_json || jsonb_build_object('contributorName', v_disp)
        ELSE data_json
      END,
      updated_at = v_now
  WHERE session_id = v_sid AND user_id IS NULL;

  GET DIAGNOSTICS v_cnt = ROW_COUNT;
  RETURN jsonb_build_object('ok', true, 'claimed', v_cnt);
END;
$$;

CREATE OR REPLACE FUNCTION public.apply_contributor_display_mode(p_mode TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_now TEXT := public.vgi_utc8_now();
  v_mode TEXT := TRIM(COALESCE(p_mode, ''));
  v_updated INT := 0;
BEGIN
  IF NOT public.is_vgi_admin() THEN
    RAISE EXCEPTION 'Admin privileges required';
  END IF;
  IF v_mode NOT IN ('user_choice', 'all_named', 'all_anonymous') THEN
    RAISE EXCEPTION 'Invalid contributor display mode';
  END IF;

  UPDATE public.vgi_site_config
  SET config_json = COALESCE(config_json, '{}'::jsonb) || jsonb_build_object('publicContributorDisplayMode', v_mode),
      updated_at = v_now
  WHERE id = 1;
  IF NOT FOUND THEN
    INSERT INTO public.vgi_site_config (id, config_json, updated_at)
    VALUES (1, jsonb_build_object('publicContributorDisplayMode', v_mode), v_now);
  END IF;

  UPDATE public.vgi_places p
  SET payload = p.payload || jsonb_build_object(
        'publicContributorName',
        COALESCE(
          (
            SELECT CASE
              WHEN v_mode = 'all_anonymous' THEN ''
              WHEN v_mode = 'all_named' THEN COALESCE(i.internal_json->>'contributorName', '')
              WHEN i.internal_json->>'showContributor' = 'true' THEN COALESCE(i.internal_json->>'contributorName', '')
              ELSE ''
            END
            FROM public.vgi_places_internal i
            WHERE i.place_id = p.id
          ),
          ''
        )
      ),
      updated_at = v_now;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN jsonb_build_object('ok', true, 'mode', v_mode, 'updatedPlaces', v_updated);
END;
$$;

REVOKE ALL ON FUNCTION public.vgi_check_rate_limit(TEXT, INT, INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.check_vgi_admin() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_vgi_survey(TEXT, JSONB, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_vgi_entry(TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_vgi_checkout(TEXT, JSONB, INT, JSONB, BOOLEAN, TEXT, TEXT, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_vgi_profile(TEXT, JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_my_vgi_account() TO authenticated;
GRANT EXECUTE ON FUNCTION public.claim_session_submissions(TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.apply_contributor_display_mode(TEXT) TO authenticated;
