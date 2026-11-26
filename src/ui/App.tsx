import { useEffect, useMemo, useState } from 'react';
import { activeCareCases } from '../engine/care';
import { activePromiseOf } from '../engine/engine';
import { fmtDateTime } from '../engine/format';
import type { Command, ProtectionStrategy, Role, ShelterState } from '../engine/types';
import { WorkerClient } from './client';
import { CarePage, type SendCmd } from './CareViews';
import { LabPage } from './LabView';
import { SupervisorPage } from './SupervisorView';
import {
  DraftPanel,
  FamilyList,
  InvariantsPanel,
  LeavePanel,
  NewFamilyForm,
  PendingPlacementPanel,
  ReceiptsPanel,
  ROLE_LABEL,
  RoomCard,
  TasksPanel,
} from './components';

const ROLES: Role[] = ['receptionist', 'duty', 'inspector', 'supervisor', 'bed_manager'];
type Tab = 'beds' | 'care' | 'supervisor' | 'lab';
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type CmdInput = DistributiveOmit<Command, 'commandId'>;

/** 局域网 http 直连等非安全上下文可能没有 crypto.randomUUID，提供兜底 */
function newCommandId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `cmd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export default function App() {
  const [client] = useState(() => new WorkerClient());
  const [state, setState] = useState<ShelterState | null>(null);
  const [role, setRole] = useState<Role>(() => {
    const saved = localStorage.getItem('shelter-role');
    return saved === 'duty' || saved === 'bed_manager' || saved === 'inspector' || saved === 'supervisor'
      ? saved
      : 'receptionist';
  });
  const [inspectorId, setInspectorIdState] = useState<string>(() => localStorage.getItem('shelter-inspector') || 'insp-chen');
  const [tab, setTab] = useState<Tab>('beds');
  const [loadingDemo, setLoadingDemo] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draftFor, setDraftFor] = useState<string | null>(null);
  const [leaveFor, setLeaveFor] = useState<string | null>(null);
  /** 每个家庭最近一次暂离命令（用于演示“重复暂离回执”的幂等） */
  const [lastLeaveCmd, setLastLeaveCmd] = useState<Record<string, Command>>({});
  const [tabId] = useState(() => Math.random().toString(36).slice(2, 6).toUpperCase());

  useEffect(() => {
    client.onState(setState);
    void client.refreshState();
  }, [client]);

  const run = async (cmd: Command, asRole: Role = role): Promise<boolean> => {
    const r = await client.cmd(cmd, asRole);
    if (!r.ok && r.error) setError(r.error);
    else setError(null);
    await client.refreshState();
    return r.ok;
  };

  const newCmd = (cmd: CmdInput): Command => ({
    ...cmd,
    commandId: newCommandId(),
  }) as Command;

  /** 关怀核查子域统一发送入口（自动补 commandId，角色取当前下拉） */
  const send: SendCmd = (cmd) => {
    void run(newCmd(cmd as CmdInput));
  };

  const setInspectorId = (id: string) => {
    setInspectorIdState(id);
    localStorage.setItem('shelter-inspector', id);
  };

  /** 一键构建关怀核查可操作样例：两案逾期 + 共享大厅任务部分完成 */
  const loadCareDemo = async () => {
    if (loadingDemo) return;
    if (!window.confirm('将重置当前浏览器中的演示数据，并构建「李强/王芳逾期、一项大厅共享任务、李强已找到」样例，是否继续？')) return;
    setLoadingDemo(true);
    setError(null);
    try {
      const T18 = new Date(2026, 10, 26, 18, 0).getTime();
      const T1805 = new Date(2026, 10, 26, 18, 5).getTime();
      const seq: { cmd: CmdInput; as: Role }[] = [
        { cmd: { type: 'ResetDemo' }, as: 'receptionist' },
        { cmd: { type: 'RegisterLeave', familyId: 'fam-li', strategy: 'keep_room', expectedReturnAt: T18 }, as: 'receptionist' },
        { cmd: { type: 'RegisterLeave', familyId: 'fam-wang', strategy: 'keep_room', expectedReturnAt: T18 }, as: 'receptionist' },
        { cmd: { type: 'AdvanceClock', toVirtual: T1805 }, as: 'receptionist' },
        { cmd: { type: 'OpenCareCase', personId: 'p-li-qiang', dispatchMode: 'parallel' }, as: 'receptionist' },
        { cmd: { type: 'OpenCareCase', personId: 'p-wang-fang', dispatchMode: 'parallel' }, as: 'receptionist' },
      ];
      for (const s of seq) {
        const ok = await run(newCmd(s.cmd), s.as);
        if (!ok) return;
      }
      let s = await client.getState();
      const cLi = s.careCases.find((c) => c.personId === 'p-li-qiang' && c.status === 'open')?.id;
      const cWang = s.careCases.find((c) => c.personId === 'p-wang-fang' && c.status === 'open')?.id;
      if (!cLi || !cWang) {
        setError('样例案件创建失败');
        return;
      }
      if (!(await run(newCmd({ type: 'DispatchSearch', caseIds: [cLi, cWang], locationId: 'lobby', locationName: '一楼大厅' })))) return;
      s = await client.getState();
      const taskId = s.searchTasks[s.searchTasks.length - 1]?.id;
      if (!taskId) return;
      if (!(await run(newCmd({ type: 'ClaimSearch', taskId, inspectorId: 'insp-chen' }), 'inspector'))) return;
      if (
        !(await run(
          newCmd({
            type: 'SubmitSearchResults',
            taskId,
            results: [{ caseId: cLi, outcome: 'found', note: '李强在大厅沙发旁，本人确认' }],
          }),
          'inspector',
        ))
      )
        return;
      setInspectorId('insp-chen');
      setTab('care');
    } finally {
      setLoadingDemo(false);
    }
  };

  const handlers = useMemo(
    () => ({
      onStartDraft: (familyId: string) => {
        setLeaveFor(null);
        setDraftFor(familyId);
      },
      onCancelDraft: (assignmentId: string) => void run(newCmd({ type: 'CancelDraft', assignmentId })),
      onSubmitCheckIn: (assignmentId: string) => void run(newCmd({ type: 'SubmitCheckIn', assignmentId })),
      onStartLeave: (familyId: string) => {
        setDraftFor(null);
        setLeaveFor(familyId);
      },
      onReturn: (familyId: string) => void run(newCmd({ type: 'ConfirmReturn', familyId })),
      onExtend: (familyId: string) => {
        if (!state) return;
        const p = activePromiseOf(state, familyId);
        if (!p) return;
        const base = Math.max(p.expectedReturnAt, state.virtualNow);
        void run(newCmd({ type: 'ExtendPromise', familyId, newExpectedReturnAt: base + 3600_000 }));
      },
      onCheckout: (familyId: string) => void run(newCmd({ type: 'SubmitCheckout', familyId })),
      onRetryStale: (familyId: string, roomId: string) => void run(newCmd({ type: 'CreateDraft', familyId, roomId })),
      onDuplicateLeave: (familyId: string) => {
        const cmd = lastLeaveCmd[familyId];
        if (cmd) void run(cmd); // 相同 commandId 重发 → 幂等重复回执
      },
      canDuplicateLeave: (familyId: string) => !!lastLeaveCmd[familyId],
    }),
    [state, role, lastLeaveCmd],
  );

  if (!state) return <div className="loading">正在加载本地数据…</div>;

  const draftFamily = draftFor ? state.families.find((f) => f.id === draftFor) : null;
  const leaveFamily = leaveFor ? state.families.find((f) => f.id === leaveFor) : null;
  const activeCases = activeCareCases(state);
  const supervisorBadge = state.careCases.filter((c) => c.status === 'pending_supervisor' || c.status === 'awaiting_supervisor').length;

  const NAV: { id: Tab; label: string; badge?: number }[] = [
    { id: 'beds', label: '床位工作台' },
    { id: 'care', label: '关怀核查', badge: activeCases.length || undefined },
    { id: 'supervisor', label: '主管确认', badge: supervisorBadge || undefined },
    { id: 'lab', label: '派单时效与回放' },
  ];

  return (
    <div className="app">
      <header className="topbar">
        <div className="title">避难所入住 · 返所 · 关怀核查工作台</div>
        <label className="role-select">
          当前角色：
          <select
            value={role}
            onChange={(e) => {
              const r = e.target.value as Role;
              setRole(r);
              localStorage.setItem('shelter-role', r);
            }}
          >
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABEL[r]}
              </option>
            ))}
          </select>
        </label>
        <span className="clock">演示时间：{fmtDateTime(state.virtualNow)}</span>
        <button onClick={() => void run(newCmd({ type: 'AdvanceClock', toVirtual: state.virtualNow + 15 * 60_000 }))}>
          +15分钟
        </button>
        <button onClick={() => void run(newCmd({ type: 'AdvanceClock', toVirtual: state.virtualNow + 3600_000 }))}>
          +1小时
        </button>
        <button
          className="ghost"
          onClick={() => {
            if (window.confirm('重置为初始演示场景？')) void run(newCmd({ type: 'ResetDemo' }));
          }}
        >
          重置演示数据
        </button>
        <span className="tab-badge" title="同一站点多标签页共享 IndexedDB 存储，操作实时同步">
          标签页 #{tabId} · 多标签已同步
        </span>
      </header>

      <nav className="main-nav">
        {NAV.map((n) => (
          <button key={n.id} className={`nav-btn ${tab === n.id ? 'nav-active' : ''}`} onClick={() => setTab(n.id)}>
            {n.label}
            {n.badge ? <span className="nav-badge">{n.badge}</span> : null}
          </button>
        ))}
      </nav>

      {error && (
        <div className="error-banner" onClick={() => setError(null)}>
          ✗ {error}（点击关闭）
        </div>
      )}

      {tab === 'care' && (
        <CarePage state={state} role={role} inspectorId={inspectorId} setInspectorId={setInspectorId} send={send} onLoadDemo={loadCareDemo} loadingDemo={loadingDemo} />
      )}
      {tab === 'supervisor' && <SupervisorPage state={state} role={role} send={send} />}
      {tab === 'lab' && <LabPage onLoadDemo={loadCareDemo} />}

      {tab === 'beds' && (
        <div className="layout">
          <section className="col">
            <h2>房间看板</h2>
            {state.rooms.map((room) => (
              <RoomCard
                key={room.id}
                state={state}
                room={room}
                role={role}
                onCloseRoom={(roomId) => {
                  const reason = window.prompt('关闭原因', '消杀临时关闭');
                  if (reason !== null) void run(newCmd({ type: 'CloseRoom', roomId, reason: reason || '临时关闭' }));
                }}
                onReopenRoom={(roomId) => void run(newCmd({ type: 'ReopenRoom', roomId }))}
              />
            ))}
            <NewFamilyForm
              role={role}
              onSubmit={(input) => void run(newCmd({ type: 'RegisterFamily', input }))}
            />
          </section>

          <section className="col">
            <h2>家庭与操作</h2>
            {draftFamily && (
              <DraftPanel
                state={state}
                family={draftFamily}
                onCancel={() => setDraftFor(null)}
                onSubmit={(roomId) => {
                  void run(newCmd({ type: 'CreateDraft', familyId: draftFamily.id, roomId })).then((ok) => {
                    if (ok) setDraftFor(null);
                  });
                }}
              />
            )}
            {leaveFamily && (
              <LeavePanel
                state={state}
                family={leaveFamily}
                onCancel={() => setLeaveFor(null)}
                onSubmit={(strategy: ProtectionStrategy, protectionRoomId: string | undefined, hours: number) => {
                  const cmd = newCmd({
                    type: 'RegisterLeave',
                    familyId: leaveFamily.id,
                    strategy,
                    protectionRoomId,
                    expectedReturnAt: state.virtualNow + hours * 3600_000,
                  });
                  void run(cmd).then((ok) => {
                    if (ok) {
                      setLastLeaveCmd((m) => ({ ...m, [leaveFamily.id]: cmd }));
                      setLeaveFor(null);
                    }
                  });
                }}
              />
            )}
            <FamilyList state={state} role={role} h={handlers} />
          </section>

          <section className="col">
            <PendingPlacementPanel state={state} />
            <TasksPanel
              state={state}
              role={role}
              onExtend={handlers.onExtend}
              onCheckout={handlers.onCheckout}
              onNote={(taskId, note) => void run(newCmd({ type: 'AddTaskNote', taskId, note }))}
            />
            <InvariantsPanel state={state} />
            <ReceiptsPanel receipts={state.receipts} />
          </section>
        </div>
      )}
    </div>
  );
}
