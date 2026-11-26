import { useMemo, useState } from 'react';
import { compareDispatchTiming, sharedTaskOccupancy } from '../engine/care';
import {
  REPLAY_METAS,
  runAllTimingSimulations,
  runReplay,
  type ReplayResult,
} from '../engine/replay';

export function LabPage({ onLoadDemo }: { onLoadDemo: () => void }) {
  const timing = useMemo(() => compareDispatchTiming(), []);
  const sims = useMemo(() => runAllTimingSimulations(), []);
  const shared = sharedTaskOccupancy(2);
  const [active, setActive] = useState<string>('family-return');
  const result: ReplayResult = useMemo(() => runReplay(active), [active]);

  return (
    <div className="lab-layout">
      <div className="card">
        <div className="panel-title">可执行派单方式与时效比较（样例常量：联络成功 1 分钟 / 无回应 5 分钟 / 公共区域检查 4 分钟）</div>
        <table className="timing-table">
          <thead>
            <tr>
              <th>派单方式 / 联络结果</th>
              <th>结案等待</th>
              <th>核查员占用</th>
              <th>现场任务</th>
              <th>结论与代价</th>
            </tr>
          </thead>
          <tbody>
            {timing.map((t) => {
              const sim = sims.find((s) => s.expectedWait === t.closeWaitMin && s.expectedInspectorMin === t.inspectorMinutes && s.title === t.title);
              return (
                <tr key={t.title}>
                  <td>
                    <b>{t.title}</b>
                    <div className="mini-timeline">
                      {t.points.map((p, i) => (
                        <span key={i} className="tl-chip" title={p.label}>
                          T+{p.t}′ {p.label}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td className="num">{t.closeWaitMin} 分钟</td>
                  <td className="num">{t.inspectorMinutes} 人·分钟</td>
                  <td className="num">{t.fieldDispatches} 项</td>
                  <td className="muted">
                    {t.note}
                    {sim && (
                      <div className={sim.ok ? 'sim-ok' : 'sim-bad'}>
                        {sim.ok ? '✓ 真实命令回放实测一致' : `✗ ${sim.detail}`}
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <div className="muted" style={{ marginTop: 8 }}>
          共享大厅任务：两名待找人员同现大厅时，一项任务关联两案，核查员只跑一趟——占用 {shared.sharedMin} 人·分钟；
          若分两单则为 {shared.separateMin} 人·分钟。回执仍逐人提交，案件权利互不连坐。
        </div>
        <div className="row-actions">
          <button className="mini" onClick={onLoadDemo}>
            在关怀核查工作台载入可操作样例
          </button>
        </div>
      </div>

      <div className="replay-layout">
        <div className="card replay-list">
          <div className="panel-title">场景回放（真实引擎命令）</div>
          {REPLAY_METAS.map((m) => (
            <button
              key={m.id}
              className={`replay-item ${active === m.id ? 'replay-active' : ''}`}
              onClick={() => setActive(m.id)}
            >
              <b>
                {m.required ? '★ ' : ''}
                {m.title}
              </b>
              <div className="muted">{m.description}</div>
            </button>
          ))}
        </div>

        <div className="card replay-detail">
          <div className="panel-title">{result.title}</div>
          <div className="muted" style={{ marginBottom: 8 }}>{result.description}</div>

          <div className="replay-checks">
            {result.checks.map((c, i) => (
              <div key={i} className={`replay-check ${c.ok ? 'check-ok' : 'check-bad'}`}>
                <span>{c.ok ? '✓' : '✗'}</span>
                <span>
                  <b>{c.name}</b>
                  <span className="muted"> — {c.detail}</span>
                </span>
              </div>
            ))}
          </div>

          <details className="replay-steps" open>
            <summary>命令步骤（{result.steps.length}，含预期拦截）</summary>
            {result.steps.map((s, i) => (
              <div key={i} className={`step-line ${s.ok ? '' : 'step-bad'}`}>
                <span className="step-idx">{i + 1}</span>
                <span className="muted step-role">[{s.role}]</span>
                <span>{s.label}</span>
                {s.blocked ? (
                  <span className="badge badge-orange">规则拦截：{s.error}</span>
                ) : s.ok ? (
                  <span className="badge badge-green">成功</span>
                ) : (
                  <span className="badge badge-red">{s.error ?? '失败'}</span>
                )}
              </div>
            ))}
          </details>
        </div>
      </div>
    </div>
  );
}
