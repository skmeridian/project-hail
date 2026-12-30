-- What the person saw who asked at the site on this computer. Null: asked elsewhere.
ALTER TABLE site_change ADD COLUMN IF NOT EXISTS before text;
ALTER TABLE site_change DROP CONSTRAINT IF EXISTS site_change_before_size;
ALTER TABLE site_change ADD CONSTRAINT site_change_before_size
  CHECK (before IS NULL OR octet_length(before) <= 65536);
