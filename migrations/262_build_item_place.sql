-- The current position of an issue that could start, for the status reader.
ALTER TABLE build_item ADD COLUMN IF NOT EXISTS place integer;
ALTER TABLE build_item DROP CONSTRAINT IF EXISTS build_item_place;
ALTER TABLE build_item ADD CONSTRAINT build_item_place CHECK (place IS NULL OR place > 0);
