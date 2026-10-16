import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { HeartHandshake, Inbox, Loader2 } from 'lucide-react'
import CreateMovementCta from './create/CreateMovementCta'
import EmptyState from './EmptyState'
import FeedDiscoveryBar from './FeedDiscoveryBar'
import FeedTabs, { type FeedTab } from './FeedTabs'
import SafePostCard from './SafePostCard'
import AsyncLoadHint from './AsyncLoadHint'
import { FeedPostListSkeleton } from './Skeleton'
import { useDataSync } from '../hooks/useDataSync'
import { useDebouncedValue } from '../hooks/useDebouncedValue'
import { useRouteFocusRefetch } from '../hooks/useRouteFocusRefetch'
import { useVisibilityRefetch } from '../hooks/useVisibilityRefetch'
import { useToast } from '../hooks/useToast'
import { useAuthGate } from '../hooks/useAuthGate'
import { guestMovementDetailPath } from '../lib/guestExplore'
import type { JoinMovementModalVariant } from '../context/join-movement-context'
import { supportGateVariant } from '../lib/guestGate'
import { getMovementConfig } from '../lib/movements'
import type { MovementFilter } from '../lib/movements'
import { isPollMovement } from '../lib/movements'
import { isPetitionMovement } from '../lib/petitions'
import { signPetition } from '../lib/petitionSignatures'
import { castPollVote } from '../lib/polls'
import SectionErrorBoundary from './SectionErrorBoundary'
import { useLoadingProgress } from '../hooks/useLoadingProgress'
import { removeById, upsertById } from '../lib/listUtils'
import {
  DEFAULT_FEED_PAGE_SIZE,
  enrichPosts,
  fetchFeedRowsPage,
  fetchPostById,
  normalizePostForDisplay,
} from '../lib/posts'
import { withAutoRetry } from '../lib/supabaseRequest'
import { isRequestAborted } from '../lib/supabaseRequest'
import { getActionSuccessMessage } from '../lib/movements'
import { togglePostAction } from '../lib/postActions'
import { formatError } from '../lib/errors'
import {
  buildMovementsSearchParams,
  parseCategoryFromUrl,
  parseMovementFilterFromUrl,
} from '../lib/feedUrlFilters'
import type { ReliefHubFilter } from '../lib/reliefHub'
import { matchesReliefTab, type ReliefHubTab } from '../lib/reliefCampaignPublic'
import { applyFollowStateToPosts } from '../lib/movementFollows'
import { canPostHaveComments } from '../lib/commentEligibility'
import { fetchCommentCount, fetchCommentCountsForPosts } from '../lib/comments'
import { useMovementFollows } from '../hooks/useMovementFollows'
import {
  buildFeedCacheKey,
  getFeedCache,
  invalidateFeedCache,
  setFeedCache,
} from '../lib/feedTabCache'
import type { Category, MovementType, Post } from '../types'

export type { FeedTab }

export interface FeedToast {
  type: 'success' | 'error'
  message: string
  detail?: string
}

interface PostFeedProps {
  mode: 'guest' | 'member'
  userId?: string
  toast?: FeedToast | null
  onToastDismiss?: () => void
  showCreateButton?: boolean
  reliefHub?: boolean
  reliefSubtype?: ReliefHubFilter
  reliefHubTab?: ReliefHubTab
  reliefSearchQuery?: string
  reliefDetailBase?: string
  /** Relief hub empty state: create request (auth-gated for guests). */
  onReliefCreateRequest?: () => void
  onReliefClearFilters?: () => void
  /** Read/write ?category= and ?type= on /explore (guest discover links). */
  syncFiltersFromUrl?: boolean
  feedTab?: FeedTab
  onFeedTabChange?: (tab: FeedTab) => void
  /** Member feed: all posts, newest first — no tabs, filters, or following scope. */
  chronological?: boolean
  className?: string
}

function serverMovementType(filter: MovementFilter): MovementType | undefined {
  if (filter === 'All' || filter === 'donation_relief_hub') return undefined
  return filter
}

function serverCategory(category: Category | 'All'): Category | undefined {
  return category === 'All' ? undefined : category
}

function PostFeedContent({
  mode,
  userId,
  toast: toastProp = null,
  onToastDismiss,
  showCreateButton = true,
  reliefHub = false,
  reliefSubtype = 'all',
  reliefHubTab = 'all',
  reliefSearchQuery,
  reliefDetailBase = '/relief',
  onReliefCreateRequest,
  onReliefClearFilters,
  syncFiltersFromUrl = false,
  feedTab = 'discover',
  onFeedTabChange,
  chronological = false,
  className = '',
}: PostFeedProps) {
  const { t } = useTranslation()
  const { gate, openJoinModal } = useAuthGate()
  const isGuest = mode === 'guest'
  const viewerUserId = isGuest ? undefined : userId
  const isFollowingFeed = !chronological && !isGuest && feedTab === 'following'
  const movementFollows = useMovementFollows(viewerUserId)
  const [searchParams, setSearchParams] = useSearchParams()

  const [posts, setPosts] = useState<Post[]>([])
  const [loading, setLoading] = useState(true)
  const [enriching, setEnriching] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const [nextOffset, setNextOffset] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [localCategory, setLocalCategory] = useState<Category | 'All'>('All')
  const [localMovementFilter, setLocalMovementFilter] = useState<MovementFilter>('All')

  const category = syncFiltersFromUrl
    ? parseCategoryFromUrl(searchParams.get('category'))
    : localCategory
  const movementFilter = syncFiltersFromUrl
    ? parseMovementFilterFromUrl(searchParams.get('type'))
    : localMovementFilter
  const [search, setSearch] = useState('')
  const debouncedSearch = useDebouncedValue(search, 300)
  const [supportingId, setSupportingId] = useState<string | null>(null)
  const [petitionSigningId, setPetitionSigningId] = useState<string | null>(null)
  const [pollVotingId, setPollVotingId] = useState<string | null>(null)
  const [commentCounts, setCommentCounts] = useState<Record<string, number>>({})
  const toast = useToast()

  const requestIdRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const followsRef = useRef(movementFollows)
  useEffect(() => {
    followsRef.current = movementFollows
  }, [movementFollows])

  const followedIdsKey = useMemo(() => {
    if (!isFollowingFeed) return ''
    return [...movementFollows.followedIds].sort().join(',')
  }, [isFollowingFeed, movementFollows.followedIds])

  const isRequestActive = loading || enriching || loadingMore
  const { showSlowHint, showRecovery } = useLoadingProgress(isRequestActive)

  const feedCacheKey = useMemo(() => {
    if (chronological) return 'chronological'
    if (isGuest || reliefHub) return ''
    return buildFeedCacheKey({
      feedTab,
      movementFilter,
      category,
      reliefHub,
      reliefSubtype,
      followedIdsKey,
    })
  }, [
    isGuest,
    reliefHub,
    feedTab,
    movementFilter,
    category,
    reliefSubtype,
    followedIdsKey,
    chronological,
  ])

  const loadPage = useCallback(
    async (offset: number, append: boolean, options?: { silent?: boolean }) => {
      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller
      const requestId = ++requestIdRef.current
      const follows = followsRef.current

      if (append) {
        setLoadingMore(true)
      } else if (options?.silent) {
        setEnriching(true)
        setError(null)
      } else {
        setLoading(true)
        setEnriching(false)
        setError(null)
      }

      try {
        const hubActive = reliefHub || movementFilter === 'donation_relief_hub'
        const followedIds =
          isFollowingFeed && !follows.loading ? [...follows.followedIds] : undefined

        if (isFollowingFeed && follows.loading) {
          if (!append) {
            setLoading(true)
            setEnriching(false)
          }
          return
        }

        if (isFollowingFeed && followedIds && followedIds.length === 0) {
          if (!append) {
            setPosts([])
            setHasMore(false)
            setNextOffset(0)
            setError(null)
            setLoading(false)
            setEnriching(false)
          }
          return
        }

        const pageParams = {
          viewerUserId,
          offset,
          limit: DEFAULT_FEED_PAGE_SIZE,
          chronological,
          movementType:
            chronological || isFollowingFeed || hubActive
              ? undefined
              : serverMovementType(movementFilter),
          category: chronological || isFollowingFeed ? undefined : serverCategory(category),
          reliefHub: chronological || isFollowingFeed ? false : hubActive,
          reliefSubtype:
            hubActive && !isFollowingFeed && !chronological
              ? reliefHub
                ? reliefSubtype
                : 'all'
              : undefined,
          movementIds: isFollowingFeed ? followedIds : undefined,
        }

        const { rows, hasMore: more, nextOffset: next } = await withAutoRetry(
          () => fetchFeedRowsPage(pageParams, controller.signal),
          { signal: controller.signal },
        )

        if (requestId !== requestIdRef.current || controller.signal.aborted) return

        if (!append) {
          setEnriching(true)
        }

        const enriched = await withAutoRetry(
          () => enrichPosts(rows, viewerUserId, controller.signal),
          { signal: controller.signal },
        )

        if (requestId !== requestIdRef.current || controller.signal.aborted) return

        const withFollow = isGuest
          ? enriched
          : applyFollowStateToPosts(enriched, follows.followedIds, follows.followerCounts)
        const normalized = withFollow.map(normalizePostForDisplay)
        setPosts((prev) => (append ? [...prev, ...normalized] : normalized))
        setHasMore(more)
        setNextOffset(next)
        setError(null)
        if (!append && feedCacheKey) {
          setFeedCache(feedCacheKey, {
            posts: withFollow,
            hasMore: more,
            nextOffset: next,
          })
        }
        if (!isGuest && withFollow.length > 0) {
          void follows.refreshCountsForPosts(withFollow.map((p) => p.id))
        }
      } catch (err) {
        if (requestId !== requestIdRef.current || isRequestAborted(err)) return
        setError(formatError(err))
        if (!append && !options?.silent) {
          setPosts([])
        }
      } finally {
        if (requestId === requestIdRef.current) {
          setLoading(false)
          setEnriching(false)
          setLoadingMore(false)
        }
      }
    },
    [
      viewerUserId,
      movementFilter,
      category,
      reliefHub,
      reliefSubtype,
      isFollowingFeed,
      feedCacheKey,
      chronological,
      isGuest,
    ],
  )

  const updateUrlFilters = useCallback(
    (nextCategory: Category | 'All', nextMovement: MovementFilter) => {
      if (!syncFiltersFromUrl) return
      const next = buildMovementsSearchParams({
        category: nextCategory,
        movementFilter: nextMovement,
      })
      const current = searchParams.toString()
      const built = next.toString()
      if (current === built) return
      setSearchParams(next, { replace: true })
    },
    [syncFiltersFromUrl, searchParams, setSearchParams],
  )

  const handleCategoryChange = useCallback(
    (value: Category | 'All') => {
      if (syncFiltersFromUrl) {
        updateUrlFilters(value, movementFilter)
      } else {
        setLocalCategory(value)
      }
    },
    [movementFilter, syncFiltersFromUrl, updateUrlFilters],
  )

  const handleMovementFilterChange = useCallback(
    (value: MovementFilter) => {
      if (syncFiltersFromUrl) {
        updateUrlFilters(category, value)
      } else {
        setLocalMovementFilter(value)
      }
    },
    [category, syncFiltersFromUrl, updateUrlFilters],
  )

  useEffect(() => {
    if (isFollowingFeed && movementFollows.loading) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setLoading(true)
      return
    }

    const cached = feedCacheKey ? getFeedCache(feedCacheKey) : null
    if (cached) {
      setPosts(cached.posts.map(normalizePostForDisplay))
      setHasMore(cached.hasMore)
      setNextOffset(cached.nextOffset)
      setLoading(false)
      setEnriching(false)
      setError(null)
    }

    const timer = window.setTimeout(() => {
      void loadPage(0, false, cached ? { silent: true } : undefined)
    }, 0)
    return () => {
      window.clearTimeout(timer)
      abortRef.current?.abort()
    }
  }, [loadPage, isFollowingFeed, movementFollows.loading, feedCacheKey])

  useEffect(() => {
    if (isGuest) return
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPosts((prev) =>
      applyFollowStateToPosts(prev, movementFollows.followedIds, movementFollows.followerCounts),
    )
  }, [movementFollows.followerCounts, movementFollows.followedIds, isGuest])

  const filtered = useMemo(() => {
    let list = posts
    if (reliefHub) {
      list = list.filter((p) =>
        matchesReliefTab(p, reliefHubTab, { ownerUserId: userId }),
      )
    }
    if (chronological) return list

    const q = (reliefSearchQuery ?? debouncedSearch).trim().toLowerCase()
    if (!q) return list

    return list.filter((p) => {
      const title = (p.title ?? '').toLowerCase()
      const description = (p.description ?? '').toLowerCase()
      const summary = (p.campaign_summary ?? '').toLowerCase()
      const author = (p.author_name ?? '').toLowerCase()
      const category = (p.category ?? 'Other').toLowerCase()
      const movementLabel = getMovementConfig(p.movement_type).label.toLowerCase()
      return (
        title.includes(q) ||
        description.includes(q) ||
        summary.includes(q) ||
        author.includes(q) ||
        category.includes(q) ||
        movementLabel.includes(q)
      )
    })
  }, [posts, debouncedSearch, reliefSearchQuery, reliefHub, reliefHubTab, userId, chronological])

  const commentEligibleIds = useMemo(
    () => filtered.filter((p) => canPostHaveComments(p)).map((p) => p.id),
    [filtered],
  )

  useEffect(() => {
    commentEligibleIdsRef.current = commentEligibleIds
    if (commentEligibleIds.length === 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setCommentCounts({})
      return
    }
    let cancelled = false
    void fetchCommentCountsForPosts(commentEligibleIds).then((counts) => {
      if (!cancelled) setCommentCounts(counts)
    })
    return () => {
      cancelled = true
    }
  }, [commentEligibleIds])

  const loadPageRef = useRef(loadPage)
  const postsRef = useRef(posts)
  const commentEligibleIdsRef = useRef<string[]>([])
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    loadPageRef.current = loadPage
    postsRef.current = posts
  }, [loadPage, posts])

  const syncRefetch = useCallback(() => {
    if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current)
    syncTimerRef.current = window.setTimeout(() => {
      syncTimerRef.current = null
      invalidateFeedCache(chronological ? undefined : feedTab)
      void loadPageRef.current(0, false, { silent: postsRef.current.length > 0 })
    }, 400)
  }, [feedTab, chronological])

  const prependCreatedPost = useCallback(
    async (postId: string) => {
      try {
        const row = await fetchPostById(postId, viewerUserId)
        if (!row) {
          syncRefetch()
          return
        }
        const enriched = await enrichPosts([row], viewerUserId)
        const follows = followsRef.current
        const withFollow = isGuest
          ? enriched
          : applyFollowStateToPosts(enriched, follows.followedIds, follows.followerCounts)
        const normalized = normalizePostForDisplay(withFollow[0])
        setPosts((prev) => {
          if (prev.some((p) => p.id === postId)) return prev
          return [normalized, ...prev]
        })
        invalidateFeedCache(chronological ? undefined : feedTab)
      } catch {
        syncRefetch()
      }
    },
    [viewerUserId, isGuest, feedTab, chronological, syncRefetch],
  )

  useEffect(() => {
    return () => {
      if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current)
    }
  }, [])

  useDataSync((event) => {
    if (event.type === 'feed:invalidate') {
      if (event.feedTab && event.feedTab !== feedTab) return
      syncRefetch()
      return
    }
    if (event.type === 'post:created') {
      if (chronological || !isFollowingFeed) {
        void prependCreatedPost(event.postId)
        return
      }
      syncRefetch()
      return
    }
    if (event.type === 'post:deleted') {
      setPosts((prev) => removeById(prev, event.postId))
      invalidateFeedCache(chronological ? undefined : feedTab)
      return
    }
    if (event.type === 'post:updated') {
      const inList = postsRef.current.some((p) => p.id === event.postId)
      if (!inList) return
      void (async () => {
        try {
          const updated = await fetchPostById(event.postId, viewerUserId)
          if (!updated) return
          const follows = followsRef.current
          const withFollow = isGuest
            ? updated
            : applyFollowStateToPosts([updated], follows.followedIds, follows.followerCounts)[0]
          setPosts((prev) => upsertById(prev, normalizePostForDisplay(withFollow)))
        } catch {
          /* keep existing row — local vote/support already applied */
        }
      })()
      return
    }
    if (event.type === 'follows:invalidate') {
      const ids = postsRef.current.map((p) => p.id)
      if (ids.length > 0) {
        void followsRef.current.refreshCountsForPosts(ids)
      }
      if (isFollowingFeed) syncRefetch()
      return
    }
    if (event.type === 'comments:changed') {
      if (event.contentType === 'inspire') return
      if (!commentEligibleIdsRef.current.includes(event.postId)) return
      void fetchCommentCount(event.postId).then((count) => {
        setCommentCounts((prev) => ({ ...prev, [event.postId]: count }))
      }).catch(() => {})
    }
  })

  useVisibilityRefetch(syncRefetch, { enabled: !loading && !enriching })
  useRouteFocusRefetch(syncRefetch, {
    pathPrefixes: ['/feed', '/explore', '/movements', '/relief', '/explore/relief'],
    enabled: !loading && !enriching,
  })

  const showFeedLoading =
    (loading || (isFollowingFeed && movementFollows.loading)) && posts.length === 0

  const emptyState = useMemo(() => {
    if (isFollowingFeed) {
      return {
        title: t('feed.followingEmptyTitle'),
        description: t('feed.followingEmptyDescription'),
      }
    }
    if (debouncedSearch.trim()) {
      return {
        title: t('feed.noMatchTitle'),
        description: isGuest
          ? t('explore.guestEmptyFilter')
          : hasMore
            ? t('feed.noMatchSearch')
            : t('feed.noMatchFilter'),
      }
    }
    if (reliefHub) {
      const hasFilter =
        reliefHubTab !== 'all' || Boolean((reliefSearchQuery ?? debouncedSearch).trim())
      return {
        title: t(hasFilter ? 'reliefHub.emptyFilterTitle' : 'reliefHub.emptyTitle'),
        description: t(hasFilter ? 'reliefHub.emptyFilterBody' : 'reliefHub.emptyBody'),
      }
    }
    if (movementFilter !== 'All' && movementFilter !== 'donation_relief_hub') {
      const cfg = getMovementConfig(movementFilter)
      return { title: cfg.emptyTitle, description: cfg.emptyDescription }
    }
    if (movementFilter === 'donation_relief_hub') {
      return {
        title: t('movements.donation_relief.emptyTitle'),
        description: t('movements.donation_relief.emptyDescription'),
      }
    }
    if (category !== 'All') {
      return {
        title: t('feed.emptyCategoryTitle', { category }),
        description: isGuest
          ? t('explore.guestEmptyFilter')
          : t('feed.emptyCategoryDescription'),
      }
    }
    return {
      title: t('feed.emptyTitle'),
      description: isGuest ? t('feed.emptyGuest') : t('feed.emptyMember'),
    }
  }, [
    debouncedSearch,
    reliefSearchQuery,
    reliefHubTab,
    movementFilter,
    category,
    isGuest,
    hasMore,
    reliefHub,
    isFollowingFeed,
    t,
  ])

  function handleRestrictedAction(variant: JoinMovementModalVariant = 'default') {
    gate(variant)
  }

  function handleGuestTabChange(tab: FeedTab) {
    if (isGuest && tab === 'following') {
      openJoinModal('following')
      return
    }
    onFeedTabChange?.(tab)
  }

  useEffect(() => {
    if (!toastProp) return
    if (toastProp.type === 'success') {
      toast.success(toastProp.message, toastProp.detail)
    } else {
      toast.error(toastProp.message, toastProp.detail)
    }
    onToastDismiss?.()
  }, [toastProp, onToastDismiss, toast])

  function handleRetry() {
    void loadPage(0, false, { silent: posts.length > 0 })
  }

  const hasMoreRef = useRef(hasMore)
  const loadingMoreRef = useRef(loadingMore)
  const loadingRef = useRef(loading)
  const nextOffsetRef = useRef(nextOffset)
  const sentinelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    hasMoreRef.current = hasMore
    loadingMoreRef.current = loadingMore
    loadingRef.current = loading
    nextOffsetRef.current = nextOffset
  }, [hasMore, loadingMore, loading, nextOffset])

  useEffect(() => {
    if (!chronological) return
    const el = sentinelRef.current
    if (!el) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries[0]?.isIntersecting) return
        if (!hasMoreRef.current || loadingMoreRef.current || loadingRef.current) return
        void loadPageRef.current(nextOffsetRef.current, true)
      },
      { threshold: 0.1 },
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [chronological, filtered.length, hasMore])

  function handleLoadMore() {
    if (!hasMore || loadingMore || loading) return
    void loadPage(nextOffset, true)
  }

  function handleClearFilters() {
    setSearch('')
    if (syncFiltersFromUrl) {
      updateUrlFilters('All', 'All')
    } else {
      setLocalCategory('All')
      setLocalMovementFilter('All')
    }
  }

  const hasActiveFilters =
    search.trim().length > 0 || movementFilter !== 'All' || category !== 'All'

  const reliefHasActiveFilters =
    reliefHub &&
    (reliefHubTab !== 'all' || Boolean((reliefSearchQuery ?? debouncedSearch).trim()))

  async function handlePollVote(postId: string, optionId: string) {
    if (isGuest || !optionId) {
      handleRestrictedAction('poll')
      return
    }
    if (!userId || pollVotingId) return

    setPollVotingId(postId)
    try {
      const poll = await castPollVote(postId, optionId, userId)
      setPosts((prev) => prev.map((p) => (p.id === postId ? { ...p, poll } : p)))
      toast.success('Vote recorded!', 'Thanks for sharing your voice.')
    } catch (err) {
      toast.error(formatError(err))
    } finally {
      setPollVotingId(null)
    }
  }

  async function handlePetitionSign(postId: string) {
    if (isGuest) {
      handleRestrictedAction('petition')
      return
    }
    if (!userId || petitionSigningId) return

    const post = posts.find((p) => p.id === postId)
    if (!post || post.supported_by_me) return

    const prevCount = post.support_count ?? 0
    setPetitionSigningId(postId)
    setPosts((prev) =>
      prev.map((p) =>
        p.id === postId ? { ...p, supported_by_me: true, support_count: prevCount + 1 } : p,
      ),
    )

    try {
      await signPetition(postId, userId)
      toast.success(
        'You have supported this petition.',
        'Thank you for adding your youth voice to this call for change.',
      )
    } catch (err) {
      setPosts((prev) =>
        prev.map((p) =>
          p.id === postId ? { ...p, supported_by_me: false, support_count: prevCount } : p,
        ),
      )
      toast.error(formatError(err))
    } finally {
      setPetitionSigningId(null)
    }
  }

  async function handleFollowToggle(postId: string) {
    if (isGuest) {
      openJoinModal('follow')
      return
    }
    if (movementFollows.processingId) return
    try {
      const { following } = await movementFollows.toggleFollow(postId)
      setPosts((prev) =>
        prev
          .map((p) =>
            p.id === postId
              ? {
                  ...p,
                  followed_by_me: following,
                  follower_count: movementFollows.followerCounts[postId] ?? p.follower_count,
                }
              : p,
          )
          .filter((p) => !(isFollowingFeed && !following && p.id === postId)),
      )
      toast.success(following ? t('follow.followedToast') : t('follow.unfollowedToast'))
      if (isFollowingFeed) invalidateFeedCache('following')
    } catch (err) {
      toast.error(formatError(err))
    }
  }

  async function handleSupport(postId: string) {
    const post = posts.find((p) => p.id === postId)
    if (isGuest) {
      openJoinModal(post ? supportGateVariant(post.movement_type) : 'support')
      return
    }
    if (!userId || supportingId) return
    if (!post || isPetitionMovement(post.movement_type)) return

    const wasParticipating = Boolean(post.supported_by_me)
    const prevCount = post.support_count ?? 0
    const optimisticParticipating = !wasParticipating
    const optimisticCount = Math.max(0, prevCount + (optimisticParticipating ? 1 : -1))

    setSupportingId(postId)
    setPosts((prev) =>
      prev.map((p) =>
        p.id === postId
          ? { ...p, supported_by_me: optimisticParticipating, support_count: optimisticCount }
          : p,
      ),
    )

    try {
      const nowParticipating = await togglePostAction(
        postId,
        userId,
        post.movement_type,
        wasParticipating,
        post.donation_subtype,
      )
      setPosts((prev) =>
        prev.map((p) => {
          if (p.id !== postId) return p
          const confirmedCount = Math.max(
            0,
            prevCount + (nowParticipating && !wasParticipating ? 1 : !nowParticipating && wasParticipating ? -1 : 0),
          )
          return {
            ...p,
            supported_by_me: nowParticipating,
            support_count: confirmedCount,
          }
        }),
      )
      toast.success(getActionSuccessMessage(post.movement_type, nowParticipating))
    } catch (err) {
      setPosts((prev) =>
        prev.map((p) =>
          p.id === postId
            ? { ...p, supported_by_me: wasParticipating, support_count: prevCount }
            : p,
        ),
      )
      toast.error(formatError(err))
    } finally {
      setSupportingId(null)
    }
  }

  return (
    <div className={className}>
      {!reliefHub && !chronological && (isGuest || onFeedTabChange) && (
        <FeedTabs
          active={isGuest ? 'discover' : feedTab}
          onChange={isGuest ? handleGuestTabChange : onFeedTabChange!}
          followingCount={isGuest ? undefined : movementFollows.followedIds.size}
          className="mb-4"
        />
      )}

      <div
        id={`feed-panel-${feedTab}`}
        role="tabpanel"
        aria-labelledby={`feed-tab-${feedTab}`}
        className="min-w-0"
      >

      {!reliefHub && !chronological && (
        <FeedDiscoveryBar
          search={search}
          onSearchChange={setSearch}
          movementFilter={movementFilter}
          onMovementFilterChange={
            syncFiltersFromUrl ? handleMovementFilterChange : setLocalMovementFilter
          }
          category={category}
          onCategoryChange={syncFiltersFromUrl ? handleCategoryChange : setLocalCategory}
          isGuest={isGuest}
          showCreateButton={showCreateButton}
          onGuestCreate={() => handleRestrictedAction('create')}
          onClearFilters={handleClearFilters}
          hasActiveFilters={hasActiveFilters}
        />
      )}

      <AsyncLoadHint
        className="mt-4"
        showSlowHint={(isRequestActive || enriching) && showSlowHint && !error}
        showRecovery={(isRequestActive || enriching) && showRecovery && !error}
        error={error}
        onRetry={handleRetry}
      />

      {enriching && posts.length > 0 && !error ? (
        <p className="mt-2 text-center text-xs text-muted" role="status" aria-live="polite">
          {t('feed.syncing', { defaultValue: 'Updating latest movements…' })}
        </p>
      ) : null}

      {isFollowingFeed && movementFollows.error && !movementFollows.loading && (
        <div className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-200">
          <p>We couldn&apos;t load your followed movements. Please try again.</p>
          <button
            type="button"
            className="mt-2 font-semibold text-accent-600 underline dark:text-accent-400"
            onClick={() => void movementFollows.reloadFollowedIds()}
          >
            Retry
          </button>
        </div>
      )}

      {showFeedLoading ? (
        <FeedPostListSkeleton />
      ) : filtered.length === 0 ? (
        <div className="mt-8">
          <EmptyState
            icon={reliefHub ? HeartHandshake : Inbox}
            title={emptyState.title}
            description={emptyState.description}
          >
            {reliefHub && onReliefCreateRequest ? (
              <div className="mt-6 flex flex-col items-center justify-center gap-3 sm:flex-row">
                <button type="button" onClick={onReliefCreateRequest} className="btn-primary">
                  {t('reliefHub.createReliefCta', { defaultValue: 'Start a Relief Request' })}
                </button>
                {reliefHasActiveFilters && onReliefClearFilters ? (
                  <button type="button" onClick={onReliefClearFilters} className="btn-secondary">
                    {t('feed.clearFilters')}
                  </button>
                ) : null}
              </div>
            ) : null}
          </EmptyState>
          {isFollowingFeed && (
            <p className="mt-6 text-center">
              <Link to={isGuest ? '/explore' : '/discover'} className="btn-primary">
                {t('guidance.empty.followingCta', { defaultValue: 'Explore Movements' })}
              </Link>
            </p>
          )}
          {reliefHub && !onReliefCreateRequest && !reliefHasActiveFilters && (
            <p className="mt-6 text-center">
              <Link to={isGuest ? '/explore' : '/discover'} className="btn-primary">
                {t('reliefHub.exploreCampaigns', { defaultValue: 'Explore Campaigns' })}
              </Link>
            </p>
          )}
          {hasActiveFilters && !isFollowingFeed && !reliefHub && (
            <p className="mt-4 text-center">
              <button type="button" onClick={handleClearFilters} className="btn-secondary">
                {t('feed.clearFilters')}
              </button>
            </p>
          )}
          {reliefHub && reliefHasActiveFilters && onReliefClearFilters && !onReliefCreateRequest && (
            <p className="mt-4 text-center">
              <button type="button" onClick={onReliefClearFilters} className="btn-secondary">
                {t('feed.clearFilters')}
              </button>
            </p>
          )}
          {hasMore && !isFollowingFeed && (
            <p className="mt-4 text-center">
              <button type="button" onClick={handleLoadMore} className="btn-secondary">
                Load more movements
              </button>
            </p>
          )}
          {!isGuest && movementFilter === 'All' && category === 'All' && !debouncedSearch.trim() && !hasMore && (
            <p className="mt-6 flex justify-center">
              <CreateMovementCta />
            </p>
          )}
          {isGuest && (
            <p className="mt-6 text-center">
              <button
                type="button"
                onClick={() => handleRestrictedAction()}
                className="btn-primary"
                data-track="guest-locked-action-clicked"
              >
                {t('explore.guestJoin')}
              </button>
            </p>
          )}
        </div>
      ) : (
        <>
          <ul className="mt-4 min-w-0 space-y-4 sm:space-y-5">
            {filtered.map((post) => (
              <li key={post.id} className="list-item-deferred min-w-0">
                <SafePostCard
                  post={post}
                  detailPath={
                    reliefHub
                      ? `${reliefDetailBase}/${post.id}`
                      : isGuest
                        ? guestMovementDetailPath(post.id)
                        : `/feed/${post.id}`
                  }
                  onSupport={
                    isPollMovement(post.movement_type) || isPetitionMovement(post.movement_type)
                      ? undefined
                      : handleSupport
                  }
                  onPetitionSign={
                    isPetitionMovement(post.movement_type) ? handlePetitionSign : undefined
                  }
                  onPollVote={handlePollVote}
                  supporting={supportingId === post.id}
                  petitionSigning={petitionSigningId === post.id}
                  pollVoting={pollVotingId === post.id}
                  guestMode={isGuest}
                  showFollow
                  isFollowing={Boolean(post.followed_by_me)}
                  followLoading={movementFollows.processingId === post.id}
                  followerCount={post.follower_count}
                  onFollowToggle={() => void handleFollowToggle(post.id)}
                  currentUserId={viewerUserId}
                  commentCount={commentCounts[post.id] ?? 0}
                  onPostDeleted={(postId) => {
                    setPosts((prev) => prev.filter((p) => p.id !== postId))
                    invalidateFeedCache(chronological ? undefined : feedTab)
                  }}
                />
              </li>
            ))}
          </ul>

          {hasMore && (
            <div
              ref={chronological ? sentinelRef : undefined}
              className="mt-8 flex justify-center"
            >
              {!chronological ? (
              <button
                type="button"
                onClick={handleLoadMore}
                disabled={loadingMore || loading}
                className="btn-secondary min-w-[12rem]"
                aria-busy={loadingMore}
              >
                {loadingMore ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                    Loading…
                  </>
                ) : (
                  'Load more movements'
                )}
              </button>
              ) : loadingMore ? (
                <p className="flex items-center gap-2 text-sm text-muted" role="status" aria-live="polite">
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                  {t('feed.loadingMore', { defaultValue: 'Loading more…' })}
                </p>
              ) : (
                <span className="sr-only">{t('feed.scrollSentinel', { defaultValue: 'Load more as you scroll' })}</span>
              )}
            </div>
          )}
        </>
      )}
      </div>
    </div>
  )
}

export default function PostFeed(props: PostFeedProps) {
  return (
    <SectionErrorBoundary section="Feed">
      <PostFeedContent {...props} />
    </SectionErrorBoundary>
  )
}
