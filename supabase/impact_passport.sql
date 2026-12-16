-- =============================================================================
-- ForFuture Impact Passport
-- Creates participation completion requests and verified achievements.
-- Safe to re-run. Does not convert existing volunteer_interest actions.
-- =============================================================================

begin;

-- ---------------------------------------------------------------------------
-- 1. Extend notification types
-- ---------------------------------------------------------------------------

alter table public.notifications
  drop constraint if exists notifications_type_check;

alter table public.notifications
  add constraint notifications_type_check
  check (
    type in (
      'movement_update',
      'petition_milestone',
      'movement_new_supporter',
      'volunteer_interest',
      'movement_milestone',
      'participation_submitted',
      'participation_approved',
      'participation_rejected'
    )
  );

-- ---------------------------------------------------------------------------
-- 2. Participation submissions
-- ---------------------------------------------------------------------------

create table if not exists public.volunteer_participation_submissions (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references private.posts(id) on delete cascade,
  participant_user_id uuid not null references public.profiles(id) on delete cascade,
  participant_note text,
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'rejected')),
  submitted_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid references public.profiles(id) on delete set null,
  reviewer_note text,
  constraint volunteer_participation_one_submission
    unique (post_id, participant_user_id),
  constraint volunteer_participation_review_consistency
    check (
      (status = 'pending' and reviewed_at is null and reviewed_by is null)
      or
      (status in ('approved', 'rejected') and reviewed_at is not null and reviewed_by is not null)
    )
);

create index if not exists idx_volunteer_participation_participant
  on public.volunteer_participation_submissions (participant_user_id, submitted_at desc);

create index if not exists idx_volunteer_participation_post_status
  on public.volunteer_participation_submissions (post_id, status, submitted_at desc);

alter table public.volunteer_participation_submissions enable row level security;

-- ---------------------------------------------------------------------------
-- 3. Verified Impact Passport achievements
-- ---------------------------------------------------------------------------

create table if not exists public.impact_passport_achievements (
  id uuid primary key default gen_random_uuid(),
  submission_id uuid not null unique
    references public.volunteer_participation_submissions(id) on delete cascade,
  participant_user_id uuid not null references public.profiles(id) on delete cascade,
  post_id uuid not null references private.posts(id) on delete cascade,
  organizer_user_id uuid not null references public.profiles(id),
  verified_by uuid not null references public.profiles(id),
  verified_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create index if not exists idx_impact_passport_participant
  on public.impact_passport_achievements (participant_user_id, verified_at desc);

alter table public.impact_passport_achievements enable row level security;

-- ---------------------------------------------------------------------------
-- 4. Authorization helper: only the volunteer-drive owner can review
-- ---------------------------------------------------------------------------

create or replace function public.is_volunteer_drive_owner(p_post_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, private, pg_temp
as $$
  select exists (
    select 1
    from private.posts p
    where p.id = p_post_id
      and p.movement_type = 'volunteer_drive'
      and p.user_id = auth.uid()
  );
$$;

revoke all on function public.is_volunteer_drive_owner(uuid) from public;
grant execute on function public.is_volunteer_drive_owner(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 5. Read policies
-- ---------------------------------------------------------------------------

drop policy if exists "Participants and drive owners read participation submissions"
  on public.volunteer_participation_submissions;

create policy "Participants and drive owners read participation submissions"
  on public.volunteer_participation_submissions
  for select
  to authenticated
  using (
    participant_user_id = (select auth.uid())
    or public.is_volunteer_drive_owner(post_id)
  );

drop policy if exists "Participants read own Impact Passport achievements"
  on public.impact_passport_achievements;

create policy "Participants read own Impact Passport achievements"
  on public.impact_passport_achievements
  for select
  to authenticated
  using (participant_user_id = (select auth.uid()));

-- No direct client insert/update/delete policies.
-- All writes must go through the security-definer RPCs below.

grant select on public.volunteer_participation_submissions to authenticated;
grant select on public.impact_passport_achievements to authenticated;

revoke insert, update, delete
  on public.volunteer_participation_submissions from anon, authenticated;

revoke insert, update, delete
  on public.impact_passport_achievements from anon, authenticated;

-- ---------------------------------------------------------------------------
-- 6. Participant submits a completion request
-- ---------------------------------------------------------------------------

create or replace function public.submit_volunteer_participation(
  p_post_id uuid,
  p_participant_note text default null
)
returns uuid
language plpgsql
security definer
set search_path = public, private, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_owner_id uuid;
  v_title text;
  v_submission_id uuid;
begin
  if v_user_id is null then
    raise exception 'You must be signed in to submit participation.';
  end if;

  select p.user_id, p.title
    into v_owner_id, v_title
  from private.posts p
  where p.id = p_post_id
    and p.movement_type = 'volunteer_drive';

  if not found then
    raise exception 'Volunteer drive not found.';
  end if;

  if v_owner_id = v_user_id then
    raise exception 'You cannot submit participation for your own volunteer drive.';
  end if;

  insert into public.volunteer_participation_submissions (
    post_id,
    participant_user_id,
    participant_note
  )
  values (
    p_post_id,
    v_user_id,
    nullif(left(trim(coalesce(p_participant_note, '')), 1000), '')
  )
  on conflict (post_id, participant_user_id)
  do update set
    participant_note = excluded.participant_note,
    status = 'pending',
    submitted_at = now(),
    reviewed_at = null,
    reviewed_by = null,
    reviewer_note = null
  where public.volunteer_participation_submissions.status = 'rejected'
  returning id into v_submission_id;

  if v_submission_id is null then
    raise exception 'A participation request already exists for this drive.';
  end if;

  perform public.create_app_notification(
    v_owner_id,
    'participation_submitted',
    'New participation request',
    'A volunteer has submitted a completion request for "' || coalesce(v_title, 'your drive') || '".',
    'movement',
    p_post_id
  );

  return v_submission_id;
end;
$$;

revoke all on function public.submit_volunteer_participation(uuid, text) from public;
grant execute on function public.submit_volunteer_participation(uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 7. Drive owner approves or rejects a completion request
-- ---------------------------------------------------------------------------

create or replace function public.review_volunteer_participation(
  p_submission_id uuid,
  p_decision text,
  p_reviewer_note text default null
)
returns uuid
language plpgsql
security definer
set search_path = public, private, pg_temp
as $$
declare
  v_reviewer_id uuid := auth.uid();
  v_participant_id uuid;
  v_post_id uuid;
  v_title text;
  v_achievement_id uuid;
begin
  if v_reviewer_id is null then
    raise exception 'You must be signed in to review participation.';
  end if;

  if p_decision not in ('approved', 'rejected') then
    raise exception 'Decision must be approved or rejected.';
  end if;

  select s.participant_user_id, s.post_id, p.title
    into v_participant_id, v_post_id, v_title
  from public.volunteer_participation_submissions s
  join private.posts p on p.id = s.post_id
  where s.id = p_submission_id
    and p.movement_type = 'volunteer_drive'
    and p.user_id = v_reviewer_id
    and s.status = 'pending'
  for update of s;

  if not found then
    raise exception 'Pending request not found, or you are not its drive owner.';
  end if;

  update public.volunteer_participation_submissions
  set
    status = p_decision,
    reviewed_at = now(),
    reviewed_by = v_reviewer_id,
    reviewer_note = nullif(left(trim(coalesce(p_reviewer_note, '')), 1000), '')
  where id = p_submission_id;

  if p_decision = 'approved' then
    insert into public.impact_passport_achievements (
      submission_id,
      participant_user_id,
      post_id,
      organizer_user_id,
      verified_by
    )
    values (
      p_submission_id,
      v_participant_id,
      v_post_id,
      v_reviewer_id,
      v_reviewer_id
    )
    on conflict (submission_id) do nothing
    returning id into v_achievement_id;

    perform public.create_app_notification(
      v_participant_id,
      'participation_approved',
      'Participation verified',
      'Your participation in "' || coalesce(v_title, 'a volunteer drive') || '" has been verified and added to your Impact Passport.',
      'movement',
      v_post_id
    );
  else
    perform public.create_app_notification(
      v_participant_id,
      'participation_rejected',
      'Participation request reviewed',
      'Your completion request for "' || coalesce(v_title, 'a volunteer drive') || '" was not approved.',
      'movement',
      v_post_id
    );
  end if;

  return p_submission_id;
end;
$$;

revoke all on function public.review_volunteer_participation(uuid, text, text) from public;
grant execute on function public.review_volunteer_participation(uuid, text, text) to authenticated;

notify pgrst, 'reload schema';

commit;
