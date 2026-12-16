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
import { Fields, communityLog as log } from "./community-log";
import { getChannel } from "./get-channel";
import { getRole } from "./get-role";
import { getSupabaseInternalClient } from "./get-supabase-client";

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

/** Runs a Supabase query with start, result and failure logged. */
function dbStep<T>(
  label: string,
  fields: Fields,
  run: () => PromiseLike<{ data: T; error: unknown }>,
  describe?: (data: T) => Fields
): Promise<T> {
  return log.step(
    "db",
    label,
    fields,
    async () => {
      const { data, error } = await run();
      if (error) throw error;
      return data;
    },
    describe
  );
}

const found = (row: { id?: number; status?: string } | null): Fields =>
  row ? { found: true, id: row.id, status: row.status } : { found: false };

export async function getCommunity(id: number): Promise<Community | null> {
  return dbStep(
    "getCommunity",
    { id },
    () =>
      db()
        .from("ws_discord_communities")
        .select("*")
        .eq("id", id)
        .maybeSingle(),
    found
  );
}

export async function getCommunityByChannel(
  guildId: string,
  channelId: string
): Promise<Community | null> {
  return dbStep(
    "getCommunityByChannel",
    { guild: guildId, channel: channelId },
    () =>
      db()
        .from("ws_discord_communities")
        .select("*")
        .eq("guild_id", guildId)
        .or(`text_channel_id.eq.${channelId},voice_channel_id.eq.${channelId}`)
        .limit(1)
        .maybeSingle(),
    found
  );
}

export async function listCommunities(
  guildId: string,
  statuses: string[] = ["active", "archived", "pending"]
): Promise<Community[]> {
  const data = await dbStep(
    "listCommunities",
    { guild: guildId, statuses },
    () =>
      db()
        .from("ws_discord_communities")
        .select("*")
        .eq("guild_id", guildId)
        .in("status", statuses)
        .order("name"),
    (rows) => ({ count: rows?.length ?? 0 })
  );
  return data ?? [];
}

export async function findCommunityByName(
  guildId: string,
  name: string
): Promise<Community | null> {
  return dbStep(
    "findCommunityByName",
    { guild: guildId, name },
    () =>
      db()
        .from("ws_discord_communities")
        .select("*")
        .eq("guild_id", guildId)
        .ilike("name", name.replace(/[%_\\]/g, "\\$&"))
        .neq("status", "denied")
        .limit(1)
        .maybeSingle(),
    found
  );
}

export async function insertCommunity(
  values: Tables["ws_discord_communities"]["Insert"]
): Promise<Community> {
  // .single() only returns null data alongside an error, which dbStep throws.
  const row = await dbStep(
    "insertCommunity",
    { values },
    () =>
      db().from("ws_discord_communities").insert(values).select("*").single(),
    found
  );
  return row as Community;
}

export async function updateCommunity(
  id: number,
  values: Tables["ws_discord_communities"]["Update"]
): Promise<Community> {
  // .single() only returns null data alongside an error, which dbStep throws.
  const row = await dbStep(
    "updateCommunity",
    { id, values },
    () =>
      db()
        .from("ws_discord_communities")
        .update(values)
        .eq("id", id)
        .select("*")
        .single(),
    found
  );
  return row as Community;
}

/**
 * Marks a pending request as being reviewed. Returns null if another admin
 * got to it first, so the same request is never provisioned twice.
 */
export async function claimPendingRequest(
  id: number,
  reviewerId: string
): Promise<Community | null> {
  return dbStep(
    "claimPendingRequest",
    { id, reviewer: reviewerId },
    () =>
      db()
        .from("ws_discord_communities")
        .update({
          reviewed_by_id: reviewerId,
          reviewed_at: new Date().toISOString(),
        })
        .eq("id", id)
        .eq("status", "pending")
        .is("reviewed_by_id", null)
        .select("*")
        .maybeSingle(),
    (row) => ({ claimed: !!row, guild: row?.guild_id })
  );
}

export async function releasePendingRequest(id: number): Promise<void> {
  await dbStep("releasePendingRequest", { id }, () =>
    db()
      .from("ws_discord_communities")
      .update({ reviewed_by_id: null, reviewed_at: null })
      .eq("id", id)
      .eq("status", "pending")
  );
}

export async function getMemberStates(
  communityId: number
): Promise<CommunityMember[]> {
  const data = await dbStep(
    "getMemberStates",
    { community: communityId },
    () =>
      db()
        .from("ws_discord_community_members")
        .select("*")
        .eq("community_id", communityId),
    (rows) => ({ count: rows?.length ?? 0 })
  );
  return data ?? [];
}

export async function getMemberState(
  communityId: number,
  userId: string
): Promise<CommunityMember | null> {
  return dbStep(
    "getMemberState",
    { community: communityId, user: userId },
    () =>
      db()
        .from("ws_discord_community_members")
        .select("*")
        .eq("community_id", communityId)
        .eq("user_id", userId)
        .maybeSingle(),
    (row) => ({ found: !!row, state: row })
  );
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

  const limited = limitToBot(guild, list);
  log.info("permissions", "Built active overwrites", {
    community: community.id,
    kind,
    private: community.is_private,
    sheriffRole: community.sheriff_role_id,
    memberStates: members.length,
    overwrites: describeOverwrites(guild, limited),
  });
  return limited;
}

/** Readable summary of overwrites for logs: target, allowed and denied names. */
function describeOverwrites(guild: Guild, list: Overwrite[]): string[] {
  return list.map((o) => {
    const target =
      o.id === guild.id
        ? "@everyone"
        : o.type === OverwriteType.Role
          ? `role:${guild.roles.cache.get(o.id)?.name ?? o.id}`
          : `member:${o.id}`;
    const allow = new PermissionsBitField(o.allow).toArray().join("|") || "-";
    const deny = new PermissionsBitField(o.deny).toArray().join("|") || "-";
    return `${target} allow=${allow} deny=${deny}`;
  });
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
  const limited = limitToBot(guild, list);
  log.info("permissions", "Built archived overwrites", {
    kind,
    overwrites: describeOverwrites(guild, limited),
  });
  return limited;
}

/**
 * Discord rejects an overwrite that allows or denies a permission the bot
 * doesn't hold server-wide, and only lets Administrator bots set Manage
 * Permissions (ManageRoles) on a channel. Drops those bits so channel setup
 * still works, and logs what was left out so an admin can grant it to the bot.
 */
function limitToBot(guild: Guild, list: Overwrite[]): Overwrite[] {
  const me = guild.members.me;
  if (!me) {
    log.warn("permissions", "Bot member is not cached; overwrites not limited", {
      guild: guild.id,
    });
    return list;
  }
  if (me.permissions.has(P.Administrator)) return list;
  const held = me.permissions.bitfield & invert(P.ManageRoles);
  let dropped = NONE;
  const limited = list.map((o) => {
    dropped |= (o.allow | o.deny) & invert(held);
    return { ...o, allow: o.allow & held, deny: o.deny & held };
  });
  // ManageRoles is always stripped for non-admin bots, even when held, so it
  // is not reported as missing.
  if (dropped & P.ManageRoles) {
    log.info("permissions", "Left ManageRoles out of overwrites (needs Administrator)", {
      guild: guild.id,
    });
    dropped &= invert(P.ManageRoles);
  }
  if (dropped !== NONE) {
    log.warn(
      "permissions",
      "The bot lacks these permissions, so they were left out of channel overwrites",
      {
        guild: guild.id,
        dropped: new PermissionsBitField(dropped).toArray(),
        botPermissions: me.permissions.toArray(),
      }
    );
  }
  return limited;
}

// [Discord resources]

/**
 * Checks the bot can create and edit channels in a category before any
 * Discord call is made, so a missing permission shows up as one clear log
 * line and error instead of a bare 403 halfway through setup.
 */
function assertBotCanManage(
  guild: Guild,
  category: CategoryChannel,
  scope: string
): void {
  const me = guild.members.me;
  if (!me) throw new Error("The bot's own member isn't cached in this server.");
  const inCategory = category.permissionsFor(me);
  const required = [
    ["ManageChannels (in category)", inCategory.has(P.ManageChannels)],
    ["ViewChannel (in category)", inCategory.has(P.ViewChannel)],
    ["ManageRoles (server-wide)", me.permissions.has(P.ManageRoles)],
  ] as const;
  const missing = required.filter(([, ok]) => !ok).map(([name]) => name);
  log.info(scope, "Bot permission check", {
    guild: guild.id,
    category: category.id,
    categoryName: category.name,
    botRoles: me.roles.cache.map((r) => r.name),
    serverWide: me.permissions.toArray(),
    inCategory: inCategory.toArray(),
    missing,
  });
  if (missing.length) {
    throw new Error(
      `The bot is missing permissions: ${missing.join(", ")}. Grant them to the bot's role (or on the "${category.name}" category).`
    );
  }
}

async function getOrCreateCategory(
  guild: Guild,
  name: string
): Promise<CategoryChannel> {
  const existing = guild.channels.cache.find(
    (c): c is CategoryChannel =>
      c.type === ChannelType.GuildCategory && c.name === name
  );
  if (existing) {
    log.info("discord", "Using existing category", {
      name,
      category: existing.id,
    });
    return existing;
  }
  return log.step(
    "discord",
    "Create category",
    { guild: guild.id, name },
    () =>
      guild.channels.create({
        name,
        type: ChannelType.GuildCategory,
        reason: "Community channels",
      }),
    (c) => ({ category: c.id })
  );
}

export async function getCommunityChannels(
  guild: Guild,
  community: Community
): Promise<{ text: TextChannel | null; voice: VoiceChannel | null }> {
  const fetchChannel = async (id: string | null, kind: ChannelKind) => {
    if (!id) return null;
    return guild.channels.fetch(id).catch((e) => {
      log.warn("discord", "Could not fetch community channel", {
        community: community.id,
        kind,
        channel: id,
        error: e instanceof Error ? e.message : String(e),
      });
      return null;
    });
  };
  const text = await fetchChannel(community.text_channel_id, "text");
  const voice = await fetchChannel(community.voice_channel_id, "voice");
  const result = {
    text: text?.type === ChannelType.GuildText ? text : null,
    voice: voice?.type === ChannelType.GuildVoice ? voice : null,
  };
  if (
    (community.text_channel_id && !result.text) ||
    (community.voice_channel_id && !result.voice)
  ) {
    log.warn("discord", "Community channel missing or wrong type", {
      community: community.id,
      textId: community.text_channel_id,
      textFound: !!result.text,
      textType: text?.type,
      voiceId: community.voice_channel_id,
      voiceFound: !!result.voice,
      voiceType: voice?.type,
    });
  }
  return result;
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
  const scope = "provision";
  const base = { community: community.id, name: community.name };
  log.info(scope, "Provisioning community", {
    ...base,
    guild: guild.id,
    private: community.is_private,
    owners: ownerIds,
    reviewer: reviewerId,
    botPermissions: guild.members.me?.permissions.toArray(),
  });
  const created: {
    label: string;
    id: string;
    delete: (reason?: string) => Promise<unknown>;
  }[] = [];
  try {
    const category = await getOrCreateCategory(guild, COMMUNITY_CATEGORY_NAME);
    assertBotCanManage(guild, category, scope);
    const role = await log.step(
      scope,
      "Create sheriff role",
      { ...base, roleName: sheriffRoleName(community.name) },
      () =>
        guild.roles.create({
          name: sheriffRoleName(community.name),
          mentionable: false,
          hoist: false,
          reason: `Community channels: ${community.name}`,
        }),
      (r) => ({ role: r.id })
    );
    created.push({ label: "role", id: role.id, delete: (r) => role.delete(r) });

    const draft: Community = { ...community, sheriff_role_id: role.id };
    const text = await log.step(
      scope,
      "Create text channel",
      { ...base, channelName: toTextChannelName(community.name) },
      () =>
        guild.channels.create({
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
        }),
      (c) => ({ channel: c.id })
    );
    created.push({ label: "text", id: text.id, delete: (r) => text.delete(r) });
    const voice = await log.step(
      scope,
      "Create voice channel",
      { ...base, channelName: community.name.slice(0, 100) },
      () =>
        guild.channels.create({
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
        }),
      (c) => ({ channel: c.id })
    );
    created.push({
      label: "voice",
      id: voice.id,
      delete: (r) => voice.delete(r),
    });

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
      const owner = await guild.members.fetch(ownerId).catch((e) => {
        log.warn(scope, "Owner not found in guild; skipping sheriff role", {
          ...base,
          owner: ownerId,
          error: e instanceof Error ? e.message : String(e),
        });
        return null;
      });
      if (!owner) continue;
      await owner.roles
        .add(role, `Sheriff of ${community.name}`)
        .then(() =>
          log.info(scope, "Assigned sheriff role", { ...base, owner: ownerId })
        )
        .catch((e) => {
          log.error(scope, "Failed to assign sheriff role", e, {
            ...base,
            owner: ownerId,
            role: role.id,
          });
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
      .then((m) =>
        log.info(scope, "Posted welcome message", { ...base, message: m.id })
      )
      .catch((e) =>
        log.error(scope, "Failed to post welcome message", e, {
          ...base,
          channel: text.id,
        })
      );

    log.info(scope, "Provisioned community", {
      ...base,
      role: role.id,
      text: text.id,
      voice: voice.id,
      sheriffs: assigned,
    });
    return updated;
  } catch (error) {
    log.error(scope, "Provisioning failed; rolling back", error, {
      ...base,
      created: created.map((c) => `${c.label}:${c.id}`),
    });
    for (const resource of created.reverse()) {
      await resource
        .delete("Rolling back failed community setup")
        .then(() =>
          log.info(scope, "Rolled back resource", {
            ...base,
            resource: resource.label,
            id: resource.id,
          })
        )
        .catch((e) =>
          log.error(scope, "Rollback failed for resource", e, {
            ...base,
            resource: resource.label,
            id: resource.id,
          })
        );
    }
    throw error;
  }
}

/** Rewrites every overwrite on both channels from the stored state. */
export async function refreshCommunityPermissions(
  guild: Guild,
  community: Community
): Promise<void> {
  const scope = "permissions";
  const base = { community: community.id, status: community.status };
  log.info(scope, "Refreshing community permissions", base);
  const { text, voice } = await getCommunityChannels(guild, community);
  if (community.status === "archived") {
    if (text) {
      await log.step(scope, "Set archived overwrites on text", base, () =>
        text.permissionOverwrites.set(
          buildArchivedOverwrites(guild, "text"),
          "Community archived"
        )
      );
    }
    if (voice) {
      await log.step(scope, "Set archived overwrites on voice", base, () =>
        voice.permissionOverwrites.set(
          buildArchivedOverwrites(guild, "voice"),
          "Community archived"
        )
      );
    }
    return;
  }

  const category = await getOrCreateCategory(guild, COMMUNITY_CATEGORY_NAME);
  const members = await getMemberStates(community.id);
  if (text) {
    await log.step(scope, "Set active overwrites on text", base, () =>
      text.permissionOverwrites.set(
        buildActiveOverwrites(guild, community, "text", category, members),
        "Community permissions refreshed"
      )
    );
  }
  if (voice) {
    await log.step(scope, "Set active overwrites on voice", base, () =>
      voice.permissionOverwrites.set(
        buildActiveOverwrites(guild, community, "voice", category, members),
        "Community permissions refreshed"
      )
    );
  }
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
  const scope = "access";
  const base = { community: community.id, user: userId, actor: actorId };
  log.info(scope, "Applying member access change", { ...base, patch });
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
  if (next.timeout_until && !isTimedOut(next)) {
    log.info(scope, "Timeout already expired; clearing it", {
      ...base,
      timeoutUntil: next.timeout_until,
    });
    next.timeout_until = null;
  }
  log.info(scope, "Computed member state", {
    ...base,
    before: current,
    after: next,
    empty: isEmptyState(next),
  });

  if (isEmptyState(next)) {
    await dbStep("deleteMemberState", base, () =>
      db()
        .from("ws_discord_community_members")
        .delete()
        .eq("community_id", community.id)
        .eq("user_id", userId)
    );
  } else {
    await dbStep("upsertMemberState", base, () =>
      db()
        .from("ws_discord_community_members")
        .upsert(next, { onConflict: "community_id,user_id" })
    );
  }

  scheduleTimeoutExpiry(guild, community.id, userId, next.timeout_until);
  if (community.status !== "active") {
    log.info(scope, "Community not active; skipping channel overwrites", {
      ...base,
      status: community.status,
    });
    return next;
  }

  const { text, voice } = await getCommunityChannels(guild, community);
  for (const [channel, kind] of [
    [text, "text"],
    [voice, "voice"],
  ] as const) {
    if (!channel) {
      log.warn(scope, "Channel missing; overwrite not applied", {
        ...base,
        kind,
      });
      continue;
    }
    const overwrite = memberOverwrite(next, kind);
    if (overwrite) {
      const [limited] = limitToBot(guild, [overwrite]);
      await log.step(
        scope,
        `Set member overwrite on ${kind}`,
        {
          ...base,
          channel: channel.id,
          overwrite: describeOverwrites(guild, [limited]),
        },
        () =>
          channel.permissionOverwrites.create(userId, toOptions(limited), {
            type: OverwriteType.Member,
            reason: `Community access updated by ${actorId ?? "system"}`,
          })
      );
    } else if (channel.permissionOverwrites.cache.has(userId)) {
      await log.step(
        scope,
        `Delete member overwrite on ${kind}`,
        { ...base, channel: channel.id },
        () =>
          channel.permissionOverwrites.delete(
            userId,
            "Community access cleared"
          )
      );
    } else {
      log.info(scope, `No overwrite needed on ${kind}`, {
        ...base,
        channel: channel.id,
      });
    }
  }

  return next;
}

export async function archiveCommunity(
  guild: Guild,
  community: Community
): Promise<Community> {
  const scope = "archive";
  const base = { community: community.id, name: community.name };
  log.info(scope, "Archiving community", base);
  const archive = await getOrCreateCategory(guild, ARCHIVE_CATEGORY_NAME);
  assertBotCanManage(guild, archive, scope);
  const updated = await updateCommunity(community.id, {
    status: "archived",
    archived_at: new Date().toISOString(),
  });
  const { text, voice } = await getCommunityChannels(guild, updated);
  if (text) {
    await log.step(scope, "Move text to archive", { ...base, category: archive.id }, () =>
      text.setParent(archive, { lockPermissions: false })
    );
  }
  if (voice) {
    await log.step(scope, "Move voice to archive", { ...base, category: archive.id }, () =>
      voice.setParent(archive, { lockPermissions: false })
    );
  }
  // Nobody stays in a closed voice channel.
  if (voice) {
    log.info(scope, "Disconnecting voice members", {
      ...base,
      count: voice.members.size,
    });
    for (const member of voice.members.values()) {
      await member.voice.disconnect("Community archived").catch((e) => {
        log.warn(scope, "Failed to disconnect voice member", {
          ...base,
          user: member.id,
          error: e instanceof Error ? e.message : String(e),
        });
        return null;
      });
    }
  }
  await refreshCommunityPermissions(guild, updated);
  log.info(scope, "Archived community", base);
  return updated;
}

export async function restoreCommunity(
  guild: Guild,
  community: Community
): Promise<Community> {
  const scope = "restore";
  const base = { community: community.id, name: community.name };
  log.info(scope, "Restoring community", base);
  const category = await getOrCreateCategory(guild, COMMUNITY_CATEGORY_NAME);
  assertBotCanManage(guild, category, scope);
  const updated = await updateCommunity(community.id, {
    status: "active",
    archived_at: null,
  });
  const { text, voice } = await getCommunityChannels(guild, updated);
  if (text) {
    await log.step(scope, "Move text to spaces", { ...base, category: category.id }, () =>
      text.setParent(category, { lockPermissions: false })
    );
  }
  if (voice) {
    await log.step(scope, "Move voice to spaces", { ...base, category: category.id }, () =>
      voice.setParent(category, { lockPermissions: false })
    );
  }
  await refreshCommunityPermissions(guild, updated);
  log.info(scope, "Restored community", base);
  return updated;
}

/**
 * Permanently removes a community: its channels, its roles and its database
 * row (member state goes with it). Discord pieces go first, so a failure
 * leaves the row in place and the command can simply be run again.
 */
export async function deleteCommunity(
  guild: Guild,
  community: Community
): Promise<string[]> {
  const scope = "delete";
  const base = { community: community.id, name: community.name };
  log.info(scope, "Deleting community", { ...base, status: community.status });
  const reason = `Community deleted: ${community.name}`;
  const removed: string[] = [];

  const channels = await getCommunityChannels(guild, community);
  // Children first, so the category is empty when it goes.
  const targets: [GuildBasedChannel | null, string][] = [
    [channels.text, "text channel"],
    [channels.voice, "voice channel"],
  ];
  for (const [channel, label] of targets) {
    if (!channel) continue;
    await log.step(scope, `Delete ${label}`, { ...base, channel: channel.id }, () =>
      channel.delete(reason).then(() => undefined)
    );
    removed.push(label);
  }

  for (const [roleId, label] of [
    [community.sheriff_role_id, "sheriff role"],
  ] as const) {
    if (!roleId) continue;
    const role = await guild.roles.fetch(roleId).catch(() => null);
    if (!role) {
      log.info(scope, `No ${label} to delete`, { ...base, role: roleId });
      continue;
    }
    await log.step(scope, `Delete ${label}`, { ...base, role: role.id }, () =>
      role.delete(reason)
    );
    removed.push(label);
  }

  // Stop any channel timeout timers before their rows disappear.
  for (const state of await getMemberStates(community.id)) {
    if (state.timeout_until) {
      scheduleTimeoutExpiry(guild, community.id, state.user_id, null);
    }
  }

  await dbStep("deleteCommunity", base, () =>
    db().from("ws_discord_communities").delete().eq("id", community.id)
  );
  log.info(scope, "Deleted community", { ...base, removed });
  return removed;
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
  const sheriff = isSheriff(member, community);
  const staff = authenticateMember(member, "MOD_AND_ABOVE");
  log.info("auth", "Checked community management rights", {
    community: community.id,
    member: member.id,
    sheriffRole: community.sheriff_role_id,
    sheriff,
    staff,
    allowed: sheriff || staff,
  });
  return sheriff || staff;
}

/** Returns why the actor may not moderate the target, or null if they may. */
export function targetRestriction(
  actor: GuildMember,
  target: GuildMember,
  community: Community
): string | null {
  const result = computeTargetRestriction(actor, target, community);
  log.info("auth", "Checked target restriction", {
    community: community.id,
    actor: actor.id,
    target: target.id,
    targetIsSheriff: isSheriff(target, community),
    targetIsStaff: authenticateMember(target, "MOD_AND_ABOVE"),
    restriction: result,
  });
  return result;
}

function computeTargetRestriction(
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
  const fields = {
    interaction: interaction.id,
    guild: interaction.guildId,
    channel: interaction.channelId,
    option: optionValue,
  };
  if (!interaction.guildId) {
    log.warn("resolve", "No guild on interaction", fields);
    return null;
  }
  let community: Community | null;
  let via: string;
  if (optionValue) {
    const id = Number(optionValue);
    if (!Number.isInteger(id)) {
      via = "name";
      community = await findCommunityByName(interaction.guildId, optionValue);
    } else {
      via = "id";
      community = await getCommunity(id);
      if (community && community.guild_id !== interaction.guildId) {
        log.warn("resolve", "Community belongs to another guild", {
          ...fields,
          communityGuild: community.guild_id,
        });
        community = null;
      }
    }
  } else if (!interaction.channelId) {
    log.warn("resolve", "No option and no channel on interaction", fields);
    return null;
  } else {
    via = "channel";
    community = await getCommunityByChannel(
      interaction.guildId,
      interaction.channelId
    );
  }
  log.info("resolve", "Resolved community", {
    ...fields,
    via,
    community: community?.id ?? null,
    name: community?.name,
    status: community?.status,
  });
  return community;
}

export async function autocompleteCommunities(
  interaction: AutocompleteInteraction,
  options: { statuses: string[]; sheriffOnly: boolean }
): Promise<void> {
  if (!interaction.guild) {
    log.warn("autocomplete", "No guild on interaction", {
      interaction: interaction.id,
    });
    return interaction.respond([]);
  }
  const member = await interaction.guild.members
    .fetch(interaction.user.id)
    .catch((e) => {
      log.warn("autocomplete", "Could not fetch member", {
        user: interaction.user.id,
        error: e instanceof Error ? e.message : String(e),
      });
      return null;
    });
  if (!member) return interaction.respond([]);

  const query = String(interaction.options.getFocused()).toLowerCase();
  const isStaff = authenticateMember(member, "MOD_AND_ABOVE");
  const communities = await listCommunities(
    interaction.guild.id,
    options.statuses
  );

  const choices = communities
    .filter((c) => !options.sheriffOnly || isStaff || isSheriff(member, c))
    .filter((c) => c.name.toLowerCase().includes(query))
    .slice(0, 25)
    .map((c) => ({
      name: `${c.name}${c.status !== "active" ? ` (${c.status})` : ""}`,
      value: String(c.id),
    }));
  log.info("autocomplete", "Responding with communities", {
    command: interaction.commandName,
    user: interaction.user.id,
    query,
    statuses: options.statuses,
    sheriffOnly: options.sheriffOnly,
    isStaff,
    total: communities.length,
    shown: choices.length,
  });
  await interaction.respond(choices);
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
  log.info("action", details.action, {
    community: community.id,
    name: community.name,
    actor: details.actor.id,
    target: details.target?.id,
    reason: details.reason,
    extra: details.extra?.map((f) => `${f.name}: ${f.value}`),
  });
  const staffLog = getChannel("staff-log", "text", guild);
  if (!staffLog) {
    log.warn("action", "Staff log channel not found; embed not sent", {
      community: community.id,
    });
    return;
  }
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
    .catch((e) =>
      log.error("action", "Failed to send staff log embed", e, {
        community: community.id,
        channel: staffLog.id,
      })
    );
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
  const data = await dbStep(
    "findSafePassages",
    { user: userId },
    () =>
      db()
        .from("ws_discord_community_members")
        .select("community_id")
        .eq("user_id", userId)
        .eq("safe_passage", true),
    (rows) => ({ communities: rows?.map((r) => r.community_id) ?? [] })
  );

  for (const row of data ?? []) {
    const community = await getCommunity(row.community_id);
    if (!community || community.guild_id !== guild.id) {
      log.warn("upkeep", "Skipping safe passage cleanup for missing community", {
        community: row.community_id,
        user: userId,
      });
      continue;
    }
    log.info("upkeep", "Clearing safe passage after release from jail", {
      community: community.id,
      user: userId,
    });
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
  if (existing) {
    clearTimeout(existing);
    log.info("timeouts", "Cleared existing timeout timer", { key });
  }
  timeoutTimers.delete(key);
  if (!timeoutUntil) return;

  const delay = new Date(timeoutUntil).getTime() - Date.now();
  if (delay > MAX_TIMER_MS) {
    log.info("timeouts", "Timeout too far out for a timer; hourly sweep will arm it", {
      key,
      timeoutUntil,
      delayMs: delay,
    });
    return;
  }
  log.info("timeouts", "Armed timeout timer", {
    key,
    timeoutUntil,
    delayMs: Math.max(delay, 0) + 1000,
    activeTimers: timeoutTimers.size + 1,
  });
  timeoutTimers.set(
    key,
    setTimeout(
      () => {
        timeoutTimers.delete(key);
        log.info("timeouts", "Timeout timer fired", { key });
        liftTimeout(guild, communityId, userId).catch((e) =>
          log.error("timeouts", "Failed to lift timeout", e, { key })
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
  const fields = { community: communityId, user: userId };
  const state = await getMemberState(communityId, userId);
  // Skip if the timeout was lifted or extended since the timer was set.
  if (!state?.timeout_until || isTimedOut(state)) {
    log.info("timeouts", "Timeout already lifted or extended; skipping", {
      ...fields,
      timeoutUntil: state?.timeout_until ?? null,
    });
    return;
  }
  const community = await getCommunity(communityId);
  if (!community || community.guild_id !== guild.id) {
    log.warn("timeouts", "Community missing or in another guild; skipping", {
      ...fields,
      guild: guild.id,
      communityGuild: community?.guild_id,
    });
    return;
  }
  log.info("timeouts", "Lifting expired timeout", fields);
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
  log.info("timeouts", "Syncing community timeouts", { guild: guild.id });
  const data = await dbStep(
    "listTimeouts",
    {},
    () =>
      db()
        .from("ws_discord_community_members")
        .select("community_id, user_id, timeout_until")
        .not("timeout_until", "is", null),
    (rows) => ({ count: rows?.length ?? 0 })
  );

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
      log.error("timeouts", "Failed to sync timeout", e, {
        community: row.community_id,
        user: row.user_id,
      });
    }
  }
  log.info("timeouts", "Synced community timeouts", {
    guild: guild.id,
    rows: data?.length ?? 0,
    activeTimers: timeoutTimers.size,
  });
}
