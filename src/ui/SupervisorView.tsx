import { useState } from 'react';
import {
  CARE_STATUS_LABEL,
  CONCLUSION_LABEL,
  personCurrentLocation,
} from '../engine/care';
import { fmtDateTime } from '../engine/format';
import type { CareConclusion, Role, ShelterState } from '../engine/types';
import { Badge } from './components';
import type { SendCmd } from './CareViews';

const CONCLUSIONS: CareConclusion[] = ['safe_contact', 'safe_field', 'returned', 'checkout', 'escalated_external'];

export function SupervisorPage({ state, role, send }: { state: ShelterState; role: Role; send: SendCmd }) {
  const isSuper = role === 'supervisor';
  const pending = state.careCases.filter((c) => c.status === 'pending_supervisor');
  const conflicts = state.careCases.filter((c) => c.status === 'awaiting_supervisor');
  const others = state.careCases.filter((c) => c.status === 'open');
  const closed = state.careCases
    .filter((c) => c.status === 'closed' || c.status === 'cancelled')
    .sort((a, b) => (b.closedAt ?? b.cancelledAt ?? 0) - (a.closedAt ?? a.cancelledAt ?? 0));

  return (
    <div className="supervisor-layout">
      <div className="card supervisor-banner">
        <div className="panel-title">主管确认页面</div>
        <div className="muted">
          接待员/核查员提交的证据在此汇总：比对联系人说法与当前现场记录；冲突案件必须继续核实或由主管裁决后结案。
          结案不自动发布个人位置、不对外发送消息。{!isSuper && ' 当前不是主管角色，操作按钮已禁用（右上角切换为「主管」）。'}
        </div>
      </div>

      <section>
        <div className="h2-like conflict-h">⚠ 证据冲突·继续核实（{conflicts.length}）</div>
        {conflicts.length === 0 && <div className="card muted">暂无冲突案件。</div>}
        {conflicts.map((c) => (
          <SupervisorCase key={c.id} state={state} caseId={c.id} isSuper={isSuper} send={send} conflict />
        ))}
      </section>

      <section>
        <div className="h2-like">待主管确认结案（{pending.length}）</div>
        {pending.length === 0 && <div className="card muted">暂无待确认案件：联络本人确认、时效内现场找到或前台返所确认后进入此队列。</div>}
        {pending.map((c) => (
          <SupervisorCase key={c.id} state={state} caseId={c.id} isSuper={isSuper} send={send} />
        ))}
      </section>

      {others.length > 0 && (
        <section>
          <div className="h2-like">核查中案件（主管也可调阅/直接结案，{others.length}）</div>
          {others.map((c) => (
            <SupervisorCase key={c.id} state={state} caseId={c.id} isSuper={isSuper} send={send} />
          ))}
        </section>
      )}

      <section>
        <div className="h2-like">已结束案件（{closed.length}）</div>
        {closed.length === 0 && <div className="card muted">（暂无）</div>}
        {closed.map((c) => {
          const p = state.people.find((x) => x.id === c.personId);
          return (
            <div key={c.id} className="card closed-row">
              <b>{c.code}</b> {p?.name} · <Badge text={CARE_STATUS_LABEL[c.status]} tone={c.status === 'closed' ? 'green' : 'gray'} />
              {c.conclusion && <span>结论：{CONCLUSION_LABEL[c.conclusion]}</span>}
              <span className="muted">
                {c.closedAt ? `${c.closedBy} · ${fmtDateTime(c.closedAt)}` : `取消于 ${c.cancelledAt ? fmtDateTime(c.cancelledAt) : ''}`}
              </span>
              {c.closeNote && <span className="muted">备注：{c.closeNote}</span>}
              {c.cancelReason && <span className="muted">原因：{c.cancelReason}</span>}
            </div>
          );
        })}
      </section>
    </div>
  );
}

function SupervisorCase({
  state,
  caseId,
  isSuper,
  send,
  conflict = false,
}: {
  state: ShelterState;
  caseId: string;
  isSuper: boolean;
  send: SendCmd;
  conflict?: boolean;
}) {
  const c = state.careCases.find((x) => x.id === caseId)!;
  const person = state.people.find((p) => p.id === c.personId);
  const fam = state.families.find((f) => f.id === c.familyId);
  const loc = personCurrentLocation(state, c.personId);
  const [conclusion, setConclusion] = useState<CareConclusion>(
    c.status === 'pending_supervisor' && c.currentVerification?.kind === 'frontdesk_return'
      ? 'returned'
      : c.currentVerification?.kind === 'field_found'
        ? 'safe_field'
        : c.currentVerification?.kind === 'contact_self'
          ? 'safe_contact'
          : 'safe_contact',
  );
  const [note, setNote] = useState('');
  const [nextAction, setNextAction] = useState('调看公共区域监控，并请约定联系人再次让本人回电');

  const contactRecords = c.timeline.filter((r) => r.kind === 'contact_claim' || r.kind === 'contact_self');
  const fieldRecords = c.timeline.filter((r) => r.kind === 'field_found' || r.kind === 'field_result' || r.kind === 'sighting_lead');

  return (
    <div className={`card supervisor-case ${conflict ? 'supervisor-conflict' : ''}`}>
      <div className="case-head">
        <span className="case-code">{c.code}</span>
        <b>{person?.name}</b>
        <span className="muted">（{fam?.name}）</span>
        <Badge text={CARE_STATUS_LABEL[c.status]} tone={conflict ? 'red' : 'blue'} />
        <span className={`loc-text loc-${loc.tone}`}>当前位置口径：{loc.headline}</span>
      </div>
      <div className="muted">{c.reason}</div>
      {conflict && <div className="conflict-box">⚠ {c.conflictSummary}</div>}

      <div className="evidence-grid">
        <div className="evidence-col">
          <div className="field-label">联系人说法 / 联络证据</div>
          {contactRecords.length === 0 && <div className="muted">（无）</div>}
          {contactRecords.map((r) => (
            <div key={r.id} className={`evidence-item ${r.admissible ? 'ev-ok' : 'ev-claim'}`}>
              <span className="muted">{fmtDateTime(r.at)}</span> {r.text}
            </div>
          ))}
        </div>
        <div className="evidence-col">
          <div className="field-label">当前现场 / 目击记录</div>
          {fieldRecords.length === 0 && <div className="muted">（无）</div>}
          {fieldRecords.slice(-6).map((r) => (
            <div key={r.id} className={`evidence-item ${r.admissible ? 'ev-ok' : 'ev-stale'}`}>
              <span className="muted">
                观察 {r.observedAt ? fmtDateTime(r.observedAt) : fmtDateTime(r.at)}
              </span>{' '}
              {r.text}
            </div>
          ))}
        </div>
      </div>

      {c.status !== 'closed' && c.status !== 'cancelled' && (
        <div className="super-actions">
          {conflict && (
            <div className="decision-row">
              <button
                disabled={!isSuper}
                title={isSuper ? '' : '需主管角色'}
                onClick={() => send({ type: 'SupervisorDecision', caseId: c.id, decision: 'uphold_field', note: note || '主管复核采信时效内现场记录' })}
              >
                裁决：采信现场找到并结案
              </button>
              <button
                className="ghost"
                disabled={!isSuper}
                onClick={() => send({ type: 'SupervisorDecision', caseId: c.id, decision: 'uphold_contact', note: note || '主管综合核实后采信联络说法' })}
              >
                裁决：采信联络说法并结案
              </button>
              <span className="continue-box">
                <input type="text" value={nextAction} onChange={(e) => setNextAction(e.target.value)} style={{ minWidth: 280 }} />
                <button
                  className="ghost"
                  disabled={!isSuper || !nextAction.trim()}
                  onClick={() => send({ type: 'SupervisorDecision', caseId: c.id, decision: 'continue', note, nextAction })}
                >
                  继续核实（更新下一动作）
                </button>
              </span>
            </div>
          )}

          <div className="decision-row">
            <label>
              结案结论：
              <select value={conclusion} onChange={(e) => setConclusion(e.target.value as CareConclusion)}>
                {CONCLUSIONS.map((x) => (
                  <option key={x} value={x}>
                    {CONCLUSION_LABEL[x]}
                  </option>
                ))}
              </select>
            </label>
            <input type="text" placeholder="主管结案备注（可留空）" value={note} onChange={(e) => setNote(e.target.value)} style={{ minWidth: 260 }} />
            <button disabled={!isSuper} title={isSuper ? '' : '需主管角色'} onClick={() => send({ type: 'SupervisorCloseCase', caseId: c.id, conclusion, note: note || undefined })}>
              主管结案
            </button>
            <span className="muted">「已返所」须先完成前台返所确认；「已核实退住」须先走退住核实。</span>
          </div>
        </div>
      )}
    </div>
  );
}
