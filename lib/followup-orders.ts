// "Never nudge someone who just bought" — shared by the follow-up crons.
//
// Owner 2026-12-20. A Tienda Cuba order keeps the RECIPIENT's phone (in Cuba)
// in customer_phone and the buyer's in sender_phone, which is optional at
// checkout. So for a Cuba chat a paid order may not carry the buyer's
// WhatsApp number at all: if any Cuba order came in after the customer's last
// message and it isn't clearly someone else's (a different buyer phone), we
// assume it may be theirs and stay quiet.

export interface RecentOrderRow {
  customer_phone: string | null;
  sender_phone: string | null;
  is_ship_to_cuba: boolean | null;
  is_test: boolean | null;
  created_at: string;
}

/** Last 10 digits — robust to +1 / spaces / formatting drift. */
export function phoneKey(raw: string | null | undefined): string {
  return (raw ?? '').replace(/\D/g, '').slice(-10);
}

export interface OrderGuard {
  /** An order in the window carries this phone (as buyer or as recipient). */
  hasOrder(phone: string | null | undefined): boolean;
  /** Cuba chats only: a Cuba order since `sinceIso` that may be this buyer's. */
  cubaOrderMaybeTheirs(phone: string | null | undefined, sinceIso: string): boolean;
}

/** Pure: build the guard from the recent orders rows. */
export function buildOrderGuard(rows: RecentOrderRow[] | null | undefined): OrderGuard {
  const orders = rows ?? [];
  const keys = new Set(orders.flatMap((o) => [phoneKey(o.customer_phone), phoneKey(o.sender_phone)]).filter(Boolean));
  const cuba = orders.filter((o) => o.is_ship_to_cuba && !o.is_test);
  return {
    hasOrder: (phone) => {
      const k = phoneKey(phone);
      return !!k && keys.has(k);
    },
    cubaOrderMaybeTheirs: (phone, sinceIso) => {
      const mine = phoneKey(phone);
      const since = Date.parse(sinceIso);
      return cuba.some((o) => {
        if (Date.parse(o.created_at) < since) return false;
        const buyer = phoneKey(o.sender_phone);
        return !buyer || buyer === mine;
      });
    },
  };
}

export const RECENT_ORDER_COLUMNS = 'customer_phone, sender_phone, is_ship_to_cuba, is_test, created_at';
