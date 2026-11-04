/* ============================================================================
 * calc.ts — เครื่องคำนวณค่าตอบแทนแพทย์ (พอร์ตตรงจาก calcCore_ ใน Code.gs)
 *
 * เป็นฟังก์ชันบริสุทธิ์ ไม่แตะฐานข้อมูล ไม่แตะ DOM — รันได้ทั้งในเบราว์เซอร์
 * และใน node เพื่อเทียบผลกับโค้ดเดิมทีละค่า (verify/parity.mjs)
 *
 * หลักการที่ห้ามเปลี่ยน:
 *   - ข้อมูลที่ยังไม่ส่ง ≠ ศูนย์
 *   - ค่ามือในรายงานต้นทางเป็น "ยอดของรายการ" ห้ามคูณจำนวนซ้ำ
 *   - ไม่มีอัตราที่ตรงสาขา/วันที่ → ห้ามใช้ 0 แทน ให้ใช้อัตราสำรองตามลำดับ
 *     (อัตราอื่นของแพทย์คนเดียวกัน → อัตราในคลังรายชื่อ → อัตรากลาง DEFAULT_HOURLY_RATE)
 *     แล้วแจ้งเตือนพร้อมเหตุผล · บล็อก (NO_RATE) เฉพาะเมื่อไม่มีอัตราใดใช้ได้เลย
 *   - ห้ามปัดเศษรายบรรทัด ปัดจุดเดียวตอนคำนวณภาษี
 * ==========================================================================*/

import {
  cellStr, num, r2, toIsoDate, toThaiDate, toMinutes, minutesToHHMM, fmtMoney, hash,
  MAX_SHIFT_MINUTES, TAX_BASE_DEFAULT, TAX_RATE_DEFAULT,
} from './core';
import { docNick } from './names';

/* ---------------------------- ชนิดข้อมูล ---------------------------- */

export type Severity = 'block' | 'warn';
export type IssueCode =
  | 'NO_RATE' | 'RATE_OVERLAP' | 'PROC_NO_SHIFT' | 'SHIFT_NO_PROC' | 'UNMATCHED_NAME'
  | 'TIME_INVALID' | 'TIME_TOOLONG' | 'TIME_OVERLAP' | 'SPECIAL_NOREASON' | 'NO_PAYEE'
  | 'DUP_ROWS' | 'NO_IMPORT' | 'ZERO_CONFIRM' | 'NO_DOCTOR_SIGN' | 'SIGN_STALE' | 'CLOCK_OPEN'
  | 'RATE_FALLBACK' | 'RATE_POOL' | 'RATE_DEFAULT';

export const ISSUE_CODES: Record<IssueCode, { sev: Severity; msg: string }> = {
  NO_RATE:          { sev: 'block', msg: 'ไม่พบอัตราค่าตอบแทนที่ใช้ได้เลย (และไม่ได้ตั้งอัตรากลาง DEFAULT_HOURLY_RATE)' },
  RATE_FALLBACK:    { sev: 'warn',  msg: 'ไม่มีอัตราที่ตรงสาขา/วันที่ — ใช้อัตราอื่นของแพทย์คนนี้คำนวณไปก่อน' },
  RATE_POOL:        { sev: 'warn',  msg: 'ยังไม่ได้ตั้งอัตราในทะเบียน — ใช้อัตราจากคลังรายชื่อแพทย์ (ชีตเดิม) คำนวณไปก่อน' },
  RATE_DEFAULT:     { sev: 'warn',  msg: 'ไม่มีอัตราของแพทย์คนนี้เลย — ใช้อัตรากลางของระบบคำนวณไปก่อน' },
  RATE_OVERLAP:     { sev: 'block', msg: 'มีอัตราซ้อนช่วงวันที่เดียวกันมากกว่า 1 รายการ' },
  PROC_NO_SHIFT:    { sev: 'block', msg: 'มีรายการหัตถการในวันที่ไม่มีใบเวร' },
  SHIFT_NO_PROC:    { sev: 'warn',  msg: 'มีใบเวรแต่ไม่มีรายการหัตถการในวันนั้น' },
  UNMATCHED_NAME:   { sev: 'block', msg: 'ชื่อผู้ทำหัตถการยังไม่ได้จับคู่กับทะเบียนแพทย์' },
  TIME_INVALID:     { sev: 'block', msg: 'เวลาออกก่อนเวลาเข้า หรือเวลาไม่ถูกต้อง' },
  TIME_TOOLONG:     { sev: 'block', msg: 'ระยะเวลาทำงานเกิน 16 ชั่วโมง ต้องแยกกะ' },
  TIME_OVERLAP:     { sev: 'block', msg: 'ใบเวรทับซ้อนกัน (วัน/เวลาเดียวกัน)' },
  SPECIAL_NOREASON: { sev: 'block', msg: 'ยอดพิเศษต้องระบุเหตุผลกำกับ' },
  NO_PAYEE:         { sev: 'block', msg: 'ยังไม่ระบุผู้รับเงินของแพทย์รายนี้' },
  DUP_ROWS:         { sev: 'warn',  msg: 'พบแถวข้อมูลเหมือนกันหลายแถว ต้องตรวจเอกสารยืนยัน' },
  NO_IMPORT:        { sev: 'warn',  msg: 'ยังไม่ได้นำเข้ารายงานค่าหัตถการของรอบนี้' },
  ZERO_CONFIRM:     { sev: 'warn',  msg: 'รอบนี้ยอดเป็นศูนย์ ต้องให้สาขายืนยันว่าไม่มียอดจริง' },
  NO_DOCTOR_SIGN:   { sev: 'warn',  msg: 'แพทย์ยังไม่ได้เซ็นรับรองใบเวลาประจำเดือน' },
  SIGN_STALE:       { sev: 'warn',  msg: 'ใบเวรถูกแก้หลังจากแพทย์เซ็นรับรองแล้ว ต้องให้แพทย์เซ็นใหม่' },
  CLOCK_OPEN:       { sev: 'block', msg: 'มีการลงเวลาเข้าเวรที่ยังไม่ได้กดออกเวร' },
};

export type ShiftKind = 'SHIFT' | 'SPECIAL' | 'NIGHT' | 'MEETING' | 'KOL';
export type TaxBase = 'TOTAL' | 'SHIFT' | 'NONE';
export type CoverMode = 'SHEET' | 'HOURS';

export interface ShiftRow {
  id?: string; licNo?: string; workDate?: unknown;
  timeIn?: unknown; timeOut?: unknown; breakMin?: unknown;
  specialAmt?: unknown; handOverride?: unknown; deductOther?: unknown;
  kind?: string; note?: string; source?: string; signId?: string; signedAt?: string;
}

export interface ProcRow {
  licNo?: string; empRaw?: string; billDate?: unknown; fee?: unknown; fingerprint?: string;
}

export interface ProcDayRow { licNo?: string; workDate?: unknown; amount?: unknown; rows?: unknown; }

export interface DoctorRow {
  licNo?: string; fullName?: string; nickName?: string; bank?: string; bankAcc?: string;
  idCard?: string; address?: string; contact?: string; payeeType?: string; payeeName?: string;
}

export interface RateRow {
  id?: string; licNo?: string; branch?: string; hourlyRate?: unknown;
  taxBase?: string; taxRate?: unknown; handMethod?: string; effFrom?: unknown; effTo?: unknown;
}

export interface SignRow {
  id?: string; licNo?: string; kind?: string; refId?: string; signerName?: string;
  signedAt?: string; method?: string; dataHash?: string; fileUrl?: string; by?: string; note?: string;
}

export interface PoolRateRow { licNo?: string; rateHourly?: unknown; rateCode?: string; }

export interface AdjustRow { licNo?: string; kind?: string; amount?: unknown; reason?: string; }

export interface CalcCtx {
  branch: string;
  ym: string;
  coverMode?: CoverMode;
  procs?: ProcRow[];
  procDays?: ProcDayRow[] | null;
  unmatched?: { name: string; count: number; sum: number }[];
  dupGroups?: number;
  shifts: ShiftRow[];
  doctors: DoctorRow[];
  rates: RateRow[];
  /** อัตราจากคลังรายชื่อแพทย์ (ชีตเดิม) — ใช้เป็นอัตราสำรองเมื่อยังไม่ได้ตั้งอัตราในทะเบียน */
  poolRates?: PoolRateRow[];
  /** อัตรากลาง/ชม. (config DEFAULT_HOURLY_RATE) — สำรองชั้นสุดท้าย · ว่าง/0 = ไม่ใช้ */
  defaultRate?: unknown;
  adjusts?: AdjustRow[];
  signs?: SignRow[] | null;
  signMode?: string;
  graceEnable?: string;
  graceMin?: unknown;
  schedStart?: string;
  schedEnd?: string;
  graceEffDate?: string;
  /** จำนวนวันที่แพทย์ขึ้นเวรในเดือนนี้ รวมทุกสาขา (เลข ว. → วัน) — ใช้ตัดสินอัตราขั้นบันได */
  monthDays?: Record<string, number>;
  /** แพทย์พาร์ทไทม์ (อัตรากลาง) ขึ้นเวร ≥ tierDays วัน/เดือน → ได้ tierRate/ชม. (ประกาศ HRM-098/2569 ข้อ 4.1) */
  tierRate?: unknown;
  tierDays?: unknown;
}

export interface Issue {
  id: string; code: string; severity: Severity; licNo: string; message: string; evidence: string;
}

export interface CalcDayRow {
  id?: string; date: string; dateTh?: string; error?: string;
  timeIn?: string; timeOut?: string; breakMin?: number; durMin?: number;
  hrs?: number; mins?: number; rate?: number; shiftPay?: number;
  handAuto?: number; handOverride?: number | null; handFee?: number; handRows?: number;
  deduct?: number; gross?: number; net?: number;
  special?: number | null; kind?: string; note?: string; graceNote?: string;
  /** อัตราที่ใช้เป็นอัตราสำรอง พร้อมเหตุผล (ว่าง = อัตราตรงตามทะเบียน) */
  rateNote?: string;
  source?: string; signed?: boolean; signedAt?: string;
}

export interface SignStatus {
  status: 'OK' | 'STALE' | 'NONE' | 'SKIP';
  id?: string; signedAt?: string; signerName?: string; method?: string; hash?: string;
  papers?: { id: string; signedAt: string; fileUrl: string; by: string; note: string }[];
}

export interface CalcLine {
  sign: SignStatus; signedRows: number; licNo: string;
  fullName: string; nickName: string; bank: string; bankAcc: string; idCard: string;
  address: string; contact: string; payeeType: string; payeeName: string;
  rate: number; taxBase: string; taxRate: number;
  rows: CalcDayRow[];
  orphan: { date: string; dateTh: string; amount: number; rows: number }[];
  sumHrs: number; sumMins: number;
  shiftTotal: number; coverShift: number; handTotal: number;
  gross: number; taxBaseAmt: number; taxAmt: number; deductTotal: number;
  adjAdd: number; adjDeduct: number; adjList: { kind: string; amount: number; reason: string }[];
  net: number;
  _raw: { shift: number; cover: number; hand: number; gross: number; deduct: number; net: number };
  procCount: number;
}

export interface CalcTotals {
  doctors: number; shiftTotal: number; handTotal: number; gross: number;
  tax: number; deduct: number; net: number; hrs: number; mins: number; procRows: number;
  signedDocs: number; signPending: number;
}

export interface CalcResult {
  branch: string; ym: string; coverMode: CoverMode;
  lines: CalcLine[]; totals: CalcTotals; issues: Issue[]; blockers: number;
  unmatched: { name: string; count: number; sum: number }[];
  procTotalAll: number; procRowsAll: number; dupGroups: number;
}

/* ------------------------- อัตราค่าตอบแทน -------------------------- */

export interface PickedRate {
  rate: number; taxBase: string; taxRate: number; handMethod: string; id: string; ambiguous: boolean;
  /** มาจากแถวอัตรากลาง (lic_no = '*') = แพทย์พาร์ทไทม์ที่ไม่มีอัตราตามสัญญา */
  isDefault?: boolean;
}

/** เลข ว. ในทะเบียนอัตราบางแถวพิมพ์ "ว.56186" — ตัดตัวอักษรนำหน้าออกให้ตรงกับทะเบียนแพทย์ */
export function normLic(v: unknown): string {
  const s = cellStr(v).trim();
  if (s === '*') return s;
  return s.replace(/^[^0-9A-Za-z]+/, '');
}

/** ลำดับการเลือกอัตรา: แพทย์+สาขา → แพทย์ → สาขา → อัตรากลาง
 *  ไม่พบอัตราที่มีผล → คืน null (ห้ามใช้ 0 แทน) */
export function pickRate(
  rates: RateRow[], licNo: string, branch: string, isoDate: string,
): PickedRate | null {
  const cand: RateRow[] = [];
  for (let i = 0; i < rates.length; i++) {
    const r = rates[i];
    const rl = normLic(r.licNo), rb = cellStr(r.branch);
    if (rl !== licNo && rl !== '*') continue;
    if (rb !== '' && rb !== branch) continue;
    const f = toIsoDate(r.effFrom), t = toIsoDate(r.effTo);
    if (f && isoDate < f) continue;
    if (t && isoDate > t) continue;
    cand.push(r);
  }
  if (!cand.length) return null;
  const score = (r: RateRow) =>
    (normLic(r.licNo) === licNo ? 2 : 0) + (cellStr(r.branch) === branch ? 1 : 0);
  cand.sort((a, b) => {
    const d = score(b) - score(a);
    if (d) return d;
    const fa = toIsoDate(a.effFrom), fb = toIsoDate(b.effFrom);
    return fb < fa ? -1 : (fb > fa ? 1 : 0);
  });
  const top = cand[0];
  let tie = 0;
  for (let j = 0; j < cand.length; j++) {
    if (score(cand[j]) === score(top) && toIsoDate(cand[j].effFrom) === toIsoDate(top.effFrom)) tie++;
  }
  return {
    rate: num(top.hourlyRate),
    taxBase: cellStr(top.taxBase) || TAX_BASE_DEFAULT,
    taxRate: (top.taxRate === '' || top.taxRate === undefined) ? TAX_RATE_DEFAULT : num(top.taxRate),
    handMethod: cellStr(top.handMethod) || 'SOURCE',
    id: cellStr(top.id),
    ambiguous: tie > 1,
    isDefault: normLic(top.licNo) === '*',
  };
}

const BR_ANY = 'ทุกสาขา';

/** อธิบายว่าทำไมหาอัตราที่ตรงสาขา/วันที่ไม่เจอ — ให้คนอ่านแก้ทะเบียนได้ทันทีโดยไม่ต้องไล่หา */
export function explainNoRate(rates: RateRow[], licNo: string, branch: string, isoDate: string): string {
  const mine = rates.filter((r) => normLic(r.licNo) === licNo);
  if (!mine.length) return 'ยังไม่มีอัตราของแพทย์คนนี้ในทะเบียนอัตราเลย';
  const br = (r: RateRow) => cellStr(r.branch);
  const inBranch = mine.filter((r) => br(r) === '' || br(r) === branch);
  const parts: string[] = [];
  if (!inBranch.length) {
    const list = Array.from(new Set(mine.map((r) => br(r) || BR_ANY)));
    parts.push('มีอัตราเฉพาะสาขา ' + list.join(', ') + ' (ยังไม่มีของสาขา ' + branch + ')');
  } else {
    const future = inBranch.filter((r) => toIsoDate(r.effFrom) && isoDate < toIsoDate(r.effFrom));
    const ended = inBranch.filter((r) => toIsoDate(r.effTo) && isoDate > toIsoDate(r.effTo));
    if (future.length) {
      const f = future.map((r) => toIsoDate(r.effFrom)).sort()[0];
      parts.push('มีอัตราแต่เริ่มมีผล ' + toThaiDate(f));
    }
    if (ended.length) {
      const t = ended.map((r) => toIsoDate(r.effTo)).sort().reverse()[0];
      parts.push('อัตราเดิมสิ้นสุดเมื่อ ' + toThaiDate(t));
    }
    if (!parts.length) parts.push('ไม่มีช่วงวันที่ของอัตราที่ครอบคลุมวันที่ทำงาน');
  }
  return parts.join(' · ');
}

export interface FallbackRate extends PickedRate {
  code: 'RATE_FALLBACK' | 'RATE_POOL' | 'RATE_DEFAULT';
  reason: string;     // ทำไมหาอัตราตรงไม่เจอ
  source: string;     // อัตราสำรองมาจากไหน
}

function dayDiff(a: string, b: string): number {
  return Math.abs((Date.parse(a + 'T00:00:00Z') - Date.parse(b + 'T00:00:00Z')) / 86400000);
}

/** หาอัตราสำรองเมื่อ pickRate คืน null
 *  1) อัตราอื่นของแพทย์คนเดียวกัน — สาขาที่ตรง/ทุกสาขาก่อน แล้วเลือกช่วงวันที่ใกล้วันทำงานที่สุด
 *  2) อัตราในคลังรายชื่อแพทย์ (ชีตเดิม)
 *  3) อัตรากลางของระบบ (DEFAULT_HOURLY_RATE)
 *  ไม่มีเลย → null (ยังบล็อก — ห้ามคิดเป็น 0) */
export function fallbackRate(
  rates: RateRow[], pool: PoolRateRow[], defaultRate: unknown,
  licNo: string, branch: string, isoDate: string,
): FallbackRate | null {
  const reason = explainNoRate(rates, licNo, branch, isoDate);
  const mine = rates.filter((r) => normLic(r.licNo) === licNo && num(r.hourlyRate) > 0);
  if (mine.length) {
    const dist = (r: RateRow) => {
      const f = toIsoDate(r.effFrom), t = toIsoDate(r.effTo);
      if (f && isoDate < f) return dayDiff(isoDate, f);
      if (t && isoDate > t) return dayDiff(isoDate, t);
      return 0;
    };
    const brOk = (r: RateRow) => (cellStr(r.branch) === '' || cellStr(r.branch) === branch ? 0 : 1);
    const best = mine.slice().sort((a, b) =>
      (brOk(a) - brOk(b)) || (dist(a) - dist(b))
      || (toIsoDate(b.effFrom) < toIsoDate(a.effFrom) ? -1 : 1))[0];
    const f = toIsoDate(best.effFrom), t = toIsoDate(best.effTo);
    return {
      code: 'RATE_FALLBACK', reason,
      source: 'อัตรา ' + fmtMoney(num(best.hourlyRate)) + '/ชม. ของ' + (cellStr(best.branch) ? 'สาขา ' + cellStr(best.branch) : BR_ANY)
        + (f ? ' (มีผล ' + toThaiDate(f) + (t ? ' – ' + toThaiDate(t) : '') + ')' : ''),
      rate: num(best.hourlyRate),
      taxBase: cellStr(best.taxBase) || TAX_BASE_DEFAULT,
      taxRate: (best.taxRate === '' || best.taxRate === undefined) ? TAX_RATE_DEFAULT : num(best.taxRate),
      handMethod: cellStr(best.handMethod) || 'SOURCE',
      id: cellStr(best.id), ambiguous: false,
    };
  }
  const p = (pool || []).find((x) => normLic(x.licNo) === licNo && num(x.rateHourly) > 0);
  if (p) {
    return {
      code: 'RATE_POOL', reason,
      source: 'อัตราในคลังรายชื่อ ' + fmtMoney(num(p.rateHourly)) + '/ชม.'
        + (cellStr(p.rateCode) ? ' (' + cellStr(p.rateCode) + ')' : ''),
      rate: num(p.rateHourly), taxBase: TAX_BASE_DEFAULT, taxRate: TAX_RATE_DEFAULT,
      handMethod: 'SOURCE', id: '', ambiguous: false,
    };
  }
  const d = num(defaultRate);
  if (d > 0) {
    return {
      code: 'RATE_DEFAULT', reason,
      source: 'อัตรากลาง ' + fmtMoney(d) + '/ชม. (ตั้งค่า DEFAULT_HOURLY_RATE)',
      rate: d, taxBase: TAX_BASE_DEFAULT, taxRate: TAX_RATE_DEFAULT,
      handMethod: 'SOURCE', id: '', ambiguous: false,
    };
  }
  return null;
}

/* --------------------------- ลายเซ็นแพทย์ --------------------------- */

export function shiftSpan(x: ShiftRow) {
  const ti = toMinutes(x.timeIn);
  let to = toMinutes(x.timeOut);
  if (ti === null || to === null) return null;
  if (cellStr(x.kind) === 'NIGHT' && to <= ti) to += 1440;
  return { ti, to, dur: to - ti - num(x.breakMin) };
}

/** ลายนิ้วมือของใบเวรหนึ่งบรรทัด — ค่าใดเปลี่ยนหลังเซ็น ลายเซ็นเดิมใช้ไม่ได้ */
export function shiftHash(x: ShiftRow): string {
  return hash([
    cellStr(x.licNo), toIsoDate(x.workDate),
    minutesToHHMM(toMinutes(x.timeIn)), minutesToHHMM(toMinutes(x.timeOut)),
    num(x.breakMin), cellStr(x.specialAmt) === '' ? '' : num(x.specialAmt),
    cellStr(x.kind) || 'SHIFT',
  ].join('|')).substring(0, 16);
}

/** ลายนิ้วมือของใบเวรทั้งเดือนของแพทย์คนหนึ่ง */
export function monthHash(shifts: ShiftRow[], licNo: unknown): string {
  const parts = shifts
    .filter((x) => cellStr(x.licNo) === cellStr(licNo))
    .map(shiftHash).sort();
  return hash(parts.join(',') + '|' + parts.length).substring(0, 16);
}

/** OK = ลายเซ็นตรงกับข้อมูลปัจจุบัน · STALE = ข้อมูลเปลี่ยนหลังเซ็น · NONE = ยังไม่เซ็น */
export function signStatus(signs: SignRow[] | null | undefined, licNo: string, shifts: ShiftRow[]): SignStatus {
  let latest: SignRow | null = null;
  (signs || []).forEach((g) => {
    if (cellStr(g.licNo) !== cellStr(licNo) || cellStr(g.kind) !== 'MONTH') return;
    if (!latest || cellStr(g.signedAt) > cellStr(latest.signedAt)) latest = g;
  });
  const papers = (signs || [])
    .filter((g) => cellStr(g.licNo) === cellStr(licNo) && cellStr(g.kind) === 'PAPER')
    .map((g) => ({
      id: cellStr(g.id), signedAt: cellStr(g.signedAt), fileUrl: cellStr(g.fileUrl),
      by: cellStr(g.by), note: cellStr(g.note),
    }));
  if (!latest) return { status: 'NONE', papers };
  const L = latest as SignRow;
  const cur = monthHash(shifts, licNo);
  return {
    status: cellStr(L.dataHash) === cur ? 'OK' : 'STALE',
    id: cellStr(L.id), signedAt: cellStr(L.signedAt), signerName: cellStr(L.signerName),
    method: cellStr(L.method), hash: cellStr(L.dataHash), papers,
  };
}

/* ------------------------- ชั่วโมงที่ใช้คิดค่าเวร -------------------------
 * ประกาศ HRM-098/2569 ข้อ 4.4 (มีผล 1 ก.ย. 2569)
 *  - เวรปกติ (SHIFT) 12:00–20:00 = 8 ชม./วัน (ไม่หักเวลาพัก) · มาก่อนเวลาไม่ได้เครดิตเพิ่ม
 *      · มาสาย       → > GRACE_MIN หักตามจริง · ≤ GRACE_MIN ไม่หัก  (12:16 = หัก 16 · 12:10 = 0)
 *      · ออกก่อนเวลา → > GRACE_MIN หักตามจริง · ≤ GRACE_MIN ไม่คิด   (19:44 = หัก 16 · 19:46 = 0)
 *      · อยู่เกิน (OT) ไม่สาย → > GRACE_MIN จ่ายตั้งแต่นาทีแรก · ≤ GRACE_MIN ไม่คิด (20:16 = 16 · 20:13 = 0)
 *      · สาย + OT    → นำมาหักลบกันตามจริง ไม่ผ่อน    (12:10–20:20 = OT สุทธิ 10 น.)
 *  - เวรประเภทอื่น (ข้ามคืน / ประชุม / KOL): คิดตามเวลาเข้า–ออกจริง ไม่หักเวลาพัก
 *      (ประชุม/KOL 09:00–12:00 = 3 ชม.)
 * ไฟล์ Excel ที่ส่งออกใช้ชั่วโมงชุดเดียวกันนี้ จึงตรงกับหน้าเว็บทุกบรรทัด
 * ------------------------------------------------------------------- */
export function graceAdjust(
  ti: number, to: number, breakMin: number, kindStr: string, _dateIso: string, ctx: Partial<CalcCtx>,
): { dur: number; note: string } {
  const actual = Math.max(0, to - ti);                 // ไม่หักเวลาพัก
  const brkNote = breakMin > 0 ? `พัก ${breakMin} น. (ไม่หัก)` : '';
  if (kindStr !== 'SHIFT') return { dur: actual, note: brkNote };

  const schedStart = toMinutes(ctx?.schedStart), schedEnd = toMinutes(ctx?.schedEnd);
  if (schedStart === null || schedEnd === null || schedEnd <= schedStart) return { dur: actual, note: brkNote };
  const grace = num(ctx?.graceMin);
  const stdDur = schedEnd - schedStart;

  const lateMin = Math.max(0, ti - schedStart);
  const earlyOut = Math.max(0, schedEnd - to);
  const otMin = Math.max(0, to - schedEnd);
  const effEarly = earlyOut > grace ? earlyOut : 0;
  // สายแล้วอยู่เกิน → หักลบกันตามจริง (ทั้งสายและ OT ไม่ผ่อน)
  // ไม่ได้ทั้งสองอย่าง → สาย/OT ต้องเกิน GRACE_MIN จึงคิด
  const both = lateMin > 0 && otMin > 0;
  const effLate = both || lateMin > grace ? lateMin : 0;
  const effOT = both || otMin > grace ? otMin : 0;
  const dur = Math.max(0, stdDur - effLate - effEarly + effOT);

  const notes: string[] = [];
  if (lateMin > 0) notes.push(effLate ? `สาย หัก ${effLate} น.` : `สาย ${lateMin} น. (≤${grace} น. ไม่หัก)`);
  if (earlyOut > 0) notes.push(effEarly ? `ออกก่อน หัก ${effEarly} น.` : `ออกก่อน ${earlyOut} น. (≤${grace} น. ไม่หัก)`);
  if (brkNote) notes.push(brkNote);
  if (otMin > 0) notes.push(effOT ? `OT จ่าย ${effOT} น.` : `OT ${otMin} น. (≤${grace} น. ไม่คิด)`);
  return { dur, note: notes.join(' · ') };
}

/** อัตราขั้นบันไดของแพทย์พาร์ทไทม์ (ประกาศ HRM-098/2569 ข้อ 4.1)
 *  ใช้อัตรากลาง (700) อยู่ และขึ้นเวรรวมทุกสาขา ≥ tierDays วันในเดือนนั้น → tierRate (800)
 *  แพทย์ที่มีอัตราตามสัญญาเฉพาะตัวไม่เข้าเงื่อนไขนี้ */
export function tierRateFor(
  ctx: Partial<CalcCtx>, licNo: string, isDefault: boolean, rate: number,
): { rate: number; note: string } {
  const hi = num(ctx.tierRate), minDays = num(ctx.tierDays);
  const days = (ctx.monthDays || {})[licNo] || 0;
  if (!isDefault || !hi || !minDays || hi <= rate || days < minDays) return { rate, note: '' };
  return { rate: hi, note: `ขึ้นเวร ${days} วันในเดือนนี้ (≥ ${minDays} วัน) — อัตรา ${fmtMoney(hi)}/ชม. ตามประกาศ HRM-098/2569` };
}

/* ============================ เครื่องคำนวณ ============================ */

export function calcCore(ctx: CalcCtx): CalcResult {
  const branch = ctx.branch;
  const ym = ctx.ym;
  const coverMode: CoverMode = ctx.coverMode || 'SHEET';
  const issues: Issue[] = [];
  let iid = 0;

  function issue(code: string, licNo?: string, extra?: string, evidence?: string, sevOverride?: Severity) {
    const def = ISSUE_CODES[code as IssueCode] || { sev: 'warn' as Severity, msg: code };
    issues.push({
      id: 'IS' + (++iid), code, severity: sevOverride || def.sev, licNo: licNo || '',
      message: def.msg + (extra ? ' — ' + extra : ''), evidence: evidence || '',
    });
  }

  /* ---------- 1) ดัชนีค่ามือรายแพทย์รายวัน ----------
     รับได้ 2 แบบ: procDays (ยอดรายวันที่สรุปไว้ = ทางเร็ว) หรือ procs (แถวดิบ)
     ผลลัพธ์ต้องเท่ากันเป๊ะทั้งสองทาง */
  const handByKey: Record<string, number> = {};
  const handRows: Record<string, number> = {};
  const unmatched: Record<string, { name: string; count: number; sum: number }> = {};
  let procTotalAll = 0;
  let procRowsAll = 0;
  let dupGroups = ctx.dupGroups || 0;
  let hasImport: boolean;

  if (ctx.procDays) {
    hasImport = ctx.procDays.length > 0 || !!(ctx.unmatched && ctx.unmatched.length);
    ctx.procDays.forEach((d) => {
      const k = cellStr(d.licNo) + '|' + toIsoDate(d.workDate);
      const amt = num(d.amount);
      handByKey[k] = r2((handByKey[k] || 0) + amt);
      handRows[k] = (handRows[k] || 0) + num(d.rows);
      procTotalAll += amt;
      procRowsAll += num(d.rows);
    });
    (ctx.unmatched || []).forEach((u) => {
      unmatched[u.name] = { name: u.name, count: num(u.count), sum: num(u.sum) };
      procTotalAll += num(u.sum);
      procRowsAll += num(u.count);
    });
  } else {
    const fpCount: Record<string, number> = {};
    const procs = ctx.procs || [];
    hasImport = procs.length > 0;
    procRowsAll = procs.length;
    procs.forEach((p) => {
      const fee = num(p.fee);
      procTotalAll += fee;
      const lic = cellStr(p.licNo);
      const d = toIsoDate(p.billDate);
      if (!lic) {
        const nm2 = cellStr(p.empRaw);
        if (!unmatched[nm2]) unmatched[nm2] = { name: nm2, count: 0, sum: 0 };
        unmatched[nm2].count++;
        unmatched[nm2].sum = r2(unmatched[nm2].sum + fee);
        return;
      }
      const k = lic + '|' + d;
      handByKey[k] = r2((handByKey[k] || 0) + fee);
      handRows[k] = (handRows[k] || 0) + 1;
      const fp = cellStr(p.fingerprint);
      if (fp) fpCount[fp] = (fpCount[fp] || 0) + 1;
    });
    Object.keys(fpCount).forEach((fp) => { if (fpCount[fp] > 1) dupGroups++; });
  }

  Object.keys(unmatched).forEach((nm) => {
    issue('UNMATCHED_NAME', '', '"' + nm + '" จำนวน ' + unmatched[nm].count +
      ' รายการ รวม ' + fmtMoney(unmatched[nm].sum) + ' บาท', nm);
  });

  if (dupGroups) {
    issue('DUP_ROWS', '', 'พบ ' + dupGroups + ' กลุ่มที่ วันที่/เลขเอกสาร/แพทย์/คอร์ส/จำนวน/ค่ามือ ตรงกัน ' +
      '(อาจเป็นคนละรายการจริง ระบบไม่ลบให้อัตโนมัติ)', '');
  }
  if (!hasImport) issue('NO_IMPORT', '', '', '');

  /* ---------- 2) จัดกลุ่มใบเวรรายแพทย์ ---------- */
  const byDoc: Record<string, ShiftRow[]> = {};
  ctx.shifts.forEach((sh) => {
    const lic = cellStr(sh.licNo);
    if (!lic) return;
    if (!byDoc[lic]) byDoc[lic] = [];
    byDoc[lic].push(sh);
  });
  Object.keys(handByKey).forEach((k) => {
    const lic = k.split('|')[0];
    if (!byDoc[lic]) byDoc[lic] = [];
  });

  const docIndex: Record<string, DoctorRow> = {};
  ctx.doctors.forEach((d) => { docIndex[cellStr(d.licNo)] = d; });

  /* ---------- 3) คำนวณรายแพทย์ ---------- */
  const lines: CalcLine[] = [];
  Object.keys(byDoc).sort().forEach((lic) => {
    const d = docIndex[lic] || {};
    const shifts = byDoc[lic].slice().sort((a, b) => {
      const da = toIsoDate(a.workDate), db = toIsoDate(b.workDate);
      if (da !== db) return da < db ? -1 : 1;
      return (toMinutes(a.timeIn) || 0) - (toMinutes(b.timeIn) || 0);
    });

    const rows: CalcDayRow[] = [];
    let sumHrs = 0, sumMins = 0, shiftTotal = 0, handTotal = 0, deductTotal = 0;
    let rateUsed: number | null = null;
    let taxBase: string | null = null;
    let taxRate: number | null = null;
    const usedKeys: Record<string, boolean> = {};
    // รวมคำเตือนอัตราสำรองเป็นรายแพทย์ (1 ข้อต่อเหตุผล) แทนการแจ้งทีละวัน
    const fbGroups: Record<string, { code: string; text: string; dates: string[] }> = {};

    shifts.forEach((sh) => {
      const date = toIsoDate(sh.workDate);
      let pick: PickedRate | null = pickRate(ctx.rates, lic, branch, date);
      let rateNote = '';
      let fbIsDefault = false;
      if (!pick) {
        const fb = fallbackRate(ctx.rates, ctx.poolRates || [], ctx.defaultRate, lic, branch, date);
        if (!fb) {
          issue('NO_RATE', lic, toThaiDate(date) + ' · ' + explainNoRate(ctx.rates, lic, branch, date), date);
          rows.push({ date, error: 'ไม่มีอัตรา' });
          // วันนี้มีใบเวรแล้ว ติดแค่เรื่องอัตรา — ไม่ต้องแจ้ง PROC_NO_SHIFT ซ้ำให้งง
          usedKeys[lic + '|' + date] = true;
          return;
        }
        pick = fb;
        fbIsDefault = fb.code === 'RATE_DEFAULT';
        rateNote = 'อัตราสำรอง ' + fmtMoney(fb.rate) + '/ชม. — ' + fb.reason;
        const gk = fb.code + '|' + fb.reason + '|' + fb.source;
        if (!fbGroups[gk]) fbGroups[gk] = { code: fb.code, text: fb.reason + ' → ใช้' + fb.source, dates: [] };
        fbGroups[gk].dates.push(date);
      }
      if (pick.ambiguous) issue('RATE_OVERLAP', lic, toThaiDate(date), date);
      const tier = tierRateFor(ctx, lic, !!pick.isDefault || fbIsDefault, pick.rate);
      if (tier.note) {
        pick = { ...pick, rate: tier.rate };
        rateNote = tier.note;
      }
      if (rateUsed === null) { rateUsed = pick.rate; taxBase = pick.taxBase; taxRate = pick.taxRate; }

      const ti = toMinutes(sh.timeIn);
      let to = toMinutes(sh.timeOut);
      const special = (sh.specialAmt === '' || sh.specialAmt === null || sh.specialAmt === undefined)
        ? null : num(sh.specialAmt);
      const isNight = cellStr(sh.kind) === 'NIGHT';
      const shKind = cellStr(sh.kind) || 'SHIFT';
      let dur = 0, hrs = 0, mins = 0, graceNote = '';
      if (ti !== null && to !== null) {
        if (isNight && to <= ti) to += 1440;
        if (to <= ti) issue('TIME_INVALID', lic, toThaiDate(date), date);
        const rawDurCheck = Math.max(0, to - ti - num(sh.breakMin));
        if (rawDurCheck > MAX_SHIFT_MINUTES) issue('TIME_TOOLONG', lic, toThaiDate(date), date);
        const ga = graceAdjust(ti, to, num(sh.breakMin), shKind, date, ctx);
        dur = ga.dur;
        graceNote = ga.note;
        hrs = Math.floor(dur / 60);
        mins = dur % 60;
      } else if (ti !== null && to === null && special === null) {
        issue('CLOCK_OPEN', lic, toThaiDate(date) + ' เข้า ' + minutesToHHMM(ti), date);
      }

      // ห้ามปัดเศษรายบรรทัด — ปัดจุดเดียวตอนคำนวณภาษี
      const shiftPay = special !== null ? Number(special) : ((mins * pick.rate / 60) + hrs * pick.rate);
      if (special !== null && !cellStr(sh.note)) issue('SPECIAL_NOREASON', lic, toThaiDate(date), date);

      const key = lic + '|' + date;
      const auto = handByKey[key] || 0;
      usedKeys[key] = true;
      const ov = (sh.handOverride === '' || sh.handOverride === null || sh.handOverride === undefined)
        ? null : num(sh.handOverride);
      const handFee = ov !== null ? Number(ov) : auto;
      if (auto === 0 && ov === null && cellStr(sh.kind) !== 'SPECIAL') {
        issue('SHIFT_NO_PROC', lic, toThaiDate(date), date);
      }

      const deduct = num(sh.deductOther);
      const gross = shiftPay + handFee;
      const net = gross - deduct;

      sumHrs += hrs; sumMins += mins;
      shiftTotal += shiftPay;
      handTotal += handFee;
      deductTotal += deduct;

      rows.push({
        id: cellStr(sh.id), date, dateTh: toThaiDate(date),
        timeIn: minutesToHHMM(ti), timeOut: to === null ? '' : minutesToHHMM(to % 1440),
        breakMin: num(sh.breakMin), durMin: dur, hrs, mins,
        rate: pick.rate, shiftPay: r2(shiftPay),
        handAuto: r2(auto), handOverride: ov, handFee: r2(handFee), handRows: handRows[key] || 0,
        deduct, gross: r2(gross), net: r2(net),
        special, kind: cellStr(sh.kind) || 'SHIFT', note: cellStr(sh.note),
        graceNote, rateNote,
        source: cellStr(sh.source) || 'MANUAL', signed: !!cellStr(sh.signId),
        signedAt: cellStr(sh.signedAt),
      });
    });

    Object.keys(fbGroups).forEach((gk) => {
      const g = fbGroups[gk];
      const days = g.dates.slice().sort();
      issue(g.code, lic, g.text + ' · ' + days.length + ' วัน: ' + days.map(toThaiDate).join(', '), days[0]);
    });

    // ค่ามือในวันที่ไม่มีใบเวร → ต้องบล็อกก่อนอนุมัติ ไม่ให้ยอดหายเงียบ
    const orphan: CalcLine['orphan'] = [];
    Object.keys(handByKey).forEach((k) => {
      if (k.split('|')[0] !== lic) return;
      if (usedKeys[k]) return;
      const dt = k.split('|')[1];
      orphan.push({ date: dt, dateTh: toThaiDate(dt), amount: handByKey[k], rows: handRows[k] });
      issue('PROC_NO_SHIFT', lic, toThaiDate(dt) + ' ยอด ' + fmtMoney(handByKey[k]) + ' บาท', dt);
    });

    if (rateUsed === null) {
      const pk = pickRate(ctx.rates, lic, branch, ym + '-01')
        || fallbackRate(ctx.rates, ctx.poolRates || [], ctx.defaultRate, lic, branch, ym + '-01');
      if (pk) { rateUsed = pk.rate; taxBase = pk.taxBase; taxRate = pk.taxRate; }
    }
    if (rateUsed === null) { rateUsed = 0; taxBase = TAX_BASE_DEFAULT; taxRate = TAX_RATE_DEFAULT; }

    const rateUsedN = rateUsed as number;
    const taxBaseS = taxBase as string;
    const taxRateN = taxRate as number;

    const coverShift = coverMode === 'HOURS'
      ? ((sumMins * rateUsedN / 60) + sumHrs * rateUsedN)
      : shiftTotal;
    const gross = coverShift + handTotal;
    const base = taxBaseS === 'TOTAL' ? gross : (taxBaseS === 'SHIFT' ? coverShift : 0);
    const taxAmt = taxBaseS === 'NONE' ? 0 : r2(base * taxRateN / 100);
    const net = gross - taxAmt - deductTotal;

    let adjAdd = 0, adjDed = 0;
    const adjList: CalcLine['adjList'] = [];
    (ctx.adjusts || []).forEach((a) => {
      if (cellStr(a.licNo) !== lic) return;
      const amt = num(a.amount);
      if (cellStr(a.kind) === 'DEDUCT') adjDed += amt; else adjAdd += amt;
      adjList.push({ kind: cellStr(a.kind), amount: amt, reason: cellStr(a.reason) });
    });

    if (!cellStr(d.fullName)) issue('NO_PAYEE', lic, 'รหัส ว. ' + lic + ' ยังไม่มีในทะเบียนแพทย์', lic);

    let sign: SignStatus = { status: 'SKIP' };
    if (ctx.signs && shifts.length) {
      const signMode = ('' + (ctx.signMode || 'WARN')).toUpperCase();
      sign = signStatus(ctx.signs, lic, shifts);
      if (signMode !== 'OFF') {
        const sev: Severity = signMode === 'BLOCK' ? 'block' : 'warn';
        if (sign.status === 'NONE') issue('NO_DOCTOR_SIGN', lic, (docNick(cellStr(d.nickName)) || cellStr(d.fullName) || lic), lic, sev);
        if (sign.status === 'STALE') {
          issue('SIGN_STALE', lic, (docNick(cellStr(d.nickName)) || cellStr(d.fullName) || lic) +
            ' (เซ็นเมื่อ ' + sign.signedAt + ')', lic, sev);
        }
      }
    }

    lines.push({
      sign,
      signedRows: rows.filter((r) => r.signed).length,
      licNo: lic,
      fullName: cellStr(d.fullName), nickName: docNick(cellStr(d.nickName)),
      bank: cellStr(d.bank), bankAcc: cellStr(d.bankAcc), idCard: cellStr(d.idCard),
      address: cellStr(d.address), contact: cellStr(d.contact),
      payeeType: cellStr(d.payeeType) || 'PERSON', payeeName: cellStr(d.payeeName),
      rate: rateUsedN, taxBase: taxBaseS, taxRate: taxRateN,
      rows, orphan,
      sumHrs, sumMins,
      shiftTotal: r2(shiftTotal), coverShift: r2(coverShift), handTotal: r2(handTotal),
      gross: r2(gross), taxBaseAmt: r2(base), taxAmt, deductTotal: r2(deductTotal),
      adjAdd: r2(adjAdd), adjDeduct: r2(adjDed), adjList,
      net: r2(net + adjAdd - adjDed),
      _raw: {
        shift: shiftTotal, cover: coverShift, hand: handTotal, gross,
        deduct: deductTotal, net: net + adjAdd - adjDed,
      },
      procCount: rows.reduce((a, r) => a + (r.handRows || 0), 0),
    });
  });

  /* ---------- 4) ยอดรวมทั้งรอบ ---------- */
  const T: CalcTotals = {
    doctors: lines.length, shiftTotal: 0, handTotal: 0, gross: 0,
    tax: 0, deduct: 0, net: 0, hrs: 0, mins: 0, procRows: 0,
    signedDocs: 0, signPending: 0,
  };
  lines.forEach((L) => {
    T.shiftTotal += L._raw.cover;
    T.handTotal += L._raw.hand;
    T.gross += L._raw.gross;
    T.tax += L.taxAmt;
    T.deduct += L._raw.deduct;
    T.net += L._raw.net;
    T.hrs += L.sumHrs; T.mins += L.sumMins;
    T.procRows += L.procCount;
  });
  (['shiftTotal', 'handTotal', 'gross', 'tax', 'deduct', 'net'] as const).forEach((k) => {
    T[k] = r2(T[k]);
  });

  T.signedDocs = lines.filter((L) => L.sign && L.sign.status === 'OK').length;
  T.signPending = lines.filter((L) => L.sign && (L.sign.status === 'NONE' || L.sign.status === 'STALE')).length;

  const blockers = issues.filter((x) => x.severity === 'block');
  if (T.gross === 0 && !hasImport) issue('ZERO_CONFIRM', '', '', '');

  return {
    branch, ym, coverMode,
    lines, totals: T, issues, blockers: blockers.length,
    unmatched: Object.keys(unmatched).map((k) => unmatched[k]),
    procTotalAll: r2(procTotalAll),
    procRowsAll,
    dupGroups,
  };
}

/** ตรวจความถูกต้องของใบเวรชุดหนึ่ง — ใช้ร่วมกันทั้งกรอกมือ นำเข้าไฟล์ และลงเวลาหน้าจอ */
export function validateShifts(shifts: ShiftRow[]): string[] {
  const errs: string[] = [];
  const seen: Record<string, [number, number][]> = {};
  (shifts || []).forEach((x, idx) => {
    const lic = cellStr(x.licNo);
    const d = toIsoDate(x.workDate);
    const tag = 'แถว ' + (idx + 1) + (d ? ' (' + toThaiDate(d) + ')' : '');
    if (!lic || !d) { errs.push(tag + ': ต้องระบุแพทย์และวันที่'); return; }
    const sp = cellStr(x.specialAmt) === '' ? null : num(x.specialAmt);
    const span = shiftSpan(x);
    const ti = toMinutes(x.timeIn), to = toMinutes(x.timeOut);
    if (span === null) {
      if (ti !== null && to === null && cellStr(x.source) === 'CLOCK') {
        // ลงเวลาเข้าแล้วยังไม่ออก — เก็บได้ แต่เครื่องคำนวณจะแจ้ง CLOCK_OPEN
      } else if (sp === null) { errs.push(tag + ': ต้องระบุเวลาเข้า-ออก หรือยอดพิเศษ'); return; }
    } else {
      if (span.to <= span.ti) {
        errs.push(tag + ': เวลาออกต้องหลังเวลาเข้า (ถ้าออกหลังเที่ยงคืน ให้เลือกประเภท "เวรข้ามคืน")');
        return;
      }
      if (span.dur <= 0) { errs.push(tag + ': เวลาพักมากกว่าเวลาทำงาน'); return; }
      if (span.dur > MAX_SHIFT_MINUTES) {
        errs.push(tag + ': ทำงาน ' + (span.dur / 60).toFixed(1) + ' ชม. เกิน 16 ชม. ต้องแยกกะ');
        return;
      }
    }
    if (sp !== null && !cellStr(x.note)) { errs.push(tag + ': ยอดพิเศษต้องระบุเหตุผลในช่องหมายเหตุ'); return; }
    if (span !== null) {
      const key = lic + '|' + d;
      if (!seen[key]) seen[key] = [];
      for (let j = 0; j < seen[key].length; j++) {
        const o = seen[key][j];
        if (span.ti < o[1] && o[0] < span.to) {
          errs.push(tag + ': เวลาทับซ้อนกับเวรอื่นของแพทย์คนเดียวกัน');
          return;
        }
      }
      seen[key].push([span.ti, span.to]);
    }
  });
  return errs;
}
