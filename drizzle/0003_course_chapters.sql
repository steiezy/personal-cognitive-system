CREATE TABLE courses (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    title TEXT NOT NULL,
    PRIMARY KEY (owner_id, id)
);

--> statement-breakpoint
CREATE TABLE chapters (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    course_id TEXT NOT NULL,
    title TEXT NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (owner_id, id),
    UNIQUE (owner_id, course_id, position),
    FOREIGN KEY (owner_id, course_id) REFERENCES courses (owner_id, id)
);

--> statement-breakpoint
ALTER TABLE messages ADD COLUMN chapter_id TEXT;
