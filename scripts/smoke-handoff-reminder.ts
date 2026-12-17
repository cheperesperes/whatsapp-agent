// Smoke test: hand-off reminder selection + operator 24h-window detection.
// Run: npx tsx scripts/smoke-handoff-reminder.ts
import {
  pickHandoffsToRemind,
  reminderLines,
  type ConversationInfo,
  type HandoffRow,
} from '../lib/handoff-reminder';
import { isOperatorWindowFailure } from '../lib/operator-alert';

let pass = 0;
let fail = 0;
function ck(name: string, cond: boolean) {
  if (cond) pass++;
  else fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
}

const now = new Date('2026-12-17T20:00:00Z');
const minsAgo = (m: number) => new Date(now.getTime() - m * 60_000).toISOString();
const OP = 'operator_sent_text';

const conv = (o: Partial<ConversationInfo> = {}): ConversationInfo => ({
  escalated: true,
  is_test: false,
  phone_number: '+15550001111',
  customer_name: 'Ana',
  channel: 'whatsapp',
  ...o,
});
const h = (id: string, createdMinAgo: number, o: Partial<HandoffRow> = {}): HandoffRow => ({
  id,
  conversation_id: `c-${id}`,
  reason: 'cliente listo para pagar',
  last_customer_message: 'quiero pagar con google pay',
  created_at: minsAgo(createdMinAgo),
  reminded_at: null,
  ...o,
});

const convs = new Map<string, ConversationInfo>([
  ['c-due', conv()],
  ['c-young', conv()],
  ['c-old', conv()],
  ['c-reminded', conv()],
  ['c-answered', conv()],
  ['c-solreply', conv()],
  ['c-returned', conv({ escalated: false })],
  ['c-test', conv({ is_test: true })],
  ['c-parked', conv()],
  ['c-web', conv({ channel: 'web', phone_number: null, customer_name: null })],
]);
const rows = [
  h('due', 45),
  h('young', 20),
  h('old', 8 * 24 * 60),
  h('reminded', 90, { reminded_at: minsAgo(30) }),
  h('answered', 60),
  h('solreply', 60),
  h('returned', 60),
  h('test', 60),
  h('parked', 60, { reason: OP }),
  h('web', 35),
];
const msgs = [
  // operator answered 10 min after the hand-off
  { conversation_id: 'c-answered', created_at: minsAgo(50), handoff_detected: false },
  // only Sol's own hand-off reply (flagged) and the AI-failure style reply inside the grace period
  { conversation_id: 'c-solreply', created_at: minsAgo(60), handoff_detected: true },
  { conversation_id: 'c-solreply', created_at: new Date(Date.parse(minsAgo(60)) + 20_000).toISOString(), handoff_detected: false },
];

const picked = pickHandoffsToRemind(rows, convs, msgs, now, OP).map((r) => r.id).sort();
ck('due (45 min, nobody answered) is reminded', picked.includes('due'));
ck('web hand-off (35 min) is reminded', picked.includes('web'));
ck('Sol-only replies do not count as an answer', picked.includes('solreply'));
ck('under 30 minutes is not reminded', !picked.includes('young'));
ck('older than 7 days is not reminded', !picked.includes('old'));
ck('already reminded is not repeated', !picked.includes('reminded'));
ck('operator already answered → no reminder', !picked.includes('answered'));
ck('chat returned to Sol → no reminder', !picked.includes('returned'));
ck('test chat → no reminder', !picked.includes('test'));
ck('operator-parked chat → no reminder', !picked.includes('parked'));
ck('exactly 3 picked', picked.length === 3);

const lines = reminderLines(rows[0], convs.get('c-due')!, now);
ck('reminder says 45 min', lines[0].includes('45 min'));
ck('reminder names the phone', lines[1].includes('+15550001111'));
const wlines = reminderLines(rows[9], convs.get('c-web')!, now);
ck('web reminder says chat web', wlines[1].startsWith('Chat web'));
ck('reminder promises nothing to the customer', !lines.join(' ').match(/minutos? para responder|le respondemos en/i));

const OPPH = '+15617024893';
ck('131047 to operator → window failure', isOperatorWindowFailure({ status: 'failed', recipient_id: '15617024893', errors: [{ code: 131047 }] }, OPPH));
ck('131047 to a customer → not operator failure', !isOperatorWindowFailure({ status: 'failed', recipient_id: '15550001111', errors: [{ code: 131047 }] }, OPPH));
ck('other error to operator → not window failure', !isOperatorWindowFailure({ status: 'failed', recipient_id: '15617024893', errors: [{ code: 131026 }] }, OPPH));
ck('delivered status → not failure', !isOperatorWindowFailure({ status: 'delivered', recipient_id: '15617024893' }, OPPH));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
