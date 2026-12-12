import { EmbedBuilder } from "discord.js";
import { WEventListener } from "../types/w-event-listener";
import { stimulateDelay } from "../utils/stimulate-delay";
import { logError } from "../utils/log-error";
import { wsApi, getTransliteratedChapterTitle } from "../utils/ws-api";
import { normalizeQuranVerseQuery } from "../utils/normalize-quran-verse-query";

export default function listener(): WEventListener {
  return {
    name: "messageCreate",
    handler: async (message) => {
      try {
        if (message.author.bot) return;

        const lowerContent = message.content.toLowerCase();
        const commandMatch = lowerContent.match(/(eq|q)(\s+|\d)/i);
        if (!commandMatch) return;

        const isEqCommand = commandMatch[1].toLowerCase() === "eq";
        const verses = detectQuranicVerses(message.content);
        if (verses.length === 0) return;

        await message.channel.sendTyping();

        const formattedVerses = [...new Set(
          verses.flatMap((v) =>
            expandQuranVerseRef(
              normalizeQuranVerseQuery(
                v.toLowerCase().replace(/^(eq|q)/i, "")
              )
            )
          )
        )].join(",");

        const langs = isEqCommand ? ["en", "ar"] : ["en"];
        const response = await wsApi.getQuran({ verses: formattedVerses, langs });

        if (!response.chapters?.length) {
          const msg = await message.reply(
            `\`No verse/(s) found with "${verses}"\``
          );
          setTimeout(async () => {
            try {
              await msg.delete();
            } catch (_) {}
          }, 3000);
          return;
        } else {
          let description = "";
          let [iteration, maxVerses, reachedLimit] = [0, 30, false];
          for (const chapter of response.chapters) {
            for (const verse of chapter.verses ?? []) {
              if (iteration < maxVerses) {
                if (verse.tr?.["en"]?.s) {
                  description += `${safeMarkdown(`\`${verse.tr["en"].s}\``)}\n\n`;
                }
                description += `**[${verse.vk}]** ${safeMarkdown(`${verse.tr?.["en"]?.tx ?? ""}\n\n`)}`;
                if (isEqCommand) {
                  description += `(${toArabicDigits(verse.vk ?? "")}) ${verse.tr?.["ar"]?.tx ?? ""}\n\n`;
                }
                if (verse.tr?.["en"]?.f) {
                  description += `*${safeMarkdown(verse.tr["en"].f)}*\n\n`;
                }
              } else if (!reachedLimit) {
                description += `----- You have reached the maximum verse limit per single request (${maxVerses}) -----`;
                reachedLimit = true;
              }
              iteration++;
            }
          }

          if (!description.trim()) return;

          const chunks = splitToChunks(description);
          const title = await buildTitle(response.chapters);

          let i = 0;
          for (const chunk of chunks) {
            await message.reply({
              embeds: [
                new EmbedBuilder()
                  .setTitle(title)
                  .setDescription(chunk)
                  .setFooter({
                    text: `Quran: The Final Testament${chunks.length > 1 ? ` • Page ${i + 1}/${chunks.length}` : ``}`,
                  })
                  .setColor("DarkButNotBlack"),
              ],
            });
            i++;
            await stimulateDelay(400);
          }
        }
      } catch (error) {
        logError(error, __filename);
        // Without this the user just sees the typing indicator stop and never
        // learns the lookup failed.
        try {
          const msg = await message.reply(
            "`Could not reach the Quran service. Please try again in a moment.`"
          );
          setTimeout(async () => {
            try {
              await msg.delete();
            } catch (_) {}
          }, 6000);
        } catch (_) {}
      }
    },
  };
}

type QuranChapter = NonNullable<
  Awaited<ReturnType<typeof wsApi.getQuran>>["chapters"]
>[number];

/** Matches the public bot: "Sura 49, The Walls (Al-Hujurãt)", or "Quran" across chapters. */
async function buildTitle(chapters: QuranChapter[]): Promise<string> {
  if (chapters.length !== 1) return "Quran";
  const chNum = chapters[0].cn ?? 0;
  const chTitle = chapters[0].titles?.["en"] ?? "";
  const chTranslit = await getTransliteratedChapterTitle(chNum);
  return `Sura ${chNum}, ${chTitle}${chTranslit ? ` (${chTranslit})` : ""}`.substring(0, 256);
}

function toArabicDigits(text: string): string {
  return text.replace(/\d/g, (d) => "٠١٢٣٤٥٦٧٨٩"[Number(d)]);
}

function detectQuranicVerses(text: string): string[] {
  // First, normalize the input by replacing multiple spaces with single space
  const normalizedText = text.trim().replace(/\s+/g, " ");

  // Updated patterns to handle colon, space separation, and comma-separated lists
  const patternA =
    /\b(eq|q)\s*\d{1,3}[: ]\d{1,3}(-\d{1,3})?\b(?:[\s,]+\d{1,3}[: ]\d{1,3}(-\d{1,3})?\b)*/gi;
  const patternB =
    /\beq\d{1,3}[: ]\d{1,3}(-\d{1,3})?(?:[\s,]+\d{1,3}[: ]\d{1,3}(-\d{1,3})?)*\b/gi;

  const matches = normalizedText.match(patternA) || [];
  const simpleMatches = normalizedText.match(patternB) || [];

  // Process each match
  const processedMatches = [...matches, ...simpleMatches].flatMap((match) => {
    // Remove the initial eq/q command
    const withoutCommand = match.replace(/^(eq|q)\s*/i, "");
    
    // Use the normalization utility to handle space-separated chapter:verse
    const normalizedMatch = normalizeQuranVerseQuery(withoutCommand);
    
    // Split by comma or space (now that space between chapter:verse is gone)
    return normalizedMatch
      .split(/[\s,]+/)
      .map((verse) => verse.trim())
      .filter((verse) => verse.match(/^\d{1,3}:\d{1,3}(-\d{1,3})?$/)); // Ensure valid verse format
  });

  return [...new Set(processedMatches)];
}

function expandQuranVerseRef(ref: string): string[] {
  const rangeMatch = ref.match(/^(\d{1,3}):(\d{1,3})-(\d{1,3})$/);
  if (!rangeMatch) return [ref];

  const [chapterPart, verseRange] = ref.split(":");
  const [verseStartPart, verseEndPart] = verseRange.split("-");
  const chapter = parseInt(chapterPart, 10);
  const verseStart = parseInt(verseStartPart, 10);
  const verseEnd = parseInt(verseEndPart, 10);

  // Only prepend the basmallah for explicit ranges that start at verse 1.
  if (chapter === 9 || chapter === 0 || verseStart !== 1) {
    return [ref];
  }

  return [chapter + ":0", chapter + ":" + verseStart + "-" + verseEnd];
}

function safeMarkdown(s?: string | null): string {
  if (!s) return s || "";
  return s.replace(/(?<!\*)\*{1,2}(?!\*)/g, "±") ?? "";
}

function splitToChunks(input: string, max = 3000): string[] {
  const chunks: string[] = [];
  let current = "";
  const lines = input.split("\n");
  for (const line of lines) {
    if (current.length + line.length + 1 > max) {
      chunks.push(current.trim());
      current = line.trim();
    } else {
      current += "\n" + line;
    }
  }
  if (current.length > 0) chunks.push(current.trim());
  return chunks;
}
