import { AdminAlertSample, AlertStatus, evaluateSignals, MonitorState } from '../src/modules/admin-alerts/rules';

const initial: MonitorState = {checkedAt:null,failureSince:null,queueGraceUntil:null,onecStatus:'unknown',queueStatus:'unknown'};
const sample = (time:number, status:AlertStatus): AdminAlertSample => ({
  observedAt:new Date(time), onec_unavailable:{status,detail:''}, order_export_stalled:{status:'problem',detail:''},
});

test('debounces distinct failures, absorbs root symptoms immediately, ignores older evidence', () => {
  const first = sample(1_000,'problem');
  const transition = evaluateSignals(initial,first,false)!;
  expect(transition).toMatchObject({rootConfirmed:false,queueSuppressed:true});
  const previous = {...initial, checkedAt:first.observedAt, failureSince:transition.failureSince, onecStatus:'problem' as const};
  expect(evaluateSignals(previous, first, false)).toBeNull();
  expect(evaluateSignals(previous, sample(30_999,'problem'), false)?.rootConfirmed).toBe(false);
  expect(evaluateSignals(previous, sample(31_000,'problem'), false)?.rootConfirmed).toBe(true);
  expect(evaluateSignals(previous, sample(301_001,'problem'), false)?.rootConfirmed).toBe(false);
  expect(evaluateSignals(previous, sample(32_000,'unknown'), false)).toMatchObject({rootConfirmed:false,failureSince:null,queueSuppressed:true});
});

test('requires known healthy 1C and a fresh backlog observation after the recovery grace', () => {
  const recovering = sample(10_000,'ok');
  const grace = evaluateSignals(initial, recovering, true)!;
  expect(grace.queueGraceUntil).toEqual(new Date(310_000));
  expect(grace.queueSuppressed).toBe(true);
  const previous = {...initial,checkedAt:recovering.observedAt,onecStatus:'ok' as const,queueGraceUntil:grace.queueGraceUntil};
  expect(evaluateSignals(previous, sample(309_999,'ok'), false)?.queueSuppressed).toBe(true);
  expect(evaluateSignals(previous, sample(310_000,'ok'), false)?.queueSuppressed).toBe(false);
});
