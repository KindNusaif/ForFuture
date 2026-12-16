import { getSession } from './auth'
import { DEFAULT_REQUEST_TIMEOUT_MS, withTimeout } from './supabaseRequest'

export type ParticipationStatus = 'pending' | 'approved' | 'rejected'

export type ParticipationDecision = 'approved' | 'rejected'

export interface VolunteerParticipationSubmission {
  id: string
  post_id: string
  participant_user_id: string
  participant_note: string | null
  status: ParticipationStatus
  submitted_at: string
  reviewed_at: string | null
  reviewed_by: string | null
  reviewer_note: string | null
}

export interface ImpactPassportAchievement {
  id: string
  submission_id: string
  participant_user_id: string
  post_id: string
  organizer_user_id: string
  verified_by: string
  verified_at: string
  created_at: string
}

interface ApiListResponse<T> {
  data: T[]
}

interface ApiIdResponse {
  submission_id?: string
  result_id?: string
}

interface ApiErrorResponse {
  error?: string
}

function getApiBaseUrl(): string {
  const configuredUrl = import.meta.env.VITE_IMPACT_PASSPORT_API_URL?.trim()

  if (!configuredUrl) {
    throw new Error(
      'Impact Passport API is not configured. Set VITE_IMPACT_PASSPORT_API_URL.',
    )
  }

  return configuredUrl.replace(/\/+$/, '')
}

async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const session = await getSession()

  if (!session?.access_token) {
    throw new Error('Your session has expired. Please log in again.')
  }

  const headers = new Headers(options.headers)
  headers.set('Authorization', `Bearer ${session.access_token}`)
  headers.set('Accept', 'application/json')

  if (options.body !== undefined) {
    headers.set('Content-Type', 'application/json')
  }

  let response: Response

  try {
    response = await withTimeout(
      fetch(`${getApiBaseUrl()}${path}`, {
        ...options,
        headers,
      }),
      DEFAULT_REQUEST_TIMEOUT_MS,
    )
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('The Impact Passport request timed out. Please try again.', { cause: error })
    }

    throw new Error(
      'Unable to connect to the Impact Passport service. Please try again.',
      { cause: error },
    )
  }

  const responseText = await response.text()
  let payload: unknown = {}

  if (responseText) {
    try {
      payload = JSON.parse(responseText)
    } catch {
      throw new Error('The Impact Passport service returned an invalid response.')
    }
  }

  if (!response.ok) {
    const apiError = payload as ApiErrorResponse

    if (response.status === 401) {
      throw new Error('Your session is invalid or expired. Please log in again.')
    }

    if (response.status === 403) {
      throw new Error(
        apiError.error || 'You do not have permission to perform this action.',
      )
    }

    if (response.status === 404) {
      throw new Error(apiError.error || 'The requested record was not found.')
    }

    if (response.status === 409) {
      throw new Error(
        apiError.error || 'This participation request already exists.',
      )
    }

    throw new Error(
      apiError.error ||
        `Impact Passport request failed (HTTP ${response.status}).`,
    )
  }

  return payload as T
}

/**
 * Fetch participation requests belonging to the authenticated participant.
 */
export async function fetchMyParticipationSubmissions(
  _userId: string,
): Promise<VolunteerParticipationSubmission[]> {
  void _userId
  const response = await apiRequest<
    ApiListResponse<VolunteerParticipationSubmission>
  >('/api/participation/me')

  return response.data ?? []
}

/**
 * Fetch verified achievements belonging to the authenticated participant.
 */
export async function fetchMyImpactPassportAchievements(
  _userId: string,
): Promise<ImpactPassportAchievement[]> {
  void _userId
  const response = await apiRequest<
    ApiListResponse<ImpactPassportAchievement>
  >('/api/achievements/me')

  return response.data ?? []
}

/**
 * Fetch pending participation requests for volunteer drives owned
 * by the authenticated organizer.
 */
export async function fetchPendingVolunteerParticipationForOrganizer(
  _userId: string,
): Promise<VolunteerParticipationSubmission[]> {
  void _userId
  const response = await apiRequest<
    ApiListResponse<VolunteerParticipationSubmission>
  >('/api/organizer/participation/pending')

  return response.data ?? []
}

/**
 * Submit a participation completion request.
 * The API and database verify the participant and volunteer drive.
 */
export async function submitVolunteerParticipation(
  postId: string,
  participantNote?: string | null,
): Promise<string> {
  const response = await apiRequest<ApiIdResponse>(
    '/api/participation',
    {
      method: 'POST',
      body: JSON.stringify({
        post_id: postId,
        participant_note: participantNote?.trim() || null,
      }),
    },
  )

  if (
    typeof response.submission_id !== 'string' ||
    !response.submission_id
  ) {
    throw new Error('The participation request could not be confirmed.')
  }

  return response.submission_id
}

/**
 * Approve or reject a pending participation request.
 * Only the volunteer drive owner can perform this operation.
 */
export async function reviewVolunteerParticipation(
  submissionId: string,
  decision: ParticipationDecision,
  reviewerNote?: string | null,
): Promise<string> {
  const response = await apiRequest<ApiIdResponse>(
    `/api/participation/${encodeURIComponent(submissionId)}/review`,
    {
      method: 'POST',
      body: JSON.stringify({
        decision,
        reviewer_note: reviewerNote?.trim() || null,
      }),
    },
  )

  if (
    typeof response.result_id !== 'string' ||
    !response.result_id
  ) {
    throw new Error('The participation review could not be confirmed.')
  }

  return response.result_id
}
