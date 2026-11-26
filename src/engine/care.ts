/**
 * 关怀核查子域的纯函数口径：标签、选择器、人员当前位置、观察时效、
 * 派单时效比较与关怀相关不变量。UI / Engine / 回放 / 测试共用同一口径。
 */
import { fmtTime } from './format';
import type {
  CareCase,
  CareConclusion,
  CareCaseStatus,
  ContactAttempt,
  ContactAttemptStatus,
  ContactChannel,
  DispatchMode,
  InvariantResult,
  PersonFindOutcome,
  SearchTask,
  ShelterState,
} from './types';

// —— 样例时长（分钟）：联络 1 分钟可取本人确认 / 5 分钟无回应；公共区域检查 4 分钟 ——
export const CONTACT_SELF_MIN = 1;
export const CONTACT_TIMEOUT_MIN = 5;
export const FIELD_SEARCH_MIN = 4;
/** 每名核查员同时只能有一项领取在办的查找任务（共 2 名核查员） */
export const INSPECTOR_MAX_ACTIVE_TASKS = 1;

export const SEARCH_LOCATIONS: { id: string; name: string }[] = [
  { id: 'lobby', name: '一楼大厅' },
  { id: 'corridor', name: '楼层走廊/电梯厅' },
  { id: 'dining', name: '餐厅/公共休息区' },
  { id: 'yard', name: '院内/门口公共区域' },
];

export function locationNameOf(id: string): string {
  return SEARCH_LOCATIONS.find((l) => l.id === id)?.name ?? id;
}

export const ROLE_LABEL_CARE = {
  inspector: '现场核查员',
  supervisor: '主管',
} as const;

export const CHANNEL_LABEL: Record<ContactChannel, string> = {
  phone: '电话',
  sms: '短信',
  wechat: '微信/即时消息',
  in_person: '上门/当面',
  other: '其他渠道',
};

export const DISPATCH_MODE_LABEL: Record<DispatchMode, string> = {
  contact_first: '先联络，超时再派现场',
  parallel: '联络与公共区域核查同时开展',
};

export const CARE_STATUS_LABEL: Record<CareCaseStatus, string> = {
  open: '核查中',
  pending_supervisor: '待主管确认结案',
  awaiting_supervisor: '证据冲突·待主管核实',
  closed: '主管已结案',
  cancelled: '已取消（未作安全结论）',
};

export const CONCLUSION_LABEL: Record<CareConclusion, string> = {
  safe_contact: '联络确认本人当前安全',
  safe_field: '现场找到本人',
  returned: '已返所报到',
  checkout: '已核实退住',
  escalated_external: '转线下/外部处置后结案',
};

export const CONTACT_STATUS_LABEL: Record<ContactAttemptStatus, string> = {
  in_progress: '联络中…',
  self_confirmed: '已取得本人当前确认',
  no_answer: '超时无回应',
  reached_claim: '仅获联系人转述',
  failed: '联络失败',
  stopped_case_closed: '案件结束·联络收回',
};

export const OUTCOME_LABEL: Record<PersonFindOutcome, string> = {
  found: '实际找到',
  not_found: '未找到',
  unidentified: '无法辨认',
};

// ---------------------------------------------------------------------------
// 基础选择器
// ---------------------------------------------------------------------------

export function personName(state: ShelterState, personId: string): string {
  return state.people.find((p) => p.id === personId)?.name ?? personId;
}

export function activeCareCaseOfPerson(state: ShelterState, personId: string): CareCase | undefined {
  return state.careCases.find((c) => c.personId === personId && isCaseActive(c));
}

/** 未结案/未取消的案件（仍需核查动作） */
export function isCaseActive(c: CareCase): boolean {
  return c.status === 'open' || c.status === 'pending_supervisor' || c.status === 'awaiting_supervisor';
}

export function activeCareCases(state: ShelterState): CareCase[] {
  return state.careCases.filter(isCaseActive);
}

export function attemptOf(state: ShelterState, attemptId: string): ContactAttempt | undefined {
  return state.contactAttempts.find((a) => a.id === attemptId);
}

export function inspectorActiveTask(state: ShelterState, inspectorId: string): SearchTask | undefined {
  return state.searchTasks.find((t) => t.status === 'claimed' && t.claimedBy === inspectorId);
}

export function taskById(state: ShelterState, taskId: string): SearchTask | undefined {
  return state.searchTasks.find((t) => t.id === taskId);
}

/** 案件关联的、仍在执行（待领取/已领取）的查找任务 */
export function runningTasksOfCase(state: ShelterState, caseId: string): SearchTask[] {
  return state.searchTasks.filter(
    (t) => (t.status === 'open' || t.status === 'claimed') && t.caseIds.includes(caseId),
  );
}

export function isTaskRunning(t: SearchTask): boolean {
  return t.status === 'open' || t.status === 'claimed';
}

/** 任务中仍待核查（无回执、未撤销）的人数 */
export function pendingTargetCount(t: SearchTask): number {
  return t.targets.filter((x) => x.state === 'pending').length;
}

export function latestSightingOfPerson(state: ShelterState, personId: string) {
  return state.sightings
    .filter((s) => s.personId === personId)
    .sort((a, b) => b.observedAt - a.observedAt)[0];
}

// ---------------------------------------------------------------------------
// 时效规则：观察必须发生在“当前核查日”，昨天的目击今天补传不能证明今天找到
// ---------------------------------------------------------------------------

function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/**
 * 观察记录是否可作为“当前已找到”的依据：
 * 1) 观察时间不能晚于提交时刻（不能穿越）；
 * 2) 观察与提交/当前业务时刻必须为同一个核查日——昨天的目击今天补传一律不采纳。
 */
export function evaluateObservation(
  observedAt: number,
  submittedAt: number,
): { fresh: boolean; admissible: boolean; reason?: string } {
  if (observedAt > submittedAt + 60_000) {
    return { fresh: false, admissible: false, reason: '观察时间晚于提交时间，时间线不成立' };
  }
  if (dayKey(observedAt) !== dayKey(submittedAt)) {
    return {
      fresh: false,
      admissible: false,
      reason: `观察发生在另一天（${fmtTime(observedAt)}），旧目击/补传不能证明当前已找到，只能作为线索`,
    };
  }
  return { fresh: true, admissible: true };
}

// ---------------------------------------------------------------------------
// 人员当前位置口径（人员级，比家庭床位状态更细；不改变床位权利）
// ---------------------------------------------------------------------------

export interface PersonLocation {
  headline: string;
  detail?: string;
  tone: 'green' | 'blue' | 'orange' | 'red' | 'gray' | 'purple';
  /** 是否为时效内的当前位置核实 */
  verified: boolean;
  at?: number;
}

export function personCurrentLocation(state: ShelterState, personId: string): PersonLocation {
  const person = state.people.find((p) => p.id === personId);
  const family = state.families.find((f) => f.id === person?.familyId);
  const care = state.careCases
    .filter((c) => c.personId === personId)
    .sort((a, b) => b.openedAt - a.openedAt)[0];
  const cv = care?.currentVerification;

  if (cv?.admissible) {
    if (cv.kind === 'field_found') {
      return {
        headline: `现场核实：${cv.whereabouts ?? '公共区域'}找到本人`,
        detail: `观察 ${cv.observedAt ? fmtTime(cv.observedAt) : '?'} · 提交 ${fmtTime(cv.at)} · ${cv.source}`,
        tone: 'green',
        verified: true,
        at: cv.observedAt ?? cv.at,
      };
    }
    if (cv.kind === 'contact_self') {
      return {
        headline: `本人当前确认：${cv.whereabouts ?? '本人确认安全'}`,
        detail: `${fmtTime(cv.at)} 联络核实 · ${cv.source}`,
        tone: 'green',
        verified: true,
        at: cv.at,
      };
    }
    if (cv.kind === 'frontdesk_return') {
      return {
        headline: '已回所并完成返所报到',
        detail: `${fmtTime(cv.at)} 前台确认 · 床位已按原规则转回在场`,
        tone: 'green',
        verified: true,
        at: cv.at,
      };
    }
  }

  if (family) {
    if (family.status === 'checked_in') {
      const room = state.rooms.find((r) => r.id === family.currentRoomId);
      return { headline: `在所 · ${room?.name ?? '?'}房（已报到）`, tone: 'green', verified: true };
    }
    if (family.status === 'confirming') {
      return { headline: '入住确认中', tone: 'orange', verified: false };
    }
    if (family.status === 'temp_leave') {
      const p = state.promises.find((x) => x.familyId === family.id && (x.status === 'active' || x.status === 'expired_contact'));
      const overdue = p?.status === 'expired_contact';
      return {
        headline: overdue ? '暂离在外 · 已超过约定返所时刻' : '暂离在外',
        detail: p ? `约定 ${fmtTime(p.expectedReturnAt)} 返所，床位继续保护` : '床位继续保护',
        tone: overdue ? 'red' : 'blue',
        verified: false,
      };
    }
    if (family.status === 'checked_out') return { headline: '已退住', tone: 'gray', verified: true };
  }

  if (care?.lastKnownWhereabouts) {
    return {
      headline: `最后已知去向：${care.lastKnownWhereabouts}`,
      detail: care.lastKnownAt ? `${fmtTime(care.lastKnownAt)} · ${care.lastKnownSource ?? ''}（未经当前核实）` : '未经当前核实',
      tone: 'orange',
      verified: false,
    };
  }
  return { headline: '位置待核查', tone: 'orange', verified: false };
}

// ---------------------------------------------------------------------------
// 派单时效模型：比较及时联络 / 超时无回应下的结案等待与核查员占用
// ---------------------------------------------------------------------------

export interface TimingRow {
  mode: DispatchMode;
  branch: 'timely' | 'timeout';
  title: string;
  /** 从立案到可结案的等待分钟数 */
  closeWaitMin: number;
  /** 核查员占用（人·分钟） */
  inspectorMinutes: number;
  /** 派出的现场任务数 */
  fieldDispatches: number;
  points: { t: number; label: string }[];
  note: string;
}

/**
 * 确定性样例模型（与 replay 中真实命令回放的测量结果一致）：
 * - 联络 1 分钟取得本人确认；5 分钟无回应
 * - 现场公共区域检查 4 分钟
 * - 并行派单若 1 分钟时联络成功，立即收回在途任务，核查员占用 1 人·分钟
 */
export function compareDispatchTiming(): TimingRow[] {
  return [
    {
      mode: 'contact_first',
      branch: 'timely',
      title: '先联络 · 1 分钟取得本人确认',
      closeWaitMin: CONTACT_SELF_MIN,
      inspectorMinutes: 0,
      fieldDispatches: 0,
      points: [
        { t: 0, label: '立案并联络约定联系人' },
        { t: CONTACT_SELF_MIN, label: '取得本人当前确认 → 主管结案' },
      ],
      note: '无需走访，不占用现场核查员；先联络避免无谓走访。',
    },
    {
      mode: 'contact_first',
      branch: 'timeout',
      title: '先联络 · 5 分钟无回应后派现场',
      closeWaitMin: CONTACT_TIMEOUT_MIN + FIELD_SEARCH_MIN,
      inspectorMinutes: FIELD_SEARCH_MIN,
      fieldDispatches: 1,
      points: [
        { t: 0, label: '开始联络' },
        { t: CONTACT_TIMEOUT_MIN, label: '5 分钟无回应，派发公共区域查找' },
        { t: CONTACT_TIMEOUT_MIN + FIELD_SEARCH_MIN, label: '现场检查 4 分钟出回执 → 主管结案' },
      ],
      note: '联络失败会延后现场结果：总计等待 9 分钟；核查员实际检查占用 4 人·分钟。',
    },
    {
      mode: 'parallel',
      branch: 'timely',
      title: '并行 · 1 分钟联络成功，收回在途查找',
      closeWaitMin: CONTACT_SELF_MIN,
      inspectorMinutes: CONTACT_SELF_MIN,
      fieldDispatches: 1,
      points: [
        { t: 0, label: '联络 + 大厅查找同时启动、立即领取' },
        { t: CONTACT_SELF_MIN, label: '本人确认 → 取消/收回在途任务 → 结案' },
      ],
      note: '结案同样只等 1 分钟，但核查员已被占用 1 人·分钟且需收回任务。',
    },
    {
      mode: 'parallel',
      branch: 'timeout',
      title: '并行 · 联络无回应，现场第 4 分钟找到',
      closeWaitMin: FIELD_SEARCH_MIN,
      inspectorMinutes: FIELD_SEARCH_MIN,
      fieldDispatches: 1,
      points: [
        { t: 0, label: '联络 + 大厅查找同时启动' },
        { t: FIELD_SEARCH_MIN, label: '现场逐人回执找到本人 → 主管结案' },
        { t: CONTACT_TIMEOUT_MIN, label: '（第 5 分钟联络才超时，案件已结，联络收回）' },
      ],
      note: '未联系上时现场结果不再被联络拖延：4 分钟可结案，比先联络超时路径快 5 分钟。',
    },
  ];
}

/** 共享大厅任务的核查员占用：一项任务关联两案仍只跑一趟大厅 */
export function sharedTaskOccupancy(personCount: number): { sharedMin: number; separateMin: number } {
  return { sharedMin: FIELD_SEARCH_MIN, separateMin: FIELD_SEARCH_MIN * personCount };
}

// ---------------------------------------------------------------------------
// 关怀子域不变量（并入“全所核对”）
// ---------------------------------------------------------------------------

export function checkCareInvariants(state: ShelterState): InvariantResult[] {
  const results: InvariantResult[] = [];

  // 1) 引用完整
  const refBad: string[] = [];
  for (const c of state.careCases) {
    if (!state.people.some((p) => p.id === c.personId)) refBad.push(`${c.code}:人员不存在`);
    if (!state.families.some((f) => f.id === c.familyId)) refBad.push(`${c.code}:家庭不存在`);
    for (const aid of c.contactAttemptIds) {
      if (!state.contactAttempts.some((a) => a.id === aid)) refBad.push(`${c.code}:联络单${aid}缺失`);
    }
    for (const tid of c.searchTaskIds) {
      if (!state.searchTasks.some((t) => t.id === tid)) refBad.push(`${c.code}:查找任务${tid}缺失`);
    }
  }
  for (const t of state.searchTasks) {
    for (const cid of t.caseIds) {
      if (!state.careCases.some((c) => c.id === cid)) refBad.push(`任务${t.id}:案件${cid}缺失`);
    }
    for (const tg of t.targets) {
      if (!state.careCases.some((c) => c.id === tg.caseId)) refBad.push(`任务${t.id}:对象案件缺失`);
    }
  }
  results.push({
    name: '关怀案件引用完整',
    ok: refBad.length === 0,
    detail: refBad.join('；') || '案件、人员、联络单、共享查找任务之间的引用全部有效',
  });

  // 2) 完成的查找任务必须逐人有回执或显式撤销
  const receiptBad: string[] = [];
  for (const t of state.searchTasks) {
    if (t.status !== 'completed') continue;
    for (const tg of t.targets) {
      if (tg.state === 'pending') receiptBad.push(`${t.locationName}:仍有未结论对象却标记完成`);
      if (tg.state === 'result' && !t.entries.some((e) => e.caseId === tg.caseId))
        receiptBad.push(`${t.locationName}:对象缺少逐人回执`);
    }
  }
  results.push({
    name: '共享查找逐人回执',
    ok: receiptBad.length === 0,
    detail: receiptBad.join('；') || '完成的查找任务中每名对象都标明找到/未找到/无法辨认（或已撤销）',
  });

  // 3) 案件未结束，床位权利遵循原入住规则：关怀案件本身不得把人变成退住
  const bedBad: string[] = [];
  for (const c of state.careCases) {
    if (!isCaseActive(c)) continue;
    const fam = state.families.find((f) => f.id === c.familyId);
    if (!fam) continue;
    if (fam.status === 'checked_out') bedBad.push(`${c.code}:案件未结但家庭已退住`);
    if (fam.status === 'temp_leave') {
      const p = state.promises.find(
        (x) => x.familyId === fam.id && (x.status === 'active' || x.status === 'expired_contact'),
      );
      if (!p) bedBad.push(`${c.code}:暂离中却无有效返所承诺，床位保护丢失`);
    }
  }
  results.push({
    name: '案件期间床位保护不被关怀流程改变',
    ok: bedBad.length === 0,
    detail: bedBad.join('；') || '案件结束前不自动退住；逾期承诺仍保护床位，返所/延期/退住仍走原规则',
  });

  // 4) 每名核查员最多一项在办领取任务
  const capBad = state.inspectors
    .map((i) => ({ i, t: inspectorActiveTask(state, i.id) }))
    .filter((x) => x.t && state.searchTasks.filter((t) => t.status === 'claimed' && t.claimedBy === x.i.id).length > INSPECTOR_MAX_ACTIVE_TASKS)
    .map((x) => x.i.name);
  results.push({
    name: '现场核查员派单容量（共 2 人）',
    ok: capBad.length === 0,
    detail: capBad.length ? `${capBad.join('、')} 同时领取了多项任务` : '每名核查员同时只在办一项查找任务，未领取任务进入公共队列',
  });

  // 5) 当前位置核实必须可采纳（旧目击不得成为当前结论）
  const staleBad: string[] = [];
  for (const c of state.careCases) {
    if (c.currentVerification && !c.currentVerification.admissible)
      staleBad.push(`${c.code}:存在不可采纳的“当前核实”`);
  }
  results.push({
    name: '当前位置结论时效有效',
    ok: staleBad.length === 0,
    detail: staleBad.join('；') || '写入“当前核实位置”的证据均为核查当日时效内证据，旧目击只留在线索时间线',
  });

  return results;
}
