// Per-ad funnel rows for /dashboard/funnel.
//
// Owner 2026-12-20: "i want to track what add has better impac". Every WhatsApp
// chat that starts from a Meta ad keeps the ad in conversations.ad_source as
// "ad | <headline> | <link>". Two ads with different headlines can therefore be
// compared past the click: who wrote again, who got a link to buy, who was told
// the product is not delivered where their family lives, and who ordered.
//
// Pure (no I/O) so it can be smoke-tested. Read-only: nothing here changes what
// Sol says to a customer.

import { phoneKey } from './followup-orders';

export interface AdConversation {
  id: string;
  phone_number: string | null;
  ad_source: string | null;
  created_at: string;
}

export interface AdMessage {
  conversation_id: string;
  role: string;
  content: string | null;
}

export interface AdOrder {
  customer_phone: string | null;
  sender_phone: string | null;
  payment_status: string | null;
  paid_at: string | null;
  created_at: string;
  is_test: boolean | null;
}

export interface AdRow {
  ad: string;
  chats: number;
  wrote_again: number;
  got_link: number;
  outside_area: number;
  orders: number;
  paid: number;
  first_chat: string;
  last_chat: string;
}

/** A link to one of our store pages (USA product page or any Tienda Cuba page). */
export const STORE_LINK_RE = /oiikon\.com\/(?:product\/|cuba\b)/i;

/** Sol told the customer we do not deliver the product where they asked. */
export const OUTSIDE_AREA_RE =
  /no llegamos a|queda fuera de la entrega|se entrega solo en|solo llega a|no entregamos en/i;

/** The ad's headline, or null when the chat did not come from an ad. */
export function adLabel(adSource: string | null | undefined): string | null {
  const raw = (adSource ?? '').trim();
  if (!raw) return null;
  const parts = raw.split(' | ').map((p) => p.trim());
  if (parts[0].toLowerCase() !== 'ad') return null;
  const headline = parts[1] ?? '';
  if (!headline) return '(anuncio sin título)';
  if (/^template:/i.test(headline)) return `Plantilla ${headline.slice('template:'.length)} (Meta no envió el anuncio)`;
  return headline;
}

function isPaid(o: AdOrder): boolean {
  return o.paid_at != null || ['paid', 'completed'].includes((o.payment_status ?? '').toLowerCase());
}

export function buildAdRows(convs: AdConversation[], msgs: AdMessage[], orders: AdOrder[]): AdRow[] {
  const stat = new Map<string, { userMsgs: number; link: boolean; outside: boolean }>();
  for (const c of convs) stat.set(c.id, { userMsgs: 0, link: false, outside: false });
  for (const m of msgs) {
    const s = stat.get(m.conversation_id);
    if (!s) continue;
    if (m.role === 'user') s.userMsgs++;
    if (m.role === 'assistant' && m.content) {
      if (STORE_LINK_RE.test(m.content)) s.link = true;
      if (OUTSIDE_AREA_RE.test(m.content)) s.outside = true;
    }
  }
  const real = orders.filter((o) => !o.is_test);
  const rows = new Map<string, AdRow>();
  for (const c of convs) {
    const ad = adLabel(c.ad_source);
    if (!ad) continue;
    const s = stat.get(c.id)!;
    const key = phoneKey(c.phone_number);
    const since = Date.parse(c.created_at);
    // Orders placed after the chat started that carry this phone, as the buyer
    // (sender_phone) or as the contact phone (customer_phone).
    const mine = key
      ? real.filter(
          (o) =>
            Date.parse(o.created_at) >= since &&
            (phoneKey(o.customer_phone) === key || phoneKey(o.sender_phone) === key)
        )
      : [];
    const row =
      rows.get(ad) ??
      ({ ad, chats: 0, wrote_again: 0, got_link: 0, outside_area: 0, orders: 0, paid: 0, first_chat: c.created_at, last_chat: c.created_at } as AdRow);
    row.chats++;
    if (s.userMsgs >= 2) row.wrote_again++;
    if (s.link) row.got_link++;
    if (s.outside) row.outside_area++;
    if (mine.length) row.orders++;
    if (mine.some(isPaid)) row.paid++;
    if (c.created_at < row.first_chat) row.first_chat = c.created_at;
    if (c.created_at > row.last_chat) row.last_chat = c.created_at;
    rows.set(ad, row);
  }
  return [...rows.values()].sort((a, b) => (a.last_chat < b.last_chat ? 1 : -1));
}
