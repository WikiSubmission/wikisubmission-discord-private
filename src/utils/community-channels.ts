import {
  AutocompleteInteraction,
  CategoryChannel,
  ChannelType,
  EmbedBuilder,
  Guild,
  GuildBasedChannel,
  GuildMember,
  Interaction,
  OverwriteType,
  PermissionFlagsBits,
  PermissionOverwriteOptions,
  PermissionsBitField,
  SnowflakeUtil,
  TextChannel,
  VoiceChannel,
} from "discord.js";
import { Database } from "../types/generated/database.types";
import { authenticateMember } from "./authenticate-member";
import { getChannel } from "./get-channel";
import { getRole } from "./get-role";
import { getSupabaseInternalClient } from "./get-supabase-client";
import { logError } from "./log-error";

type Tables = Database["internal"]["Tables"];
export type Community = Tables["ws_discord_communities"]["Row"];
export type CommunityMember = Tables["ws_discord_community_members"]["Row"];
export type CommunityMemberPatch = Partial<
  Pick<
    CommunityMember,
    "blocked" | "invited" | "safe_passage" | "timeout_until"
  >
>;

export const COMMUNITY_CATEGORY_NAME = "Spaces";
export const ARCHIVE_CATEGORY_NAME = "Archived Communities";
export const REQUEST_CHANNEL_NAME = "community-requests";
export const COMMUNITY_NAME_MAX_LENGTH = 40;
// Role names allowed to review requests and run /community-admin.
// TEMP(testing): Developer is allowed for testing. Remove it when done.
export const COMMUNITY_REVIEWER_ROLES = ["Admin", "Developer"];

const P = PermissionFlagsBits;
const NONE = BigInt(0);
const ALL = PermissionsBitField.All;
const invert = (bits: bigint) => bits ^ ALL;

// [Permission sets]
const SHERIFF_TEXT = [
  P.ViewChannel,
  P.SendMessages,
  P.ReadMessageHistory,
  P.ManageMessages,
  P.ManageThreads,
  P.EmbedLinks,
  P.AttachFiles,
  P.AddReactions,
];
const SHERIFF_VOICE = [
  P.ViewChannel,
  P.Connect,
  P.Speak,
  P.Stream,
  P.UseVAD,
  P.MuteMembers,
  P.DeafenMembers,
  P.MoveMembers,
  P.SendMessages,
  P.ReadMessageHistory,
  P.ManageMessages,
];
// The bot keeps control of every community channel, private or archived.
const BOT_TEXT = [
  P.ViewChannel,
  P.ManageChannels,
  P.ManageRoles,
  P.SendMessages,
  P.EmbedLinks,
  P.ReadMessageHistory,
  P.ManageMessages,
];
const BOT_VOICE = [
  P.ViewChannel,
  P.ManageChannels,
  P.ManageRoles,
  P.Connect,
  P.MoveMembers,
];
const ACCESS_TEXT = [P.ViewChannel, P.ReadMessageHistory];
const ACCESS_VOICE = [P.ViewChannel, P.Connect, P.ReadMessageHistory];
// Jailed members usually lose these server-wide, so safe passage gives them back.
const PARTICIPATE_TEXT = [
  P.SendMessages,
  P.SendMessagesInThreads,
  P.AddReactions,
  P.AttachFiles,
  P.EmbedLinks,
];
const PARTICIPATE_VOICE = [P.Speak, P.Stream, P.UseVAD, P.SendMessages];
const TIMEOUT_TEXT = [
  P.SendMessages,
  P.SendMessagesInThreads,
  P.CreatePublicThreads,
  P.CreatePrivateThreads,
  P.AddReactions,
];
const TIMEOUT_VOICE = [
  P.Connect,
  P.Speak,
  P.Stream,
  P.SendMessages,
  P.AddReactions,
];
const BLOCKED = [P.ViewChannel, P.Connect, P.SendMessages];

type ChannelKind = "text" | "voice";
type Overwrite = {
  id: string;
  type: OverwriteType;
  allow: bigint;
  deny: bigint;
};

const combine = (flags: bigint[]) => flags.reduce((acc, f) => acc | f, NONE);

function mergeOverwrite(
  list: Overwrite[],
  id: string,
  type: OverwriteType,
  allow: bigint[] = [],
  deny: bigint[] = []
) {
  const allowBits = combine(allow);
  const denyBits = combine(deny);
  const existing = list.find((o) => o.id === id);
  if (existing) {
    existing.allow = (existing.allow & invert(denyBits)) | allowBits;
    existing.deny = (existing.deny & invert(allowBits)) | denyBits;
  } else {
    list.push({ id, type, allow: allowBits, deny: denyBits });
  }
}

// [Database]

function db() {
  return getSupabaseInternalClient();
}

export async function getCommunity(id: number): Promise<Community | null> {
  const { data, error } = await db()
    .from("ws_discord_communities")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function getCommunityByChannel(
  guildId: string,
  channelId: string
): Promise<Community | null> {
  const { data, error } = await db()
    .from("ws_discord_communities")
    .select("*")
    .eq("guild_id", guildId)
    .or(`text_channel_id.eq.${channelId},voice_channel_id.eq.${channelId}`)
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function listCommunities(
  guildId: string,
  statuses: string[] = ["active", "archived", "pending"]
): Promise<Community[]> {
  const { data, error } = await db()
    .from("ws_discord_communities")
    .select("*")
    .eq("guild_id", guildId)
    .in("status", statuses)
    .order("name");
  if (error) throw error;
  return data ?? [];
}

export async function findCommunityByName(
  guildId: string,
  name: string
): Promise<Community | null> {
  const { data, error } = await db()
    .from("ws_discord_communities")
    .select("*")
    .eq("guild_id", guildId)
    .ilike("name", name.replace(/[%_\\]/g, "\\$&"))
    .neq("status", "denied")
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function insertCommunity(
  values: Tables["ws_discord_communities"]["Insert"]
): Promise<Community> {
  const { data, error } = await db()
    .from("ws_discord_communities")
    .insert(values)
    .select("*")
    .single();
  if (error) throw error;
  return data;
}

export async function updateCommunity(
  id: number,
  values: Tables["ws_discord_communities"]["Update"]
): Promise<Community> {
  const { data, error } = await db()
    .from("ws_discord_communities")
    .update(values)
    .eq("id", id)
    .select("*")
    .single();
  if (error) throw error;
  return data;
}

/**
 * Marks a pending request as being reviewed. Returns null if another admin
 * got to it first, so the same request is never provisioned twice.
 */
export async function claimPendingRequest(
  id: number,
  reviewerId: string
): Promise<Community | null> {
  const { data, error } = await db()
    .from("ws_discord_communities")
    .update({
      reviewed_by_id: reviewerId,
      reviewed_at: new Date().toISOString(),
    })
    .eq("id", id)
    .eq("status", "pending")
    .is("reviewed_by_id", null)
    .select("*")
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function releasePendingRequest(id: number): Promise<void> {
  await db()
    .from("ws_discord_communities")
    .update({ reviewed_by_id: null, reviewed_at: null })
    .eq("id", id)
    .eq("status", "pending");
}

export async function getMemberStates(
  communityId: number
): Promise<CommunityMember[]> {
  const { data, error } = await db()
    .from("ws_discord_community_members")
    .select("*")
    .eq("community_id", communityId);
  if (error) throw error;
  return data ?? [];
}

export async function getMemberState(
  communityId: number,
  userId: string
): Promise<CommunityMember | null> {
  const { data, error } = await db()
    .from("ws_discord_community_members")
    .select("*")
    .eq("community_id", communityId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

function isTimedOut(state: Pick<CommunityMember, "timeout_until">): boolean {
  return (
    !!state.timeout_until &&
    new Date(state.timeout_until).getTime() > Date.now()
  );
}

function isEmptyState(state: CommunityMember): boolean {
  return (
    !state.blocked &&
    !state.invited &&
    !state.safe_passage &&
    !isTimedOut(state)
  );
}

// [Permission building]

function memberOverwrite(
  state: CommunityMember,
  kind: ChannelKind
): Overwrite | null {
  if (state.blocked) {
    return {
      id: state.user_id,
      type: OverwriteType.Member,
      allow: NONE,
      deny: combine(BLOCKED),
    };
  }

  let allow = NONE;
  let deny = NONE;
  if (state.invited || state.safe_passage) {
    allow |= combine(kind === "text" ? ACCESS_TEXT : ACCESS_VOICE);
  }
  if (state.safe_passage) {
    allow |= combine(kind === "text" ? PARTICIPATE_TEXT : PARTICIPATE_VOICE);
  }
  if (isTimedOut(state)) {
    deny = combine(kind === "text" ? TIMEOUT_TEXT : TIMEOUT_VOICE);
    allow &= invert(deny);
  }

  if (allow === NONE && deny === NONE) return null;
  return { id: state.user_id, type: OverwriteType.Member, allow, deny };
}

function toOptions(overwrite: Overwrite): PermissionOverwriteOptions {
  const options: PermissionOverwriteOptions = {};
  for (const [name, bit] of Object.entries(PermissionFlagsBits)) {
    if (overwrite.allow & bit)
      options[name as keyof PermissionOverwriteOptions] = true;
    else if (overwrite.deny & bit)
      options[name as keyof PermissionOverwriteOptions] = false;
  }
  return options;
}

function buildActiveOverwrites(
  guild: Guild,
  community: Community,
  kind: ChannelKind,
  category: CategoryChannel,
  members: CommunityMember[]
): Overwrite[] {
  // Start from the category, so admins set the server-wide baseline there.
  const list: Overwrite[] = category.permissionOverwrites.cache.map((o) => ({
    id: o.id,
    type: o.type,
    allow: o.allow.bitfield,
    deny: o.deny.bitfield,
  }));

  if (community.is_private) {
    // Any role's allow beats the @everyone deny, so the access copied from
    // the category has to go too. Sheriffs, invited members and the bot are
    // added below; Administrator still sees everything.
    const access = combine([P.ViewChannel, P.Connect]);
    for (const overwrite of list) overwrite.allow &= invert(access);
    mergeOverwrite(list, guild.id, OverwriteType.Role, [], [P.ViewChannel]);
  }

  // Jailed and unverified members stay out unless given safe passage.
  for (const roleName of ["Jail", "Unverified"]) {
    const role = getRole(roleName, guild);
    if (role)
      mergeOverwrite(list, role.id, OverwriteType.Role, [], [P.ViewChannel]);
  }

  if (community.sheriff_role_id) {
    mergeOverwrite(
      list,
      community.sheriff_role_id,
      OverwriteType.Role,
      kind === "text" ? SHERIFF_TEXT : SHERIFF_VOICE
    );
  }

  if (guild.members.me) {
    mergeOverwrite(
      list,
      guild.members.me.id,
      OverwriteType.Member,
      kind === "text" ? BOT_TEXT : BOT_VOICE
    );
  }

  for (const state of members) {
    const overwrite = memberOverwrite(state, kind);
    if (overwrite) {
      // Member state replaces anything inherited for that member.
      const index = list.findIndex((o) => o.id === overwrite.id);
      if (index >= 0) list.splice(index, 1);
      list.push(overwrite);
    }
  }

  return limitToBot(guild, list);
}

function buildArchivedOverwrites(guild: Guild, kind: ChannelKind): Overwrite[] {
  const list: Overwrite[] = [];
  mergeOverwrite(list, guild.id, OverwriteType.Role, [], [P.ViewChannel]);
  if (guild.members.me) {
    mergeOverwrite(
      list,
      guild.members.me.id,
      OverwriteType.Member,
      kind === "text" ? BOT_TEXT : BOT_VOICE
    );
  }
  return limitToBot(guild, list);
}

/**
 * Discord rejects an overwrite that allows or denies a permission the bot
 * doesn't hold server-wide, and only lets Administrator bots set Manage
 * Permissions (ManageRoles) on a channel. Drops those bits so channel setup
 * still works, and logs what was left out so an admin can grant it to the bot.
 */
function limitToBot(guild: Guild, list: Overwrite[]): Overwrite[] {
  const me = guild.members.me;
  if (!me || me.permissions.has(P.Administrator)) return list;
  const held = me.permissions.bitfield & invert(P.ManageRoles);
  let dropped = NONE;
  const limited = list.map((o) => {
    dropped |= (o.allow | o.deny) & invert(held);
    return { ...o, allow: o.allow & held, deny: o.deny & held };
  });
  if (dropped !== NONE) {
    console.warn(
      `[community-channels] The bot lacks these permissions, so they were left out of channel overwrites: ${new PermissionsBitField(dropped).toArray().join(", ")}`
    );
  }
  return limited;
}

// [Discord resources]

async function getOrCreateCategory(
  guild: Guild,
  name: string
): Promise<CategoryChannel> {
  const existing = guild.channels.cache.find(
    (c): c is CategoryChannel =>
      c.type === ChannelType.GuildCategory && c.name === name
  );
  if (existing) return existing;
  return guild.channels.create({
    name,
    type: ChannelType.GuildCategory,
    reason: "Community channels",
  });
}

export async function getCommunityChannels(
  guild: Guild,
  community: Community
): Promise<{ text: TextChannel | null; voice: VoiceChannel | null }> {
  const fetchChannel = async (id: string | null) =>
    id ? await guild.channels.fetch(id).catch(() => null) : null;
  const text = await fetchChannel(community.text_channel_id);
  const voice = await fetchChannel(community.voice_channel_id);
  return {
    text: text?.type === ChannelType.GuildText ? text : null,
    voice: voice?.type === ChannelType.GuildVoice ? voice : null,
  };
}

export function toTextChannelName(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^\p{L}\p{N}\s-]/gu, "")
      .trim()
      .replace(/[\s-]+/g, "-")
      .slice(0, 90) || "community"
  );
}

export function sheriffRoleName(name: string): string {
  return `Sheriff: ${name}`.slice(0, 100);
}

/**
 * Creates the Sheriff role and both channels for a community, assigns the
 * owners, and marks the row active. Rolls back any Discord resources it made
 * if a later step fails.
 */
export async function provisionCommunity(
  guild: Guild,
  community: Community,
  ownerIds: string[],
  reviewerId: string
): Promise<Community> {
  const created: { delete: (reason?: string) => Promise<unknown> }[] = [];
  try {
    const category = await getOrCreateCategory(guild, COMMUNITY_CATEGORY_NAME);
    const role = await guild.roles.create({
      name: sheriffRoleName(community.name),
      mentionable: false,
      hoist: false,
      reason: `Community channels: ${community.name}`,
    });
    created.push(role);

    const draft: Community = { ...community, sheriff_role_id: role.id };
    const text = await guild.channels.create({
      name: toTextChannelName(community.name),
      type: ChannelType.GuildText,
      parent: category,
      topic: community.purpose.slice(0, 1024),
      permissionOverwrites: buildActiveOverwrites(
        guild,
        draft,
        "text",
        category,
        []
      ),
      reason: `Community channels: ${community.name}`,
    });
    created.push(text);
    const voice = await guild.channels.create({
      name: community.name.slice(0, 100),
      type: ChannelType.GuildVoice,
      parent: category,
      permissionOverwrites: buildActiveOverwrites(
        guild,
        draft,
        "voice",
        category,
        []
      ),
      reason: `Community channels: ${community.name}`,
    });
    created.push(voice);

    const updated = await updateCommunity(community.id, {
      status: "active",
      sheriff_role_id: role.id,
      text_channel_id: text.id,
      voice_channel_id: voice.id,
      reviewed_by_id: reviewerId,
      reviewed_at: new Date().toISOString(),
    });

    const assigned: string[] = [];
    for (const ownerId of new Set(ownerIds)) {
      const owner = await guild.members.fetch(ownerId).catch(() => null);
      if (!owner) continue;
      await owner.roles.add(role, `Sheriff of ${community.name}`).catch((e) => {
        logError(e, __filename);
      });
      assigned.push(ownerId);
    }

    await text
      .send({
        embeds: [
          new EmbedBuilder()
            .setTitle(`Welcome to ${community.name}`)
            .setDescription(community.purpose)
            .addFields({
              name: "Sheriffs",
              value: assigned.length
                ? assigned.map((id) => `<@${id}>`).join(", ")
                : "None yet",
            })
            .setFooter({
              text: "Discord and server-wide rules still apply here. Sheriffs can add channel rules with /sheriff rules.",
            })
            .setColor("DarkGold"),
        ],
        allowedMentions: { parse: [] },
      })
      .catch((e) => logError(e, __filename));

    return updated;
  } catch (error) {
    for (const resource of created.reverse()) {
      await resource
        .delete("Rolling back failed community setup")
        .catch((e) => logError(e, __filename));
    }
    throw error;
  }
}

/** Rewrites every overwrite on both channels from the stored state. */
export async function refreshCommunityPermissions(
  guild: Guild,
  community: Community
): Promise<void> {
  const { text, voice } = await getCommunityChannels(guild, community);
  if (community.status === "archived") {
    await text?.permissionOverwrites.set(
      buildArchivedOverwrites(guild, "text"),
      "Community archived"
    );
    await voice?.permissionOverwrites.set(
      buildArchivedOverwrites(guild, "voice"),
      "Community archived"
    );
    return;
  }

  const category = await getOrCreateCategory(guild, COMMUNITY_CATEGORY_NAME);
  const members = await getMemberStates(community.id);
  await text?.permissionOverwrites.set(
    buildActiveOverwrites(guild, community, "text", category, members),
    "Community permissions refreshed"
  );
  await voice?.permissionOverwrites.set(
    buildActiveOverwrites(guild, community, "voice", category, members),
    "Community permissions refreshed"
  );
}

/**
 * Saves a change to one member's state in a community and rebuilds that
 * member's overwrite on both channels.
 */
export async function applyMemberAccess(
  guild: Guild,
  community: Community,
  userId: string,
  patch: CommunityMemberPatch,
  actorId: string | null
): Promise<CommunityMember> {
  const current = await getMemberState(community.id, userId);
  const next: CommunityMember = {
    community_id: community.id,
    user_id: userId,
    blocked: current?.blocked ?? false,
    invited: current?.invited ?? false,
    safe_passage: current?.safe_passage ?? false,
    timeout_until: current?.timeout_until ?? null,
    updated_at: new Date().toISOString(),
    updated_by_id: actorId,
    ...patch,
  };
  if (next.timeout_until && !isTimedOut(next)) next.timeout_until = null;

  if (isEmptyState(next)) {
    const { error } = await db()
      .from("ws_discord_community_members")
      .delete()
      .eq("community_id", community.id)
      .eq("user_id", userId);
    if (error) throw error;
  } else {
    const { error } = await db()
      .from("ws_discord_community_members")
      .upsert(next, { onConflict: "community_id,user_id" });
    if (error) throw error;
  }

  scheduleTimeoutExpiry(guild, community.id, userId, next.timeout_until);
  if (community.status !== "active") return next;

  const { text, voice } = await getCommunityChannels(guild, community);
  for (const [channel, kind] of [
    [text, "text"],
    [voice, "voice"],
  ] as const) {
    if (!channel) continue;
    const overwrite = memberOverwrite(next, kind);
    if (overwrite) {
      const [limited] = limitToBot(guild, [overwrite]);
      await channel.permissionOverwrites.create(userId, toOptions(limited), {
        type: OverwriteType.Member,
        reason: `Community access updated by ${actorId ?? "system"}`,
      });
    } else if (channel.permissionOverwrites.cache.has(userId)) {
      await channel.permissionOverwrites.delete(
        userId,
        "Community access cleared"
      );
    }
  }

  return next;
}

export async function archiveCommunity(
  guild: Guild,
  community: Community
): Promise<Community> {
  const archive = await getOrCreateCategory(guild, ARCHIVE_CATEGORY_NAME);
  const updated = await updateCommunity(community.id, {
    status: "archived",
    archived_at: new Date().toISOString(),
  });
  const { text, voice } = await getCommunityChannels(guild, updated);
  await text?.setParent(archive, { lockPermissions: false });
  await voice?.setParent(archive, { lockPermissions: false });
  // Nobody stays in a closed voice channel.
  if (voice) {
    for (const member of voice.members.values()) {
      await member.voice.disconnect("Community archived").catch(() => null);
    }
  }
  await refreshCommunityPermissions(guild, updated);
  return updated;
}

export async function restoreCommunity(
  guild: Guild,
  community: Community
): Promise<Community> {
  const category = await getOrCreateCategory(guild, COMMUNITY_CATEGORY_NAME);
  const updated = await updateCommunity(community.id, {
    status: "active",
    archived_at: null,
  });
  const { text, voice } = await getCommunityChannels(guild, updated);
  await text?.setParent(category, { lockPermissions: false });
  await voice?.setParent(category, { lockPermissions: false });
  await refreshCommunityPermissions(guild, updated);
  return updated;
}

// [Authorization]

export function isSheriff(member: GuildMember, community: Community): boolean {
  return (
    !!community.sheriff_role_id &&
    member.roles.cache.has(community.sheriff_role_id)
  );
}

export function canManageCommunity(
  member: GuildMember,
  community: Community
): boolean {
  return (
    isSheriff(member, community) || authenticateMember(member, "MOD_AND_ABOVE")
  );
}

/** Returns why the actor may not moderate the target, or null if they may. */
export function targetRestriction(
  actor: GuildMember,
  target: GuildMember,
  community: Community
): string | null {
  if (target.id === actor.id) return "You can't use this on yourself.";
  if (target.user.bot) return "Bots can't be moderated with sheriff commands.";
  if (authenticateMember(target, "MOD_AND_ABOVE")) {
    return "Server staff can't be moderated with sheriff commands.";
  }
  if (
    isSheriff(target, community) &&
    !authenticateMember(actor, "MOD_AND_ABOVE")
  ) {
    return "Only server staff can moderate another sheriff of this community.";
  }
  return null;
}

// [Interaction helpers]

/**
 * Finds the community an interaction refers to: the `community` option if
 * given, otherwise the channel it was used in.
 */
export async function resolveCommunity(
  interaction: Interaction,
  optionValue: string | null
): Promise<Community | null> {
  if (!interaction.guildId) return null;
  if (optionValue) {
    const id = Number(optionValue);
    if (!Number.isInteger(id)) {
      return findCommunityByName(interaction.guildId, optionValue);
    }
    const community = await getCommunity(id);
    return community?.guild_id === interaction.guildId ? community : null;
  }
  if (!interaction.channelId) return null;
  return getCommunityByChannel(interaction.guildId, interaction.channelId);
}

export async function autocompleteCommunities(
  interaction: AutocompleteInteraction,
  options: { statuses: string[]; sheriffOnly: boolean }
): Promise<void> {
  if (!interaction.guild) return interaction.respond([]);
  const member = await interaction.guild.members
    .fetch(interaction.user.id)
    .catch(() => null);
  if (!member) return interaction.respond([]);

  const query = String(interaction.options.getFocused()).toLowerCase();
  const isStaff = authenticateMember(member, "MOD_AND_ABOVE");
  const communities = await listCommunities(
    interaction.guild.id,
    options.statuses
  );

  await interaction.respond(
    communities
      .filter((c) => !options.sheriffOnly || isStaff || isSheriff(member, c))
      .filter((c) => c.name.toLowerCase().includes(query))
      .slice(0, 25)
      .map((c) => ({
        name: `${c.name}${c.status !== "active" ? ` (${c.status})` : ""}`,
        value: String(c.id),
      }))
  );
}

export async function logCommunityAction(
  guild: Guild,
  community: Community,
  details: {
    action: string;
    actor: { id: string; username: string; displayAvatarURL: () => string };
    target?: GuildMember | null;
    reason?: string | null;
    extra?: { name: string; value: string }[];
  }
): Promise<void> {
  const staffLog = getChannel("staff-log", "text", guild);
  if (!staffLog) return;
  const embed = new EmbedBuilder()
    .setAuthor({ name: `Community: ${community.name}` })
    .setDescription(details.action)
    .setFooter({
      text: details.actor.username,
      iconURL: details.actor.displayAvatarURL(),
    })
    .setTimestamp(Date.now())
    .setColor("DarkGold");
  if (details.target) {
    embed.addFields({
      name: "Member",
      value: `<@${details.target.id}> (${details.target.user.username})`,
    });
  }
  if (details.reason)
    embed.addFields({ name: "Reason", value: details.reason });
  if (details.extra) embed.addFields(details.extra);
  await staffLog
    .send({ embeds: [embed], allowedMentions: { parse: [] } })
    .catch((e) => logError(e, __filename));
}

export function describeChannels(community: Community): string {
  const parts = [
    community.text_channel_id ? `<#${community.text_channel_id}>` : null,
    community.voice_channel_id ? `<#${community.voice_channel_id}>` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : "No channels";
}

export function lastActivity(channel: GuildBasedChannel | null): number | null {
  if (!channel || !("lastMessageId" in channel) || !channel.lastMessageId) {
    return null;
  }
  return SnowflakeUtil.timestampFrom(channel.lastMessageId);
}

// [Background upkeep]

/** Drops safe passage everywhere once a member leaves jail. */
export async function clearSafePassage(
  guild: Guild,
  userId: string
): Promise<void> {
  const { data, error } = await db()
    .from("ws_discord_community_members")
    .select("community_id")
    .eq("user_id", userId)
    .eq("safe_passage", true);
  if (error) throw error;

  for (const row of data ?? []) {
    const community = await getCommunity(row.community_id);
    if (!community || community.guild_id !== guild.id) continue;
    await applyMemberAccess(
      guild,
      community,
      userId,
      { safe_passage: false },
      null
    );
  }
}

// One timer per active channel timeout, so it ends on time without polling.
const timeoutTimers = new Map<string, NodeJS.Timeout>();
// setTimeout overflows past ~24.8 days; the hourly sweep re-arms longer ones.
const MAX_TIMER_MS = 2_147_000_000;

function timerKey(communityId: number, userId: string): string {
  return `${communityId}:${userId}`;
}

export function scheduleTimeoutExpiry(
  guild: Guild,
  communityId: number,
  userId: string,
  timeoutUntil: string | null
): void {
  const key = timerKey(communityId, userId);
  const existing = timeoutTimers.get(key);
  if (existing) clearTimeout(existing);
  timeoutTimers.delete(key);
  if (!timeoutUntil) return;

  const delay = new Date(timeoutUntil).getTime() - Date.now();
  if (delay > MAX_TIMER_MS) return;
  timeoutTimers.set(
    key,
    setTimeout(
      () => {
        timeoutTimers.delete(key);
        liftTimeout(guild, communityId, userId).catch((e) =>
          logError(e, __filename)
        );
      },
      Math.max(delay, 0) + 1000
    )
  );
}

async function liftTimeout(
  guild: Guild,
  communityId: number,
  userId: string
): Promise<void> {
  const state = await getMemberState(communityId, userId);
  // Skip if the timeout was lifted or extended since the timer was set.
  if (!state?.timeout_until || isTimedOut(state)) return;
  const community = await getCommunity(communityId);
  if (!community || community.guild_id !== guild.id) return;
  await applyMemberAccess(
    guild,
    community,
    userId,
    { timeout_until: null },
    null
  );
}

/**
 * Lifts channel timeouts that have run out and arms timers for the rest.
 * Runs at startup and then hourly as a safety net for the timers.
 */
export async function syncCommunityTimeouts(guild: Guild): Promise<void> {
  const { data, error } = await db()
    .from("ws_discord_community_members")
    .select("community_id, user_id, timeout_until")
    .not("timeout_until", "is", null);
  if (error) throw error;

  for (const row of data ?? []) {
    try {
      if (new Date(row.timeout_until!).getTime() <= Date.now()) {
        await liftTimeout(guild, row.community_id, row.user_id);
      } else {
        scheduleTimeoutExpiry(
          guild,
          row.community_id,
          row.user_id,
          row.timeout_until
        );
      }
    } catch (e) {
      logError(e, __filename);
    }
  }
}
