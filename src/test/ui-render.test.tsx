import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { REPLAY_METAS, runReplay } from '../engine/replay';
import { seedState } from '../engine/seed';
import type { Role } from '../engine/types';
import { CarePage } from '../ui/CareViews';
import { LabPage } from '../ui/LabView';
import { SupervisorPage } from '../ui/SupervisorView';

const noop = () => {};
const send = () => {};

function renderAll(state: ReturnType<typeof seedState>, role: Role) {
  const care = renderToStaticMarkup(
    <CarePage
      state={state}
      role={role}
      inspectorId="insp-chen"
      setInspectorId={noop}
      send={send}
      onLoadDemo={noop}
      loadingDemo={false}
    />,
  );
  const sup = renderToStaticMarkup(<SupervisorPage state={state} role={role} send={send} />);
  return { care, sup };
}

describe('UI 服务端渲染冒烟（捕获渲染期异常）', () => {
  it('种子状态下三种角色都能渲染关怀页与主管页', () => {
    const s = seedState();
    for (const role of ['receptionist', 'duty', 'inspector', 'supervisor', 'bed_manager'] as Role[]) {
      const { care, sup } = renderAll(s, role);
      expect(care).toContain('关怀核查工作台');
      expect(care).toContain('核查员小陈');
      expect(sup).toContain('主管确认页面');
    }
    const lab = renderToStaticMarkup(<LabPage onLoadDemo={noop} />);
    expect(lab).toContain('结案等待');
    expect(lab).toContain('回放一');
  });

  it('每个回放的终态都能渲染案件卡片与主管页', () => {
    for (const m of REPLAY_METAS) {
      const r = runReplay(m.id);
      const { care, sup } = renderAll(r.finalState, 'supervisor');
      expect(care).toContain('C1'); // 每个回放都至少立过一个人员级案件
      expect(sup).toBeTruthy();
    }
  });
});
