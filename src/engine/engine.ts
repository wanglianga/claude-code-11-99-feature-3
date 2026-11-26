import {
  CHANNEL_LABEL,
  CONCLUSION_LABEL,
  CONTACT_TIMEOUT_MIN,
  FIELD_SEARCH_MIN,
  INSPECTOR_MAX_ACTIVE_TASKS,
  checkCareInvariants,
  evaluateObservation,
  inspectorActiveTask,
  locationNameOf,
} from './care';
import { fmtDateTime, fmtTime } from './format';
import { seedState } from './seed';
import type {
  Assignment,
  CareCase,
  CareConclusion,
  CmdCtx,
  CmdOutcome,
  Command,
  ContactTask,
  Family,
  InvariantResult,
  PendingConfirmation,
  PromiseStatus,
  ProtectionStrategy,
  Receipt,
  ReturnPromise,
  Role,
  Room,
  SearchTask,
  ShelterState,
  VerificationRecord,
} from './types';

/** 本地模拟适配器的异步确认时延（真实毫秒） */
export const CHECKIN_DELAY_REAL_MS = 1200;
export const CHECKOUT_DELAY_REAL_MS = 1500;

export const ROLE_LABEL: Record<Role, string> = {
  receptionist: '接待员',
  duty: '楼层值班员',
  bed_manager: '床位管理员',
  inspector: '现场核查员',
  supervisor: '主管',
};

export const FAMILY_STATUS_LABEL: Record<Family['status'], string> = {
  registered: '待安置',
  draft: '草稿分房',
  confirming: '入住确认中',
  checked_in: '在场在住',
  temp_leave: '暂离在外',
  checked_out: '已退住',
};

export const STRATEGY_LABEL: Record<ProtectionStrategy, string> = {
  keep_room: '原房原床保留',
  capacity: '容量保护（返所换房）',
};

export const PROMISE_STATUS_LABEL: Record<PromiseStatus, string> = {
  active: '有效',
  fulfilled: '已兑现',
  expired_contact: '已逾期·联系核实中',
  cancelled: '已取消',
};

const PERMS: Record<Command['type'], Role[] | 'any'> = {
  RegisterFamily: ['receptionist'],
  CreateDraft: ['receptionist'],
  CancelDraft: ['receptionist'],
  SubmitCheckIn: ['receptionist'],
  RegisterLeave: ['receptionist'],
  ConfirmReturn: ['receptionist'],
  ExtendPromise: ['duty'],
  SubmitCheckout: ['duty'],
  AddTaskNote: ['duty'],
  CloseRoom: ['bed_manager'],
  ReopenRoom: ['bed_manager'],
  AdvanceClock: 'any',
  ResetDemo: 'any',
  FinalizeDue: 'any',
  OpenCareCase: ['receptionist', 'duty'],
  CancelCareCase: ['receptionist', 'duty'],
  StartContact: ['receptionist', 'duty'],
  ResolveContact: ['receptionist', 'duty'],
  FamilySupplementReturn: ['receptionist', 'duty'],
  RecordSighting: ['receptionist', 'duty', 'inspector'],
  UseSightingAsProof: ['receptionist', 'duty', 'supervisor'],
  DispatchSearch: ['receptionist', 'duty'],
  ClaimSearch: ['inspector'],
  SubmitSearchResults: ['inspector'],
  StandDownTarget: ['receptionist', 'duty'],
  CancelSearchTask: ['receptionist', 'duty'],
  FlagCaseConflict: ['receptionist', 'duty', 'inspector'],
  SupervisorCloseCase: ['supervisor'],
  SupervisorDecision: ['supervisor'],
};

// ---------------------------------------------------------------------------
// 派生计算（纯函数，UI 与引擎共用同一口径）
// ---------------------------------------------------------------------------

export function familyById(state: ShelterState, id: string): Family {
  const f = state.families.find((x) => x.id === id);
  if (!f) throw new Error(`家庭不存在: ${id}`);
  return f;
}

export function roomById(state: ShelterState, id: string): Room {
  const r = state.rooms.find((x) => x.id === id);
  if (!r) throw new Error(`房间不存在: ${id}`);
  return r;
}

export interface RoomBuckets {
  capacity: number;
  /** 实际在场（已确认入住） */
  present: number;
  /** 入住确认中（已预占，未计入在场） */
  confirming: number;
  /** 保护中（有效返所承诺占用） */
  protected: number;
  /** 草稿占用（仅展示，不参与分配） */
  drafts: number;
  /** 可分配 = 容量 - 在场 - 确认中 - 保护中 */
  allocatable: number;
}

export function roomBuckets(state: ShelterState, roomId: string): RoomBuckets {
  const room = roomById(state, roomId);
  let present = 0;
  let confirming = 0;
  let protectedBeds = 0;
  let drafts = 0;
  for (const f of state.families) {
    if (f.status === 'checked_in' && f.currentRoomId === roomId) present += f.size;
  }
  for (const a of state.assignments) {
    if (a.roomId !== roomId) continue;
    if (a.status === 'confirming') confirming += a.beds;
    else if (a.status === 'draft_open') drafts += a.beds;
  }
  for (const p of state.promises) {
    if (p.roomId === roomId && (p.status === 'active' || p.status === 'expired_contact')) {
      protectedBeds += p.beds;
    }
  }
  const allocatable =
    room.status === 'open' ? Math.max(0, room.capacity - present - confirming - protectedBeds) : 0;
  return { capacity: room.capacity, present, confirming, protected: protectedBeds, drafts, allocatable };
}

/** 有效返所承诺（含逾期未归仍受保护的） */
export function activePromiseOf(state: ShelterState, familyId: string): ReturnPromise | undefined {
  return state.promises.find(
    (p) => p.familyId === familyId && (p.status === 'active' || p.status === 'expired_contact'),
  );
}

export function openDraftOf(state: ShelterState, familyId: string): Assignment | undefined {
  return state.assignments.find((a) => a.familyId === familyId && a.status === 'draft_open');
}

export function latestStaleDraftOf(state: ShelterState, familyId: string): Assignment | undefined {
  const list = state.assignments.filter((a) => a.familyId === familyId && a.status === 'draft_stale');
  return list.sort((a, b) => b.createdAt - a.createdAt)[0];
}

export function pendingOf(
  state: ShelterState,
  familyId: string,
  kind?: PendingConfirmation['kind'],
): PendingConfirmation | undefined {
  return state.pending.find((p) => p.familyId === familyId && (!kind || p.kind === kind));
}

export function openTaskOf(state: ShelterState, familyId: string): ContactTask | undefined {
  return state.contactTasks.find((t) => t.familyId === familyId && t.status === 'open');
}

/**
 * 房间资格核验：容量、整组不可拆、无障碍、共房同意须同时满足。
 * 返回问题列表，空数组表示可分配。extraProtected 用于关房重规划的模拟。
 */
export function eligibility(
  state: ShelterState,
  family: Family,
  room: Room,
  extraProtected?: Record<string, number>,
): string[] {
  const issues: string[] = [];
  if (room.status !== 'open') issues.push(`房间${room.name}已临时关闭`);
  if (family.size > room.capacity)
    issues.push(`整组${family.size}人超过${room.name}容量${room.capacity}床，家庭不可拆分`);
  if (family.needsAccessible && !room.accessible)
    issues.push(`需要无障碍设施，${room.name}为普通房`);
  const b = roomBuckets(state, room.id);
  const extra = extraProtected?.[room.id] ?? 0;
  const avail = room.capacity - b.present - b.confirming - b.protected - extra;
  if (family.size > avail)
    issues.push(
      `${room.name}可分配${Math.max(0, avail)}床 < ${family.size}人（在场${b.present}/确认中${b.confirming}/保护中${b.protected + extra}）`,
    );
  const others = new Set<string>();
  for (const f of state.families) {
    if (f.status === 'checked_in' && f.currentRoomId === room.id && f.id !== family.id) others.add(f.id);
  }
  for (const p of state.promises) {
    if (
      p.roomId === room.id &&
      (p.status === 'active' || p.status === 'expired_contact') &&
      p.familyId !== family.id
    )
      others.add(p.familyId);
  }
  for (const a of state.assignments) {
    if (a.roomId === room.id && a.status === 'confirming' && a.familyId !== family.id) others.add(a.familyId);
  }
  if (others.size > 0) {
    if (!family.coRoomConsent) issues.push(`家庭未同意共房，${room.name}内已有其他家庭或返所保护`);
    for (const oid of others) {
      const of = state.families.find((f) => f.id === oid);
      if (of && !of.coRoomConsent) issues.push(`${room.name}内「${of.name}」未同意共房`);
    }
  }
  return issues;
}

/** 候选房间列表：可分配的排前，其次无障碍匹配，再按可分配床数排序 */
export function suggestRooms(
  state: ShelterState,
  family: Family,
): { room: Room; issues: string[] }[] {
  return state.rooms
    .map((room) => ({ room, issues: eligibility(state, family, room) }))
    .sort((a, b) => {
      const ae = a.issues.length === 0 ? 0 : 1;
      const be = b.issues.length === 0 ? 0 : 1;
      if (ae !== be) return ae - be;
      const am = a.room.accessible === family.needsAccessible ? 0 : 1;
      const bm = b.room.accessible === family.needsAccessible ? 0 : 1;
      if (am !== bm) return am - bm;
      return roomBuckets(state, b.room.id).allocatable - roomBuckets(state, a.room.id).allocatable;
    });
}

/** 单条承诺当前是否仍能按家庭整组兑现 */
export function promiseIssues(state: ShelterState, p: ReturnPromise): string[] {
  const fam = familyById(state, p.familyId);
  const room = state.rooms.find((r) => r.id === p.roomId);
  if (!room) return ['保护房间不存在'];
  const issues: string[] = [];
  if (room.status !== 'open') issues.push(`保护房间${room.name}已临时关闭`);
  if (fam.needsAccessible && !room.accessible)
    issues.push(`${fam.name}需要无障碍设施，${room.name}不具备`);
  const others = new Set<string>();
  for (const f of state.families) {
    if (f.status === 'checked_in' && f.currentRoomId === room.id && f.id !== fam.id) others.add(f.id);
  }
  for (const q of state.promises) {
    if (q.id !== p.id && q.roomId === room.id && (q.status === 'active' || q.status === 'expired_contact'))
      others.add(q.familyId);
  }
  for (const a of state.assignments) {
    if (a.roomId === room.id && a.status === 'confirming' && a.familyId !== fam.id) others.add(a.familyId);
  }
  if (others.size > 0) {
    if (!fam.coRoomConsent) issues.push(`${fam.name}未同意共房`);
    for (const oid of others) {
      const of = state.families.find((f) => f.id === oid);
      if (of && !of.coRoomConsent) issues.push(`${room.name}内「${of.name}」未同意共房`);
    }
  }
  const b = roomBuckets(state, room.id);
  if (b.present + b.confirming + b.protected > room.capacity) issues.push(`${room.name}容量被突破`);
  return issues;
}

export type { InvariantResult };

/** 全所核对：家庭唯一位置、容量、承诺可兑现、人数口径一致、不自动搬动 */
export function checkInvariants(state: ShelterState): InvariantResult[] {
  const results: InvariantResult[] = [];

  const locBad: string[] = [];
  for (const f of state.families) {
    const activeAssign = state.assignments.filter(
      (a) => a.familyId === f.id && (a.status === 'active' || a.status === 'confirming'),
    );
    const activeProm = state.promises.filter(
      (p) => p.familyId === f.id && (p.status === 'active' || p.status === 'expired_contact'),
    );
    if (f.status === 'checked_in' && activeAssign.length !== 1)
      locBad.push(`${f.name}:在住但有效入住记录=${activeAssign.length}`);
    if (f.status === 'confirming' && activeAssign.length !== 1)
      locBad.push(`${f.name}:确认中但记录=${activeAssign.length}`);
    if (f.status === 'temp_leave' && activeProm.length !== 1)
      locBad.push(`${f.name}:暂离但有效承诺=${activeProm.length}`);
    if (f.status === 'temp_leave' && activeAssign.length > 0)
      locBad.push(`${f.name}:暂离却仍有入住记录`);
    if ((f.status === 'checked_in' || f.status === 'confirming') && activeProm.length > 0)
      locBad.push(`${f.name}:在场却仍有返所承诺`);
    if (
      (f.status === 'registered' || f.status === 'draft' || f.status === 'checked_out') &&
      (activeAssign.length > 0 || activeProm.length > 0)
    )
      locBad.push(`${f.name}:${FAMILY_STATUS_LABEL[f.status]}却仍有床位记录`);
  }
  results.push({
    name: '家庭唯一位置',
    ok: locBad.length === 0,
    detail: locBad.join('；') || '每个家庭在任一时刻只有一个确定位置（在住房间 / 暂离承诺 / 待安置）',
  });

  const capBad = state.rooms
    .map((r) => ({ r, b: roomBuckets(state, r.id) }))
    .filter((x) => x.b.present + x.b.confirming + x.b.protected > x.r.capacity)
    .map(
      (x) =>
        `${x.r.name}: 在场${x.b.present}+确认中${x.b.confirming}+保护${x.b.protected} > 容量${x.r.capacity}`,
    );
  results.push({
    name: '房间容量不被突破',
    ok: capBad.length === 0,
    detail: capBad.join('；') || '所有房间：在场 + 确认中 + 保护中 ≤ 容量',
  });

  const promBad: string[] = [];
  for (const p of state.promises) {
    if (p.status !== 'active' && p.status !== 'expired_contact') continue;
    const iss = promiseIssues(state, p);
    if (iss.length) promBad.push(`${familyById(state, p.familyId).name}: ${iss.join('、')}`);
  }
  results.push({
    name: '返所承诺可按家庭整组兑现',
    ok: promBad.length === 0,
    detail: promBad.join('；') || '全部有效承诺的保护容量完整、房间资格满足',
  });

  const byFam = state.families.filter((f) => f.status === 'checked_in').reduce((s, f) => s + f.size, 0);
  const byRoom = state.rooms.reduce((s, r) => s + roomBuckets(state, r.id).present, 0);
  results.push({
    name: '实际在场人数一致',
    ok: byFam === byRoom,
    detail: `家庭口径 ${byFam} 人 ＝ 房间口径 ${byRoom} 人`,
  });

  const moveBad = state.families
    .filter((f) => f.status === 'checked_in')
    .filter((f) => {
      const a = state.assignments.find((x) => x.familyId === f.id && x.status === 'active');
      return !a || a.roomId !== f.currentRoomId;
    })
    .map((f) => f.name);
  results.push({
    name: '已入住家庭未被自动搬动',
    ok: moveBad.length === 0,
    detail: moveBad.length ? `异常：${moveBad.join('、')}` : '在住家庭的入住记录与其房间一致，系统不做自动搬动',
  });

  results.push(...checkCareInvariants(state));

  return results;
}

// ---------------------------------------------------------------------------
// 命令处理（在调用方提供的 IndexedDB 事务内同步执行）
// ---------------------------------------------------------------------------

function uid(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `id-${Math.random().toString(36).slice(2)}`;
}

function clone(s: ShelterState): ShelterState {
  return structuredClone(s);
}

type ReceiptSink = (kind: string, summary: string, lines?: string[], extra?: Partial<Receipt>) => Receipt;

function addReceipt(
  state: ShelterState,
  kind: string,
  actor: string,
  summary: string,
  lines: string[] = [],
  extra?: Partial<Receipt>,
): Receipt {
  const seq = ++state.seqCounter;
  const r: Receipt = { seq, id: `R${seq}`, at: state.virtualNow, kind, actor, summary, lines, ...extra };
  state.receipts.push(r);
  if (state.receipts.length > 500) state.receipts.splice(0, state.receipts.length - 500);
  return r;
}

function summarize(state: ShelterState, cmd: Command): string {
  const famName = (id: string) => state.families.find((f) => f.id === id)?.name ?? id;
  const roomName = (id: string) => state.rooms.find((r) => r.id === id)?.name ?? id;
  switch (cmd.type) {
    case 'RegisterFamily':
      return `登记家庭「${cmd.input.name}」`;
    case 'CreateDraft':
      return `草稿分房 ${famName(cmd.familyId)} → ${roomName(cmd.roomId)}`;
    case 'CancelDraft':
      return '取消草稿';
    case 'SubmitCheckIn':
      return '提交入住确认';
    case 'RegisterLeave':
      return `暂离登记 ${famName(cmd.familyId)}`;
    case 'ConfirmReturn':
      return `返所确认 ${famName(cmd.familyId)}`;
    case 'ExtendPromise':
      return `承诺延期 ${famName(cmd.familyId)}`;
    case 'SubmitCheckout':
      return `核实退住 ${famName(cmd.familyId)}`;
    case 'AddTaskNote':
      return '联系任务备注';
    case 'CloseRoom':
      return `临时关闭房间 ${roomName(cmd.roomId)}`;
    case 'ReopenRoom':
      return `重开房间 ${roomName(cmd.roomId)}`;
    case 'AdvanceClock':
      return '推进演示时间';
    case 'ResetDemo':
      return '重置演示数据';
    case 'FinalizeDue':
      return '异步确认结算';
    case 'OpenCareCase':
      return '建立人员关怀核查案件';
    case 'CancelCareCase':
      return '取消关怀案件';
    case 'StartContact':
      return '启动联系人联络';
    case 'ResolveContact':
      return '提交联络结果';
    case 'FamilySupplementReturn':
      return '家属补报返所';
    case 'RecordSighting':
      return '登记目击线索';
    case 'UseSightingAsProof':
      return '以目击记录认定当前位置';
    case 'DispatchSearch':
      return '派发公共区域查找任务';
    case 'ClaimSearch':
      return '核查员领取查找任务';
    case 'SubmitSearchResults':
      return '提交逐人查找回执';
    case 'StandDownTarget':
      return '撤销单名对象查找';
    case 'CancelSearchTask':
      return '取消/收回查找任务';
    case 'FlagCaseConflict':
      return '标记证据冲突并交主管';
    case 'SupervisorCloseCase':
      return '主管结案';
    case 'SupervisorDecision':
      return '主管冲突裁决';
  }
}

export function applyCommand(prev: ShelterState, cmd: Command, ctx: CmdCtx): CmdOutcome {
  if (cmd.type === 'ResetDemo') {
    const fresh = seedState();
    const r = addReceipt(fresh, 'reset', ROLE_LABEL[ctx.role], '演示数据已重置为初始场景', []);
    return { state: fresh, receipts: [r], changed: true };
  }

  // 幂等：同一 commandId 只生效一次，重复提交返回重复回执
  const seen = prev.commandLog.find((e) => e.commandId === cmd.commandId);
  if (seen) {
    const state = clone(prev);
    const r = addReceipt(
      state,
      'duplicate_submission',
      ROLE_LABEL[ctx.role],
      `重复提交已幂等忽略：${seen.summary}`,
      [`原回执：${seen.receiptIds.join('、') || '（无）'}`, '同一 commandId 的命令只会生效一次，状态未发生变化'],
      { duplicateOf: seen.receiptIds[0] },
    );
    state.version++;
    return { state, receipts: [r], changed: true };
  }

  const state = clone(prev);
  const receipts: Receipt[] = [];
  const R: ReceiptSink = (kind, summary, lines = [], extra) => {
    const r = addReceipt(state, kind, ROLE_LABEL[ctx.role], summary, lines, extra);
    receipts.push(r);
    return r;
  };

  const error = dispatch(state, cmd, ctx, R);
  // 每次变更后重核所有有效草稿：失效草稿保留输入并说明冲突
  revalidateDrafts(state, R);

  const mutated = receipts.length > 0 || !!error;
  if (!mutated) return { state: prev, receipts: [], changed: false };

  state.version++;
  state.commandLog.push({
    commandId: cmd.commandId,
    at: state.virtualNow,
    ok: !error,
    summary: summarize(state, cmd),
    receiptIds: receipts.map((r) => r.id),
  });
  if (state.commandLog.length > 300) state.commandLog.splice(0, state.commandLog.length - 300);
  return { state, receipts, error, changed: true };
}

function dispatch(state: ShelterState, cmd: Command, ctx: CmdCtx, R: ReceiptSink): string | undefined {
  const perm = PERMS[cmd.type];
  if (perm !== 'any' && !perm.includes(ctx.role)) {
    return `当前角色（${ROLE_LABEL[ctx.role]}）无权执行此操作，需要：${perm.map((r) => ROLE_LABEL[r]).join('或')}`;
  }
  switch (cmd.type) {
    case 'RegisterFamily':
      return hRegisterFamily(state, cmd, R);
    case 'CreateDraft':
      return hCreateDraft(state, cmd, R);
    case 'CancelDraft':
      return hCancelDraft(state, cmd, R);
    case 'SubmitCheckIn':
      return hSubmitCheckIn(state, cmd, ctx, R);
    case 'RegisterLeave':
      return hRegisterLeave(state, cmd, R);
    case 'ConfirmReturn':
      return hConfirmReturn(state, cmd, R);
    case 'ExtendPromise':
      return hExtendPromise(state, cmd, R);
    case 'SubmitCheckout':
      return hSubmitCheckout(state, cmd, ctx, R);
    case 'AddTaskNote':
      return hAddTaskNote(state, cmd, R);
    case 'CloseRoom':
      return hCloseRoom(state, cmd, R);
    case 'ReopenRoom':
      return hReopenRoom(state, cmd, R);
    case 'AdvanceClock':
      return hAdvanceClock(state, cmd, R);
    case 'FinalizeDue':
      return hFinalizeDue(state, ctx, R);
    case 'OpenCareCase':
      return hOpenCareCase(state, cmd, ctx, R);
    case 'CancelCareCase':
      return hCancelCareCase(state, cmd, ctx, R);
    case 'StartContact':
      return hStartContact(state, cmd, ctx, R);
    case 'ResolveContact':
      return hResolveContact(state, cmd, ctx, R);
    case 'FamilySupplementReturn':
      return hFamilySupplementReturn(state, cmd, ctx, R);
    case 'RecordSighting':
      return hRecordSighting(state, cmd, ctx, R);
    case 'UseSightingAsProof':
      return hUseSightingAsProof(state, cmd, ctx, R);
    case 'DispatchSearch':
      return hDispatchSearch(state, cmd, ctx, R);
    case 'ClaimSearch':
      return hClaimSearch(state, cmd, ctx, R);
    case 'SubmitSearchResults':
      return hSubmitSearchResults(state, cmd, ctx, R);
    case 'StandDownTarget':
      return hStandDownTarget(state, cmd, ctx, R);
    case 'CancelSearchTask':
      return hCancelSearchTask(state, cmd, ctx, R);
    case 'FlagCaseConflict':
      return hFlagCaseConflict(state, cmd, ctx, R);
    case 'SupervisorCloseCase':
      return hSupervisorCloseCase(state, cmd, ctx, R);
    case 'SupervisorDecision':
      return hSupervisorDecision(state, cmd, ctx, R);
    default:
      return '未知命令';
  }
}

// ---------------------------------------------------------------------------
// 各命令处理器：返回错误文案（可能已附带状态变更，如草稿失效标记），undefined 表示成功
// ---------------------------------------------------------------------------

function hRegisterFamily(
  state: ShelterState,
  cmd: Extract<Command, { type: 'RegisterFamily' }>,
  R: ReceiptSink,
): string | undefined {
  const { name, size, needsAccessible, coRoomConsent, consentRoomChange } = cmd.input;
  if (!name.trim()) return '家庭名称不能为空';
  if (!Number.isInteger(size) || size < 1 || size > 20) return '家庭人数须为 1-20 的整数';
  const fam: Family = {
    id: uid(),
    name: name.trim(),
    size,
    needsAccessible,
    coRoomConsent,
    consentRoomChange,
    status: 'registered',
  };
  state.families.push(fam);
  R('family_registered', `已登记：${fam.name}（${fam.size}人）`, [
    `无障碍需求：${needsAccessible ? '需要' : '不需要'}；共房：${coRoomConsent ? '同意' : '不同意'}；返所换房：${consentRoomChange ? '同意' : '不同意'}`,
    '家庭已加入待安置列表，可创建分房草稿（草稿不占正式床位）',
  ]);
  return undefined;
}

function hCreateDraft(
  state: ShelterState,
  cmd: Extract<Command, { type: 'CreateDraft' }>,
  R: ReceiptSink,
): string | undefined {
  const fam = familyById(state, cmd.familyId);
  if (fam.status !== 'registered')
    return `当前状态（${FAMILY_STATUS_LABEL[fam.status]}）不能创建分房草稿`;
  if (openDraftOf(state, fam.id)) return '该家庭已存在未处理的草稿';
  const room = roomById(state, cmd.roomId);
  const issues = eligibility(state, fam, room);
  if (issues.length) return `草稿未通过资格核验：${issues.join('；')}`;
  const a: Assignment = {
    id: uid(),
    familyId: fam.id,
    roomId: room.id,
    beds: fam.size,
    kind: 'draft',
    status: 'draft_open',
    createdAt: state.virtualNow,
  };
  state.assignments.push(a);
  fam.status = 'draft';
  R('draft_created', `草稿分房：${fam.name}（${fam.size}人）→ ${room.name}房`, [
    '草稿不占正式床位，现场入住确认后才计入实际在场人数',
  ]);
  return undefined;
}

function hCancelDraft(
  state: ShelterState,
  cmd: Extract<Command, { type: 'CancelDraft' }>,
  R: ReceiptSink,
): string | undefined {
  const a = state.assignments.find((x) => x.id === cmd.assignmentId);
  if (!a || (a.status !== 'draft_open' && a.status !== 'draft_stale')) return '草稿不存在或已不可取消';
  const fam = familyById(state, a.familyId);
  a.status = 'draft_cancelled';
  if (fam.status === 'draft') fam.status = 'registered';
  R('draft_cancelled', `草稿已取消：${fam.name}`, []);
  return undefined;
}

function hSubmitCheckIn(
  state: ShelterState,
  cmd: Extract<Command, { type: 'SubmitCheckIn' }>,
  ctx: CmdCtx,
  R: ReceiptSink,
): string | undefined {
  const a = state.assignments.find((x) => x.id === cmd.assignmentId);
  if (!a) return '草稿不存在';
  const fam = familyById(state, a.familyId);
  if (a.status === 'draft_stale')
    return `草稿已失效：${a.conflictReason ?? ''}。原输入已保留在失效草稿中，可修改后重新创建。`;
  if (a.status !== 'draft_open') return '该草稿当前状态不能提交入住确认';
  const room = roomById(state, a.roomId);
  // 提交时在事务内重新核对房间资格（并发下另一标签可能已先占床）
  const issues = eligibility(state, fam, room);
  if (issues.length) {
    a.status = 'draft_stale';
    a.conflictReason = issues.join('；');
    if (fam.status === 'draft') fam.status = 'registered';
    R('draft_stale', `草稿失效：${fam.name} → ${room.name}房`, [
      `冲突原因：${a.conflictReason}`,
      '草稿输入已保留，可在床位变化后重试或改房',
    ]);
    return `提交时事务重核未通过：${a.conflictReason}`;
  }
  a.status = 'confirming';
  fam.status = 'confirming';
  state.pending.push({
    id: uid(),
    kind: 'checkin',
    familyId: fam.id,
    assignmentId: a.id,
    submittedAtReal: ctx.realNow,
    resolveAtReal: ctx.realNow + CHECKIN_DELAY_REAL_MS,
    atVirtual: state.virtualNow,
    actor: ctx.role,
  });
  R(
    'checkin_submitted',
    `入住确认已提交：${fam.name}（${fam.size}人）→ ${room.name}房`,
    ['本地模拟适配器进行异步现场核实（约1秒），完成后才计入实际在场人数；确认中床位已预占'],
    { pending: true },
  );
  return undefined;
}

function hRegisterLeave(
  state: ShelterState,
  cmd: Extract<Command, { type: 'RegisterLeave' }>,
  R: ReceiptSink,
): string | undefined {
  const fam = familyById(state, cmd.familyId);
  if (fam.status !== 'checked_in') return '仅在场在住家庭可登记暂离';
  if (pendingOf(state, fam.id, 'checkout')) return '退住核实进行中，不能登记暂离';
  if (cmd.expectedReturnAt <= state.virtualNow) return '预计返所时间须晚于当前演示时间';
  const originRoom = roomById(state, fam.currentRoomId!);
  const endActive = (reason: string) => {
    const a = state.assignments.find((x) => x.familyId === fam.id && x.status === 'active');
    if (a) {
      a.status = 'ended';
      a.endedAt = state.virtualNow;
      a.endReason = reason;
    }
  };

  if (cmd.strategy === 'keep_room') {
    endActive('暂离（原房原床保留）');
    const p: ReturnPromise = {
      id: uid(),
      familyId: fam.id,
      strategy: 'keep_room',
      roomId: originRoom.id,
      originRoomId: originRoom.id,
      beds: fam.size,
      expectedReturnAt: cmd.expectedReturnAt,
      status: 'active',
      createdAt: state.virtualNow,
    };
    state.promises.push(p);
    fam.status = 'temp_leave';
    fam.currentRoomId = undefined;
    R('leave_registered', `暂离登记：${fam.name}（${fam.size}人）外出，预计 ${fmtTime(cmd.expectedReturnAt)} 返所`, [
      `原房${originRoom.name}原床保留 ${fam.size} 床（保护中，不参与分配）`,
      '实际在场人数已减少，但住宿关系未结束，返所权保持有效',
    ]);
    return undefined;
  }

  // 容量保护：家庭须事先同意返所换房
  if (!fam.consentRoomChange) return '该家庭未事先同意返所换房，不能采用容量保护策略';
  if (!cmd.protectionRoomId) return '请选择用于返所安排的保护房间';
  const proom = roomById(state, cmd.protectionRoomId);
  if (proom.id === originRoom.id) return '容量保护需选择不同房间；如需留在原房请选择「原房原床保留」';
  const issues = eligibility(state, fam, proom);
  if (issues.length) return `保护房间资格核验未通过：${issues.join('；')}`;
  endActive('暂离（容量保护，释放原房）');
  const p: ReturnPromise = {
    id: uid(),
    familyId: fam.id,
    strategy: 'capacity',
    roomId: proom.id,
    originRoomId: originRoom.id,
    beds: fam.size,
    expectedReturnAt: cmd.expectedReturnAt,
    status: 'active',
    createdAt: state.virtualNow,
  };
  state.promises.push(p);
  fam.status = 'temp_leave';
  fam.currentRoomId = undefined;
  R('leave_registered', `暂离登记：${fam.name}（${fam.size}人）外出，预计 ${fmtTime(cmd.expectedReturnAt)} 返所`, [
    `家庭已同意返所换房：原${originRoom.name}房床位已释放，已在${proom.name}房保护 ${fam.size} 床作为返所安排`,
    `返所时将安排至${proom.name}房，须向返所家庭说明新房`,
  ]);
  return undefined;
}

function hConfirmReturn(
  state: ShelterState,
  cmd: Extract<Command, { type: 'ConfirmReturn' }>,
  R: ReceiptSink,
): string | undefined {
  const fam = familyById(state, cmd.familyId);
  if (fam.status !== 'temp_leave') return '家庭不处于暂离状态';
  if (pendingOf(state, fam.id, 'checkout')) return '退住核实进行中，无法办理返所';
  const p = activePromiseOf(state, fam.id);
  if (!p) return '无有效返所承诺（可能已被核实退住）';
  const room = roomById(state, p.roomId);
  if (room.status !== 'open') return `保护房间${room.name}已临时关闭，请先由床位管理员重开或调整保护安排`;
  const origin = roomById(state, p.originRoomId);
  state.assignments.push({
    id: uid(),
    familyId: fam.id,
    roomId: room.id,
    beds: fam.size,
    kind: 'checkin',
    status: 'active',
    createdAt: state.virtualNow,
    confirmedAt: state.virtualNow,
  });
  fam.status = 'checked_in';
  fam.currentRoomId = room.id;
  p.status = 'fulfilled';
  p.fulfilledAt = state.virtualNow;
  const task = openTaskOf(state, fam.id);
  if (task) {
    task.status = 'resolved';
    task.resolution = '家庭已返所';
    task.resolvedAt = state.virtualNow;
  }
  // 关怀案件：前台返所确认是强位置证据，但仍由主管结案；不自动撤销共享查找任务
  for (const c of state.careCases.filter((x) => x.familyId === fam.id && isCareActive(x))) {
    const rec = careTimeline(c, state.virtualNow, {
      kind: 'frontdesk_return',
      source: '前台返所确认',
      text: `${fam.name}已到前台完成返所报到，保护床位按原规则转为在场`,
      admissible: true,
      fresh: true,
    });
    c.currentVerification = rec;
    c.status = 'pending_supervisor';
    c.nextAction = '本人已返所报到：请主管核对后结案；如有在途查找/联络请立即收回（共享任务注意其他案件）';
  }
  const lines =
    p.strategy === 'capacity'
      ? [
          `返所换房说明：原${origin.name}房 → 现${room.name}房（家庭事先已同意返所换房），请向返所家庭说明新房位置`,
          `保护床位 ${p.beds} 床已转为实际在场`,
        ]
      : [`返回原房${room.name}原床 ${p.beds} 床，承诺已兑现`];
  R('return_confirmed', `返所确认：${fam.name}（${fam.size}人）已回到${room.name}房`, lines);
  return undefined;
}

function hExtendPromise(
  state: ShelterState,
  cmd: Extract<Command, { type: 'ExtendPromise' }>,
  R: ReceiptSink,
): string | undefined {
  const fam = familyById(state, cmd.familyId);
  const p = activePromiseOf(state, fam.id);
  if (!p) return '无有效返所承诺';
  if (cmd.newExpectedReturnAt <= state.virtualNow) return '新的预计返所时间须晚于当前演示时间';
  const wasExpired = p.status === 'expired_contact';
  p.expectedReturnAt = cmd.newExpectedReturnAt;
  p.status = 'active';
  const task = openTaskOf(state, fam.id);
  if (task) {
    task.status = 'resolved';
    task.resolution = `已延期至 ${fmtTime(cmd.newExpectedReturnAt)}`;
    task.resolvedAt = state.virtualNow;
  }
  R('promise_extended', `返所承诺已延期：${fam.name} → 预计 ${fmtTime(cmd.newExpectedReturnAt)} 返所`, [
    wasExpired ? '逾期联系任务已随之解决，床位继续保护' : '床位继续保护',
  ]);
  return undefined;
}

function hSubmitCheckout(
  state: ShelterState,
  cmd: Extract<Command, { type: 'SubmitCheckout' }>,
  ctx: CmdCtx,
  R: ReceiptSink,
): string | undefined {
  const fam = familyById(state, cmd.familyId);
  if (fam.status !== 'checked_in' && fam.status !== 'temp_leave')
    return '仅在住或暂离家庭可办理退住';
  if (pendingOf(state, fam.id, 'checkout')) return '退住核实已在进行中';
  if (pendingOf(state, fam.id, 'checkin')) return '入住确认进行中，无法同时退住';
  state.pending.push({
    id: uid(),
    kind: 'checkout',
    familyId: fam.id,
    submittedAtReal: ctx.realNow,
    resolveAtReal: ctx.realNow + CHECKOUT_DELAY_REAL_MS,
    atVirtual: state.virtualNow,
    actor: ctx.role,
  });
  R(
    'checkout_submitted',
    `退住核实已提交：${fam.name}`,
    ['楼层值班员核实中（本地模拟适配器异步确认）；核实完成后结束返所权并释放床位'],
    { pending: true },
  );
  return undefined;
}

function hAddTaskNote(
  state: ShelterState,
  cmd: Extract<Command, { type: 'AddTaskNote' }>,
  R: ReceiptSink,
): string | undefined {
  const t = state.contactTasks.find((x) => x.id === cmd.taskId);
  if (!t || t.status !== 'open') return '联系任务不存在或已解决';
  if (!cmd.note.trim()) return '备注不能为空';
  t.notes.push(`${fmtDateTime(state.virtualNow)} ${cmd.note.trim()}`);
  const fam = familyById(state, t.familyId);
  R('task_note', `联系任务备注：${fam.name}`, [cmd.note.trim()]);
  return undefined;
}

function hCloseRoom(
  state: ShelterState,
  cmd: Extract<Command, { type: 'CloseRoom' }>,
  R: ReceiptSink,
): string | undefined {
  const room = roomById(state, cmd.roomId);
  if (room.status === 'closed') return '房间已处于关闭状态';
  const present = state.families.filter((f) => f.status === 'checked_in' && f.currentRoomId === room.id);
  if (present.length)
    return `房间${room.name}尚有在场家庭（${present.map((f) => f.name).join('、')}），已入住家庭不得被自动搬走，无法关闭`;
  const confirming = state.assignments.filter((a) => a.roomId === room.id && a.status === 'confirming');
  if (confirming.length) return `房间${room.name}有入住确认进行中，无法关闭`;
  const keepPromises = state.promises.filter(
    (p) => p.roomId === room.id && (p.status === 'active' || p.status === 'expired_contact') && p.strategy === 'keep_room',
  );
  if (keepPromises.length)
    return `房间${room.name}存在「原房原床」返所承诺（${keepPromises
      .map((p) => familyById(state, p.familyId).name)
      .join('、')}），相关家庭未选择换房，关闭将无法兑现返所权`;

  // 容量保护承诺：尝试整组迁移到其他房间（保护可迁移，已入住家庭不可迁移）
  const capPromises = state.promises.filter(
    (p) => p.roomId === room.id && (p.status === 'active' || p.status === 'expired_contact') && p.strategy === 'capacity',
  );
  const extra: Record<string, number> = {};
  const moves: { p: ReturnPromise; to: Room }[] = [];
  for (const p of capPromises) {
    const fam = familyById(state, p.familyId);
    const candidates = state.rooms
      .filter((r) => r.id !== room.id && r.status === 'open')
      .map((r) => ({ r, issues: eligibility(state, fam, r, extra) }))
      .filter((x) => x.issues.length === 0)
      .sort((a, b) => roomBuckets(state, b.r.id).allocatable - roomBuckets(state, a.r.id).allocatable);
    if (!candidates.length)
      return `无法关闭：返所承诺无法整组兑现——${fam.name}需${p.beds}床${fam.needsAccessible ? '（需无障碍）' : ''}，其他房间均不满足；房间保持开放`;
    const to = candidates[0].r;
    extra[to.id] = (extra[to.id] ?? 0) + p.beds;
    moves.push({ p, to });
  }
  for (const m of moves) m.p.roomId = m.to.id;
  room.status = 'closed';
  room.closedReason = cmd.reason || '临时关闭';
  const lines: string[] = [];
  for (const m of moves)
    lines.push(
      `返所保护迁移：${familyById(state, m.p.familyId).name} ${m.p.beds}床 → ${m.to.name}房（返所时须向家庭说明新房）`,
    );
  for (const d of state.assignments.filter((a) => a.roomId === room.id && a.status === 'draft_open')) {
    d.status = 'draft_stale';
    d.conflictReason = `房间${room.name}已临时关闭`;
    const f = familyById(state, d.familyId);
    if (f.status === 'draft') f.status = 'registered';
    lines.push(`草稿失效：${f.name} → ${room.name}房（输入已保留）`);
  }
  R('room_closed', `房间${room.name}已临时关闭（${room.closedReason}）`, lines);
  return undefined;
}

function hReopenRoom(
  state: ShelterState,
  cmd: Extract<Command, { type: 'ReopenRoom' }>,
  R: ReceiptSink,
): string | undefined {
  const room = roomById(state, cmd.roomId);
  if (room.status !== 'closed') return '房间未处于关闭状态';
  room.status = 'open';
  room.closedReason = undefined;
  R('room_reopened', `房间${room.name}已重新开放`, ['返所保护不自动迁回，保持当前承诺安排']);
  return undefined;
}

function hAdvanceClock(
  state: ShelterState,
  cmd: Extract<Command, { type: 'AdvanceClock' }>,
  R: ReceiptSink,
): string | undefined {
  if (cmd.toVirtual <= state.virtualNow) return '演示时间只能向前推进';
  state.virtualNow = cmd.toVirtual;
  R('clock_advanced', `演示时间推进至 ${fmtDateTime(cmd.toVirtual)}`, []);
  // 到期未归：只产生联系核实任务，不自动认定退住，床位继续保护
  for (const p of state.promises.filter(
    (x) => x.status === 'active' && x.expectedReturnAt < state.virtualNow,
  )) {
    p.status = 'expired_contact';
    const fam = familyById(state, p.familyId);
    state.contactTasks.push({
      id: uid(),
      familyId: fam.id,
      promiseId: p.id,
      createdAt: state.virtualNow,
      status: 'open',
      notes: [],
    });
    R('promise_expired', `返所承诺到期未归：${fam.name}（约定 ${fmtTime(p.expectedReturnAt)} 返所）`, [
      '已生成联系核实任务；按规则不自动认定退住，床位继续保护，返所权保持有效',
    ]);
  }
  return undefined;
}

function hFinalizeDue(state: ShelterState, ctx: CmdCtx, R: ReceiptSink): string | undefined {
  const due = state.pending.filter((p) => p.resolveAtReal <= ctx.realNow);
  for (const p of due) {
    state.pending.splice(state.pending.indexOf(p), 1);
    if (p.kind === 'checkin') finalizeCheckin(state, p, R);
    else finalizeCheckout(state, p, R);
  }
  return undefined;
}

function finalizeCheckin(state: ShelterState, p: PendingConfirmation, R: ReceiptSink): void {
  const a = state.assignments.find((x) => x.id === p.assignmentId);
  if (!a || a.status !== 'confirming') return; // 多标签重复结算的幂等保护
  const fam = familyById(state, p.familyId);
  const room = roomById(state, a.roomId);
  if (room.status !== 'open') {
    a.status = 'draft_stale';
    a.conflictReason = `房间${room.name}已临时关闭`;
    fam.status = 'registered';
    R('checkin_failed', `入住确认失败：${fam.name} → ${room.name}房`, [
      `冲突原因：${a.conflictReason}`,
      '草稿输入已保留，可修改后重试',
    ]);
    return;
  }
  a.status = 'active';
  a.confirmedAt = state.virtualNow;
  fam.status = 'checked_in';
  fam.currentRoomId = room.id;
  R('checkin_confirmed', `现场入住确认完成：${fam.name}（${fam.size}人）入住${room.name}房`, [
    '已计入实际在场人数',
  ]);
}

function finalizeCheckout(state: ShelterState, p: PendingConfirmation, R: ReceiptSink): void {
  const fam = familyById(state, p.familyId);
  if (fam.status === 'checked_out') return; // 幂等保护
  const a = state.assignments.find((x) => x.familyId === fam.id && x.status === 'active');
  if (a) {
    a.status = 'ended';
    a.endedAt = state.virtualNow;
    a.endReason = '核实退住';
  }
  const prom = activePromiseOf(state, fam.id);
  if (prom) {
    prom.status = 'cancelled';
    prom.cancelledAt = state.virtualNow;
  }
  fam.status = 'checked_out';
  fam.currentRoomId = undefined;
  const task = openTaskOf(state, fam.id);
  if (task) {
    task.status = 'resolved';
    task.resolution = '已核实退住';
    task.resolvedAt = state.virtualNow;
  }
  for (const c of state.careCases.filter((x) => x.familyId === fam.id && isCareActive(x))) {
    careTimeline(c, state.virtualNow, {
      kind: 'supervisor',
      source: '退住核实结算',
      text: '退住已经楼层值班员异步核实完成，床位权利按原规则结束；关怀案件待主管结案',
      admissible: true,
      fresh: true,
    });
    c.status = 'pending_supervisor';
    c.nextAction = '退住已核实：请主管以「已核实退住」结论结案';
  }
  R('checkout_confirmed', `退住核实完成：${fam.name}`, [
    '返所权已结束，占用/保护床位已释放，住宿关系终止',
  ]);
}

/** 每次变更后重核有效草稿：失效的标记冲突原因并保留输入 */
function revalidateDrafts(state: ShelterState, R: ReceiptSink): void {
  for (const a of state.assignments.filter((x) => x.status === 'draft_open')) {
    const fam = familyById(state, a.familyId);
    const room = roomById(state, a.roomId);
    const issues = eligibility(state, fam, room);
    if (issues.length) {
      a.status = 'draft_stale';
      a.conflictReason = issues.join('；');
      if (fam.status === 'draft') fam.status = 'registered';
      R('draft_stale', `草稿失效：${fam.name} → ${room.name}房`, [
        `冲突原因：${a.conflictReason}`,
        '草稿输入已保留，可修改后重试',
      ]);
    }
  }
}

// ===========================================================================
// 人员级关怀核查子域
// ===========================================================================

function isCareActive(c: CareCase): boolean {
  return c.status === 'open' || c.status === 'pending_supervisor' || c.status === 'awaiting_supervisor';
}

function careCaseById(state: ShelterState, caseId: string): CareCase | undefined {
  return state.careCases.find((c) => c.id === caseId);
}

function careTimeline(
  c: CareCase,
  at: number,
  init: Omit<VerificationRecord, 'id' | 'at'>,
): VerificationRecord {
  const rec: VerificationRecord = { id: uid(), at, ...init };
  c.timeline.push(rec);
  if (c.timeline.length > 200) c.timeline.splice(0, c.timeline.length - 200);
  return rec;
}

/** 任务对象全部有结论/撤销后收尾；否则保持在办（共享任务部分完成） */
function recomputeSearchTask(t: SearchTask, at: number): SearchTask['status'] {
  if (t.status === 'open' || t.status === 'claimed') {
    if (!t.targets.some((x) => x.state === 'pending')) {
      if (t.entries.length > 0) {
        t.status = 'completed';
        t.completedAt = at;
      } else {
        t.status = 'cancelled';
        t.cancelledAt = at;
        if (!t.cancelReason) t.cancelReason = '全部核查对象已撤销/取消';
      }
    }
  }
  return t.status;
}

/** 联络说法与时效内现场找到记录直接冲突时，升级主管 */
function raiseConflictIfNeeded(state: ShelterState, c: CareCase, at: number): boolean {
  const fieldFound = c.timeline.some((r) => r.kind === 'field_found' && r.admissible);
  const offsiteClaim = state.contactAttempts.some(
    (a) => c.contactAttemptIds.includes(a.id) && a.claim?.kind === 'offsite_with_family',
  );
  if (fieldFound && offsiteClaim && c.status !== 'awaiting_supervisor' && c.status !== 'closed') {
    c.status = 'awaiting_supervisor';
    c.conflictSummary = '联系人称人员与其在一起/在外地，与“当前在公共区域找到本人”的现场回执直接冲突';
    c.nextAction = '证据冲突：已交主管继续核实，结案前不得对外发布位置';
    careTimeline(c, at, {
      kind: 'system',
      source: '冲突检测',
      text: c.conflictSummary,
      conflict: true,
      admissible: false,
    });
    return true;
  }
  return false;
}

function hOpenCareCase(
  state: ShelterState,
  cmd: Extract<Command, { type: 'OpenCareCase' }>,
  ctx: CmdCtx,
  R: ReceiptSink,
): string | undefined {
  const person = state.people.find((p) => p.id === cmd.personId);
  if (!person) return '核查人员不存在';
  const fam = familyById(state, person.familyId);
  if (fam.status === 'checked_out') return `${person.name}已核实退住，无需再开关怀核查案件`;
  const existing = state.careCases.find((c) => c.personId === person.id && isCareActive(c));
  if (existing) return `${person.name}已有进行中的核查案件 ${existing.code}，不能重复立案`;

  let contact = cmd.agreedContact;
  if (!contact && fam.contactName) {
    contact = {
      name: fam.contactName,
      relation: fam.contactRelation ?? '家属',
      channel: fam.contactChannel ?? 'phone',
      phone: fam.contactPhone ?? '',
    };
  }
  if (!contact || !contact.name.trim() || !contact.phone.trim())
    return '请补全家属约定联系人姓名与联系方式（每案必须保存约定联系方式）';

  const promise = activePromiseOf(state, fam.id);
  const code = `C${++state.caseSeq}`;
  const c: CareCase = {
    id: uid(),
    code,
    personId: person.id,
    familyId: fam.id,
    reason: '',
    openedAt: state.virtualNow,
    openedBy: ROLE_LABEL[ctx.role],
    promiseId: promise?.id,
    expectedReturnAt: promise?.expectedReturnAt,
    agreedContact: contact,
    dispatchMode: cmd.dispatchMode,
    contactTimeoutMin: CONTACT_TIMEOUT_MIN,
    status: 'open',
    nextAction: '',
    timeline: [],
    contactAttemptIds: [],
    searchTaskIds: [],
  };
  c.reason =
    cmd.reason?.trim() ||
    (promise
      ? `家庭暂离后约定 ${fmtTime(promise.expectedReturnAt)} 返所，现已超过约定返所时刻仍未报到；接待员办理人员级关怀核查。逾期不自动按退住处理，床位继续按原承诺保护。`
      : `接待员发起人员级关怀核查：当前未能核实 ${person.name} 的位置与安全。`);

  // 带入最后已知目击（可能是旧记录：只作为去向线索，不证明当前安全）
  const sight = state.sightings
    .filter((s) => s.personId === person.id)
    .sort((a, b) => b.observedAt - a.observedAt)[0];
  if (sight) {
    c.lastKnownWhereabouts = sight.locationName;
    c.lastKnownAt = sight.observedAt;
    c.lastKnownSource = sight.source;
    const ev = evaluateObservation(sight.observedAt, state.virtualNow);
    careTimeline(c, state.virtualNow, {
      kind: 'last_known',
      source: sight.source,
      text: `最后已知去向：${sight.locationName}，观察于 ${fmtDateTime(sight.observedAt)}（${sight.note ?? '目击记录'}）${
        ev.admissible ? '' : '。该记录不是核查当日，只能作为历史线索，不能证明当前已找到'
      }`,
      whereabouts: sight.locationName,
      observedAt: sight.observedAt,
      fresh: ev.fresh,
      admissible: false,
    });
  }

  c.nextAction =
    cmd.dispatchMode === 'contact_first'
      ? `先联系约定联系人 ${contact!.name}（${CHANNEL_LABEL[contact!.channel]} ${contact!.phone}）；${CONTACT_TIMEOUT_MIN} 分钟仍未核实再派现场公共区域查找`
      : `同时开展：联系 ${contact!.name} + 派发公共区域查找（全所仅 2 名核查员，注意人手容量）`;

  state.careCases.push(c);
  R('care_case_opened', `关怀核查案件 ${code}：${person.name}（${fam.name}）`, [
    c.reason,
    `约定联系方式：${contact!.name}（${contact!.relation}）· ${CHANNEL_LABEL[contact!.channel]} ${contact!.phone}`,
    sight
      ? `最后已核实去向：${sight.locationName} · ${fmtDateTime(sight.observedAt)}（旧目击仅作线索，不能据此认定当前安全）`
      : '暂无历史目击记录',
    `派单方式：${cmd.dispatchMode === 'contact_first' ? '先联络后现场（超时再派）' : '联络与现场并行'}`,
    '案件结束前不自动退住，床位权利遵循原入住/承诺规则',
  ]);
  return undefined;
}

function hCancelCareCase(
  state: ShelterState,
  cmd: Extract<Command, { type: 'CancelCareCase' }>,
  ctx: CmdCtx,
  R: ReceiptSink,
): string | undefined {
  const c = careCaseById(state, cmd.caseId);
  if (!c) return '案件不存在';
  if (c.status === 'closed' || c.status === 'cancelled') return '案件已结束，不能重复取消';
  if (!cmd.reason.trim()) return '取消案件必须填写原因（如误建、重复立案、对象无需核查）';

  c.status = 'cancelled';
  c.cancelledAt = state.virtualNow;
  c.cancelReason = cmd.reason.trim();
  c.nextAction = '';
  careTimeline(c, state.virtualNow, {
    kind: 'system',
    source: ROLE_LABEL[ctx.role],
    text: `案件经确认取消：${c.cancelReason}。取消不等于核实安全结论，床位权利不受本操作改变。`,
  });
  for (const aid of c.contactAttemptIds) {
    const a = state.contactAttempts.find((x) => x.id === aid);
    if (a?.status === 'in_progress') a.status = 'stopped_case_closed';
  }

  // 关键规则：只摘除本案在共享任务中的对象，绝不因取消一案而撤掉另一案仍需要的任务
  const stillRunning: string[] = [];
  for (const t of state.searchTasks) {
    if (!t.caseIds.includes(c.id)) continue;
    const tg = t.targets.find((x) => x.caseId === c.id);
    if (tg && tg.state === 'pending') {
      tg.state = 'stood_down';
    }
    recomputeSearchTask(t, state.virtualNow);
    if (t.status === 'open' || t.status === 'claimed') stillRunning.push(t.locationName);
  }

  R('care_case_cancelled', `案件 ${c.code} 已取消：${personNameOf(state, c.personId)}`, [
    `原因：${c.cancelReason}`,
    stillRunning.length
      ? `共享查找任务仍在执行（${stillRunning.join('、')}），因为关联的其他案件仍需要，未被撤销`
      : '本案关联的在途任务对象已一并收回/收尾',
    '床位保护与返所承诺保持原状',
  ]);
  return undefined;
}

function personNameOf(state: ShelterState, personId: string): string {
  return state.people.find((p) => p.id === personId)?.name ?? personId;
}

function hStartContact(
  state: ShelterState,
  cmd: Extract<Command, { type: 'StartContact' }>,
  ctx: CmdCtx,
  R: ReceiptSink,
): string | undefined {
  const c = careCaseById(state, cmd.caseId);
  if (!c || !isCareActive(c)) return '案件不存在或已结束';
  if (c.status === 'pending_supervisor') return '已取得可结案证据，等待主管确认，无需重复联络';
  const channel = cmd.channel ?? c.agreedContact.channel;
  const id = uid();
  state.contactAttempts.push({
    id,
    caseId: c.id,
    channel,
    target: `${c.agreedContact.name} ${c.agreedContact.phone}`,
    initiatedAt: state.virtualNow,
    status: 'in_progress',
  });
  c.contactAttemptIds.push(id);
  c.nextAction = `正在通过${CHANNEL_LABEL[channel]}联系 ${c.agreedContact.name}（${c.agreedContact.phone}）：记录“1 分钟本人确认”或“${c.contactTimeoutMin} 分钟无回应”等结果`;
  R('contact_started', `开始联络：${c.code} · ${c.agreedContact.name}`, [
    `渠道：${CHANNEL_LABEL[channel]}；约定联系方式：${c.agreedContact.phone}`,
    '联系失败只会升级下一动作，不会自动发布个人位置或向外部发送消息',
  ]);
  return undefined;
}

function hResolveContact(
  state: ShelterState,
  cmd: Extract<Command, { type: 'ResolveContact' }>,
  ctx: CmdCtx,
  R: ReceiptSink,
): string | undefined {
  const a = state.contactAttempts.find((x) => x.id === cmd.attemptId);
  if (!a) return '联络记录不存在';
  if (a.status !== 'in_progress') return '该次联络已有结果，不能重复提交；如需再次联络请新建一次联络';
  const c = careCaseById(state, a.caseId);
  if (!c || !isCareActive(c)) return '案件已结束，联络结果不再受理';
  const at = cmd.at ?? state.virtualNow;
  a.finishedAt = at;
  a.status = cmd.status;
  if (cmd.claim) a.claim = cmd.claim;
  if (cmd.note?.trim()) a.note = cmd.note.trim();
  const pname = personNameOf(state, c.personId);

  if (cmd.status === 'self_confirmed') {
    const whereabouts = cmd.claim?.claimedWhereabouts?.trim() || '本人在联络中确认当前安全';
    const rec = careTimeline(c, at, {
      kind: 'contact_self',
      source: `${CHANNEL_LABEL[a.channel]}·本人当前确认`,
      text: cmd.note?.trim() || `联系到${pname}本人，即时确认其当前位置与安全`,
      whereabouts,
      admissible: true,
      fresh: true,
    });
    c.currentVerification = rec;
    if (c.status !== 'awaiting_supervisor') c.status = 'pending_supervisor';
    c.nextAction = '已取得本人当前确认：请主管确认后结案；如有现场任务在途请立即收回（共享任务勿影响其他案件）';
    R('contact_self_confirmed', `联络成功·本人当前确认：${c.code} ${pname}`, [
      `确认时刻：${fmtDateTime(at)}；${whereabouts}`,
      '案件进入主管确认；并行派出的在途查找需要显式收回',
    ]);
    return undefined;
  }

  if (cmd.status === 'reached_claim') {
    const text = cmd.claim?.text?.trim() || cmd.note?.trim() || '联系人转述了人员情况';
    careTimeline(c, at, {
      kind: 'contact_claim',
      source: `${CHANNEL_LABEL[a.channel]}·约定联系人 ${c.agreedContact.name} 转述`,
      text: `联系人说法：${text}（转述不能单独证明人员当前位置，待核实）`,
      whereabouts: cmd.claim?.claimedWhereabouts,
      admissible: false,
      fresh: true,
    });
    c.nextAction = '联系人说法仅为待核实信息：请继续联系本人或派现场核对；若与现场当前记录冲突，将交主管裁决';
    const conflict = raiseConflictIfNeeded(state, c, at);
    R('contact_claim', `已联系约定联系人但仅获转述：${c.code}`, [
      `说法：${text}`,
      conflict ? '该说法与现场记录冲突，案件已升级主管继续核实' : '转述不作为当前位置结论，继续核实',
    ]);
    return undefined;
  }

  // no_answer / failed：只升级下一动作
  const label = cmd.status === 'no_answer' ? `${c.contactTimeoutMin} 分钟无回应` : '联络失败';
  careTimeline(c, at, {
    kind: 'system',
    source: `${CHANNEL_LABEL[a.channel]}·${label}`,
    text: cmd.note?.trim() || `约定联系人${label}`,
    admissible: false,
  });
  c.nextAction =
    c.dispatchMode === 'contact_first'
      ? `联络${label}：下一动作升级为派发公共区域现场查找（样例检查约 ${FIELD_SEARCH_MIN} 分钟）。系统不会自动发布个人位置，也不向外部发送消息`
      : `联络${label}：并行的公共区域查找继续，以核查员逐人回执为准；不自动发布位置或对外发消息`;
  R('contact_failed', `联络${label}：${c.code} ${pname}`, [
    '仅升级案件下一动作（建议派现场核查），未发布任何个人位置，未向外部发送消息',
  ]);
  return undefined;
}

function hFamilySupplementReturn(
  state: ShelterState,
  cmd: Extract<Command, { type: 'FamilySupplementReturn' }>,
  ctx: CmdCtx,
  R: ReceiptSink,
): string | undefined {
  const c = careCaseById(state, cmd.caseId);
  if (!c || !isCareActive(c)) return '案件不存在或已结束';
  if (!cmd.text.trim()) return '请填写家属补报内容';
  const at = cmd.at ?? state.virtualNow;
  careTimeline(c, at, {
    kind: 'family_report',
    source: `家属补报·${c.agreedContact.name}`,
    text: `家属补报返所：${cmd.text.trim()}（事后补报仅为说法，不自动改写人员当前位置，须以前台返所确认或现场核实为准）`,
    admissible: false,
    fresh: true,
  });
  c.nextAction = '已收到家属补报“返所”：该信息不自动生效，请核对本人是否已到所并办理前台确认返所，或派现场核实';
  R('family_supplement_return', `家属补报返所：${c.code}`, [
    cmd.text.trim(),
    '补报不直接改变位置/床位；完成前台「确认返所」后床位才按原规则转回在场',
  ]);
  return undefined;
}

function hRecordSighting(
  state: ShelterState,
  cmd: Extract<Command, { type: 'RecordSighting' }>,
  ctx: CmdCtx,
  R: ReceiptSink,
): string | undefined {
  const person = state.people.find((p) => p.id === cmd.personId);
  if (!person) return '人员不存在';
  const observedAt = cmd.observedAt ?? state.virtualNow;
  if (observedAt > state.virtualNow + 60_000) return '目击观察时间不能晚于当前演示时间';
  const locationName = cmd.locationName?.trim() || locationNameOf(cmd.locationId);
  const s = {
    id: uid(),
    personId: person.id,
    locationId: cmd.locationId,
    locationName,
    observedAt,
    recordedAt: state.virtualNow,
    source: cmd.source?.trim() || ROLE_LABEL[ctx.role],
    note: cmd.note?.trim(),
  };
  state.sightings.push(s);
  // 同步为该人员在办案件的“最后已知去向”
  for (const c of state.careCases.filter((x) => x.personId === person.id && isCareActive(x))) {
    if (!c.lastKnownAt || observedAt >= c.lastKnownAt) {
      c.lastKnownWhereabouts = locationName;
      c.lastKnownAt = observedAt;
      c.lastKnownSource = s.source;
    }
    const ev = evaluateObservation(observedAt, state.virtualNow);
    careTimeline(c, state.virtualNow, {
      kind: 'sighting_lead',
      source: s.source,
      text: `新目击线索：${locationName}，观察于 ${fmtDateTime(observedAt)}${ev.admissible ? '（核查当日）' : '（非核查当日，只能作历史线索）'}`,
      whereabouts: locationName,
      observedAt,
      fresh: ev.fresh,
      admissible: false,
    });
  }
  R('sighting_recorded', `登记目击：${person.name} · ${locationName}`, [
    `观察时间 ${fmtDateTime(observedAt)}；提交时间 ${fmtDateTime(state.virtualNow)}`,
  ]);
  return undefined;
}

function hUseSightingAsProof(
  state: ShelterState,
  cmd: Extract<Command, { type: 'UseSightingAsProof' }>,
  ctx: CmdCtx,
  R: ReceiptSink,
): string | undefined {
  const c = careCaseById(state, cmd.caseId);
  if (!c || !isCareActive(c)) return '案件不存在或已结束';
  const s = state.sightings.find((x) => x.id === cmd.sightingId);
  if (!s) return '目击记录不存在';
  if (s.personId !== c.personId) return '该目击记录不属于本案核查对象';
  const ev = evaluateObservation(s.observedAt, state.virtualNow);
  const rec = careTimeline(c, state.virtualNow, {
    kind: 'sighting_lead',
    source: `尝试据目击认定·${s.source}`,
    text: ev.admissible
      ? `据今日目击认定当前位置：${s.locationName}（观察 ${fmtDateTime(s.observedAt)}）`
      : `试图凭旧目击认定“今日已找到/安全返回”：${s.locationName}，观察于 ${fmtDateTime(s.observedAt)}。${ev.reason}`,
    whereabouts: s.locationName,
    observedAt: s.observedAt,
    fresh: ev.fresh,
    admissible: ev.admissible,
  });
  if (!ev.admissible) {
    R('proof_rejected', `旧目击不能证明当前已找到：${c.code}`, [
      `目击观察时间：${fmtDateTime(s.observedAt)}；当前核查时间：${fmtDateTime(state.virtualNow)}`,
      ev.reason ?? '观察已过时',
      '案件继续核查，位置与床位状态均不变',
    ]);
    return ev.reason ?? '该目击记录已过时，不能作为当前结论';
  }
  c.currentVerification = rec;
  c.status = 'pending_supervisor';
  c.nextAction = '今日目击已作为时效内位置核实：待主管确认结案';
  R('proof_accepted', `今日目击已采纳为当前核实：${c.code}`, [`${s.locationName} · ${fmtTime(s.observedAt)}`]);
  return undefined;
}

function hDispatchSearch(
  state: ShelterState,
  cmd: Extract<Command, { type: 'DispatchSearch' }>,
  ctx: CmdCtx,
  R: ReceiptSink,
): string | undefined {
  const ids = Array.from(new Set(cmd.caseIds));
  if (ids.length === 0) return '请至少选择一个核查案件';
  const cases: CareCase[] = [];
  for (const id of ids) {
    const c = careCaseById(state, id);
    if (!c) return '案件不存在';
    if (!isCareActive(c)) return `案件 ${c.code} 已结束，不能再派查找`;
    cases.push(c);
  }
  // 先联络策略的派单门禁：已有失败/无回应/转述结果，或已超过联络超时时刻
  for (const c of cases) {
    if (c.dispatchMode !== 'contact_first') continue;
    const finishedContact = state.contactAttempts.some(
      (a) =>
        c.contactAttemptIds.includes(a.id) &&
        (a.status === 'no_answer' || a.status === 'failed' || a.status === 'reached_claim'),
    );
    const timeoutElapsed = state.virtualNow - c.openedAt >= c.contactTimeoutMin * 60_000;
    if (!finishedContact && !timeoutElapsed) {
      return `案件 ${c.code} 采用「先联络，超时再派现场」：联络尚无失败/超时结果，且立案未满 ${c.contactTimeoutMin} 分钟，暂不派现场以避免无谓走访；可先记录联络结果或等待超时`;
    }
  }

  const locationName = cmd.locationName?.trim() || locationNameOf(cmd.locationId);
  const t: SearchTask = {
    id: uid(),
    locationId: cmd.locationId,
    locationName,
    caseIds: cases.map((c) => c.id),
    targets: cases.map((c) => ({ caseId: c.id, personId: c.personId, state: 'pending' as const })),
    status: 'open',
    createdAt: state.virtualNow,
    createdBy: ROLE_LABEL[ctx.role],
    plannedMinutes: cmd.plannedMinutes ?? FIELD_SEARCH_MIN,
    dueAt: state.virtualNow + (cmd.plannedMinutes ?? FIELD_SEARCH_MIN) * 60_000,
    entries: [],
  };
  state.searchTasks.push(t);
  for (const c of cases) {
    c.searchTaskIds.push(t.id);
    c.nextAction = `「${locationName}」查找任务已派发，待两名核查员之一领取（每人同时只在办一项）；须逐人提交找到/未找到/无法辨认回执`;
  }
  const names = cases.map((c) => personNameOf(state, c.personId)).join('、');
  R('search_dispatched', `派发公共区域查找：${locationName}（${names}）`, [
    cases.length > 1 ? `一项任务关联 ${cases.length} 个案件，核查员只需走访一趟，但回执必须逐人标明结果` : '单案查找任务',
    `预计检查 ${t.plannedMinutes} 分钟；任务进入待领取队列，全所仅 2 名核查员且还要办理其他住户请求`,
  ]);
  return undefined;
}

function hClaimSearch(
  state: ShelterState,
  cmd: Extract<Command, { type: 'ClaimSearch' }>,
  ctx: CmdCtx,
  R: ReceiptSink,
): string | undefined {
  const t = state.searchTasks.find((x) => x.id === cmd.taskId);
  if (!t) return '查找任务不存在';
  const inspector = state.inspectors.find((i) => i.id === cmd.inspectorId);
  if (!inspector) return '核查员不存在';
  if (t.status !== 'open') {
    const who = state.inspectors.find((i) => i.id === t.claimedBy)?.name ?? '他人';
    return t.status === 'claimed' ? `任务已被 ${who} 领取，不能重复领取` : `任务已${t.status === 'completed' ? '完成' : '取消'}`;
  }
  const busy = inspectorActiveTask(state, inspector.id);
  if (busy) {
    return `${inspector.name} 已在办「${busy.locationName}」查找任务（每名核查员同时最多 ${INSPECTOR_MAX_ACTIVE_TASKS} 项，全所仅 ${state.inspectors.length} 名现场核查员），请先提交回执；其手头还有其他住户请求 ${inspector.otherRequests.length} 件`;
  }
  t.status = 'claimed';
  t.claimedBy = inspector.id;
  t.claimedAt = state.virtualNow;
  R('search_claimed', `${inspector.name} 领取任务：${t.locationName}`, [
    `逐人核查对象：${t.targets.map((tg) => personNameOf(state, tg.personId)).join('、')}`,
    `预计 ${t.plannedMinutes} 分钟；离线也可先记录观察时间，恢复后补传回执`,
  ]);
  return undefined;
}

function hSubmitSearchResults(
  state: ShelterState,
  cmd: Extract<Command, { type: 'SubmitSearchResults' }>,
  ctx: CmdCtx,
  R: ReceiptSink,
): string | undefined {
  const t = state.searchTasks.find((x) => x.id === cmd.taskId);
  if (!t) return '查找任务不存在';
  if (t.status === 'cancelled') return '任务已取消，不能再提交回执';
  if (t.status === 'completed') return '任务已完成；如需补充核查请新建查找任务';
  if (t.status !== 'claimed') return '任务尚未被领取：请先由核查员领取再提交结果';
  const inspectorId = cmd.inspectorId ?? t.claimedBy;
  if (!inspectorId || inspectorId !== t.claimedBy) {
    const who = state.inspectors.find((i) => i.id === t.claimedBy)?.name ?? '领取人';
    return `只有领取该任务的 ${who} 可以提交回执`;
  }
  if (cmd.results.length === 0) return '请至少提交一名人员的结果';
  const submittedAt = cmd.submittedAt ?? state.virtualNow;

  // 先整体校验，避免半批无效写入
  for (const rr of cmd.results) {
    const tg = t.targets.find((x) => x.caseId === rr.caseId);
    if (!tg) return '回执包含不属于本任务的案件对象';
    const observedAt = rr.observedAt ?? submittedAt;
    if (observedAt > submittedAt + 60_000) return '观察时间不能晚于提交时间';
  }

  const warnings: string[] = [];
  const summaryParts: string[] = [];
  for (const rr of cmd.results) {
    const tg = t.targets.find((x) => x.caseId === rr.caseId)!;
    const c = careCaseById(state, rr.caseId);
    if (!c) continue;
    const observedAt = rr.observedAt ?? submittedAt;
    const ev = evaluateObservation(observedAt, submittedAt);
    const entry = {
      id: uid(),
      caseId: rr.caseId,
      personId: tg.personId,
      outcome: rr.outcome,
      observedAt,
      submittedAt,
      inspectorId,
      note: rr.note?.trim() || undefined,
      fresh: ev.fresh,
      admissible: ev.admissible,
      staleReason: ev.admissible ? undefined : ev.reason,
    };
    t.entries.push(entry);
    tg.state = 'result';
    tg.latestEntryId = entry.id;
    tg.outcome = rr.outcome;
    const pname = personNameOf(state, tg.personId);
    summaryParts.push(`${pname}：${({ found: '实际找到', not_found: '未找到', unidentified: '无法辨认' } as const)[rr.outcome]}`);

    if (rr.outcome === 'found' && ev.admissible) {
      const rec = careTimeline(c, submittedAt, {
        kind: 'field_found',
        source: `现场回执·${state.inspectors.find((i) => i.id === inspectorId)?.name ?? '核查员'}`,
        text: rr.note?.trim() || `在${t.locationName}实际找到本人`,
        whereabouts: t.locationName,
        observedAt,
        fresh: true,
        admissible: true,
      });
      c.currentVerification = rec;
      const conflict = raiseConflictIfNeeded(state, c, submittedAt);
      if (!conflict && c.status === 'open') {
        c.status = 'pending_supervisor';
        c.nextAction = `现场已于 ${fmtTime(observedAt)} 在${t.locationName}找到本人：待主管确认结案；请同步收回该对象仍在途的其他任务`;
      }
    } else if (rr.outcome === 'found') {
      careTimeline(c, submittedAt, {
        kind: 'field_found',
        source: `补传回执·${state.inspectors.find((i) => i.id === inspectorId)?.name ?? '核查员'}`,
        text: `补传“找到”回执：${t.locationName}，观察 ${fmtDateTime(observedAt)}，提交 ${fmtDateTime(submittedAt)}。${ev.reason}`,
        whereabouts: t.locationName,
        observedAt,
        fresh: false,
        admissible: false,
      });
      warnings.push(`${pname} 的“找到”回执观察时间非核查当日，不能证明今天已找到，案件继续核查`);
      c.nextAction = '补传回执的观察时间已过时：不能据此认定当前位置，请重新安排当日现场核实';
    } else if (rr.outcome === 'not_found') {
      careTimeline(c, submittedAt, {
        kind: 'field_result',
        source: `现场回执·${state.inspectors.find((i) => i.id === inspectorId)?.name ?? '核查员'}`,
        text: `在${t.locationName}公共区域检查：未找到本人（观察 ${fmtTime(observedAt)}，提交 ${fmtTime(submittedAt)}）${rr.note ? `；${rr.note}` : ''}`,
        whereabouts: t.locationName,
        observedAt,
        fresh: ev.fresh,
        admissible: ev.admissible,
      });
      if (c.status === 'open')
        c.nextAction = `已查${t.locationName}未找到：请改查其他公共区域、继续联络约定联系人，或报主管升级核实`;
    } else {
      careTimeline(c, submittedAt, {
        kind: 'field_result',
        source: `现场回执·${state.inspectors.find((i) => i.id === inspectorId)?.name ?? '核查员'}`,
        text: `在${t.locationName}看到疑似人员但无法辨认（观察 ${fmtTime(observedAt)}，提交 ${fmtTime(submittedAt)}）${rr.note ? `；${rr.note}` : ''}`,
        whereabouts: t.locationName,
        observedAt,
        fresh: ev.fresh,
        admissible: ev.admissible,
      });
      if (c.status === 'open')
        c.nextAction = '现场人员无法辨认：请近距核对特征/证件、安排家属或熟悉住户辨认，必要时改派核查员';
    }
  }

  const newStatus = recomputeSearchTask(t, submittedAt);
  const remaining = t.targets.filter((x) => x.state === 'pending').length;
  const lines = [
    ...summaryParts,
    `观察时间与提交时间均已留痕（本次提交 ${fmtDateTime(submittedAt)}）`,
  ];
  if (remaining > 0) lines.push(`共享任务部分完成：仍有 ${remaining} 人未结论，任务保留给原核查员继续，不影响已提交结果`);
  if (newStatus === 'completed') lines.push('全部对象均有逐人回执，任务完成');
  lines.push(...warnings);
  R(remaining > 0 ? 'search_partial' : 'search_receipt', `查找回执：${t.locationName}`, lines);
  return undefined;
}

function hStandDownTarget(
  state: ShelterState,
  cmd: Extract<Command, { type: 'StandDownTarget' }>,
  ctx: CmdCtx,
  R: ReceiptSink,
): string | undefined {
  const t = state.searchTasks.find((x) => x.id === cmd.taskId);
  if (!t || (t.status !== 'open' && t.status !== 'claimed')) return '任务不在执行中';
  const tg = t.targets.find((x) => x.caseId === cmd.caseId);
  if (!tg) return '任务中没有该案件对象';
  if (tg.state !== 'pending') return '该对象已有结论或已撤销，无需重复操作';
  if (!cmd.reason.trim()) return '请填写撤销/收回原因';
  tg.state = 'stood_down';
  const c = careCaseById(state, cmd.caseId);
  if (c) {
    careTimeline(c, state.virtualNow, {
      kind: 'system',
      source: ROLE_LABEL[ctx.role],
      text: `在「${t.locationName}」任务中撤销对 ${personNameOf(state, tg.personId)} 的查找：${cmd.reason.trim()}`,
    });
  }
  recomputeSearchTask(t, state.virtualNow);
  R('target_stood_down', `收回单名对象查找：${t.locationName} · ${personNameOf(state, tg.personId)}`, [
    cmd.reason.trim(),
    t.status === 'claimed' || t.status === 'open' ? '任务仍保留，继续核查其他对象' : '该任务已无待核查对象，随之收尾',
  ]);
  return undefined;
}

function hCancelSearchTask(
  state: ShelterState,
  cmd: Extract<Command, { type: 'CancelSearchTask' }>,
  ctx: CmdCtx,
  R: ReceiptSink,
): string | undefined {
  const t = state.searchTasks.find((x) => x.id === cmd.taskId);
  if (!t) return '查找任务不存在';
  if (t.status !== 'open' && t.status !== 'claimed') return '任务已结束，无需取消';
  if (!cmd.reason.trim()) return '取消任务必须填写原因（如本人已联络确认/已返所）';

  // 仍被其他在办案件需要、且尚无有效当前核实的对象，阻止整体取消
  const blockers: string[] = [];
  for (const tg of t.targets.filter((x) => x.state === 'pending')) {
    const c = careCaseById(state, tg.caseId);
    if (c && isCareActive(c) && !c.currentVerification?.admissible) {
      blockers.push(personNameOf(state, tg.personId));
    }
  }
  if (blockers.length > 0) {
    return `不能整体取消「${t.locationName}」：任务仍被 ${blockers.join('、')} 的核查需要，且其尚无有效当前结论。请逐人提交回执，或仅撤销已通过其他途径核实的对象；取消一个案件不能撤掉另一案件仍需要的任务`;
  }
  for (const tg of t.targets) if (tg.state === 'pending') tg.state = 'stood_down';
  t.status = 'cancelled';
  t.cancelledAt = state.virtualNow;
  t.cancelReason = cmd.reason.trim();
  R('search_cancelled', `查找任务已取消/收回：${t.locationName}`, [
    `原因：${t.cancelReason}`,
    '在途核查员人手已释放，可领取其他任务；逐人历史回执保留',
  ]);
  return undefined;
}

function hFlagCaseConflict(
  state: ShelterState,
  cmd: Extract<Command, { type: 'FlagCaseConflict' }>,
  ctx: CmdCtx,
  R: ReceiptSink,
): string | undefined {
  const c = careCaseById(state, cmd.caseId);
  if (!c || !isCareActive(c)) return '案件不存在或已结束';
  if (!cmd.note.trim()) return '请填写冲突/疑难说明';
  c.status = 'awaiting_supervisor';
  c.conflictSummary = cmd.note.trim();
  c.nextAction = '已标记冲突并交主管继续核实';
  careTimeline(c, state.virtualNow, {
    kind: 'system',
    source: ROLE_LABEL[ctx.role],
    text: `标记冲突/疑难：${cmd.note.trim()}`,
    conflict: true,
  });
  R('case_flagged', `案件 ${c.code} 已交主管继续核实`, [cmd.note.trim()]);
  return undefined;
}

/** 主管结案的内部统一实现 */
function closeCareCase(
  state: ShelterState,
  c: CareCase,
  conclusion: CareConclusion,
  note: string | undefined,
  ctx: CmdCtx,
  R: ReceiptSink,
): string | undefined {
  const fam = familyById(state, c.familyId);
  if (conclusion === 'returned' && fam.status !== 'checked_in')
    return '「已返所」结论须先由接待员完成前台确认返所，使人员位置与床位状态一致';
  if (conclusion === 'checkout' && fam.status !== 'checked_out')
    return '「已核实退住」结论须先完成值班员退住核实流程';

  c.status = 'closed';
  c.closedAt = state.virtualNow;
  c.closedBy = ROLE_LABEL[ctx.role];
  c.conclusion = conclusion;
  c.closeNote = note?.trim() || undefined;
  c.nextAction = '';
  careTimeline(c, state.virtualNow, {
    kind: 'supervisor',
    source: ROLE_LABEL[ctx.role],
    text: `主管结案：${CONCLUSION_LABEL[conclusion]}${note?.trim() ? `；${note.trim()}` : ''}`,
    admissible: true,
    fresh: true,
  });
  for (const aid of c.contactAttemptIds) {
    const a = state.contactAttempts.find((x) => x.id === aid);
    if (a?.status === 'in_progress') a.status = 'stopped_case_closed';
  }
  // 结案只摘除本案对象；共享任务若仍服务其他案件则继续保留
  const sharedRemaining: string[] = [];
  for (const t of state.searchTasks) {
    if (!t.caseIds.includes(c.id)) continue;
    const tg = t.targets.find((x) => x.caseId === c.id);
    if (tg && tg.state === 'pending') tg.state = 'stood_down';
    recomputeSearchTask(t, state.virtualNow);
    if (t.status === 'open' || t.status === 'claimed') sharedRemaining.push(t.locationName);
  }

  const lines = [
    `结论：${CONCLUSION_LABEL[conclusion]}`,
    note?.trim() ? `主管备注：${note.trim()}` : '主管未附加备注',
  ];
  if (fam.status === 'temp_leave')
    lines.push('提示：人员虽已核实安全/找到，但尚未办理返所报到——床位继续按原承诺保护，请接待员按需办理确认返所或延期');
  if (sharedRemaining.length)
    lines.push(`共享任务（${sharedRemaining.join('、')}）仍服务其他案件，未被本案结案撤销`);
  R('case_closed', `主管结案 ${c.code}：${personNameOf(state, c.personId)} · ${CONCLUSION_LABEL[conclusion]}`, lines);
  return undefined;
}

function hSupervisorCloseCase(
  state: ShelterState,
  cmd: Extract<Command, { type: 'SupervisorCloseCase' }>,
  ctx: CmdCtx,
  R: ReceiptSink,
): string | undefined {
  const c = careCaseById(state, cmd.caseId);
  if (!c) return '案件不存在';
  if (c.status === 'closed' || c.status === 'cancelled') return `案件已是${c.status === 'closed' ? '已结案' : '已取消'}状态，不能重复结案`;
  return closeCareCase(state, c, cmd.conclusion, cmd.note, ctx, R);
}

function hSupervisorDecision(
  state: ShelterState,
  cmd: Extract<Command, { type: 'SupervisorDecision' }>,
  ctx: CmdCtx,
  R: ReceiptSink,
): string | undefined {
  const c = careCaseById(state, cmd.caseId);
  if (!c || !isCareActive(c)) return '案件不存在或已结束';
  if (cmd.decision === 'continue') {
    if (!cmd.nextAction?.trim()) return '决定继续核实时必须填写新的下一动作';
    c.status = 'open';
    c.nextAction = cmd.nextAction.trim();
    careTimeline(c, state.virtualNow, {
      kind: 'supervisor',
      source: ROLE_LABEL[ctx.role],
      text: `主管决定继续核实：${cmd.note?.trim() || '证据不足'}；下一动作：${c.nextAction}`,
    });
    R('supervisor_continue', `主管要求继续核实：${c.code}`, [c.nextAction]);
    return undefined;
  }
  if (cmd.decision === 'uphold_field') {
    const has = c.timeline.some((r) => r.kind === 'field_found' && r.admissible);
    if (!has) return '没有可采信的时效内现场找到记录，不能采信现场结论';
    careTimeline(c, state.virtualNow, {
      kind: 'supervisor',
      source: ROLE_LABEL[ctx.role],
      text: `主管裁决采信现场记录：${cmd.note?.trim() || '现场回执为时效内直接证据'}`,
      admissible: true,
    });
    return closeCareCase(state, c, 'safe_field', cmd.note, ctx, R);
  }
  // uphold_contact：主管综合判断采信联络说法
  careTimeline(c, state.virtualNow, {
    kind: 'supervisor',
    source: ROLE_LABEL[ctx.role],
    text: `主管裁决采信联络/联系人说法：${cmd.note?.trim() || '经综合核实'}`,
    admissible: true,
  });
  return closeCareCase(state, c, 'safe_contact', cmd.note, ctx, R);
}
