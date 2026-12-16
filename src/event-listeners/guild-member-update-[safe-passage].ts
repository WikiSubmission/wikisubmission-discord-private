import { WEventListener } from "../types/w-event-listener";
import { clearSafePassage } from "../utils/community-channels";
import { communityLog as log } from "../utils/community-log";
import { getRole } from "../utils/get-role";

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
        if (released) {
          log.info("upkeep", "Member released from jail; clearing safe passage", {
            guild: newMember.guild.id,
            user: newMember.id,
          });
          await clearSafePassage(newMember.guild, newMember.id);
          log.info("upkeep", "Safe passage cleanup done", { user: newMember.id });
        }
      } catch (error) {
        log.error("upkeep", "Safe passage cleanup failed", error, {
          user: newMember.id,
        });
      }
    },
  };
}
