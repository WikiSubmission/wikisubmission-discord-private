import { EmbedBuilder, GuildMember } from "discord.js";
import { getSupabaseInternalClient } from "./get-supabase-client";

export type WelcomeMessagesConfig = {
  welcomeTitle: string;
  welcomeBody: string;
  welcomeImageUrl?: string;
  warningTitle: string;
  warningBody: string;
  warningImageUrl?: string;
};

export const DEFAULT_WELCOME_MESSAGES: WelcomeMessagesConfig = {
  welcomeTitle: "🕊️ Welcome to The Submission Server",
  welcomeBody:
    "**Peace be upon you!**\nWe're honored to have you join us. Feel free to explore and engage with others.\n\n" +
    "**📜 Choose Your Roles**\nPlease choose your roles here: {choose-roles}\n\n" +
    "**🛡️ Important Reminder**\nSome people may spread lies about this server. Remember Quran 17:36 — verify all information for yourself.\n\n" +
    "**🙏 Blessing**\nMay God guide you on the straight path and bless your time with us.\n\n" +
    "Welcome to our God Alone community, {member}!",
  warningTitle: "🚨 Important Safety Warning",
  warningBody:
    "Beware of Discord users who ask you to close your friend requests and DMs. We have received many reports of harassment from this user:\n\n" +
    "**Navid (aliases: Jara)**\n" +
    "**Discord TOS Violator • Stalker • Aggressor**\n\n" +
    "If contacted: **Block immediately and report to moderators.**",
};

function configKey(guildId: string): string {
  return `WELCOME_MESSAGES_${guildId}`;
}

export function isWelcomeImageUrl(value: unknown): value is string {
  if (typeof value !== "string" || !/^https?:\/\/\S+$/i.test(value)) {
    return false;
  }

  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

function isWelcomeMessagesConfig(value: unknown): value is WelcomeMessagesConfig {
  if (!value || typeof value !== "object") return false;
  const config = value as Record<string, unknown>;
  return ["welcomeTitle", "welcomeBody", "warningTitle", "warningBody"].every(
    (key) => typeof config[key] === "string" && config[key].length > 0
  );
}

export async function getWelcomeMessagesConfig(
  guildId: string,
  { requireRead = false } = {}
): Promise<WelcomeMessagesConfig> {
  const { data, error } = await getSupabaseInternalClient()
    .from("ws_discord_constants")
    .select("value")
    .eq("key", configKey(guildId))
    .maybeSingle();

  if (error) {
    if (requireRead) throw error;
    console.warn(
      `[welcome-messages] Could not load configuration: ${error.message}`
    );
    return DEFAULT_WELCOME_MESSAGES;
  }
  if (!data?.value) return DEFAULT_WELCOME_MESSAGES;

  try {
    const parsed: unknown = JSON.parse(data.value);
    return isWelcomeMessagesConfig(parsed)
      ? parsed
      : DEFAULT_WELCOME_MESSAGES;
  } catch {
    console.warn("[welcome-messages] Stored configuration is not valid JSON.");
    return DEFAULT_WELCOME_MESSAGES;
  }
}

export async function saveWelcomeMessagesConfig(
  guildId: string,
  config: WelcomeMessagesConfig
): Promise<void> {
  const { error } = await getSupabaseInternalClient()
    .from("ws_discord_constants")
    .upsert(
      { key: configKey(guildId), value: JSON.stringify(config) },
      { onConflict: "key" }
    );

  if (error) throw error;
}

function renderTemplate(value: string, member: GuildMember): string {
  const chooseRoles = member.guild.channels.cache.find(
    (channel) => channel.name === "choose-roles" && channel.isTextBased()
  );
  const roleChannel =
    chooseRoles ??
    member.guild.channels.cache.find(
      (channel) => channel.name.includes("choose-roles") && channel.isTextBased()
    );

  const replace = (source: string, target: string, replacement: string) =>
    source.split(target).join(replacement);
  const withMember = replace(value, "{member}", `<@${member.id}>`);
  const withServer = replace(withMember, "{server}", member.guild.name);
  return replace(
    withServer,
    "{choose-roles}",
    roleChannel
      ? `[#choose-roles](https://discord.com/channels/${member.guild.id}/${roleChannel.id})`
      : "the choose-roles channel"
  );
}

export function buildWelcomeEmbeds(
  config: WelcomeMessagesConfig,
  member: GuildMember
): [EmbedBuilder, EmbedBuilder] {
  const welcome = new EmbedBuilder()
    .setTitle(renderTemplate(config.welcomeTitle, member))
    .setDescription(renderTemplate(config.welcomeBody, member))
    .setColor("DarkBlue")
    .setThumbnail(member.displayAvatarURL())
    .setFooter({ text: `Welcome to ${member.guild.name}` })
    .setTimestamp();
  const warning = new EmbedBuilder()
    .setTitle(renderTemplate(config.warningTitle, member))
    .setDescription(renderTemplate(config.warningBody, member))
    .setColor("DarkRed")
    .setTimestamp();

  if (isWelcomeImageUrl(config.welcomeImageUrl)) {
    welcome.setImage(config.welcomeImageUrl);
  }
  if (isWelcomeImageUrl(config.warningImageUrl)) {
    // Discord can't resize embed images, so show it at thumbnail size.
    warning.setThumbnail(config.warningImageUrl);
  }

  return [welcome, warning];
}
