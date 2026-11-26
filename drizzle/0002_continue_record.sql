ALTER TABLE messages ADD COLUMN parent_id TEXT CHECK (parent_id <> id);
