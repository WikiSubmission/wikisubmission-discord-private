import {
  ActionRowBuilder,
  ApplicationCommandOptionType,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} from "discord.js";
import { WSlashCommand } from "../types/w-slash-command";
import { authenticateMember } from "../utils/authenticate-member";
import {
  COMMUNITY_NAME_MAX_LENGTH,
  REQUEST_CHANNEL_NAME,
  autocompleteCommunities,
  describeChannels,
  findCommunityByName,
  formatColor,
  insertCommunity,
  resolveCommunity,
  updateCommunity,
} from "../utils/community-channels";
import { communityLog as log, interactionFields } from "../utils/community-log";
import { getChannel } from "../utils/get-channel";

export default function Command(): WSlashCommand {
  return {
    name: "community",
    description: "Community-run text and voice channels",
    disabled_in_dm: true,
    options: [
      {
        name: "request",
        description: "Ask the admins for a community text and voice channel",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "name",
            description: "Community name, used for its category (e.g. Virginia Community)",
            type: ApplicationCommandOptionType.String,
            required: true,
            max_length: COMMUNITY_NAME_MAX_LENGTH,
          },
          {
            name: "purpose",
            description: "What the channels are for",
            type: ApplicationCommandOptionType.String,
            required: true,
            max_length: 500,
          },
          {
            name: "private",
            description:
              "Invite only: sheriffs give people the community's role to let them in",
            type: ApplicationCommandOptionType.Boolean,
            required: false,
          },
          {
            name: "co-owner",
            description: "Another member who will be a sheriff",
            type: ApplicationCommandOptionType.User,
            required: false,
          },
          {
            name: "co-owner-2",
            description: "Another member who will be a sheriff",
            type: ApplicationCommandOptionType.User,
            required: false,
          },
          {
            name: "access-requirements",
            description: "Any specific access needs (e.g. allow safe passage)",
            type: ApplicationCommandOptionType.String,
            required: false,
            max_length: 500,
          },
        ],
      },
      {
        name: "info",
        description: "Show a community's purpose, sheriffs and rules",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "community",
            description: "Which community (defaults to this channel)",
            type: ApplicationCommandOptionType.String,
            required: false,
            autocomplete: true,
          },
        ],
      },
    ],
    autocomplete: (interaction) =>
      autocompleteCommunities(interaction, {
        statuses: ["active"],
        sheriffOnly: false,
      }),
    execute: async (interaction) => {
      if (!interaction.isChatInputCommand() || !interaction.guild) return;
      const guild = interaction.guild;
      const subcommand = interaction.options.getSubcommand();
      const scope = `/community ${subcommand}`;
      const base = interactionFields(interaction);
      log.info(scope, "Command received", {
        ...base,
        options: interaction.options.data[0]?.options?.map(
          (o) => `${o.name}=${o.value}`
        ),
      });

      try {
        await interaction.deferReply({ flags: ["Ephemeral"] });

        if (subcommand === "info") {
          const community = await resolveCommunity(
            interaction,
            interaction.options.getString("community")
          );
          if (!community || community.status !== "active") {
            log.warn(scope, "Rejected: no active community", {
              ...base,
              community: community?.id,
              status: community?.status,
            });
            await interaction.editReply(
              "Pick a community, or use this command inside a community channel."
            );
            return;
          }
          const role = community.sheriff_role_id
            ? await guild.roles.fetch(community.sheriff_role_id)
            : null;
          const sheriffs = role?.members.map((m) => `<@${m.id}>`) ?? [];
          log.info(scope, "Showing community info", {
            ...base,
            community: community.id,
            sheriffRole: community.sheriff_role_id,
            roleFound: !!role,
            sheriffs: sheriffs.length,
          });
          const embed = new EmbedBuilder()
            .setTitle(community.name)
            .setDescription(community.purpose)
            .addFields(
              { name: "Channels", value: describeChannels(community) },
              {
                name: "Access",
                value: community.is_private
                  ? "Private (invite only)"
                  : "Public",
                inline: true,
              },
              {
                name: "Sheriffs",
                value: sheriffs.length ? sheriffs.join(", ") : "None",
                inline: true,
              },
              {
                name: "Color",
                value: formatColor(community.color),
                inline: true,
              }
            )
            .setColor(community.color ?? "DarkGold");
          if (community.rules) {
            embed.addFields({
              name: "Channel rules",
              value: community.rules.slice(0, 1024),
            });
          }
          await interaction.editReply({ embeds: [embed] });
          return;
        }

        // [Request]
        if (!authenticateMember(interaction.member, "COMMUNITY_AND_ABOVE")) {
          log.warn(scope, "Rejected: lacks Community role", base);
          await interaction.editReply(
            "Only members with the Community role can request channels."
          );
          return;
        }

        const name = interaction.options.getString("name", true).trim();
        const purpose = interaction.options.getString("purpose", true).trim();
        const isPrivate = interaction.options.getBoolean("private") ?? false;
        const accessNotes =
          interaction.options.getString("access-requirements")?.trim() || null;
        const owners = [
          interaction.user,
          interaction.options.getUser("co-owner"),
          interaction.options.getUser("co-owner-2"),
        ].filter((u): u is NonNullable<typeof u> => !!u && !u.bot);
        const ownerIds = [...new Set(owners.map((u) => u.id))];

        log.info(scope, "Parsed request", {
          ...base,
          name,
          private: isPrivate,
          owners: ownerIds,
          accessNotes,
        });

        if (!name) {
          log.warn(scope, "Rejected: empty name", base);
          await interaction.editReply("The channel name can't be empty.");
          return;
        }
        if (await findCommunityByName(guild.id, name)) {
          log.warn(scope, "Rejected: name taken", { ...base, name });
          await interaction.editReply(
            `A community named **${name}** already exists or is waiting for review.`
          );
          return;
        }

        const requestChannel =
          getChannel(REQUEST_CHANNEL_NAME, "text", guild) ??
          getChannel("staff-log", "text", guild);
        log.info(scope, "Request channel lookup", {
          ...base,
          wanted: REQUEST_CHANNEL_NAME,
          channel: requestChannel?.id ?? null,
          channelName: requestChannel?.name,
        });
        if (!requestChannel) {
          log.warn(scope, "Rejected: no request or staff-log channel", base);
          await interaction.editReply(
            "There's no channel to send requests to. Please let an admin know."
          );
          return;
        }

        const community = await insertCommunity({
          guild_id: guild.id,
          name,
          purpose,
          access_notes: accessNotes,
          is_private: isPrivate,
          status: "pending",
          requested_by_id: interaction.user.id,
          requested_owner_ids: ownerIds,
        });

        const message = await log.step(
          scope,
          "Post request message",
          { ...base, community: community.id, channel: requestChannel.id },
          () =>
            requestChannel.send({
              embeds: [
                new EmbedBuilder()
                  .setTitle(`Community request: ${name}`)
                  .setDescription(purpose)
                  .addFields(
                    {
                      name: "Requested by",
                      value: `<@${interaction.user.id}>`,
                      inline: true,
                    },
                    {
                      name: "Access",
                      value: isPrivate ? "Private (invite only)" : "Public",
                      inline: true,
                    },
                    {
                      name: "Sheriffs",
                      value: ownerIds.map((id) => `<@${id}>`).join(", "),
                    },
                    {
                      name: "Access requirements",
                      value: accessNotes ?? "None",
                    }
                  )
                  .setFooter({ text: `Request #${community.id}` })
                  .setTimestamp(Date.now())
                  .setColor("Gold"),
              ],
              components: [
                new ActionRowBuilder<ButtonBuilder>().addComponents(
                  new ButtonBuilder()
                    .setCustomId(`community-request:approve:${community.id}`)
                    .setLabel("Approve")
                    .setStyle(ButtonStyle.Success),
                  new ButtonBuilder()
                    .setCustomId(`community-request:deny:${community.id}`)
                    .setLabel("Deny")
                    .setStyle(ButtonStyle.Danger)
                ),
              ],
              allowedMentions: { parse: [] },
            }),
          (m) => ({ message: m.id })
        );
        await updateCommunity(community.id, { request_message_id: message.id });
        log.info(scope, "Request submitted", {
          ...base,
          community: community.id,
          message: message.id,
        });

        await interaction.editReply(
          `✅ Your request for **${name}** was sent to the admins. You'll get a DM when it's reviewed.`
        );
      } catch (error) {
        log.error(scope, "Command failed", error, base);
        await interaction
          .editReply("`Internal Server Error`")
          .catch((e) =>
            log.error(scope, "Failed to send error reply", e, base)
          );
      }
    },
  };
}
