// Deploy only to the NEW Supabase project. The service key stays in Supabase's
// Edge Function environment and is never embedded in the React application.
import { createClient } from "@supabase/supabase-js";

// This file runs in Supabase's Deno runtime, not in the React browser bundle.
// A narrow runtime type also lets the React workspace's TypeScript checker
// validate the function without requiring Deno globals in every source file.
const edgeRuntime = (globalThis as unknown as {
  Deno: {
    env: { get(name: string): string | undefined };
    serve(handler: (request: Request) => Response | Promise<Response>): void;
  };
}).Deno;

const DEFAULT_ALLOWED_ORIGINS = [
  "https://boholmeet.onrender.com",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:4173",
  "http://127.0.0.1:4173",
];

function getAllowedOrigins(): Set<string> {
  const allowed = new Set(DEFAULT_ALLOWED_ORIGINS);
  const siteUrl = edgeRuntime.env.get("SITE_URL")?.trim();
  if (siteUrl) {
    try {
      allowed.add(new URL(siteUrl).origin);
    } catch {
      // Ignore invalid SITE_URL
    }
  }
  const extra = edgeRuntime.env.get("ALLOWED_ORIGINS") ?? "";
  for (const item of extra.split(",")) {
    const trimmed = item.trim();
    if (trimmed) allowed.add(trimmed);
  }
  return allowed;
}

function corsHeadersFor(origin: string | null, allowed: Set<string>): Record<string, string> {
  const base: Record<string, string> = {
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    Vary: "Origin",
  };
  if (origin && allowed.has(origin)) {
    base["Access-Control-Allow-Origin"] = origin;
  }
  return base;
}

function json(body: unknown, status = 200, corsHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function validPassword(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length < 8 || value.length > 128) return false;
  const lower = value.toLowerCase();
  if (lower === "coordinator" || lower === "password" || value === "12345678")
    return false;
  return /[a-zA-Z]/.test(value) && /[0-9]/.test(value);
}

function validEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function accountEmail(username: string) {
  return `${username}@accounts.provmeet.example.com`;
}

edgeRuntime.serve(async (request) => {
  const origin = request.headers.get("Origin");
  const allowedOrigins = getAllowedOrigins();
  const cors = corsHeadersFor(origin, allowedOrigins);
  if (origin && !allowedOrigins.has(origin)) {
    return json({ error: "Origin not allowed" }, 403, cors);
  }
  if (request.method === "OPTIONS")
    return new Response(null, { status: 204, headers: cors });
  if (request.method !== "POST")
    return json({ error: "Method not allowed" }, 405, cors);
  const token = request.headers
    .get("Authorization")
    ?.replace(/^Bearer\s+/i, "");
  if (!token) return json({ error: "Sign-in required" }, 401, cors);
  const url = edgeRuntime.env.get("SUPABASE_URL");
  const serviceKey = edgeRuntime.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceKey)
    return json({ error: "Function configuration missing" }, 500, cors);
  const admin = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: caller, error: identityError } =
    await admin.auth.getUser(token);
  if (identityError || !caller.user)
    return json({ error: "Invalid session" }, 401, cors);
  const { data: profile, error: profileError } = await admin
    .from("prov_coordinators")
    .select("id,username,is_admin")
    .eq("auth_user_id", caller.user.id)
    .single();
  if (profileError || !profile)
    return json({ error: "No coordinator account" }, 403, cors);
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return json({ error: "Invalid request" }, 400, cors);
    body = parsed as Record<string, unknown>;
  } catch {
    return json({ error: "Invalid request" }, 400, cors);
  }

  if (!profile.is_admin)
    return json({ error: "Administrator access required" }, 403, cors);

  const reply = (payload: unknown, status = 200) => json(payload, status, cors);

  if (body.action === "list-pending") {
    const { data: coords } = await admin
      .from("prov_coordinators")
      .select("auth_user_id, email");
    const existingAuthIds = new Set(
      (coords ?? []).map((c) => c.auth_user_id as string).filter(Boolean),
    );
    const existingEmails = new Set(
      (coords ?? [])
        .map((c) => ((c.email as string) || "").toLowerCase().trim())
        .filter(Boolean),
    );

    const results: Array<Record<string, unknown>> = [];

    // Query prov_coordinator_requests table if it exists
    try {
      const { data: reqs } = await admin
        .from("prov_coordinator_requests")
        .select("*")
        .eq("status", "pending")
        .not("email", "like", "%@accounts.provmeet.example.com")
        .order("created_at", { ascending: false });
      if (reqs && reqs.length > 0) {
        for (const r of reqs) {
          const reqEmail = ((r.email as string) || "").toLowerCase().trim();
          // Filter out requests for accounts that are already coordinators
          if (
            !existingAuthIds.has(r.auth_user_id as string) &&
            !existingEmails.has(reqEmail)
          ) {
            results.push(r);
          }
        }
      }
    } catch {
      // Table may not exist yet
    }

    const seenAuthIds = new Set(results.map((r) => r.auth_user_id as string));

    // Fallback: check auth.users directly via admin API (paginated)
    try {
      for (let page = 1; ; page++) {
        const { data: authUsers } = await admin.auth.admin.listUsers({
          page,
          perPage: 1000,
        });
        const users = authUsers?.users ?? [];
        for (const u of users) {
          const email = (u.email ?? "").toLowerCase().trim();
          // Never list internal username/password credential accounts as pending Google signups
          if (!email || email.endsWith("@accounts.provmeet.example.com")) continue;

          // Only auto-link when email is verified AND coordinator has no auth_user_id yet.
          if (existingEmails.has(email)) {
            if (u.email_confirmed_at) {
              try {
                await admin
                  .from("prov_coordinators")
                  .update({ auth_user_id: u.id })
                  .ilike("email", email)
                  .is("auth_user_id", null);
              } catch {
                // Ignore
              }
            }
            continue;
          }

          if (!existingAuthIds.has(u.id) && !seenAuthIds.has(u.id)) {
            results.push({
              id: `auth_${u.id}`,
              auth_user_id: u.id,
              email: u.email ?? "",
              fullname:
                (u.user_metadata?.full_name as string) ||
                (u.user_metadata?.name as string) ||
                u.email?.split("@")[0] ||
                "Google User",
              status: "pending",
              created_at: u.created_at,
            });
            seenAuthIds.add(u.id);
          }
        }
        if (users.length < 1000) break;
      }
    } catch {
      // Ignore
    }

    return reply({ requests: results });
  }

  if (body.action === "reject-user") {
    const authUserId =
      typeof body.authUserId === "string" ? body.authUserId.trim() : null;
    const requestId = typeof body.requestId === "number" ? body.requestId : null;

    if (!authUserId && !requestId)
      return reply({ error: "authUserId or requestId required" }, 400);

    if (requestId) {
      try {
        await admin
          .from("prov_coordinator_requests")
          .update({ status: "rejected", reviewed_at: new Date().toISOString() })
          .eq("id", requestId);
      } catch {
        // Ignore
      }
    }

    if (authUserId) {
      try {
        await admin
          .from("prov_coordinator_requests")
          .delete()
          .eq("auth_user_id", authUserId);
      } catch {
        // Ignore
      }

      // Permanently delete user from Supabase Auth so they never return on refresh!
      try {
        await admin.auth.admin.deleteUser(authUserId);
      } catch (authDelErr) {
        console.warn("Could not delete from auth.users:", authDelErr);
      }
    }

    return reply({ ok: true, message: "Pending sign-up rejected and removed" });
  }

  if (body.action === "approve-user") {
    const authUserId =
      typeof body.authUserId === "string" ? body.authUserId.trim() : null;
    const rawFullname =
      typeof body.fullname === "string" ? body.fullname.trim() : "";
    const isAdmin = body.isAdmin === true;

    if (!authUserId) return reply({ error: "Auth user ID required" }, 400);

    const { data: authLookup, error: authLookupErr } =
      await admin.auth.admin.getUserById(authUserId);
    if (authLookupErr || !authLookup?.user) {
      return reply({ error: "Authentication user not found" }, 404);
    }

    const email = (authLookup.user.email ?? "").trim().toLowerCase();
    const emailVerified = Boolean(authLookup.user.email_confirmed_at);
    if (!email || email.endsWith("@accounts.provmeet.example.com")) {
      return reply({ error: "Invalid or synthetic account email" }, 400);
    }

    const fullname = (
      rawFullname ||
      (authLookup.user.user_metadata?.full_name as string) ||
      (authLookup.user.user_metadata?.name as string) ||
      email.split("@")[0] ||
      "Coordinator"
    ).slice(0, 100);

    const { data: existing } = await admin
      .from("prov_coordinators")
      .select("id")
      .eq("auth_user_id", authUserId)
      .maybeSingle();
    if (existing) {
      return reply({ ok: true, message: "User is already a coordinator", coordinator_id: existing.id });
    }

    // Only link an unlinked coordinator profile if the email is verified in auth.users.
    // Never overwrite an already-linked auth_user_id.
    const { data: existingEmail } = await admin
      .from("prov_coordinators")
      .select("id,username,is_admin,auth_user_id")
      .ilike("email", email)
      .maybeSingle();
    if (existingEmail) {
      if (existingEmail.auth_user_id && existingEmail.auth_user_id !== authUserId) {
        return reply(
          { error: "A coordinator account with this email is already linked to another login" },
          409,
        );
      }
      if (!emailVerified) {
        return reply(
          { error: "Email address must be verified before linking to an existing coordinator" },
          400,
        );
      }
      const { error: linkErr } = await admin
        .from("prov_coordinators")
        .update({
          auth_user_id: authUserId,
          is_admin: isAdmin || existingEmail.is_admin,
        })
        .eq("id", existingEmail.id);
      if (linkErr) return reply({ error: linkErr.message }, 400);
      try {
        await admin
          .from("prov_coordinator_requests")
          .update({ status: "approved", email, reviewed_at: new Date().toISOString() })
          .eq("auth_user_id", authUserId);
      } catch {
        // Table may not exist yet
      }
      return reply({
        ok: true,
        message: "Linked verified Google account to existing coordinator profile",
        coordinator_id: existingEmail.id,
      });
    }

    let baseUsername = (email.split("@")[0] || "coord")
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, "");
    if (baseUsername.length < 3) baseUsername = "coord_" + baseUsername;
    baseUsername = baseUsername.slice(0, 40);
    let username = baseUsername;
    let counter = 1;

    while (true) {
      const { data: taken } = await admin
        .from("prov_coordinators")
        .select("id")
        .eq("username", username)
        .maybeSingle();
      if (!taken) break;
      counter++;
      username = `${baseUsername}${counter}`;
    }

    const { data: newCoord, error: insertErr } = await admin
      .from("prov_coordinators")
      .insert({
        username,
        fullname,
        email,
        is_admin: isAdmin,
        auth_user_id: authUserId,
        passwordhash: "",
        must_change_password: false,
      })
      .select("id")
      .maybeSingle();
    if (insertErr) return reply({ error: insertErr.message }, 400);

    try {
      await admin
        .from("prov_coordinator_requests")
        .update({ status: "approved", email, reviewed_at: new Date().toISOString() })
        .eq("auth_user_id", authUserId);
    } catch {
      // Table may not exist yet
    }

    return reply({ ok: true, coordinator_id: newCoord?.id });
  }
  if (body.action === "create") {
    const username =
      typeof body.username === "string"
        ? body.username.trim().toLowerCase()
        : "";
    const fullname =
      typeof body.fullname === "string" ? body.fullname.trim() : "";
    if (
      !/^[a-z0-9._-]{1,50}$/.test(username) ||
      !fullname ||
      fullname.length > 100 ||
      !validPassword(body.password)
    )
      return reply(
        {
          error:
            "Valid username, full name, and an 8–128 character password containing letters and numbers are required",
        },
        400,
      );
    const rawEmail =
      typeof body.email === "string" && body.email.trim()
        ? body.email.trim().toLowerCase()
        : null;
    if (rawEmail && !validEmail(rawEmail)) {
      return reply({ error: "Enter a valid email address" }, 400);
    }
    const { data: created, error: authError } =
      await admin.auth.admin.createUser({
        email: accountEmail(username),
        password: body.password,
        email_confirm: true,
      });
    if (authError || !created.user)
      return reply(
        { error: authError?.message ?? "Could not create account" },
        400,
      );
    const { error: rowError } = await admin.from("prov_coordinators").insert({
      username,
      fullname,
      email: rawEmail,
      is_admin: body.isAdmin === true,
      auth_user_id: created.user.id,
      passwordhash: "",
      must_change_password: false,
    });
    if (rowError) {
      await admin.auth.admin.deleteUser(created.user.id);
      return reply({ error: rowError.message }, 400);
    }
    return reply({ ok: true });
  }
  const id =
    typeof body.id === "number" && Number.isInteger(body.id) ? body.id : null;
  if (!id) return reply({ error: "Coordinator ID is required" }, 400);
  const { data: target, error: targetError } = await admin
    .from("prov_coordinators")
    .select("id,username,auth_user_id,is_admin")
    .eq("id", id)
    .single();
  if (targetError || !target?.auth_user_id)
    return reply({ error: "Coordinator not found" }, 404);
  if (body.action === "reset-password") {
    if (!validPassword(body.password))
      return reply(
        { error: "Use an 8–128 character password with both letters and numbers" },
        400,
      );
    const { error: resetError } = await admin.auth.admin.updateUserById(
      target.auth_user_id,
      { password: body.password },
    );
    if (resetError) return reply({ error: resetError.message }, 400);
    const { error: rowError } = await admin
      .from("prov_coordinators")
      .update({ must_change_password: false })
      .eq("id", id);
    if (rowError) return reply({ error: rowError.message }, 500);
    return reply({ ok: true });
  }
  if (body.action === "update") {
    const fullname =
      typeof body.fullname === "string" ? body.fullname.trim() : "";
    if (!fullname || fullname.length > 100)
      return reply({ error: "Enter a valid full name" }, 400);
    if (id === profile.id && body.isAdmin !== true)
      return reply({ error: "You cannot remove your own admin access" }, 400);

    const updatePayload: Record<string, unknown> = {
      fullname,
      is_admin: body.isAdmin === true,
    };

    if (typeof body.username === "string" && body.username.trim()) {
      const cleaned = body.username.trim().toLowerCase();
      if (!/^[a-z0-9._-]{1,50}$/.test(cleaned))
        return reply({ error: "Invalid username format" }, 400);
      if (cleaned !== target.username) {
        const { data: authTarget } = await admin.auth.admin.getUserById(
          target.auth_user_id,
        );
        const currentAuthEmail = (authTarget?.user?.email ?? "").toLowerCase();
        if (currentAuthEmail.endsWith("@accounts.provmeet.example.com")) {
          const { error: authEmailErr } = await admin.auth.admin.updateUserById(
            target.auth_user_id,
            { email: accountEmail(cleaned), email_confirm: true },
          );
          if (authEmailErr) {
            return reply({ error: authEmailErr.message }, 400);
          }
        }
      }
      updatePayload.username = cleaned;
    }

    if (typeof body.email === "string") {
      const cleanedEmail = body.email.trim().toLowerCase();
      if (cleanedEmail && !validEmail(cleanedEmail)) {
        return reply({ error: "Enter a valid email address" }, 400);
      }
      updatePayload.email = cleanedEmail || null;
    }

    const { error: updateError } = await admin
      .from("prov_coordinators")
      .update(updatePayload)
      .eq("id", id);
    if (updateError) return reply({ error: updateError.message }, 400);
    return reply({ ok: true });
  }
  if (body.action === "delete") {
    if (id === profile.id)
      return reply({ error: "You cannot delete your own account" }, 400);

    // Remove coordinator from multi-coordinator assignments and promote any remaining
    // co-coordinator to prov_events.coordinatorid (or null if none remain).
    try {
      await admin
        .from("prov_event_coordinators")
        .delete()
        .eq("coordinator_id", target.id);
    } catch {
      // Table may not exist on older deployments
    }

    const { data: primaryEvents } = await admin
      .from("prov_events")
      .select("id")
      .eq("coordinatorid", target.id);

    for (const ev of primaryEvents ?? []) {
      let replacementId: number | null = null;
      try {
        const { data: nextCoord } = await admin
          .from("prov_event_coordinators")
          .select("coordinator_id")
          .eq("event_id", ev.id)
          .order("assigned_at", { ascending: true })
          .limit(1)
          .maybeSingle();
        if (nextCoord?.coordinator_id) {
          replacementId = nextCoord.coordinator_id as number;
        }
      } catch {
        // Ignore if join table is absent
      }
      await admin
        .from("prov_events")
        .update({ coordinatorid: replacementId })
        .eq("id", ev.id);
    }

    // Delete coordinator record
    const { error: coordDeleteError } = await admin
      .from("prov_coordinators")
      .delete()
      .eq("id", target.id);
    if (coordDeleteError) return reply({ error: coordDeleteError.message }, 400);

    if (target.auth_user_id) {
      try {
        await admin
          .from("prov_coordinator_requests")
          .delete()
          .eq("auth_user_id", target.auth_user_id);
      } catch {
        // Ignore if requests table is absent
      }
      const { error: deleteError } = await admin.auth.admin.deleteUser(
        target.auth_user_id,
      );
      if (deleteError) return reply({ error: deleteError.message }, 400);
    }
    return reply({ ok: true });
  }
  return reply({ error: "Unknown action" }, 400);
});
