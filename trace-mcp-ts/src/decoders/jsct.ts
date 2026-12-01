/** JSCT bin 解码器（设计文档 §3.2/§10.2）——Python 版 1:1 移植。
 *
 * 头 16B: "JSCT" | u16 ver=1 | u16 0x20 | u32 (0x20 或 pid，双形态兼容) | u32 0
 * 槽 16B: u32 call_id | u32 value | u32 kindflags | u32 status
 * enter:  value=0; kindflags=parent_call_id(u32 截断); status=0
 * leave:  value=duration_us; kindflags=(func_id<<16)|depth (lo16=enter 时深度);
 *         status=(opcode<<24)|(pc&0xffffff); Blink 汇点无 pc → pc 半边=1
 *         (K_LEAVE_NO_PC_TAG)
 *
 * 身份以文件名 pid 为准（不信任 u32@8）。
 */

export const MAGIC = "JSCT";
export const HEADER_SIZE = 16;
export const SLOT_SIZE = 16;
export const VER = 1;
export const VER16 = 0x20; // u16 @4
export const K_LEAVE_NO_PC_TAG = 1; // status pc 半边 = 1 → Blink 汇点无 pc

export interface JsctHeader {
  ver: number;
  ver16: number;
  u32at8: number; // 0x20（重建版）或 pid（原版 wine op5/6），仅记录
  reserved: number;
}

export function parseHeader(data: Buffer): JsctHeader | null {
  if (data.length < HEADER_SIZE || data.toString("latin1", 0, 4) !== MAGIC) {
    return null;
  }
  const ver = data.readUInt16LE(4);
  const ver16 = data.readUInt16LE(6);
  const u32at8 = data.readUInt32LE(8);
  const reserved = data.readUInt32LE(12);
  if (ver !== VER || ver16 !== VER16) {
    return null;
  }
  return { ver, ver16, u32at8, reserved };
}

export interface Slot {
  call_id: number;
  value: number;
  kindflags: number;
  status: number;
  kind: "enter" | "leave";
  parent_call_id: number | null; // enter: kindflags
  duration_us: number | null; // leave: value
  func_id: number | null; // leave: kindflags >> 16
  depth: number | null; // leave: kindflags & 0xffff
  opcode: number | null; // leave: status >> 24
  pc: number | null; // leave: status & 0xffffff（kLeaveNoPcTag→null）
}

export function decodeSlot(raw: Buffer): Slot {
  const call_id = raw.readUInt32LE(0);
  const value = raw.readUInt32LE(4);
  const kindflags = raw.readUInt32LE(8);
  const status = raw.readUInt32LE(12);
  if (status === 0 && value === 0) {
    // enter：value=0、kindflags=父 call_id、status=0
    return {
      call_id, value, kindflags, status,
      kind: "enter",
      parent_call_id: kindflags,
      duration_us: null, func_id: null, depth: null, opcode: null, pc: null,
    };
  }
  // leave
  const pc = status & 0xffffff;
  return {
    call_id, value, kindflags, status,
    kind: "leave",
    parent_call_id: null,
    duration_us: value,
    func_id: kindflags >>> 16,
    depth: kindflags & 0xffff,
    opcode: status >>> 24,
    pc: pc === K_LEAVE_NO_PC_TAG ? null : pc,
  };
}

/** 解析整块数据（含头）。只解码完整 16B 槽；尾部半槽忽略（由 tailer 保证）。 */
export function parseSlots(data: Buffer, headerOk?: JsctHeader | null): { hdr: JsctHeader | null; slots: Slot[] } {
  const hdr = headerOk !== undefined && headerOk !== null ? headerOk : parseHeader(data);
  if (hdr === null) {
    return { hdr: null, slots: [] };
  }
  const body = data.subarray(HEADER_SIZE);
  const n = Math.floor(body.length / SLOT_SIZE);
  const slots: Slot[] = [];
  for (let i = 0; i < n; i++) {
    slots.push(decodeSlot(body.subarray(i * SLOT_SIZE, (i + 1) * SLOT_SIZE)));
  }
  return { hdr, slots };
}

export interface Pairing {
  /** 按 call_id 配对结果（非相邻配对——并发插队）。 */
  paired: Map<number, [Slot, Slot]>; // call_id -> (enter, leave)
  openEnters: Map<number, Slot>; // enter 无 leave（进程被杀）
  orphanLeaves: Map<number, Slot>; // leave 无 enter（enter 流截断，r3 实测 50 例）
}

export function pairSlots(slots: Slot[]): Pairing {
  const enters = new Map<number, Slot>();
  const paired = new Map<number, [Slot, Slot]>();
  const orphans = new Map<number, Slot>();
  for (const s of slots) {
    if (s.kind === "enter") {
      enters.set(s.call_id, s);
    } else {
      const e = enters.get(s.call_id);
      if (e !== undefined) {
        enters.delete(s.call_id);
        paired.set(s.call_id, [e, s]);
      } else {
        orphans.set(s.call_id, s);
      }
    }
  }
  return { paired, openEnters: enters, orphanLeaves: orphans };
}

// ---- 原版（wine）格式：LIFO 影子栈配对 --------------------------------------
//
// 金标准 r3/r4/m34（原版 wine op5/6 产物）的 leave 槽布局与重建版不同：
//   原版 leave: [u32 func_id][u32 duration][u32 (gen<<16)|depth][u32 (opcode<<24)|pc]
//   重建版 leave: [u32 call_id][u32 duration][u32 (func_id<<16)|depth][u32 status]
// 配对语义 = 影子栈 LIFO（每 leave 弹最近未配 enter）。模式检测按 call_id
// 配对率（阈值 50% 分流两格式，判据三重：配对率 / id 集重合度 / 首字段唯一性）。

export function detectPairingMode(slots: Slot[]): "by_id" | "lifo" {
  const leaves = slots.filter((s) => s.kind === "leave");
  if (leaves.length === 0) {
    return "by_id";
  }
  const enterIds = new Set<number>();
  for (const s of slots) {
    if (s.kind === "enter") enterIds.add(s.call_id);
  }
  const n = leaves.length;
  let hit = 0;
  for (const s of leaves) {
    if (enterIds.has(s.call_id)) hit++;
  }
  const cids = leaves.map((s) => s.call_id);
  const uniq = new Set(cids);
  const dup = n - uniq.size;
  let byIdPairs = 0;
  const seen = new Map<number, number>();
  for (const s of slots) {
    if (s.kind === "enter") {
      seen.set(s.call_id, (seen.get(s.call_id) || 0) + 1);
    } else {
      const k = seen.get(s.call_id) || 0;
      if (k > 0) {
        byIdPairs++;
        seen.set(s.call_id, k - 1);
      }
    }
  }
  if (hit >= n * 0.5 && dup <= n * 0.1 && byIdPairs >= n * 0.5) {
    return "by_id";
  }
  return "lifo";
}

export interface LifoPairing {
  /** LIFO 影子栈配对结果（原版格式）。pairs 按文件槽序。 */
  pairs: Array<[Slot, Slot]>;
  orphanLeaves: Slot[];
  openEnters: Slot[];
}

export function pairSlotsLifo(slots: Slot[]): LifoPairing {
  const stack: Slot[] = [];
  const pairs: Array<[Slot, Slot]> = [];
  const orphans: Slot[] = [];
  for (const s of slots) {
    if (s.kind === "enter") {
      stack.push(s);
    } else {
      const e = stack.pop();
      if (e !== undefined) {
        pairs.push([e, s]);
      } else {
        orphans.push(s);
      }
    }
  }
  return { pairs, orphanLeaves: orphans, openEnters: stack };
}

export function loadFile(path: string): { hdr: JsctHeader | null; slots: Slot[] } {
  const fs = require("fs") as typeof import("fs");
  const data = fs.readFileSync(path);
  return parseSlots(data);
}
