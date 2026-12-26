-- Preserve v1/v2 receipts while allowing the optional v3 reproduction note.
-- D1 migration is transactional; existing IDs, UTC receipt time, triage,
-- fingerprints and daily counters remain unchanged.
DROP TRIGGER reports_budget;
DROP INDEX reports_age;
DROP INDEX reports_groups;
DROP INDEX reports_triage;
ALTER TABLE reports RENAME TO reports_v2;
CREATE TABLE reports (
  report_id TEXT NOT NULL PRIMARY KEY CHECK(length(report_id) = 36),
  received_at TEXT NOT NULL CHECK(length(received_at) = 24),
  fingerprint TEXT NOT NULL CHECK(length(fingerprint) = 64),
  surface TEXT NOT NULL,
  code TEXT NOT NULL,
  diagnostic_json TEXT NOT NULL CHECK(length(diagnostic_json) <= 2048 AND json_valid(diagnostic_json)
    AND json_type(diagnostic_json) = 'object' AND COALESCE(json_extract(diagnostic_json,'$.schema') IN ('lvl.problem.v1','lvl.problem.v2','lvl.problem.v3'),0)
    AND (json_extract(diagnostic_json,'$.schema') <> 'lvl.problem.v3' OR COALESCE(json_type(diagnostic_json,'$.description')='text' AND length(json_extract(diagnostic_json,'$.description')) BETWEEN 1 AND 500 AND json_extract(diagnostic_json,'$.detailLevel') IN ('minimal','detailed'),0))
    AND json_extract(diagnostic_json,'$.surface') IS surface AND json_extract(diagnostic_json,'$.code') IS code),
  triage_status TEXT NOT NULL DEFAULT 'new' CHECK(triage_status IN ('new','reviewed','resolved'))
) STRICT;
INSERT INTO reports SELECT report_id,received_at,fingerprint,surface,code,diagnostic_json,triage_status FROM reports_v2;
DROP TABLE reports_v2;
CREATE INDEX reports_age ON reports(received_at);
CREATE INDEX reports_groups ON reports(fingerprint,received_at);
CREATE INDEX reports_triage ON reports(triage_status,received_at);
CREATE TRIGGER reports_budget BEFORE INSERT ON reports
BEGIN
  INSERT INTO ingest_budget(utc_day,accepted) VALUES(substr(NEW.received_at,1,10),1)
    ON CONFLICT(utc_day) DO UPDATE SET accepted=accepted+1 WHERE accepted<1000;
  SELECT RAISE(IGNORE) WHERE changes()=0;
END;
