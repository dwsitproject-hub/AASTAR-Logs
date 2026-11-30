-- Migration phase 1 (docs/MIGRATION-POSTGRES.md): line the schema up with what the
-- application really stores before it starts writing here (DATABASE_URL).
--
-- 1. audit.*.ip_address: the activity log records the address as the request gave it,
--    'Unknown' included, so it is text. (security.* keep inet: only real addresses go there.)
-- 2. audit.user_action_events.changed_fields: a short field list, not JSON.
-- 3. app.users: a user may hold the Administrator role while awaiting approval (the app
--    refuses their sign-in until approved), so the admin-implies-approved check goes.
-- 4. audit.ensure_month_partitions runs with the owner's rights, so the application
--    account can create next month's partitions (C-6).

ALTER TABLE audit.daily_user_activity   ALTER COLUMN ip_address TYPE text USING host(ip_address);
ALTER TABLE audit.activity_time_buckets ALTER COLUMN ip_address TYPE text USING host(ip_address);
ALTER TABLE audit.failed_login_attempts ALTER COLUMN ip_address TYPE text USING host(ip_address);
ALTER TABLE audit.authentication_events ALTER COLUMN ip_address TYPE text USING host(ip_address);
ALTER TABLE audit.page_visit_events     ALTER COLUMN ip_address TYPE text USING host(ip_address);
ALTER TABLE audit.user_action_events    ALTER COLUMN ip_address TYPE text USING host(ip_address);
ALTER TABLE audit.session_cookie_events ALTER COLUMN ip_address TYPE text USING host(ip_address);

ALTER TABLE audit.user_action_events ALTER COLUMN changed_fields TYPE text USING changed_fields::text;

ALTER TABLE app.users DROP CONSTRAINT IF EXISTS users_admin_is_approved;

ALTER FUNCTION audit.ensure_month_partitions(date) SECURITY DEFINER;
ALTER FUNCTION audit.ensure_month_partitions(date) SET search_path = audit, pg_temp;
REVOKE ALL ON FUNCTION audit.ensure_month_partitions(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION audit.ensure_month_partitions(date) TO astar_erp_app;
