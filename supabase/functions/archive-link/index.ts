// 2026-12-10 소리자바 아카이브 ↔ ZAVAPASS 모의면접 연동 창구 (운영 ZAVAPASS `aqkukxcjcbfxqfesmuva`)
//
//   아카이브 서버(zavapass-link) ──서명(a2z)──▶ 이 함수 ──서명(z2a)──▶ 아카이브 zavapass-hook (상태가 바뀌면 알림)
//   ZAVAPASS 앱(학생·관리자)     ──출입증────▶ 이 함수
//
// 누가 무엇을 (설계 문서 docs/archive-link-2026-12-10.md 2절)
//   아카이브(서명):   upsert · cancel · approve · revoke · reinstate · extend · reissue · status · ping
//   누구나(공개 키):  peek (가입 화면 안내: 가려진 이름·기관·면접일만)
//   로그인한 학생:    claim (코드로 내 계정에 연결 + 동일인 확인) · mine (내 연동)
//   관리자:          admin_list · admin_link · admin_approve · admin_revoke · admin_reinstate · admin_extend
//
// 비밀값·주소는 Secrets에만:
//   supabase secrets set ARCHIVE_LINK_SECRET=<아카이브 ZAVAPASS_LINK_SECRET과 같은 값>
//   supabase secrets set ARCHIVE_HOOK_URL=https://swecejgbnlulcqmfffvv.supabase.co/functions/v1/zavapass-hook
//   supabase functions deploy archive-link --no-verify-jwt   # 공개(peek)·서명 요청도 받아야 해서 출입증 검사는 함수 안에서 함
// 승인하면 그 연동 분야 하나만 열림. 손으로 연 다른 분야는 DB 함수 archive_link_recompute가 그대로 둠
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.118.0";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const SECRET = Deno.env.get("ARCHIVE_LINK_SECRET") ?? "";
const HOOK_URL = Deno.env.get("ARCHIVE_HOOK_URL") || "https://swecejgbnlulcqmfffvv.supabase.co/functions/v1/zavapass-hook";   // 주소는 비밀이 아니라 기본값으로 둠 (시크릿으로 바꿀 수 있음)

const SERVER_ACTIONS = ["upsert", "cancel", "approve", "revoke", "reinstate", "extend", "reissue", "status", "ping"];
const ADMIN_ACTIONS = ["admin_list", "admin_link", "admin_approve", "admin_revoke", "admin_reinstate", "admin_extend"];
const TS_WINDOW = 300;   // 서명 시각은 앞뒤 5분까지만
const CODE_ABC = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";   // 0·O·1·I 뺌

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-zl-ts, x-zl-sig",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
const fail = (code: string, message: string, status = 400) => json({ ok: false, code, message }, status);

/* ---------- 작은 도우미 (시험: scripts/tests/test_archive_link.js가 이 줄들을 그대로 읽어 씀) ---------- */
export function normName(s: unknown): string { return String(s ?? "").normalize("NFC").replace(/\s+/g, "").toLowerCase(); }
export function normPhone(s: unknown): string { let d = String(s ?? "").replace(/\D/g, ""); if (d.startsWith("82") && d.length >= 11) d = "0" + d.slice(2); return d; }
export function normRef(s: unknown): string { return String(s ?? "").replace(/[\s-]/g, "").toUpperCase(); }
export function normCode(s: unknown): string { const t = String(s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^ZP/, ""); return t.length === 8 ? `ZP-${t.slice(0, 4)}-${t.slice(4)}` : ""; }
export function maskName(s: unknown): string { const a = [...String(s ?? "").trim()]; if (a.length <= 1) return a.join(""); if (a.length === 2) return a[0] + "*"; return a[0] + "*".repeat(a.length - 2) + a[a.length - 1]; }
export function isDate(s: unknown): boolean { return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + "T00:00:00Z")); }
export function todayKst(now = Date.now()): string { return new Date(now + 9 * 3600000).toISOString().slice(0, 10); }
export function phoneVariants(d: string): string[] { const v = [d]; if (d.length === 11) v.push(`${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}`); if (d.length === 10) v.push(`${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`); return v; }
/** 동일인 확인: 다른 칸 이름 목록 (빈 목록 = 같은 사람으로 봄). 번호는 학생이 적었을 때만 비교 */
export function matchReasons(link: { name: string; phone: string; ref_no?: string | null }, prof: { name?: string | null; phone?: string | null }, refTyped?: string | null): string[] {
  const r: string[] = [];
  if (!normName(prof.name) || normName(prof.name) !== normName(link.name)) r.push("name");
  if (!normPhone(prof.phone) || normPhone(prof.phone) !== normPhone(link.phone)) r.push("phone");
  if (refTyped && normRef(refTyped) && link.ref_no && normRef(refTyped) !== normRef(link.ref_no)) r.push("ref");
  return r;
}
export function cleanBy(v: unknown): string { return typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f:]/g, " ").trim().slice(0, 30) : ""; }
export function backoffMs(attempts: number): number { return [60, 300, 900, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 24 * 3600][Math.min(attempts, 7)] * 1000; }

async function hmacHex(msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function sameHex(a: string, b: string): boolean { if (a.length !== b.length) return false; let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i); return x === 0; }
function newCode(): string { const b = crypto.getRandomValues(new Uint8Array(8)); const s = [...b].map((x) => CODE_ABC[x % 32]).join(""); return `ZP-${s.slice(0, 4)}-${s.slice(4)}`; }

type Link = Record<string, any>;
function out(l: Link) {
  return { code: l.code, archive_applicant_id: l.archive_applicant_id, status: l.status, user_linked: !!l.user_id, effective_until: l.effective_until,
    base_until: l.base_until, extend_until: l.extend_until, tentative: !!l.tentative, reasons: l.match_reasons || [], seq: l.seq, updated_at: l.updated_at };
}

function db(): SupabaseClient { return createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } }); }
async function log(sb: SupabaseClient, linkId: string | null, actor: string, action: string, ok: boolean, detail?: string) {
  try { await sb.from("archive_link_log").insert({ link_id: linkId, actor, action, ok, detail: detail ? detail.slice(0, 300) : null }); } catch (_) { /* 기록 실패는 넘어감 */ }
}
async function recompute(sb: SupabaseClient, userId: string | null) {
  if (!userId) return null;
  const { data, error } = await sb.rpc("archive_link_recompute", { p_user: userId });
  if (error) throw new Error("권한 다시 계산 실패: " + error.message);
  return data;
}
async function byCode(sb: SupabaseClient, code: string): Promise<Link | null> {
  const c = normCode(code); if (!c) return null;
  const { data, error } = await sb.from("archive_links").select("*").eq("code", c).maybeSingle();
  if (error) throw error; return data;
}
async function reload(sb: SupabaseClient, id: string): Promise<Link> {
  const { data, error } = await sb.from("archive_links").select("*").eq("id", id).single();
  if (error) throw error; return data;
}
async function patch(sb: SupabaseClient, id: string, p: Record<string, unknown>): Promise<Link> {
  const { data, error } = await sb.from("archive_links").update(p).eq("id", id).select("*").single();
  if (error) throw error; return data;
}
/** 같은 아카이브 지원자의 다른 연동 중 계정에 이어진 것 (두 번째 공고는 새 가입 없이 같은 계정으로)
    동일인 확인이 끝난 줄(승인대기·이용중·만료)만 봄 — 확인필요(이름·휴대폰 다름)·회수된 줄의 계정에는 붙이지 않음 */
async function sibling(sb: SupabaseClient, studentId: number | null, userId?: string | null) {
  let q = sb.from("archive_links").select("user_id, approved_at, status").not("user_id", "is", null).in("status", ["pending_approval", "active", "expired"]).order("updated_at", { ascending: false }).limit(20);
  if (userId) q = q.eq("user_id", userId); else if (studentId != null) q = q.eq("archive_student_id", studentId); else return null;
  const { data } = await q;
  const rows = (data || []) as Link[];
  if (!rows.length) return null;
  return { user_id: rows[0].user_id as string, approvedBefore: rows.some((r) => !!r.approved_at) };
}

/* ---------- 아카이브에 알림 보내기 (보관함 → 서명 z2a). 실패하면 다음에 다시 ---------- */
async function flush(sb: SupabaseClient): Promise<number> {
  if (!HOOK_URL || !SECRET) return 0;
  const { data } = await sb.from("archive_link_events").select("id, payload, attempts").is("sent_at", null).lte("next_at", new Date().toISOString()).order("id").limit(50);
  const rows = (data || []) as Link[];
  if (!rows.length) return 0;
  const body = JSON.stringify({ request_id: crypto.randomUUID(), events: rows.map((r) => r.payload) });
  const ts = String(Math.floor(Date.now() / 1000));
  let okSent = false, err = "";
  try {
    const res = await fetch(HOOK_URL, { method: "POST", signal: AbortSignal.timeout(8000),
      headers: { "Content-Type": "application/json", "x-zl-ts": ts, "x-zl-sig": await hmacHex(`z2a.${ts}.${body}`) }, body });
    okSent = res.ok; if (!okSent) err = `HTTP ${res.status} ${(await res.text()).slice(0, 200)}`; else await res.body?.cancel();
  } catch (e) { err = String(e).slice(0, 200); }
  const now = Date.now();
  if (okSent) { await sb.from("archive_link_events").update({ sent_at: new Date(now).toISOString(), last_error: null }).in("id", rows.map((r) => r.id)); return rows.length; }
  for (const r of rows) await sb.from("archive_link_events").update({ attempts: r.attempts + 1, next_at: new Date(now + backoffMs(r.attempts)).toISOString(), last_error: err }).eq("id", r.id);
  return 0;
}

/* ---------- 동작 ---------- */
async function doUpsert(sb: SupabaseClient, b: Link, actor: string) {
  const aid = Number(b.archive_applicant_id);
  if (!Number.isSafeInteger(aid)) return fail("body", "지원 기록 번호가 없어요.");
  const name = String(b.name ?? "").trim().slice(0, 40), phone = normPhone(b.phone);
  if (!name) return fail("field", "이름이 비어 있어요.");
  if (!/^\d{9,11}$/.test(phone)) return fail("field", "휴대폰 번호가 올바르지 않아요.");
  if (!isDate(b.base_until)) return fail("field", "만료일이 올바르지 않아요.");
  if (b.interview_date != null && b.interview_date !== "" && !isDate(b.interview_date)) return fail("field", "면접일이 올바르지 않아요.");
  const version = Math.max(1, Number(b.version) || 1);
  const row: Link = {
    archive_applicant_id: aid, archive_student_id: b.archive_student_id ?? null, archive_job_id: b.archive_job_id ?? null,
    name, phone, ref_kind: b.ref_kind === "iv_wait" ? "iv_wait" : b.ref_kind === "doc_pass" ? "doc_pass" : null,
    ref_no: b.ref_no ? String(b.ref_no).slice(0, 30) : null, field_id: b.field_id ? String(b.field_id).slice(0, 40) : null,
    org_name: b.org_name ? String(b.org_name).slice(0, 80) : null, job_name: b.job_name ? String(b.job_name).slice(0, 120) : null,
    interview_date: b.interview_date || null, base_until: b.base_until, tentative: !!b.tentative, version,
  };
  const today = todayKst();
  const { data: cur, error: ce } = await sb.from("archive_links").select("*").eq("archive_applicant_id", aid).maybeSingle();
  if (ce) throw ce;
  if (cur) {
    if (version <= cur.version) return json({ ok: true, stale: true, link: out(cur) });   // 늦게 온 옛 요청: 무시
    const p: Link = { ...row };
    if (cur.status === "cancelled") p.status = cur.user_id ? "pending_approval" : "waiting_signup";   // 취소했다가 다시 지정
    const eff = cur.extend_until || row.base_until;
    if (cur.status === "expired" && cur.approved_at && eff >= today) p.status = "active";            // 면접일이 늦춰져 다시 기한 안
    const l = await patch(sb, cur.id, p);
    await recompute(sb, l.user_id);
    await log(sb, l.id, actor, "upsert", true, `${l.code} v${version} ${cur.status}→${l.status}`);
    return json({ ok: true, link: out(await reload(sb, l.id)) });
  }
  const sib = await sibling(sb, row.archive_student_id);
  for (let i = 0; i < 5; i++) {
    const ins: Link = { ...row, code: newCode(), status: "waiting_signup" };
    if (sib) { ins.user_id = sib.user_id; ins.status = "pending_approval"; }   // 같은 사람 두 번째 공고: 같은 계정에 붙이되 승인은 따로
    const { data, error } = await sb.from("archive_links").insert(ins).select("*").single();
    if (!error) {
      await recompute(sb, data.user_id);
      await log(sb, data.id, actor, "create", true, `${data.code} ${data.status}${sib ? " (같은 사람 계정에 바로 연결)" : ""}`);
      return json({ ok: true, link: out(await reload(sb, data.id)) });
    }
    if (error.code !== "23505") throw error;
    if (/archive_applicant_id/.test(error.message || "")) return doUpsert(sb, b, actor);   // 같은 요청이 동시에 와서 먼저 만들어짐 → 고치기로
  }
  return fail("code", "코드를 만들지 못했어요. 다시 해 주세요.", 500);
}

async function needLink(sb: SupabaseClient, b: Link): Promise<Link | Response> {
  let l: Link | null = null;
  if (b.code) l = await byCode(sb, b.code);
  else if (b.archive_applicant_id != null) { const { data } = await sb.from("archive_links").select("*").eq("archive_applicant_id", Number(b.archive_applicant_id)).maybeSingle(); l = data; }
  return l || fail("not_found", "연동 정보를 찾지 못했어요. 아카이브에서 다시 보내 주세요.", 404);
}

async function doApprove(sb: SupabaseClient, b: Link, actor: string) {
  const l = await needLink(sb, b); if (l instanceof Response) return l;
  if (l.status === "active") return json({ ok: true, link: out(l) });
  if (!l.user_id) return fail("not_signed_up", "아직 ZAVAPASS에 가입하지 않았어요. 가입한 뒤 승인할 수 있어요.", 409);
  if (!l.field_id) return fail("no_field", "열어 줄 분야가 정해지지 않았어요. 아카이브에서 분야를 고른 뒤 다시 보내 주세요.", 409);   // 분야 없이 승인하면 기간만 생기고 아무 연습도 안 열림
  if (["cancelled"].includes(l.status)) return fail("closed", "취소된 연동이에요. 아카이브에서 다시 지정해 주세요.", 409);
  if (l.effective_until < todayKst()) return fail("past_until", `만료일(${l.effective_until})이 지났어요. 먼저 연장해 주세요.`, 409);
  const n = await patch(sb, l.id, { status: "active", approved_at: new Date().toISOString(), approved_by: actor, match_reasons: [], revoked_at: null, revoke_reason: null });
  await recompute(sb, n.user_id);
  await log(sb, n.id, actor, "approve", true, `${n.code} ${l.status}→active`);
  return json({ ok: true, link: out(await reload(sb, n.id)) });
}
async function doRevoke(sb: SupabaseClient, b: Link, actor: string) {
  const l = await needLink(sb, b); if (l instanceof Response) return l;
  if (l.status === "revoked") return json({ ok: true, link: out(l) });
  if (l.status === "cancelled") return fail("closed", "이미 취소된 연동이에요.", 409);
  const n = await patch(sb, l.id, { status: "revoked", revoked_at: new Date().toISOString(), revoke_reason: b.reason ? String(b.reason).slice(0, 200) : null });
  await recompute(sb, n.user_id);
  await log(sb, n.id, actor, "revoke", true, `${n.code} ${l.status}→revoked${b.reason ? " · " + String(b.reason).slice(0, 80) : ""}`);
  return json({ ok: true, link: out(await reload(sb, n.id)) });
}
async function doReinstate(sb: SupabaseClient, b: Link, actor: string) {
  const l = await needLink(sb, b); if (l instanceof Response) return l;
  if (l.status !== "revoked") return json({ ok: true, link: out(l) });
  const status = l.approved_at ? (l.effective_until >= todayKst() ? "active" : "expired") : (l.user_id ? "pending_approval" : "waiting_signup");
  const n = await patch(sb, l.id, { status, revoked_at: null, revoke_reason: null });
  await recompute(sb, n.user_id);
  await log(sb, n.id, actor, "reinstate", true, `${n.code} revoked→${status}`);
  return json({ ok: true, link: out(await reload(sb, n.id)) });
}
async function doExtend(sb: SupabaseClient, b: Link, actor: string) {
  const l = await needLink(sb, b); if (l instanceof Response) return l;
  const until = b.until === null || b.until === "" ? null : b.until;
  if (until !== null && !isDate(until)) return fail("field", "연장할 날짜가 올바르지 않아요.");
  if (until && until > "2100-01-01") return fail("field", "연장할 날짜가 너무 멀어요.");
  let n = await patch(sb, l.id, { extend_until: until });
  if (n.status === "expired" && n.approved_at && n.effective_until >= todayKst()) n = await patch(sb, n.id, { status: "active" });
  if (n.status === "active" && n.effective_until < todayKst()) n = await patch(sb, n.id, { status: "expired" });
  await recompute(sb, n.user_id);
  await log(sb, n.id, actor, "extend", true, `${n.code} → ${until ?? "기준으로 되돌림"} (${n.effective_until})`);
  return json({ ok: true, link: out(await reload(sb, n.id)) });
}
async function doCancel(sb: SupabaseClient, b: Link, actor: string) {
  const l = await needLink(sb, b); if (l instanceof Response) return l;
  if (l.status === "cancelled") return json({ ok: true, link: out(l) });
  const n = await patch(sb, l.id, { status: "cancelled" });
  await recompute(sb, n.user_id);
  await log(sb, n.id, actor, "cancel", true, `${n.code} ${l.status}→cancelled`);
  return json({ ok: true, link: out(await reload(sb, n.id)) });
}
async function doReissue(sb: SupabaseClient, b: Link, actor: string) {
  const l = await needLink(sb, b); if (l instanceof Response) return l;
  if (l.user_id) return fail("already_linked", "이미 계정과 연결된 연동이라 코드를 바꿀 수 없어요. 연결이 잘못됐다면 회수한 뒤 다시 지정해 주세요.", 409);
  for (let i = 0; i < 5; i++) {
    const { data, error } = await sb.from("archive_links").update({ code: newCode(), status: "waiting_signup" }).eq("id", l.id).select("*").single();
    if (!error) { await log(sb, l.id, actor, "reissue", true, `${l.code}→${data.code}`); return json({ ok: true, link: out(data) }); }
    if (error.code !== "23505") throw error;
  }
  return fail("code", "새 코드를 만들지 못했어요. 다시 해 주세요.", 500);
}
async function doStatus(sb: SupabaseClient, b: Link) {
  const codes = (Array.isArray(b.codes) ? b.codes : []).map(normCode).filter(Boolean).slice(0, 200);
  if (!codes.length) return json({ ok: true, links: [] });
  const { data, error } = await sb.from("archive_links").select("*").in("code", codes);
  if (error) throw error;
  return json({ ok: true, today: todayKst(), links: (data || []).map(out) });
}

async function doPeek(sb: SupabaseClient, b: Link) {
  const l = await byCode(sb, b.code);
  if (!l || l.status === "cancelled") return fail("code_invalid", "안내 링크의 코드를 찾지 못했어요. 받은 링크를 그대로 눌렀는지 확인해 주세요.", 404);
  return json({ ok: true, peek: { masked_name: maskName(l.name), org_name: l.org_name, job_name: l.job_name, interview_date: l.interview_date,
    until: l.effective_until, tentative: !!l.tentative, needs_ref: !!l.ref_no, ref_kind: l.ref_kind, open: ["waiting_signup", "pending_approval", "needs_review", "active"].includes(l.status) } });
}

async function doClaim(sb: SupabaseClient, b: Link, uid: string) {
  const actor = "student:" + uid;
  const since = new Date(Date.now() - 3600000).toISOString();
  const { count } = await sb.from("archive_link_log").select("id", { count: "exact", head: true }).eq("actor", actor).eq("action", "claim").eq("ok", false).gte("created_at", since);
  if ((count || 0) >= 10) return fail("too_many", "확인을 너무 여러 번 실패했어요. 1시간 뒤에 다시 해 주세요.", 429);
  const l = await byCode(sb, b.code);
  if (!l) { await log(sb, null, actor, "claim", false, "code_invalid"); return fail("code_invalid", "안내 링크의 코드를 찾지 못했어요. 받은 링크를 그대로 눌렀는지 확인해 주세요.", 404); }
  if (l.user_id === uid) return json({ ok: true, link: out(l), already: true });
  if (l.user_id) { await log(sb, l.id, actor, "claim", false, "code_used"); return fail("code_used", "이미 다른 계정에 연결된 링크예요. 담당자에게 알려 주세요.", 409); }
  if (["cancelled", "revoked", "expired"].includes(l.status)) { await log(sb, l.id, actor, "claim", false, "code_closed " + l.status); return fail("code_closed", "이 링크는 더 쓸 수 없어요. 담당자에게 새 링크를 받아 주세요.", 409); }
  const { data: prof, error: pe } = await sb.from("profiles").select("name, phone, is_admin, is_staff").eq("id", uid).maybeSingle();
  if (pe) throw pe;
  if (!prof) return fail("no_profile", "가입 정보를 아직 찾지 못했어요. 잠시 뒤 다시 해 주세요.", 409);
  if (prof.is_admin || prof.is_staff) return fail("staff_account", "관리자·교직원 계정에는 연결할 수 없어요.", 409);
  const reasons = matchReasons(l as any, prof, b.ref_no);
  const status = reasons.length ? "needs_review" : "pending_approval";
  const p: Link = { user_id: uid, match_reasons: reasons, status };
  // 다른 사람이 동시에 같은 코드를 쓰는 것 막기: 아직 비어 있을 때만 씀
  const { data: upd, error: ue } = await sb.from("archive_links").update(p).eq("id", l.id).is("user_id", null).select("*").maybeSingle();
  if (ue) throw ue;
  if (!upd) return fail("code_used", "이미 다른 계정에 연결된 링크예요. 담당자에게 알려 주세요.", 409);
  await recompute(sb, uid);
  await log(sb, l.id, actor, "claim", true, `${l.code} → ${status}${reasons.length ? " (다름: " + reasons.join(",") + ")" : ""}`);
  return json({ ok: true, link: out(await reload(sb, l.id)) });
}
async function doMine(sb: SupabaseClient, uid: string) {
  const { data, error } = await sb.from("archive_links").select("*").eq("user_id", uid).order("created_at", { ascending: false }).limit(20);
  if (error) throw error;
  return json({ ok: true, today: todayKst(), links: (data || []).map((l: Link) => ({ ...out(l), org_name: l.org_name, job_name: l.job_name, interview_date: l.interview_date, field_id: l.field_id })) });
}

async function doAdminList(sb: SupabaseClient) {
  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  const { data, error } = await sb.from("archive_links").select("*")
    .or(`status.in.(needs_review,pending_approval,waiting_signup),updated_at.gte."${since}"`).order("updated_at", { ascending: false }).limit(500);
  if (error) throw error;
  const links = (data || []) as Link[];
  const uids = [...new Set(links.map((l) => l.user_id).filter(Boolean))];
  const profs: Record<string, Link> = {};
  if (uids.length) { const { data: ps } = await sb.from("profiles").select("id, name, phone, created_at, allowed_fields, access_until").in("id", uids); (ps || []).forEach((p: Link) => profs[p.id] = p); }
  // 코드 없이 가입한 사람: 연동대기 줄과 휴대폰이 같은 학생 계정 (자동으로 붙이지 않고 관리자에게 보여 주기만)
  const wait = links.filter((l) => l.status === "waiting_signup");
  const cand: Record<string, Link[]> = {};
  if (wait.length) {
    const vs = [...new Set(wait.flatMap((l) => phoneVariants(l.phone)))].slice(0, 400);
    const { data: ps } = await sb.from("profiles").select("id, name, phone, created_at, is_admin, is_staff").in("phone", vs);
    const taken = new Set(uids);
    (ps || []).filter((p: Link) => !p.is_admin && !p.is_staff).forEach((p: Link) => {
      wait.filter((l) => normPhone(p.phone) === l.phone).forEach((l) => { (cand[l.code] = cand[l.code] || []).push({ id: p.id, name: p.name, phone: p.phone, created_at: p.created_at, linked_elsewhere: taken.has(p.id) }); });
    });
  }
  const { count: dead } = await sb.from("archive_link_events").select("id", { count: "exact", head: true }).is("sent_at", null).gte("attempts", 8);
  return json({ ok: true, today: todayKst(), dead_events: dead || 0, links: links.map((l) => ({ ...out(l), name: l.name, phone: l.phone, ref_kind: l.ref_kind, ref_no: l.ref_no,
    org_name: l.org_name, job_name: l.job_name, interview_date: l.interview_date, field_id: l.field_id, approved_at: l.approved_at, approved_by: l.approved_by,
    revoked_at: l.revoked_at, revoke_reason: l.revoke_reason, account: l.user_id ? profs[l.user_id] || { id: l.user_id } : null, candidates: cand[l.code] || [] })) });
}
async function doAdminLink(sb: SupabaseClient, b: Link, actor: string) {
  const l = await needLink(sb, b); if (l instanceof Response) return l;
  if (l.user_id) return fail("already_linked", "이미 다른 계정과 연결돼 있어요.", 409);
  if (["cancelled", "revoked", "expired"].includes(l.status)) return fail("closed", "끝난 연동이라 연결할 수 없어요.", 409);
  const { data: prof } = await sb.from("profiles").select("id, name, phone, is_admin, is_staff").eq("id", String(b.user_id || "")).maybeSingle();
  if (!prof || prof.is_admin || prof.is_staff) return fail("no_profile", "연결할 학생 계정을 찾지 못했어요.", 404);
  const reasons = matchReasons(l as any, prof);
  const { data: n, error } = await sb.from("archive_links").update({ user_id: prof.id, status: "pending_approval", match_reasons: reasons }).eq("id", l.id).is("user_id", null).select("*").maybeSingle();
  if (error) throw error;
  if (!n) return fail("already_linked", "그사이 다른 계정과 연결됐어요. 목록을 새로 고쳐 주세요.", 409);
  await recompute(sb, prof.id);
  await log(sb, l.id, actor, "admin_link", true, `${l.code} → 계정 연결${reasons.length ? " (다름: " + reasons.join(",") + ")" : ""}`);
  if (b.approve) return doApprove(sb, { code: l.code }, actor);
  return json({ ok: true, link: out(await reload(sb, l.id)) });
}

/* ---------- 받기 ---------- */
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return fail("method", "POST만 받아요", 405);
  if (!SUPABASE_URL || !SERVICE_KEY) return fail("config", "서버 설정이 비어 있어요.", 500);
  const raw = await req.text();
  if (raw.length > 64 * 1024) return fail("body", "요청이 너무 커요.", 413);
  let b: Link;
  try { b = JSON.parse(raw); } catch { return fail("body", "요청 형식이 잘못됐어요."); }
  const action = String(b?.action || "");
  const sb = db();
  try {
    const { error: te } = await sb.from("archive_links").select("id", { head: true, count: "exact" }).limit(1);
    if (te) return fail("not_ready", "연동 준비 전이에요 (2026-12-10_archive_links.sql 실행 전).", 503);

    /* 1) 아카이브 서버 (서명) */
    const sig = req.headers.get("x-zl-sig");
    if (sig !== null) {
      if (!SECRET) return fail("config", "ARCHIVE_LINK_SECRET이 비어 있어요.", 500);
      const ts = Number(req.headers.get("x-zl-ts") || 0);
      if (!ts || Math.abs(Date.now() / 1000 - ts) > TS_WINDOW) return fail("ts", "요청 시각이 맞지 않아요 (서버 시계 확인).", 401);
      if (!sameHex(sig, await hmacHex(`a2z.${ts}.${raw}`))) return fail("sig", "서명이 맞지 않아요 (비밀값 확인).", 401);
      if (!SERVER_ACTIONS.includes(action)) return fail("action", "모르는 요청이에요: " + action);
      const rid = typeof b.request_id === "string" ? b.request_id.slice(0, 80) : "";
      if (action !== "ping" && action !== "status") {
        if (!rid) return fail("body", "request_id가 없어요.");
        const { data: seen } = await sb.from("archive_link_nonce").select("response").eq("id", rid).maybeSingle();
        if (seen?.response) return json({ ...seen.response, replay: true });
      }
      let res: Response;
      const by = cleanBy(b.by), actor = "archive" + (by ? ":" + by : "");   // 2026-12-10 아카이브 직원별 계정: 누른 직원 이름
      if (action === "ping") res = json({ ok: true, today: todayKst(), hook: !!HOOK_URL });
      else if (action === "upsert") res = await doUpsert(sb, b, actor);
      else if (action === "cancel") res = await doCancel(sb, b, actor);
      else if (action === "approve") res = await doApprove(sb, b, actor);
      else if (action === "revoke") res = await doRevoke(sb, b, actor);
      else if (action === "reinstate") res = await doReinstate(sb, b, actor);
      else if (action === "extend") res = await doExtend(sb, b, actor);
      else if (action === "reissue") res = await doReissue(sb, b, actor);
      else res = await doStatus(sb, b);
      if (rid && action !== "ping" && action !== "status" && res.status < 500) {
        try { const copy = await res.clone().json(); await sb.from("archive_link_nonce").upsert({ id: rid, response: copy }); } catch (_) { /* 기록 실패는 넘어감 */ }
      }
      try { await flush(sb); } catch (_) { /* 알림은 다음에 */ }
      return res;
    }

    /* 2) 누구나: 가입 화면 안내 */
    if (action === "peek") return await doPeek(sb, b);

    /* 3) 로그인한 사람 */
    const auth = req.headers.get("Authorization") || "";
    const token = auth.replace(/^Bearer\s+/i, "");
    if (!token || token === ANON_KEY) return fail("login", "로그인이 필요해요. 다시 로그인해 주세요.", 401);
    const us = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
    const { data: u, error: ue } = await us.auth.getUser(token);
    if (ue || !u?.user) return fail("login", "로그인이 끊겼어요. 다시 로그인해 주세요.", 401);
    const uid = u.user.id;
    let res: Response;
    if (action === "claim") res = await doClaim(sb, b, uid);
    else if (action === "mine") return await doMine(sb, uid);
    else if (ADMIN_ACTIONS.includes(action)) {
      const { data: me } = await sb.from("profiles").select("is_admin").eq("id", uid).maybeSingle();
      if (!me?.is_admin) return fail("forbidden", "관리자만 할 수 있어요.", 403);
      const actor = "admin:" + uid;
      if (action === "admin_list") { try { await flush(sb); } catch (_) {} return await doAdminList(sb); }
      if (action === "admin_link") res = await doAdminLink(sb, b, actor);
      else if (action === "admin_approve") res = await doApprove(sb, b, actor);
      else if (action === "admin_revoke") res = await doRevoke(sb, b, actor);
      else if (action === "admin_reinstate") res = await doReinstate(sb, b, actor);
      else res = await doExtend(sb, b, actor);
    } else return fail("action", "모르는 요청이에요: " + action);
    try { await flush(sb); } catch (_) { /* 알림은 다음에 */ }
    return res;
  } catch (e) {
    console.error("[archive-link]", action, e);
    try { await log(sb, null, "system", action || "?", false, String((e as Error)?.message || e)); } catch (_) {}
    return fail("server", "잠시 문제가 생겼어요. 잠시 뒤 다시 해 주세요.", 500);
  }
});
