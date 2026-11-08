import { createClient } from "@supabase/supabase-js";
import WebSocket from "ws";
import { Database } from "../types/generated/database.types";

export function getSupabaseInternalClient() {
  return createClient<Database, "internal">(
    process.env.SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    {
      db: {
        schema: "internal",
      },
      // Node 20 has no native WebSocket, and supabase-js throws on client creation without one.
      realtime: {
        transport: WebSocket as any,
      },
    }
  );
}
