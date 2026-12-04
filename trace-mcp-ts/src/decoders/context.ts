/** Realm/Context registry, fast chunked JSONL streamer, call-to-realm & worker lifecycle index,
 * and root-call scheduler correlator.
 *
 * Fixes:
 * - T01: HTTP flow execution realm resolved via (pid, origin_context_id) -> (pid, origin_call_id)
 *        -> (pid, tid), preserving separate execution_realm vs creator_realm.
 * - T03: Distinguishes WorkerGlobalScope (executes in worker realm) from Worker handle object
 *        (executes in owning window/iframe realm, cross-checked by documentId/stack/context_id).
 * - 9.1: Tracks worker_instances lifecycle (constructed / initialized / terminated_before_init)
 *        and Blob URL creation provenance.
 */
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { collectLogFiles } from "../tailer";

type Rec = Record<string, unknown>;

export type RealmKind = "window" | "iframe" | "worker" | "about_blank";

export interface RealmInfo {
  realm_id: string;
  pid: number;
  tid: number;
  context_id: number;
  execution_context_url: string;
  frame_url: string;
  realm_kind: RealmKind;
  frame_token: string;
  parent_frame_token: string;
  global_class: string;
  origin: string;
  world: string;
  ts: number;
}

export interface CallContextHit {
  context_id: number;
  tid: number;
  interface: string;
  member: string;
  url: string;
}

export interface BlobRecord {
  blob_url: string;
  blob_obj_id: string;
  pid: number;
  context_id: number;
  origin_call_id: number;
  seq: number;
  ts: number;
  content_text: string | null;
  content_sha256: string | null;
}

export interface WorkerInstance {
  worker_instance_id: string;
  object_id: string;
  pid: number;
  script_url: string;
  status: "constructed_uninitialized" | "initialized" | "initialized_and_terminated" | "terminated_before_init";
  constructed_seq: number;
  constructed_ts: number;
  terminated_seq: number | null;
  terminated_ts: number | null;
  creator_context_id: number;
  creator_realm_id: string;
  creator_call_id: number;
  creator_realm_kind: RealmKind;
  creator_context_url: string;
  execution_context_id: number | null;
  execution_realm_id: string | null;
  execution_context_url: string | null;
  blob_source: { sha256: string | null; creator_call_id: number; preview: string } | null;
}

/**
 * Fast synchronous chunked line streamer (1 MiB buffer).
 * Scans 125MB+ JSONL files in <0.5s with O(1) memory overhead.
 * Return `false` from `onLine` to stop early.
 */
export function streamLines(
  filePath: string,
  onLine: (line: string, byteOffset: number, lineEndOffset: number) => boolean | void,
  startOffset = 0,
): void {
  if (!fs.existsSync(filePath)) return;
  const CHUNK_SIZE = 1024 * 1024;
  const fd = fs.openSync(filePath, "r");
  try {
    const stat = fs.fstatSync(fd);
    if (startOffset >= stat.size) return;
    const readBuf = Buffer.allocUnsafe(CHUNK_SIZE);
    let leftover = Buffer.alloc(0);
    let pos = startOffset;
    let lineStartOffset = startOffset;

    while (pos < stat.size) {
      const toRead = Math.min(CHUNK_SIZE, stat.size - pos);
      const n = fs.readSync(fd, readBuf, 0, toRead, pos);
      if (n <= 0) break;
      pos += n;

      const chunk = leftover.length > 0
        ? Buffer.concat([leftover, readBuf.subarray(0, n)])
        : readBuf.subarray(0, n);

      let cursor = 0;
      while (cursor < chunk.length) {
        const nl = chunk.indexOf(0x0a, cursor);
        if (nl < 0) break;
        const end = nl > cursor && chunk[nl - 1] === 0x0d ? nl - 1 : nl;
        const line = chunk.toString("utf8", cursor, end);
        const lineByteLen = nl - cursor + 1;
        const thisStart = lineStartOffset;
        lineStartOffset += lineByteLen;
        cursor = nl + 1;
        if (line.length > 0) {
          const keep = onLine(line, thisStart, lineStartOffset);
          if (keep === false) return;
        }
      }
      leftover = cursor < chunk.length ? Buffer.from(chunk.subarray(cursor)) : Buffer.alloc(0);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function classifyRealm(
  globalClass: string,
  url: string,
  parentFrameToken: string,
): RealmKind {
  if (globalClass && /WorkerGlobalScope/i.test(globalClass)) return "worker";
  if (!url || url === "about:blank" || url.startsWith("about:blank")) return "about_blank";
  if (parentFrameToken && parentFrameToken.length > 0) return "iframe";
  return "window";
}

function isWorkerGlobalInterface(iface: string): boolean {
  return /WorkerGlobalScope$/i.test(iface) || iface === "WorkerGlobalScope";
}

function safeOriginOf(u: string): string {
  try {
    return new URL(u).origin;
  } catch {
    return "";
  }
}

export class ContextRegistry {
  traceRoot: string;
  private byPidCtx = new Map<string, RealmInfo>();
  private byFrameToken = new Map<string, RealmInfo>();
  private byPidTid = new Map<string, RealmInfo[]>();
  private byPidDocId = new Map<string, RealmInfo>();
  private primaryByPid = new Map<number, RealmInfo>();
  private primaryHostByPid = new Map<number, RealmInfo>(); // window/iframe (non-worker)
  private callContextByPidCall = new Map<string, CallContextHit>();
  readonly realms: RealmInfo[] = [];
  readonly blobsByUrl = new Map<string, BlobRecord>();
  readonly blobsByObjId = new Map<string, { text: string; sha256: string; pid: number; context_id: number; origin_call_id: number; seq: number; ts: number }>();
  readonly workerInstances: WorkerInstance[] = [];
  private workerByObjId = new Map<string, WorkerInstance>();

  constructor(traceRoot: string) {
    this.traceRoot = traceRoot;
  }

  addInit(rec: Rec): void {
    const pid = typeof rec["pid"] === "number" ? rec["pid"] : Number(rec["pid"]);
    const cid = typeof rec["context_id"] === "number" ? rec["context_id"] : Number(rec["context_id"]);
    if (!Number.isFinite(pid) || !Number.isFinite(cid) || cid === 0) return;

    const tid = typeof rec["tid"] === "number" ? rec["tid"] : 0;
    const ts = typeof rec["ts"] === "number" ? rec["ts"] : 0;
    const url = String(rec["url"] ?? "");
    const globalClass = String(rec["global_class"] ?? "");
    const frameToken = String(rec["frame_token"] ?? "");
    const parentFrameToken = String(rec["parent_frame_token"] ?? "");
    const origin = String(rec["origin"] ?? "") || safeOriginOf(url);
    const world = String(rec["world"] ?? "main");
    const kind = classifyRealm(globalClass, url, parentFrameToken);

    const key = `${pid}:${cid}`;
    const existing = this.byPidCtx.get(key);
    const info: RealmInfo = {
      realm_id: `${pid}:${cid}`,
      pid,
      tid: tid || existing?.tid || 0,
      context_id: cid,
      execution_context_url: url || existing?.execution_context_url || "",
      frame_url: url || existing?.frame_url || "",
      realm_kind: kind,
      frame_token: frameToken || existing?.frame_token || "",
      parent_frame_token: parentFrameToken || existing?.parent_frame_token || "",
      global_class: globalClass || existing?.global_class || "",
      origin: origin || existing?.origin || "",
      world: world || existing?.world || "main",
      ts: ts || existing?.ts || 0,
    };

    if (!existing) {
      this.realms.push(info);
    } else {
      Object.assign(existing, info);
    }
    const stored = this.byPidCtx.get(key) || info;
    this.byPidCtx.set(key, stored);
    if (stored.frame_token) this.byFrameToken.set(stored.frame_token, stored);
    if (stored.tid > 0) {
      const tk = `${pid}:${stored.tid}`;
      let list = this.byPidTid.get(tk);
      if (!list) { list = []; this.byPidTid.set(tk, list); }
      if (!list.includes(stored)) list.push(stored);
    }
    if (!this.primaryByPid.has(pid) || (stored.realm_kind === "window" && this.primaryByPid.get(pid)!.realm_kind !== "window")) {
      this.primaryByPid.set(pid, stored);
    }
    if (stored.realm_kind !== "worker") {
      const prevHost = this.primaryHostByPid.get(pid);
      if (!prevHost || (stored.realm_kind === "window" && prevHost.realm_kind !== "window") ||
          (stored.realm_kind === "iframe" && prevHost.realm_kind === "about_blank")) {
        this.primaryHostByPid.set(pid, stored);
      }
    }
  }

  recordCallContext(pid: number, callId: number, hit: CallContextHit): void {
    if (!pid || !callId) return;
    const k = `${pid}:${callId}`;
    const prev = this.callContextByPidCall.get(k);
    // Prefer WorkerGlobalScope / explicit context_id over generic fallback
    if (!prev || (hit.context_id > 0 && prev.context_id === 0) ||
        (isWorkerGlobalInterface(hit.interface) && !isWorkerGlobalInterface(prev.interface))) {
      this.callContextByPidCall.set(k, hit);
    }
  }

  recordDocIdMapping(pid: number, docId: string, realm: RealmInfo): void {
    if (!pid || !docId) return;
    const k = `${pid}:${docId}`;
    if (!this.byPidDocId.has(k)) this.byPidDocId.set(k, realm);
  }

  finalize(): void {
    // 1. Resolve parent frame_url for about_blank iframes & workers
    for (const r of this.realms) {
      if ((r.realm_kind === "about_blank" || !r.frame_url) && r.parent_frame_token) {
        const parent = this.byFrameToken.get(r.parent_frame_token);
        if (parent && parent.execution_context_url) {
          r.frame_url = parent.execution_context_url;
        }
      }
      if (!r.frame_url) r.frame_url = r.execution_context_url || r.origin;
    }

    // 2. Link constructed WorkerInstances to initialized DedicatedWorkerGlobalScope realms
    const workerRealms = this.realms.filter((r) => r.realm_kind === "worker");
    const claimedRealms = new Set<string>();
    for (const wi of this.workerInstances) {
      // Refresh creator realm info now that all context_init are loaded
      const creator = this.lookup(wi.pid, wi.creator_context_id) || this.primaryHostByPid.get(wi.pid) || null;
      if (creator) {
        wi.creator_realm_kind = creator.realm_kind;
        wi.creator_context_url = creator.execution_context_url;
        wi.creator_realm_id = creator.realm_id;
      } else if (wi.creator_context_id > 0) {
        wi.creator_realm_id = `${wi.pid}:${wi.creator_context_id}`;
      }
      // Match to worker realm in same pid (or same origin if cross-pid) by URL
      const match = workerRealms.find((r) => {
        if (claimedRealms.has(r.realm_id)) return false;
        if (wi.script_url && r.execution_context_url) {
          if (r.execution_context_url === wi.script_url) return true;
          // Resolve relative worker URL against creator URL
          if (wi.creator_context_url) {
            try {
              const abs = new URL(wi.script_url, wi.creator_context_url).href;
              if (r.execution_context_url === abs) return true;
            } catch { /* ignore */ }
          }
          if (r.execution_context_url.endsWith(wi.script_url)) return true;
        }
        return false;
      });
      if (match) {
        claimedRealms.add(match.realm_id);
        wi.execution_context_id = match.context_id;
        wi.execution_realm_id = match.realm_id;
        wi.execution_context_url = match.execution_context_url;
        wi.status = wi.terminated_seq !== null ? "initialized_and_terminated" : "initialized";
      } else if (wi.terminated_seq !== null) {
        wi.status = "terminated_before_init";
      } else {
        wi.status = "constructed_uninitialized";
      }
    }
  }

  lookup(pid: number | undefined, contextId: number | undefined): RealmInfo | null {
    if (pid !== undefined && contextId !== undefined && contextId !== 0) {
      const hit = this.byPidCtx.get(`${pid}:${contextId}`);
      if (hit) return hit;
    }
    return null;
  }

  lookupByTid(pid: number | undefined, tid: number | undefined): RealmInfo | null {
    if (pid === undefined || tid === undefined || tid === 0) return null;
    const list = this.byPidTid.get(`${pid}:${tid}`);
    if (list && list.length === 1) return list[0];
    return null;
  }

  primaryForPid(pid: number | undefined): RealmInfo | null {
    if (pid === undefined) return null;
    return this.primaryByPid.get(pid) || null;
  }

  primaryHostForPid(pid: number | undefined): RealmInfo | null {
    if (pid === undefined) return null;
    return this.primaryHostByPid.get(pid) || this.primaryByPid.get(pid) || null;
  }

  realmsForPid(pid: number): RealmInfo[] {
    return this.realms.filter((r) => r.pid === pid);
  }

  creatorOfWorkerRealm(workerRealm: RealmInfo): RealmInfo | null {
    const wi = this.workerInstances.find((w) => w.execution_realm_id === workerRealm.realm_id);
    if (wi) {
      const c = this.lookup(wi.pid, wi.creator_context_id);
      if (c) return c;
    }
    return this.primaryHostByPid.get(workerRealm.pid) || null;
  }

  /** 2.1: Return all WorkerInstances created by a given realm_id (e.g. "pid:context_id"). */
  workersCreatedBy(realmId: string): WorkerInstance[] {
    if (!realmId) return [];
    return this.workerInstances.filter((w) => w.creator_realm_id === realmId);
  }

  /** 2.1: Return the WorkerInstance associated with a worker's execution_realm_id. */
  workerInstanceForRealm(realmId: string): WorkerInstance | null {
    if (!realmId) return null;
    return this.workerInstances.find((w) => w.execution_realm_id === realmId) || null;
  }

  /**
   * T01: Resolve HTTP flow execution realm accurately without conflating creator iframe with Worker execution.
   */
  resolveHttpFlowRealm(flowRec: Rec): {
    execution_context_url: string;
    frame_url: string;
    realm_kind: RealmKind | "unknown";
    execution_realm_id: string | null;
    execution_context_id: number | null;
    creator_realm_kind?: RealmKind;
    creator_context_url?: string;
    creator_realm_id?: string;
    realm_resolution: string;
  } {
    const pid = typeof flowRec["origin_pid"] === "number" ? flowRec["origin_pid"]
      : (typeof flowRec["originPid"] === "number" ? flowRec["originPid"] : 0);
    const callId = typeof flowRec["origin_call_id"] === "number" ? flowRec["origin_call_id"]
      : (typeof flowRec["originCallId"] === "number" ? flowRec["originCallId"] : 0);
    const originCtxId = typeof flowRec["origin_execution_context_id"] === "number"
      ? flowRec["origin_execution_context_id"]
      : (typeof flowRec["originExecutionContextId"] === "number" ? flowRec["originExecutionContextId"] : 0);

    const buildOut = (realm: RealmInfo, resolution: string) => {
      const res: {
        execution_context_url: string;
        frame_url: string;
        realm_kind: RealmKind;
        execution_realm_id: string;
        execution_context_id: number;
        creator_realm_kind?: RealmKind;
        creator_context_url?: string;
        creator_realm_id?: string;
        realm_resolution: string;
      } = {
        execution_context_url: realm.execution_context_url,
        frame_url: realm.frame_url,
        realm_kind: realm.realm_kind,
        execution_realm_id: realm.realm_id,
        execution_context_id: realm.context_id,
        realm_resolution: resolution,
      };
      if (realm.realm_kind === "worker") {
        const creator = this.creatorOfWorkerRealm(realm);
        if (creator) {
          res.creator_realm_kind = creator.realm_kind;
          res.creator_context_url = creator.execution_context_url;
          res.creator_realm_id = creator.realm_id;
        }
      }
      return res;
    };

    if (!pid) {
      return {
        execution_context_url: "",
        frame_url: "",
        realm_kind: "unknown",
        execution_realm_id: null,
        execution_context_id: null,
        realm_resolution: "no_origin_pid",
      };
    }

    // 1. Exact origin_execution_context_id
    if (originCtxId > 0) {
      const exact = this.lookup(pid, originCtxId);
      if (exact) return buildOut(exact, "exact_context_id");
    }

    // 2. Exact (origin_pid, origin_call_id) from DOM/jscall network call sites
    if (callId > 0) {
      const hit = this.callContextByPidCall.get(`${pid}:${callId}`);
      if (hit) {
        if (hit.context_id > 0) {
          const exact = this.lookup(pid, hit.context_id);
          if (exact) return buildOut(exact, "exact_origin_call");
        }
        if (hit.tid > 0) {
          const byTid = this.lookupByTid(pid, hit.tid);
          if (byTid) return buildOut(byTid, "origin_call_tid");
        }
        if (isWorkerGlobalInterface(hit.interface)) {
          const workers = this.realmsForPid(pid).filter((r) => r.realm_kind === "worker");
          if (workers.length === 1) return buildOut(workers[0], "origin_call_worker_interface");
          return {
            execution_context_url: hit.url || workers[0]?.execution_context_url || "",
            frame_url: this.primaryHostForPid(pid)?.execution_context_url || "",
            realm_kind: "worker",
            execution_realm_id: workers.length === 1 ? workers[0].realm_id : null,
            execution_context_id: workers.length === 1 ? workers[0].context_id : null,
            realm_resolution: workers.length > 1 ? "ambiguous_worker" : "origin_call_worker_interface",
          };
        }
      }
    }

    // 3. Single realm in PID -> unambiguous
    const pidRealms = this.realmsForPid(pid);
    if (pidRealms.length === 1) {
      return buildOut(pidRealms[0], "single_realm_pid");
    }

    // 4. Multiple realms share PID (e.g. iframe + Worker): do not falsely claim iframe
    if (pidRealms.length > 1) {
      const hasWorker = pidRealms.some((r) => r.realm_kind === "worker");
      const primary = this.primaryHostForPid(pid) || pidRealms[0];
      if (!hasWorker && primary) {
        return buildOut(primary, "pid_primary_host");
      }
      return {
        execution_context_url: primary?.execution_context_url || "",
        frame_url: primary?.frame_url || "",
        realm_kind: "unknown",
        execution_realm_id: null,
        execution_context_id: null,
        realm_resolution: "ambiguous_multi_realm_pid",
      };
    }

    return {
      execution_context_url: "",
      frame_url: "",
      realm_kind: "unknown",
      execution_realm_id: null,
      execution_context_id: null,
      realm_resolution: "unknown_pid",
    };
  }

  /**
   * T03-fixed record realm inference:
   * - Exact (pid, context_id) always wins.
   * - For events: WorkerGlobalScope -> worker realm; Worker handle object -> owner window/iframe realm!
   * - Cross-checks documentId, tid, stack[0].file, and primary host realm.
   */
  inferForRecord(rec: Rec): {
    execution_context_url: string;
    frame_url: string;
    realm_kind: RealmKind;
    execution_realm_id?: string;
  } {
    const pid = typeof rec["pid"] === "number" ? rec["pid"]
      : (typeof rec["origin_pid"] === "number" ? rec["origin_pid"] : undefined);
    const cid = typeof rec["context_id"] === "number" ? rec["context_id"]
      : (typeof rec["origin_execution_context_id"] === "number" ? rec["origin_execution_context_id"] : undefined);
    const tid = typeof rec["tid"] === "number" ? rec["tid"] : undefined;

    // 1. Exact (pid, context_id)
    const exact = this.lookup(pid, cid);
    if (exact) {
      return {
        execution_context_url: exact.execution_context_url,
        frame_url: exact.frame_url,
        realm_kind: exact.realm_kind,
        execution_realm_id: exact.realm_id,
      };
    }

    // 2. Event target/listenerTarget interface + documentId check (T03 fix!)
    const lt = (rec["listenerTarget"] || rec["target"]) as Rec | undefined;
    const ltIface = lt && typeof lt === "object" && typeof lt["interface"] === "string"
      ? lt["interface"] : "";
    const docId = lt && typeof lt === "object" && typeof lt["documentId"] === "string"
      ? lt["documentId"] : "";

    // 2a. Explicit WorkerGlobalScope -> genuinely executes in worker realm
    if (ltIface && isWorkerGlobalInterface(ltIface)) {
      const byTid = this.lookupByTid(pid, tid);
      if (byTid && byTid.realm_kind === "worker") {
        return {
          execution_context_url: byTid.execution_context_url,
          frame_url: byTid.frame_url,
          realm_kind: "worker",
          execution_realm_id: byTid.realm_id,
        };
      }
      const workers = pid !== undefined ? this.realmsForPid(pid).filter((r) => r.realm_kind === "worker") : [];
      const w = workers[0];
      return {
        execution_context_url: w?.execution_context_url || String(rec["url"] || ""),
        frame_url: w?.frame_url || this.primaryHostForPid(pid)?.execution_context_url || "",
        realm_kind: "worker",
        ...(w ? { execution_realm_id: w.realm_id } : {}),
      };
    }

    // 2b. Worker handle object (e.g. iframe's worker.addEventListener('message', cb))
    // Executes in the OWNING window/iframe realm, NEVER in WorkerGlobalScope!
    if (ltIface === "Worker") {
      if (pid !== undefined && docId) {
        const docRealm = this.byPidDocId.get(`${pid}:${docId}`);
        if (docRealm && docRealm.realm_kind !== "worker") {
          return {
            execution_context_url: docRealm.execution_context_url,
            frame_url: docRealm.frame_url,
            realm_kind: docRealm.realm_kind,
            execution_realm_id: docRealm.realm_id,
          };
        }
      }
      // Cross-check via initialized WorkerInstances in this PID (whose creator_context_id is exact!)
      if (pid !== undefined) {
        const initWorkers = this.workerInstances.filter(
          (w) => w.pid === pid && (w.status === "initialized" || w.status === "initialized_and_terminated"),
        );
        const creatorIds = [...new Set(initWorkers.map((w) => w.creator_context_id).filter((x) => x > 0))];
        if (creatorIds.length === 1) {
          const creatorRealm = this.lookup(pid, creatorIds[0]);
          if (creatorRealm && creatorRealm.realm_kind !== "worker") {
            return {
              execution_context_url: creatorRealm.execution_context_url,
              frame_url: creatorRealm.frame_url,
              realm_kind: creatorRealm.realm_kind,
              execution_realm_id: creatorRealm.realm_id,
            };
          }
        }
      }
      const host = this.primaryHostForPid(pid);
      if (host) {
        return {
          execution_context_url: host.execution_context_url,
          frame_url: host.frame_url,
          realm_kind: host.realm_kind,
          execution_realm_id: host.realm_id,
        };
      }
    }

    // 2c. Event with known documentId mapped to a Window/iframe realm
    if (pid !== undefined && docId) {
      const docRealm = this.byPidDocId.get(`${pid}:${docId}`);
      if (docRealm) {
        return {
          execution_context_url: docRealm.execution_context_url,
          frame_url: docRealm.frame_url,
          realm_kind: docRealm.realm_kind,
          execution_realm_id: docRealm.realm_id,
        };
      }
    }

    // 3. Unique (pid, tid) match (DedicatedWorker runs on its own thread)
    const byTid = this.lookupByTid(pid, tid);
    if (byTid) {
      return {
        execution_context_url: byTid.execution_context_url,
        frame_url: byTid.frame_url,
        realm_kind: byTid.realm_kind,
        execution_realm_id: byTid.realm_id,
      };
    }

    // 4. origin_call_id lookup (if record came from a known DOM/jscall call)
    const oci = typeof rec["origin_call_id"] === "number" ? rec["origin_call_id"] : 0;
    if (pid !== undefined && oci > 0) {
      const hit = this.callContextByPidCall.get(`${pid}:${oci}`);
      if (hit && hit.context_id > 0) {
        const r = this.lookup(pid, hit.context_id);
        if (r) {
          return {
            execution_context_url: r.execution_context_url,
            frame_url: r.frame_url,
            realm_kind: r.realm_kind,
            execution_realm_id: r.realm_id,
          };
        }
      }
    }

    // 5. Stack frame file URL match against known realms
    const stack = rec["stack"];
    let stackFile = "";
    if (Array.isArray(stack) && stack.length > 0 && typeof stack[0] === "object" && stack[0] !== null) {
      stackFile = String((stack[0] as Rec)["file"] || "");
    }
    const primary = this.primaryHostForPid(pid);
    if (stackFile) {
      if (pid !== undefined) {
        const exactUrlRealm = this.realmsForPid(pid).find(
          (r) => r.execution_context_url && (stackFile === r.execution_context_url || stackFile.startsWith(r.execution_context_url)),
        );
        if (exactUrlRealm) {
          return {
            execution_context_url: exactUrlRealm.execution_context_url,
            frame_url: exactUrlRealm.frame_url,
            realm_kind: exactUrlRealm.realm_kind,
            execution_realm_id: exactUrlRealm.realm_id,
          };
        }
      }
      const kind: RealmKind = stackFile.startsWith("blob:")
        ? "worker"
        : stackFile === "about:blank"
          ? "about_blank"
          : (primary ? primary.realm_kind : "window");
      return {
        execution_context_url: stackFile,
        frame_url: primary?.frame_url || stackFile,
        realm_kind: kind,
      };
    }

    if (primary) {
      return {
        execution_context_url: primary.execution_context_url,
        frame_url: primary.frame_url,
        realm_kind: primary.realm_kind,
        execution_realm_id: primary.realm_id,
      };
    }
    const recUrl = typeof rec["url"] === "string" ? rec["url"] : "";
    return {
      execution_context_url: recUrl,
      frame_url: recUrl,
      realm_kind: recUrl === "about:blank" ? "about_blank" : "window",
    };
  }
}

const _ctxCache = new Map<string, { sig: string; reg: ContextRegistry }>();

function ctxSignature(traceRoot: string): string {
  const parts: string[] = [];
  const runPath = path.join(traceRoot, "run.jsonl");
  if (fs.existsSync(runPath)) {
    try {
      const st = fs.statSync(runPath);
      parts.push(`run:${st.ino}:${st.size}:${st.mtimeMs}`);
    } catch { /* ignore */ }
  }
  for (const mod of ["jscall", "event"] as const) {
    for (const p of collectLogFiles(traceRoot, mod)) {
      try {
        const st = fs.statSync(p);
        parts.push(`${mod}/${path.basename(p)}:${st.ino}:${st.size}:${st.mtimeMs}`);
      } catch { /* ignore */ }
    }
  }
  return parts.join("|");
}

const TRACKED_CALL_MEMBERS = new Set(["fetch", "open", "send", "sendBeacon", "importScripts", "addEventListener"]);

export function loadContextRegistry(traceRoot: string): ContextRegistry {
  const sig = ctxSignature(traceRoot);
  const cached = _ctxCache.get(traceRoot);
  if (cached && cached.sig === sig) return cached.reg;

  const reg = new ContextRegistry(traceRoot);

  // 1. Single fast pass over run.jsonl: context_init, network/listener call sites (T01/T03), Blob/Worker lifecycle (9.1/T04)
  const runPath = path.join(traceRoot, "run.jsonl");
  if (fs.existsSync(runPath)) {
    streamLines(runPath, (line) => {
      const isCtx = line.includes('"context_init"');
      const isNet = line.includes('"fetch"') || line.includes('"send"') || line.includes('"sendBeacon"') ||
        line.includes('"importScripts"') || line.includes('"XMLHttpRequest"') || line.includes('"addEventListener"') ||
        line.includes('"HTMLScriptElement"') || line.includes('"appendChild"') || line.includes('"insertBefore"');
      const isWorkerOrBlob = line.includes('"Worker"') || line.includes('"Blob"') || line.includes('"createObjectURL"');
      if (!isCtx && !isNet && !isWorkerOrBlob) return;

      let rec: Rec;
      try { rec = JSON.parse(line) as Rec; } catch { return; }
      const rtype = String(rec["type"] || "");
      if (rtype === "context_init") {
        reg.addInit(rec);
        return;
      }

      const pid = typeof rec["pid"] === "number" ? rec["pid"] : 0;
      const cid = typeof rec["context_id"] === "number" ? rec["context_id"] : 0;
      const tid = typeof rec["tid"] === "number" ? rec["tid"] : 0;
      const oci = typeof rec["origin_call_id"] === "number" ? rec["origin_call_id"] : 0;
      const iface = String(rec["interface"] || "");
      const member = String(rec["member"] || "");
      const seq = typeof rec["seq"] === "number" ? rec["seq"] : 0;
      const ts = typeof rec["ts"] === "number" ? rec["ts"] : 0;

      // T01/T03 + v0.8.0: record (pid, origin_call_id) -> (context_id, tid, interface) for network, script-insert & addEventListener call sites
      if (pid > 0 && oci > 0 && (
        TRACKED_CALL_MEMBERS.has(member) ||
        iface === "XMLHttpRequest" ||
        iface === "HTMLScriptElement" ||
        member === "appendChild" ||
        member === "insertBefore" ||
        isWorkerGlobalInterface(iface)
      )) {
        const stack = Array.isArray(rec["stack"]) && rec["stack"].length > 0 ? (rec["stack"][0] as Rec) : null;
        reg.recordCallContext(pid, oci, {
          context_id: cid,
          tid,
          interface: iface,
          member,
          url: stack ? String(stack["file"] || "") : "",
        });
      }

      // T04 / 9.1: Blob construction
      if (rtype === "construct" && iface === "Blob") {
        const valObj = rec["valueObj"] as Rec | undefined;
        const objId = valObj && typeof valObj["id"] === "string" ? valObj["id"] : "";
        const args = Array.isArray(rec["args"]) ? rec["args"] : [];
        let content = "";
        if (Array.isArray(args[0])) {
          content = (args[0] as unknown[]).map((x) => (typeof x === "string" ? x : "")).join("");
        } else if (typeof args[0] === "string") {
          content = args[0];
        }
        if (objId && content.length > 0) {
          const sha = crypto.createHash("sha256").update(content, "utf8").digest("hex");
          reg.blobsByObjId.set(objId, { text: content, sha256: sha, pid, context_id: cid, origin_call_id: oci, seq, ts });
        }
      }

      // T04 / 9.1: URL.createObjectURL(blob)
      if (member === "createObjectURL" && typeof rec["value"] === "string" && rec["value"].startsWith("blob:")) {
        const blobUrl = rec["value"];
        let blobObjId = "";
        const argObjs = Array.isArray(rec["argObjs"]) ? rec["argObjs"] : [];
        if (argObjs[0] && typeof argObjs[0] === "object" && typeof (argObjs[0] as Rec)["id"] === "string") {
          blobObjId = String((argObjs[0] as Rec)["id"]);
        }
        const args = Array.isArray(rec["args"]) ? rec["args"] : [];
        if (!blobObjId && args[0] && typeof args[0] === "object" && typeof (args[0] as Rec)["id"] === "string") {
          blobObjId = String((args[0] as Rec)["id"]);
        }
        // Fallback: match most recent Blob created in same (pid, context_id) if args[0] is string summary "[Object Blob]"
        let blobMeta = blobObjId ? reg.blobsByObjId.get(blobObjId) : undefined;
        if (!blobMeta) {
          let bestTs = -1;
          for (const [bid, bm] of reg.blobsByObjId) {
            if (bm.pid === pid && bm.context_id === cid && bm.ts <= ts && bm.ts >= bestTs) {
              bestTs = bm.ts;
              blobMeta = bm;
              blobObjId = bid;
            }
          }
        }
        reg.blobsByUrl.set(blobUrl, {
          blob_url: blobUrl,
          blob_obj_id: blobObjId,
          pid,
          context_id: cid,
          origin_call_id: oci,
          seq,
          ts,
          content_text: blobMeta?.text ?? null,
          content_sha256: blobMeta?.sha256 ?? null,
        });
      }

      // 9.1 / 2.1: new Worker(scriptUrl) with distinct worker_instance_id even for shared blob URLs
      if (rtype === "construct" && iface === "Worker") {
        const valObj = rec["valueObj"] as Rec | undefined;
        const objId = valObj && typeof valObj["id"] === "string" ? valObj["id"] : `worker_seq_${seq}`;
        const args = Array.isArray(rec["args"]) ? rec["args"] : [];
        const scriptUrl = typeof args[0] === "string" ? args[0] : "";
        const blobRec = scriptUrl.startsWith("blob:") ? reg.blobsByUrl.get(scriptUrl) : undefined;
        const wi: WorkerInstance = {
          worker_instance_id: `worker:${pid}:${objId}:${reg.workerInstances.length}`,
          object_id: objId,
          pid,
          script_url: scriptUrl,
          status: "constructed_uninitialized",
          constructed_seq: seq,
          constructed_ts: ts,
          terminated_seq: null,
          terminated_ts: null,
          creator_context_id: cid,
          creator_realm_id: cid > 0 ? `${pid}:${cid}` : "",
          creator_call_id: oci,
          creator_realm_kind: "window",
          creator_context_url: "",
          execution_context_id: null,
          execution_realm_id: null,
          execution_context_url: null,
          blob_source: blobRec
            ? {
                sha256: blobRec.content_sha256,
                creator_call_id: blobRec.origin_call_id,
                preview: (blobRec.content_text || "").slice(0, 120),
              }
            : null,
        };
        reg.workerInstances.push(wi);
        reg["workerByObjId"].set(`${pid}:${objId}`, wi);
      }

      // 9.1: worker.terminate()
      if (iface === "Worker" && member === "terminate") {
        const thisObj = rec["thisObj"] as Rec | undefined;
        const objId = thisObj && typeof thisObj["id"] === "string" ? thisObj["id"] : "";
        const wi = objId ? reg["workerByObjId"].get(`${pid}:${objId}`) : undefined;
        if (wi && wi.terminated_seq === null) {
          wi.terminated_seq = seq;
          wi.terminated_ts = ts;
        }
      }
    });
  }

  // 2. Scan jscall/*.jsonl for context_init and call tid/context_id fallback
  for (const p of collectLogFiles(traceRoot, "jscall")) {
    streamLines(p, (line) => {
      const isCtx = line.includes('"context_init"');
      const isNative = line.includes('"native_call"');
      if (!isCtx && !isNative) return;
      let rec: Rec;
      try { rec = JSON.parse(line) as Rec; } catch { return; }
      if (rec["type"] === "context_init") {
        reg.addInit(rec);
      } else if (rec["type"] === "native_call") {
        const pid = typeof rec["pid"] === "number" ? rec["pid"] : 0;
        const oci = typeof rec["origin_call_id"] === "number" ? rec["origin_call_id"] : 0;
        const cid = typeof rec["context_id"] === "number" ? rec["context_id"] : 0;
        const tid = typeof rec["tid"] === "number" ? rec["tid"] : 0;
        const iface = String(rec["interface"] || "");
        const member = String(rec["member"] || "");
        if (pid > 0 && oci > 0 && (TRACKED_CALL_MEMBERS.has(member) || isWorkerGlobalInterface(iface))) {
          reg.recordCallContext(pid, oci, { context_id: cid, tid, interface: iface, member, url: "" });
        }
      }
    });
  }

  // 3. Learn EXACT (pid, documentId) -> Window/iframe realm map from event/*.jsonl (T03)
  for (const ep of collectLogFiles(traceRoot, "event")) {
    streamLines(ep, (line) => {
      if (!line.includes('"documentId"')) return;
      let rec: Rec;
      try { rec = JSON.parse(line) as Rec; } catch { return; }
      const pid = typeof rec["pid"] === "number" ? rec["pid"] : 0;
      if (!pid) return;
      const lt = (rec["listenerTarget"] || rec["target"]) as Rec | undefined;
      if (!lt || typeof lt !== "object") return;
      const docId = typeof lt["documentId"] === "string" ? lt["documentId"] : "";
      if (!docId) return;
      const oci = typeof rec["origin_call_id"] === "number" ? rec["origin_call_id"] : 0;
      if (oci > 0) {
        const hit = reg["callContextByPidCall"].get(`${pid}:${oci}`);
        if (hit && hit.context_id > 0) {
          const exactRealm = reg.lookup(pid, hit.context_id);
          if (exactRealm && exactRealm.realm_kind !== "worker") {
            reg.recordDocIdMapping(pid, docId, exactRealm);
            return;
          }
        }
      }
      if (lt["isWindow"] === true) {
        const hostRealm = reg.primaryHostForPid(pid);
        if (hostRealm) reg.recordDocIdMapping(pid, docId, hostRealm);
      }
    });
  }

  reg.finalize();

  if (_ctxCache.size > 16) {
    const oldest = _ctxCache.keys().next().value;
    if (oldest) _ctxCache.delete(oldest);
  }
  _ctxCache.set(traceRoot, { sig, reg });
  return reg;
}

export function enrichRecordWithRealm(rec: Rec, reg: ContextRegistry): Rec {
  const info = reg.inferForRecord(rec);
  return {
    ...rec,
    execution_context_url: info.execution_context_url,
    frame_url: info.frame_url,
    realm_kind: info.realm_kind,
    ...(info.execution_realm_id ? { execution_realm_id: info.execution_realm_id } : {}),
  };
}

// ---------------------------------------------------------------- P1-1: Scheduler Correlator
export interface ScheduledByInfo {
  kind: "timeout" | "interval" | "event" | "microtask" | "raf" | "script" | "unknown";
  call_id?: number;
  seq?: number;
  delay_ms?: number;
  event_type?: string;
  url?: string;
  line?: number;
  col?: number;
  confidence: "exact" | "inferred";
}

interface TimerSchedule {
  kind: "timeout" | "interval" | "raf" | "microtask";
  pid: number;
  tid: number;
  ts: number;
  delay_ms: number;
  expected_ts: number;
  origin_call_id: number;
  seq: number;
  url: string;
  line: number;
  col: number;
}

interface EventFire {
  pid: number;
  ts: number;
  event_type: string;
  origin_call_id: number;
  seq: number;
  listener_target: string;
}

export interface SchedulerIndex {
  timersByPid: Map<number, TimerSchedule[]>;
  eventsByPid: Map<number, EventFire[]>;
}

const _schedCache = new Map<string, { sig: string; idx: SchedulerIndex }>();

function schedSignature(traceRoot: string): string {
  const parts: string[] = [];
  const runPath = path.join(traceRoot, "run.jsonl");
  if (fs.existsSync(runPath)) {
    try {
      const st = fs.statSync(runPath);
      parts.push(`run:${st.ino}:${st.size}:${st.mtimeMs}`);
    } catch { /* ignore */ }
  }
  for (const p of collectLogFiles(traceRoot, "event")) {
    try {
      const st = fs.statSync(p);
      parts.push(`${path.basename(p)}:${st.ino}:${st.size}:${st.mtimeMs}`);
    } catch { /* ignore */ }
  }
  return parts.join("|");
}

export function loadSchedulerIndex(traceRoot: string): SchedulerIndex {
  const sig = schedSignature(traceRoot);
  const cached = _schedCache.get(traceRoot);
  if (cached && cached.sig === sig) return cached.idx;

  const timersByPid = new Map<number, TimerSchedule[]>();
  const eventsByPid = new Map<number, EventFire[]>();

  const runPath = path.join(traceRoot, "run.jsonl");
  if (fs.existsSync(runPath)) {
    streamLines(runPath, (line) => {
      if (
        !line.includes('"setTimeout"') &&
        !line.includes('"setInterval"') &&
        !line.includes('"requestAnimationFrame"') &&
        !line.includes('"queueMicrotask"')
      ) {
        return;
      }
      let rec: Rec;
      try {
        rec = JSON.parse(line) as Rec;
      } catch {
        return;
      }
      const m = String(rec["member"] || "");
      if (m !== "setTimeout" && m !== "setInterval" && m !== "requestAnimationFrame" && m !== "queueMicrotask") {
        return;
      }
      const pid = typeof rec["pid"] === "number" ? rec["pid"] : 0;
      if (!pid) return;
      const ts = typeof rec["ts"] === "number" ? rec["ts"] : 0;
      const args = Array.isArray(rec["args"]) ? rec["args"] : [];
      const delay = (m === "setTimeout" || m === "setInterval") && typeof args[1] === "number"
        ? Math.max(0, args[1] as number)
        : 0;
      const stack = Array.isArray(rec["stack"]) && rec["stack"].length > 0
        ? (rec["stack"][0] as Rec)
        : null;
      const kind: TimerSchedule["kind"] =
        m === "setTimeout" ? "timeout"
          : m === "setInterval" ? "interval"
            : m === "requestAnimationFrame" ? "raf" : "microtask";
      const entry: TimerSchedule = {
        kind,
        pid,
        tid: typeof rec["tid"] === "number" ? rec["tid"] : 0,
        ts,
        delay_ms: delay,
        expected_ts: ts + delay,
        origin_call_id: typeof rec["origin_call_id"] === "number" ? rec["origin_call_id"] : 0,
        seq: typeof rec["seq"] === "number" ? rec["seq"] : 0,
        url: stack ? String(stack["file"] || "") : "",
        line: stack && typeof stack["line"] === "number" ? stack["line"] : 0,
        col: stack && typeof stack["col"] === "number" ? stack["col"] : 0,
      };
      let list = timersByPid.get(pid);
      if (!list) { list = []; timersByPid.set(pid, list); }
      list.push(entry);
    });
  }

  for (const p of collectLogFiles(traceRoot, "event")) {
    streamLines(p, (line) => {
      if (!line.includes('"eventListenerCalls"') && !line.includes('"listener_call"')) return;
      let rec: Rec;
      try {
        rec = JSON.parse(line) as Rec;
      } catch {
        return;
      }
      if (rec["type"] !== "eventListenerCalls" && rec["kind"] !== "listener_call") return;
      const pid = typeof rec["pid"] === "number" ? rec["pid"] : 0;
      if (!pid) return;
      const lt = rec["listenerTarget"] as Rec | undefined;
      const entry: EventFire = {
        pid,
        ts: typeof rec["ts"] === "number" ? rec["ts"] : 0,
        event_type: String(rec["eventType"] || ""),
        origin_call_id: typeof rec["origin_call_id"] === "number" ? rec["origin_call_id"] : 0,
        seq: typeof rec["seq"] === "number" ? rec["seq"] : 0,
        listener_target: lt && typeof lt["interface"] === "string" ? lt["interface"] : "",
      };
      let list = eventsByPid.get(pid);
      if (!list) { list = []; eventsByPid.set(pid, list); }
      list.push(entry);
    });
  }

  const idx: SchedulerIndex = { timersByPid, eventsByPid };
  if (_schedCache.size > 16) {
    const oldest = _schedCache.keys().next().value;
    if (oldest) _schedCache.delete(oldest);
  }
  _schedCache.set(traceRoot, { sig, idx });
  return idx;
}

export function inferScheduledBy(
  idx: SchedulerIndex,
  pid: number,
  callId: number,
  tsMs: number,
  funcUrl: string,
  funcLine: number,
  funcCol: number,
  funcName: string,
  callKind: string,
): ScheduledByInfo {
  // 1. Exact/near eventListenerCalls match
  const events = idx.eventsByPid.get(pid);
  if (events && tsMs > 0) {
    let bestEv: EventFire | null = null;
    let bestDelta = 15;
    for (const ev of events) {
      if (ev.origin_call_id === callId) {
        bestEv = ev;
        bestDelta = 0;
        break;
      }
      const d = Math.abs(ev.ts - tsMs);
      if (d <= bestDelta && ev.ts <= tsMs + 5) {
        bestDelta = d;
        bestEv = ev;
      }
    }
    if (bestEv) {
      return {
        kind: "event",
        event_type: bestEv.event_type || "unknown",
        seq: bestEv.seq,
        ...(bestEv.origin_call_id ? { call_id: bestEv.origin_call_id } : {}),
        url: funcUrl || undefined,
        line: funcLine || undefined,
        col: funcCol || undefined,
        confidence: bestDelta === 0 ? "exact" : "inferred",
      };
    }
  }

  // 2. Timer / RAF / Microtask match
  const timers = idx.timersByPid.get(pid);
  if (timers && tsMs > 0) {
    let bestTimer: TimerSchedule | null = null;
    let bestErr = Infinity;
    for (const t of timers) {
      if (t.ts > tsMs) continue;
      if (t.origin_call_id === callId) continue;
      let err: number;
      if (t.kind === "interval" && t.delay_ms > 0 && tsMs > t.expected_ts) {
        const elapsed = tsMs - t.ts;
        const rem = elapsed % t.delay_ms;
        err = Math.min(rem, t.delay_ms - rem);
      } else {
        err = Math.abs(tsMs - t.expected_ts);
      }
      const sameUrl = !!(funcUrl && t.url && t.url === funcUrl);
      const maxTol = sameUrl ? 80 : 35;
      const weightedErr = sameUrl ? err * 0.5 : err;
      if (err <= maxTol && weightedErr < bestErr) {
        bestErr = weightedErr;
        bestTimer = t;
      }
    }
    if (bestTimer) {
      return {
        kind: bestTimer.kind,
        call_id: bestTimer.origin_call_id,
        seq: bestTimer.seq,
        delay_ms: bestTimer.delay_ms,
        url: bestTimer.url || undefined,
        line: bestTimer.line || undefined,
        col: bestTimer.col || undefined,
        confidence: "inferred",
      };
    }
  }

  // 3. Top-level script evaluation
  if (funcUrl && (!funcName || funcName === "<anonymous>" || funcName === "") && funcLine <= 2) {
    return {
      kind: "script",
      url: funcUrl,
      line: funcLine,
      col: funcCol,
      confidence: "inferred",
    };
  }

  if (callKind.includes("Native")) {
    return { kind: "unknown", confidence: "inferred" };
  }

  return {
    kind: "unknown",
    ...(funcUrl ? { url: funcUrl, line: funcLine, col: funcCol } : {}),
    confidence: "inferred",
  };
}
