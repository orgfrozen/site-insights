-- Records successful fetch/write attempts, including dates with no returned rows.
-- This does not certify that Google exposed all available search data.
CREATE TABLE gsc_collection_coverage (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  gsc_property TEXT NOT NULL,
  data_date TEXT NOT NULL,
  search_type TEXT NOT NULL DEFAULT 'web',
  collected_at TEXT NOT NULL,
  PRIMARY KEY(project_id, gsc_property, data_date, search_type)
);
