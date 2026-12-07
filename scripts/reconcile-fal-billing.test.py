import datetime
import importlib.util
import pathlib
import unittest

spec = importlib.util.spec_from_file_location('reconcile', pathlib.Path(__file__).with_name('reconcile-fal-billing.py'))
reconcile = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reconcile)
START = reconcile.timestamp('2026-12-04T00:00:00Z')
END = START + datetime.timedelta(days=1)


def row(id='one', **changes):
    return dict(id=id, model='nano', fal_request_id=id, created_at=START.isoformat(),
                status='completed', fal_cost_usd=None, billing={}, endpoint='nano', fal_billable_units=2) | changes


def event(id='one', **changes):
    return dict(request_id=id, endpoint_id='nano', output_units=2, cost_total=0.15) | changes


class ReconciliationTests(unittest.TestCase):
    def test_exact_billed_cost_and_zero_are_recovered(self):
        updates, skipped = reconcile.plan_recovery([row(), row('free')], [event(), event('free', cost_total=0)], START, END)
        self.assertEqual(skipped, [])
        self.assertEqual([u['costUsd'] for u in updates], ['0.15', '0'])
        self.assertEqual(reconcile.summary(updates)['costUsd'], '0.15')

    def test_recorded_costs_in_either_representation_are_preserved(self):
        rows = [row(fal_cost_usd=0), row(billing={'costUsd': 1}), row(status='failed'),
                row(created_at=(START - datetime.timedelta(seconds=1)).isoformat()), row(created_at=END.isoformat())]
        self.assertEqual(reconcile.plan_recovery(rows, [event()], START, END), ([], []))

    def test_ambiguous_or_unmatched_billing_is_never_estimated(self):
        cases = [([row(fal_request_id=None)], [], 'no_fal_request_id'),
                 ([row()], [], 'billing_event_not_available'),
                 ([row()], [event(), event()], 'multiple_billing_events'),
                 ([row(), row('two', fal_request_id='one')], [event()], 'request_shared_by_generations'),
                 ([row()], [event(endpoint_id='different')], 'endpoint_mismatch'),
                 ([row()], [event(output_units=4)], 'billable_units_mismatch'),
                 ([row()], [event(cost_total=None)], 'invalid_billed_cost')]
        for rows, events, reason in cases:
            with self.subTest(reason=reason):
                updates, skipped = reconcile.plan_recovery(rows, events, START, END)
                self.assertEqual(updates, [])
                self.assertTrue(all(x['reason'] == reason for x in skipped))

    def test_repeating_after_updates_is_a_noop(self):
        updates, _ = reconcile.plan_recovery([row()], [event()], START, END)
        self.assertEqual(reconcile.plan_recovery([row(fal_cost_usd=updates[0]['costUsd'])], [event()], START, END), ([], []))


if __name__ == '__main__':
    unittest.main()
