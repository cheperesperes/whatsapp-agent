/**
 * Owner 2026-12-18: reply to a handed-off customer by swiping "Reply" on the
 * WhatsApp alert. Pure checks (no network, no database).
 * Run: npx tsx scripts/smoke-operator-relay.ts
 */
import { readFileSync } from 'fs';
import { parseMetaIncomingMessage } from '@/lib/whatsapp-meta';
import { isOutsideWindowError, relayConfirmation } from '@/lib/operator-relay';

let pass = 0, fail = 0;
const check = (n: string, ok: boolean) => { ok ? pass++ : fail++; console.log(`  ${ok ? 'PASS' : 'FAIL'} ${n}`); };

const payload = (context?: { from: string; id: string }) => ({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ value: {
    metadata: { phone_number_id: '123' },
    contacts: [{ profile: { name: 'Ed' } }],
    messages: [{ from: '15617024893', id: 'wamid.OP1', timestamp: '1800000000', type: 'text', text: { body: 'Hola, le escribo yo' }, ...(context ? { context } : {}) }],
  } }] }],
});
const withCtx = parseMetaIncomingMessage(payload({ from: '15616988477', id: 'wamid.ALERT1' }));
check('swipe-reply: contextId is read from the webhook', withCtx?.contextId === 'wamid.ALERT1');
const noCtx = parseMetaIncomingMessage(payload());
check('plain message: contextId is null', noCtx !== null && noCtx.contextId === null);

check('131047 is the 24-hour window error', isOutsideWindowError('Meta WA send failed 400: {"error":{"code":131047,"message":"Re-engagement message"}}'));
check('other errors are not the window error', !isOutsideWindowError('Meta WA send failed 500: timeout'));
check('confirmation when sent', relayConfirmation('sent', '+15550001111', 'x') === '✅ Enviado a +15550001111.');
check('window failure explains the 24 h rule', (relayConfirmation('window', '+1555', 'x') ?? '').includes('24 h'));
check('duplicate sends nothing back', relayConfirmation('duplicate', '+1555', 'x') === null);

const wa = readFileSync('lib/whatsapp.ts', 'utf8');
check('hand-off alert tells how to reply', wa.includes('Para responderle: desliza este mensaje → Responder'));
check('both alerts record the link', (wa.match(/recordAlertLink\(wamid, customerPhone\)/g) ?? []).length === 2);
const hook = readFileSync('app/api/webhook/route.ts', 'utf8');
check('webhook relays operator swipe-replies before the command list', hook.indexOf('relayOperatorReply({') > 0 && hook.indexOf('relayOperatorReply({') < hook.indexOf("'Oiikon Sol · línea del operador'"));
check('commands still win over the relay', hook.indexOf('parseOwnerCommand(messageText)') < hook.indexOf('relayOperatorReply({'));
const mig = readFileSync('supabase/migrations/20261218_operator_reply_relay.sql', 'utf8');
check('migration has both tables with RLS on', /operator_alert_links/.test(mig) && /operator_relays/.test(mig) && (mig.match(/ENABLE ROW LEVEL SECURITY/g) ?? []).length === 2);

// ── Extra fixes approved 2026-12-18 ──

check('voice notes/photos: no question at the end', hook.includes("const NON_TEXT_REPLY = 'Por ahora no puedo escuchar audios ni ver fotos. Escríbame su pregunta y le respondo.'") && !hook.includes('¿Podría escribirme su pregunta?'));
check('route file exports only route handlers (no exported constant)', !/^export const NON_TEXT_REPLY/m.test(hook));
check('Cuba ad click turns Cuba mode on', hook.includes('fromCubaAd ||') && hook.includes('isCubaAdSource(['));
check('waiting note sent once per hand-off, stored as not-a-human-answer', hook.includes('needsHandoffWaitNote(conversation.id)') && hook.includes("HANDOFF_WAIT_NOTE[lang], true"));
check('swipe-reply "/bot" uses the alert customer', hook.includes('findAlertCustomer(parsed.contextId)') && hook.includes("handleOwnerCommand('bot', phone, senderPhone)"));
check('a "/" message is never relayed to a customer', hook.includes("!messageText.trim().startsWith('/')"));
check('alerts explain swipe "/bot"', wa.includes('Responder "/bot"'));

console.log(fail === 0 ? `\n${pass}/${pass} smoke tests passed.` : `\n${pass} passed, ${fail} FAILED.`);
process.exit(fail === 0 ? 0 : 1);
