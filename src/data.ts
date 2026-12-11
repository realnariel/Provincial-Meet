import { MEET_FINALIZED } from "./meet-config";
import { requireSupabase, supabase } from "./supabase";
import type {
  Coordinator,
  CoordinatorRequest,
  EventAward,
  EventCoordinator,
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

export async function loadEventCoordinators(): Promise<EventCoordinator[]> {
  const db = requireSupabase();
  const { data: sessionData } = await db.auth.getSession();
  if (!sessionData.session) return [];
  const rows: EventCoordinator[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await db
      .from("prov_event_coordinators")
      .select("event_id,coordinator_id")
      .order("event_id")
      .range(offset, offset + PAGE_SIZE - 1);
    if (error) {
      // Gracefully fall back to single-coordinator column if upgrade-multiple-coordinators.sql is not yet applied
      return [];
    }
    const batch = (data ?? []) as EventCoordinator[];
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) break;
  }
  return rows;
}

export async function loadPublicData() {
  const [teams, events, awards, tallies, eventCoordinators] = await Promise.all([
    readAll<Team>("prov_teams"),
    readAll<MeetEvent>("prov_events"),
    readAll<EventAward>("prov_event_awards"),
    readAll<MedalRow>("prov_medal_tallies", "*", "teamid"),
    loadEventCoordinators(),
  ]);
  return { teams, events, awards, tallies, eventCoordinators };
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

function isMissingFunctionError(error: { code?: string; message?: string } | null) {
  if (!error) return false;
  const msg = (error.message ?? "").toLowerCase();
  return error.code === "PGRST202" || error.code === "42883" || msg.includes("could not find the function");
}

export async function saveEventCoordinatorAssignments(
  assignments: { event_id: number; coordinator_ids: number[] }[],
) {
  if (!assignments.length) return 0;
  const db = requireSupabase();
  const cleaned = assignments.map((item) => ({
    event_id: item.event_id,
    coordinator_ids: [...new Set(item.coordinator_ids.filter((id) => Number.isInteger(id) && id > 0))],
  }));
  const { data, error } = await db.rpc("prov_set_event_coordinators", {
    p_assignments: cleaned,
  });
  if (!error) {
    return typeof data === "number" ? data : cleaned.length;
  }
  if (isMissingFunctionError(error)) {
    if (cleaned.some((item) => item.coordinator_ids.length > 1)) {
      throw new Error(
        "Database upgrade required: run supabase/upgrade-multiple-coordinators.sql in Supabase SQL Editor to assign more than one coordinator per event.",
      );
    }
    const { data: legacyData, error: legacyError } = await db.rpc(
      "prov_set_event_assignments",
      {
        p_assignments: cleaned.map((item) => ({
          event_id: item.event_id,
          coordinator_id: item.coordinator_ids[0] ?? null,
        })),
      },
    );
    if (legacyError) throw legacyError;
    return typeof legacyData === "number" ? legacyData : cleaned.length;
  }
  throw error;
}

export async function assignCoordinatorToEvents(
  coordinatorId: number,
  eventIds: number[],
) {
  const cleanIds = [...new Set(eventIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (!cleanIds.length) return 0;
  const db = requireSupabase();
  const { data, error } = await db.rpc("prov_assign_coordinator_to_events", {
    p_coordinator_id: coordinatorId,
    p_event_ids: cleanIds,
  });
  if (!error) {
    return typeof data === "number" ? data : cleanIds.length;
  }
  if (isMissingFunctionError(error)) {
    const { data: legacyData, error: legacyError } = await db.rpc(
      "prov_set_event_assignments",
      {
        p_assignments: cleanIds.map((event_id) => ({
          event_id,
          coordinator_id: coordinatorId,
        })),
      },
    );
    if (legacyError) throw legacyError;
    return typeof legacyData === "number" ? legacyData : cleanIds.length;
  }
  throw error;
}

export async function saveEvent(
  event: Partial<MeetEvent> &
    Pick<MeetEvent, "title" | "division"> & { coordinator_ids?: number[] },
) {
  const db = requireSupabase();
  const coordinatorIds = event.coordinator_ids
    ? [...new Set(event.coordinator_ids.filter((id) => Number.isInteger(id) && id > 0))]
    : event.coordinatorid
      ? [event.coordinatorid]
      : [];
  const payload = {
    title: event.title.trim(),
    sport_name: event.sport_name?.trim() || null,
    sport_category: event.sport_category?.trim() || null,
    event_category: event.event_category?.trim() || null,
    division: event.division,
    coordinatorid: coordinatorIds[0] ?? null,
    status: event.status ?? "Pending",
  };
  let savedId = event.id;
  if (event.id) {
    const { error } = await db.from("prov_events").update(payload).eq("id", event.id);
    if (error) throw error;
  } else {
    const query = MEET_FINALIZED
      ? db
          .from("prov_events")
          .insert({ ...payload, updatedat: null, last_updated_by: null })
      : db.from("prov_events").insert(payload);
    const { data: inserted, error } = await query
      .select("id")
      .single();
    if (error) throw error;
    savedId = inserted?.id;
  }
  if (savedId && event.coordinator_ids !== undefined) {
    await saveEventCoordinatorAssignments([
      { event_id: savedId, coordinator_ids: coordinatorIds },
    ]);
  }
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
  const db = requireSupabase();
  const { error } = await db.rpc("prov_publish_awards", {
    p_event_id: event.id,
    p_awards: awards,
  });
  if (!error) return;
  const msg = (error.message ?? "").toLowerCase();
  if (awards.length === 0 && msg.includes("at least one award is required")) {
    if (
      event.status === "Completed" ||
      event.goldteamid !== null ||
      event.silverteamid !== null ||
      event.bronzeteamid !== null
    ) {
      await clearResult(event.id);
    }
    const { error: statusError } = await db
      .from("prov_events")
      .update({ status: "Completed" })
      .eq("id", event.id);
    if (statusError) throw statusError;
    return;
  }
  throw error;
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
    shoe_size: qualifier.shoe_size?.trim() || null,
    contact_number: qualifier.contact_number?.trim() || null,
    ...(qualifier.id && MEET_FINALIZED
      ? {}
      : MEET_FINALIZED
        ? { updated_by: null }
        : {
            updated_by: userData.user?.id ?? null,
            updated_at: new Date().toISOString(),
          }),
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
      shoe_size: item.shoe_size?.trim() || null,
      contact_number: item.contact_number?.trim() || null,
      ...(MEET_FINALIZED
        ? { updated_by: item.updated_by, updated_at: item.updated_at }
        : {
            updated_by: userData.user?.id ?? null,
            updated_at: updatedAt,
          }),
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
      ...(MEET_FINALIZED
        ? { updated_by: null }
        : { updated_by: userData.user?.id ?? null }),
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
