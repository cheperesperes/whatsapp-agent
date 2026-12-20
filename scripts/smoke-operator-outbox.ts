/**
 * Owner 2026-12-20: reply to a WhatsApp customer without a computer
 * (operator_outbox). Pure checks (no network, no database).
 * Run: npx tsx scripts/smoke-operator-outbox.ts
 */
import { readFileSync } from 'fs';
import {
  outboxSkipReason,
  shouldReturnToSol,
  OUTBOX_MAX_AGE_MINUTES,
  type OutboxConversation,
  type OutboxRow,
} from '@/lib/operator-outbox';

let pass = 0, fail = 0;
const check = (n: string, ok: boolean) => { ok ? pass++ : fail++; console.log(`  ${ok ? 'PASS' : 'FAIL'} ${n}`); };

const now = new Date('2026-12-20T20:00:00Z');
const row = (over: Partial<OutboxRow> = {}): OutboxRow => ({
  id: 'r1', conversation_id: 'c1', body: 'Hi, thank you for your interest.', created_at: '2026-12-20T19:59:00Z', ...over,
});
const conv = (over: Partial<OutboxConversation> = {}): OutboxConversation => ({
  id: 'c1', phone_number: '+15550001111', channel: 'whatsapp', opted_out: false, escalated: true, escalation_reason: 'cotización', ...over,
});

check('a fresh reply to a WhatsApp customer may be sent', outboxSkipReason(row(), conv(), now) === null);
check('empty text is refused', outboxSkipReason(row({ body: '   ' }), conv(), now) === 'empty text');
check('text over 1500 chars is refused', (outboxSkipReason(row({ body: 'a'.repeat(1501) }), conv(), now) ?? '').includes('exceeds'));
check('exactly 1500 chars is allowed', outboxSkipReason(row({ body: 'a'.repeat(1500) }), conv(), now) === null);
const old = new Date(now.getTime() - (OUTBOX_MAX_AGE_MINUTES + 1) * 60_000).toISOString();
check('a row older than 30 minutes is never sent late', (outboxSkipReason(row({ created_at: old }), conv(), now) ?? '').startsWith('expired'));
check('a bad date is refused', outboxSkipReason(row({ created_at: 'x' }), conv(), now) === 'invalid created_at');
check('unknown conversation is refused', outboxSkipReason(row(), null, now) === 'conversation not found');
check('web chat is refused (no WhatsApp number)', outboxSkipReason(row(), conv({ channel: 'web', phone_number: null }), now) === 'not a WhatsApp conversation');
check('missing phone is refused', outboxSkipReason(row(), conv({ phone_number: null }), now) === 'conversation has no phone number');
check('an opted-out customer is never written to', outboxSkipReason(row(), conv({ opted_out: true }), now) === 'customer opted out');

check('chat parked by an operator reply goes back to Sol', shouldReturnToSol(conv({ escalation_reason: 'OP' }), 'OP'));
check('a real hand-off stays with the person', !shouldReturnToSol(conv({ escalation_reason: 'cotización' }), 'OP'));
check('a chat that is not escalated needs no change', !shouldReturnToSol(conv({ escalated: false, escalation_reason: null }), 'OP'));

const route = readFileSync('app/api/cron/operator-outbox/route.ts', 'utf8');
check('route claims the row before sending', route.indexOf(".update({ status: 'sending' })") > 0 && route.indexOf(".update({ status: 'sending' })") < route.indexOf('await sendMessage('));
check('route requires the cron secret', route.includes('CRON_SECRET'));
check('route has a kill switch', route.includes('OPERATOR_OUTBOX_ENABLED'));
const vercel = JSON.parse(readFileSync('vercel.json', 'utf8'));
check('cron is scheduled every minute', (vercel.crons ?? []).some((c: { path: string; schedule: string }) => c.path === '/api/cron/operator-outbox' && c.schedule === '* * * * *'));
const sql = readFileSync('supabase/migrations/20261220_operator_outbox.sql', 'utf8');
check('table has row level security on', /operator_outbox ENABLE ROW LEVEL SECURITY/.test(sql));

console.log(`\n${pass}/${pass + fail} smoke tests passed.`);
if (fail) process.exit(1);
