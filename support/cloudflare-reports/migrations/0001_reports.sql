CREATE TABLE reports (
  report_id TEXT NOT NULL PRIMARY KEY CHECK(length(report_id) = 36),
  received_at TEXT NOT NULL CHECK(length(received_at) = 24),
  fingerprint TEXT NOT NULL CHECK(length(fingerprint) = 64),
  surface TEXT NOT NULL,
  code TEXT NOT NULL,
  diagnostic_json TEXT NOT NULL CHECK(length(diagnostic_json) <= 2048 AND json_valid(diagnostic_json)
    AND json_type(diagnostic_json) = 'object' AND json_extract(diagnostic_json, '$.schema') IS 'lvl.problem.v1'
    AND json_extract(diagnostic_json, '$.surface') IS surface AND json_extract(diagnostic_json, '$.code') IS code),
  triage_status TEXT NOT NULL DEFAULT 'new' CHECK(triage_status IN ('new', 'reviewed', 'resolved'))
) STRICT;
CREATE INDEX reports_age ON reports(received_at);
CREATE INDEX reports_groups ON reports(fingerprint, received_at);
CREATE INDEX reports_triage ON reports(triage_status, received_at);

-- Exact global accepted-report budget (no user keys or tracking); day rows
-- can be cleaned along with expired reports. Trigger runs in the same D1 write
-- transaction as the insert, including rollback on a failed insert.
CREATE TABLE ingest_budget (
  utc_day TEXT NOT NULL PRIMARY KEY CHECK(length(utc_day) = 10),
  accepted INTEGER NOT NULL CHECK(accepted BETWEEN 1 AND 1000)
) STRICT;
CREATE TRIGGER reports_budget BEFORE INSERT ON reports
BEGIN
  INSERT INTO ingest_budget(utc_day, accepted) VALUES(substr(NEW.received_at,1,10),1)
    ON CONFLICT(utc_day) DO UPDATE SET accepted = accepted + 1 WHERE accepted < 1000;
  SELECT RAISE(IGNORE) WHERE changes() = 0;
END;
