import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { Session } from "@supabase/supabase-js";
import type { AppData } from "./App";
import {
  assignCoordinatorToEvents,
  bulkAddQualifiers,
  bulkDeleteQualifiers,
  loadCoordinatorRequests,
  loadCoordinators,
  loadQualifiers,
  removeEvent,
  removeQualifier,
  saveEvent,
  saveEventCoordinatorAssignments,
  saveQualifier,
} from "./data";
import { requireSupabase, supabase, usernameEmail } from "./supabase";
import {
  DIVISIONS,
  eventCoordinatorIds,
  isCoordinatorAssigned,
  SPORTS_CATEGORIES,
  type Coordinator,
  type CoordinatorRequest,
  type Division,
  type EventCoordinator,
  type MeetEvent,
  type Qualifier,
} from "./types";

type Nav = (path: string) => void;
const blankEvent = {
  title: "",
  sport_name: "",
  sport_category: "Boys",
  event_category: "Individual",
  division: "Secondary" as Division,
  coordinator_ids: [] as number[],
  status: "Pending" as MeetEvent["status"],
};

function message(cause: unknown) {
  if (cause instanceof Error) return cause.message;
  if (cause && typeof cause === "object") {
    const problem = cause as {
      message?: unknown;
      details?: unknown;
      hint?: unknown;
      code?: unknown;
    };
    const parts = [problem.message, problem.details, problem.hint]
      .filter((value): value is string =>
        typeof value === "string" && value.trim().length > 0,
      )
      .map((value) => value.trim());
    if (parts.length) {
      const code =
        typeof problem.code === "string" && problem.code.trim()
          ? ` (${problem.code.trim()})`
          : "";
      return `${[...new Set(parts)].join(" ")}${code}`;
    }
  }
  return "The operation failed.";
}
function signInError(error: {
  code?: string;
  status?: number;
  message: string;
}) {
  if (error.status === 429 || error.code?.includes("rate_limit"))
    return "Too many sign-in attempts. Please wait a few minutes and try again.";
  if (error.code === "email_not_confirmed")
    return "This account has not been confirmed in Supabase Authentication.";
  if (error.code === "weak_password")
    return "Supabase rejected this password under the project’s password security policy.";
  if (error.code === "invalid_credentials" || error.code === "invalid_grant")
    return "Invalid username or password.";
  if (error.status === 0 || error.message.toLowerCase().includes("fetch"))
    return "Could not reach Supabase Authentication. Check your connection and try again.";
  return `Sign-in failed: ${error.message}`;
}

function GoogleIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path
        fill="#4285F4"
        d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.8-2.4 3.66v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.15z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.1-6.72-4.93H1.24v3.15C3.26 21.4 7.34 24 12 24z"
      />
      <path
        fill="#FBBC05"
        d="M5.28 14.27c-.25-.72-.38-1.49-.38-2.27s.13-1.55.38-2.27V6.58H1.24C.45 8.16 0 9.98 0 12c0 2.02.45 3.84 1.24 5.42l4.04-3.15z"
      />
      <path
        fill="#EA4335"
        d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.34 0 3.26 2.6 1.24 6.58l4.04 3.15c.95-2.83 3.6-4.98 6.72-4.98z"
      />
    </svg>
  );
}

export function LoginPage({
  profile,
  session,
  navigate,
  onSignOut,
  onCheckStatus,
}: {
  profile: Coordinator | null;
  session?: Session | null;
  navigate: Nav;
  onSignOut?: () => void;
  onCheckStatus?: () => Promise<void> | void;
}) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [checkingStatus, setCheckingStatus] = useState(false);
  const [requestRecorded, setRequestRecorded] = useState(false);
  const [statusFeedback, setStatusFeedback] = useState("");

  useEffect(() => {
    if (typeof window === "undefined") return;
    const hash = window.location.hash.replace(/^#/, "");
    const hashParams = new URLSearchParams(hash);
    const searchParams = new URLSearchParams(window.location.search);
    const oauthError =
      hashParams.get("error_description") ||
      searchParams.get("error_description") ||
      hashParams.get("error") ||
      searchParams.get("error");
    if (oauthError) {
      setError(decodeURIComponent(oauthError.replace(/\+/g, " ")));
      window.history.replaceState(null, "", "/login");
    }
  }, []);

  useEffect(() => {
    if (!profile) return;
    const timer = window.setTimeout(() => navigate("/"), 1400);
    return () => window.clearTimeout(timer);
  }, [profile, navigate]);

  useEffect(() => {
    if (!session?.user || profile) return;
    const email = session.user.email ?? "";
    // Synthetic credential accounts (@accounts.provmeet.example.com) are username/password logins, never Google sign-ups!
    if (!email || email.toLowerCase().endsWith("@accounts.provmeet.example.com")) return;

    // Automatically queue any unapproved Google user for administrator confirmation
    void registerUserRequest();
  }, [session, profile]);

  async function registerUserRequest(): Promise<boolean> {
    if (!supabase || !session?.user) return false;
    const email = session.user.email ?? "";
    const rawName =
      (session.user.user_metadata?.full_name as string | undefined) ||
      (session.user.user_metadata?.name as string | undefined) ||
      email.split("@")[0] ||
      "Coordinator";
    try {
      const { data: existing } = await supabase
        .from("prov_coordinator_requests")
        .select("id,status")
        .eq("auth_user_id", session.user.id)
        .maybeSingle();

      if (existing) {
        setRequestRecorded(true);
        return true;
      }

      const { error: insErr } = await supabase.from("prov_coordinator_requests").insert({
        auth_user_id: session.user.id,
        email,
        fullname: rawName,
        status: "pending",
      });

      if (!insErr) {
        setRequestRecorded(true);
        return true;
      }

      const { error: upsertErr } = await supabase.from("prov_coordinator_requests").upsert(
        {
          auth_user_id: session.user.id,
          email,
          fullname: rawName,
          status: "pending",
        },
        { onConflict: "auth_user_id" },
      );

      if (!upsertErr) {
        setRequestRecorded(true);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  async function handleSignOut() {
    localStorage.removeItem("google_auth_flow");
    sessionStorage.removeItem("google_auth_flow");
    if (supabase) {
      await supabase.auth.signOut();
    }
    if (onSignOut) onSignOut();
    setError("");
    setStatusFeedback("");
    window.history.replaceState(null, "", "/login");
  }

  async function handleGoogleAuth() {
    setBusy(true);
    setError("");
    try {
      const { error: oauthError } = await requireSupabase().auth.signInWithOAuth({
        provider: "google",
        options: {
          redirectTo: `${window.location.origin}/login`,
        },
      });
      if (oauthError) throw oauthError;
    } catch (cause) {
      setError(message(cause));
      setBusy(false);
    }
  }

  async function handleCheckStatus() {
    setCheckingStatus(true);
    setStatusFeedback("");
    try {
      if (onCheckStatus) await onCheckStatus();
      if (supabase && session?.user) {
        const { data: req } = await supabase
          .from("prov_coordinator_requests")
          .select("status")
          .eq("auth_user_id", session.user.id)
          .maybeSingle();
        if (req?.status === "rejected") {
          setStatusFeedback("Your registration request was declined by the administrator.");
        } else if (req?.status === "approved") {
          setStatusFeedback("Registration approved! Connecting to system…");
          if (onCheckStatus) await onCheckStatus();
        } else {
          setStatusFeedback("Status checked: Still awaiting administrator confirmation.");
        }
      }
    } catch {
      setStatusFeedback("Could not refresh status. Please try again in a moment.");
    } finally {
      setCheckingStatus(false);
    }
  }

  async function signIn(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const { error: loginError } =
        await requireSupabase().auth.signInWithPassword({
          email: usernameEmail(username),
          password,
        });
      if (loginError) throw new Error(signInError(loginError));
      setPassword("");
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }

  if (profile)
    return (
      <section className="panel auth-card">
        <h1>Signed in</h1>
        <div className="alert success" role="status">
          Welcome, {profile.fullname}. Redirecting to Home…
        </div>
      </section>
    );

  if (session?.user && !profile) {
    const userEmail = session.user.email ?? "";
    const isSyntheticCredential = userEmail
      .toLowerCase()
      .endsWith("@accounts.provmeet.example.com");

    if (isSyntheticCredential) {
      return (
        <section className="panel auth-card">
          <h1>Coordinator Account</h1>
          <div className="alert warning" role="status">
            Loading your coordinator profile… If this message persists, please sign out and sign in again.
          </div>
          <button
            type="button"
            className="secondary-btn auth-signout-btn"
            onClick={() => {
              if (onSignOut) onSignOut();
              else void requireSupabase().auth.signOut();
            }}
          >
            <i className="bi bi-box-arrow-right" aria-hidden="true" />
            <span>Sign out</span>
          </button>
        </section>
      );
    }

    const rawName =
      (session.user.user_metadata?.full_name as string | undefined) ||
      (session.user.user_metadata?.name as string | undefined) ||
      userEmail.split("@")[0] ||
      "Google User";

    return (
      <section className="panel auth-card pending-auth-card">
        <span className="eyebrow dark">Coordinator Access</span>
        <div className="pending-status-banner confirmation-banner">
          <div className="pending-badge-icon confirmation-badge-icon">
            <i className="bi bi-hourglass-split" aria-hidden="true" />
          </div>
          <div>
            <h1>Waiting for Approval</h1>
            <span className="pending-status-pill">
              <i className="bi bi-clock-history" aria-hidden="true" /> Pending Administrator Confirmation
            </span>
          </div>
        </div>

        <div className="pending-details-box">
          <div className="pending-detail-row">
            <span className="pending-detail-label">Full Name</span>
            <span className="pending-detail-value">{rawName}</span>
          </div>
          <div className="pending-detail-row">
            <span className="pending-detail-label">Google Email</span>
            <span className="pending-detail-value email-accent">{userEmail}</span>
          </div>
          <div className="pending-detail-row">
            <span className="pending-detail-label">Status</span>
            <span className="pending-detail-value">
              {requestRecorded
                ? "Application Queued for Administrator Approval"
                : "Waiting for Approval"}
            </span>
          </div>
        </div>

        <div className="alert info-status" role="status">
          <div>
            <strong>Access Pending Administrator Approval</strong>
            <p style={{ margin: "0.35rem 0 0", fontSize: "0.86rem", lineHeight: 1.45 }}>
              You signed in with <strong>{userEmail}</strong>. Your coordinator account has been automatically queued for administrator review. Once an administrator confirms your account and assigns your designated sport and division in the <strong>Coordinator Directory</strong>, you will be granted access to official scoring.
            </p>
          </div>
        </div>

        {statusFeedback && (
          <div className="alert info-status" role="status">
            <i className="bi bi-info-circle-fill" aria-hidden="true" />
            <span>{statusFeedback}</span>
          </div>
        )}

        <div className="auth-action-stack">
          <button
            type="button"
            className="check-status-btn"
            disabled={checkingStatus}
            onClick={() => void handleCheckStatus()}
          >
            <i className={`bi bi-arrow-clockwise ${checkingStatus ? "spin" : ""}`} aria-hidden="true" />
            <span>{checkingStatus ? "Checking status…" : "Check Approval Status"}</span>
          </button>
          <button
            type="button"
            className="secondary-btn auth-signout-btn"
            onClick={() => void handleSignOut()}
          >
            <i className="bi bi-box-arrow-right" aria-hidden="true" />
            <span>Sign out / Switch account</span>
          </button>
          <button
            type="button"
            className="auth-secondary-btn"
            onClick={() => navigate("/")}
          >
            Return to Public Live Results
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="panel auth-card">
      <span className="eyebrow dark">Secure access</span>
      <h1>Sign In</h1>
      <p>
        Sign in with your Google account or coordinator credentials to manage events and official scoring.
      </p>

      {error && (
        <div className="alert error" role="alert">
          {error}
        </div>
      )}

      <button
        type="button"
        className="google-auth-btn"
        onClick={() => void handleGoogleAuth()}
        disabled={busy}
      >
        <GoogleIcon />
        <span>{busy ? "Connecting to Google…" : "Sign in with Google"}</span>
      </button>

      <p className="auth-google-note">
        <i className="bi bi-info-circle-fill" /> New coordinators signing in with Google will be automatically queued for administrator approval in the Coordinator Directory.
      </p>

      <div className="auth-divider">
        <span>or sign in with credentials</span>
      </div>
      <form onSubmit={signIn} className="form-stack">
        <label>
          Username or email
          <input
            autoComplete="username"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            required
          />
        </label>
        <label>
          Password
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
        </label>
        <button disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
      </form>
    </section>
  );
}

export function ManagePage({
  data,
  profile,
  admin,
  section,
  refresh,
  navigate,
}: {
  data: AppData;
  profile: Coordinator;
  admin: boolean;
  section: "events" | "assignments" | "coordinators";
  refresh: () => Promise<void>;
  navigate: Nav;
}) {
  const [coordinators, setCoordinators] = useState<Coordinator[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    if (admin)
      void loadCoordinators()
        .then(setCoordinators)
        .catch((cause) => setError(message(cause)));
  }, [admin]);

  if (admin && section === "coordinators") {
    return (
      <CoordinatorAdmin
        coordinators={coordinators}
        loadError={error}
        reload={async () => setCoordinators(await loadCoordinators())}
        events={data.events}
        eventCoordinators={data.eventCoordinators}
        refreshEvents={refresh}
      />
    );
  }

  return (
    <EventManagement
      data={data}
      profile={profile}
      admin={admin}
      coordinators={coordinators}
      loadError={error}
      refresh={refresh}
      navigate={navigate}
    />
  );
}

const MANAGE_FILTERS_KEY = "prov_manage_event_filters";

function EventManagement({
  data,
  profile,
  admin,
  coordinators,
  loadError,
  refresh,
  navigate,
}: {
  data: AppData;
  profile: Coordinator;
  admin: boolean;
  coordinators: Coordinator[];
  loadError: string;
  refresh: () => Promise<void>;
  navigate: Nav;
}) {
  const [selected, setSelected] = useState<MeetEvent | null>(null);
  const [form, setForm] = useState({ ...blankEvent });
  const [editorOpen, setEditorOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [divisionFilter, setDivisionFilter] = useState("All Divisions");
  const [sportFilter, setSportFilter] = useState("All Sports");
  const [coordPickerEvent, setCoordPickerEvent] = useState<MeetEvent | null>(null);
  const [coordPickerSearch, setCoordPickerSearch] = useState("");
  const [coordPickerDraftIds, setCoordPickerDraftIds] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState(loadError);
  const editorRef = useRef<HTMLDivElement>(null);
  const coordinatorById = useMemo(
    () => new Map(coordinators.map((c) => [c.id, c])),
    [coordinators],
  );
  const sports = useMemo(
    () => [...new Set(data.events.map((item) => item.sport_name).filter((value): value is string => Boolean(value)))].sort(),
    [data.events],
  );
  const visible = useMemo(() => {
    const query = search.trim().toLowerCase();
    return data.events.filter((event) => {
      if (!admin && !isCoordinatorAssigned(event, profile.id, data.eventCoordinators)) return false;
      if (divisionFilter !== "All Divisions" && event.division !== divisionFilter) return false;
      if (sportFilter !== "All Sports" && event.sport_name !== sportFilter) return false;
      return !query || `${event.title} ${event.sport_name ?? ""}`.toLowerCase().includes(query);
    });
  }, [data.events, data.eventCoordinators, admin, profile.id, search, divisionFilter, sportFilter]);

  useEffect(() => {
    const saved = sessionStorage.getItem(MANAGE_FILTERS_KEY);
    if (saved) {
      try {
        const filters = JSON.parse(saved) as { search?: string; division?: string; sport?: string };
        setSearch(filters.search ?? "");
        setDivisionFilter(filters.division ?? "All Divisions");
        setSportFilter(filters.sport ?? "All Sports");
      } catch { sessionStorage.removeItem(MANAGE_FILTERS_KEY); }
    }
    if (sessionStorage.getItem("prov_manage_new_event") === "1") {
      sessionStorage.removeItem("prov_manage_new_event");
      setSelected(null);
      setForm({ ...blankEvent });
      setEditorOpen(true);
      window.setTimeout(() => editorRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
    }
  }, []);
  useEffect(() => {
    sessionStorage.setItem(MANAGE_FILTERS_KEY, JSON.stringify({ search, division: divisionFilter, sport: sportFilter }));
  }, [search, divisionFilter, sportFilter]);

  function openEditor(event?: MeetEvent) {
    setSelected(event ?? null);
    setForm(event ? {
      title: event.title,
      sport_name: event.sport_name ?? "",
      sport_category: event.sport_category ?? "Boys",
      event_category: event.event_category ?? "Individual",
      division: event.division,
      coordinator_ids: eventCoordinatorIds(event, data.eventCoordinators),
      status: event.status,
    } : { ...blankEvent });
    setEditorOpen(true);
    setNotice("");
    setError("");
    window.setTimeout(() => editorRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
  }
  function resetFilters() {
    setSearch("");
    setDivisionFilter("All Divisions");
    setSportFilter("All Sports");
  }
  async function submitEvent(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await saveEvent({ ...form, id: selected?.id });
      await refresh();
      setNotice(selected ? "Event updated successfully." : "Event created successfully.");
      setSelected(null);
      setForm({ ...blankEvent });
      setEditorOpen(false);
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }
  async function deleteEvent(event: MeetEvent) {
    if (!window.confirm(`Delete ${event.title}? This cannot be undone.`)) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await removeEvent(event.id);
      await refresh();
      if (selected?.id === event.id) { setSelected(null); setEditorOpen(false); }
      if (coordPickerEvent?.id === event.id) setCoordPickerEvent(null);
      setNotice("Event deleted.");
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }
  function openCoordPicker(event: MeetEvent) {
    setCoordPickerEvent(event);
    setCoordPickerSearch("");
    setCoordPickerDraftIds(eventCoordinatorIds(event, data.eventCoordinators));
  }
  async function saveCoordPicker() {
    if (!coordPickerEvent) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await saveEventCoordinatorAssignments([
        { event_id: coordPickerEvent.id, coordinator_ids: coordPickerDraftIds },
      ]);
      await refresh();
      setNotice(
        `Updated coordinators for ${coordPickerEvent.title} (${coordPickerDraftIds.length} assigned).`,
      );
      setCoordPickerEvent(null);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }
  const filteredCoordinatorsForPicker = useMemo(() => {
    const q = coordPickerSearch.trim().toLowerCase();
    return coordinators
      .filter(
        (c) =>
          !q ||
          `${c.fullname} ${c.username} ${c.email ?? ""}`.toLowerCase().includes(q),
      )
      .sort((a, b) => a.fullname.localeCompare(b.fullname));
  }, [coordinators, coordPickerSearch]);
  return (
    <section className="panel staff-admin-page">
      <div className="staff-page-header">
        <div>
          <span className="staff-page-icon"><i className="bi bi-calendar2-week" aria-hidden="true" /></span>
          <div><h1>Event Management</h1><p>Administer events, divisions, and coordinators</p></div>
        </div>
        {admin && <button type="button" onClick={() => openEditor()}><i className="bi bi-plus-lg" /> Add Event</button>}
      </div>
      {notice && <div className="alert success" role="status">{notice}</div>}
      {error && <div className="alert error" role="alert">{error}</div>}
      {editorOpen && admin && (
        <div className="staff-form-card" ref={editorRef}>
          <div className="staff-card-heading"><h2>{selected ? "Edit Event" : "Add Event"}</h2><button type="button" className="staff-close-button" onClick={() => setEditorOpen(false)} aria-label="Close event form"><i className="bi bi-x-lg" /></button></div>
          <form onSubmit={submitEvent} className="form-stack">
            <label>Event Title<input value={form.title} onChange={(event) => setForm({ ...form, title: event.target.value })} required /></label>
            <div className="form-two">
              <label>Sports Name<input value={form.sport_name} onChange={(event) => setForm({ ...form, sport_name: event.target.value })} required /></label>
              <label>Division<select value={form.division} onChange={(event) => setForm({ ...form, division: event.target.value as Division })}>{DIVISIONS.map((value) => <option key={value}>{value}</option>)}</select></label>
            </div>
            <div className="form-two">
              <label>Type<select value={form.event_category} onChange={(event) => setForm({ ...form, event_category: event.target.value })}><option>Individual</option><option>Team</option><option>Demonstration</option></select></label>
              <label>Category<select value={form.sport_category} onChange={(event) => setForm({ ...form, sport_category: event.target.value })}>{SPORTS_CATEGORIES.map((value) => <option key={value}>{value}</option>)}</select></label>
            </div>
            <div className="form-two">
              <div className="event-coord-checklist-field">
                <span>Assigned Coordinators ({form.coordinator_ids.length} selected)</span>
                <div className="event-coord-checklist" role="group" aria-label="Assigned Coordinators">
                  {coordinators.length ? (
                    coordinators.map((item) => {
                      const checked = form.coordinator_ids.includes(item.id);
                      return (
                        <label key={item.id} className={checked ? "checked" : ""}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) =>
                              setForm((prev) => ({
                                ...prev,
                                coordinator_ids: e.target.checked
                                  ? [...prev.coordinator_ids, item.id]
                                  : prev.coordinator_ids.filter((id) => id !== item.id),
                              }))
                            }
                          />
                          <span>{item.fullname}</span>
                          <small>@{item.username}</small>
                        </label>
                      );
                    })
                  ) : (
                    <span className="muted-dash">No coordinators available.</span>
                  )}
                </div>
              </div>
              <label>Status<select value={form.status} onChange={(event) => setForm({ ...form, status: event.target.value as MeetEvent["status"] })}><option>Pending</option><option>Completed</option></select></label>
            </div>
            <div className="button-row"><button disabled={busy}>{busy ? "Saving…" : selected ? "Save Changes" : "Create Event"}</button><button type="button" className="button-outline" onClick={() => setEditorOpen(false)}>Cancel</button></div>
          </form>
        </div>
      )}

      <div className="staff-filter-bar">
        <label><span>Search</span><div className="staff-search-input"><i className="bi bi-search" /><input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search event title or sport" /></div></label>
        <label><span>Division</span><select value={divisionFilter} onChange={(event) => setDivisionFilter(event.target.value)}><option>All Divisions</option>{DIVISIONS.map((value) => <option key={value}>{value}</option>)}</select></label>
        <label><span>Sport</span><select value={sportFilter} onChange={(event) => setSportFilter(event.target.value)}><option>All Sports</option>{sports.map((value) => <option key={value}>{value}</option>)}</select></label>
        <button type="button" className="button-outline staff-reset-button" onClick={resetFilters}><i className="bi bi-arrow-counterclockwise" /> Reset</button>
      </div>
      <p className="staff-result-count">Showing {visible.length} of {admin ? data.events.length : data.events.filter((item) => isCoordinatorAssigned(item, profile.id, data.eventCoordinators)).length} events</p>
      <div className="staff-table-card">
        <table className="staff-responsive-table event-admin-table">
          <thead>
            <tr><th>Classification</th><th>Event Title</th>{admin && <th>Assigned Coordinators</th>}<th>Action</th></tr>
          </thead>
          <tbody>
            {visible.map((event) => {
              const assignedIds = eventCoordinatorIds(event, data.eventCoordinators);
              const assignedCoords = assignedIds
                .map((id) => coordinatorById.get(id))
                .filter((c): c is Coordinator => Boolean(c));
              return (
              <tr key={event.id}>
                <td data-label="Classification"><div className="staff-badge-stack"><span className="staff-division-badge">{event.division}</span><span>{event.sport_name || "No sport"}</span></div></td>
                <td data-label="Event Title"><strong className="staff-event-title">{event.title}</strong><small>{event.sport_category || "Open"} · {event.event_category || "Event"} · <span className={event.status === "Completed" ? "staff-status completed" : "staff-status"}>{event.status}</span></small></td>
                {admin && (
                  <td data-label="Coordinators">
                    <div className="event-assigned-cell">
                      <div className="event-assigned-chips">
                        {assignedCoords.length ? (
                          assignedCoords.map((coord) => (
                            <span key={coord.id} className="event-coord-chip">
                              {coord.fullname}
                            </span>
                          ))
                        ) : (
                          <span className="muted-dash">Unassigned</span>
                        )}
                      </div>
                      <button
                        type="button"
                        className="event-coord-edit-btn"
                        disabled={busy}
                        onClick={() => openCoordPicker(event)}
                        aria-label={`Assign coordinators for ${event.title}`}
                      >
                        <i className="bi bi-person-plus-fill" />{" "}
                        {assignedCoords.length ? `Edit (${assignedCoords.length})` : "Assign"}
                      </button>
                    </div>
                  </td>
                )}
                <td data-label="Action"><div className="staff-actions"><button type="button" className="staff-icon-button edit" onClick={() => admin ? openEditor(event) : navigate(`/scoring/${event.id}`)} aria-label={admin ? `Edit ${event.title}` : `Enter results for ${event.title}`}><i className={admin ? "bi bi-pencil-square" : "bi bi-trophy"} /></button>{admin && <button type="button" className="staff-icon-button delete" disabled={busy} onClick={() => void deleteEvent(event)} aria-label={`Delete ${event.title}`}><i className="bi bi-trash3" /></button>}</div></td>
              </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {!visible.length && <p className="empty">No events match the selected filters.</p>}

      {coordPickerEvent && (
        <div
          className="event-picker-backdrop"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget) setCoordPickerEvent(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") setCoordPickerEvent(null);
          }}
        >
          <div
            className="event-picker-modal coord-picker-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="coord-picker-title"
          >
            <div className="event-picker-header">
              <div>
                <h2 id="coord-picker-title">Assign Coordinators</h2>
                <p>
                  <strong>{coordPickerEvent.title}</strong> · {coordPickerEvent.division}
                  {coordPickerEvent.sport_name ? ` · ${coordPickerEvent.sport_name}` : ""}
                </p>
              </div>
              <button
                type="button"
                className="staff-close-button"
                onClick={() => setCoordPickerEvent(null)}
                aria-label="Close coordinator selector"
              >
                <i className="bi bi-x-lg" />
              </button>
            </div>

            <div className="event-picker-filters coord-picker-filters">
              <label className="event-picker-search">
                <span className="sr-only">Search coordinators</span>
                <i className="bi bi-search" aria-hidden="true" />
                <input
                  type="search"
                  value={coordPickerSearch}
                  onChange={(e) => setCoordPickerSearch(e.target.value)}
                  placeholder="Search coordinator name, username, or email…"
                  autoFocus
                />
              </label>
            </div>

            <div className="event-picker-toolbar">
              <span>
                <strong>{coordPickerDraftIds.length}</strong> coordinator
                {coordPickerDraftIds.length === 1 ? "" : "s"} selected
              </span>
              <div className="event-picker-toolbar-actions">
                <button
                  type="button"
                  className="button-outline"
                  disabled={!coordPickerDraftIds.length}
                  onClick={() => setCoordPickerDraftIds([])}
                >
                  Clear All
                </button>
              </div>
            </div>

            <div className="event-picker-list">
              {filteredCoordinatorsForPicker.length ? (
                filteredCoordinatorsForPicker.map((coord) => {
                  const checked = coordPickerDraftIds.includes(coord.id);
                  return (
                    <label
                      key={coord.id}
                      className={checked ? "event-picker-item checked" : "event-picker-item"}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(change) =>
                          setCoordPickerDraftIds((prev) =>
                            change.target.checked
                              ? [...prev, coord.id]
                              : prev.filter((id) => id !== coord.id),
                          )
                        }
                      />
                      <span className="event-picker-item-body">
                        <strong>{coord.fullname}</strong>
                        <small>
                          <span>@{coord.username}</span>
                          {coord.email && <span>· {coord.email}</span>}
                          <span className="event-picker-tag">
                            {coord.is_admin ? "Administrator" : "Coordinator"}
                          </span>
                        </small>
                      </span>
                    </label>
                  );
                })
              ) : (
                <p className="empty">No coordinators match your search.</p>
              )}
            </div>

            <div className="event-picker-footer">
              <button
                type="button"
                className="button-outline"
                disabled={busy}
                onClick={() => setCoordPickerEvent(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void saveCoordPicker()}
              >
                <i className="bi bi-check2" />{" "}
                {busy ? "Saving…" : `Save Assignments (${coordPickerDraftIds.length})`}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function CoordinatorAdmin({
  coordinators,
  loadError,
  reload,
  events = [],
  eventCoordinators = [],
  refreshEvents,
}: {
  coordinators: Coordinator[];
  loadError: string;
  reload: () => Promise<void>;
  events?: MeetEvent[];
  eventCoordinators?: EventCoordinator[];
  refreshEvents?: () => Promise<void>;
}) {
  const [requests, setRequests] = useState<CoordinatorRequest[]>([]);
  const [selectedRoles, setSelectedRoles] = useState<Record<string, "coordinator" | "admin">>({});
  const [selectedSports, setSelectedSports] = useState<Record<string, string>>({});
  const [selectedDivisions, setSelectedDivisions] = useState<Record<string, string>>({});
  const [selectedEventIds, setSelectedEventIds] = useState<Record<string, number[]>>({});
  const [eventPickerReq, setEventPickerReq] = useState<CoordinatorRequest | null>(null);
  const [pickerSearch, setPickerSearch] = useState("");
  const [pickerSport, setPickerSport] = useState("All Sports");
  const [pickerDivision, setPickerDivision] = useState("All Divisions");
  const [pickerDraftIds, setPickerDraftIds] = useState<number[]>([]);
  const [username, setUsername] = useState("");
  const [fullname, setFullname] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [isAdmin, setIsAdmin] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState<number | null>(null);
  const [editName, setEditName] = useState("");
  const [editUsername, setEditUsername] = useState("");
  const [editEmail, setEditEmail] = useState("");
  const [editAdmin, setEditAdmin] = useState(false);
  const [resetPassword, setResetPassword] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const editRef = useRef<HTMLDivElement>(null);

  const sportsList = useMemo(() => {
    const set = new Set<string>();
    for (const e of events) {
      const name = e.sport_name?.trim();
      if (name) set.add(name);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [events]);

  const divisionsList = useMemo(() => {
    const set = new Set<string>();
    for (const d of DIVISIONS) set.add(d);
    for (const e of events) {
      if (e.division?.trim()) set.add(e.division.trim());
    }
    return ["All Divisions", ...Array.from(set)];
  }, [events]);

  function matchingEventsForFilter(sport: string, division: string) {
    if (!sport || sport === "None" || sport === "__custom__") return [];
    return events.filter((e) => {
      const matchSport =
        sport === "All Sports" ||
        (Boolean(e.sport_name) &&
          e.sport_name!.trim().toLowerCase() === sport.trim().toLowerCase());
      const matchDiv =
        division === "All Divisions" ||
        (Boolean(e.division) &&
          e.division!.trim().toLowerCase() === division.trim().toLowerCase());
      return matchSport && matchDiv;
    });
  }

  function getSelectedEvents(reqUserId: string) {
    const ids = new Set(selectedEventIds[reqUserId] ?? []);
    return events.filter((e) => ids.has(e.id));
  }

  function handleSportSelectChange(reqUserId: string, value: string) {
    if (value === "__custom__") {
      const req = requests.find((item) => item.auth_user_id === reqUserId);
      if (req) openEventPicker(req);
      return;
    }
    const division = selectedDivisions[reqUserId] || "All Divisions";
    setSelectedSports((prev) => ({ ...prev, [reqUserId]: value }));
    const matched = matchingEventsForFilter(value, division);
    setSelectedEventIds((prev) => ({
      ...prev,
      [reqUserId]: matched.map((e) => e.id),
    }));
  }

  function handleDivisionSelectChange(reqUserId: string, value: string) {
    const sport = selectedSports[reqUserId] || "";
    setSelectedDivisions((prev) => ({ ...prev, [reqUserId]: value }));
    if (sport && sport !== "__custom__") {
      const matched = matchingEventsForFilter(sport, value);
      setSelectedEventIds((prev) => ({
        ...prev,
        [reqUserId]: matched.map((e) => e.id),
      }));
    }
  }

  function openEventPicker(req: CoordinatorRequest) {
    const currentSport = selectedSports[req.auth_user_id] || "";
    const currentDiv = selectedDivisions[req.auth_user_id] || "All Divisions";
    setEventPickerReq(req);
    setPickerSearch("");
    setPickerSport(
      currentSport && currentSport !== "__custom__" && currentSport !== "All Sports"
        ? currentSport
        : "All Sports",
    );
    setPickerDivision(currentDiv);
    setPickerDraftIds(selectedEventIds[req.auth_user_id] ?? []);
  }

  function saveEventPicker() {
    if (!eventPickerReq) return;
    const uid = eventPickerReq.auth_user_id;
    setSelectedEventIds((prev) => ({ ...prev, [uid]: pickerDraftIds }));
    setSelectedSports((prev) => ({
      ...prev,
      [uid]: pickerDraftIds.length > 0 ? "__custom__" : "",
    }));
    setEventPickerReq(null);
  }

  const coordinatorNamesById = useMemo(
    () => new Map(coordinators.map((c) => [c.id, c.fullname])),
    [coordinators],
  );

  const pickerFilteredEvents = useMemo(() => {
    const q = pickerSearch.trim().toLowerCase();
    return events
      .filter((e) => {
        if (pickerSport !== "All Sports" && (e.sport_name ?? "") !== pickerSport) return false;
        if (pickerDivision !== "All Divisions" && e.division !== pickerDivision) return false;
        if (!q) return true;
        return `${e.title} ${e.sport_name ?? ""} ${e.division} ${e.sport_category ?? ""}`
          .toLowerCase()
          .includes(q);
      })
      .sort(
        (a, b) =>
          a.division.localeCompare(b.division) ||
          (a.sport_name ?? "").localeCompare(b.sport_name ?? "") ||
          a.title.localeCompare(b.title),
      );
  }, [events, pickerSearch, pickerSport, pickerDivision]);

  async function loadPending() {
    const list = await loadCoordinatorRequests();
    setRequests(list);
  }

  useEffect(() => {
    void loadPending();
  }, []);

  async function request(action: string, extra: Record<string, unknown>, success: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const { data, error: invokeError } =
        await requireSupabase().functions.invoke("coordinator-admin", {
          body: { action, ...extra },
        });
      if (invokeError) {
        const response = (invokeError as { context?: unknown }).context;
        if (response instanceof Response) {
          const payload: unknown = await response
            .clone()
            .json()
            .catch(() => null);
          if (payload && typeof payload === "object" && "error" in payload) {
            const serverError = (payload as { error?: unknown }).error;
            if (typeof serverError === "string" && serverError.trim())
              throw new Error(serverError);
          }
        }
        throw invokeError;
      }
      if (data?.error) throw new Error(data.error);
      await Promise.all([reload(), loadPending()]);
      setNotice(success);
      return true;
    } catch (cause) {
      setError(message(cause));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function approveRequest(req: CoordinatorRequest, makeAdmin = false) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const selectedSport = selectedSports[req.auth_user_id] || "";
      const selectedDivision = selectedDivisions[req.auth_user_id] || "All Divisions";
      const matchingEvents = getSelectedEvents(req.auth_user_id);

      let approved = false;
      let newCoordId: number | null = null;

      // 1. If numeric request ID, attempt database RPC first
      if (typeof req.id === "number" && req.id > 0) {
        const { data: rpcData, error: rpcError } = await requireSupabase().rpc(
          "prov_approve_coordinator_request",
          {
            p_request_id: req.id,
            p_is_admin: makeAdmin,
          },
        );
        if (!rpcError) {
          approved = true;
          if (rpcData && typeof rpcData === "object" && "coordinator_id" in rpcData) {
            newCoordId = Number((rpcData as { coordinator_id: unknown }).coordinator_id);
          }
        }
      }

      // 2. Direct database upsert into prov_coordinators as authenticated admin
      if (!approved && supabase) {
        try {
          const email = req.email.trim();
          let baseUsername = (email.split("@")[0] || "coord")
            .toLowerCase()
            .replace(/[^a-z0-9._-]/g, "");
          if (baseUsername.length < 3) baseUsername = "coord_" + baseUsername;

          // Check if already in prov_coordinators by auth_user_id or by email
          let existingCoord: { id: number; is_admin: boolean } | null = null;
          const { data: byAuth } = await supabase
            .from("prov_coordinators")
            .select("id,is_admin")
            .eq("auth_user_id", req.auth_user_id)
            .maybeSingle();
          existingCoord = byAuth;

          if (!existingCoord && email) {
            const { data: byEmail } = await supabase
              .from("prov_coordinators")
              .select("id,is_admin")
              .ilike("email", email)
              .maybeSingle();
            if (byEmail) existingCoord = byEmail;
          }

          if (existingCoord) {
            const { error: updErr } = await supabase
              .from("prov_coordinators")
              .update({
                auth_user_id: req.auth_user_id,
                is_admin: makeAdmin || existingCoord.is_admin,
                email,
                fullname: req.fullname,
              })
              .eq("id", existingCoord.id);
            if (!updErr) {
              approved = true;
              newCoordId = existingCoord.id;
            }
          } else {
            // Find unique username
            let candidate = baseUsername;
            let counter = 1;
            while (true) {
              const { data: taken } = await supabase
                .from("prov_coordinators")
                .select("id")
                .eq("username", candidate)
                .maybeSingle();
              if (!taken) break;
              counter++;
              candidate = `${baseUsername}${counter}`;
            }

            const { data: insCoord, error: insErr } = await supabase
              .from("prov_coordinators")
              .insert({
                username: candidate,
                fullname: req.fullname || email.split("@")[0] || "Coordinator",
                email: email || null,
                is_admin: makeAdmin,
                auth_user_id: req.auth_user_id,
                passwordhash: "",
                must_change_password: false,
              })
              .select("id")
              .maybeSingle();
            if (!insErr) {
              approved = true;
              if (insCoord?.id) newCoordId = insCoord.id;
            }
          }

          if (approved) {
            // Mark request as approved
            await supabase
              .from("prov_coordinator_requests")
              .update({ status: "approved", reviewed_at: new Date().toISOString() })
              .eq("auth_user_id", req.auth_user_id);
          }
        } catch {
          // Continue to step 3 fallback
        }
      }

      // 3. Fallback to Edge function if RPC and direct DB were not available
      if (!approved) {
        const success = await request(
          "approve-user",
          {
            authUserId: req.auth_user_id,
            email: req.email,
            fullname: req.fullname,
            isAdmin: makeAdmin,
          },
          "",
        );
        if (!success) return;
        approved = true;
      }

      // 4. Retrieve coordinator ID if not yet resolved
      if (!newCoordId && supabase) {
        const { data: foundCoord } = await supabase
          .from("prov_coordinators")
          .select("id")
          .eq("auth_user_id", req.auth_user_id)
          .maybeSingle();
        if (foundCoord?.id) {
          newCoordId = foundCoord.id;
        } else if (req.email) {
          const { data: foundByEmail } = await supabase
            .from("prov_coordinators")
            .select("id")
            .eq("email", req.email.trim())
            .maybeSingle();
          if (foundByEmail?.id) newCoordId = foundByEmail.id;
        }
      }

      // 5. Automatically add this coordinator to all selected events (preserving existing co-coordinators)
      let assignedCount = 0;
      if (newCoordId && matchingEvents.length > 0) {
        try {
          assignedCount = await assignCoordinatorToEvents(
            newCoordId,
            matchingEvents.map((e) => e.id),
          );
        } catch (assignError) {
          console.error("Auto assignment failed:", assignError);
        }
      }

      // 6. Clean up local selection state for this user
      setSelectedRoles((prev) => {
        const next = { ...prev };
        delete next[req.auth_user_id];
        return next;
      });
      setSelectedSports((prev) => {
        const next = { ...prev };
        delete next[req.auth_user_id];
        return next;
      });
      setSelectedDivisions((prev) => {
        const next = { ...prev };
        delete next[req.auth_user_id];
        return next;
      });
      setSelectedEventIds((prev) => {
        const next = { ...prev };
        delete next[req.auth_user_id];
        return next;
      });

      // 7. Reload coordinators, requests, and events
      await Promise.all([
        reload(),
        loadPending(),
        refreshEvents ? refreshEvents() : Promise.resolve(),
      ]);

      const roleLabel = makeAdmin ? "Administrator" : "Coordinator";
      if (assignedCount > 0) {
        const scopeLabel =
          selectedSport && selectedSport !== "__custom__"
            ? `${selectedSport} (${selectedDivision})`
            : "selected events";
        setNotice(
          `Approved ${req.fullname} (${req.email}) as ${roleLabel} and assigned ${assignedCount} event(s) (${scopeLabel})!`,
        );
      } else {
        setNotice(
          `Approved ${req.fullname} (${req.email}) as ${roleLabel}! They can now sign in with Google.`,
        );
      }
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }

  async function rejectRequest(req: CoordinatorRequest) {
    if (!window.confirm(`Remove pending sign-up request for ${req.fullname} (${req.email})?`))
      return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      // 1. Try edge function first (deletes from auth.users permanently using service role)
      const edgeSuccess = await request(
        "reject-user",
        {
          authUserId: req.auth_user_id,
          requestId: typeof req.id === "number" ? req.id : null,
        },
        `Registration request for ${req.fullname} (${req.email}) removed.`,
      );

      if (!edgeSuccess) {
        // Fallback to database RPC and direct table delete
        if (typeof req.id === "number" && req.id > 0) {
          await requireSupabase().rpc("prov_reject_coordinator_request", {
            p_request_id: req.id,
          });
        }
        if (supabase) {
          await supabase
            .from("prov_coordinator_requests")
            .delete()
            .eq("auth_user_id", req.auth_user_id);
        }
        await loadPending();
        setNotice(`Registration request for ${req.fullname} (${req.email}) removed.`);
      }
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }

  async function createCoordinator(event: FormEvent) {
    event.preventDefault();
    const success = await request(
      "create",
      { username, fullname, email: email.trim() || undefined, password, isAdmin },
      "Coordinator account created.",
    );
    if (success) {
      if (email.trim() && supabase) {
        void supabase
          .from("prov_coordinators")
          .update({ email: email.trim() })
          .eq("username", username.trim().toLowerCase())
          .then(() => void reload());
      }
      setUsername("");
      setFullname("");
      setEmail("");
      setPassword("");
      setIsAdmin(false);
      setShowCreate(false);
    }
  }

  async function saveCoordinatorEdit(item: Coordinator) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      // 1. Try database RPC first (atomic and validates unique usernames)
      const { error: rpcError } = await requireSupabase().rpc(
        "prov_admin_update_coordinator",
        {
          p_id: item.id,
          p_fullname: editName.trim(),
          p_username: editUsername.trim().toLowerCase(),
          p_email: editEmail.trim() || null,
          p_is_admin: editAdmin,
        },
      );

      if (rpcError) {
        // Fallback to Edge function if RPC not yet run
        const edgeSuccess = await request(
          "update",
          {
            id: item.id,
            fullname: editName.trim(),
            username: editUsername.trim().toLowerCase(),
            email: editEmail.trim() || undefined,
            isAdmin: editAdmin,
          },
          "Coordinator details updated.",
        );
        if (!edgeSuccess) return;
      } else {
        await reload();
        setNotice(`Details for ${editName.trim()} updated successfully.`);
      }
      setEditing(null);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }

  async function deleteCoordinator(item: Coordinator) {
    if (
      !window.confirm(
        `Delete coordinator account @${item.username} (${item.fullname})? They will be removed from all assigned events.`,
      )
    )
      return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const db = requireSupabase();

      // Perform coordinator deletion via Edge function or RPC (both preserve remaining co-coordinators)
      const success = await request(
        "delete",
        { id: item.id },
        `Coordinator account @${item.username} deleted.`,
      );
      if (!success) {
        const { error: rpcError } = await db.rpc(
          "prov_admin_delete_coordinator",
          { p_id: item.id },
        );
        if (rpcError) throw rpcError;
        setNotice(`Coordinator @${item.username} removed from directory.`);
      }

      // Reload coordinators and events so the UI updates immediately
      await Promise.all([
        reload(),
        refreshEvents ? refreshEvents() : Promise.resolve(),
      ]);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }

  function beginEdit(item: Coordinator) {
    setEditing(item.id);
    setEditName(item.fullname);
    setEditUsername(item.username);
    setEditEmail(item.email || "");
    setEditAdmin(item.is_admin);
    setResetPassword("");
    setNotice("");
    setError("");
    window.setTimeout(() => editRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
  }

  return (
    <section className="panel staff-admin-page">
      <div className="staff-page-header">
        <div>
          <span className="staff-page-icon"><i className="bi bi-people-fill" /></span>
          <div>
            <h1>Coordinator Directory</h1>
            <p>Manage system credentials and approve Google registrations</p>
          </div>
        </div>
        <button type="button" onClick={() => { setShowCreate(true); setEditing(null); }}>
          <i className="bi bi-person-plus-fill" /> Add New
        </button>
      </div>

      {(error || loadError) && <div className="alert error" role="alert">{error || loadError}</div>}
      {notice && <div className="alert success" role="status">{notice}</div>}

      {requests.length > 0 && (
        <div className="staff-pending-card">
          <div className="staff-pending-header">
            <span className="staff-pending-icon"><i className="bi bi-person-lines-fill" /></span>
            <div>
              <h2>Pending Google Sign-ups ({requests.length})</h2>
              <p>The following users registered with Google and are waiting for your approval to access event management.</p>
            </div>
          </div>
          <div className="staff-table-card">
            <table className="staff-responsive-table pending-admin-table">
              <thead>
                <tr>
                  <th>Full Name</th>
                  <th>Google Email</th>
                  <th>Role to Assign</th>
                  <th>Sport / Events</th>
                  <th>Division</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {requests.map((req) => {
                  const assignedRole = selectedRoles[req.auth_user_id] ?? "coordinator";
                  const assignedSport = selectedSports[req.auth_user_id] ?? "";
                  const assignedDivision = selectedDivisions[req.auth_user_id] ?? "All Divisions";
                  const matchingEvents = getSelectedEvents(req.auth_user_id);
                  return (
                    <tr key={req.id || req.auth_user_id}>
                      <td data-label="Full Name"><strong>{req.fullname}</strong></td>
                      <td data-label="Google Email">
                        <span className="email-badge">
                          <i className="bi bi-envelope-check-fill" style={{ marginRight: "0.4rem", color: "#4285F4" }} />
                          {req.email}
                        </span>
                      </td>
                      <td data-label="Role to Assign">
                        <select
                          className="pending-role-select"
                          value={assignedRole}
                          disabled={busy}
                          onChange={(e) =>
                            setSelectedRoles((prev) => ({
                              ...prev,
                              [req.auth_user_id]: e.target.value as "coordinator" | "admin",
                            }))
                          }
                          aria-label={`Assign role for ${req.fullname}`}
                        >
                          <option value="coordinator">Coordinator</option>
                          <option value="admin">Administrator</option>
                        </select>
                      </td>
                      <td data-label="Sport / Events">
                        <select
                          className="pending-sport-select"
                          value={assignedSport}
                          disabled={busy}
                          onChange={(e) => handleSportSelectChange(req.auth_user_id, e.target.value)}
                          aria-label={`Assign sport or events for ${req.fullname}`}
                        >
                          <option value="">— Select Sport —</option>
                          <option value="All Sports">All Sports (Entire Meet)</option>
                          <option value="__custom__">Select Multiple Events…</option>
                          {sportsList.map((sport) => (
                            <option key={sport} value={sport}>
                              {sport}
                            </option>
                          ))}
                        </select>
                        <div className="pending-match-container">
                          <button
                            type="button"
                            className={matchingEvents.length > 0 ? "event-match-badge event-picker-trigger" : "event-match-badge zero event-picker-trigger"}
                            disabled={busy}
                            onClick={() => openEventPicker(req)}
                            title={
                              matchingEvents.length > 0
                                ? matchingEvents.map((e) => e.title).join(", ")
                                : "Click to select one or more specific events"
                            }
                          >
                            <i className={matchingEvents.length > 0 ? "bi bi-check2-square" : "bi bi-list-check"} />
                            <span>
                              {matchingEvents.length > 0
                                ? `${matchingEvents.length} event${matchingEvents.length === 1 ? "" : "s"} selected`
                                : "Pick events…"}
                            </span>
                            <i className="bi bi-pencil-fill" style={{ fontSize: "0.65rem", opacity: 0.75 }} />
                          </button>
                        </div>
                      </td>
                      <td data-label="Division">
                        <select
                          className="pending-division-select"
                          value={assignedDivision}
                          disabled={busy || assignedSport === "__custom__"}
                          onChange={(e) => handleDivisionSelectChange(req.auth_user_id, e.target.value)}
                          aria-label={`Assign division for ${req.fullname}`}
                        >
                          {divisionsList.map((div) => (
                            <option key={div} value={div}>
                              {div}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td data-label="Actions">
                        <div className="staff-actions">
                          <button
                            type="button"
                            className="approve-action-btn"
                            disabled={busy}
                            onClick={() => void approveRequest(req, assignedRole === "admin")}
                            title={`Approve as ${assignedRole === "admin" ? "Administrator" : "Coordinator"}${matchingEvents.length > 0 ? ` and assign ${matchingEvents.length} event(s)` : ""}`}
                          >
                            <i className="bi bi-check-circle-fill" /> Approve
                          </button>
                          <button
                            type="button"
                            className="staff-icon-button delete"
                            disabled={busy}
                            onClick={() => void rejectRequest(req)}
                            title="Remove / Decline Request"
                            aria-label={`Remove pending request for ${req.fullname}`}
                          >
                            <i className="bi bi-x-lg" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {eventPickerReq && (
        <div
          className="event-picker-backdrop"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget) setEventPickerReq(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") setEventPickerReq(null);
          }}
        >
          <div
            className="event-picker-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="event-picker-title"
          >
            <div className="event-picker-header">
              <div>
                <h2 id="event-picker-title">Assign Events</h2>
                <p>
                  Select one or more events for <strong>{eventPickerReq.fullname}</strong> ({eventPickerReq.email})
                </p>
              </div>
              <button
                type="button"
                className="staff-close-button"
                onClick={() => setEventPickerReq(null)}
                aria-label="Close event selector"
              >
                <i className="bi bi-x-lg" />
              </button>
            </div>

            <div className="event-picker-filters">
              <label className="event-picker-search">
                <span className="sr-only">Search events</span>
                <i className="bi bi-search" aria-hidden="true" />
                <input
                  type="search"
                  value={pickerSearch}
                  onChange={(e) => setPickerSearch(e.target.value)}
                  placeholder="Search event title or sport…"
                  autoFocus
                />
              </label>
              <select
                aria-label="Filter by sport"
                value={pickerSport}
                onChange={(e) => setPickerSport(e.target.value)}
              >
                <option value="All Sports">All Sports</option>
                {sportsList.map((sport) => (
                  <option key={sport} value={sport}>
                    {sport}
                  </option>
                ))}
              </select>
              <select
                aria-label="Filter by division"
                value={pickerDivision}
                onChange={(e) => setPickerDivision(e.target.value)}
              >
                {divisionsList.map((div) => (
                  <option key={div} value={div}>
                    {div}
                  </option>
                ))}
              </select>
            </div>

            <div className="event-picker-toolbar">
              <span>
                Showing {pickerFilteredEvents.length} event{pickerFilteredEvents.length === 1 ? "" : "s"} ·{" "}
                <strong>{pickerDraftIds.length}</strong> selected
              </span>
              <div className="event-picker-toolbar-actions">
                <button
                  type="button"
                  className="button-outline"
                  disabled={!pickerFilteredEvents.length}
                  onClick={() =>
                    setPickerDraftIds((prev) => [
                      ...new Set([...prev, ...pickerFilteredEvents.map((e) => e.id)]),
                    ])
                  }
                >
                  Select All Shown
                </button>
                <button
                  type="button"
                  className="button-outline"
                  disabled={!pickerFilteredEvents.some((e) => pickerDraftIds.includes(e.id))}
                  onClick={() => {
                    const shownIds = new Set(pickerFilteredEvents.map((e) => e.id));
                    setPickerDraftIds((prev) => prev.filter((id) => !shownIds.has(id)));
                  }}
                >
                  Deselect Shown
                </button>
                <button
                  type="button"
                  className="button-outline"
                  disabled={!pickerDraftIds.length}
                  onClick={() => setPickerDraftIds([])}
                >
                  Clear All
                </button>
              </div>
            </div>

            <div className="event-picker-list">
              {pickerFilteredEvents.length ? (
                pickerFilteredEvents.map((ev) => {
                  const checked = pickerDraftIds.includes(ev.id);
                  const assignedNames = eventCoordinatorIds(ev, eventCoordinators)
                    .map((id) => coordinatorNamesById.get(id))
                    .filter((name): name is string => Boolean(name));
                  return (
                    <label
                      key={ev.id}
                      className={checked ? "event-picker-item checked" : "event-picker-item"}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(change) =>
                          setPickerDraftIds((prev) =>
                            change.target.checked
                              ? [...prev, ev.id]
                              : prev.filter((id) => id !== ev.id),
                          )
                        }
                      />
                      <span className="event-picker-item-body">
                        <strong>{ev.title}</strong>
                        <small>
                          <span className="event-picker-tag">{ev.division}</span>
                          {ev.sport_name && <span className="event-picker-tag sport">{ev.sport_name}</span>}
                          {ev.sport_category && <span>{ev.sport_category}</span>}
                          {assignedNames.length > 0 && (
                            <span className="event-picker-assigned">
                              · Assigned: {assignedNames.join(", ")}
                            </span>
                          )}
                        </small>
                      </span>
                    </label>
                  );
                })
              ) : (
                <p className="empty">No events match the current filter.</p>
              )}
            </div>

            <div className="event-picker-footer">
              <button
                type="button"
                className="button-outline"
                onClick={() => setEventPickerReq(null)}
              >
                Cancel
              </button>
              <button type="button" onClick={saveEventPicker}>
                <i className="bi bi-check2" /> Apply Selection ({pickerDraftIds.length})
              </button>
            </div>
          </div>
        </div>
      )}

      {showCreate && (
        <div className="staff-form-card">
          <div className="staff-card-heading">
            <h2>Add Coordinator</h2>
            <button
              type="button"
              className="staff-close-button"
              onClick={() => setShowCreate(false)}
              aria-label="Close coordinator form"
            >
              <i className="bi bi-x-lg" />
            </button>
          </div>
          <form className="form-stack" onSubmit={createCoordinator}>
            <div className="form-two">
              <label>
                Full Name
                <input
                  value={fullname}
                  onChange={(event) => setFullname(event.target.value)}
                  placeholder="e.g. Maria Santos"
                  required
                />
              </label>
              <label>
                Email Address
                <input
                  type="email"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  placeholder="e.g. maria.santos@deped.gov.ph"
                />
              </label>
            </div>
            <div className="form-two">
              <label>
                Username
                <input
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  pattern="[a-zA-Z0-9._-]+"
                  placeholder="e.g. maria_santos"
                  required
                />
              </label>
              <label>
                Account Password
                <input
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  minLength={6}
                  placeholder="Minimum 6 characters"
                  required
                />
              </label>
            </div>
            <label className="checkbox">
              <input
                type="checkbox"
                checked={isAdmin}
                onChange={(event) => setIsAdmin(event.target.checked)}
              />{" "}
              Administrator access
            </label>
            <div className="button-row">
              <button disabled={busy}>{busy ? "Creating…" : "Create Account"}</button>
              <button type="button" className="button-outline" onClick={() => setShowCreate(false)}>
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}


      <div className="staff-table-card">
        <table className="staff-responsive-table coordinator-admin-table">
          <thead>
            <tr>
              <th>Full Name</th>
              <th>Email</th>
              <th>Username</th>
              <th>Access Level</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {coordinators.map((item) => (
              <tr key={item.id}>
                <td data-label="Full Name">
                  <strong>{item.fullname}</strong>
                </td>
                <td data-label="Email">
                  {item.email ? (
                    <span className="email-cell">{item.email}</span>
                  ) : (
                    <span className="muted-dash">—</span>
                  )}
                </td>
                <td data-label="Username">@{item.username}</td>
                <td data-label="Access Level">
                  <span className={item.is_admin ? "staff-role-badge admin" : "staff-role-badge"}>
                    {item.is_admin ? "Administrator" : "Coordinator"}
                  </span>
                </td>
                <td data-label="Actions">
                  <div className="staff-actions">
                    <button
                      type="button"
                      className="staff-icon-button edit"
                      disabled={busy}
                      onClick={() => beginEdit(item)}
                      aria-label={`Edit ${item.fullname}`}
                    >
                      <i className="bi bi-pencil-square" />
                    </button>
                    <button
                      type="button"
                      className="staff-icon-button delete"
                      disabled={busy}
                      onClick={() => void deleteCoordinator(item)}
                      aria-label={`Delete ${item.fullname}`}
                    >
                      <i className="bi bi-trash3" />
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {!coordinators.length && !loadError && <p className="empty">No coordinator accounts found.</p>}

      {editing !== null &&
        (() => {
          const item = coordinators.find((value) => value.id === editing);
          if (!item) return null;
          return (
            <div className="staff-form-card" ref={editRef}>
              <div className="staff-card-heading">
                <h2>Edit Coordinator</h2>
                <button
                  type="button"
                  className="staff-close-button"
                  onClick={() => setEditing(null)}
                  aria-label="Close edit form"
                >
                  <i className="bi bi-x-lg" />
                </button>
              </div>
              <div className="form-stack">
                <div className="form-two">
                  <label>
                    Username
                    <input
                      value={editUsername}
                      onChange={(event) =>
                        setEditUsername(
                          event.target.value.toLowerCase().replace(/[^a-z0-9._-]/g, ""),
                        )
                      }
                      pattern="[a-zA-Z0-9._-]+"
                      placeholder="e.g. maria_santos"
                      required
                    />
                  </label>
                  <label>
                    Full Name
                    <input
                      value={editName}
                      onChange={(event) => setEditName(event.target.value)}
                      placeholder="e.g. Maria Santos"
                      required
                    />
                  </label>
                </div>
                <div className="form-two">
                  <label>
                    Email Address
                    <input
                      type="email"
                      value={editEmail}
                      onChange={(event) => setEditEmail(event.target.value)}
                      placeholder="e.g. maria.santos@deped.gov.ph"
                    />
                  </label>
                  <label className="checkbox" style={{ marginTop: "1.85rem" }}>
                    <input
                      type="checkbox"
                      checked={editAdmin}
                      onChange={(event) => setEditAdmin(event.target.checked)}
                    />{" "}
                    Administrator access
                  </label>
                </div>
                <div className="button-row">
                  <button
                    type="button"
                    disabled={busy || !editName.trim() || !editUsername.trim()}
                    onClick={() => void saveCoordinatorEdit(item)}
                  >
                    {busy ? "Saving…" : "Save Details"}
                  </button>
                </div>
                <div className="staff-password-reset">
                  <h3>Set / Reset Account Password</h3>
                  <p style={{ margin: "0 0 0.5rem", fontSize: "0.82rem", color: "var(--muted)" }}>
                    Allows this coordinator (including Google accounts) to also sign in using username and password.
                  </p>
                  <label>
                    New Temporary Password
                    <input
                      type="password"
                      autoComplete="new-password"
                      minLength={6}
                      value={resetPassword}
                      onChange={(event) => setResetPassword(event.target.value)}
                      placeholder="Minimum 6 characters"
                    />
                  </label>
                  <button
                    type="button"
                    className="button-outline"
                    disabled={busy || resetPassword.length < 6}
                    onClick={async () => {
                      const success = await request(
                        "reset-password",
                        { id: item.id, password: resetPassword },
                        "Password updated successfully.",
                      );
                      if (success) setResetPassword("");
                    }}
                  >
                    Update Password
                  </button>
                </div>
              </div>
            </div>
          );
        })()}
    </section>
  );
}

export function QualifiersPage({
  data,
  profile,
  path,
  navigate,
}: {
  data: AppData;
  profile: Coordinator;
  path: string;
  navigate: Nav;
}) {
  const eventId = Number(path.split("/")[2]);
  const event = data.events.find((item) => item.id === eventId);
  const allowed =
    event &&
    (profile.is_admin ||
      isCoordinatorAssigned(event, profile.id, data.eventCoordinators));
  const [qualifiers, setQualifiers] = useState<Qualifier[]>([]);
  const [selected, setSelected] = useState<Qualifier | null>(null);
  const [form, setForm] = useState({
    participant_name: "",
    role: "Athlete",
    team: "",
    specific_district: "",
    school: "",
    gender: "",
    tshirt_size: "",
  });
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [bulkNames, setBulkNames] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  useEffect(() => {
    if (allowed)
      void loadQualifiers()
        .then((rows) =>
          setQualifiers(rows.filter((row) => row.event_id === eventId)),
        )
        .catch((cause) => setError(message(cause)));
  }, [allowed, eventId]);
  if (!allowed)
    return (
      <section className="panel state-message">
        <h1>Event unavailable</h1>
        <p>You may manage only your assigned events.</p>
      </section>
    );
  async function submit(eventForm: FormEvent) {
    eventForm.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await saveQualifier({ ...form, event_id: eventId, id: selected?.id });
      setQualifiers(
        (await loadQualifiers()).filter((row) => row.event_id === eventId),
      );
      setSelected(null);
      setForm({
        participant_name: "",
        role: "Athlete",
        team: "",
        specific_district: "",
        school: "",
        gender: "",
        tshirt_size: "",
      });
      setNotice("Qualifier saved.");
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel">
      <button
        className="text-link back-link"
        onClick={() => navigate("/manage")}
      >
        ← Event management
      </button>
      <div className="page-heading">
        <span className="eyebrow dark">Delegation management</span>
        <h1>Qualifiers</h1>
        <p>
          {event.title} · {event.division}
        </p>
      </div>
      {error && <div className="alert error">{error}</div>}
      {notice && <div className="alert success">{notice}</div>}
      <div className="manage-grid">
        <div>
          <h2>Participants and staff</h2>
          <div className="manage-list">
            {qualifiers.map((item) => (
              <div className="qualifier-row" key={item.id}>
                <input
                  type="checkbox"
                  aria-label={`Select ${item.participant_name}`}
                  checked={selectedIds.includes(item.id)}
                  onChange={(change) =>
                    setSelectedIds((previous) =>
                      change.target.checked
                        ? [...previous, item.id]
                        : previous.filter((id) => id !== item.id),
                    )
                  }
                />
                <button
                  className="manage-item"
                  onClick={() => {
                    setSelected(item);
                    setForm({
                      participant_name: item.participant_name,
                      role: item.role ?? "",
                      team: item.team ?? "",
                      specific_district: item.specific_district ?? "",
                      school: item.school ?? "",
                      gender: item.gender ?? "",
                      tshirt_size: item.tshirt_size ?? "",
                    });
                  }}
                >
                  <strong>{item.participant_name}</strong>
                  <small>
                    {item.role} · {item.team || "No team"} ·{" "}
                    {item.school || "No school"}
                  </small>
                </button>
              </div>
            ))}
          </div>
          {!qualifiers.length && (
            <p className="empty">No qualifiers recorded yet.</p>
          )}
          {selectedIds.length > 0 && (
            <button
              className="button-danger"
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    `Delete ${selectedIds.length} selected qualifier(s)?`,
                  )
                ) {
                  setBusy(true);
                  void bulkDeleteQualifiers(selectedIds)
                    .then(async () => {
                      setQualifiers(
                        (await loadQualifiers()).filter(
                          (row) => row.event_id === eventId,
                        ),
                      );
                      setSelectedIds([]);
                      setNotice("Selected qualifiers deleted.");
                    })
                    .catch((cause) => setError(message(cause)))
                    .finally(() => setBusy(false));
                }
              }}
            >
              Delete selected ({selectedIds.length})
            </button>
          )}
        </div>
        <div>
          <form className="form-stack" onSubmit={submit}>
            <h2>{selected ? "Edit qualifier" : "Add qualifier"}</h2>
            <label>
              Name
              <input
                required
                value={form.participant_name}
                onChange={(change) =>
                  setForm({ ...form, participant_name: change.target.value })
                }
              />
            </label>
            <div className="form-two">
              <label>
                Role
                <input
                  value={form.role}
                  onChange={(change) =>
                    setForm({ ...form, role: change.target.value })
                  }
                />
              </label>
              <label>
                Team
                <select
                  value={form.team}
                  onChange={(change) =>
                    setForm({ ...form, team: change.target.value })
                  }
                >
                  <option value="">Select team</option>
                  {data.teams.map((team) => (
                    <option key={team.id} value={team.name}>
                      {team.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="form-two">
              <label>
                Specific district
                <input
                  value={form.specific_district}
                  onChange={(change) =>
                    setForm({ ...form, specific_district: change.target.value })
                  }
                />
              </label>
              <label>
                School
                <input
                  value={form.school}
                  onChange={(change) =>
                    setForm({ ...form, school: change.target.value })
                  }
                />
              </label>
            </div>
            <div className="form-two">
              <label>
                Gender
                <input
                  value={form.gender}
                  onChange={(change) =>
                    setForm({ ...form, gender: change.target.value })
                  }
                />
              </label>
              <label>
                T-shirt size
                <input
                  value={form.tshirt_size}
                  onChange={(change) =>
                    setForm({ ...form, tshirt_size: change.target.value })
                  }
                />
              </label>
            </div>
            <div className="button-row">
              <button disabled={busy}>
                {busy ? "Saving…" : "Save qualifier"}
              </button>
              {selected && (
                <button
                  className="button-outline"
                  type="button"
                  onClick={() => {
                    setSelected(null);
                    setForm({
                      participant_name: "",
                      role: "Athlete",
                      team: "",
                      specific_district: "",
                      school: "",
                      gender: "",
                      tshirt_size: "",
                    });
                  }}
                >
                  Cancel edit
                </button>
              )}
              {selected && (
                <button
                  className="button-danger"
                  type="button"
                  onClick={() => {
                    if (window.confirm(`Delete ${selected.participant_name}?`))
                      void removeQualifier(selected.id)
                        .then(async () => {
                          setQualifiers(
                            (await loadQualifiers()).filter(
                              (row) => row.event_id === eventId,
                            ),
                          );
                          setSelected(null);
                        })
                        .catch((cause) => setError(message(cause)));
                  }}
                >
                  Delete
                </button>
              )}
            </div>
          </form>
          <div className="bulk-box form-stack">
            <h2>Add several qualifiers</h2>
            <p>
              One name per line. The team and other details above will be used
              for each new person.
            </p>
            <label>
              Names
              <textarea
                rows={5}
                value={bulkNames}
                onChange={(change) => setBulkNames(change.target.value)}
                placeholder="One participant per line"
              />
            </label>
            <button
              disabled={busy || !bulkNames.trim()}
              onClick={() => {
                setBusy(true);
                setError("");
                void bulkAddQualifiers(eventId, bulkNames.split(/\r?\n/), {
                  role: form.role,
                  team: form.team,
                  specific_district: form.specific_district,
                  school: form.school,
                  gender: form.gender,
                  tshirt_size: form.tshirt_size,
                })
                  .then(async () => {
                    setQualifiers(
                      (await loadQualifiers()).filter(
                        (row) => row.event_id === eventId,
                      ),
                    );
                    setBulkNames("");
                    setNotice("Qualifiers added.");
                  })
                  .catch((cause) => setError(message(cause)))
                  .finally(() => setBusy(false));
              }}
            >
              Add all names
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
