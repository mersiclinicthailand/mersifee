-- ============================================================================
-- fee_doctor_month_days — จำนวนวันที่แพทย์ขึ้นเวรในเดือน รวมทุกสาขา
--
-- ใช้ตัดสินอัตราขั้นบันไดของแพทย์พาร์ทไทม์ ตามประกาศ HRM-098/2569 ข้อ 4.1
--   ค่าตอบแทน 700 บาท/ชม. · ปฏิบัติงาน ≥ 12 วัน/เดือน → 800 บาท/ชม.
-- นับจากใบเวรจริง (fee.shift) · 1 วันนับครั้งเดียวแม้ขึ้น 2 สาขา
-- ไม่นับเวร ประชุมประจำเดือน / KOL (ไม่ใช่วันออกตรวจ)
--
-- วิธีรัน: Supabase Dashboard → SQL Editor → วางทั้งก้อน → Run (รันซ้ำได้)
-- ============================================================================

create or replace function public.fee_doctor_month_days(p_ym text)
returns jsonb
language plpgsql stable security definer
set search_path to ''
as $fn$
begin
  if fee.me() is null then raise exception 'ต้องเข้าสู่ระบบ'; end if;
  if p_ym !~ '^\d{4}-\d{2}$' then raise exception 'รูปแบบเดือนไม่ถูกต้อง (ต้องเป็น YYYY-MM)'; end if;
  return coalesce((
    select jsonb_object_agg(d.lic, d.n)
    from (
      select s.lic_no lic, count(distinct s.work_date) n
      from fee.shift s
      where to_char(s.work_date, 'YYYY-MM') = p_ym
        and coalesce(s.lic_no, '') <> ''
        and coalesce(s.kind, 'SHIFT') not in ('MEETING', 'KOL')
      group by s.lic_no
    ) d), '{}'::jsonb);
end
$fn$;

revoke all on function public.fee_doctor_month_days(text) from public, anon;
grant execute on function public.fee_doctor_month_days(text) to authenticated;

-- ผลที่ควรเห็น: แพทย์ที่ขึ้นเวร ≥ 12 วันในเดือนล่าสุด
select s.lic_no as "เลข ว.", count(distinct s.work_date) as "วันขึ้นเวร (ทุกสาขา)",
       to_char(s.work_date, 'YYYY-MM') as "เดือน"
from fee.shift s
where s.work_date >= date '2026-09-01' and coalesce(s.kind, 'SHIFT') not in ('MEETING', 'KOL')
group by s.lic_no, to_char(s.work_date, 'YYYY-MM')
having count(distinct s.work_date) >= 12
order by 3 desc, 2 desc;
