-- Blogs that cooks have shown are theirs (src/lib/kitchenPage/blogs.server.ts).
-- One blog for each account, and one account for each blog.
CREATE TABLE kitchen_blogs (
  pubkey TEXT PRIMARY KEY,
  site TEXT NOT NULL,            -- hostname without www
  url TEXT NOT NULL,             -- the homepage that was read, e.g. https://www.blog.example/
  proof TEXT NOT NULL CHECK (proof IN ('link', 'code')),
  current INTEGER NOT NULL,      -- 0 once a check finds the proof gone; the blog stays taken
  checked_at INTEGER NOT NULL    -- unix seconds, when the proof was last seen
);
CREATE UNIQUE INDEX idx_kitchen_blogs_site ON kitchen_blogs (site);

-- Checks a person has to make: the blog blocked us, or another account already has it.
-- Closed ones stay, as the record of who checked, when, and what they saw.
CREATE TABLE kitchen_blog_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pubkey TEXT NOT NULL,
  site TEXT NOT NULL,
  url TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('blocked', 'taken')),
  asked_at INTEGER NOT NULL,
  closed_at INTEGER,
  closed_by TEXT,                -- the person's pubkey, or NULL when a later check passed
  saw TEXT CHECK (saw IN ('link', 'code', 'nothing')),
  note TEXT
);
CREATE UNIQUE INDEX idx_kitchen_blog_reviews_open
  ON kitchen_blog_reviews (pubkey, site) WHERE closed_at IS NULL;
