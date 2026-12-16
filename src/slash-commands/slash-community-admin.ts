import {
  ApplicationCommandOptionType,
  ChatInputCommandInteraction,
  EmbedBuilder,
} from "discord.js";
import { WSlashCommand } from "../types/w-slash-command";
import {
  COMMUNITY_NAME_MAX_LENGTH,
  COMMUNITY_REVIEWER_ROLES,
  Community,
  archiveCommunity,
  autocompleteCommunities,
  deleteCommunity,
  describeChannels,
  findCommunityByName,
  getCommunityChannels,
  insertCommunity,
  lastActivity,
  listCommunities,
  logCommunityAction,
  provisionCommunity,
  refreshCommunityPermissions,
  resolveCommunity,
  ensureMemberRole,
  formatColor,
  recreateSheriffRole,
  restoreCommunity,
  updateCommunity,
} from "../utils/community-channels";
import { communityLog as log, interactionFields } from "../utils/community-log";
import { DateUtils } from "../utils/date-utils";

const communityOption = (statusHint: string) => ({
  name: "community",
  description: `The community ${statusHint}`,
  type: ApplicationCommandOptionType.String as const,
  required: true,
  autocomplete: true,
});

export default function Command(): WSlashCommand {
  return {
    name: "community-admin",
    description: "Create and oversee community channels",
    access_control: COMMUNITY_REVIEWER_ROLES,
    disabled_in_dm: true,
    options: [
      {
        name: "create",
        description: "Create a community without a request",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          {
            name: "name",
            description: "Channel name",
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
            name: "sheriff",
            description: "The first sheriff",
            type: ApplicationCommandOptionType.User,
            required: true,
          },
          {
            name: "private",
            description: "Hide the channels from everyone not invited",
            type: ApplicationCommandOptionType.Boolean,
            required: false,
          },
          {
            name: "safe-passage",
            description:
              "Let sheriffs give jailed members access (default: yes)",
            type: ApplicationCommandOptionType.Boolean,
            required: false,
          },
        ],
      },
      {
        name: "add-sheriff",
        description: "Make a member a sheriff of a community",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          communityOption("to add a sheriff to"),
          {
            name: "user",
            description: "The new sheriff",
            type: ApplicationCommandOptionType.User,
            required: true,
          },
        ],
      },
      {
        name: "remove-sheriff",
        description: "Revoke a member's sheriff role",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          communityOption("to remove a sheriff from"),
          {
            name: "user",
            description: "The sheriff to remove",
            type: ApplicationCommandOptionType.User,
            required: true,
          },
        ],
      },
      {
        name: "configure",
        description: "Change a community's privacy or safe passage setting",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          communityOption("to change"),
          {
            name: "private",
            description: "Hide the channels from everyone not invited",
            type: ApplicationCommandOptionType.Boolean,
            required: false,
          },
          {
            name: "safe-passage",
            description: "Let sheriffs give jailed members access",
            type: ApplicationCommandOptionType.Boolean,
            required: false,
          },
        ],
      },
      {
        name: "archive",
        description: "Close a community's channels (they can be restored)",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          communityOption("to archive"),
          {
            name: "reason",
            description: "Why it's being archived",
            type: ApplicationCommandOptionType.String,
            required: false,
            max_length: 500,
          },
        ],
      },
      {
        name: "restore",
        description: "Reopen an archived community",
        type: ApplicationCommandOptionType.Subcommand,
        options: [communityOption("to restore")],
      },
      {
        name: "list",
        description: "List communities with their last activity",
        type: ApplicationCommandOptionType.Subcommand,
      },
      {
        name: "delete",
        description:
          "Permanently delete a community: its channels, roles and settings",
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          communityOption("to delete"),
          {
            name: "confirm",
            description: "Set to True to confirm. This can't be undone.",
            type: ApplicationCommandOptionType.Boolean,
            required: true,
          },
        ],
      },
    ],
    autocomplete: (interaction) =>
      autocompleteCommunities(interaction, {
        // Pending requests show up too, so they can be deleted.
        statuses: ["active", "archived", "pending"],
        sheriffOnly: false,
      }),
    execute: async (interaction) => {
      if (!interaction.isChatInputCommand() || !interaction.guild) return;
      const scope = `/community-admin ${interaction.options.getSubcommand()}`;
      const base = interactionFields(interaction);
      log.info(scope, "Command received", {
        ...base,
        options: interaction.options.data[0]?.options?.map(
          (o) => `${o.name}=${o.value}`
        ),
      });
      try {
        await interaction.deferReply({ flags: ["Ephemeral"] });
        await run(interaction);
        log.info(scope, "Command finished", base);
      } catch (error) {
        log.error(scope, "Command failed", error, base);
        await interaction
          .editReply(
            error instanceof Error &&
              error.message.startsWith("The bot is missing permissions")
              ? error.message
              : "`Internal Server Error`. Check that the bot can manage roles and channels."
          )
          .catch((e) => log.error(scope, "Failed to send error reply", e, base));
      }
    },
  };
}

async function run(interaction: ChatInputCommandInteraction): Promise<void> {
  const guild = interaction.guild!;
  const subcommand = interaction.options.getSubcommand();
  const scope = `/community-admin ${subcommand}`;
  const base = interactionFields(interaction);

  if (subcommand === "create") {
    const name = interaction.options.getString("name", true).trim();
    const purpose = interaction.options.getString("purpose", true).trim();
    const sheriff = interaction.options.getUser("sheriff", true);
    if (await findCommunityByName(guild.id, name)) {
      log.warn(scope, "Rejected: name taken", { ...base, name });
      await interaction.editReply(
        `A community named **${name}** already exists.`
      );
      return;
    }
    const pending = await insertCommunity({
      guild_id: guild.id,
      name,
      purpose,
      is_private: interaction.options.getBoolean("private") ?? false,
      safe_passage_enabled:
        interaction.options.getBoolean("safe-passage") ?? true,
      status: "pending",
      requested_by_id: interaction.user.id,
      requested_owner_ids: [sheriff.id],
      reviewed_by_id: interaction.user.id,
    });
    let community: Community;
    try {
      community = await provisionCommunity(
        guild,
        pending,
        [sheriff.id],
        interaction.user.id
      );
    } catch (error) {
      log.error(scope, "Provisioning failed; marking row denied", error, {
        ...base,
        community: pending.id,
      });
      await updateCommunity(pending.id, { status: "denied" }).catch((e) =>
        log.error(scope, "Failed to mark row denied", e, {
          ...base,
          community: pending.id,
        })
      );
      throw error;
    }
    await logCommunityAction(guild, community, {
      action: "Community created",
      actor: interaction.user,
      extra: [{ name: "Channels", value: describeChannels(community) }],
    });
    await interaction.editReply(
      `✅ Created **${name}**: ${describeChannels(community)}. <@${sheriff.id}> is its sheriff.`
    );
    return;
  }

  if (subcommand === "list") {
    const communities = await listCommunities(guild.id);
    if (communities.length === 0) {
      await interaction.editReply("There are no communities yet.");
      return;
    }
    const lines: string[] = [];
    for (const c of communities) {
      const { text } = await getCommunityChannels(guild, c);
      const last = lastActivity(text);
      const activity = last ? DateUtils.distanceFromNow(last) : "no messages";
      lines.push(
        `**${c.name}** · ${c.status}${c.is_private ? " · private" : ""}${c.color !== null ? ` · ${formatColor(c.color)}` : ""}` +
          (c.status === "pending"
            ? ""
            : ` · ${describeChannels(c)} · last message ${activity}`)
      );
    }
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setTitle("Communities")
          .setDescription(lines.join("\n").slice(0, 4000))
          .setColor("DarkGold"),
      ],
    });
    return;
  }

  // [Everything below acts on one existing community]
  const community = await resolveCommunity(
    interaction,
    interaction.options.getString("community", true)
  );
  if (subcommand === "delete") {
    if (!community) {
      log.warn(scope, "Rejected: community not found", base);
      await interaction.editReply("That community doesn't exist.");
      return;
    }
    if (!interaction.options.getBoolean("confirm", true)) {
      log.warn(scope, "Rejected: not confirmed", { ...base, community: community.id });
      await interaction.editReply(
        `Nothing was deleted. Run it again with \`confirm: True\` to delete **${community.name}**.`
      );
      return;
    }
    // Log first: the staff log embed needs the community's details.
    await logCommunityAction(guild, community, {
      action: "Community deleted",
      actor: interaction.user,
      extra: [
        { name: "Status", value: community.status },
        { name: "Channels", value: describeChannels(community) },
      ],
    });
    const removed = await deleteCommunity(guild, community);
    await interaction.editReply(
      `✅ Deleted **${community.name}**${removed.length ? ` (${removed.join(", ")})` : ""}.`
    );
    return;
  }

  if (!community || !["active", "archived"].includes(community.status)) {
    log.warn(scope, "Rejected: community not found or not active/archived", {
      ...base,
      community: community?.id,
      status: community?.status,
    });
    await interaction.editReply("That community doesn't exist.");
    return;
  }

  if (subcommand === "add-sheriff" || subcommand === "remove-sheriff") {
    if (community.status !== "active") {
      log.warn(scope, "Rejected: community archived", { ...base, community: community.id });
      await interaction.editReply(
        `**${community.name}** is archived. Restore it first; its sheriffs come back with it.`
      );
      return;
    }
    const user = interaction.options.getUser("user", true);
    const member = await guild.members.fetch(user.id).catch(() => null);
    const role = community.sheriff_role_id
      ? await guild.roles.fetch(community.sheriff_role_id).catch(() => null)
      : null;
    log.info(scope, "Sheriff change lookup", {
      ...base,
      community: community.id,
      target: user.id,
      memberFound: !!member,
      sheriffRole: community.sheriff_role_id,
      roleFound: !!role,
    });
    if (!member) {
      log.warn(scope, "Rejected: member not in server", { ...base, target: user.id });
      await interaction.editReply("That member isn't in the server.");
      return;
    }
    if (!role) {
      await recreateSheriffRole(guild, community);
      return run(interaction);
    }
    await log.step(
      scope,
      subcommand === "add-sheriff" ? "Add sheriff role" : "Remove sheriff role",
      { ...base, community: community.id, target: member.id, role: role.id },
      () =>
        subcommand === "add-sheriff"
          ? member.roles.add(role, `Sheriff of ${community.name}`)
          : member.roles.remove(role, `No longer sheriff of ${community.name}`)
    );
    await logCommunityAction(guild, community, {
      action:
        subcommand === "add-sheriff" ? "Sheriff added" : "Sheriff removed",
      actor: interaction.user,
      target: member,
    });
    await interaction.editReply(
      subcommand === "add-sheriff"
        ? `✅ <@${user.id}> is now a sheriff of **${community.name}**.`
        : `✅ <@${user.id}> is no longer a sheriff of **${community.name}**.`
    );
    return;
  }

  if (subcommand === "configure") {
    const isPrivate = interaction.options.getBoolean("private");
    const safePassage = interaction.options.getBoolean("safe-passage");
    if (isPrivate === null && safePassage === null) {
      log.warn(scope, "Rejected: no settings given", base);
      await interaction.editReply("Choose at least one setting to change.");
      return;
    }
    let updated = await updateCommunity(community.id, {
      ...(isPrivate !== null && { is_private: isPrivate }),
      ...(safePassage !== null && { safe_passage_enabled: safePassage }),
    });
    // A private community needs its member role so sheriffs can invite people.
    if (updated.is_private) {
      updated = (await ensureMemberRole(guild, updated)).community;
    }
    await refreshCommunityPermissions(guild, updated);
    const summary = `Access: ${updated.is_private ? "private" : "public"} · Safe passage: ${updated.safe_passage_enabled ? "allowed" : "not allowed"}`;
    await logCommunityAction(guild, updated, {
      action: "Settings changed",
      actor: interaction.user,
      extra: [{ name: "Now", value: summary }],
    });
    await interaction.editReply(`✅ Updated **${updated.name}**. ${summary}`);
    return;
  }

  if (subcommand === "archive") {
    if (community.status === "archived") {
      log.warn(scope, "Rejected: already archived", { ...base, community: community.id });
      await interaction.editReply(`**${community.name}** is already archived.`);
      return;
    }
    const reason = interaction.options.getString("reason");
    await archiveCommunity(guild, community);
    await logCommunityAction(guild, community, {
      action: "Community archived",
      actor: interaction.user,
      reason,
    });
    await interaction.editReply(
      `✅ Archived **${community.name}**. Its sheriff role was removed and will be given back to its sheriffs on restore.`
    );
    return;
  }

  if (subcommand === "restore") {
    if (community.status === "active") {
      log.warn(scope, "Rejected: already active", { ...base, community: community.id });
      await interaction.editReply(`**${community.name}** is already active.`);
      return;
    }
    const restored = await restoreCommunity(guild, community);
    await logCommunityAction(guild, restored, {
      action: "Community restored",
      actor: interaction.user,
    });
    await interaction.editReply(
      `✅ Restored **${community.name}**: ${describeChannels(restored)}.`
    );
  }
}
