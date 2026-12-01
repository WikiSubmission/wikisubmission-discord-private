import { DiscordAPIError, RESTJSONErrorCodes } from "discord.js";
import { WEventListener } from "../types/w-event-listener";
import { logError } from "../utils/log-error";
import {
  buildWelcomeEmbeds,
  getWelcomeMessagesConfig,
} from "../utils/welcome-messages";

export default function listener(): WEventListener {
  return {
    name: "guildMemberAdd",
    handler: async (member) => {
      if (member.user.bot) return;

      try {
        const config = await getWelcomeMessagesConfig(member.guild.id);
        const [welcome, warning] = buildWelcomeEmbeds(config, member);
        await member.send({ embeds: [welcome] });
        await member.send({ embeds: [warning] });
      } catch (error) {
        if (
          error instanceof DiscordAPIError &&
          error.code === RESTJSONErrorCodes.CannotSendMessagesToThisUser
        ) {
          console.info(
            `[welcome-dm] Discord blocked DMs to member ${member.id} in guild ${member.guild.id} (50007).`
          );
          return;
        }

        logError(error, "welcome-dm");
      }
    },
  };
}
