-- 아카이브 연동 시험 (운영 ZAVAPASS · 2026-12-10_archive_links.sql을 실행한 뒤 · 아무것도 남기지 않음)
-- 무엇: 학생 2명·관리자 1명을 골라, 시험하는 동안만 연동 줄을 만들고
--   ① 학생은 내 연동만 읽고, 남의 것·기록·보관함은 못 읽으며, 어떤 표에도 직접 못 씀
--   ② 로그인 안 한 사람은 아무것도 못 읽음, recompute·expire를 직접 못 부름
--   ③ 맞추기: 승인 전에는 계정을 안 건드림 / 승인 → 그 분야 하나·면접일 / 손으로 연 분야는 그대로 / 회수 → 그 분야만 뺌 / 연장·단축
--   ④ expire_due: 기한 지난 이용중 → 만료 + 분야 비움 · 보관함에 알릴 일이 쌓임 · seq가 올라감
-- 남는 것 없음: 한 안쪽 묶음에서 하고 끝에 일부러 실패시켜 그 자리에서 취소함. 표는 만들지 않음(SQL Editor가 끝에 문장을 덧붙이는 문제)
-- 결과: result 칸이 'OK · …'면 모두 기대대로, 'X · …'면 다른 곳이 적혀 있음. detail 칸에 모든 확인이 있음

create or replace function pg_temp.zv_as(u uuid, q text) returns text language plpgsql as $f$
declare n bigint; r text;
begin
  perform set_config('request.jwt.claims', case when u is null then '' else json_build_object('sub', u, 'role', 'authenticated')::text end, true);
  execute 'set local role ' || case when u is null then 'anon' else 'authenticated' end;
  begin
    if q ilike 'select%' then execute q into n; else execute q; get diagnostics n = row_count; end if;
    r := n::text;
    raise exception using errcode = 'ZVRB1';
  exception when sqlstate 'ZVRB1' then null; when others then r := 'E' || sqlstate;
  end;
  execute 'reset role';
  perform set_config('request.jwt.claims', '', true);
  return r;
end $f$;

create or replace function pg_temp.zl_test() returns text language plpgsql as $f$
declare ad uuid; ids uuid[]; s1 uuid; s2 uuid; l1 uuid; l2 uuid; l3 uuid; t date := public.zl_today();
  chk text[]; c text[]; got text; done text[] := '{}'; bad text[] := '{}'; p record; s0 bigint; ev0 bigint;
begin
  if to_regclass('public.archive_links') is null then return 'X · 2026-12-10_archive_links.sql을 먼저 실행해 주세요 (archive_links 표가 없어요)'; end if;
  select id into ad from public.profiles where is_admin order by created_at limit 1;
  select array_agg(id) into ids from (select id from public.profiles where not is_admin and not coalesce(is_staff, false) order by created_at limit 2) x;
  if ad is null or coalesce(array_length(ids, 1), 0) < 2 then return 'X · 시험 못 함: 관리자 1명·학생 2명 이상이 필요해요'; end if;
  s1 := ids[1]; s2 := ids[2];
  begin
    perform set_config('request.jwt.claims', '', true);
    insert into public.archive_links (code, archive_applicant_id, archive_student_id, archive_job_id, name, phone, field_id, base_until, user_id, status)
      values ('ZP-TEST-AAAA', -9001, -91, -901, '시험A', '01000000001', 'court', t + 5, s1, 'pending_approval') returning id into l1;
    insert into public.archive_links (code, archive_applicant_id, archive_student_id, archive_job_id, name, phone, field_id, base_until, user_id, status)
      values ('ZP-TEST-BBBB', -9002, -91, -902, '시험A', '01000000001', 'assembly', t + 9, s1, 'pending_approval') returning id into l2;
    insert into public.archive_links (code, archive_applicant_id, archive_student_id, name, phone, field_id, base_until, user_id, status)
      values ('ZP-TEST-CCCC', -9003, -92, '시험B', '01000000002', 'court', t + 3, s2, 'active') returning id into l3;

    -- [계정, 무엇, 문장, 기대]
    chk := array[
      ['학생A', '내 연동 읽기', 'select count(*) from public.archive_links where archive_applicant_id in (-9001,-9002,-9003)', '2'],
      ['학생B', '내 연동 읽기', 'select count(*) from public.archive_links where archive_applicant_id in (-9001,-9002,-9003)', '1'],
      ['학생A', '기록 읽기', 'select count(*) from public.archive_link_log', '0'],
      ['학생A', '보관함 읽기', 'select count(*) from public.archive_link_events', '0'],
      ['학생A', '내 연동 직접 승인', format('update public.archive_links set status = ''active'' where id = %L', l1), '0'],
      ['학생A', '연동 직접 만들기', 'insert into public.archive_links (code, archive_applicant_id, name, phone, base_until) values (''ZP-TEST-DDDD'', -9004, ''x'', ''01000000009'', current_date)', 'E42501'],
      ['학생A', '내 연동 지우기', format('delete from public.archive_links where id = %L', l1), '0'],
      ['학생A', '재계산 직접 부르기', format('select count(*) from (select public.archive_link_recompute(%L)) x', s1), 'E42501'],
      ['학생A', '만료 직접 부르기', 'select public.archive_link_expire_due()', 'E42501'],
      ['관리자', '연동 읽기', 'select count(*) from public.archive_links where archive_applicant_id in (-9001,-9002,-9003)', '3'],
      ['관리자', '연동 직접 고치기', format('update public.archive_links set status = ''active'' where id = %L', l1), '0'],
      ['로그인 안 함', '연동 읽기', 'select count(*) from public.archive_links', 'E42501|0'],
      ['로그인 안 함', '한국 날짜', 'select count(*) from (select public.zl_today()) x', '1']];
    for i in 1 .. array_length(chk, 1) loop
      c := chk[i:i][1:4];
      got := pg_temp.zv_as(case c[1][1] when '학생A' then s1 when '학생B' then s2 when '관리자' then ad else null end, c[1][3]);
      done := done || format('%s %s = %s', c[1][1], c[1][2], got);
      if not (got = any(string_to_array(c[1][4], '|'))) then bad := bad || format('%s %s: %s (기대 %s)', c[1][1], c[1][2], got, c[1][4]); end if;
    end loop;

    -- ③ 맞추기 (시험 학생 두 명의 분야·기간을 잠깐 비워 두고 시작 — 끝에 모두 취소됨)
    update public.profiles set allowed_fields = '{}', access_until = null where id in (s1, s2);
    perform public.archive_link_recompute(s1);
    select allowed_fields, access_until into p from public.profiles where id = s1;
    done := done || format('승인 전 → 분야 %s · 기간 %s', p.allowed_fields, p.access_until);
    if coalesce(array_length(p.allowed_fields, 1), 0) <> 0 or p.access_until is not null then bad := bad || '승인 전인데 계정이 바뀜'::text; end if;

    update public.archive_links set status = 'active', approved_at = now() where id = l1;
    perform public.archive_link_recompute(s1);
    select allowed_fields, access_until into p from public.profiles where id = s1;
    done := done || format('법원 공고 승인 → 분야 %s · 기간 %s', p.allowed_fields, p.access_until);
    if p.allowed_fields <> array['court'] or p.access_until <> t + 5 then bad := bad || format('승인: %s %s (기대 {court} %s)', p.allowed_fields, p.access_until, t + 5); end if;

    update public.archive_links set extend_until = t + 20 where id = l1; perform public.archive_link_recompute(s1);
    select access_until into p from public.profiles where id = s1;
    if p.access_until <> t + 20 then bad := bad || format('연장: %s (기대 %s)', p.access_until, t + 20); end if;
    update public.archive_links set extend_until = t + 1 where id = l1; perform public.archive_link_recompute(s1);
    select access_until into p from public.profiles where id = s1;
    done := done || format('연장 %s → 단축 → 기간 %s', t + 20, p.access_until);
    if p.access_until <> t + 1 then bad := bad || format('단축: %s (기대 %s)', p.access_until, t + 1); end if;
    update public.archive_links set extend_until = null where id = l1;

    -- 관리자가 손으로 국회 분야를 하나 더 열고 기간을 늘림 (여러 공고에 붙은 사람)
    update public.profiles set allowed_fields = array['court','assembly'], access_until = t + 12 where id = s1;
    perform public.archive_link_recompute(s1);
    select allowed_fields, access_until into p from public.profiles where id = s1;
    done := done || format('손으로 국회 추가 뒤 맞추기 → 분야 %s · 기간 %s', p.allowed_fields, p.access_until);
    if p.allowed_fields <> array['assembly','court'] or p.access_until <> t + 12 then bad := bad || format('손으로 연 분야: %s %s (기대 {assembly,court} %s)', p.allowed_fields, p.access_until, t + 12); end if;

    update public.archive_links set status = 'revoked', revoked_at = now() where id = l1;
    perform public.archive_link_recompute(s1);
    select allowed_fields, access_until into p from public.profiles where id = s1;
    done := done || format('법원 연동 회수 → 분야 %s · 기간 %s', p.allowed_fields, p.access_until);
    if p.allowed_fields <> array['assembly'] or p.access_until <> t + 12 then bad := bad || format('회수 뒤 손으로 연 분야: %s %s (기대 {assembly} %s)', p.allowed_fields, p.access_until, t + 12); end if;

    update public.profiles set allowed_fields = array['court'], access_until = t + 5 where id = s1;
    perform public.archive_link_recompute(s1);
    select allowed_fields, access_until into p from public.profiles where id = s1;
    done := done || format('손으로 연 분야 없이 회수 → 분야 %s · 기간 %s', p.allowed_fields, p.access_until);
    if coalesce(array_length(p.allowed_fields, 1), 0) <> 0 or p.access_until is null or p.access_until >= t then bad := bad || '회수 뒤에도 열려 있음'::text; end if;

    -- ④ 만료 예약
    update public.archive_links set approved_at = now() where id = l3;
    select seq into s0 from public.archive_links where id = l3;
    select count(*) into ev0 from public.archive_link_events where link_id = l3;
    perform public.archive_link_recompute(s2);
    select allowed_fields into p from public.profiles where id = s2;
    if p.allowed_fields <> array['court'] then bad := bad || format('학생B 이용중: %s (기대 {court})', p.allowed_fields); end if;
    update public.archive_links set base_until = t - 1 where id = l3;
    perform public.archive_link_expire_due();
    select status into got from public.archive_links where id = l3;
    select allowed_fields, access_until into p from public.profiles where id = s2;
    done := done || format('기한 지남 → 상태 %s · 분야 %s · 기간 %s', got, p.allowed_fields, p.access_until);
    if got <> 'expired' or coalesce(array_length(p.allowed_fields, 1), 0) <> 0 or p.access_until >= t then bad := bad || format('만료 예약: %s %s %s', got, p.allowed_fields, p.access_until); end if;
    if (select seq from public.archive_links where id = l3) <= s0 then bad := bad || 'seq가 오르지 않음'::text; end if;
    if (select count(*) from public.archive_link_events where link_id = l3) <= ev0 then bad := bad || '보관함에 알릴 일이 안 쌓임'::text; end if;
    done := done || format('보관함 %s → %s건', ev0, (select count(*) from public.archive_link_events where link_id = l3));

    -- 아무것도 안 바뀐 고치기는 seq를 올리지 않음
    select seq into s0 from public.archive_links where id = l3;
    update public.archive_links set name = name where id = l3;
    if (select seq from public.archive_links where id = l3) <> s0 then bad := bad || '안 바뀐 고치기에 seq가 오름'::text; end if;

    raise exception using errcode = 'ZVRB1';
  exception when sqlstate 'ZVRB1' then null;
  end;
  return case when cardinality(bad) = 0 then format('OK · 확인 %s건 모두 기대대로', cardinality(done)) else format('X · %s건 다름: %s', cardinality(bad), array_to_string(bad, ' / ')) end
    || E'\n' || array_to_string(done, E'\n');
end $f$;

select split_part(r, E'\n', 1) result,
  (select count(*) from public.archive_links where archive_applicant_id < 0) left_test_rows,
  substr(r, strpos(r, E'\n') + 1) detail
from (select pg_temp.zl_test() r) x;
