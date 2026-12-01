-- One row per opted-in install. The id is a random UUID generated on the user's PC;
-- it cannot be linked to a person. No IP addresses or other data are stored.
CREATE TABLE IF NOT EXISTS installs (
  id            TEXT PRIMARY KEY,
  first_day     TEXT NOT NULL,  -- YYYY-MM-DD of the first ping
  first_version TEXT NOT NULL,
  last_version  TEXT NOT NULL,  -- latest version this install reported
  last_day      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_installs_first_day ON installs (first_day);
