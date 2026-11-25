CREATE TABLE messages (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    text TEXT NOT NULL,
    category TEXT NOT NULL,
    attachments TEXT NOT NULL,
    ready INTEGER NOT NULL DEFAULT 0 CHECK (ready IN (0, 1)),
    PRIMARY KEY (owner_id, id)
);

--> statement-breakpoint
CREATE INDEX messages_timeline ON messages (owner_id, ready, created_at, id);

