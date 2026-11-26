-- Preserve the property used for new inspection evidence. Older snapshots remain unattributed.
ALTER TABLE url_inspections ADD COLUMN gsc_property TEXT;
CREATE INDEX idx_url_inspections_property_latest
  ON url_inspections(project_id, gsc_property, url, inspected_at DESC);
