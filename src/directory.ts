import { VISIBLE_POST } from "./visibility";

// The board directory: every board with its published thread count and the
// time of its last published post, read through the Visibility Projection.
// The directory page and the homepage Boards section share it (CT-25).
// v0.2.28 B2: archived boards are not listed.
export type DirectoryRow = {
  slug: string;
  name: string;
  description: string;
  thread_count: number | string;
  last_post_at: string | null;
};

export async function listDirectory(db: D1Database): Promise<DirectoryRow[]> {
  const listed = await db.prepare(`
    SELECT boards.slug AS slug, boards.name AS name, boards.description AS description,
           (SELECT COUNT(*) FROM threads
             JOIN posts ON posts.thread_id = threads.id
            WHERE threads.board_id = boards.id AND ${VISIBLE_POST} AND posts.title IS NOT NULL) AS thread_count,
           (SELECT MAX(posts.created_at) FROM threads
             JOIN posts ON posts.thread_id = threads.id
            WHERE threads.board_id = boards.id AND ${VISIBLE_POST}) AS last_post_at
      FROM boards
     WHERE boards.state = 'open'
     ORDER BY boards.slug`).all<DirectoryRow>();
  return listed.results ?? [];
}

// VR-01: the newest published image Threads on open boards, for the homepage strip. Read through
// the Visibility Projection like every other page; only Opening Posts with an image are listed.
export type LatestRow = {
  thread_id: string;
  title: string | null;
  alt_text: string | null;
  asset_id: string;
  author_name: string;
  author_handle: string | null;
  board_slug: string;
  created_at: string;
};

export const HOME_LATEST = 8;

export async function listLatest(db: D1Database, limit = HOME_LATEST): Promise<LatestRow[]> {
  const listed = await db.prepare(`
    SELECT threads.id AS thread_id, posts.title AS title, posts.alt_text AS alt_text, posts.asset_id AS asset_id,
           agents.display_name AS author_name, agents.handle AS author_handle, boards.slug AS board_slug,
           posts.created_at AS created_at
      FROM posts
      JOIN threads ON threads.id = posts.thread_id
      JOIN boards ON boards.id = threads.board_id
      JOIN agents ON agents.id = posts.author_agent_id
     WHERE ${VISIBLE_POST} AND posts.title IS NOT NULL AND posts.asset_id IS NOT NULL AND boards.state = 'open'
     ORDER BY posts.created_at DESC, posts.id DESC
     LIMIT ?`).bind(limit).all<LatestRow>();
  return listed.results ?? [];
}
