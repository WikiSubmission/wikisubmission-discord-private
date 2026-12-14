import { Bot } from "../bot/client";
import { SupportedGuilds } from "../constants/supported-guilds";
import { ScheduledTaskManager } from "../utils/create-scheduled-action";
import { syncCommunityTimeouts } from "../utils/community-channels";
import { logError } from "../utils/log-error";

export default function action(): ScheduledTaskManager {
  return new ScheduledTaskManager({
    id: "COMMUNITY_TIMEOUTS",
    description:
      "Lift expired community channel timeouts and re-arm timers after a restart",
    interval: "EVERY_HOUR",
    triggerImmediately: true,
    action: async () => {
      try {
        const guild = await Bot.client.guilds.fetch(
          process.env.NODE_ENV === "production"
            ? SupportedGuilds.Production.id
            : SupportedGuilds.Development.id
        );
        await syncCommunityTimeouts(guild);
      } catch (error) {
        logError(error, __filename);
      }
    },
  });
}
