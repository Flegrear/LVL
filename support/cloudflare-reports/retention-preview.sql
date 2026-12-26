-- Read-only. Approve a retention policy before deleting production rows.
SELECT COUNT(*) AS reports_older_than_30_days
FROM reports WHERE received_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days');
SELECT COUNT(*) AS budget_days_older_than_30_days
FROM ingest_budget WHERE utc_day < date('now','-30 days');
