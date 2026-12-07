#!/usr/bin/env python3
"""Recover missing generation costs from FAL billing events (dry run by default).

Requires NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and FAL_ADMIN_KEY.
Example: python3 scripts/reconcile-fal-billing.py --start 2026-12-04T00:00:00Z
  --end 2026-12-08T00:00:00Z --output .context/billing-recovery.json [--apply]

Writes a private audit receipt before any updates, then updates only fal_cost_usd.
Existing costs, generation parameters and measured units are never overwritten.
Re-running is safe: each update also checks that both cost representations are
still null, the request ID is unchanged and the generation is still completed.
"""

import argparse
import collections
import datetime
import decimal
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from email.utils import parsedate_to_datetime


def number(value):
    if value is None or isinstance(value, bool):
        return None
    try:
        result = decimal.Decimal(str(value))
        return result if result.is_finite() and result >= 0 else None
    except decimal.InvalidOperation:
        return None


def read_json(url, headers, method='GET', payload=None):
    for attempt in range(5):
        request = urllib.request.Request(url, headers=headers, method=method,
                                        data=None if payload is None else json.dumps(payload).encode())
        try:
            response = urllib.request.urlopen(request, timeout=45)
        except urllib.error.HTTPError as error:
            response = error
        if response.status in (429, 502, 503, 504) and attempt < 4:
            retry = response.headers.get('Retry-After', '5')
            try:
                delay = float(retry)
            except ValueError:
                delay = parsedate_to_datetime(retry).timestamp() - time.time()
            # Long waits are split so a terminal remains interruptible.
            deadline = time.time() + max(1, delay)
            print(f'{method} received {response.status}; waiting {max(1, delay):.0f}s', flush=True)
            response.close()
            while time.time() < deadline:
                time.sleep(min(30, max(0, deadline - time.time())))
            continue
        if not 200 <= response.status < 300:
            # Do not print authenticated URLs, headers or provider response bodies.
            raise RuntimeError(f'{method} request failed with HTTP {response.status}')
        with response:
            return json.load(response)
    raise RuntimeError('Request retries exhausted')


def timestamp(value):
    result = datetime.datetime.fromisoformat(value.replace('Z', '+00:00'))
    if result.tzinfo is None:
        raise ValueError('Dates must include a timezone')
    return result.astimezone(datetime.timezone.utc)


def plan_recovery(rows, events, start, end):
    by_request = collections.defaultdict(list)
    for event in events:
        by_request[event['request_id']].append(event)
    request_counts = collections.Counter(row.get('fal_request_id') for row in rows)
    updates, skipped = [], []
    for row in rows:
        if not start <= timestamp(row['created_at']) < end or row['status'] != 'completed':
            continue
        billing = row.get('billing') or {}
        if number(row.get('fal_cost_usd')) is not None or number(billing.get('costUsd')) is not None:
            continue
        request_id = row.get('fal_request_id')
        matches = by_request.get(request_id, [])
        reason = None
        if not request_id:
            reason = 'no_fal_request_id'
        elif request_counts[request_id] != 1:
            reason = 'request_shared_by_generations'
        elif len(matches) != 1:
            reason = 'billing_event_not_available' if not matches else 'multiple_billing_events'
        elif row.get('endpoint') and row['endpoint'] != matches[0]['endpoint_id']:
            reason = 'endpoint_mismatch'
        elif number(matches[0].get('cost_total')) is None:
            reason = 'invalid_billed_cost'
        else:
            event = matches[0]
            measured = number(row.get('fal_billable_units'))
            billed = number(event.get('output_units'))
            if measured is not None and billed is not None and abs(measured - billed) > decimal.Decimal('0.000001'):
                reason = 'billable_units_mismatch'
        if reason:
            skipped.append({'id': row['id'], 'model': row['model'], 'requestId': request_id, 'reason': reason})
            continue
        updates.append({
            'id': row['id'], 'requestId': request_id, 'createdAt': row['created_at'],
            'model': row['model'], 'costUsd': str(number(matches[0]['cost_total'])),
            'previousCostUsd': row.get('fal_cost_usd'), 'billingEvent': matches[0],
        })
    return updates, skipped


def summary(updates):
    days = {}
    for update in updates:
        day = days.setdefault(timestamp(update['createdAt']).date().isoformat(), {'records': 0, 'costUsd': decimal.Decimal(0)})
        day['records'] += 1
        day['costUsd'] += decimal.Decimal(update['costUsd'])
    return {'records': len(updates), 'costUsd': str(sum((decimal.Decimal(x['costUsd']) for x in updates), decimal.Decimal(0))),
            'days': {key: {**value, 'costUsd': str(value['costUsd'])} for key, value in sorted(days.items())}}


def save_receipt(path, receipt):
    # Replace atomically, without allowing the audit file to become world-readable.
    temporary = path + '.tmp'
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.chmod(temporary, 0o600)
    with os.fdopen(descriptor, 'w') as output:
        json.dump(receipt, output, indent=2)
    os.replace(temporary, path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--start', required=True)
    parser.add_argument('--end', required=True)
    parser.add_argument('--output', required=True)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    start, end = timestamp(args.start), timestamp(args.end)
    if not start < end or end - start > datetime.timedelta(days=89):
        raise ValueError('Select a nonempty interval of at most 89 days')
    db = os.environ['NEXT_PUBLIC_SUPABASE_URL'].rstrip('/') + '/rest/v1/generations?'
    service_key = os.environ['SUPABASE_SERVICE_ROLE_KEY']
    db_headers = {'apikey': service_key, 'Authorization': 'Bearer ' + service_key,
                  'Content-Type': 'application/json', 'Prefer': 'return=representation'}
    fal_headers = {'Authorization': 'Key ' + os.environ['FAL_ADMIN_KEY']}
    query = [('select', 'id,created_at,status,model,fal_request_id,fal_cost_usd,fal_billable_units,billing:parameters->falBilling,endpoint:parameters->>endpoint'),
             ('created_at', 'gte.' + start.isoformat()), ('created_at', 'lt.' + end.isoformat()),
             ('order', 'created_at.asc,id.asc')]
    rows = []
    while True:
        page = read_json(db + urllib.parse.urlencode(query + [('offset', len(rows)), ('limit', 1000)]), db_headers)
        if not page:
            break
        rows.extend(page)

    # Billing timestamps follow completion, so include events after the generation
    # creation window, up to now. Match by request ID, never by model/date totals.
    billing_end = max(end, datetime.datetime.now(datetime.timezone.utc))
    if billing_end - start > datetime.timedelta(days=90):
        raise ValueError('Billing event window exceeds FAL\'s 90-day limit')
    params = [('start', start.isoformat()), ('end', billing_end.isoformat()), ('limit', 1000)]
    events, cursor, seen = [], None, set()
    while True:
        url = 'https://api.fal.ai/v1/models/billing-events?' + urllib.parse.urlencode(params + ([('cursor', cursor)] if cursor else []))
        page = read_json(url, fal_headers)
        events.extend(page['billing_events'])
        if not page.get('has_more'):
            break
        cursor = page.get('next_cursor')
        if not cursor or cursor in seen:
            raise RuntimeError('Invalid billing pagination cursor')
        seen.add(cursor)
    updates, skipped = plan_recovery(rows, events, start, end)
    receipt = {'start': start.isoformat(), 'end': end.isoformat(), 'mode': 'apply' if args.apply else 'dry-run',
               'createdAt': datetime.datetime.now(datetime.timezone.utc).isoformat(),
               'planned': summary(updates), 'updates': updates, 'skipped': skipped, 'applied': [], 'conflicts': []}
    save_receipt(args.output, receipt)
    print(json.dumps({'planned': receipt['planned'], 'skipped': dict(collections.Counter(x['reason'] for x in skipped))}), flush=True)
    if not args.apply:
        return
    for index, update in enumerate(updates):
        conditions = [('id', 'eq.' + update['id']), ('fal_request_id', 'eq.' + update['requestId']),
                      ('status', 'eq.completed'), ('fal_cost_usd', 'is.null'),
                      ('parameters->falBilling->>costUsd', 'is.null')]
        result = read_json(db + urllib.parse.urlencode(conditions), db_headers, method='PATCH',
                           payload={'fal_cost_usd': float(update['costUsd'])})
        if len(result) == 1 and number(result[0]['fal_cost_usd']) == number(update['costUsd']):
            receipt['applied'].append(update)
        elif not result:
            receipt['conflicts'].append(update['id'])
        else:
            raise RuntimeError(f'Unexpected update result for {update["id"]}')
        # Checkpoint every write; interrupted runs can be verified and repeated.
        save_receipt(args.output, receipt)
        if (index + 1) % 100 == 0:
            print(f'Recovered {len(receipt["applied"])} records', flush=True)
    receipt['recovered'] = summary(receipt['applied'])
    save_receipt(args.output, receipt)
    print(json.dumps({'recovered': receipt['recovered'], 'conflicts': len(receipt['conflicts'])}), flush=True)


if __name__ == '__main__':
    main()
