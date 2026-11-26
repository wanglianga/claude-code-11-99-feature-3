import { useMemo, useState } from 'react';
import {
  CARE_STATUS_LABEL,
  CHANNEL_LABEL,
  CONCLUSION_LABEL,
  DISPATCH_MODE_LABEL,
  OUTCOME_LABEL,
  activeCareCases,
  inspectorActiveTask,
  isCaseActive,
  pendingTargetCount,
  personCurrentLocation,
  runningTasksOfCase,
} from '../engine/care';
import { fmtDateTime, fmtTime } from '../engine/format';
import type {
  CareCase,
  Command,
  DispatchMode,
  PersonFindOutcome,
  Role,
  SearchTask,
  ShelterState,
} from '../engine/types';
import { Badge } from './components';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type SendCmd = (cmd: DistributiveOmit<Command, 'commandId'>) => void;

interface PageProps {
  state: ShelterState;
  role: Role;
  inspectorId: string;
  setInspectorId: (id: string) => void;
  send: SendCmd;
}

const deskRoles: Role[] = ['receptionist', 'duty'];

function can(role: Role, allowed: Role[]): boolean {
  return allowed.includes(role);
}

function confirmReason(title: string, def = ''): string | null {
  const reason = window.prompt(`${title}（请填写原因）`, def);
  if (reason === null) return null;
  if (!reason.trim()) {
    window.alert('必须填写原因');
    return null;
  }
  if (!window.confirm(`确认执行？\n原因：${reason.trim()}`)) return null;
  return reason.trim();
}

// ---------------------------------------------------------------------------
// 顶部：核查员容量
// ---------------------------------------------------------------------------

export function InspectorStrip({ state, inspectorId, setInspectorId }: Pick<PageProps, 'state' | 'inspectorId' | 'setInspectorId'>) {
  return (
    <div className="inspector-strip">
      {state.inspectors.map((i) => {
        const busy = inspectorActiveTask(state, i.id);
        return (
          <div key={i.id} className={`inspector-card ${busy ? 'inspector-busy' : 'inspector-free'}`}>
            <div className="inspector-head">
              <b>{i.name}</b>
              {busy ? <Badge text="在办查找任务" tone="orange" /> : <Badge text="可领取" tone="green" />}
              <label className="inspector-act-as">
                <input
                  type="radio"
                  name="act-as-inspector"
                  checked={inspectorId === i.id}
                  onChange={() => setInspectorId(i.id)}
                />
                以此身份操作
              </label>
            </div>
            {busy ? (
              <div className="muted">
                在办：{busy.locationName}（{busy.targets.filter((t) => t.state !== 'pending').length}/{busy.targets.length} 人已有结果）
              </div>
            ) : (
              <div className="muted">当前无在办查找任务</div>
            )}
            <div className="muted">同时办理的其他住户请求：{i.otherRequests.join('；')}</div>
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 立案面板：逾期/暂离人员
// ---------------------------------------------------------------------------

function OpenCasePanel({ state, role, send }: { state: ShelterState; role: Role; send: SendCmd }) {
  const [mode, setMode] = useState<DispatchMode>('contact_first');
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const canDesk = can(role, deskRoles);

  const candidates = state.people
    .map((p) => ({ p, fam: state.families.find((f) => f.id === p.familyId)! }))
    .filter((x) => x.fam && x.fam.status !== 'checked_out')
    .filter((x) => x.fam.status === 'temp_leave' || x.fam.status === 'checked_in');

  const overduePersons = candidates.filter((x) => {
    const prom = state.promises.find((q) => q.familyId === x.fam.id && q.status === 'expired_contact');
    return !!prom;
  });
  const others = candidates.filter((x) => !overduePersons.includes(x));

  const renderPerson = (personId: string, strong: boolean) => {
    const p = state.people.find((x) => x.id === personId)!;
    const fam = state.families.find((f) => f.id === p.familyId)!;
    const active = state.careCases.find((c) => c.personId === p.id && isCaseActive(c));
    const loc = personCurrentLocation(state, p.id);
    if (active) {
      return (
        <div key={p.id} className="opencase-row opencase-done">
          <span>
            {strong && <Badge text="已逾期" tone="red" />} <b>{p.name}</b>
            <span className="muted">（{fam.name}）</span>
          </span>
          <span className="badges">
            <Badge text={`${active.code} · ${CARE_STATUS_LABEL[active.status]}`} tone={active.status === 'open' ? 'orange' : active.status === 'awaiting_supervisor' ? 'red' : 'blue'} />
          </span>
        </div>
      );
    }
    return (
      <div key={p.id} className="opencase-row">
        <label className="opencase-pick">
          <input type="checkbox" checked={!!picked[p.id]} onChange={(e) => setPicked((m) => ({ ...m, [p.id]: e.target.checked }))} />
          {strong && <Badge text="约定时间已过" tone="red" />}
          <b>{p.name}</b>
          <span className="muted">（{fam.name}）</span>
        </label>
        <span className={`loc-text loc-${loc.tone}`}>{loc.headline}</span>
        <button
          className="mini"
          disabled={!canDesk}
          title={canDesk ? '为该人员立案' : '需接待员/值班员角色'}
          onClick={() => send({ type: 'OpenCareCase', personId: p.id, dispatchMode: mode })}
        >
          单独立案（{mode === 'contact_first' ? "先联络" : '并行'}）
        </button>
      </div>
    );
  };

  const pickedIds = Object.keys(picked).filter((k) => picked[k]);

  return (
    <div className="card">
      <div className="panel-title">① 逾期人员与立案（人员级案件，不是逾期名单而已）</div>
      <div className="dispatch-mode">
        <label className="option">
          <input type="radio" checked={mode === 'contact_first'} onChange={() => setMode('contact_first')} />
          <span>{DISPATCH_MODE_LABEL.contact_first}：先联络可避免无谓走访；但 5 分钟无回应后才派现场，结案等待 9 分钟</span>
        </label>
        <label className="option">
          <input type="radio" checked={mode === 'parallel'} onChange={() => setMode('parallel')} />
          <span>{DISPATCH_MODE_LABEL.parallel}：未联系上时现场不被拖延（4 分钟），但占用人手且联络成功后要收回在途任务</span>
        </label>
      </div>
      <div className="muted panel-sub">勾选多人后可批量立案（共享大厅任务在右侧“共享派单”中一键派发）：</div>
      <div className="row-actions" style={{ marginTop: 0 }}>
        <button
          className="mini"
          disabled={!canDesk || pickedIds.length === 0}
          onClick={() => {
            pickedIds.forEach((pid) => send({ type: 'OpenCareCase', personId: pid, dispatchMode: mode }));
            setPicked({});
          }}
        >
          批量立案（{pickedIds.length}）
        </button>
      </div>
      <div className="opencase-list">
        <div className="room-section-title">超过约定返所时刻（优先办理）</div>
        {overduePersons.length === 0 && <div className="muted">（暂无逾期人员：可在床位工作台为家庭登记暂离并推进时间越过 18:00）</div>}
        {overduePersons.map((x) => renderPerson(x.p.id, true))}
        <div className="room-section-title" style={{ marginTop: 8 }}>其他在住/暂离人员</div>
        {others.length === 0 && <div className="muted">（无）</div>}
        {others.map((x) => renderPerson(x.p.id, false))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 共享派单条
// ---------------------------------------------------------------------------

function SharedDispatchBar({ state, role, send }: { state: ShelterState; role: Role; send: SendCmd }) {
  const open = activeCareCases(state).filter((c) => c.status === 'open');
  const [ids, setIds] = useState<string[]>([]);
  const [locationId, setLocationId] = useState('lobby');
  const canDesk = can(role, deskRoles);
  const locs = [
    { id: 'lobby', name: '一楼大厅' },
    { id: 'corridor', name: '楼层走廊/电梯厅' },
    { id: 'dining', name: '餐厅/公共休息区' },
    { id: 'yard', name: '院内/门口公共区域' },
  ];
  const validIds = ids.filter((id) => open.some((c) => c.id === id));

  return (
    <div className="card dispatch-bar">
      <div className="panel-title">② 派发现场公共区域查找（可多案共享一项任务）</div>
      {open.length === 0 && <div className="muted">没有“核查中”的案件可派单。</div>}
      {open.map((c) => {
        const p = state.people.find((x) => x.id === c.personId);
        const gateBlocked =
          c.dispatchMode === 'contact_first' &&
          !state.contactAttempts.some(
            (a) => c.contactAttemptIds.includes(a.id) && ['no_answer', 'failed', 'reached_claim'].includes(a.status),
          ) &&
          state.virtualNow - c.openedAt < c.contactTimeoutMin * 60_000;
        return (
          <label key={c.id} className="option">
            <input
              type="checkbox"
              checked={ids.includes(c.id)}
              onChange={(e) => setIds((arr) => (e.target.checked ? [...arr, c.id] : arr.filter((x) => x !== c.id)))}
            />
            <span>
              <b>{c.code}</b> {p?.name}
              <Badge text={c.dispatchMode === 'parallel' ? '并行' : '先联络'} tone={c.dispatchMode === 'parallel' ? 'purple' : 'gray'} />
              {gateBlocked && <span className="option-issues">　先联络门禁中（未满 {c.contactTimeoutMin} 分钟且无失败结果）</span>}
            </span>
          </label>
        );
      })}
      <div className="row-actions">
        <select value={locationId} onChange={(e) => setLocationId(e.target.value)}>
          {locs.map((l) => (
            <option key={l.id} value={l.id}>
              {l.name}
            </option>
          ))}
        </select>
        <button
          disabled={!canDesk || validIds.length === 0}
          title={canDesk ? '' : '需接待员/值班员角色'}
          onClick={() => {
            const loc = locs.find((l) => l.id === locationId)!;
            send({ type: 'DispatchSearch', caseIds: validIds, locationId: loc.id, locationName: loc.name });
            setIds([]);
          }}
        >
          派发{validIds.length > 1 ? `共享任务（${validIds.length} 案）` : '查找任务'}
        </button>
      </div>
      <div className="muted">两名待找人员可能最后都出现在大厅：一项大厅任务可关联两案，但回执必须逐人提交。</div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 案件卡片
// ---------------------------------------------------------------------------

function CaseCard({ c, state, role, send }: PageProps & { c: CareCase }) {
  const person = state.people.find((p) => p.id === c.personId);
  const fam = state.families.find((f) => f.id === c.familyId);
  const loc = personCurrentLocation(state, c.personId);
  const canDesk = can(role, deskRoles);
  const canSuper = role === 'supervisor';
  const tasks = c.searchTaskIds
    .map((id) => state.searchTasks.find((t) => t.id === id))
    .filter((t): t is SearchTask => !!t);
  const attempts = c.contactAttemptIds
    .map((id) => state.contactAttempts.find((a) => a.id === id))
    .filter((a) => !!a);
  const active = isCaseActive(c);

  return (
    <div className={`card case-card case-${c.status}`}>
      <div className="case-head">
        <span className="case-code">{c.code}</span>
        <b>{person?.name}</b>
        <span className="muted">（{fam?.name}）</span>
        <Badge text={CARE_STATUS_LABEL[c.status]} tone={c.status === 'open' ? 'orange' : c.status === 'awaiting_supervisor' ? 'red' : c.status === 'pending_supervisor' ? 'blue' : c.status === 'closed' ? 'green' : 'gray'} />
        <Badge text={c.dispatchMode === 'parallel' ? '并行派单' : '先联络后现场'} tone="purple" />
      </div>

      <div className="case-grid">
        <div>
          <div className="field-label">人员当前位置</div>
          <div className={`loc-text loc-${loc.tone}`}>● {loc.headline}</div>
          {loc.detail && <div className="muted">{loc.detail}</div>}
        </div>
        <div>
          <div className="field-label">最后已核实去向与时刻</div>
          <div>
            {c.lastKnownWhereabouts ? `${c.lastKnownWhereabouts} · ${c.lastKnownAt ? fmtDateTime(c.lastKnownAt) : '?'}` : '无记录'}
          </div>
          <div className="muted">{c.lastKnownSource}（旧记录仅作线索）</div>
        </div>
        <div>
          <div className="field-label">家属约定联系方式</div>
          <div>
            {c.agreedContact.name}（{c.agreedContact.relation}）· {CHANNEL_LABEL[c.agreedContact.channel]} {c.agreedContact.phone}
          </div>
        </div>
        <div>
          <div className="field-label">案件理由</div>
          <div className="muted">{c.reason}</div>
        </div>
      </div>

      {active && c.nextAction && (
        <div className="next-action">
          <b>下一动作：</b>
          {c.nextAction}
        </div>
      )}
      {c.conflictSummary && <div className="conflict-box">⚠ 证据冲突：{c.conflictSummary}</div>}

      {/* 联络状态与操作 */}
      {active && (
        <div className="case-section">
          <div className="field-label">联系人联络</div>
          {attempts.length === 0 && <div className="muted">尚未联络。</div>}
          {attempts.map((a) => (
            <div key={a.id} className="attempt-line">
              <Badge text={CHANNEL_LABEL[a.channel]} tone="gray" />
              <span>{a.target}</span>
              <Badge
                text={
                  a.status === 'in_progress'
                    ? '联络中…'
                    : ({
                        self_confirmed: '本人当前确认',
                        no_answer: '无回应',
                        reached_claim: '仅转述',
                        failed: '失败',
                        stopped_case_closed: '已收回',
                      } as const)[a.status]
                }
                tone={a.status === 'self_confirmed' ? 'green' : a.status === 'in_progress' ? 'orange' : a.status === 'no_answer' || a.status === 'failed' ? 'red' : 'gray'}
              />
              <span className="muted">
                {fmtTime(a.initiatedAt)}
                {a.finishedAt ? ` → ${fmtTime(a.finishedAt)}` : ''}
              </span>
              {a.claim && <span className="muted">说法：{a.claim.text}</span>}
              {a.note && <span className="muted">备注：{a.note}</span>}
              {a.status === 'in_progress' && canDesk && (
                <span className="inline-actions">
                  <button
                    className="mini"
                    onClick={() => {
                      const where = window.prompt('本人确认的当前位置/说明（可留空）', '本人电话确认当前安全');
                      if (where === null) return;
                      send({
                        type: 'ResolveContact',
                        attemptId: a.id,
                        status: 'self_confirmed',
                        claim: { kind: 'self_safe_now', text: where || '本人确认安全', claimedWhereabouts: where || undefined },
                      });
                    }}
                  >
                    记为 1 分钟·本人确认
                  </button>
                  <button className="mini" onClick={() => send({ type: 'ResolveContact', attemptId: a.id, status: 'no_answer' })}>
                    记为 5 分钟·无回应
                  </button>
                  <button
                    className="mini ghost"
                    onClick={() => {
                      const text = window.prompt('联系人转述内容', '他和我们在一起，今晚不回所了');
                      if (text === null) return;
                      send({
                        type: 'ResolveContact',
                        attemptId: a.id,
                        status: 'reached_claim',
                        claim: { kind: 'offsite_with_family', text },
                      });
                    }}
                  >
                    转述：称人在外地/与其一起
                  </button>
                  <button
                    className="mini ghost"
                    onClick={() => {
                      const text = window.prompt('联系人转述的返所信息', '家属称其已经回到所里');
                      if (text === null) return;
                      send({
                        type: 'ResolveContact',
                        attemptId: a.id,
                        status: 'reached_claim',
                        claim: { kind: 'returned_to_shelter', text },
                      });
                    }}
                  >
                    转述：称已返所
                  </button>
                </span>
              )}
            </div>
          ))}
          <div className="row-actions">
            <button className="mini" disabled={!canDesk} title={canDesk ? '' : '需接待员/值班员'} onClick={() => send({ type: 'StartContact', caseId: c.id })}>
              新建一次联络
            </button>
            <button
              className="mini ghost"
              disabled={!canDesk}
              onClick={() => {
                const text = window.prompt('家属补报返所内容（仅作为待核实说法）', '家属微信补报：人已经回到所门口');
                if (text === null || !text.trim()) return;
                send({ type: 'FamilySupplementReturn', caseId: c.id, text: text.trim() });
              }}
            >
              家属补报返所
            </button>
            <button
              className="mini ghost"
              disabled={!canDesk && role !== 'inspector'}
              onClick={() => {
                const note = window.prompt('冲突/疑难说明，将交主管继续核实', '联系人说法与现场记录不一致');
                if (note === null || !note.trim()) return;
                send({ type: 'FlagCaseConflict', caseId: c.id, note: note.trim() });
              }}
            >
              标记冲突交主管
            </button>
            <button
              className="mini danger"
              disabled={!canDesk}
              onClick={() => {
                const reason = confirmReason('取消案件（误建/重复/无需核查）', '重复立案');
                if (reason) send({ type: 'CancelCareCase', caseId: c.id, reason });
              }}
            >
              取消案件…
            </button>
          </div>
        </div>
      )}

      {/* 关联任务 */}
      {tasks.length > 0 && (
        <div className="case-section">
          <div className="field-label">关联查找任务</div>
          {tasks.map((t) => (
            <div key={t.id} className="muted">
              {t.locationName} ·{' '}
              {t.status === 'open'
                ? '待领取'
                : t.status === 'claimed'
                  ? `${state.inspectors.find((i) => i.id === t.claimedBy)?.name ?? ''} 执行中`
                  : t.status === 'completed'
                    ? '已完成'
                    : '已取消'}
              {t.caseIds.length > 1 && <Badge text={`共享 ${t.caseIds.length} 案`} tone="blue" />}
            </div>
          ))}
        </div>
      )}

      {/* 时间线 */}
      <details className="case-timeline">
        <summary>核实时间线（{c.timeline.length}）</summary>
        {[...c.timeline].reverse().map((r) => (
          <div key={r.id} className={`tl-item ${r.admissible === false ? 'tl-stale' : ''} ${r.conflict ? 'tl-conflict' : ''}`}>
            <span className="muted">{fmtDateTime(r.at)}</span> <b>[{r.source}]</b> {r.text}
            {r.observedAt && <span className="muted">（观察 {fmtDateTime(r.observedAt)}）</span>}
          </div>
        ))}
      </details>

      {c.status === 'closed' && (
        <div className="closed-box">
          ✓ {CONCLUSION_LABEL[c.conclusion!]} · {c.closedBy} 于 {c.closedAt ? fmtDateTime(c.closedAt) : ''} 结案
          {c.closeNote ? `；${c.closeNote}` : ''}
        </div>
      )}
      {c.status === 'cancelled' && <div className="cancelled-box">案件已取消：{c.cancelReason}（未作安全结论）</div>}
      {active && canSuper && (
        <div className="muted">主管结案/裁决请前往顶部「主管确认」页。</div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 现场任务队列：领取 + 逐人结果提交
// ---------------------------------------------------------------------------

function TaskQueue({ state, role, inspectorId, setInspectorId, send }: PageProps) {
  const canInsp = role === 'inspector';
  const [minsAgo, setMinsAgo] = useState<Record<string, number>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});

  const tasks = [...state.searchTasks]
    .filter((t) => t.status === 'open' || t.status === 'claimed')
    .sort((a, b) => b.createdAt - a.createdAt);

  return (
    <div className="card task-queue">
      <div className="panel-title">③ 现场查找任务：领取 · 逐人回执 · 收回</div>
      <InspectorStrip state={state} inspectorId={inspectorId} setInspectorId={setInspectorId} />
      {tasks.length === 0 && <div className="muted" style={{ marginTop: 8 }}>暂无在执行的查找任务。派单后进入此队列。</div>}
      {tasks.map((t) => {
        const mine = t.claimedBy === inspectorId;
        return (
          <div key={t.id} className={`search-task ${t.status === 'open' ? 'task-open' : ''}`}>
            <div className="search-task-head">
              <b>{t.locationName}</b>
              {t.caseIds.length > 1 && <Badge text={`一项任务关联 ${t.caseIds.length} 案`} tone="blue" />}
              <Badge text={t.status === 'open' ? '待领取' : `${state.inspectors.find((i) => i.id === t.claimedBy)?.name ?? ''} 执行中`} tone={t.status === 'open' ? 'gray' : 'orange'} />
              <span className="muted">预计 {t.plannedMinutes} 分钟</span>
            </div>

            {t.status === 'open' && (
              <button
                className="mini"
                disabled={!canInsp}
                title={canInsp ? `以${state.inspectors.find((i) => i.id === inspectorId)?.name ?? ''}身份领取` : '需切换到现场核查员角色'}
                onClick={() => send({ type: 'ClaimSearch', taskId: t.id, inspectorId })}
              >
                {canInsp ? `领取（${state.inspectors.find((i) => i.id === inspectorId)?.name ?? ''}）` : '领取任务（需现场核查员角色）'}
              </button>
            )}

            {t.status === 'claimed' && (
              <div className="target-list">
                {t.targets.map((tg) => {
                  const c = state.careCases.find((x) => x.id === tg.caseId);
                  const p = state.people.find((x) => x.id === tg.personId);
                  if (!c || !p) return null;
                  const entry = t.entries.find((e) => e.id === tg.latestEntryId);
                  return (
                    <div key={tg.caseId} className="target-row">
                      <div className="target-name">
                        <b>{p.name}</b> <span className="muted">{c.code}</span>
                        {tg.state === 'stood_down' && <Badge text="已撤销查找" tone="gray" />}
                        {entry && (
                          <Badge
                            text={`${OUTCOME_LABEL[entry.outcome]}${entry.admissible ? '' : '·时效不采纳'}`}
                            tone={entry.outcome === 'found' && entry.admissible ? 'green' : entry.outcome === 'unidentified' ? 'orange' : 'red'}
                          />
                        )}
                      </div>
                      {entry ? (
                        <div className="muted">
                          观察 {fmtDateTime(entry.observedAt)} ｜ 提交 {fmtDateTime(entry.submittedAt)}
                          {entry.note ? ` ｜ ${entry.note}` : ''}
                          {entry.staleReason && <span className="stale-text">　⚠ {entry.staleReason}</span>}
                        </div>
                      ) : tg.state === 'stood_down' ? (
                        <div className="muted">该对象已通过其他途径核实或案件取消，不再需要查找。</div>
                      ) : (
                        mine && canInsp ? (
                          <div className="target-form">
                            <label className="muted">
                              观察于
                              <input
                                type="number"
                                min={0}
                                max={24 * 60}
                                value={minsAgo[tg.caseId] ?? 0}
                                style={{ width: 64, margin: '0 4px' }}
                                onChange={(e) => setMinsAgo((m) => ({ ...m, [tg.caseId]: Number(e.target.value) }))}
                              />
                              分钟前（离线补传可大于 0；跨天会被时效拦截）
                            </label>
                            <input
                              type="text"
                              placeholder="回执备注（衣着/位置/辨认情况）"
                              value={notes[tg.caseId] ?? ''}
                              onChange={(e) => setNotes((m) => ({ ...m, [tg.caseId]: e.target.value }))}
                            />
                            <span className="inline-actions">
                              {(['found', 'not_found', 'unidentified'] as PersonFindOutcome[]).map((o) => (
                                <button
                                  key={o}
                                  className={`mini ${o === 'found' ? '' : 'ghost'}`}
                                  onClick={() => {
                                    const ago = minsAgo[tg.caseId] ?? 0;
                                    send({
                                      type: 'SubmitSearchResults',
                                      taskId: t.id,
                                      results: [
                                        {
                                          caseId: tg.caseId,
                                          outcome: o,
                                          observedAt: state.virtualNow - ago * 60_000,
                                          note: notes[tg.caseId]?.trim() || undefined,
                                        },
                                      ],
                                    });
                                    setNotes((m) => ({ ...m, [tg.caseId]: '' }));
                                  }}
                                >
                                  {OUTCOME_LABEL[o]}
                                </button>
                              ))}
                              <button
                                className="mini danger"
                                title="该人已通过联络/返所核实，仅从本任务撤销其查找"
                                onClick={() => {
                                  const reason = confirmReason('仅撤销该对象的查找', '本人已通过其他途径核实');
                                  if (reason) send({ type: 'StandDownTarget', taskId: t.id, caseId: tg.caseId, reason });
                                }}
                              >
                                撤销该人
                              </button>
                            </span>
                          </div>
                        ) : (
                          <div className="muted">只有领取该任务的核查员（当前选择：{state.inspectors.find((i) => i.id === inspectorId)?.name}）可提交回执。</div>
                        )
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <div className="row-actions">
              <button
                className="mini danger"
                disabled={!can(role, deskRoles)}
                title="若另一案件仍需要此任务，整体取消会被引擎拒绝"
                onClick={() => {
                  const reason = confirmReason('整体取消/收回任务', '本人已核实，收回核查员');
                  if (reason) send({ type: 'CancelSearchTask', taskId: t.id, reason });
                }}
              >
                取消/收回整个任务…
              </button>
              <span className="muted">仍待核查 {pendingTargetCount(t)} 人；取消一个案件不会自动撤掉共享给其他案件的任务。</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 关怀核查页
// ---------------------------------------------------------------------------

export function CarePage(props: PageProps & { onLoadDemo: () => void; loadingDemo: boolean }) {
  const { state, send, role, onLoadDemo, loadingDemo } = props;
  const active = useMemo(() => activeCareCases(state).sort((a, b) => b.openedAt - a.openedAt), [state]);
  const closed = state.careCases.filter((c) => c.status === 'closed' || c.status === 'cancelled').sort((a, b) => (b.closedAt ?? b.cancelledAt ?? 0) - (a.closedAt ?? a.cancelledAt ?? 0));

  return (
    <div className="care-layout">
      <div className="care-main">
        <div className="card care-intro">
          <div className="panel-title">关怀核查工作台</div>
          <div className="muted">
            逾期不自动按退住处理，旧目击不能证明当前安全。流程：立案（保存最后已核实去向/当前需核查人员/约定联系方式/下一动作）→
            联络约定联系人 → 派单/领取 → 逐人回执（观察时间与提交时间）→ 取消确认/收回 → 主管结案。案件结束前床位权利遵循原入住规则。
          </div>
          <div className="row-actions">
            <button className="mini" onClick={onLoadDemo} disabled={loadingDemo}>
              {loadingDemo ? '正在构建样例…' : '一键载入关怀核查样例（两案逾期·共享大厅任务部分完成）'}
            </button>
            <span className="muted">载入会先重置演示数据。也可在床位工作台自行暂离李强/王芳并推进过 18:00。</span>
          </div>
        </div>

        <OpenCasePanel state={state} role={role} send={send} />
        <SharedDispatchBar state={state} role={role} send={send} />

        <div className="h2-like">在办案件（{active.length}）</div>
        {active.length === 0 && <div className="card muted">暂无在办案件。</div>}
        {active.map((c) => (
          <CaseCard key={c.id} c={c} {...props} />
        ))}

        {closed.length > 0 && (
          <>
            <div className="h2-like">已结束案件（{closed.length}）</div>
            {closed.map((c) => (
              <CaseCard key={c.id} c={c} {...props} />
            ))}
          </>
        )}
      </div>

      <div className="care-side">
        <TaskQueue {...props} />
        <div className="card">
          <div className="panel-title">仍在执行的任务（按案件口径）</div>
          {active.length === 0 && <div className="muted">（无在办案件）</div>}
          {active.map((c) => {
            const running = runningTasksOfCase(state, c.id);
            const p = state.people.find((x) => x.id === c.personId);
            return (
              <div key={c.id} className="muted running-line">
                <b>{c.code}</b> {p?.name}：
                {running.length === 0 ? ' 无在途查找任务' : running.map((t) => ` ${t.locationName}(${t.status === 'claimed' ? '执行中' : '待领取'})`).join('；')}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
