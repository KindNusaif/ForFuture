import { useEffect, useState } from 'react'
import { CheckCircle2, Clock, LoaderCircle, ShieldCheck } from 'lucide-react'
import { useToast } from '../../hooks/useToast'
import { formatError } from '../../lib/errors'
import {
  fetchMyParticipationSubmissions,
  submitVolunteerParticipation,
  type ParticipationStatus,
} from '../../lib/impactPassport'

interface VolunteerParticipationActionProps {
  postId: string
  currentUserId: string
}

type SubmissionState = ParticipationStatus | 'none' | 'checking'

export default function VolunteerParticipationAction({
  postId,
  currentUserId,
}: VolunteerParticipationActionProps) {
  const toast = useToast()
  const [status, setStatus] = useState<SubmissionState>('checking')
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false

    async function loadSubmission() {
      try {
        const submissions = await fetchMyParticipationSubmissions(currentUserId)
        const existing = submissions.find((item) => item.post_id === postId)

        if (!cancelled) {
          setStatus(existing?.status ?? 'none')
          setLoadError(null)
        }
      } catch (err) {
        if (!cancelled) {
          setStatus('none')
          setLoadError(formatError(err))
        }
      }
    }

    void loadSubmission()

    return () => {
      cancelled = true
    }
  }, [postId, currentUserId])

  async function handleSubmit() {
    if (
      submitting ||
      status === 'checking' ||
      status === 'pending' ||
      status === 'approved'
    ) {
      return
    }

    setSubmitting(true)

    try {
      await submitVolunteerParticipation(postId, note)
      setStatus('pending')
      setNote('')
      setLoadError(null)
      toast.success(
        'Participation verification requested.',
        'The volunteer drive organizer can now review your request.',
      )
    } catch (err) {
      toast.error(formatError(err))
    } finally {
      setSubmitting(false)
    }
  }

  if (status === 'checking') {
    return (
      <p className="mt-4 text-sm text-secondary" role="status">
        Checking your participation status...
      </p>
    )
  }

  if (status === 'approved') {
    return (
      <div className="mt-4 flex items-center gap-2 rounded-xl border border-default bg-surface-secondary p-3 text-sm text-primary">
        <CheckCircle2 className="h-5 w-5 shrink-0 text-success" />
        <span>
          Your participation has been verified and added to your Impact Passport.
        </span>
      </div>
    )
  }

  if (status === 'pending') {
    return (
      <div className="mt-4 flex items-center gap-2 rounded-xl border border-default bg-surface-secondary p-3 text-sm text-secondary">
        <Clock className="h-5 w-5 shrink-0" />
        <span>
          Your participation verification request is awaiting organizer review.
        </span>
      </div>
    )
  }

  return (
    <div className="mt-5 space-y-3 border-t border-default pt-4">
      <div className="flex items-center gap-2">
        <ShieldCheck className="h-5 w-5 shrink-0 text-primary" />
        <h3 className="text-sm font-semibold text-primary">
          Impact Passport verification
        </h3>
      </div>

      <p className="text-sm text-secondary">
        After completing this volunteer activity, request verification from the
        organizer. Approved participation will appear in your Impact Passport.
      </p>

      {loadError && (
        <p className="text-sm text-danger" role="alert">
          Could not check your previous request: {loadError}
        </p>
      )}

      <label
        className="block text-sm font-medium text-primary"
        htmlFor={`participation-note-${postId}`}
      >
        Optional note
      </label>
      <textarea
        id={`participation-note-${postId}`}
        value={note}
        onChange={(event) => setNote(event.target.value)}
        maxLength={1000}
        rows={3}
        placeholder="Add details about your participation..."
        className="input-field w-full resize-y"
        disabled={submitting}
      />

      {status === 'rejected' && (
        <p className="text-sm text-secondary">
          Your previous request was not approved. You can submit a new request.
        </p>
      )}

      <button
        type="button"
        onClick={() => void handleSubmit()}
        disabled={submitting}
        className="btn-primary inline-flex min-h-10 items-center justify-center gap-2 px-4"
      >
        {submitting ? (
          <>
            <LoaderCircle className="h-4 w-4 animate-spin" />
            Submitting...
          </>
        ) : (
          <>
            <ShieldCheck className="h-4 w-4" />
            Request participation verification
          </>
        )}
      </button>
    </div>
  )
}
