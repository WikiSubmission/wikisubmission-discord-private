import {
  ActionRowBuilder,
  ApplicationCommandOptionType,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { WSlashCommand } from "../types/w-slash-command";
import {
  getWelcomeMessagesConfig,
  isWelcomeImageUrl,
  saveWelcomeMessagesConfig,
} from "../utils/welcome-messages";

export default function Command(): WSlashCommand {
  return {
    name: "welcome-messages",
    description: "Edit the welcome or warning embed sent to new members by DM.",
    access_control: "MOD_AND_ABOVE",
    disabled_in_dm: true,
    options: [
      {
        name: "embed",
        description: "Which embed to edit",
        type: ApplicationCommandOptionType.String,
        required: true,
        choices: [
          { name: "Welcome", value: "welcome" },
          { name: "Warning", value: "warning" },
        ],
      },
    ],
    execute: async (interaction) => {
      if (!interaction.isChatInputCommand() || !interaction.guildId) return;

      const guildId = interaction.guildId;
      const embed = interaction.options.getString("embed", true);
      if (embed !== "welcome" && embed !== "warning") return;

      const config = await getWelcomeMessagesConfig(guildId);
      const modalId = `welcome-messages:${interaction.id}`;
      const modal = new ModalBuilder()
        .setCustomId(modalId)
        .setTitle(`Edit ${embed} embed`);

      const titleInput = new TextInputBuilder()
        .setCustomId("title")
        .setLabel("Title")
        .setStyle(TextInputStyle.Short)
        .setMaxLength(256)
        .setRequired(true)
        .setValue(config[`${embed}Title`]);
      const bodyInput = new TextInputBuilder()
        .setCustomId("body")
        .setLabel("Body")
        .setStyle(TextInputStyle.Paragraph)
        .setMaxLength(4000)
        .setRequired(true)
        .setValue(config[`${embed}Body`]);
      const imageInput = new TextInputBuilder()
        .setCustomId("image-url")
        .setLabel("Image URL (optional)")
        .setStyle(TextInputStyle.Short)
        .setPlaceholder("Paste a direct image link or leave blank")
        .setRequired(false);
      const savedImageUrl = config[`${embed}ImageUrl`];
      if (isWelcomeImageUrl(savedImageUrl)) imageInput.setValue(savedImageUrl);

      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(titleInput),
        new ActionRowBuilder<TextInputBuilder>().addComponents(bodyInput),
        new ActionRowBuilder<TextInputBuilder>().addComponents(imageInput)
      );
      await interaction.showModal(modal);

      try {
        const submission = await interaction.awaitModalSubmit({
          filter: (candidate) => candidate.customId === modalId,
          time: 15 * 60 * 1000,
        });
        await submission.deferReply({ flags: ["Ephemeral"] });
        const imageUrl = (
          submission.fields.getTextInputValue("image-url") ?? ""
        ).trim();
        if (imageUrl && !isWelcomeImageUrl(imageUrl)) {
          await submission.editReply(
            "Enter a direct HTTP or HTTPS image URL, or leave the field blank."
          );
          return;
        }

        try {
          const latestConfig = await getWelcomeMessagesConfig(guildId, {
            requireRead: true,
          });
          await saveWelcomeMessagesConfig(guildId, {
            ...latestConfig,
            [`${embed}Title`]: submission.fields.getTextInputValue("title"),
            [`${embed}Body`]: submission.fields.getTextInputValue("body"),
            [`${embed}ImageUrl`]: imageUrl || undefined,
          });
        } catch (error) {
          await submission.editReply(
            "❌ The welcome messages could not be saved. Please try again."
          );
          throw error;
        }
        await submission.editReply(
          `✅ The ${embed} embed was saved. You can use \`{member}\`, \`{server}\`, and \`{choose-roles}\` in the title or body.`
        );
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.toLowerCase().includes("time")
        )
          return;
        throw error;
      }
    },
  };
}
