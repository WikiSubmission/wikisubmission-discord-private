import {
  ActionRowBuilder,
  APIApplicationCommandBasicOption,
  ApplicationCommandOptionType,
  ChatInputCommandInteraction,
  EmbedBuilder,
  GuildMember,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { WSlashCommand } from "../types/w-slash-command";
import {
  Community,
  CommunityMemberPatch,
  applyMemberAccess,
  autocompleteCommunities,
  canManageCommunity,
  getCommunityChannels,
  getMemberState,
  getMemberStates,
  logCommunityAction,
  resolveCommunity,
  targetRestriction,
  updateCommunity,
} from "../utils/community-channels";
import { communityLog as log, interactionFields } from "../utils/community-log";
import { getRole } from "../utils/get-role";

const communityOption: APIApplicationCommandBasicOption = {
  name: "community",
  description: "Which community (defaults to the channel you're in)",
  type: ApplicationCommandOptionType.String,
  required: false,
  autocomplete: true,
};
const userOption = (description: string): APIApplicationCommandBasicOption => ({
  name: "user",
  description,
  type: ApplicationCommandOptionType.User,
  required: true,
});
const reasonOption: APIApplicationCommandBasicOption = {
  name: "reason",
  description: "Shown in the staff log",
  type: ApplicationCommandOptionType.String,
  required: false,
  max_length: 300,
};

const TIMEOUT_CHOICES = [
  { name: "5 minutes", value: 5 },
  { name: "15 minutes", value: 15 },
  { name: "1 hour", value: 60 },
  { name: "6 hours", value: 360 },
  { name: "1 day", value: 1440 },
  { name: "1 week", value: 10080 },
];

type MemberAction = {
  description: string;
  userDescription: string;
  extraOptions?: APIApplicationCommandBasicOption[];
  privateOnly?: boolean;
};

const MEMBER_ACTIONS: Record<string, MemberAction> = {
  block: {
    description: "Remove a member's access to your channels",
    userDescription: "The member to block",
  },
  unblock: {
    description: "Give a blocked member their access back",
    userDescription: "The member to unblock",
  },
  timeout: {
    description: "Stop a member from talking in your channels for a while",
    userDescription: "The member to time out",
    extraOptions: [
      {
        name: "duration",
        description: "How long",
        type: ApplicationCommandOptionType.Integer,
        required: true,
        choices: TIMEOUT_CHOICES,
      },
    ],
  },
  untimeout: {
    description: "End a member's channel timeout early",
    userDescription: "The member to release",
  },
  "safe-passage": {
    description:
      "Let a jailed member into your channels (they stay jailed elsewhere)",
    userDescription: "The jailed member",
  },
  "revoke-passage": {
    description: "Take away a jailed member's safe passage",
    userDescription: "The member",
  },
  invite: {
    description: "Give a member access to your private channels",
    userDescription: "The member to invite",
    privateOnly: true,
  },
  uninvite: {
    description: "Remove a member's invite to your private channels",
    userDescription: "The member to remove",
    privateOnly: true,
  },
};

export default function Command(): WSlashCommand {
  return {
    name: "sheriff",
    description: "Moderate the community channels you are a sheriff of",
    disabled_in_dm: true,
    options: [
      ...Object.entries(MEMBER_ACTIONS).map(([name, action]) => ({
        name,
        description: action.description,
        type: ApplicationCommandOptionType.Subcommand as const,
        options: [
          userOption(action.userDescription),
          ...(action.extraOptions ?? []),
          reasonOption,
          communityOption,
        ],
      })),
      {
        name: "rules",
        description: "Set the rules for your channels (posted and pinned)",
        type: ApplicationCommandOptionType.Subcommand,
        options: [communityOption],
      },
      {
        name: "list",
        description:
          "See who is blocked, timed out, invited or has safe passage",
        type: ApplicationCommandOptionType.Subcommand,
        options: [communityOption],
      },
    ],
    autocomplete: (interaction) =>
      autocompleteCommunities(interaction, {
        statuses: ["active"],
        sheriffOnly: true,
      }),
    execute: async (interaction) => {
      if (!interaction.isChatInputCommand() || !interaction.guild) return;
      const subcommand = interaction.options.getSubcommand();
      const scope = `/sheriff ${subcommand}`;
      const base = interactionFields(interaction);
      log.info(scope, "Command received", {
        ...base,
        options: interaction.options.data[0]?.options?.map(
          (o) => `${o.name}=${o.value}`
        ),
      });

      try {
        // The rules modal must be the first response, so it can't be deferred.
        if (subcommand !== "rules") {
          await interaction.deferReply({ flags: ["Ephemeral"] });
        }

        const respond = async (content: string) => {
          if (interaction.deferred || interaction.replied) {
            await interaction.editReply(content);
          } else {
            await interaction.reply({ content, flags: ["Ephemeral"] });
          }
        };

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
          await respond(
            "Use this inside your community's channel, or pick the community option."
          );
          return;
        }
        const actor =
          interaction.member instanceof GuildMember
            ? interaction.member
            : await interaction.guild.members.fetch(interaction.user.id);
        if (!canManageCommunity(actor, community)) {
          log.warn(scope, "Rejected: not a sheriff", {
            ...base,
            community: community.id,
          });
          await respond(`You aren't a sheriff of **${community.name}**.`);
          return;
        }

        if (subcommand === "rules") {
          await editRules(interaction, community, actor);
          return;
        }
        if (subcommand === "list") {
          await interaction.editReply({ embeds: [await buildList(community)] });
          return;
        }

        const message = await runMemberAction(
          interaction,
          subcommand,
          community,
          actor
        );
        log.info(scope, "Command finished", {
          ...base,
          community: community.id,
          result: message,
        });
        await interaction.editReply(message);
      } catch (error) {
        log.error(scope, "Command failed", error, base);
        const content = "`Internal Server Error`";
        if (interaction.deferred || interaction.replied) {
          await interaction.editReply(content).catch(() => null);
        } else {
          await interaction
            .reply({ content, flags: ["Ephemeral"] })
            .catch(() => null);
        }
      }
    },
  };
}

async function runMemberAction(
  interaction: ChatInputCommandInteraction,
  subcommand: string,
  community: Community,
  actor: GuildMember
): Promise<string> {
  const guild = interaction.guild!;
  const action = MEMBER_ACTIONS[subcommand];
  if (!action) return "Unknown action.";

  const user = interaction.options.getUser("user", true);
  const reason = interaction.options.getString("reason");
  const scope = `/sheriff ${subcommand}`;
  const base = {
    ...interactionFields(interaction),
    community: community.id,
    target: user.id,
  };
  const target = await guild.members.fetch(user.id).catch((e) => {
    log.warn(scope, "Could not fetch target member", {
      ...base,
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  });
  if (!target) return "That member isn't in the server.";

  const restriction = targetRestriction(actor, target, community);
  if (restriction) return restriction;
  if (action.privateOnly && !community.is_private) {
    log.warn(scope, "Rejected: private-only action on public community", base);
    return `**${community.name}** is public, so everyone already has access. Use block and unblock instead.`;
  }

  const state = await getMemberState(community.id, target.id);
  let patch: CommunityMemberPatch;
  let summary: string;
  let disconnect = false;
  log.info(scope, "Current member state", { ...base, state, reason });

  switch (subcommand) {
    case "block":
      if (state?.blocked) return `<@${target.id}> is already blocked.`;
      patch = { blocked: true };
      summary = `Blocked <@${target.id}> from **${community.name}**.`;
      disconnect = true;
      break;
    case "unblock":
      if (!state?.blocked) return `<@${target.id}> isn't blocked.`;
      patch = { blocked: false };
      summary = `Unblocked <@${target.id}> in **${community.name}**.`;
      break;
    case "timeout": {
      const minutes = interaction.options.getInteger("duration", true);
      const until = new Date(Date.now() + minutes * 60 * 1000);
      patch = { timeout_until: until.toISOString() };
      summary = `Timed out <@${target.id}> in **${community.name}** until <t:${Math.floor(until.getTime() / 1000)}:f>.`;
      disconnect = true;
      break;
    }
    case "untimeout":
      if (!state?.timeout_until) return `<@${target.id}> isn't timed out here.`;
      patch = { timeout_until: null };
      summary = `Ended the timeout for <@${target.id}> in **${community.name}**.`;
      break;
    case "safe-passage": {
      if (!community.safe_passage_enabled) {
        return `Safe passage isn't allowed in **${community.name}**. An admin can turn it on.`;
      }
      const jailRole = getRole("Jail", guild);
      if (!jailRole || !target.roles.cache.has(jailRole.id)) {
        return `<@${target.id}> isn't jailed, so they don't need safe passage.`;
      }
      if (state?.safe_passage)
        return `<@${target.id}> already has safe passage.`;
      patch = { safe_passage: true };
      summary = `Gave <@${target.id}> safe passage into **${community.name}**. They are still jailed everywhere else.`;
      break;
    }
    case "revoke-passage":
      if (!state?.safe_passage)
        return `<@${target.id}> doesn't have safe passage.`;
      patch = { safe_passage: false };
      summary = `Revoked safe passage for <@${target.id}> in **${community.name}**.`;
      disconnect = true;
      break;
    case "invite":
      if (state?.invited) return `<@${target.id}> is already invited.`;
      patch = { invited: true };
      summary = `Invited <@${target.id}> to **${community.name}**.`;
      break;
    case "uninvite":
      if (!state?.invited) return `<@${target.id}> isn't invited.`;
      patch = { invited: false };
      summary = `Removed <@${target.id}>'s invite to **${community.name}**.`;
      disconnect = true;
      break;
    default:
      return "Unknown action.";
  }

  await applyMemberAccess(guild, community, target.id, patch, actor.id);

  // [Kick them out of the voice channel if they just lost the right to be there]
  if (disconnect && target.voice.channelId === community.voice_channel_id) {
    await target.voice
      .disconnect(`Sheriff action in ${community.name}`)
      .then(() => log.info(scope, "Disconnected target from voice", base))
      .catch((e) => log.error(scope, "Failed to disconnect target", e, base));
  }

  await logCommunityAction(guild, community, {
    action: summary,
    actor: interaction.user,
    target,
    reason,
  });

  return `✅ ${summary}`;
}

async function buildList(community: Community): Promise<EmbedBuilder> {
  const states = await getMemberStates(community.id);
  const now = Date.now();
  const mention = (ids: string[]) =>
    ids.length
      ? ids
          .map((id) => `<@${id}>`)
          .join(", ")
          .slice(0, 1024)
      : "None";
  const timedOut = states.filter(
    (s) => s.timeout_until && new Date(s.timeout_until).getTime() > now
  );

  const embed = new EmbedBuilder()
    .setTitle(`${community.name}: member access`)
    .addFields(
      {
        name: "Blocked",
        value: mention(states.filter((s) => s.blocked).map((s) => s.user_id)),
      },
      {
        name: "Timed out",
        value: timedOut.length
          ? timedOut
              .map(
                (s) =>
                  `<@${s.user_id}> until <t:${Math.floor(new Date(s.timeout_until!).getTime() / 1000)}:f>`
              )
              .join("\n")
              .slice(0, 1024)
          : "None",
      },
      {
        name: "Safe passage",
        value: mention(
          states.filter((s) => s.safe_passage).map((s) => s.user_id)
        ),
      }
    )
    .setColor("DarkGold");
  if (community.is_private) {
    embed.addFields({
      name: "Invited",
      value: mention(states.filter((s) => s.invited).map((s) => s.user_id)),
    });
  }
  return embed;
}

async function editRules(
  interaction: ChatInputCommandInteraction,
  community: Community,
  actor: GuildMember
): Promise<void> {
  const guild = interaction.guild!;
  const modalId = `sheriff-rules:${interaction.id}`;
  const scope = "/sheriff rules";
  const base = { ...interactionFields(interaction), community: community.id };
  const input = new TextInputBuilder()
    .setCustomId("rules")
    .setLabel("Channel rules")
    .setStyle(TextInputStyle.Paragraph)
    .setMaxLength(3500)
    .setRequired(false)
    .setPlaceholder("Leave empty to remove the channel rules");
  if (community.rules) input.setValue(community.rules);

  await interaction.showModal(
    new ModalBuilder()
      .setCustomId(modalId)
      .setTitle(`Rules for ${community.name}`.slice(0, 45))
      .addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(input)
      )
  );

  const submission = await interaction
    .awaitModalSubmit({
      filter: (candidate) => candidate.customId === modalId,
      time: 15 * 60 * 1000,
    })
    .catch(() => null);
  if (!submission) {
    log.info(scope, "Rules modal not submitted (closed or timed out)", base);
    return;
  }
  await submission.deferReply({ flags: ["Ephemeral"] });

  const rules = submission.fields.getTextInputValue("rules").trim() || null;
  log.info(scope, "Rules submitted", {
    ...base,
    length: rules?.length ?? 0,
    existingMessage: community.rules_message_id,
  });
  const { text } = await getCommunityChannels(guild, community);
  let messageId = community.rules_message_id;

  if (text) {
    const existing = messageId
      ? await text.messages.fetch(messageId).catch(() => null)
      : null;
    if (!rules) {
      await existing
        ?.delete()
        .catch((e) => log.error(scope, "Failed to delete rules message", e, base));
      messageId = null;
    } else {
      const embed = new EmbedBuilder()
        .setTitle(`📜 ${community.name} rules`)
        .setDescription(rules)
        .setFooter({
          text: "Discord and server-wide rules also apply here.",
        })
        .setColor("DarkGold");
      if (existing) {
        await log.step(scope, "Edit rules message", { ...base, message: existing.id }, () =>
          existing.edit({ embeds: [embed] })
        );
      } else {
        const posted = await log.step(
          scope,
          "Post rules message",
          { ...base, channel: text.id },
          () => text.send({ embeds: [embed] }),
          (m) => ({ message: m.id })
        );
        await posted
          .pin()
          .catch((e) => log.error(scope, "Failed to pin rules message", e, base));
        messageId = posted.id;
      }
    }
  } else {
    log.warn(scope, "Text channel missing; rules saved but not posted", base);
  }

  await updateCommunity(community.id, { rules, rules_message_id: messageId });
  await logCommunityAction(guild, community, {
    action: rules ? "Channel rules updated" : "Channel rules removed",
    actor: actor.user,
  });
  await submission.editReply(
    rules ? "✅ Channel rules saved and pinned." : "✅ Channel rules removed."
  );
}
