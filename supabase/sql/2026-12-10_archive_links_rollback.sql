-- 2026-12-10 2026-12-10_archive_links.sql 되돌리기 (운영 ZAVAPASS `aqkukxcjcbfxqfesmuva`)
-- 연동 표 4개·함수·예약을 지움. 연동 기록(코드·상태·로그)은 사라짐
-- 이미 recompute가 열어 준 profiles의 분야·기간은 그대로 남음 (필요하면 관리자 화면에서 손으로 정리)
-- 지우기 전에 백업: select * from public.archive_links order by created_at;  select * from public.archive_link_log order by id;  (결과를 파일로 저장)
-- 서버 함수 archive-link는 표가 없으면 '연동 준비 전' 오류를 돌려주고, 앱은 연동 안내만 안 보임 (가입·로그인은 예전 그대로)
-- is_admin()은 원래 있던 함수라 지우지 않음

begin;
do $$ begin perform cron.unschedule(jobid) from cron.job where jobname = 'archive-link-expire'; exception when others then null; end $$;
drop function if exists public.archive_link_expire_due();
drop function if exists public.archive_link_recompute(uuid);
drop table if exists public.archive_link_nonce;
drop table if exists public.archive_link_log;
drop table if exists public.archive_link_events;
drop table if exists public.archive_links;
drop function if exists public.archive_links_event();
drop function if exists public.archive_links_touch();
drop sequence if exists public.archive_links_seq;
drop function if exists public.zl_today();
commit;

-- 확인: select to_regclass('public.archive_links');  → null
--       select count(*) from cron.job where jobname = 'archive-link-expire';  → 0
