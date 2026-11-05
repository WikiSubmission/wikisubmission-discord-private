import { Status } from "discord.js";
import dotenv from "dotenv";
import http from "http";
import { Bot } from "./bot/client";
(async () => {
  // [Environment]
  dotenv.config();
  console.log(`NODE_ENV: ${process.env.NODE_ENV || "development (default)"}`);
  if (process.env.BOT_TOKEN || process.env.BOT_CLIENT_ID) {
    console.log(
      `Environment variables loaded (using token/client ID from .env)\n`
    );
  } else if (
    (process.env.DISCORD_TOKEN_SUBMISSIONMOD &&
      process.env.DISCORD_CLIENTID_SUBMISSIONMOD) ||
    (process.env.DISCORD_TOKEN_SUBMISSIONMOD &&
      process.env.DISCORD_CLIENTID_SUBMISSIONMOD)
  ) {
    console.log(
      `Environment variables loaded (using SubmissionMod ${process.env.NODE_ENV === "production" ? "production" : "development"} credentials)\n`
    );
  }

  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    console.warn(`No Supabase keys (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY) found in environment variables!`);
  }

  // [Server]
  const server = http.createServer((req, res) => {
    const path = req.url?.split("?")[0];
    res.setHeader("Content-Type", "application/json");

    if (path === "/health") {
      // The client's own status stays Ready after a disconnect, so check each shard too.
      const shards = Bot.client.ws.shards;
      const healthy =
        Bot.client.isReady() &&
        shards.every((shard) => shard.status === Status.Ready);

      res.statusCode = healthy ? 200 : 503;
      res.end(
        JSON.stringify({
          status: healthy ? "ok" : "unavailable",
          shards: shards.map((shard) => Status[shard.status]),
        })
      );
    } else if (path === "/") {
      res.end(JSON.stringify({ status: "ok" }));
    } else {
      res.statusCode = 404;
      res.end(JSON.stringify({ status: "not found" }));
    }
  });

  server.listen(process.env.PORT || 8080);

  // [Bot]
  await Bot.instance.start();
})();
