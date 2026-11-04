-- ============================================================================
-- ชื่อแพทย์ในรายงานค่ามือ (MCS) ที่ยืนยันแล้ว → ใช้ได้ "ทุกสาขา" (แพทย์ทุกคน)
--
-- เดิม: ชื่อที่ยืนยันไว้ผูกกับสาขาเดียว → หมอไปขึ้นเวรสาขาอื่น ค่ามือไม่ขึ้น
-- ไฟล์นี้ (รันซ้ำได้ · เพิ่มอย่างเดียว ไม่ลบไม่แก้ของเดิม):
--   1) ทุกชื่อที่เคยยืนยันไว้รายสาขา → เพิ่มเป็นชื่อกลาง (branch = '')
--      เฉพาะชื่อที่ชี้ไปแพทย์คนเดียว (ชื่อเดียวกันแต่คนละเลข ว. ในต่างสาขา → ไม่ทำ ไม่เดา)
--   2) ต่อไปยืนยันชื่อที่สาขาไหน → ใช้ได้ทุกสาขาเอง (แทน trigger เดิมที่ทำแค่หมอประจำ)
--   3) จับคู่ค่ามือที่ค้าง "ยังไม่รู้จักชื่อ" ใหม่ ในรอบที่ยังไม่อนุมัติ
-- ============================================================================

/* --------------------------------------------- 1) ชื่อเดิมทั้งหมด → ชื่อกลาง -- */
insert into fee.alias (alias, branch, lic_no, source)
select a.alias, '', min(a.lic_no), 'global'
from fee.alias a
where a.branch <> '' and coalesce(a.lic_no, '') <> ''
group by a.alias
having count(distinct a.lic_no) = 1
on conflict (alias, branch) do nothing;

/* ------------------------------------ 2) ยืนยันชื่อใหม่ → ใช้ได้ทุกสาขาเอง -- */
-- ใช้ชื่อฟังก์ชันเดิม (trigger alias_resident_global ที่ติดตั้งไว้แล้ว) แต่ขยายเป็นแพทย์ทุกคน
create or replace function fee.alias_resident_global()
returns trigger
language plpgsql security definer
set search_path to ''
as $fn$
begin
  if new.branch <> '' and coalesce(new.lic_no, '') <> ''
     -- สาขาอื่นยืนยันชื่อเดียวกันเป็นคนละคน → ไม่ทำชื่อกลาง (ไม่เดา)
     and not exists (select 1 from fee.alias o
                     where o.alias = new.alias and o.branch <> '' and o.lic_no <> new.lic_no) then
    insert into fee.alias (alias, branch, lic_no, source)
    values (new.alias, '', new.lic_no, 'global')
    on conflict (alias, branch) do nothing;
  end if;
  return new;
end
$fn$;

drop trigger if exists alias_resident_global on fee.alias;
create trigger alias_resident_global after insert or update of lic_no on fee.alias
  for each row execute function fee.alias_resident_global();

/* ----------------------------- 3) จับคู่ค่ามือที่ค้างใหม่ (รอบที่ยังแก้ได้) -- */
do $$
declare p record; n int; v_total int := 0; v_rounds int := 0;
begin
  for p in
    select distinct pr.pid
    from fee.proc pr join fee.alias a on a.branch = '' and trim(pr.emp_raw) = a.alias
    where pr.is_doctor and coalesce(pr.lic_no, '') = ''
  loop
    begin
      perform fee.assert_editable(p.pid);                  -- รอบที่อนุมัติแล้ว → ข้าม
      update fee.proc pr set lic_no = a.lic_no
      from fee.alias a
      where pr.pid = p.pid and pr.is_doctor and coalesce(pr.lic_no, '') = ''
        and a.branch = '' and trim(pr.emp_raw) = a.alias;
      get diagnostics n = row_count;
      perform fee.rebuild_proc(p.pid);
      v_total := v_total + n; v_rounds := v_rounds + 1;
    exception when others then null;
    end;
  end loop;
  perform set_config('al.matched', v_total::text, false);
end $$;

/* --------------------------------------------------------------- ผลลัพธ์ -- */
select (select count(*) from fee.alias where branch = '')                     as "ชื่อกลาง (ใช้ได้ทุกสาขา)",
       (select count(distinct lic_no) from fee.alias where branch = '')       as "แพทย์ที่มีชื่อกลาง",
       (select count(*) from (select alias from fee.alias where branch <> ''
          group by alias having count(distinct lic_no) > 1) x)                as "ชื่อซ้ำคนละคน (ไม่ทำ)",
       current_setting('al.matched', true)                                    as "ค่ามือจับคู่ใหม่ (รายการ)";
