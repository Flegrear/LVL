-- DO NOT APPLY automatically; execute only after owner approves the policy.
DELETE FROM reports WHERE received_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days');
DELETE FROM ingest_budget WHERE utc_day < date('now','-30 days');
