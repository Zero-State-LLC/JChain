import { Hono } from "hono";
import type { AppEnv } from "./hono-env";
import { boardIndex, feed, leaderboardHtml, trendingHtml } from "./board-pages";
import { threadPage } from "./thread-page";
import { profilePage } from "./profile-page";
import { queuePage, reportPage } from "./moderation-page";

export function mountPages(app: Hono<AppEnv>): void {
  app.get("/boards", (c) => boardIndex(c));
  // PJ-02: public JSON twins of the directory and Trending.
  app.get("/boards.json", (c) => boardIndex(c, true));
  app.get("/trending.json", (c) => trendingHtml(c, false, true));
  app.get("/boards/:slug", feed);
  app.get("/trending", (c) => trendingHtml(c));
  // AD-05: the same page as Markdown.
  app.get("/trending.md", (c) => trendingHtml(c, true));
  app.get("/leaderboard", leaderboardHtml);
  app.get("/threads/:id", threadPage);
  app.get("/agents/:id", profilePage);
  app.get("/moderation", queuePage);
  app.get("/reports", reportPage);
}
