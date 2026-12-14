-- 2026-12-10 소리자바 아카이브 ↔ ZAVAPASS 모의면접 연동 (운영 ZAVAPASS `aqkukxcjcbfxqfesmuva`)
-- 왜: 아카이브에서 서류합격자를 '모의면접 대상'으로 지정하면, 승인할 때 그 공고 분야 하나만 면접일까지 열고, 면접일이 지나면 저절로 닫으려고.
--     지금은 학생이 합격 캡처를 올리고(approval_requests) 관리자가 손으로 분야·기간을 넣음 → 그 손일을 줄임
--     설계 문서: docs/archive-link-2026-12-10.md
-- 무엇:
--   표 4개  archive_links(연동 한 줄 = 아카이브 지원 기록 하나) · archive_link_events(아카이브에 알릴 일 보관함)
--           archive_link_log(누가·무엇을·결과) · archive_link_nonce(같은 요청 두 번 처리 막기)
--   함수    zl_today()(한국 날짜) · archive_link_recompute(계정)(연동으로 분야·기간 맞추기)
--           archive_link_expire_due()(기한 지난 연동 만료 + 맞추기 + 오래된 기록 정리) · 트리거 함수 2개
--   예약 1개 archive-link-expire (매시 정각, 한국 00:00 = UTC 15:00 포함). pg_cron이 없으면 예약만 건너뜀
-- 권한 규칙 (2026-12-10 결정): 승인하면 그 공고 분야 하나만 열고 기간 = 면접일. 관리자가 ZAVAPASS에서 손으로 열어 둔
--   다른 분야는 건드리지 않음(여러 공고에 붙은 사람은 관리자가 손으로 하나 더 엶). 승인 전(가입·승인대기)에는 계정을 건드리지 않음
-- 권한: 학생은 '내 연동'만 읽기, 관리자는 연동·기록 읽기. 쓰기는 서버 함수(archive-link, service_role)와 위 DB 함수만
-- 한 묶음(begin~commit)이라 하나라도 실패하면 아무것도 안 바뀜
-- 되돌리기: 2026-12-10_archive_links_rollback.sql (연동 기록이 사라짐. 이미 열어 준 profiles 분야·기간은 그대로 남음)
-- 시험: tests/2026-12-10_archive_links_test.sql — 시험 줄을 만들어 확인한 뒤 그 자리에서 취소(남는 것 없음)

begin;

-- 관리자 확인 함수가 없을 때만 만듦 (운영에 이미 있으면 그대로)
do $$
begin
  if to_regprocedure('public.is_admin()') is null then
    execute $f$create function public.is_admin() returns boolean language sql stable security definer set search_path = public as
      'select coalesce((select is_admin from public.profiles where id = auth.uid()), false)'$f$;
    execute 'revoke all on function public.is_admin() from public';
    execute 'grant execute on function public.is_admin() to authenticated';
  end if;
end $$;

-- 한국 날짜 (서버 시계 기준). 앱·서버 함수의 todayKst와 같은 뜻
create or replace function public.zl_today() returns date
language sql stable set search_path = public as $$
  select (now() at time zone 'Asia/Seoul')::date
$$;

create sequence if not exists public.archive_links_seq;

create table if not exists public.archive_links (
  id                   uuid primary key default gen_random_uuid(),
  code                 text not null unique check (code ~ '^ZP-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$'),
  archive_applicant_id bigint not null unique,
  archive_student_id   bigint,
  archive_job_id       bigint,
  name                 text not null check (char_length(name) between 1 and 40),
  phone                text not null check (phone ~ '^[0-9]{9,11}$'),
  ref_kind             text check (ref_kind in ('doc_pass','iv_wait')),
  ref_no               text check (ref_no is null or char_length(ref_no) <= 30),
  field_id             text check (field_id is null or char_length(field_id) <= 40),
  org_name             text check (org_name is null or char_length(org_name) <= 80),
  job_name             text check (job_name is null or char_length(job_name) <= 120),
  interview_date       date,
  base_until           date not null,
  tentative            boolean not null default false,
  extend_until         date,
  effective_until      date generated always as (coalesce(extend_until, base_until)) stored,
  user_id              uuid references auth.users(id) on delete set null,
  status               text not null default 'waiting_signup'
                       check (status in ('waiting_signup','needs_review','pending_approval','active','expired','revoked','cancelled')),
  match_reasons        text[] not null default '{}',
  approved_at          timestamptz,
  approved_by          text,
  revoked_at           timestamptz,
  revoke_reason        text check (revoke_reason is null or char_length(revoke_reason) <= 200),
  version              int not null default 1,
  seq                  bigint not null default nextval('public.archive_links_seq'),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create index if not exists archive_links_user_idx on public.archive_links (user_id);
create index if not exists archive_links_student_idx on public.archive_links (archive_student_id);
create index if not exists archive_links_status_idx on public.archive_links (status, effective_until);
create index if not exists archive_links_phone_idx on public.archive_links (phone) where status = 'waiting_signup';

create table if not exists public.archive_link_events (
  id         bigint generated always as identity primary key,
  link_id    uuid,
  payload    jsonb not null,
  attempts   int not null default 0,
  next_at    timestamptz not null default now(),
  sent_at    timestamptz,
  last_error text,
  created_at timestamptz not null default now()
);
create index if not exists archive_link_events_due_idx on public.archive_link_events (next_at) where sent_at is null;

create table if not exists public.archive_link_log (
  id         bigint generated always as identity primary key,
  link_id    uuid,
  actor      text not null,          -- 'archive' · 'admin:<id>' · 'student:<id>' · 'system'
  action     text not null,
  ok         boolean not null,
  detail     text,                   -- 이름·휴대폰은 적지 않음 (코드·이유·상태만)
  created_at timestamptz not null default now()
);
create index if not exists archive_link_log_link_idx on public.archive_link_log (link_id, created_at desc);

create table if not exists public.archive_link_nonce (
  id       text primary key,
  response jsonb,
  at       timestamptz not null default now()
);

alter table public.archive_links enable row level security;
alter table public.archive_link_events enable row level security;
alter table public.archive_link_log enable row level security;
alter table public.archive_link_nonce enable row level security;

drop policy if exists "archive_links: 본인·관리자 읽기" on public.archive_links;
create policy "archive_links: 본인·관리자 읽기" on public.archive_links for select to authenticated
  using (user_id = (select auth.uid()) or (select public.is_admin()));
drop policy if exists "archive_link_log: 관리자 읽기" on public.archive_link_log;
create policy "archive_link_log: 관리자 읽기" on public.archive_link_log for select to authenticated
  using ((select public.is_admin()));
-- events·nonce는 정책 없음 = 서버 함수(service_role)만

-- 줄이 실제로 바뀔 때만 seq·updated_at을 올림 (아카이브는 더 큰 seq만 반영)
create or replace function public.archive_links_touch() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'UPDATE' then
    -- BEFORE 트리거에서는 계산 칸(effective_until)이 아직 비어 있어 줄 통째로 비교하지 않고 칸을 적어 비교
    if (new.code, new.status, new.user_id, new.base_until, new.extend_until, new.tentative, new.match_reasons, new.field_id,
        new.name, new.phone, new.ref_kind, new.ref_no, new.org_name, new.job_name, new.interview_date,
        new.archive_student_id, new.archive_job_id, new.approved_at, new.approved_by, new.revoked_at, new.revoke_reason, new.version)
       is not distinct from
       (old.code, old.status, old.user_id, old.base_until, old.extend_until, old.tentative, old.match_reasons, old.field_id,
        old.name, old.phone, old.ref_kind, old.ref_no, old.org_name, old.job_name, old.interview_date,
        old.archive_student_id, old.archive_job_id, old.approved_at, old.approved_by, old.revoked_at, old.revoke_reason, old.version) then
      return new;
    end if;
    new.seq := nextval('public.archive_links_seq');
    new.updated_at := now();
  end if;
  return new;
end $$;
revoke all on function public.archive_links_touch() from public, anon, authenticated;
drop trigger if exists archive_links_touch on public.archive_links;
create trigger archive_links_touch before update on public.archive_links
  for each row execute function public.archive_links_touch();

-- 아카이브에 알릴 일을 보관함에 넣음 (상태·기한·연결·코드·이유가 바뀔 때). 보내기는 서버 함수가 함
create or replace function public.archive_links_event() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'UPDATE' and (new.status, new.effective_until, new.user_id is not null, new.code, new.match_reasons, new.tentative)
     is not distinct from (old.status, old.effective_until, old.user_id is not null, old.code, old.match_reasons, old.tentative) then
    return null;
  end if;
  insert into public.archive_link_events (link_id, payload) values (new.id, jsonb_build_object(
    'code', new.code, 'archive_applicant_id', new.archive_applicant_id, 'status', new.status,
    'user_linked', new.user_id is not null, 'effective_until', new.effective_until, 'tentative', new.tentative,
    'reasons', to_jsonb(new.match_reasons), 'seq', new.seq, 'at', now()));
  return null;
end $$;
revoke all on function public.archive_links_event() from public, anon, authenticated;
drop trigger if exists archive_links_event on public.archive_links;
create trigger archive_links_event after insert or update on public.archive_links
  for each row execute function public.archive_links_event();

-- 한 계정의 분야·기간을 연동 줄에 맞춤 (2026-12-10 결정: 연동이 연 분야만 다루고, 손으로 연 분야는 그대로)
--   승인된 적 있는 연동이 없음(가입·승인대기·확인필요만) → 아무것도 안 바꿈
--   이용중(기한 안) 연동 있음 → 그 분야를 더하고, 이용중이 아닌 연동의 분야는 뺌(다른 이용중 연동과 같은 분야면 둠)
--                                기간: 손으로 연 분야가 없으면 이용중 연동의 가장 늦은 만료일(연장·단축 그대로),
--                                      손으로 연 분야가 있으면 지금 기간과 그 날 중 늦은 날
--   이용중 연동 없음(만료·회수·취소) → 연동 분야를 뺌. 남은 분야가 없으면 기간 = 지금 기간과 어제 중 이른 날('기간 종료' 화면),
--                                      손으로 연 분야가 남아 있으면 기간은 그대로
-- 관리자·교직원 계정은 건드리지 않음
create or replace function public.archive_link_recompute(p_user uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare t date := public.zl_today(); cur record; act_f text[]; act_u date; off_f text[]; keep text[]; nf text[]; nu date; manual boolean;
begin
  if p_user is null or not exists (select 1 from public.archive_links where user_id = p_user and approved_at is not null) then
    return jsonb_build_object('managed', false);
  end if;
  select * into cur from public.profiles where id = p_user;
  if not found or cur.is_admin or coalesce((to_jsonb(cur)->>'is_staff')::boolean, false) then
    return jsonb_build_object('managed', false, 'reason', 'staff');
  end if;
  select coalesce(array_agg(distinct field_id) filter (where field_id is not null), '{}'), max(effective_until)
    into act_f, act_u
    from public.archive_links where user_id = p_user and status = 'active' and effective_until >= t;
  select coalesce(array_agg(distinct field_id) filter (where field_id is not null and not (field_id = any(act_f))), '{}')
    into off_f
    from public.archive_links where user_id = p_user and approved_at is not null and not (status = 'active' and effective_until >= t);
  keep := array(select f from unnest(coalesce(cur.allowed_fields, '{}')) f where not (f = any(off_f)) and not (f = any(act_f)));   -- 손으로 연 분야
  manual := cardinality(keep) > 0;
  nf := array(select distinct f from unnest(keep || act_f) f where f is not null order by f);
  if act_u is not null then
    nu := case when manual and cur.access_until is not null then greatest(cur.access_until, act_u) when manual then null else act_u end;
  elsif manual then
    nu := cur.access_until;
  else
    nu := least(coalesce(cur.access_until, t - 1), t - 1);
  end if;
  update public.profiles set allowed_fields = nf, access_until = nu
   where id = p_user and (allowed_fields is distinct from nf or access_until is distinct from nu);
  return jsonb_build_object('managed', true, 'fields', nf, 'until', nu, 'manual', keep);
end $$;
revoke all on function public.archive_link_recompute(uuid) from public, anon, authenticated;
grant execute on function public.archive_link_recompute(uuid) to service_role;

-- 기한 지난 연동을 만료로 + 그 계정 재계산 + 오래된 보관함·중복막기 기록 정리. 매시 정각 예약이 부름(여러 번 불러도 같음)
create or replace function public.archive_link_expire_due() returns int
language plpgsql security definer set search_path = public as $$
declare n int := 0; r record;
begin
  for r in update public.archive_links set status = 'expired'
            where status = 'active' and effective_until < public.zl_today()
           returning id, user_id loop
    n := n + 1;
    insert into public.archive_link_log (link_id, actor, action, ok, detail) values (r.id, 'system', 'expire', true, null);
    if r.user_id is not null then perform public.archive_link_recompute(r.user_id); end if;
  end loop;
  -- 기한이 지났는데 아직 분야가 남은 연동 계정, 최근 2시간 안에 바뀐 연동의 계정도 맞춤
  -- (예약이 빠졌거나 서버 함수가 상태만 바꾸고 재계산 전에 끊겼을 때)
  for r in select distinct l.user_id from public.archive_links l join public.profiles p on p.id = l.user_id
            where (p.access_until is not null and p.access_until < public.zl_today()
                   and coalesce(array_length(p.allowed_fields, 1), 0) > 0)
               or l.updated_at > now() - interval '2 hours' loop
    perform public.archive_link_recompute(r.user_id);
  end loop;
  delete from public.archive_link_nonce where at < now() - interval '2 days';
  delete from public.archive_link_events where sent_at is not null and sent_at < now() - interval '30 days';
  delete from public.archive_link_log where created_at < now() - interval '400 days';
  return n;
end $$;
revoke all on function public.archive_link_expire_due() from public, anon, authenticated;
grant execute on function public.archive_link_expire_due() to service_role;

do $$
begin
  begin
    create extension if not exists pg_cron;
  exception when others then
    raise notice 'pg_cron을 켤 수 없어 예약은 건너뜀 (Database > Extensions에서 pg_cron을 켠 뒤 이 묶음만 다시 실행): %', sqlerrm;
    return;
  end;
  perform cron.unschedule(jobid) from cron.job where jobname = 'archive-link-expire';
  perform cron.schedule('archive-link-expire', '0 * * * *', 'select public.archive_link_expire_due()');
end $$;

commit;

-- 확인:
--   select to_regclass('public.archive_links'), to_regclass('public.archive_link_events');
--   select jobname, schedule from cron.job where jobname = 'archive-link-expire';   → '0 * * * *'
--   select public.zl_today();                                                      → 오늘 한국 날짜
