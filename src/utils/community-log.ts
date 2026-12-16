import { Interaction } from "discord.js";
import { logError } from "./log-error";

export type Fields = Record<string, unknown>;

function formatValue(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") {
    return /[\s="]/.test(value) || value === "" ? JSON.stringify(value) : value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value, (_, v) =>
      typeof v === "bigint" ? v.toString() : v
    );
  } catch {
    return String(value);
  }
}

function formatFields(fields?: Fields): string {
  if (!fields) return "";
  const parts = Object.entries(fields).map(
    ([key, value]) => `${key}=${formatValue(value)}`
  );
  return parts.length ? ` ${parts.join(" ")}` : "";
}

function prefix(scope: string): string {
  return `[${new Date().toISOString()}] [community:${scope}]`;
}

/** Describes a Supabase/PostgREST error, which is a plain object, not an Error. */
function describeError(error: unknown): Fields {
  if (error instanceof Error) {
    return { error: `${error.name}: ${error.message}` };
  }
  if (error && typeof error === "object") {
    const e = error as Record<string, unknown>;
    return {
      error: e.message ?? "unknown",
      code: e.code,
      details: e.details,
      hint: e.hint,
    };
  }
  return { error: String(error) };
}

/**
 * Structured console logging for the community channels feature. Every line
 * carries a timestamp, a scope and key=value fields, so one request can be
 * followed from the slash command down to each Discord and database call.
 */
export const communityLog = {
  info(scope: string, message: string, fields?: Fields): void {
    console.log(`${prefix(scope)} ${message}${formatFields(fields)}`);
  },

  warn(scope: string, message: string, fields?: Fields): void {
    console.warn(`${prefix(scope)} WARN ${message}${formatFields(fields)}`);
  },

  error(scope: string, message: string, error: unknown, fields?: Fields): void {
    console.error(
      `${prefix(scope)} ERROR ${message}${formatFields({ ...fields, ...describeError(error) })}`
    );
    logError(error, `community:${scope}`);
  },

  /**
   * Logs the start, end and duration of an async step. A failure is logged
   * and rethrown, so callers keep their own error handling.
   */
  async step<T>(
    scope: string,
    label: string,
    fields: Fields,
    run: () => Promise<T>,
    describeResult?: (result: T) => Fields
  ): Promise<T> {
    const started = Date.now();
    console.log(`${prefix(scope)} ${label}: start${formatFields(fields)}`);
    try {
      const result = await run();
      console.log(
        `${prefix(scope)} ${label}: ok${formatFields({
          ...fields,
          ...(describeResult ? describeResult(result) : {}),
          ms: Date.now() - started,
        })}`
      );
      return result;
    } catch (error) {
      console.error(
        `${prefix(scope)} ERROR ${label}: failed${formatFields({
          ...fields,
          ...describeError(error),
          ms: Date.now() - started,
        })}`
      );
      throw error;
    }
  },
};

/** Common fields for logging who triggered an interaction and where. */
export function interactionFields(interaction: Interaction): Fields {
  return {
    interaction: interaction.id,
    user: interaction.user.id,
    username: interaction.user.username,
    guild: interaction.guildId,
    channel: interaction.channelId,
  };
}
