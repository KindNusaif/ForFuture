import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  Award,
  BarChart3,
  CheckCircle2,
  Clock3,
  Compass,
  FileText,
  Heart,
  Megaphone,
  ShieldCheck,
  Users,
  XCircle,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import EmptyState from '../EmptyState'
import StatCard from '../StatCard'
import { Skeleton } from '../Skeleton'
import { useAuth } from '../../hooks/useAuth'
import { useToast } from '../../hooks/useToast'
import {
  encouragementMessage,
  loadImpactDashboard,
  type ImpactActivityItem,
} from '../../lib/impactDashboard'
import {
  fetchMyParticipationSubmissions,
  fetchMyImpactPassportAchievements,
  fetchPendingVolunteerParticipationForOrganizer,
  reviewVolunteerParticipation,
  type VolunteerParticipationSubmission,
  type ImpactPassportAchievement,
  type ParticipationDecision,
} from '../../lib/impactPassport'
import { fetchPostById } from '../../lib/posts'
import { requireSupabase } from '../../lib/supabase'
import { formatError } from '../../lib/errors'
import { ONBOARDING_CAUSES } from '../../lib/onboarding'

const ACTIVITY_ICONS: Record<ImpactActivityItem['kind'], LucideIcon> = {
  follow: Heart,
  support: Heart,
  petition: Megaphone,
  volunteer: Users,
  created: FileText,
}

function formatRelative(iso: string): string {
  try {
    const d = new Date(iso)
    const diff = Date.now() - d.getTime()
    if (diff < 86_400_000) {
      return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    }
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  } catch {
    return ''
  }
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    })
  } catch {
    return ''
  }
}

function causeLabel(category: string): string {
  const fromOnboarding = ONBOARDING_CAUSES.find((c) => c.category === category)
  if (fromOnboarding) return fromOnboarding.label
  return category
}

function StatusLabel({ status }: { status: 'pending' | 'approved' | 'rejected' }) {
  const styles = {
    pending: 'border-amber-500/30 bg-amber-500/10 text-amber-700',
    approved: 'border-green-500/30 bg-green-500/10 text-green-700',
    rejected: 'border-red-500/30 bg-red-500/10 text-red-700',
  }

  const labels = {
    pending: 'Pending review',
    approved: 'Approved',
    rejected: 'Rejected',
  }

  return (
    <span className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-semibold ${styles[status]}`}>
      {status === 'pending' && <Clock3 className="h-3 w-3" aria-hidden />}
      {status === 'approved' && <CheckCircle2 className="h-3 w-3" aria-hidden />}
      {status === 'rejected' && <XCircle className="h-3 w-3" aria-hidden />}
      {labels[status]}
    </span>
  )
}

export default function MyImpactSection() {
  const { user, profile } = useAuth()
  const toast = useToast()

  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [summary, setSummary] = useState<Awaited<ReturnType<typeof loadImpactDashboard>>['summary'] | null>(
    null,
  )
  const [activities, setActivities] = useState<ImpactActivityItem[]>([])
  const [causeBreakdown, setCauseBreakdown] = useState<
    Awaited<ReturnType<typeof loadImpactDashboard>>['causeBreakdown']
  >([])

  const [passportLoading, setPassportLoading] = useState(false)
  const [passportError, setPassportError] = useState<string | null>(null)
  const [submissions, setSubmissions] = useState<VolunteerParticipationSubmission[]>([])
  const [achievements, setAchievements] = useState<ImpactPassportAchievement[]>([])
  const [pendingReviews, setPendingReviews] = useState<VolunteerParticipationSubmission[]>([])
  const [driveTitles, setDriveTitles] = useState<Record<string, string>>({})
  const [participantNames, setParticipantNames] = useState<Record<string, string>>({})
  const [workingSubmissionId, setWorkingSubmissionId] = useState<string | null>(null)

  const loadDashboard = useCallback(async () => {
    if (!user) return

    setLoading(true)
    setError(null)

    try {
      const data = await loadImpactDashboard(user.id)
      setSummary(data.summary)
      setActivities(data.activities)
      setCauseBreakdown(data.causeBreakdown)
    } catch (err) {
      setError(formatError(err))
    } finally {
      setLoading(false)
    }
  }, [user])

  const loadPassport = useCallback(async () => {
    if (!user) return

    setPassportLoading(true)
    setPassportError(null)

    try {
      const [mySubmissions, myAchievements, organizerQueue] = await Promise.all([
        fetchMyParticipationSubmissions(user.id),
        fetchMyImpactPassportAchievements(user.id),
        fetchPendingVolunteerParticipationForOrganizer(user.id),
      ])

      setSubmissions(mySubmissions)
      setAchievements(myAchievements)
      setPendingReviews(organizerQueue)

      const allPostIds = [
        ...new Set([
          ...mySubmissions.map((item) => item.post_id),
          ...myAchievements.map((item) => item.post_id),
          ...organizerQueue.map((item) => item.post_id),
        ]),
      ]

      const titleEntries = await Promise.all(
        allPostIds.map(async (postId) => {
          try {
            const post = await fetchPostById(postId, user.id)
            return [postId, post?.title?.trim() || 'Volunteer drive'] as const
          } catch {
            return [postId, 'Volunteer drive'] as const
          }
        }),
      )

      setDriveTitles(Object.fromEntries(titleEntries))

      const participantIds = [
        ...new Set(organizerQueue.map((item) => item.participant_user_id)),
      ]

      if (participantIds.length > 0) {
        try {
          const client = requireSupabase()
          const { data, error: profileError } = await client
            .from('profiles')
            .select('id, display_name')
            .in('id', participantIds)

          if (profileError) throw profileError

          const names: Record<string, string> = {}
          for (const item of data ?? []) {
            names[item.id] = item.display_name?.trim() || 'Community member'
          }
          setParticipantNames(names)
        } catch {
          setParticipantNames({})
        }
      } else {
        setParticipantNames({})
      }
    } catch (err) {
      setPassportError(formatError(err))
    } finally {
      setPassportLoading(false)
    }
  }, [user])

  useEffect(() => {
    if (!user) return

    const timeoutId = window.setTimeout(() => {
      void loadDashboard()
      void loadPassport()
    }, 0)

    return () => window.clearTimeout(timeoutId)
  }, [user, loadDashboard, loadPassport])

  const handleReview = async (
    submissionId: string,
    decision: ParticipationDecision,
  ) => {
    setWorkingSubmissionId(submissionId)

    try {
      await reviewVolunteerParticipation(submissionId, decision)
      toast.success(
        decision === 'approved'
          ? 'Participation approved.'
          : 'Participation rejected.',
        decision === 'approved'
          ? 'A verified Impact Passport achievement has been created.'
          : 'The participant has been notified.',
      )
      await loadPassport()
    } catch (err) {
      toast.error(formatError(err))
    } finally {
      setWorkingSubmissionId(null)
    }
  }

  const preferredCauses = profile?.preferred_causes ?? []
  const preferredLabels = preferredCauses
    .map((id) => ONBOARDING_CAUSES.find((c) => c.id === id)?.label)
    .filter(Boolean) as string[]

  const isEmpty =
    summary &&
    summary.movementsFollowed === 0 &&
    summary.petitionsSigned === 0 &&
    summary.volunteerDrivesJoined === 0 &&
    summary.causesSupported === 0 &&
    activities.length === 0

  return (
    <div className="mt-6 space-y-6">
      <section className="card-surface p-5 sm:p-6" aria-labelledby="my-impact-heading">
        <h2 id="my-impact-heading" className="section-title text-lg! sm:text-xl!">
          Your Civic Journey
        </h2>
        <p className="mt-1 text-sm text-secondary">
          Every action you take helps build a better community.
        </p>

        {loading ? (
          <>
            <Skeleton className="mt-6 h-4 w-full max-w-md" />
            <dl className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
              {[1, 2, 3, 4].map((i) => (
                <Skeleton key={i} className="h-[88px] rounded-xl" />
              ))}
            </dl>
            <Skeleton className="mt-8 h-40 w-full rounded-xl" />
          </>
        ) : error ? (
          <p className="mt-4 text-sm text-red-600" role="alert">
            {error}
          </p>
        ) : !summary ? null : isEmpty ? (
          <div className="mt-6">
            <EmptyState
              icon={Compass}
              title="Your impact journey starts with your first action."
              description="Follow movements, sign petitions, or create your own to see your civic story here."
              action={{ label: 'Browse Movements', to: '/feed' }}
            />
          </div>
        ) : (
          <>
            <p className="mt-4 rounded-xl border border-default bg-muted/50 px-4 py-3 text-sm leading-relaxed text-secondary">
              {encouragementMessage(summary)}
            </p>

            <dl className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <StatCard label="Movements Followed" value={summary.movementsFollowed} icon={Heart} />
              <StatCard label="Petitions Signed" value={summary.petitionsSigned} icon={Megaphone} />
              <StatCard
                label="Volunteer Drives Joined"
                value={summary.volunteerDrivesJoined}
                icon={Users}
              />
              <StatCard label="Causes Supported" value={summary.causesSupported} icon={BarChart3} />
            </dl>

            {(preferredLabels.length > 0 || causeBreakdown.length > 0) && (
              <div className="mt-8">
                <h3 className="text-sm font-bold text-primary">Cause focus</h3>
                <div className="mt-3 flex flex-wrap gap-2">
                  {preferredLabels.map((label) => (
                    <span key={label} className="chip-muted rounded-full px-3 py-1 text-xs font-semibold">
                      {label}
                    </span>
                  ))}
                  {causeBreakdown.map(({ category, count }) => (
                    <span
                      key={category}
                      className="inline-flex items-center gap-1 rounded-full border border-default bg-surface px-3 py-1 text-xs font-semibold text-primary"
                    >
                      {causeLabel(category)}
                      <span className="text-muted">({count})</span>
                    </span>
                  ))}
                </div>
              </div>
            )}

            {activities.length > 0 && (
              <div className="mt-8">
                <h3 className="text-sm font-bold text-primary">Recent activity</h3>
                <ul className="mt-3 divide-y divide-default rounded-xl border border-default">
                  {activities.map((item) => {
                    const Icon = ACTIVITY_ICONS[item.kind]
                    return (
                      <li key={item.id}>
                        <Link
                          to={item.href}
                          className="flex gap-3 px-4 py-3 transition hover:bg-muted/60"
                        >
                          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted text-accent-600">
                            <Icon className="h-4 w-4" aria-hidden />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block text-sm font-semibold text-primary">{item.title}</span>
                            <span className="mt-0.5 block truncate text-xs text-secondary">
                              {item.movementTitle}
                            </span>
                          </span>
                          <span className="shrink-0 text-[11px] font-medium text-muted">
                            {formatRelative(item.at)}
                          </span>
                        </Link>
                      </li>
                    )
                  })}
                </ul>
              </div>
            )}
          </>
        )}
      </section>

      <section className="card-surface p-5 sm:p-6" aria-labelledby="impact-passport-heading">
        <div className="flex items-start gap-3">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-muted text-accent-600">
            <ShieldCheck className="h-6 w-6" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id="impact-passport-heading" className="section-title text-lg! sm:text-xl!">
              Impact Passport
            </h2>
            <p className="mt-1 text-sm text-secondary">
              A record of volunteer participation confirmed by the activity organizer.
            </p>
          </div>
        </div>

        {passportLoading ? (
          <div className="mt-6 space-y-3">
            <Skeleton className="h-20 w-full rounded-xl" />
            <Skeleton className="h-20 w-full rounded-xl" />
          </div>
        ) : passportError ? (
          <p className="mt-5 text-sm text-red-600" role="alert">
            {passportError}
          </p>
        ) : (
          <>
            <div className="mt-6 grid grid-cols-2 gap-3">
              <div className="rounded-xl border border-default bg-muted/40 p-4">
                <p className="text-xs font-medium text-secondary">Verified achievements</p>
                <p className="mt-1 text-2xl font-bold text-primary">{achievements.length}</p>
              </div>
              <div className="rounded-xl border border-default bg-muted/40 p-4">
                <p className="text-xs font-medium text-secondary">Awaiting review</p>
                <p className="mt-1 text-2xl font-bold text-primary">
                  {submissions.filter((item) => item.status === 'pending').length}
                </p>
              </div>
            </div>

            <div className="mt-7">
              <div className="flex items-center gap-2">
                <Award className="h-5 w-5 text-accent-600" aria-hidden />
                <h3 className="text-sm font-bold text-primary">Verified achievements</h3>
              </div>

              {achievements.length === 0 ? (
                <p className="mt-3 rounded-xl border border-dashed border-default px-4 py-5 text-sm text-secondary">
                  You do not have any verified achievements yet. Once an organizer approves your participation, the achievement will appear here.
                </p>
              ) : (
                <ul className="mt-3 space-y-3">
                  {achievements.map((achievement) => (
                    <li
                      key={achievement.id}
                      className="rounded-xl border border-default p-4"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="font-semibold text-primary">
                            {driveTitles[achievement.post_id] || 'Volunteer drive'}
                          </p>
                          <p className="mt-1 text-xs text-secondary">
                            Verified on {formatDate(achievement.verified_at)}
                          </p>
                        </div>
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-green-500/30 bg-green-500/10 px-2.5 py-1 text-xs font-semibold text-green-700">
                          <CheckCircle2 className="h-3 w-3" aria-hidden />
                          Verified
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="mt-7">
              <div className="flex items-center gap-2">
                <Clock3 className="h-5 w-5 text-accent-600" aria-hidden />
                <h3 className="text-sm font-bold text-primary">My participation submissions</h3>
              </div>

              {submissions.length === 0 ? (
                <p className="mt-3 rounded-xl border border-dashed border-default px-4 py-5 text-sm text-secondary">
                  You have not submitted any volunteer participation records yet.
                </p>
              ) : (
                <ul className="mt-3 space-y-3">
                  {submissions.map((submission) => (
                    <li
                      key={submission.id}
                      className="rounded-xl border border-default p-4"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="font-semibold text-primary">
                            {driveTitles[submission.post_id] || 'Volunteer drive'}
                          </p>
                          <p className="mt-1 text-xs text-secondary">
                            Submitted {formatDate(submission.submitted_at)}
                          </p>
                        </div>
                        <StatusLabel status={submission.status} />
                      </div>
                      {submission.participant_note && (
                        <p className="mt-3 whitespace-pre-wrap text-sm text-secondary">
                          {submission.participant_note}
                        </p>
                      )}
                      {submission.reviewer_note && (
                        <p className="mt-3 rounded-lg bg-muted/50 p-3 text-sm text-secondary">
                          <span className="font-semibold text-primary">Organizer's note: </span>
                          {submission.reviewer_note}
                        </p>
                      )}
                      {submission.reviewed_at && (
                        <p className="mt-2 text-xs text-muted">
                          Reviewed {formatDate(submission.reviewed_at)}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
      </section>

      <section className="card-surface p-5 sm:p-6" aria-labelledby="organizer-review-heading">
        <div className="flex items-center gap-2">
          <Users className="h-5 w-5 text-accent-600" aria-hidden />
          <h2 id="organizer-review-heading" className="section-title text-lg! sm:text-xl!">
            Organizer review
          </h2>
        </div>
        <p className="mt-1 text-sm text-secondary">
          Review participation submissions for volunteer drives you organized.
        </p>

        {passportLoading ? (
          <Skeleton className="mt-5 h-20 w-full rounded-xl" />
        ) : passportError ? (
          <p className="mt-4 text-sm text-red-600" role="alert">
            {passportError}
          </p>
        ) : pendingReviews.length === 0 ? (
          <p className="mt-4 rounded-xl border border-dashed border-default px-4 py-5 text-sm text-secondary">
            There are no pending participation requests for your volunteer drives.
          </p>
        ) : (
          <ul className="mt-4 space-y-3">
            {pendingReviews.map((submission) => {
              const isWorking = workingSubmissionId === submission.id

              return (
                <li key={submission.id} className="rounded-xl border border-default p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-semibold text-primary">
                        {driveTitles[submission.post_id] || 'Volunteer drive'}
                      </p>
                      <p className="mt-1 text-sm text-secondary">
                        {participantNames[submission.participant_user_id] || 'Community member'}
                      </p>
                      <p className="mt-1 text-xs text-muted">
                        Submitted {formatDate(submission.submitted_at)}
                      </p>
                    </div>
                    <StatusLabel status="pending" />
                  </div>

                  {submission.participant_note && (
                    <p className="mt-3 whitespace-pre-wrap rounded-lg bg-muted/50 p-3 text-sm text-secondary">
                      {submission.participant_note}
                    </p>
                  )}

                  <div className="mt-4 flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={isWorking}
                      onClick={() => void handleReview(submission.id, 'approved')}
                      className="inline-flex items-center justify-center gap-2 rounded-lg bg-green-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-green-700 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <CheckCircle2 className="h-4 w-4" aria-hidden />
                      {isWorking ? 'Processing...' : 'Approve'}
                    </button>
                    <button
                      type="button"
                      disabled={isWorking}
                      onClick={() => void handleReview(submission.id, 'rejected')}
                      className="inline-flex items-center justify-center gap-2 rounded-lg border border-default px-4 py-2 text-sm font-semibold text-primary transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <XCircle className="h-4 w-4" aria-hidden />
                      Reject
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </div>
  )
}
