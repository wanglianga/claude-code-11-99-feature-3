/** 领域模型类型定义：避难所入住与返所工作台 */

/** 操作角色：接待员 / 楼层值班员 / 床位管理员 / 现场核查员 / 主管 */
export type Role = 'receptionist' | 'duty' | 'bed_manager' | 'inspector' | 'supervisor';

/** 家庭当前状态（唯一位置口径） */
export type FamilyStatus =
  | 'registered' // 已登记，待安置（无床位）
  | 'draft' // 已有分房草稿（草稿不占床位）
  | 'confirming' // 入住确认中（已预占，尚未计入实际在场）
  | 'checked_in' // 在场在住
  | 'temp_leave' // 暂离在外（持有有效返所承诺）
  | 'checked_out'; // 已退住

export type RoomStatus = 'open' | 'closed';

export type AssignmentStatus =
  | 'draft_open' // 草稿有效
  | 'draft_stale' // 草稿失效（保留输入与冲突原因）
  | 'draft_cancelled'
  | 'confirming' // 入住确认中
  | 'active' // 正式入住
  | 'ended';

export type PromiseStatus =
  | 'active' // 有效返所承诺
  | 'fulfilled' // 已兑现（家庭已返所）
  | 'expired_contact' // 到期未归，联系核实中（不自动退住）
  | 'cancelled'; // 已取消（核实退住，返所权结束）

/** 床位保护策略：原房原床保留 / 容量保护（事先同意返所换房） */
export type ProtectionStrategy = 'keep_room' | 'capacity';

export interface Room {
  id: string;
  name: string;
  capacity: number;
  accessible: boolean;
  status: RoomStatus;
  closedReason?: string;
}

export interface Family {
  id: string;
  name: string;
  size: number;
  needsAccessible: boolean;
  /** 是否同意与其他家庭共房 */
  coRoomConsent: boolean;
  /** 是否事先同意返所时换房（容量保护策略的前提） */
  consentRoomChange: boolean;
  status: FamilyStatus;
  /** 在场/确认中时所在房间 */
  currentRoomId?: string;
  /** 家属约定联系人姓名 */
  contactName?: string;
  contactRelation?: string;
  contactChannel?: ContactChannel;
  contactPhone?: string;
}

export interface Assignment {
  id: string;
  familyId: string;
  roomId: string;
  beds: number;
  kind: 'draft' | 'checkin';
  status: AssignmentStatus;
  createdAt: number;
  confirmedAt?: number;
  endedAt?: number;
  endReason?: string;
  /** 失效草稿的冲突说明（输入保留） */
  conflictReason?: string;
}

/** 返所承诺：暂离家庭的床位权利 */
export interface ReturnPromise {
  id: string;
  familyId: string;
  strategy: ProtectionStrategy;
  /** 保护床位所在房间（keep_room=原房；capacity=保护房） */
  roomId: string;
  /** 暂离前所在房间（用于返所换房说明） */
  originRoomId: string;
  beds: number;
  expectedReturnAt: number;
  status: PromiseStatus;
  createdAt: number;
  fulfilledAt?: number;
  cancelledAt?: number;
}

/** 承诺到期未归产生的联系核实任务（不自动退住） */
export interface ContactTask {
  id: string;
  familyId: string;
  promiseId: string;
  createdAt: number;
  status: 'open' | 'resolved';
  resolution?: string;
  resolvedAt?: number;
  notes: string[];
}

// ---------------------------------------------------------------------------
// 人员级关怀核查子域
// ---------------------------------------------------------------------------

/** 家庭成员（人员级核查案件的对象；床位权利仍以家庭/承诺为单位） */
export interface Person {
  id: string;
  familyId: string;
  name: string;
  /** 是否为家庭约定联系人 */
  isFamilyContact?: boolean;
  note?: string;
}

/** 家属约定联系方式（立案时快照进案件，避免事后改动纠纷） */
export interface AgreedContact {
  name: string;
  relation: string;
  channel: ContactChannel;
  phone: string;
}

export type ContactChannel = 'phone' | 'sms' | 'wechat' | 'in_person' | 'other';

/** 两名可用现场核查员之一 */
export interface Inspector {
  id: string;
  name: string;
  /** 同时还要办理的其他住户请求（仅用于人手占用提示） */
  otherRequests: string[];
}

/** 目击/去向线索（旧记录只能作为线索，不能证明“当前”已找到） */
export interface Sighting {
  id: string;
  personId: string;
  locationId: string;
  locationName: string;
  /** 观察实际发生时间 */
  observedAt: number;
  /** 记录/补传时间 */
  recordedAt: number;
  source: string;
  note?: string;
}

export type DispatchMode = 'contact_first' | 'parallel';

export type CareCaseStatus =
  | 'open' // 核查进行中
  | 'pending_supervisor' // 已取得可结案证据，待主管确认
  | 'awaiting_supervisor' // 证据冲突/无法辨认，交主管继续核实
  | 'closed' // 主管结案
  | 'cancelled'; // 误建/重复等无需继续，经确认取消（不等于核实安全）

export type CareConclusion =
  | 'safe_contact' // 联络取得本人当前确认
  | 'safe_field' // 现场公共区域找到本人
  | 'returned' // 已返所并完成报到确认
  | 'checkout' // 已核实退住
  | 'escalated_external'; // 仍无法核实，主管决定转线下/外部处置结案

/** 案件时间线中的一条核实/证据记录 */
export interface VerificationRecord {
  id: string;
  /** 记录形成（提交）的业务时刻 */
  at: number;
  kind:
    | 'last_known' // 立案时带入的最后已知去向
    | 'contact_self' // 联系到本人并取得当前确认
    | 'contact_claim' // 联系人转述/补报（待核实）
    | 'field_found' // 现场找到
    | 'field_result' // 现场未找到/无法辨认
    | 'frontdesk_return' // 前台返所确认（强证据）
    | 'family_report' // 家属补报返所（仅说法）
    | 'sighting_lead' // 目击线索（含被时效拦截的“据旧目击认定”尝试）
    | 'supervisor' // 主管决定
    | 'system';
  source: string;
  text: string;
  whereabouts?: string;
  /** 观察发生时间（现场/目击类） */
  observedAt?: number;
  /** 是否可作为“当前位置”的有效核实（时效内） */
  fresh?: boolean;
  /** 是否被采纳为结案证据；false 表示过时/矛盾，不能证明当前安全 */
  admissible?: boolean;
  /** 是否与另一证据冲突 */
  conflict?: boolean;
}

export type ContactAttemptStatus =
  | 'in_progress' // 拨打/发送中
  | 'self_confirmed' // 1 分钟样例：取得本人当前确认
  | 'no_answer' // 5 分钟样例：无回应
  | 'reached_claim' // 联系到约定联系人但仅得到转述
  | 'failed' // 呼叫失败/空号等
  | 'stopped_case_closed'; // 案件已结案，在途联络收回

export interface ContactClaim {
  kind: 'self_safe_now' | 'returned_to_shelter' | 'offsite_with_family' | 'unknown';
  text: string;
  claimedWhereabouts?: string;
}

export interface ContactAttempt {
  id: string;
  caseId: string;
  channel: ContactChannel;
  target: string;
  initiatedAt: number;
  status: ContactAttemptStatus;
  finishedAt?: number;
  claim?: ContactClaim;
  note?: string;
}

export type PersonFindOutcome = 'found' | 'not_found' | 'unidentified';

/** 共享查找任务中逐人的一条回执 */
export interface SearchEntry {
  id: string;
  caseId: string;
  personId: string;
  outcome: PersonFindOutcome;
  /** 观察发生时间（回执必须记录） */
  observedAt: number;
  /** 提交时间（离线补传可能明显晚于观察时间） */
  submittedAt: number;
  inspectorId: string;
  note?: string;
  /** found 且在时效窗口内才为 true，才能证明“当前已找到” */
  fresh: boolean;
  admissible: boolean;
  staleReason?: string;
}

export type SearchTaskStatus =
  | 'open' // 已派单，待领取
  | 'claimed' // 某核查员已领取/执行中
  | 'completed' // 所有在查对象都已有逐人回执
  | 'cancelled'; // 整体收回/取消

/** 任务中的逐人对象状态（派生 + 显式 stand_down） */
export interface SearchTarget {
  caseId: string;
  personId: string;
  /** pending=仍需查找；result=已有回执；stood_down=因已通过其他途径核实而撤销该人查找 */
  state: 'pending' | 'result' | 'stood_down';
  latestEntryId?: string;
  outcome?: PersonFindOutcome;
}

export interface SearchTask {
  id: string;
  locationId: string;
  locationName: string;
  /** 关联案件，可一项任务关联两案（大厅共享查找） */
  caseIds: string[];
  targets: SearchTarget[];
  status: SearchTaskStatus;
  createdAt: number;
  createdBy: string;
  /** 预计现场检查耗时（分钟），样例公共区域检查需 4 分钟 */
  plannedMinutes: number;
  dueAt?: number;
  claimedBy?: string;
  claimedAt?: number;
  completedAt?: number;
  cancelledAt?: number;
  cancelReason?: string;
  entries: SearchEntry[];
}

export interface CareCase {
  id: string;
  /** 展示用短编号 C1、C2… */
  code: string;
  personId: string;
  familyId: string;
  /** 案件理由（逾期时刻、触发原因等，结案后仍保留） */
  reason: string;
  openedAt: number;
  openedBy: string;
  promiseId?: string;
  expectedReturnAt?: number;
  agreedContact: AgreedContact;
  dispatchMode: DispatchMode;
  /** 先联络策略的联络超时分钟数（样例 5 分钟） */
  contactTimeoutMin: number;
  status: CareCaseStatus;
  /** 当前下一动作（每案必存） */
  nextAction: string;
  /** 最后已核实（或最后已知线索）的去向与时刻 */
  lastKnownWhereabouts?: string;
  lastKnownAt?: number;
  lastKnownSource?: string;
  /** 当前有效的位置核实（时效内证据）；旧目击不会写入这里 */
  currentVerification?: VerificationRecord;
  timeline: VerificationRecord[];
  contactAttemptIds: string[];
  searchTaskIds: string[];
  /** 冲突摘要（交主管） */
  conflictSummary?: string;
  closedAt?: number;
  closedBy?: string;
  conclusion?: CareConclusion;
  closeNote?: string;
  cancelledAt?: number;
  cancelReason?: string;
}

/** 操作回执（可推进工作流程） */
export interface Receipt {
  seq: number;
  id: string;
  at: number;
  kind: string;
  actor: string;
  summary: string;
  lines: string[];
  /** 异步确认类回执：已提交、待完成 */
  pending?: boolean;
  /** 重复提交被幂等忽略时，指向原回执 */
  duplicateOf?: string;
}

/** 本地模拟适配器的异步确认单 */
export interface PendingConfirmation {
  id: string;
  kind: 'checkin' | 'checkout';
  familyId: string;
  assignmentId?: string;
  submittedAtReal: number;
  resolveAtReal: number;
  atVirtual: number;
  actor: Role;
}

export interface CommandLogEntry {
  commandId: string;
  at: number;
  ok: boolean;
  summary: string;
  receiptIds: string[];
}

export interface ShelterState {
  version: number;
  /** 演示用虚拟时钟（业务时间，如承诺到期的判定依据） */
  virtualNow: number;
  rooms: Room[];
  families: Family[];
  /** 家庭成员（人员级关怀核查对象） */
  people: Person[];
  /** 两名现场核查员 */
  inspectors: Inspector[];
  assignments: Assignment[];
  promises: ReturnPromise[];
  contactTasks: ContactTask[];
  /** 人员级关怀核查案件 */
  careCases: CareCase[];
  contactAttempts: ContactAttempt[];
  searchTasks: SearchTask[];
  sightings: Sighting[];
  receipts: Receipt[];
  pending: PendingConfirmation[];
  commandLog: CommandLogEntry[];
  seqCounter: number;
  /** 案件短编号计数（C1、C2…） */
  caseSeq: number;
}

export type Command =
  | { type: 'RegisterFamily'; commandId: string; input: { name: string; size: number; needsAccessible: boolean; coRoomConsent: boolean; consentRoomChange: boolean } }
  | { type: 'CreateDraft'; commandId: string; familyId: string; roomId: string }
  | { type: 'CancelDraft'; commandId: string; assignmentId: string }
  | { type: 'SubmitCheckIn'; commandId: string; assignmentId: string }
  | { type: 'RegisterLeave'; commandId: string; familyId: string; strategy: ProtectionStrategy; protectionRoomId?: string; expectedReturnAt: number }
  | { type: 'ConfirmReturn'; commandId: string; familyId: string }
  | { type: 'ExtendPromise'; commandId: string; familyId: string; newExpectedReturnAt: number }
  | { type: 'SubmitCheckout'; commandId: string; familyId: string }
  | { type: 'AddTaskNote'; commandId: string; taskId: string; note: string }
  | { type: 'CloseRoom'; commandId: string; roomId: string; reason: string }
  | { type: 'ReopenRoom'; commandId: string; roomId: string }
  | { type: 'AdvanceClock'; commandId: string; toVirtual: number }
  | { type: 'ResetDemo'; commandId: string }
  | { type: 'FinalizeDue'; commandId: string }
  // —— 关怀核查子域 ——
  | {
      type: 'OpenCareCase';
      commandId: string;
      personId: string;
      dispatchMode: DispatchMode;
      reason?: string;
      agreedContact?: AgreedContact;
    }
  | { type: 'CancelCareCase'; commandId: string; caseId: string; reason: string }
  | { type: 'StartContact'; commandId: string; caseId: string; channel?: ContactChannel }
  | {
      type: 'ResolveContact';
      commandId: string;
      attemptId: string;
      status: Extract<ContactAttemptStatus, 'self_confirmed' | 'no_answer' | 'reached_claim' | 'failed'>;
      claim?: ContactClaim;
      note?: string;
      /** 联络结果形成的业务时刻（回放可显式指定，缺省取当前虚拟时间） */
      at?: number;
    }
  | { type: 'FamilySupplementReturn'; commandId: string; caseId: string; text: string; at?: number }
  | { type: 'RecordSighting'; commandId: string; personId: string; locationId: string; locationName: string; observedAt?: number; note?: string; source?: string }
  | { type: 'UseSightingAsProof'; commandId: string; caseId: string; sightingId: string }
  | {
      type: 'DispatchSearch';
      commandId: string;
      caseIds: string[];
      locationId: string;
      locationName: string;
      plannedMinutes?: number;
    }
  | { type: 'ClaimSearch'; commandId: string; taskId: string; inspectorId: string }
  | {
      type: 'SubmitSearchResults';
      commandId: string;
      taskId: string;
      inspectorId?: string;
      /** 离线补传可显式指定提交业务时刻；缺省取虚拟当前时间 */
      submittedAt?: number;
      results: { caseId: string; outcome: PersonFindOutcome; observedAt?: number; note?: string }[];
    }
  | { type: 'StandDownTarget'; commandId: string; taskId: string; caseId: string; reason: string }
  | { type: 'CancelSearchTask'; commandId: string; taskId: string; reason: string }
  | { type: 'FlagCaseConflict'; commandId: string; caseId: string; note: string }
  | {
      type: 'SupervisorCloseCase';
      commandId: string;
      caseId: string;
      conclusion: CareConclusion;
      note?: string;
    }
  | {
      type: 'SupervisorDecision';
      commandId: string;
      caseId: string;
      decision: 'uphold_field' | 'uphold_contact' | 'continue';
      note: string;
      /** continue 时指定的下一动作 */
      nextAction?: string;
    };

export interface CmdCtx {
  role: Role;
  realNow: number;
}

export interface CmdOutcome {
  state: ShelterState;
  receipts: Receipt[];
  error?: string;
  /** 是否产生了需要持久化/广播的变化 */
  changed: boolean;
}

/** 全所核对单条结果（床位与关怀子域共用） */
export interface InvariantResult {
  name: string;
  ok: boolean;
  detail: string;
}
