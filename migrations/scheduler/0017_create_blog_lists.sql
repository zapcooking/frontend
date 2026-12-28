-- The recipes we read from a cook's own blog, waiting for them to choose what to share
-- (src/lib/blogImport/list.server.ts). Private: the website shows a list only to its account.
-- Deleted when the cook says so, with their account, or 30 days after they last opened it.
CREATE TABLE blog_lists (
  pubkey TEXT PRIMARY KEY,
  site TEXT NOT NULL,            -- the blog's hostname without www
  loaded_at INTEGER NOT NULL,    -- unix seconds
  used_at INTEGER NOT NULL       -- unix seconds, when it was loaded or last opened
);
CREATE INDEX idx_blog_lists_used ON blog_lists (used_at);

-- One row for each recipe, or for a page we couldn't read.
CREATE TABLE blog_list_recipes (
  pubkey TEXT NOT NULL,
  position INTEGER NOT NULL,     -- newest first, from 0
  url TEXT NOT NULL,             -- the page on the blog
  title TEXT NOT NULL,           -- empty when we couldn't read the page
  image TEXT NOT NULL,           -- the photo's address on the web, or empty. We don't copy it
  published_at INTEGER,          -- unix seconds, or NULL when the blog doesn't say
  reasons TEXT NOT NULL,         -- JSON list of what needs a look; [] when it's ready
  recipe TEXT,                   -- JSON: ingredients, steps, times, servings, summary; NULL when unread
  PRIMARY KEY (pubkey, position)
);
