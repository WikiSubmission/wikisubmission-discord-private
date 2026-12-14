-- Community channels.
-- Each row is a member-run space: a text channel, a voice channel and a
-- "Sheriff: <name>" role whose holders moderate both channels. Rows start as
-- 'pending' requests (from /community request) or go straight to 'active'
-- (from /community-admin create). Run this once against the Supabase project
-- (schema: internal).

create table if not exists internal.ws_discord_communities (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  guild_id text not null,
  name text not null,
  purpose text not null,
  access_notes text,
  is_private boolean not null default false,
  safe_passage_enabled boolean not null default true,
  status text not null default 'pending'
    check (status in ('pending', 'active', 'archived', 'denied')),
  text_channel_id text,
  voice_channel_id text,
  sheriff_role_id text,
  rules text,
  rules_message_id text,
  requested_by_id text not null,
  requested_owner_ids text[] not null default '{}',
  request_message_id text,
  reviewed_by_id text,
  reviewed_at timestamptz,
  archived_at timestamptz
);

-- One live community per name in a guild. Denied requests do not reserve it.
create unique index if not exists ws_discord_communities_name_idx
  on internal.ws_discord_communities (guild_id, lower(name))
  where status <> 'denied';

-- Per-member access state inside a community. The bot rebuilds each member's
-- channel permission overwrite from this row, so blocks, invites, safe passage
-- and channel timeouts never clobber one another.
create table if not exists internal.ws_discord_community_members (
  community_id bigint not null
    references internal.ws_discord_communities (id) on delete cascade,
  user_id text not null,
  blocked boolean not null default false,
  invited boolean not null default false,
  safe_passage boolean not null default false,
  timeout_until timestamptz,
  updated_at timestamptz not null default now(),
  updated_by_id text,
  primary key (community_id, user_id)
);

-- Lets the timeout sweep find expired channel timeouts quickly.
create index if not exists ws_discord_community_members_timeout_idx
  on internal.ws_discord_community_members (timeout_until)
  where timeout_until is not null;
