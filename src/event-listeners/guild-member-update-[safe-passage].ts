import { WEventListener } from "../types/w-event-listener";
import { clearSafePassage } from "../utils/community-channels";
import { getRole } from "../utils/get-role";
import { logError } from "../utils/log-error";

export default function listener(): WEventListener {
  return {
    name: "guildMemberUpdate",
    handler: async (oldMember, newMember) => {
      try {
        const jailRole = getRole("Jail", newMember.guild);
        if (!jailRole) return;
        // Safe passage only exists for jailed members, so it ends with the jail.
        const released =
          oldMember.roles.cache.has(jailRole.id) &&
          !newMember.roles.cache.has(jailRole.id);
        if (released) await clearSafePassage(newMember.guild, newMember.id);
      } catch (error) {
        logError(error, __filename);
      }
    },
  };
}
