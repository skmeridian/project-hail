-- opt_in.at_stated: true when the code host stated opted_in_at (the time of a
-- label or of a comment), false when it is Hail's own clock. Only a stated time
-- may be compared with the time of a comment. Rows from before this column, and
-- rows an older worker still writes, count as not stated.
ALTER TABLE opt_in ADD COLUMN IF NOT EXISTS at_stated boolean NOT NULL DEFAULT false;
