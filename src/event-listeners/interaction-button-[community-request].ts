import { EmbedBuilder } from "discord.js";
import { WEventListener } from "../types/w-event-listener";
import {
  claimPendingRequest,
  describeChannels,
  logCommunityAction,
  provisionCommunity,
  releasePendingRequest,
  updateCommunity,
} from "../utils/community-channels";
import { logError } from "../utils/log-error";

export default function listener(): WEventListener {
  return {
    name: "interactionCreate",
    handler: async (interaction) => {
      if (!interaction.isButton() || !interaction.guild) return;
      const match = /^community-request:(approve|deny):(\d+)$/.exec(
        interaction.customId
      );
      if (!match) return;
      const [, decision, rawId] = match;
      const guild = interaction.guild;

      try {
        // Reviewers are members with a role named Admin or Developer.
        // TEMP(testing): Developer is allowed for testing. Remove it when done.
        const REVIEWER_ROLES = ["Admin", "Developer"];
        const member = await guild.members
          .fetch(interaction.user.id)
          .catch(() => null);
        const roleNames = member?.roles.cache.map((r) => r.name) ?? [];
        const isReviewer = roleNames.some((n) => REVIEWER_ROLES.includes(n));

        if (!isReviewer) {
          await interaction.reply({
            content:
              "Only admins can review community requests." +
              // TEMP(testing): show the roles the bot saw. Remove with the block above.
              `\nRoles the bot sees on you: ${roleNames.filter((n) => n !== "@everyone").join(", ") || "none"}`,
            flags: ["Ephemeral"],
            allowedMentions: { parse: [] },
          });
          return;
        }
        await interaction.deferReply({ flags: ["Ephemeral"] });

        const community = await claimPendingRequest(
          Number(rawId),
          interaction.user.id
        );
        if (!community || community.guild_id !== guild.id) {
          await interaction.editReply(
            "This request was already reviewed, is being reviewed by another admin, or no longer exists."
          );
          return;
        }

        let resultText: string;
        let color: "DarkGreen" | "DarkRed";
        if (decision === "approve") {
          try {
            const active = await provisionCommunity(
              guild,
              community,
              community.requested_owner_ids,
              interaction.user.id
            );
            resultText = `Approved by <@${interaction.user.id}>: ${describeChannels(active)}`;
            color = "DarkGreen";
            await logCommunityAction(guild, active, {
              action: "Community approved and created",
              actor: interaction.user,
              extra: [{ name: "Channels", value: describeChannels(active) }],
            });
          } catch (error) {
            await releasePendingRequest(community.id);
            throw error;
          }
        } else {
          await updateCommunity(community.id, { status: "denied" });
          resultText = `Denied by <@${interaction.user.id}>`;
          color = "DarkRed";
        }

        // [Close the request message]
        const original = interaction.message.embeds[0];
        await interaction.message
          .edit({
            embeds: [
              (original ? EmbedBuilder.from(original) : new EmbedBuilder())
                .addFields({ name: "Decision", value: resultText })
                .setColor(color),
            ],
            components: [],
            allowedMentions: { parse: [] },
          })
          .catch((e) => logError(e, __filename));

        // [Let the requester know]
        const requester = await interaction.client.users
          .fetch(community.requested_by_id)
          .catch(() => null);
        await requester
          ?.send(
            decision === "approve"
              ? `✅ Your community request **${community.name}** on ${guild.name} was approved. Your channels are ready, and sheriffs can use \`/sheriff\` to manage them.`
              : `Your community request **${community.name}** on ${guild.name} was not approved. Reach out to an admin if you have questions.`
          )
          .catch(() => null);

        await interaction.editReply(
          decision === "approve"
            ? `✅ Created **${community.name}**.`
            : `Denied **${community.name}**.`
        );
      } catch (error) {
        logError(error, __filename);
        const response = {
          content:
            "Something went wrong while handling this request. Check that the bot can manage roles and channels.",
        };
        if (interaction.deferred || interaction.replied) {
          await interaction.editReply(response).catch(() => null);
        } else {
          await interaction
            .reply({ ...response, flags: ["Ephemeral"] })
            .catch(() => null);
        }
      }
    },
  };
}
