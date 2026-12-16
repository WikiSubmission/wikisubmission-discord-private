-- Community channels, part 2.
-- Each community now gets its own category (named after the community) with a
-- generic text and voice channel inside, a color shared by its roles, and,
-- when private, a member role that sheriffs hand out to invite people.
-- Archiving deletes the sheriff role and remembers who held it so a restore
-- can give it back. Run once against the Supabase project (schema: internal).

alter table internal.ws_discord_communities
  add column if not exists category_id text,
  add column if not exists member_role_id text,
  add column if not exists color integer
    check (color is null or (color >= 0 and color <= 16777215)),
  add column if not exists archived_sheriff_ids text[] not null default '{}';

-- Private access is now the member role, so the per-member invite flag is no
-- longer read. It is kept so older rows still load.
comment on column internal.ws_discord_community_members.invited is
  'Unused since member roles replaced invites.';
