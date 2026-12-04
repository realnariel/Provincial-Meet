import { requireSupabase, supabase } from "./supabase";
import type {
  Coordinator,
  CoordinatorRequest,
  EventAward,
  MedalRow,
  MeetEvent,
  Qualifier,
  Team,
} from "./types";

const PAGE_SIZE = 1000;

async function readAll<T>(
  table: string,
  columns = "*",
  order = "id",
): Promise<T[]> {
  const db = requireSupabase();
  const rows: T[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await db
      .from(table)
      .select(columns)
      .order(order)
      .range(offset, offset + PAGE_SIZE - 1);
    if (error) throw error;
    const batch = (data ?? []) as T[];
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) break;
  }
  return rows;
}

export async function loadPublicData() {
  const [teams, events, awards, tallies] = await Promise.all([
    readAll<Team>("prov_teams"),
    readAll<MeetEvent>("prov_events"),
    readAll<EventAward>("prov_event_awards"),
    readAll<MedalRow>("prov_medal_tallies", "*", "teamid"),
  ]);
  return { teams, events, awards, tallies };
}

export async function loadCoordinators(): Promise<Coordinator[]> {
  try {
    return await readAll<Coordinator>(
      "prov_coordinators",
      "id,username,fullname,email,is_admin,auth_user_id,must_change_password",
    );
  } catch {
    // Fallback if email column is not yet present in the table
    return await readAll<Coordinator>(
      "prov_coordinators",
      "id,username,fullname,is_admin,auth_user_id,must_change_password",
    );
  }
}

export async function loadCoordinatorRequests(): Promise<CoordinatorRequest[]> {
  if (!supabase) return [];
  const results: CoordinatorRequest[] = [];

  // Query existing coordinators so we never display already-approved coordinators in the pending queue
  let existingAuthIds = new Set<string>();
  let existingEmails = new Set<string>();
  try {
    const { data: coords } = await supabase
      .from("prov_coordinators")
      .select("auth_user_id, email");
    if (coords) {
      existingAuthIds = new Set(coords.map((c) => c.auth_user_id).filter(Boolean));
      existingEmails = new Set(
        coords
          .map((c) => (c.email || "").toLowerCase().trim())
          .filter(Boolean),
      );
    }
  } catch {
    // Ignore error
  }

  try {
    // Purge any synthetic username-credential accounts accidentally queued
    void supabase
      .from("prov_coordinator_requests")
      .delete()
      .like("email", "%@accounts.provmeet.example.com");

    const { data } = await supabase
      .from("prov_coordinator_requests")
      .select("id,auth_user_id,email,fullname,status,created_at,reviewed_at,reviewed_by")
      .eq("status", "pending")
      .not("email", "like", "%@accounts.provmeet.example.com")
      .order("created_at", { ascending: false });
    if (data && data.length > 0) {
      results.push(...data);
    }
  } catch {
    // Ignore error if table not yet created
  }

  // Also query edge function fallback so that any user in Supabase Auth is discovered
  try {
    const { data: edgeData } = await supabase.functions.invoke("coordinator-admin", {
      body: { action: "list-pending" },
    });
    if (edgeData?.requests && Array.isArray(edgeData.requests)) {
      const seen = new Set(results.map((r) => r.auth_user_id));
      for (const req of edgeData.requests as CoordinatorRequest[]) {
        if (
          !seen.has(req.auth_user_id) &&
          !req.email.toLowerCase().endsWith("@accounts.provmeet.example.com")
        ) {
          seen.add(req.auth_user_id);
          results.push(req);
        }
      }
    }
  } catch {
    // Ignore if edge function is unavailable
  }

  return results.filter(
    (r) =>
      r.email &&
      !r.email.toLowerCase().endsWith("@accounts.provmeet.example.com") &&
      !existingAuthIds.has(r.auth_user_id) &&
      !existingEmails.has(r.email.toLowerCase().trim()),
  );
}

export async function loadQualifiers(): Promise<Qualifier[]> {
  return readAll<Qualifier>("prov_qualifiers");
}

export async function saveEvent(
  event: Partial<MeetEvent> & Pick<MeetEvent, "title" | "division">,
) {
  const db = requireSupabase();
  const payload = {
    title: event.title.trim(),
    sport_name: event.sport_name?.trim() || null,
    sport_category: event.sport_category?.trim() || null,
    event_category: event.event_category?.trim() || null,
    division: event.division,
    coordinatorid: event.coordinatorid ?? null,
    status: event.status ?? "Pending",
  };
  const query = event.id
    ? db.from("prov_events").update(payload).eq("id", event.id)
    : db.from("prov_events").insert(payload);
  const { error } = await query;
  if (error) throw error;
}

export async function removeEvent(id: number) {
  const { error } = await requireSupabase()
    .from("prov_events")
    .delete()
    .eq("id", id);
  if (error) throw error;
}

export async function saveResult(
  event: MeetEvent,
  awards: Pick<EventAward, "medal" | "team_id" | "winner_names">[],
  _username: string,
) {
  const { error } = await requireSupabase().rpc("prov_publish_awards", {
    p_event_id: event.id,
    p_awards: awards,
  });
  if (error) throw error;
}

export async function clearResult(id: number) {
  const { error } = await requireSupabase().rpc("prov_clear_result", {
    p_event_id: id,
  });
  if (error) throw error;
}

export async function saveQualifier(
  qualifier: Partial<Qualifier> &
    Pick<Qualifier, "event_id" | "participant_name">,
) {
  const db = requireSupabase();
  const { data: userData } = await db.auth.getUser();
  const payload = {
    event_id: qualifier.event_id,
    participant_name: qualifier.participant_name.trim(),
    role: qualifier.role || "Athlete",
    team: qualifier.team || null,
    specific_district: qualifier.specific_district || null,
    school: qualifier.school || null,
    gender: qualifier.gender || null,
    tshirt_size: qualifier.tshirt_size || null,
    updated_by: userData.user?.id ?? null,
    updated_at: new Date().toISOString(),
  };
  const query = qualifier.id
    ? db.from("prov_qualifiers").update(payload).eq("id", qualifier.id)
    : db.from("prov_qualifiers").insert(payload);
  const { error } = await query;
  if (error) throw error;
}

export async function removeQualifier(id: string) {
  const { error } = await requireSupabase()
    .from("prov_qualifiers")
    .delete()
    .eq("id", id);
  if (error) throw error;
}

export async function saveQualifiers(qualifiers: Qualifier[]) {
  if (!qualifiers.length) return;
  if (qualifiers.some((item) => !item.participant_name.trim())) {
    throw new Error("Participant name is required for every row.");
  }
  const db = requireSupabase();
  const { data: userData } = await db.auth.getUser();
  const updatedAt = new Date().toISOString();
  const { error } = await db.from("prov_qualifiers").upsert(
    qualifiers.map((item) => ({
      id: item.id,
      event_id: item.event_id,
      participant_name: item.participant_name.trim(),
      role: item.role || "Athlete",
      team: item.team || null,
      specific_district: item.specific_district || null,
      school: item.school || null,
      gender: item.gender || null,
      tshirt_size: item.tshirt_size || null,
      updated_by: userData.user?.id ?? null,
      updated_at: updatedAt,
    })),
  );
  if (error) throw error;
}

export async function bulkAddQualifiers(
  eventId: number,
  names: string[],
  fields: Pick<
    Qualifier,
    "role" | "team" | "specific_district" | "school" | "gender" | "tshirt_size"
  >,
) {
  const db = requireSupabase();
  const { data: userData } = await db.auth.getUser();
  const cleaned = [
    ...new Map(
      names
        .map((value) => value.trim())
        .filter(Boolean)
        .map((value) => [value.toLowerCase(), value]),
    ).values(),
  ];
  if (!cleaned.length) throw new Error("Enter at least one participant name.");
  const { error } = await db.from("prov_qualifiers").insert(
    cleaned.map((participant_name) => ({
      event_id: eventId,
      participant_name,
      ...fields,
      updated_by: userData.user?.id ?? null,
    })),
  );
  if (error) throw error;
}

export async function bulkDeleteQualifiers(ids: string[]) {
  if (!ids.length) return;
  const { error } = await requireSupabase()
    .from("prov_qualifiers")
    .delete()
    .in("id", ids);
  if (error) throw error;
}
