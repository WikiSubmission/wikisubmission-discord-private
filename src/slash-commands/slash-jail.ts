import { EmbedBuilder } from "discord.js";
import { WSlashCommand } from "../types/w-slash-command";
import { DateUtils } from "../utils/date-utils";
import { stringifyName } from "../utils/stringify-name";
import { getRole } from "../utils/get-role";
import { getChannel, getChannels } from "../utils/get-channel";
import { logError } from "../utils/log-error";
import { authenticateMember } from "../utils/authenticate-member";
import { recordModeration } from "../utils/record-moderation";

export default function Command(): WSlashCommand {
  return {
    name: "jail",
    description: "Send a user to the reflection room",
    options: [
      {
        name: "user",
        description: "The user to send to the reflection room",
        type: 6,
        required: true,
      },
      {
        name: "reason",
        description: "The reason for the reflection room",
        required: true,
        type: 3,
        max_length: 76,
      },
    ],
    access_control: "MOD_AND_ABOVE",
    execute: async (interaction) => {
      try {
        // Acknowledge before the Discord/API/database work below. Discord
        // invalidates interactions whose first response takes too long.
        await interaction.deferReply({ flags: ["Ephemeral"] });

        // [Fetch suspect]
        const suspectID = interaction.options.get("user")?.value as string;
        var suspect = interaction.guild?.members.cache.get(suspectID);
        const reason = interaction.options.get("reason")?.value as string;
        if (!suspectID || !suspect) {
          suspect = await interaction.guild?.members.fetch(suspectID);
          if (!suspect) {
            await interaction.editReply({
              content: `User "<@${suspectID}>" not found`,
            });
            return;
          }
        }
        // [Fetch associated roles and channels]
        const channels = getChannels(["reflection-room", "staff-log"]);
        const jailRole = getRole("Jail", interaction);
        if (!channels) {
          await interaction.editReply({
            content: `At least one channel is missing: reflection-room, staff-log`,
          });
          return;
        }

        if (!jailRole) {
          await interaction.editReply({
            content: `Reflection room role not found`,
          });
          return;
        }

        // [Check if has unverified role]
        if (
          suspect.roles.cache.has(getRole("Unverified", interaction)?.id || "")
        ) {
          await interaction.editReply({
            content: `User "<@${suspectID}>" is currently in verification. To move them out, use \`/verify\`.`,
          });
          return;
        }

        // [No friendly fire]
        if (authenticateMember(suspect, "MOD_AND_ABOVE")) {
          await interaction.editReply({
            content: `No friendly fire!`,
          });
          return;
        }

        // [Jail the user]
        try {
          await suspect.roles.add(jailRole);
        } catch (error) {
          await interaction.editReply({
            content: `Failed to send user "<@${suspectID}>" to the reflection room (permission/role error).`,
          });
          return;
        }

        // [Record for moderation history]
        await recordModeration({
          guildId: suspect.guild.id,
          userId: suspect.user.id,
          userName: suspect.user.username,
          action: "jail",
          reason: reason || null,
          moderatorId: interaction.user.id,
          moderatorName: interaction.user.username,
        });

        // [Send alerts]
        if (!reason?.includes("!testing")) {
          await channels["reflection-room"].send({
            content: `<@${suspect.user.id}> **You have been put into the reflection room.** Please wait for a moderator to review the incident.`,
            embeds: [
              new EmbedBuilder()
                .setDescription(reason || "No reason provided")
                .addFields(
                  {
                    name: "User",
                    value: stringifyName(suspect),
                  },
                  {
                    name: "Account Created",
                    value: DateUtils.distanceFromNow(
                      suspect.user.createdTimestamp
                    ),
                  },
                  {
                    name: "Joined",
                    value: DateUtils.distanceFromNow(suspect.joinedTimestamp),
                  }
                )
                .setFooter({
                  text: `${interaction.user.username}`,
                  iconURL: interaction.user.displayAvatarURL(),
                })
                .setTimestamp(Date.now())
                .setThumbnail(suspect.displayAvatarURL())
                .setColor("DarkRed"),
            ],
          });
          await channels["staff-log"].send({
            embeds: [
              new EmbedBuilder()
                .setAuthor({
                  name: `${suspect.user.username} was put into the reflection room`,
                  iconURL: suspect.displayAvatarURL(),
                })
                .setDescription(reason || "No reason provided")
                .addFields(
                  {
                    name: "User",
                    value: stringifyName(suspect),
                  },
                  {
                    name: "Account Created",
                    value: DateUtils.distanceFromNow(
                      suspect.user.createdTimestamp
                    ),
                  },
                  {
                    name: "Joined",
                    value: DateUtils.distanceFromNow(suspect.joinedTimestamp),
                  }
                )
                .setFooter({
                  text: `${interaction.user.username}`,
                  iconURL: interaction.user.displayAvatarURL(),
                })
                .setThumbnail(suspect.displayAvatarURL())
                .setTimestamp(Date.now())
                .setColor("DarkButNotBlack"),
            ],
          });
        }
        // [Move user out of VC, if they were in one]
        if (suspect.voice.channel) {
          const jailVcChannel = getChannel("Jail VC", "voice", interaction);
          if (jailVcChannel) {
            await suspect.voice.setChannel(jailVcChannel, "Automoved (jail)");
          }
        }
        // [Reply]
        await interaction.editReply({
          content: `✅ Sent <@${suspectID}> to the reflection room.`,
        });
      } catch (error) {
        logError(error, __filename);

        try {
          const response = { content: `\`Internal Server Error\`` };
          if (interaction.deferred || interaction.replied) {
            await interaction.editReply(response);
          } else {
            await interaction.reply({ ...response, flags: ["Ephemeral"] });
          }
        } catch (responseError) {
          logError(responseError, `${__filename} (error response)`);
        }
        return;
      }
    },
  };
}
