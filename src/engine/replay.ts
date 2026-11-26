/**
 * 关怀核查场景回放：全部通过真实引擎命令在全新种子状态上顺序执行，
 * 因此与 UI / Worker / 多标签事务使用完全相同的规则口径。
 * 每个回放输出步骤、断言检查与最终状态，供测试与「时效与回放」页共用。
 */
import {
  compareDispatchTiming,
  pendingTargetCount,
  personCurrentLocation,
} from './care';
import { applyCommand, checkInvariants, roomBuckets } from './engine';
import { fmtTime } from './format';
import { seedState } from './seed';
import type { Command, Role, ShelterState } from './types';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type CmdInput = DistributiveOmit<Command, 'commandId'> & { commandId?: string };

export interface ReplayStep {
  label: string;
  kind: string;
  role: Role;
  ok: boolean;
  /** 预期内的规则拦截（如第二标签结案被拒、旧目击被拒） */
  blocked?: boolean;
  error?: string;
}

export interface ReplayCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ReplayResult {
  id: string;
  title: string;
  required?: boolean;
  description: string;
  steps: ReplayStep[];
  checks: ReplayCheck[];
  finalState: ShelterState;
}

function at(h: number, m: number): number {
  return new Date(2026, 10, 26, h, m, 0).getTime();
}
const T18 = at(18, 0);

class Runner {
  state: ShelterState = seedState();
  steps: ReplayStep[] = [];
  checks: ReplayCheck[] = [];
  private n = 0;

  constructor(public replayId: string) {}

  fire(label: string, cmd: CmdInput, role: Role = 'receptionist'): ShelterState {
    const commandId = cmd.commandId ?? `${this.replayId}-cmd-${++this.n}`;
    const out = applyCommand(this.state, { ...cmd, commandId } as Command, {
      role,
      realNow: 1_700_000_000_000 + this.n,
    });
    this.state = out.state;
    this.steps.push({ label, kind: cmd.type, role, ok: !out.error, error: out.error });
    return this.state;
  }

  /** 预期会被规则拦截的命令：拦截信息必须包含 fragment */
  blocked(label: string, cmd: CmdInput, fragment: string, role: Role = 'receptionist'): void {
    const commandId = cmd.commandId ?? `${this.replayId}-block-${++this.n}`;
    const out = applyCommand(this.state, { ...cmd, commandId } as Command, {
      role,
      realNow: 1_700_000_000_000 + this.n,
    });
    this.state = out.state;
    const matched = !!out.error && out.error.includes(fragment);
    this.steps.push({
      label,
      kind: cmd.type,
      role,
      ok: matched,
      blocked: true,
      error: out.error ?? '（命令意外成功）',
    });
    this.check(`拦截：${label}`, matched, out.error ?? `预期包含「${fragment}」的失败，但命令成功了`);
  }

  check(name: string, ok: boolean, detail: string): void {
    this.checks.push({ name, ok, detail });
  }

  invariantsOk(): void {
    const bad = checkInvariants(this.state).filter((r) => !r.ok);
    this.check(
      '全所核对不变量全部成立',
      bad.length === 0,
      bad.length ? bad.map((b) => `${b.name}: ${b.detail}`).join('；') : '床位、承诺、关怀案件、任务容量等不变量均通过',
    );
  }

  caseOf(personId: string) {
    const c = this.state.careCases.find((x) => x.personId === personId);
    if (!c) throw new Error(`replay 缺少案件: ${personId}`);
    return c;
  }

  latestAttempt(caseId: string) {
    const c = this.state.careCases.find((x) => x.id === caseId)!;
    const id = c.contactAttemptIds[c.contactAttemptIds.length - 1];
    return this.state.contactAttempts.find((a) => a.id === id)!;
  }
}

function overdueSetup(r: Runner, families: { fam: string; person: string }[], mode: 'contact_first' | 'parallel') {
  for (const f of families) {
    r.fire(`登记暂离：${f.fam}（至 18:00，原房保留）`, {
      type: 'RegisterLeave',
      familyId: f.fam,
      strategy: 'keep_room',
      expectedReturnAt: T18,
    });
  }
  r.fire('推进时间至 18:05（超过约定返所时刻）', { type: 'AdvanceClock', toVirtual: at(18, 5) });
  for (const f of families) {
    r.fire(`立案关怀核查：${f.person}`, { type: 'OpenCareCase', personId: f.person, dispatchMode: mode });
  }
}

// ---------------------------------------------------------------------------
// 回放 1：家属补报返所
// ---------------------------------------------------------------------------

function replayFamilyReturn(): ReplayResult {
  const r = new Runner('rp-return');
  overdueSetup(r, [{ fam: 'fam-li', person: 'p-li-qiang' }], 'contact_first');
  const cid = r.caseOf('p-li-qiang').id;

  r.fire('接待员启动电话联络', { type: 'StartContact', caseId: cid });
  r.fire('推进 5 分钟（18:10）', { type: 'AdvanceClock', toVirtual: at(18, 10) });
  const aid = r.latestAttempt(cid).id;
  r.fire('记录：5 分钟无回应', { type: 'ResolveContact', attemptId: aid, status: 'no_answer' });
  r.fire('超时后派发大厅查找', {
    type: 'DispatchSearch',
    caseIds: [cid],
    locationId: 'lobby',
    locationName: '一楼大厅',
  });
  const tid1 = r.state.searchTasks[r.state.searchTasks.length - 1].id;
  r.fire('核查员小陈领取任务', { type: 'ClaimSearch', taskId: tid1, inspectorId: 'insp-chen' }, 'inspector');

  r.fire('家属微信补报：李强已回所门口', {
    type: 'FamilySupplementReturn',
    caseId: cid,
    text: '李建国发来微信：李强刚回消息说已经到宿舍楼层了',
  });
  const afterReport = r.caseOf('p-li-qiang');
  r.check(
    '家属补报本身不改变人员位置结论',
    !afterReport.currentVerification && afterReport.timeline.some((x) => x.kind === 'family_report' && !x.admissible),
    '补报仅作为待核实说法进入时间线，未写入当前核实位置',
  );

  r.fire('推进至 18:14，李强到前台办理确认返所', { type: 'AdvanceClock', toVirtual: at(18, 14) });
  r.fire('接待员确认返所（原 A 房）', { type: 'ConfirmReturn', familyId: 'fam-li' });
  const runningAfterReturn = r.state.searchTasks.filter((t) => t.id === tid1 && (t.status === 'claimed' || t.status === 'open'));
  r.check(
    '返所确认后在途查找任务仍在执行（系统不自动撤任务）',
    runningAfterReturn.length === 1,
    '任务仍为已领取状态，必须显式收回，避免核查员白跑/任务失踪',
  );

  r.fire('取消并收回在途查找任务（取消确认）', {
    type: 'CancelSearchTask',
    taskId: tid1,
    reason: '本人已到前台完成返所确认，收回核查任务',
  });
  r.fire('主管页面：以「已返所报到」结案', {
    type: 'SupervisorCloseCase',
    caseId: cid,
    conclusion: 'returned',
    note: '前台 18:14 已核验本人',
  }, 'supervisor');

  const fam = r.state.families.find((f) => f.id === 'fam-li')!;
  const c = r.caseOf('p-li-qiang');
  const bA = roomBuckets(r.state, 'room-A');
  const loc = personCurrentLocation(r.state, 'p-li-qiang');
  r.check('人员当前位置＝已返所报到，家庭落在 A 房', fam.status === 'checked_in' && fam.currentRoomId === 'room-A' && loc.verified && loc.headline.includes('返所报到'), loc.headline);
  r.check('案件理由保留逾期/约定返所说明', c.reason.includes('18:00') && c.reason.includes('关怀核查'), c.reason.slice(0, 60) + '…');
  r.check('已无仍在执行的任务', r.state.searchTasks.every((t) => t.status === 'completed' || t.status === 'cancelled'), '所有查找任务均已收尾');
  r.check('床位保护已按原返所规则转为在场 4 床', bA.present === 4 && bA.protected === 0, `A 房在场 ${bA.present}/保护 ${bA.protected}`);
  r.check('案件已主管结案且结论为已返所', c.status === 'closed' && c.conclusion === 'returned', `${c.status}/${c.conclusion}`);
  r.invariantsOk();

  return {
    id: 'family-return',
    title: '回放一：家属补报返所',
    required: true,
    description: '无回应→派现场→家属补报“已返所”（不直接生效）→前台确认返所→任务仍在→显式收回→主管结案。验证当前位置、案件理由、在途任务与床位保护。',
    steps: r.steps,
    checks: r.checks,
    finalState: r.state,
  };
}

// ---------------------------------------------------------------------------
// 回放 2：核查员离线后补传 + 昨天目击今天不能证明找到
// ---------------------------------------------------------------------------

function replayOfflineBackfill(): ReplayResult {
  const r = new Runner('rp-offline');
  overdueSetup(r, [{ fam: 'fam-li', person: 'p-li-qiang' }], 'parallel');
  const cid = r.caseOf('p-li-qiang').id;

  const oldSight = r.state.sightings.find((s) => s.id === 'sight-old-li')!;
  r.blocked(
    '试图用昨晚 20:10 的旧目击认定“今天已找到”',
    { type: 'UseSightingAsProof', caseId: cid, sightingId: oldSight.id },
    '另一天',
  );
  const cAfterReject = r.caseOf('p-li-qiang');
  r.check(
    '旧目击被拒后案件仍核查中、无当前核实结论',
    cAfterReject.status === 'open' && !cAfterReject.currentVerification,
    `状态=${cAfterReject.status}，当前核实=${cAfterReject.currentVerification ? '有' : '无'}`,
  );

  r.fire('并行派发大厅查找', { type: 'DispatchSearch', caseIds: [cid], locationId: 'lobby', locationName: '一楼大厅' });
  const tid = r.state.searchTasks[r.state.searchTasks.length - 1].id;
  r.fire('核查员小周领取（随后离线）', { type: 'ClaimSearch', taskId: tid, inspectorId: 'insp-zhou' }, 'inspector');

  r.fire('推进至 18:40（恢复联网补传）', { type: 'AdvanceClock', toVirtual: at(18, 40) });
  // 观察发生在 18:24（离线记录），提交在 18:40（补传），同一核查日 → 采纳
  r.fire('补传回执：18:24 大厅实际找到李强', {
    type: 'SubmitSearchResults',
    taskId: tid,
    submittedAt: at(18, 40),
    results: [{ caseId: cid, outcome: 'found', observedAt: at(18, 24), note: '在大厅沙发旁找到，本人确认' }],
  }, 'inspector');

  const t = r.state.searchTasks.find((x) => x.id === tid)!;
  const e = t.entries[0];
  r.check(
    '回执分别记录观察时间 18:24 与提交时间 18:40',
    !!e && e.observedAt === at(18, 24) && e.submittedAt === at(18, 40) && e.admissible,
    `观察=${fmtTime(e?.observedAt ?? 0)}，提交=${fmtTime(e?.submittedAt ?? 0)}，采纳=${e?.admissible}`,
  );
  const loc = personCurrentLocation(r.state, 'p-li-qiang');
  r.check('人员当前位置更新为 18:24 大厅现场核实', loc.verified && loc.headline.includes('大厅'), loc.headline);

  // 跨天的“找到”回执即使补传也不可采纳（引擎层再验一次）
  r.fire('主管以现场找到结案', { type: 'SupervisorCloseCase', caseId: cid, conclusion: 'safe_field' }, 'supervisor');
  const fam = r.state.families.find((f) => f.id === 'fam-li')!;
  const bA = roomBuckets(r.state, 'room-A');
  r.check(
    '结案但未办返所：家庭仍暂离、A 房 4 床继续保护',
    fam.status === 'temp_leave' && bA.protected === 4 && bA.present === 0,
    `家庭=${fam.status}，A 在场${bA.present}/保护${bA.protected}`,
  );
  r.check('案件理由仍在', r.caseOf('p-li-qiang').reason.includes('超过约定返所时刻'), '案件理由保留');
  r.check('无仍在执行的任务', r.state.searchTasks.every((x) => x.status !== 'claimed' && x.status !== 'open'), '大厅任务已完成');
  r.invariantsOk();

  return {
    id: 'offline-backfill',
    title: '回放二：离线补传与旧目击拦截',
    required: true,
    description: '昨晚目击今天不能作为找到依据；核查员离线记录观察时间、恢复后补传提交时间，时效内回执才更新当前位置；主管结案不改变床位保护。',
    steps: r.steps,
    checks: r.checks,
    finalState: r.state,
  };
}

// ---------------------------------------------------------------------------
// 回放 3：共享任务部分完成（一项大厅任务关联两案，逐人回执）
// ---------------------------------------------------------------------------

function replaySharedPartial(): ReplayResult {
  const r = new Runner('rp-shared');
  // 先暂离 → 17:40 目击 → 18:05 逾期立案（时间只能向前，不能用 overdueSetup 后回拨）
  r.fire('李强一家登记暂离（至 18:00）', {
    type: 'RegisterLeave',
    familyId: 'fam-li',
    strategy: 'keep_room',
    expectedReturnAt: T18,
  });
  r.fire('王芳与女儿登记暂离（至 18:00）', {
    type: 'RegisterLeave',
    familyId: 'fam-wang',
    strategy: 'keep_room',
    expectedReturnAt: T18,
  });
  r.fire('推进至 17:40（两人最后在大厅）', { type: 'AdvanceClock', toVirtual: at(17, 40) });
  r.fire('登记李强 17:38 大厅目击', {
    type: 'RecordSighting',
    personId: 'p-li-qiang',
    locationId: 'lobby',
    locationName: '一楼大厅',
    observedAt: at(17, 38),
  });
  r.fire('登记王芳 17:40 大厅目击', {
    type: 'RecordSighting',
    personId: 'p-wang-fang',
    locationId: 'lobby',
    locationName: '一楼大厅',
  });
  r.fire('推进至 18:05（超过约定返所时刻）', { type: 'AdvanceClock', toVirtual: at(18, 5) });
  r.fire('李强立案（并行派单）', { type: 'OpenCareCase', personId: 'p-li-qiang', dispatchMode: 'parallel' });
  r.fire('王芳立案（并行派单）', { type: 'OpenCareCase', personId: 'p-wang-fang', dispatchMode: 'parallel' });
  const cLi = r.caseOf('p-li-qiang').id;
  const cWang = r.caseOf('p-wang-fang').id;

  r.fire('一项大厅任务同时关联李强、王芳两案', { type: 'DispatchSearch', caseIds: [cLi, cWang], locationId: 'lobby', locationName: '一楼大厅' });
  const tid = r.state.searchTasks[r.state.searchTasks.length - 1].id;
  r.check('只生成 1 个共享任务、含 2 名对象', r.state.searchTasks.length === 1 && r.state.searchTasks[0].targets.length === 2, `任务数=${r.state.searchTasks.length}`);
  r.fire('小陈领取共享任务', { type: 'ClaimSearch', taskId: tid, inspectorId: 'insp-chen' }, 'inspector');

  r.fire('推进至 18:09', { type: 'AdvanceClock', toVirtual: at(18, 9) });
  r.fire('先提交部分回执：李强＝实际找到（王芳暂未提交）', {
    type: 'SubmitSearchResults',
    taskId: tid,
    results: [{ caseId: cLi, outcome: 'found', note: '李强在大厅角落' }],
  }, 'inspector');
  let t = r.state.searchTasks.find((x) => x.id === tid)!;
  r.check(
    '部分完成：任务仍领取中，王芳仍待核查',
    t.status === 'claimed' && pendingTargetCount(t) === 1,
    `任务=${t.status}，待核查=${pendingTargetCount(t)} 人`,
  );
  r.check('李强案待主管确认，王芳案仍核查中', r.caseOf('p-li-qiang').status === 'pending_supervisor' && r.caseOf('p-wang-fang').status === 'open', '两案状态分化正确');

  r.fire('主管结案李强（现场找到）', { type: 'SupervisorCloseCase', caseId: cLi, conclusion: 'safe_field' }, 'supervisor');
  t = r.state.searchTasks.find((x) => x.id === tid)!;
  r.check(
    '结掉李强一案后，共享任务仍在、王芳对象仍 pending',
    (t.status === 'claimed' || t.status === 'open') && t.targets.find((x) => x.caseId === cWang)?.state === 'pending',
    `任务=${t.status}，王芳对象=${t.targets.find((x) => x.caseId === cWang)?.state}`,
  );

  r.fire('推进至 18:12，提交王芳结果：无法辨认', {
    type: 'AdvanceClock',
    toVirtual: at(18, 12),
  });
  r.fire('提交王芳＝无法辨认', {
    type: 'SubmitSearchResults',
    taskId: tid,
    results: [{ caseId: cWang, outcome: 'unidentified', note: '背影相似但未能确认' }],
  }, 'inspector');
  t = r.state.searchTasks.find((x) => x.id === tid)!;
  r.check('两人都有逐人回执后共享任务才完成', t.status === 'completed' && t.entries.length === 2, `任务=${t.status}，回执=${t.entries.length} 条`);
  r.check('“无法辨认”不能给王芳下安全结论', r.caseOf('p-wang-fang').status === 'open' && !r.caseOf('p-wang-fang').currentVerification, '王芳仍需各自取得核实结论');

  r.fire('另派走廊任务继续找王芳（并行模式无门禁）', { type: 'DispatchSearch', caseIds: [cWang], locationId: 'corridor', locationName: '楼层走廊/电梯厅' });
  const tid2 = r.state.searchTasks[r.state.searchTasks.length - 1].id;
  r.fire('小周领取走廊任务', { type: 'ClaimSearch', taskId: tid2, inspectorId: 'insp-zhou' }, 'inspector');
  r.fire('推进至 18:16 并提交走廊回执：王芳＝实际找到', { type: 'AdvanceClock', toVirtual: at(18, 16) });
  r.fire('提交王芳＝实际找到', {
    type: 'SubmitSearchResults',
    taskId: tid2,
    results: [{ caseId: cWang, outcome: 'found' }],
  }, 'inspector');
  r.fire('主管结案王芳', { type: 'SupervisorCloseCase', caseId: cWang, conclusion: 'safe_field' }, 'supervisor');

  const bA = roomBuckets(r.state, 'room-A');
  const bB = roomBuckets(r.state, 'room-B');
  r.check('两项查找任务均已完成、无在执行任务', r.state.searchTasks.every((x) => x.status === 'completed'), r.state.searchTasks.map((x) => x.status).join(','));
  r.check('床位保护始终未变：A 4 床、B 2 床', bA.protected === 4 && bB.protected === 2, `A保护${bA.protected}，B保护${bB.protected}`);
  r.check('回执逐人标明三种结果之一', r.state.searchTasks.flatMap((t) => t.entries).every((e) => ['found', 'not_found', 'unidentified'].includes(e.outcome)), '每条回执均带个人结论');
  r.invariantsOk();

  return {
    id: 'shared-partial',
    title: '回放三：共享任务部分完成',
    required: true,
    description: '一项大厅任务关联李强、王芳两案；回执逐人标明找到/未找到/无法辨认；部分提交任务不结束；结掉一案不撤另一案仍需要的任务，另一人仍须取得自己的结论。',
    steps: r.steps,
    checks: r.checks,
    finalState: r.state,
  };
}

// ---------------------------------------------------------------------------
// 回放 4：两个标签同时结案（事务串行：先到成功，后到明确冲突；同 commandId 幂等）
// ---------------------------------------------------------------------------

function replayConcurrentClose(): ReplayResult {
  const r = new Runner('rp-concurrent');
  overdueSetup(r, [{ fam: 'fam-li', person: 'p-li-qiang' }], 'contact_first');
  const cid = r.caseOf('p-li-qiang').id;
  r.fire('启动联络', { type: 'StartContact', caseId: cid });
  r.fire('推进 1 分钟（18:06）', { type: 'AdvanceClock', toVirtual: at(18, 6) });
  const aid = r.latestAttempt(cid).id;
  r.fire('记录：1 分钟取得本人当前确认', { type: 'ResolveContact', attemptId: aid, status: 'self_confirmed' });

  const closeCmd: CmdInput = { type: 'SupervisorCloseCase', commandId: 'tab-A-close-1', caseId: cid, conclusion: 'safe_contact', note: '两标签竞争' };
  r.fire('标签 A 事务内读取→校验→主管结案（先提交）', closeCmd, 'supervisor');

  // 标签 B 基于 A 提交后的最新状态执行（IndexedDB readwrite 事务串行的等价模型）
  r.blocked(
    '标签 B 用新 commandId 同时结案 → 被事务重核拒绝',
    { type: 'SupervisorCloseCase', commandId: 'tab-B-close-2', caseId: cid, conclusion: 'safe_contact' },
    '不能重复结案',
    'supervisor',
  );
  // 标签 A 因网络重试，同一 commandId 再发一次 → 幂等重复回执
  const dupOut = applyCommand(r.state, { ...closeCmd, commandId: 'tab-A-close-1' } as Command, { role: 'supervisor', realNow: 999 });
  r.state = dupOut.state;
  const dupReceipt = dupOut.receipts.some((x) => x.kind === 'duplicate_submission');
  r.steps.push({ label: '标签 A 同 commandId 重试 → 幂等重复回执', kind: 'duplicate', role: 'supervisor', ok: dupReceipt });
  r.check('重复结案命令只产生幂等回执', dupReceipt, dupReceipt ? 'duplicate_submission' : '未找到重复回执');

  const closed = r.state.careCases.filter((c) => c.id === cid && c.status === 'closed');
  const bA = roomBuckets(r.state, 'room-A');
  r.check('案件仅结案一次、结论唯一', closed.length === 1 && r.caseOf('p-li-qiang').conclusion === 'safe_contact', `closed=${closed.length}`);
  r.check('竞争期间床位保护不受影响（A 保护 4 床）', bA.protected === 4, `A 保护 ${bA.protected}`);
  r.check('案件理由仍可追溯', r.caseOf('p-li-qiang').reason.includes('超过约定返所时刻'), '理由保留');
  r.invariantsOk();

  return {
    id: 'concurrent-close',
    title: '回放四：两个标签同时结案',
    required: true,
    description: '多标签共享 IndexedDB，readwrite 事务串行：一个标签结案成功，另一个标签的结案在事务重核中被明确拒绝；相同 commandId 重试只得到幂等重复回执。',
    steps: r.steps,
    checks: r.checks,
    finalState: r.state,
  };
}

// ---------------------------------------------------------------------------
// 回放 5（附加）：取消一案不连坐共享任务，整体取消仍被在需案件阻止
// ---------------------------------------------------------------------------

function replayCancelNoCascade(): ReplayResult {
  const r = new Runner('rp-cancel');
  overdueSetup(
    r,
    [
      { fam: 'fam-li', person: 'p-li-qiang' },
      { fam: 'fam-wang', person: 'p-wang-fang' },
    ],
    'parallel',
  );
  const cLi = r.caseOf('p-li-qiang').id;
  const cWang = r.caseOf('p-wang-fang').id;
  r.fire('派发共享大厅任务', { type: 'DispatchSearch', caseIds: [cLi, cWang], locationId: 'lobby', locationName: '一楼大厅' });
  const tid = r.state.searchTasks[r.state.searchTasks.length - 1].id;
  r.fire('小陈领取', { type: 'ClaimSearch', taskId: tid, inspectorId: 'insp-chen' }, 'inspector');

  r.fire('接待员确认后取消误建/重复的李强案（需填原因）', { type: 'CancelCareCase', caseId: cLi, reason: '与另一接待员重复立案，经核对取消本案' });
  let t = r.state.searchTasks.find((x) => x.id === tid)!;
  r.check('李强案已取消', r.caseOf('p-li-qiang').status === 'cancelled', r.caseOf('p-li-qiang').status);
  r.check('共享任务未被撤掉，仍服务王芳', (t.status === 'claimed' || t.status === 'open') && t.targets.find((x) => x.caseId === cWang)?.state === 'pending', `任务=${t.status}`);

  r.blocked(
    '此时试图整体取消大厅任务 → 被王芳案需要的规则阻止',
    { type: 'CancelSearchTask', taskId: tid, reason: '想一起撤掉' },
    '仍被',
  );

  r.fire('提交王芳＝实际找到', {
    type: 'SubmitSearchResults',
    taskId: tid,
    results: [{ caseId: cWang, outcome: 'found' }],
  }, 'inspector');
  r.fire('主管结案王芳', { type: 'SupervisorCloseCase', caseId: cWang, conclusion: 'safe_field' }, 'supervisor');
  const bA = roomBuckets(r.state, 'room-A');
  const bB = roomBuckets(r.state, 'room-B');
  r.check('两家庭床位保护始终未变（A4/B2）', bA.protected === 4 && bB.protected === 2, `A${bA.protected}/B${bB.protected}`);
  r.invariantsOk();

  return {
    id: 'cancel-no-cascade',
    title: '回放五：取消案件不连坐共享任务',
    description: '取消已不需要的一案只摘除其在共享任务中的对象；另一案仍需要时任务保留，且整体取消任务会被引擎拒绝。',
    steps: r.steps,
    checks: r.checks,
    finalState: r.state,
  };
}

// ---------------------------------------------------------------------------
// 回放 6（附加）：联系人说法与现场冲突 → 主管继续核实/裁决
// ---------------------------------------------------------------------------

function replayConflict(): ReplayResult {
  const r = new Runner('rp-conflict');
  overdueSetup(r, [{ fam: 'fam-li', person: 'p-li-qiang' }], 'parallel');
  const cid = r.caseOf('p-li-qiang').id;
  r.fire('启动联络', { type: 'StartContact', caseId: cid });
  const aid = r.latestAttempt(cid).id;
  r.fire('联系人称“李强和我们在外地在一起”', {
    type: 'ResolveContact',
    attemptId: aid,
    status: 'reached_claim',
    claim: { kind: 'offsite_with_family', text: '他跟我们在城西亲戚家，今晚不回所了' },
  });
  r.fire('派发大厅查找并领取', { type: 'DispatchSearch', caseIds: [cid], locationId: 'lobby', locationName: '一楼大厅' });
  const tid = r.state.searchTasks[r.state.searchTasks.length - 1].id;
  r.fire('小陈领取', { type: 'ClaimSearch', taskId: tid, inspectorId: 'insp-chen' }, 'inspector');
  r.fire('现场回执：大厅实际找到李强（与联系人说法冲突）', {
    type: 'SubmitSearchResults',
    taskId: tid,
    results: [{ caseId: cid, outcome: 'found' }],
  }, 'inspector');
  r.check('系统检测冲突并升级主管', r.caseOf('p-li-qiang').status === 'awaiting_supervisor' && !!r.caseOf('p-li-qiang').conflictSummary, r.caseOf('p-li-qiang').status);

  r.fire('主管决定继续核实（查监控 + 再联系）', {
    type: 'SupervisorDecision',
    caseId: cid,
    decision: 'continue',
    note: '说法与现场直接矛盾',
    nextAction: '调看大厅监控确认，并请李建国再次让李强本人回电',
  }, 'supervisor');
  r.check('案件回到核查中且下一动作已更新', r.caseOf('p-li-qiang').status === 'open' && r.caseOf('p-li-qiang').nextAction.includes('监控'), r.caseOf('p-li-qiang').nextAction);

  r.fire('主管复核后裁决采信现场记录并结案', {
    type: 'SupervisorDecision',
    caseId: cid,
    decision: 'uphold_field',
    note: '监控与两名核查员回执一致',
  }, 'supervisor');
  r.check('最终以现场找到结案', r.caseOf('p-li-qiang').status === 'closed' && r.caseOf('p-li-qiang').conclusion === 'safe_field', `${r.caseOf('p-li-qiang').status}`);
  r.invariantsOk();

  return {
    id: 'conflict',
    title: '回放六：说法冲突交主管核实',
    description: '联系人称人在外地，与大厅现场找到回执冲突，系统自动升级主管；主管可要求继续核实并指定下一动作，或采信证据结案。',
    steps: r.steps,
    checks: r.checks,
    finalState: r.state,
  };
}

// ---------------------------------------------------------------------------
// 四种派单时效：用真实命令测量结案等待与核查员占用，核对静态模型
// ---------------------------------------------------------------------------

export interface TimingSimulationResult {
  key: string;
  title: string;
  expectedWait: number;
  measuredWait: number;
  expectedInspectorMin: number;
  measuredInspectorMin: number;
  ok: boolean;
  detail: string;
}

function runOneTiming(mode: 'contact_first' | 'parallel', branch: 'timely' | 'timeout'): TimingSimulationResult {
  const id = `timing-${mode}-${branch}`;
  const r = new Runner(id);
  overdueSetup(r, [{ fam: 'fam-li', person: 'p-li-qiang' }], mode);
  const cid = r.caseOf('p-li-qiang').id;
  const t0 = at(18, 5);

  r.fire('启动联络', { type: 'StartContact', caseId: cid });

  if (mode === 'parallel') {
    r.fire('同时派发大厅查找', { type: 'DispatchSearch', caseIds: [cid], locationId: 'lobby', locationName: '一楼大厅' });
    const tid = r.state.searchTasks[r.state.searchTasks.length - 1].id;
    r.fire('立即领取任务', { type: 'ClaimSearch', taskId: tid, inspectorId: 'insp-chen' }, 'inspector');

    if (branch === 'timely') {
      r.fire('推进 1 分钟', { type: 'AdvanceClock', toVirtual: t0 + 60_000 });
      const aid = r.latestAttempt(cid).id;
      r.fire('本人当前确认', { type: 'ResolveContact', attemptId: aid, status: 'self_confirmed' });
      r.fire('显式收回在途任务', { type: 'CancelSearchTask', taskId: tid, reason: '联络已确认本人安全' });
      r.fire('主管即时结案', { type: 'SupervisorCloseCase', caseId: cid, conclusion: 'safe_contact' }, 'supervisor');
    } else {
      r.fire('推进到第 4 分钟', { type: 'AdvanceClock', toVirtual: t0 + 4 * 60_000 });
      r.fire('第 4 分钟现场找到并提交回执', {
        type: 'SubmitSearchResults',
        taskId: tid,
        results: [{ caseId: cid, outcome: 'found' }],
      }, 'inspector');
      r.fire('主管据现场回执结案（第 4 分钟，早于联络超时）', {
        type: 'SupervisorCloseCase',
        caseId: cid,
        conclusion: 'safe_field',
      }, 'supervisor');
    }
  } else if (branch === 'timely') {
    r.fire('推进 1 分钟', { type: 'AdvanceClock', toVirtual: t0 + 60_000 });
    const aid = r.latestAttempt(cid).id;
    r.fire('本人当前确认', { type: 'ResolveContact', attemptId: aid, status: 'self_confirmed' });
    r.fire('主管结案（未派现场）', { type: 'SupervisorCloseCase', caseId: cid, conclusion: 'safe_contact' }, 'supervisor');
  } else {
    r.fire('推进 5 分钟', { type: 'AdvanceClock', toVirtual: t0 + 5 * 60_000 });
    const aid = r.latestAttempt(cid).id;
    r.fire('5 分钟无回应', { type: 'ResolveContact', attemptId: aid, status: 'no_answer' });
    r.fire('超时后派发大厅查找', { type: 'DispatchSearch', caseIds: [cid], locationId: 'lobby', locationName: '一楼大厅' });
    const tid = r.state.searchTasks[r.state.searchTasks.length - 1].id;
    r.fire('领取任务', { type: 'ClaimSearch', taskId: tid, inspectorId: 'insp-chen' }, 'inspector');
    r.fire('再推进 4 分钟（总计第 9 分钟）', { type: 'AdvanceClock', toVirtual: t0 + 9 * 60_000 });
    r.fire('检查 4 分钟后提交找到回执', {
      type: 'SubmitSearchResults',
      taskId: tid,
      results: [{ caseId: cid, outcome: 'found' }],
    }, 'inspector');
    r.fire('主管结案', { type: 'SupervisorCloseCase', caseId: cid, conclusion: 'safe_field' }, 'supervisor');
  }

  const c = r.caseOf('p-li-qiang');
  const measuredWait = Math.round(((c.closedAt ?? c.openedAt) - c.openedAt) / 60_000);
  let measuredInspectorMin = 0;
  for (const t of r.state.searchTasks) {
    if (t.claimedAt != null) {
      const end = t.completedAt ?? t.cancelledAt ?? r.state.virtualNow;
      measuredInspectorMin += Math.round((end - t.claimedAt) / 60_000);
    }
  }
  const model = compareDispatchTiming().find((x) => x.mode === mode && x.branch === branch)!;
  const ok = measuredWait === model.closeWaitMin && measuredInspectorMin === model.inspectorMinutes;
  return {
    key: id,
    title: model.title,
    expectedWait: model.closeWaitMin,
    measuredWait,
    expectedInspectorMin: model.inspectorMinutes,
    measuredInspectorMin,
    ok,
    detail: ok
      ? `真实命令测量与样例模型一致：等待 ${measuredWait} 分钟、核查员占用 ${measuredInspectorMin} 人·分钟`
      : `模型 等待${model.closeWaitMin}/占用${model.inspectorMinutes}，实测 等待${measuredWait}/占用${measuredInspectorMin}`,
  };
}

export function runAllTimingSimulations(): TimingSimulationResult[] {
  return [
    runOneTiming('contact_first', 'timely'),
    runOneTiming('contact_first', 'timeout'),
    runOneTiming('parallel', 'timely'),
    runOneTiming('parallel', 'timeout'),
  ];
}

export const REPLAY_METAS: { id: string; title: string; required?: boolean; description: string }[] = [
  { id: 'family-return', title: '家属补报返所', required: true, description: '补报不直接生效，前台确认后转在场，在途任务显式收回。' },
  { id: 'offline-backfill', title: '离线后补传', required: true, description: '观察时间与提交时间分离；昨天目击不能证明今天找到。' },
  { id: 'shared-partial', title: '共享任务部分完成', required: true, description: '一大厅任务关联两案，逐人回执，部分完成不结束任务。' },
  { id: 'concurrent-close', title: '两个标签同时结案', required: true, description: '事务串行：后结案被拒，同 commandId 幂等。' },
  { id: 'cancel-no-cascade', title: '取消案件不连坐', description: '取消一案不撤另一案需要的共享任务。' },
  { id: 'conflict', title: '证据冲突交主管', description: '联系人说法与现场记录冲突，主管继续核实或裁决。' },
];

export function runReplay(id: string): ReplayResult {
  switch (id) {
    case 'family-return':
      return replayFamilyReturn();
    case 'offline-backfill':
      return replayOfflineBackfill();
    case 'shared-partial':
      return replaySharedPartial();
    case 'concurrent-close':
      return replayConcurrentClose();
    case 'cancel-no-cascade':
      return replayCancelNoCascade();
    case 'conflict':
      return replayConflict();
    default:
      throw new Error(`未知回放: ${id}`);
  }
}
