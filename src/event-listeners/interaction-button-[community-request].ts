import { EmbedBuilder } from "discord.js";
import { WEventListener } from "../types/w-event-listener";
import {
  COMMUNITY_REVIEWER_ROLES,
  claimPendingRequest,
  describeChannels,
  logCommunityAction,
  provisionCommunity,
  releasePendingRequest,
  updateCommunity,
} from "../utils/community-channels";
import { communityLog as log, interactionFields } from "../utils/community-log";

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
      const scope = "review";
      const base = { ...interactionFields(interaction), decision, request: rawId };
      log.info(scope, "Review button pressed", base);

      try {
        const member = await guild.members
          .fetch(interaction.user.id)
          .catch((e) => {
            log.warn(scope, "Could not fetch reviewer member", {
              ...base,
              error: e instanceof Error ? e.message : String(e),
            });
            return null;
          });
        const roleNames = member?.roles.cache.map((r) => r.name) ?? [];
        const isReviewer = roleNames.some((n) => COMMUNITY_REVIEWER_ROLES.includes(n));

        log.info(scope, "Checked reviewer roles", {
          ...base,
          roles: roleNames,
          allowedRoles: COMMUNITY_REVIEWER_ROLES,
          isReviewer,
        });

        if (!isReviewer) {
          log.warn(scope, "Rejected: not a reviewer", base);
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
          log.warn(scope, "Rejected: request not claimable", {
            ...base,
            claimed: !!community,
            communityGuild: community?.guild_id,
          });
          await interaction.editReply(
            "This request was already reviewed, is being reviewed by another admin, or no longer exists."
          );
          return;
        }

        let resultText: string;
        let channelLinks = "";
        let color: "DarkGreen" | "DarkRed";
        if (decision === "approve") {
          try {
            const active = await provisionCommunity(
              guild,
              community,
              community.requested_owner_ids,
              interaction.user.id
            );
            channelLinks = describeChannels(active);
            resultText = `Approved by <@${interaction.user.id}>: ${channelLinks}`;
            color = "DarkGreen";
            await logCommunityAction(guild, active, {
              action: "Community approved and created",
              actor: interaction.user,
              extra: [{ name: "Channels", value: describeChannels(active) }],
            });
          } catch (error) {
            log.error(scope, "Approval failed; releasing claim", error, {
              ...base,
              community: community.id,
            });
            await releasePendingRequest(community.id).catch((e) =>
              log.error(scope, "Failed to release claim", e, {
                ...base,
                community: community.id,
              })
            );
            throw error;
          }
        } else {
          await updateCommunity(community.id, { status: "denied" });
          log.info(scope, "Request denied", { ...base, community: community.id });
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
          .then(() => log.info(scope, "Closed request message", base))
          .catch((e) =>
            log.error(scope, "Failed to edit request message", e, {
              ...base,
              message: interaction.message.id,
            })
          );

        // [Let the requester know]
        const requester = await interaction.client.users
          .fetch(community.requested_by_id)
          .catch((e) => {
            log.warn(scope, "Could not fetch requester", {
              ...base,
              requester: community.requested_by_id,
              error: e instanceof Error ? e.message : String(e),
            });
            return null;
          });
        await requester
          ?.send(
            decision === "approve"
              ? `✅ Your community request **${community.name}** on ${guild.name} was approved. Your channels are ready (${channelLinks}), and sheriffs can use \`/sheriff\` to manage them.`
              : `Your community request **${community.name}** on ${guild.name} was not approved. Reach out to an admin if you have questions.`
          )
          .then((m) =>
            m && log.info(scope, "DM sent to requester", {
              ...base,
              requester: community.requested_by_id,
            })
          )
          .catch((e) => {
            log.warn(scope, "Could not DM requester", {
              ...base,
              requester: community.requested_by_id,
              error: e instanceof Error ? e.message : String(e),
            });
            return null;
          });

        log.info(scope, "Review finished", { ...base, community: community.id });
        await interaction.editReply(
          decision === "approve"
            ? `✅ Created **${community.name}**.`
            : `Denied **${community.name}**.`
        );
      } catch (error) {
        log.error(scope, "Review handler failed", error, base);
        const detail =
          error instanceof Error &&
          error.message.startsWith("The bot is missing permissions")
            ? error.message
            : "Check that the bot can manage roles and channels.";
        const response = {
          content: `Something went wrong while handling this request. ${detail}`,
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
