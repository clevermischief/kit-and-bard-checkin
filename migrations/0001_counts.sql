-- A week keeps counts without identifiers. Only the latest install record
-- is needed to deduplicate within a week and to handle an opt-out.
CREATE TABLE installs (
 id TEXT PRIMARY KEY, week TEXT NOT NULL, dimensions TEXT NOT NULL,
 expires INTEGER NOT NULL
) STRICT;
CREATE INDEX expires_at ON installs(expires);
CREATE TABLE totals (
 week TEXT NOT NULL, dimensions TEXT NOT NULL, n INTEGER NOT NULL CHECK(n >= 0),
 PRIMARY KEY (week, dimensions)
) STRICT;
CREATE TABLE withdrawals (week TEXT PRIMARY KEY, n INTEGER NOT NULL) STRICT;

CREATE TRIGGER first_report AFTER INSERT ON installs BEGIN
 INSERT INTO totals VALUES (NEW.week, NEW.dimensions, 1)
 ON CONFLICT(week, dimensions) DO UPDATE SET n = n + 1;
END;
CREATE TRIGGER changed_report AFTER UPDATE ON installs
WHEN OLD.week <> NEW.week OR OLD.dimensions <> NEW.dimensions BEGIN
 UPDATE totals SET n = n - 1
 WHERE OLD.week = NEW.week AND week = OLD.week AND dimensions = OLD.dimensions;
 DELETE FROM totals WHERE week = OLD.week AND dimensions = OLD.dimensions AND n = 0;
 INSERT INTO totals VALUES (NEW.week, NEW.dimensions, 1)
 ON CONFLICT(week, dimensions) DO UPDATE SET n = n + 1;
END;
