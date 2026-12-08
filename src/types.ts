export type Division = 'Elementary' | 'Secondary' | 'Paragames'
export type EventStatus = 'Pending' | 'Completed'

export interface Team {
  id: number
  name: string
  acronym: string
}

export interface MeetEvent {
  id: number
  title: string
  sport_name: string | null
  sport_category: string | null
  event_category: string | null
  division: Division
  status: EventStatus
  coordinatorid: number | null
  // First-award compatibility fields; all scoring, reports, and tallies use prov_event_awards.
  goldteamid: number | null
  silverteamid: number | null
  bronzeteamid: number | null
  gold_winner_name: string | null
  silver_winner_name: string | null
  bronze_winner_name: string | null
  createdat: string
  updatedat: string | null
  last_updated_by: string | null
}

export interface EventCoordinator {
  event_id: number
  coordinator_id: number
}

export type Medal = 'Gold' | 'Silver' | 'Bronze'

export interface EventAward {
  id: number
  event_id: number
  medal: Medal
  team_id: number
  winner_names: string | null
  sort_order: number
}

export interface Coordinator {
  id: number
  username: string
  fullname: string
  email?: string | null
  is_admin: boolean
  auth_user_id: string
  must_change_password: boolean
}

export interface CoordinatorRequest {
  id: number | string
  auth_user_id: string
  email: string
  fullname: string
  status: "pending" | "approved" | "rejected"
  created_at: string
  reviewed_at?: string | null
  reviewed_by?: string | null
}

export interface Qualifier {
  id: string
  event_id: number
  participant_name: string
  role: string | null
  team: string | null
  specific_district: string | null
  school: string | null
  gender: string | null
  tshirt_size: string | null
  shoe_size?: string | null
  contact_number?: string | null
  updated_by: string | null
  updated_at: string
}

export interface MedalRow {
  teamid: number
  division: Division
  gold: number
  silver: number
  bronze: number
}

export type DivisionFilter = Division | 'Overall'

export const DIVISIONS: Division[] = ['Secondary', 'Elementary', 'Paragames']
export const SPORTS_CATEGORIES = ['Boys', 'Girls', 'Mixed']
export const TSHIRT_SIZES = ['14', '16', '18', '20', 'XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL', '5XL'] as const

export function winnerNames(value: string | null): string[] {
  const seen = new Set<string>()
  return (value ?? '').split(/\r?\n/).map(name => name.trim().replace(/\s+/g, ' '))
    .filter(name => {
      const key = name.toLowerCase()
      if (!name || seen.has(key)) return false
      seen.add(key)
      return true
    })
}

export function compareMedals(a: { gold: number; silver: number; bronze: number }, b: { gold: number; silver: number; bronze: number }) {
  return b.gold - a.gold || b.silver - a.silver || b.bronze - a.bronze
}

export function compareQualifiersByName(
  a: Pick<Qualifier, 'id' | 'participant_name'>,
  b: Pick<Qualifier, 'id' | 'participant_name'>,
) {
  const byName = a.participant_name
    .trim()
    .localeCompare(b.participant_name.trim(), undefined, {
      numeric: true,
      sensitivity: 'base',
    })
  return byName !== 0 ? byName : a.id.localeCompare(b.id)
}

export function eventCoordinatorIds(
  event: Pick<MeetEvent, 'id' | 'coordinatorid'>,
  eventCoordinators: EventCoordinator[] = [],
): number[] {
  const ids = new Set<number>()
  if (event.coordinatorid !== null) ids.add(event.coordinatorid)
  for (const link of eventCoordinators) {
    if (link.event_id === event.id) ids.add(link.coordinator_id)
  }
  return [...ids]
}

export function isCoordinatorAssigned(
  event: Pick<MeetEvent, 'id' | 'coordinatorid'> | undefined,
  coordinatorId: number | null | undefined,
  eventCoordinators: EventCoordinator[] = [],
): boolean {
  if (!event || !coordinatorId) return false
  return eventCoordinatorIds(event, eventCoordinators).includes(coordinatorId)
}
