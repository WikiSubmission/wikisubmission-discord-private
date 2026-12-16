import { Bot } from "../bot/client";
import { SupportedGuilds } from "../constants/supported-guilds";
import { ScheduledTaskManager } from "../utils/create-scheduled-action";
import { syncCommunityTimeouts } from "../utils/community-channels";
import { communityLog as log } from "../utils/community-log";

export default function action(): ScheduledTaskManager {
  return new ScheduledTaskManager({
    id: "COMMUNITY_TIMEOUTS",
    description:
      "Lift expired community channel timeouts and re-arm timers after a restart",
    interval: "EVERY_HOUR",
    triggerImmediately: true,
    action: async () => {
      log.info("timeouts", "Scheduled timeout sync started", {
        env: process.env.NODE_ENV,
      });
      try {
        const guild = await Bot.client.guilds.fetch(
          process.env.NODE_ENV === "production"
            ? SupportedGuilds.Production.id
            : SupportedGuilds.Development.id
        );
        await syncCommunityTimeouts(guild);
      } catch (error) {
        log.error("timeouts", "Scheduled timeout sync failed", error);
      }
    },
  });
}
