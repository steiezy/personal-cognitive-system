CREATE TABLE related_records (
    owner_id TEXT NOT NULL,
    new_id TEXT NOT NULL,
    old_id TEXT NOT NULL,
    topic TEXT NOT NULL,
    new_clue TEXT NOT NULL,
    old_clue TEXT NOT NULL,
    decision TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending', 'accepted', 'ignored')),
    PRIMARY KEY (owner_id, new_id),
    FOREIGN KEY (owner_id, new_id) REFERENCES messages (owner_id, id),
    FOREIGN KEY (owner_id, old_id) REFERENCES messages (owner_id, id),
    CHECK (new_id <> old_id)
);
