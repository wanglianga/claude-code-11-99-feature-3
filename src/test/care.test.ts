import { describe, expect, it } from 'vitest';
import { evaluateObservation } from '../engine/care';
import { applyCommand, checkInvariants } from '../engine/engine';
import {
  REPLAY_METAS,
  runAllTimingSimulations,
  runReplay,
} from '../engine/replay';
import { seedState } from '../engine/seed';
import type { Command, Role, ShelterState } from '../engine/types';
import { migrateState } from '../worker/store';

let cid = 0;
const nid = () => `care-test-${++cid}`;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type AnyCmd = DistributiveOmit<Command, 'commandId'> & { commandId?: string };

function run(state: ShelterState, cmd: AnyCmd, role: Role = 'receptionist', realNow = 10_000) {
  const full = { ...cmd, commandId: cmd.commandId ?? nid() } as Command;
  return applyCommand(state, full, { role, realNow });
}

function ok(state: ShelterState, cmd: AnyCmd, role: Role = 'receptionist'): ShelterState {
  const out = run(state, cmd, role);
  if (out.error) throw new Error(`命令意外失败: ${out.error}`);
  return out.state;
}

function fail(state: ShelterState, cmd: AnyCmd, role: Role = 'receptionist'): string {
  const out = run(state, cmd, role);
  if (!out.error) throw new Error('命令意外成功');
  return out.error;
}

const T18 = new Date('2026-11-26T18:00:00').getTime();
const T1805 = new Date('2026-11-26T18:05:00').getTime();

function overdueCareState(mode: 'contact_first' | 'parallel' = 'parallel'): ShelterState {
  let s = seedState();
  s = ok(s, { type: 'RegisterLeave', familyId: 'fam-li', strategy: 'keep_room', expectedReturnAt: T18 });
  s = ok(s, { type: 'AdvanceClock', toVirtual: T1805 });
  s = ok(s, { type: 'OpenCareCase', personId: 'p-li-qiang', dispatchMode: mode });
  return s;
}

function expectInvariantsOk(state: ShelterState) {
  const bad = checkInvariants(state).filter((r) => !r.ok);
  expect(bad.map((b) => `${b.name}: ${b.detail}`)).toEqual([]);
}

describe('规定回放全部可执行且断言成立', () => {
  for (const meta of REPLAY_METAS) {
    it(`回放 ${meta.id}：${meta.title}`, () => {
      const r = runReplay(meta.id);
      const failedSteps = r.steps.filter((s) => !s.ok);
      expect(failedSteps.map((s) => `${s.label} -> ${s.error ?? '未通过'}`)).toEqual([]);
      const failedChecks = r.checks.filter((c) => !c.ok);
      expect(failedChecks.map((c) => `${c.name}: ${c.detail}`)).toEqual([]);
      expectInvariantsOk(r.finalState);
    });
  }
});

describe('派单时效：真实命令测量与样例模型一致', () => {
  it('及时联络 1 分钟 / 超时 5+4 分钟；核查员占用 0/4；并行 1/4', () => {
    const rows = runAllTimingSimulations();
    for (const r of rows) {
      expect(r.ok, r.detail).toBe(true);
    }
    const get = (mode: string, branch: string) => rows.find((r) => r.key.endsWith(`${mode}-${branch}`))!;
    expect(get('contact_first', 'timely')).toMatchObject({ measuredWait: 1, measuredInspectorMin: 0 });
    expect(get('contact_first', 'timeout')).toMatchObject({ measuredWait: 9, measuredInspectorMin: 4 });
    expect(get('parallel', 'timely')).toMatchObject({ measuredWait: 1, measuredInspectorMin: 1 });
    expect(get('parallel', 'timeout')).toMatchObject({ measuredWait: 4, measuredInspectorMin: 4 });
  });
});

describe('立案与约定联系方式', () => {
  it('每案保存人员、案件理由、约定联系方式、下一动作；同一人不能重复立案', () => {
    let s = seedState();
    s = ok(s, { type: 'RegisterLeave', familyId: 'fam-li', strategy: 'keep_room', expectedReturnAt: T18 });
    s = ok(s, { type: 'AdvanceClock', toVirtual: T1805 });
    s = ok(s, { type: 'OpenCareCase', personId: 'p-li-qiang', dispatchMode: 'contact_first' });
    const c = s.careCases[0];
    expect(c.code).toBe('C1');
    expect(c.personId).toBe('p-li-qiang');
    expect(c.reason).toContain('18:00');
    expect(c.agreedContact).toMatchObject({ name: '李建国', phone: '139****1122' });
    expect(c.nextAction).toContain('先联系');
    expect(c.lastKnownWhereabouts).toBe('一楼大厅'); // 种子里的旧目击
    expect(c.timeline.find((x) => x.kind === 'last_known')?.text).toContain('不能证明当前已找到');
    expectInvariantsOk(s);
    const err = fail(s, { type: 'OpenCareCase', personId: 'p-li-qiang', dispatchMode: 'parallel' });
    expect(err).toContain('已有进行中的核查案件');
  });

  it('缺少约定联系方式且未在命令中补全时拒绝立案', () => {
    const s = seedState(); // 赵敏一家没有联系方式
    const err = fail(s, { type: 'OpenCareCase', personId: 'p-zhao-min', dispatchMode: 'parallel' });
    expect(err).toContain('约定联系人');
    const s2 = ok(s, {
      type: 'OpenCareCase',
      personId: 'p-zhao-min',
      dispatchMode: 'parallel',
      agreedContact: { name: '赵兰', relation: '姑姑', channel: 'phone', phone: '138****0000' },
    });
    expect(s2.careCases[0].agreedContact.name).toBe('赵兰');
  });
});

describe('先联络派单门禁', () => {
  it('未联络且未超 5 分钟不能派现场；无回应后可派；并行模式不受门禁', () => {
    let s = overdueCareState('contact_first');
    const cid = s.careCases[0].id;
    let err = fail(s, { type: 'DispatchSearch', caseIds: [cid], locationId: 'lobby', locationName: '大厅' });
    expect(err).toContain('先联络');
    // 启动联络后立即派仍被拦（尚无结果、未超时）
    s = ok(s, { type: 'StartContact', caseId: cid });
    err = fail(s, { type: 'DispatchSearch', caseIds: [cid], locationId: 'lobby', locationName: '大厅' });
    expect(err).toContain('先联络');
    // 5 分钟无回应 → 可派
    s = ok(s, { type: 'AdvanceClock', toVirtual: T1805 + 5 * 60_000 });
    const aid = s.contactAttempts[0].id;
    s = ok(s, { type: 'ResolveContact', attemptId: aid, status: 'no_answer' });
    s = ok(s, { type: 'DispatchSearch', caseIds: [cid], locationId: 'lobby', locationName: '大厅' });
    expect(s.searchTasks).toHaveLength(1);

    // 并行模式一开始就可派
    const p = overdueCareState('parallel');
    const pcid = p.careCases[0].id;
    const p2 = ok(p, { type: 'DispatchSearch', caseIds: [pcid], locationId: 'lobby', locationName: '大厅' });
    expect(p2.searchTasks).toHaveLength(1);
  });
});

describe('两名核查员的领取容量', () => {
  it('每人同时只能在办一项；两人占满后第三人任务无法领取，交工后释放', () => {
    let s = seedState();
    const caseIds: string[] = [];
    for (const pid of ['p-li-qiang', 'p-wang-fang', 'p-chen-wei']) {
      s = ok(s, { type: 'OpenCareCase', personId: pid, dispatchMode: 'parallel' });
      caseIds.push(s.careCases.find((c) => c.personId === pid)!.id);
    }
    const taskIds: string[] = [];
    for (const cid of caseIds) {
      s = ok(s, { type: 'DispatchSearch', caseIds: [cid], locationId: 'lobby', locationName: '大厅' });
      taskIds.push(s.searchTasks[s.searchTasks.length - 1].id);
    }
    s = ok(s, { type: 'ClaimSearch', taskId: taskIds[0], inspectorId: 'insp-chen' }, 'inspector');
    s = ok(s, { type: 'ClaimSearch', taskId: taskIds[1], inspectorId: 'insp-zhou' }, 'inspector');
    // 小陈已在办，不能再领
    const err = fail(s, { type: 'ClaimSearch', taskId: taskIds[2], inspectorId: 'insp-chen' }, 'inspector');
    expect(err).toContain('已在办');
    expect(err).toContain('2 名');
    // 任务不能被重复领取
    const err2 = fail(s, { type: 'ClaimSearch', taskId: taskIds[0], inspectorId: 'insp-zhou' }, 'inspector');
    expect(err2).toContain('已被');
    // 小陈提交后释放容量，可领第三个
    s = ok(
      s,
      { type: 'SubmitSearchResults', taskId: taskIds[0], results: [{ caseId: caseIds[0], outcome: 'found' }] },
      'inspector',
    );
    s = ok(s, { type: 'ClaimSearch', taskId: taskIds[2], inspectorId: 'insp-chen' }, 'inspector');
    expect(s.searchTasks.find((t) => t.id === taskIds[2])?.claimedBy).toBe('insp-chen');
    expectInvariantsOk(s);
  });
});

describe('观察时效与离线补传', () => {
  it('跨天观察不可采纳；同一核查日的观察/提交时间分别留痕；未来观察被拒', () => {
    const yesterday = new Date('2026-11-25T20:00:00').getTime();
    const today = new Date('2026-11-26T18:24:00').getTime();
    const submit = new Date('2026-11-26T18:40:00').getTime();
    expect(evaluateObservation(yesterday, submit).admissible).toBe(false);
    expect(evaluateObservation(today, submit).admissible).toBe(true);
    expect(evaluateObservation(submit + 999_999, submit).admissible).toBe(false);

    let s = overdueCareState('parallel');
    const cid = s.careCases[0].id;
    s = ok(s, { type: 'DispatchSearch', caseIds: [cid], locationId: 'lobby', locationName: '大厅' });
    const tid = s.searchTasks[0].id;
    s = ok(s, { type: 'ClaimSearch', taskId: tid, inspectorId: 'insp-zhou' }, 'inspector');
    // 昨天观察、今天补传“找到” → 受理但不采纳，不能形成当前核实
    s = ok(
      s,
      {
        type: 'SubmitSearchResults',
        taskId: tid,
        submittedAt: submit,
        results: [{ caseId: cid, outcome: 'found', observedAt: yesterday }],
      },
      'inspector',
    );
    const c = s.careCases[0];
    expect(c.currentVerification).toBeUndefined();
    expect(c.status).toBe('open');
    const entry = s.searchTasks[0].entries[0];
    expect(entry.admissible).toBe(false);
    expect(entry.staleReason).toContain('另一天');
    expect(c.timeline.some((x) => x.kind === 'field_found' && x.admissible === false)).toBe(true);
    expectInvariantsOk(s);

    // 未来观察时间整批拒绝
    const s2 = overdueCareState('parallel');
    const cid2 = s2.careCases[0].id;
    let t = ok(s2, { type: 'DispatchSearch', caseIds: [cid2], locationId: 'lobby', locationName: '大厅' });
    const tid2 = t.searchTasks[0].id;
    t = ok(t, { type: 'ClaimSearch', taskId: tid2, inspectorId: 'insp-chen' }, 'inspector');
    const err = fail(
      t,
      {
        type: 'SubmitSearchResults',
        taskId: tid2,
        submittedAt: T1805,
        results: [{ caseId: cid2, outcome: 'found', observedAt: T1805 + 10 * 60_000 }],
      },
      'inspector',
    );
    expect(err).toContain('观察时间不能晚于提交时间');
  });

  it('种子中的昨晚旧目击不能直接作为结案依据', () => {
    let s = overdueCareState('parallel');
    const cid = s.careCases[0].id;
    const err = fail(s, { type: 'UseSightingAsProof', caseId: cid, sightingId: 'sight-old-li' }, 'duty');
    expect(err).toContain('另一天');
    expect(s.careCases[0].currentVerification).toBeUndefined();
  });
});

describe('共享任务与取消规则（引擎级补充）', () => {
  it('取消一个案件不撤销共享任务；仍被需要时整体取消被拒', () => {
    let s = seedState();
    s = ok(s, { type: 'RegisterLeave', familyId: 'fam-li', strategy: 'keep_room', expectedReturnAt: T18 });
    s = ok(s, { type: 'RegisterLeave', familyId: 'fam-wang', strategy: 'keep_room', expectedReturnAt: T18 });
    s = ok(s, { type: 'AdvanceClock', toVirtual: T1805 });
    s = ok(s, { type: 'OpenCareCase', personId: 'p-li-qiang', dispatchMode: 'parallel' });
    s = ok(s, { type: 'OpenCareCase', personId: 'p-wang-fang', dispatchMode: 'parallel' });
    const cLi = s.careCases.find((c) => c.personId === 'p-li-qiang')!.id;
    const cWang = s.careCases.find((c) => c.personId === 'p-wang-fang')!.id;
    s = ok(s, { type: 'DispatchSearch', caseIds: [cLi, cWang], locationId: 'lobby', locationName: '大厅' });
    const tid = s.searchTasks[0].id;
    s = ok(s, { type: 'ClaimSearch', taskId: tid, inspectorId: 'insp-chen' }, 'inspector');
    s = ok(s, { type: 'CancelCareCase', caseId: cLi, reason: '重复立案' });
    const t = s.searchTasks[0];
    expect(t.status).toBe('claimed');
    expect(t.targets.find((x) => x.caseId === cLi)?.state).toBe('stood_down');
    expect(t.targets.find((x) => x.caseId === cWang)?.state).toBe('pending');
    const err = fail(s, { type: 'CancelSearchTask', taskId: tid, reason: '全撤' });
    expect(err).toContain('仍被');
    expect(err).toContain('王芳');
    expectInvariantsOk(s);
  });
});

describe('角色权限与主管结案约束', () => {
  it('核查员不能立案；接待员不能领取/提交；只有主管能结案', () => {
    let s = overdueCareState('parallel');
    const cid = s.careCases[0].id;
    expect(fail(s, { type: 'OpenCareCase', personId: 'p-wang-fang', dispatchMode: 'parallel' }, 'inspector')).toContain('无权');
    s = ok(s, { type: 'DispatchSearch', caseIds: [cid], locationId: 'lobby', locationName: '大厅' });
    const tid = s.searchTasks[0].id;
    expect(fail(s, { type: 'ClaimSearch', taskId: tid, inspectorId: 'insp-chen' }, 'receptionist')).toContain('无权');
    s = ok(s, { type: 'ClaimSearch', taskId: tid, inspectorId: 'insp-chen' }, 'inspector');
    expect(
      fail(s, { type: 'SubmitSearchResults', taskId: tid, results: [{ caseId: cid, outcome: 'found' }] }, 'receptionist'),
    ).toContain('无权');
    expect(fail(s, { type: 'SupervisorCloseCase', caseId: cid, conclusion: 'safe_field' }, 'receptionist')).toContain('无权');
  });

  it('“已返所”结案前必须先完成前台返所确认', () => {
    const s = overdueCareState('parallel');
    const cid = s.careCases[0].id;
    const err = fail(s, { type: 'SupervisorCloseCase', caseId: cid, conclusion: 'returned' }, 'supervisor');
    expect(err).toContain('确认返所');
  });

  it('两标签用不同 commandId 结案：后到被拒；相同 commandId 幂等', () => {
    let s = overdueCareState('contact_first');
    const cid = s.careCases[0].id;
    s = ok(s, { type: 'StartContact', caseId: cid });
    s = ok(s, { type: 'AdvanceClock', toVirtual: T1805 + 60_000 });
    const aid = s.contactAttempts[0].id;
    s = ok(s, { type: 'ResolveContact', attemptId: aid, status: 'self_confirmed' });
    const cmdA: AnyCmd = { type: 'SupervisorCloseCase', commandId: 'tab-A', caseId: cid, conclusion: 'safe_contact' };
    s = ok(s, cmdA, 'supervisor');
    const err = fail(
      s,
      { type: 'SupervisorCloseCase', commandId: 'tab-B', caseId: cid, conclusion: 'safe_contact' },
      'supervisor',
    );
    expect(err).toContain('不能重复结案');
    const dup = run(s, cmdA, 'supervisor');
    expect(dup.receipts.some((r) => r.kind === 'duplicate_submission')).toBe(true);
    expect(s.careCases.filter((c) => c.id === cid && c.status === 'closed')).toHaveLength(1);
  });
});

describe('联系失败只升级下一动作（隐私边界）', () => {
  it('无回应后 nextAction 建议派现场，案件时间线不含对外发布动作', () => {
    let s = overdueCareState('contact_first');
    const cid = s.careCases[0].id;
    s = ok(s, { type: 'StartContact', caseId: cid });
    s = ok(s, { type: 'AdvanceClock', toVirtual: T1805 + 5 * 60_000 });
    const aid = s.contactAttempts[0].id;
    s = ok(s, { type: 'ResolveContact', attemptId: aid, status: 'no_answer' });
    const c = s.careCases[0];
    expect(c.nextAction).toContain('派发公共区域');
    expect(c.nextAction).toContain('不会自动发布个人位置');
    // 没有任何“外部消息/发布位置”类型的记录
    expect(s.receipts.some((r) => /已向外部发送|发布位置给/.test(r.summary))).toBe(false);
  });
});

describe('IndexedDB 旧状态迁移', () => {
  it('缺少关怀子域字段的早期状态被补齐，且不覆盖已有数据', () => {
    const old = seedState() as unknown as Record<string, unknown>;
    delete old.people;
    delete old.inspectors;
    delete old.careCases;
    delete old.searchTasks;
    delete old.caseSeq;
    const migrated = migrateState(old);
    expect(migrated.people.length).toBeGreaterThan(0);
    expect(migrated.inspectors).toHaveLength(2);
    expect(migrated.careCases).toEqual([]);
    expect(migrated.searchTasks).toEqual([]);
    expect(migrated.caseSeq).toBe(0);
    // 原有数据保留
    expect(migrated.rooms).toHaveLength(2);
    expect(migrated.families.find((f) => f.id === 'fam-li')?.name).toBe('李强一家');
    // 非对象输入回退到全新种子
    expect(migrateState(undefined).families.length).toBeGreaterThan(0);
  });
});
