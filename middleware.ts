import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { isClosedJob, isStoreClosed } from '@/lib/store-closed';

const PUBLIC_PATHS = [
  '/login',
  '/api/webhook',
  '/api/paypal/',                   // PayPal webhook calls this directly — signature-verified, no user session
  '/api/marketing/heygen-webhook', // HeyGen calls this directly — no user session
  '/api/cron/',                     // Vercel cron calls with CRON_SECRET, not cookies
  '/api/admin/send-product-email',  // token-gated lead-email endpoint — auth is the shared token, no user session
  '/api/admin/whatsapp-profile',    // token-gated WhatsApp Business profile read/update — auth is the shared token
  '/api/chat',                      // Website chat endpoint — anonymous browser sessions
  '/api/web-leads/',                // Widget email opt-in + one-click unsubscribe — anonymous by design
  '/widget.js',                     // Embeddable widget script for oiikon.com
  '/widget-test',                   // Public preview page for the embed
  '/api/marketing/templates/public-status', // Aggregate counts only, used by cloud schedulers
  '/api/setup/whatsapp-profile-status',     // Customer-visible profile facts only — business-identity audits
  '/api/admin/audience-sync',               // token-gated (x-sync-token vs app_config) — Meta audience refresh
];

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Store closed (owner 2026-12-24): selling, follow-up and publishing jobs stop.
  if (isClosedJob(pathname) && (await isStoreClosed())) {
    return NextResponse.json({ ok: true, skipped: 'store_closed' });
  }

  // Allow public paths through without auth check
  if (PUBLIC_PATHS.some((p) => pathname.startsWith(p))) {
    return NextResponse.next();
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  // Fail CLOSED in production. If Supabase env vars are missing in prod
  // (rotation, misconfig), redirect to /login rather than letting every
  // dashboard route become public. Pass-through is only for local dev.
  if (!supabaseUrl || !supabaseAnonKey) {
    if (process.env.VERCEL_ENV === 'production' || process.env.NODE_ENV === 'production') {
      const loginUrl = new URL('/login', request.url);
      loginUrl.searchParams.set('redirect', pathname);
      loginUrl.searchParams.set('error', 'config');
      return NextResponse.redirect(loginUrl);
    }
    return NextResponse.next();
  }

  // Create a response we can mutate to set refreshed auth cookies
  let response = NextResponse.next({ request });

  const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet: { name: string; value: string; options?: Record<string, unknown> }[]) {
        cookiesToSet.forEach(({ name, value }) =>
          request.cookies.set(name, value)
        );
        response = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }) =>
          response.cookies.set(name, value, options as Parameters<typeof response.cookies.set>[2])
        );
      },
    },
  });

  // Refresh session — this is a no-op if the session is still valid
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    const loginUrl = new URL('/login', request.url);
    loginUrl.searchParams.set('redirect', pathname);
    return NextResponse.redirect(loginUrl);
  }

  return response;
}

export const config = {
  matcher: [
    // Run on all routes except Next.js internals and static assets
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
