// ============================================================
// Oiikon Sol — embeddable website chat widget
// ============================================================
// Drop into any HTML page with:
//   <script src="https://whatsapp-agent-ebon-nine.vercel.app/widget.js"
//           defer></script>
//
// Optional config (set BEFORE the script tag):
//   <script>
//     window.OIIKON_SOL = {
//       endpoint: 'https://whatsapp-agent-ebon-nine.vercel.app/api/chat',
//       greeting: '¡Hola! Soy Sol de Oiikon. ¿En qué te puedo ayudar?',
//     };
//   </script>
//
// Tienda Cuba pages (owner 2026-12-11: Cuba questions on the website chat
// only, never WhatsApp) add, before the script tag:
//   window.OIIKON_SOL = { context: 'cuba', whatsapp: false, teaser: false,
//     subtitle: 'Tienda Cuba', greeting: '...' };
// and any link with a data-sol-open attribute opens the chat
// (also window.OiikonSol.open()). Pages without these keys are unchanged.
//
// The widget injects a floating bubble bottom-right and persists the
// session id + message history in localStorage so refreshes don't lose
// state. No frameworks, no dependencies.

(function () {
  'use strict';
  if (window.__oiikonSolMounted) return;
  window.__oiikonSolMounted = true;

  var CFG = window.OIIKON_SOL || {};
  // Opt-in page modes. Defaults keep every existing page exactly as before.
  var PAGE_CONTEXT = CFG.context === 'cuba' ? 'cuba' : null; // sent to /api/chat
  var SHOW_WHATSAPP = CFG.whatsapp !== false; // header link + hand-off card
  var SHOW_TEASER = CFG.teaser !== false;
  // WhatsApp number used by the header link and the hand-off card (override via OIIKON_SOL.whatsapp).
  var WA_NUMBER = (CFG.whatsapp || '15616988477').replace(/\D/g, '');
  var ENDPOINT =
    CFG.endpoint || 'https://whatsapp-agent-ebon-nine.vercel.app/api/chat';
  var SESSION_KEY = 'oiikon_sol_session';
  var HISTORY_KEY = 'oiikon_sol_history';
  var OPEN_KEY = 'oiikon_sol_open';
  var TEASER_DISMISSED_KEY = 'oiikon_sol_teaser_dismissed';
  var TEASER_LAST_SHOWN_KEY = 'oiikon_sol_teaser_shown_at';
  var TEASER_LANG_KEY = 'oiikon_sol_lang';
  var EMAIL_CAPTURE_KEY = 'oiikon_sol_email_capture'; // 'done' | 'dismissed'

  // ── Language detection ───────────────────────────────────
  // Priority: persisted preference > host-page <html lang> > navigator.language
  // > Spanish default (Cuban/LATAM customer base). The host-page check makes
  // oiikon.com's language toggle override the browser locale, so an EN-speaking
  // visitor browsing the EN version of the site gets EN greetings — not the
  // browser-locale ES that ignored their explicit choice.
  function detectLanguage() {
    try {
      var stored = localStorage.getItem(TEASER_LANG_KEY);
      if (stored === 'es' || stored === 'en') return stored;
    } catch (e) {}
    try {
      var pageLang = (document.documentElement.lang || '').toLowerCase();
      if (pageLang.indexOf('en') === 0) return 'en';
      if (pageLang.indexOf('es') === 0) return 'es';
    } catch (e) {}
    var nav = (navigator.language || 'es').toLowerCase();
    return nav.indexOf('en') === 0 ? 'en' : 'es';
  }

  // Bilingual UI strings. Anything customer-facing in the widget UI lives here.
  // STRICT language rule (Ed 2026-05-20): NEVER show Spanish to an English
  // visitor. If detectLanguage() returns 'en', every label uses STRINGS.en.
  var STRINGS = {
    es: {
      greeting: 'Hola, soy Oiikon. ¿Cómo te ayudamos?',
      header_subtitle: 'Energía solar para tu hogar',
      open_aria: 'Abrir chat con Oiikon',
      close_aria: 'Cerrar',
      send_aria: 'Enviar',
      input_placeholder: 'Escribe tu mensaje...',
      fallback_error: 'Disculpa, hubo un problema. Intenta de nuevo.',
      fallback_network: 'No pude enviar tu mensaje. Revisa tu conexión y vuelve a intentarlo.',
      email_title: '¿Le doy seguimiento por email?',
      email_hint: 'Si tiene que irse, le mando los detalles y le aviso de cualquier duda pendiente.',
      email_placeholder: 'su@email.com',
      email_consent: 'Acepto que Oiikon me envíe un seguimiento y ofertas por email. Puedo darme de baja cuando quiera.',
      email_submit: 'Sí, envíenme el seguimiento',
      email_dismiss: 'No, gracias',
      email_thanks: '¡Listo! Le escribimos pronto. 😊',
      email_error: 'No se pudo guardar. Intente de nuevo.',
      email_invalid: 'Escriba un email válido.',
    },
    en: {
      greeting: "Hi, I'm Oiikon. How can we help?",
      header_subtitle: 'Solar energy for your home',
      open_aria: 'Open chat with Oiikon',
      close_aria: 'Close',
      send_aria: 'Send',
      input_placeholder: 'Type your message...',
      fallback_error: 'Sorry, something went wrong. Try again.',
      fallback_network: "Couldn't send your message. Check your connection and try again.",
      email_title: 'Want a follow-up by email?',
      email_hint: "If you have to run, I'll send you the details and check in on any open questions.",
      email_placeholder: 'you@email.com',
      email_consent: 'I agree to receive a follow-up and offers from Oiikon by email. I can unsubscribe at any time.',
      email_submit: 'Yes, send me the follow-up',
      email_dismiss: 'No, thanks',
      email_thanks: "Done! We'll be in touch soon. 😊",
      email_error: "Couldn't save it. Please try again.",
      email_invalid: 'Please enter a valid email.',
    },
  };
  var LANG = detectLanguage();
  var T = STRINGS[LANG] || STRINGS.es;
  // Allow caller to override greeting via window.OIIKON_SOL.greeting
  var GREETING = CFG.greeting || T.greeting;
  var SUBTITLE = CFG.subtitle || T.header_subtitle;

  // ── Proactive teaser bubble ──────────────────────────────
  // Shows a one-line preview above the closed widget after a short delay
  // to nudge the visitor into opening the chat. The copy is rotated by
  // *audience signal* (URL / referrer / language) so RV buyers, hurricane
  // preppers, and off-gridders all see something that names THEIR
  // situation — not a generic "need help?" prompt.
  //
  // Why fuel savings is woven through every variant: gas/diesel for
  // backup generators is the comparison-cost most visitors already have
  // a number for in their head. A generator burns ~$15-30 of fuel a day
  // during a real outage; a solar station pays itself off in days, not
  // years, when fuel scarcity hits.
  //
  // Per-audience variants are defined for both Spanish and English. The
  // language picker mirrors what Sol uses server-side: any persisted
  // preference wins, otherwise navigator.language with Spanish kept as
  // a default for the Hispanic-American visitor segment.

  var TEASER_DELAY_MS_GENERIC = 15000; // 15s on home / non-product pages (catch visitors before they bounce)
  var TEASER_DELAY_MS_PRODUCT = 8000;  // 8s on product pages — higher intent
  var TEASER_REPEAT_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 1 day between teasers
  var TEASER_AUTO_HIDE_MS = 12000;     // teaser disappears if not clicked

  // Audience tags. The picker scans URL + referrer + simple page-text
  // signals to choose one. Falls back to 'generic'.
  var AUDIENCES = ['hurricane', 'rv', 'offgrid', 'generic'];

  var TEASER_COPY = {
    es: {
      hurricane: [
        '¿Listo para el próximo apagón? En 30 seg te digo qué necesitas (sin gastar en gasolina).',
        '¿Cansado de pagar gasolina al generador? Te muestro la cuenta solar — paga solo.',
        'Antes de la próxima tormenta, 3 preguntas y te digo si una Pecron te alcanza.',
      ],
      rv: [
        '¿RV, casa rodante o cabaña? Te ajusto un Pecron a tu uso real (y dejas de cargar combustible).',
        'Adiós al ruido del generador en el camping — calculemos qué solar te aguanta el viaje.',
        '¿Cuántos días fuera de red? Te digo qué Pecron + paneles te dan autonomía sin gas.',
      ],
      offgrid: [
        '¿Casa off-grid o cabaña? Te diseño el sistema en 3 preguntas — sin generador a gasolina.',
        '¿Cansado de mover bidones de combustible? Te muestro cuánto ahorras yendo solar.',
        'En 30 segundos te calculo qué LiFePO4 + paneles cubren tu carga real.',
      ],
      generic: [
        'En 3 preguntas te digo qué Pecron necesitas — sin presión.',
        '¿Comparas precio de generador vs solar? Te hago la cuenta gratis.',
        '¿Necesitas energía de respaldo? Te diseño la solución en 30 segundos.',
      ],
      // Value hooks — only facts the store publishes (llms.txt / checkout).
      // Owner decision 2026-11-06: NO discounts, coupons or welcome offers, so
      // the old "oferta de bienvenida / cupón / descuento" lines were removed
      // (2026-12-11): they promised what Sol then had to deny.
      value: [
        '🚚 Envío gratis desde Florida a los 48 estados. ¿Te ayudo a elegir tu equipo?',
        '¿Prefieres pagarlo a meses? En el checkout puedes dividirlo con Affirm. Pregúntame cuál te alcanza.',
        'Distribuidor autorizado PECRON, con garantía gestionada en EE.UU. ¿Te ayudo a elegir?',
        'Precio oficial de la marca, sin sobreprecio. Dime qué quieres mantener encendido y te digo cuál.',
      ],
      // "Ayúdame a elegir" / sizing (idea de Ed) — mata la parálisis de elección
      // e invita una pregunta concreta para que Sol dimensione el equipo correcto.
      help: [
        '¿No sabes cuál equipo elegir? Te ayudo a encontrar el correcto en 1 minuto.',
        'Dime qué quieres mantener encendido (nevera, A/C, luces…) y te digo qué equipo te alcanza.',
        '¿Dudando entre dos modelos? Te ayudo a decidir según tu uso real, sin compromiso.',
      ],
      // Confianza — el bloqueo #1 de pay-link→pagado es "¿es seguro comprar aquí?".
      trust: [
        'Compra con confianza: pregúntame por la garantía, devoluciones y protección al comprador. 🛡️',
        '¿Primera compra con nosotros? Te explico la garantía y cómo te protege tu pago.',
      ],
    },
    en: {
      hurricane: [
        'Storm prep ready? 30 sec to size what you need — and stop paying for generator fuel.',
        'Tired of $20/day in generator gas during outages? Let me show you the solar math.',
        'Before the next hurricane: 3 questions, real answer on what Pecron fits your home.',
      ],
      rv: [
        'RV or cabin? I\'ll match a Pecron to your real load — no more hauling fuel.',
        'Quiet camping: drop the gas generator. Let\'s see what solar covers your trip.',
        'How many days off-grid? I\'ll size the Pecron + panels for full autonomy.',
      ],
      offgrid: [
        'Off-grid cabin? I\'ll design the system in 3 questions — no gas generator needed.',
        'Tired of running fuel jugs? Here\'s how fast solar pays for itself.',
        '30 sec to size the LiFePO4 + panels that cover your real load.',
      ],
      generic: [
        '3 questions and I\'ll tell you which Pecron fits — no pressure.',
        'Comparing generator vs solar cost? I\'ll do the math, free.',
        'Need backup power? I\'ll design the solution in 30 seconds.',
      ],
      // Value hooks (see ES note: no discounts, coupons or welcome offers).
      value: [
        '🚚 Free shipping from Florida to the lower 48. Want help picking your unit?',
        'Rather pay monthly? At checkout you can split it with Affirm. Ask me which unit fits.',
        'Authorized PECRON dealer, with the warranty handled in the U.S. Want help choosing?',
        'Official brand price, no markup. Tell me what you need to keep running and I\'ll tell you which one.',
      ],
      // "Help me choose" / sizing (see ES note).
      help: [
        'Not sure which unit to get? I\'ll help you find the right one in a minute.',
        'Tell me what you want to keep running (fridge, A/C, lights…) and I\'ll tell you which station fits.',
        'Torn between two models? I\'ll help you decide based on your real usage — no pressure.',
      ],
      // Trust (see ES note).
      trust: [
        'Buy with confidence — ask me about warranty, returns & buyer protection. 🛡️',
        'First time with us? Ask me about the warranty and how your payment is protected.',
      ],
    },
  };

  function detectAudience() {
    var url = '';
    var ref = '';
    var bodyText = '';
    try {
      url = (location.pathname + ' ' + location.search).toLowerCase();
      ref = (document.referrer || '').toLowerCase();
      bodyText = (document.title + ' ' +
        (document.querySelector('meta[name="description"]') || {}).content ||
        '').toLowerCase();
    } catch (e) {}

    var hay = url + ' ' + ref + ' ' + bodyText;
    if (/\b(hurricane|tormenta|apag(o|ó)n|huracan|storm|backup)\b/.test(hay)) return 'hurricane';
    if (/\b(rv|motorhome|caravan|trailer|camping|van[- ]?life|nautico|boat|bote|barco)\b/.test(hay)) return 'rv';
    if (/\b(off[- ]?grid|cabin|cabana|caba(n|ñ)a|finca|rancho|remoto)\b/.test(hay)) return 'offgrid';
    return 'generic';
  }

  function isProductPage() {
    try {
      // U.S. store product pages, and the Tienda Cuba product pages
      // (/cuba/pecron-…, /cuba/waaree-…).
      return /\/product(s)?\/|\/cuba\/(pecron-|waaree-)/.test(location.pathname);
    } catch (e) { return false; }
  }

  // ── Page-aware pop-up (owner 2026-12-11) ───────────────────
  // On a product page the pop-up names that product, taken from the page's
  // <h1> (the store's short display name). Names with one word (e.g. only a
  // brand) or over 40 characters are not used — the general lines show instead.
  // Lines make no claim about the product; Sol answers from the catalog.
  function pageProductName() {
    if (!isProductPage()) return '';
    try {
      var h = document.querySelector('h1');
      var n = h ? (h.textContent || '').replace(/\s+/g, ' ').trim() : '';
      if (!n || n.length > 40 || n.split(' ').length < 2) return '';
      return n;
    } catch (e) { return ''; }
  }
  var PAGE_TEASERS = {
    es: {
      product: [
        '¿Dudas con {p}? Pregúntame y te respondo al momento.',
        '¿Es {p} lo que necesitas? Dime qué quieres conectar y te digo.',
        'Te ayudo a decidir si {p} es para ti — pregúntame, sin compromiso.',
      ],
      cuba: [
        '¿A qué provincia es? Te digo cuándo llega y cuánto cuesta.',
        '¿Qué quiere tu familia mantener encendido en los apagones? Te digo qué estación le alcanza.',
        '¿Dudas sobre cómo pagar desde EE.UU. o qué necesita tu familiar para recibir? Pregúntame.',
      ],
      cubaProduct: [
        '¿Dudas con {p}? Te digo cuándo llega a la provincia de tu familia.',
        '¿Es {p} lo que tu familia necesita? Pregúntame y te ayudo a decidir.',
      ],
    },
    en: {
      product: [
        'Questions about the {p}? Ask me — I answer right away.',
        'Is the {p} what you need? Tell me what you want to run and I\'ll tell you.',
        'Not sure about the {p}? I\'ll help you decide — no pressure.',
      ],
      cuba: [
        'Which province is it for? I\'ll tell you when it arrives and the price.',
        'What does your family need to keep running during outages? I\'ll tell you which station fits.',
        'Questions about paying from the U.S. or what your relative needs to receive it? Ask me.',
      ],
      cubaProduct: [
        'Questions about the {p}? I\'ll tell you when it arrives in your family\'s province.',
        'Is the {p} what your family needs? Ask me and I\'ll help you decide.',
      ],
    },
  };
  function pickFrom(list, name) {
    return list[Math.floor(Math.random() * list.length)].replace('{p}', name || '');
  }

  function pickTeaserCopy() {
    var lang = detectLanguage();
    var pt = PAGE_TEASERS[lang] || PAGE_TEASERS.es;
    var name = pageProductName();
    // Tienda Cuba pages: only Cuba lines (never the U.S. value/shipping lines).
    if (PAGE_CONTEXT === 'cuba') {
      return (name && Math.random() < 0.6) ? pickFrom(pt.cubaProduct, name) : pickFrom(pt.cuba);
    }
    // U.S. product page with a usable name: name the product most of the time.
    if (name && Math.random() < 0.6) return pickFrom(pt.product, name);
    var pack = TEASER_COPY[lang] || TEASER_COPY.es;
    var audience = detectAudience();
    // Conversion-INTENT buckets (value / help-me-choose / trust) each pull the
    // visitor into a concrete question. Lead with one of them ~70% of the time;
    // the rest of the time use the audience-tailored hook (still names their case).
    var intent = [];
    if (pack.value && pack.value.length) intent.push(pack.value);
    if (pack.help && pack.help.length) intent.push(pack.help);
    if (pack.trust && pack.trust.length) intent.push(pack.trust);
    var aud = pack[audience] || pack.generic || TEASER_COPY.es.generic;
    var bucket = (intent.length && (!aud || Math.random() < 0.7))
      ? intent[Math.floor(Math.random() * intent.length)]
      : aud;
    return bucket[Math.floor(Math.random() * bucket.length)];
  }

  function genSessionId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'sess-' + Math.random().toString(36).slice(2) + '-' + Date.now();
  }

  function getSessionId() {
    var id = localStorage.getItem(SESSION_KEY);
    if (!id) {
      id = genSessionId();
      localStorage.setItem(SESSION_KEY, id);
    }
    return id;
  }

  function loadHistory() {
    try {
      var raw = localStorage.getItem(HISTORY_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch (e) {
      return [];
    }
  }

  function saveHistory(history) {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(-100)));
    } catch (e) {
      /* quota — ignore */
    }
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Convert WhatsApp-style *bold* to <strong>, _italic_ to <em>, line
  // breaks to <br>. Keep it minimal — no full markdown.
  function formatInline(s) {
    var out = escapeHtml(s);
    // Sol sometimes writes markdown **bold**; collapse it to WhatsApp *bold*
    // first so neither style leaks raw asterisks into the web chat.
    out = out.replace(/\*\*([^\n*]+)\*\*/g, '*$1*');
    out = out.replace(/\*([^\n*]+)\*/g, '<strong>$1</strong>');
    out = out.replace(/_([^\n_]+)_/g, '<em>$1</em>');
    return out;
  }

  // URLs in Sol's replies become real clickable links (they used to render
  // as plain text, so "aquí tiene el enlace" went nowhere). URLs are pulled
  // out FIRST so the bold/italic regexes can't mangle ones containing
  // underscores, then each side is escaped separately.
  function formatText(s) {
    var parts = String(s).split(/(https?:\/\/[^\s]+)/g);
    var out = '';
    for (var i = 0; i < parts.length; i++) {
      if (i % 2 === 1) {
        var url = parts[i];
        // Trailing punctuation belongs to the sentence, not the URL.
        var m = url.match(/[),.;:!?»”"']+$/);
        var trail = m ? m[0] : '';
        if (trail) url = url.slice(0, url.length - trail.length);
        out +=
          '<a href="' + escapeHtml(url) + '" target="_blank" rel="noopener" class="oiikon-sol-link">' +
          escapeHtml(url.replace(/^https?:\/\/(www\.)?/, '')) + '</a>' + escapeHtml(trail);
      } else {
        out += formatInline(parts[i]);
      }
    }
    return out.replace(/\n/g, '<br>');
  }

  // ── Inject styles ─────────────────────────────────────────
  var css = [
    '#oiikon-sol-bubble{',
    '  position:fixed;right:20px;bottom:116px;width:60px;height:60px;',
    '  border-radius:50%;background:#f97316;color:white;border:none;',
    '  box-shadow:0 4px 16px rgba(0,0,0,.25);cursor:pointer;z-index:2147483647;',
    '  display:flex;align-items:center;justify-content:center;font-size:28px;',
    '  transition:transform .15s ease;font-family:system-ui,-apple-system,sans-serif;',
    '}',
    '#oiikon-sol-bubble:hover{transform:scale(1.05);}',
    '#oiikon-sol-bubble[data-open="true"]{display:none;}',
    // Tienda Cuba (oiikon.com/cuba): hide the closed bubble and its teaser while
    // a store sheet (.ovl = cart, product, delivery area) is open, so they never
    // cover the cart total or buttons on phones. No other page uses .ovl.
    'body:has(.ovl.on,.ovl[open]) #oiikon-sol-bubble,body:has(.ovl.on,.ovl[open]) #oiikon-sol-teaser{display:none!important;}',
    // ── Teaser tooltip (shown above the closed bubble) ──
    '#oiikon-sol-teaser{',
    '  position:fixed;right:90px;bottom:128px;max-width:260px;',
    '  background:white;color:#1f2937;border-radius:14px;',
    '  box-shadow:0 8px 24px rgba(0,0,0,.18);padding:12px 14px;',
    '  font:14px/1.35 system-ui,-apple-system,"Segoe UI",sans-serif;',
    '  cursor:pointer;z-index:2147483647;',
    '  opacity:0;transform:translateY(8px);pointer-events:none;',
    '  transition:opacity .3s ease,transform .3s ease;',
    '  border:1px solid #f97316;',
    '}',
    '#oiikon-sol-teaser[data-visible="true"]{opacity:1;transform:translateY(0);pointer-events:auto;}',
    '#oiikon-sol-teaser::after{',
    '  content:"";position:absolute;right:-8px;bottom:18px;',
    '  width:0;height:0;border:8px solid transparent;border-left-color:white;',
    '}',
    '#oiikon-sol-teaser-close{',
    '  position:absolute;top:4px;right:6px;background:none;border:none;',
    '  font-size:14px;color:#9ca3af;cursor:pointer;line-height:1;padding:2px 4px;',
    '}',
    '#oiikon-sol-teaser-close:hover{color:#1f2937;}',
    '@media (max-width:480px){',
    '  #oiikon-sol-teaser{right:14px;bottom:184px;max-width:calc(100vw - 28px);}',
    '  #oiikon-sol-teaser::after{display:none;}',
    '}',
    '#oiikon-sol-panel{',
    '  position:fixed;right:20px;bottom:116px;width:360px;max-width:calc(100vw - 40px);',
    '  height:540px;max-height:calc(100vh - 136px);background:white;',
    '  border-radius:16px;box-shadow:0 10px 40px rgba(0,0,0,.3);',
    '  display:none;flex-direction:column;overflow:hidden;z-index:2147483647;',
    '  font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color:#1f2937;',
    '}',
    '#oiikon-sol-panel[data-open="true"]{display:flex;}',
    '.oiikon-sol-header{',
    '  background:linear-gradient(135deg,#f97316,#fb923c);color:white;padding:14px 16px;',
    '  display:flex;align-items:center;gap:10px;',
    '}',
    '.oiikon-sol-avatar{',
    '  width:36px;height:36px;border-radius:50%;background:white;color:#f97316;',
    '  display:flex;align-items:center;justify-content:center;font-size:20px;font-weight:bold;',
    '}',
    '.oiikon-sol-title{flex:1;font-weight:600;font-size:15px;line-height:1.2;}',
    '.oiikon-sol-subtitle{font-size:11px;font-weight:400;opacity:.85;}',
    '.oiikon-sol-close{background:none;border:none;color:white;font-size:24px;cursor:pointer;padding:0 6px;line-height:1;}',
    '.oiikon-sol-wa{display:inline-flex;align-items:center;gap:5px;color:#fff;text-decoration:none;font-size:12px;font-weight:600;',
    '  background:rgba(255,255,255,.18);border:1px solid rgba(255,255,255,.35);border-radius:999px;padding:5px 10px;margin-right:4px;}',
    '.oiikon-sol-wa:hover{background:rgba(255,255,255,.3);}',
    '.oiikon-sol-messages{',
    '  flex:1;overflow-y:auto;padding:16px;background:#f9fafb;',
    '  display:flex;flex-direction:column;gap:10px;',
    '}',
    '.oiikon-sol-msg{max-width:82%;padding:10px 14px;border-radius:14px;font-size:14px;line-height:1.4;word-wrap:break-word;}',
    '.oiikon-sol-msg-bot{background:white;border:1px solid #e5e7eb;align-self:flex-start;border-bottom-left-radius:4px;}',
    '.oiikon-sol-msg-user{background:#f97316;color:white;align-self:flex-end;border-bottom-right-radius:4px;}',
    '.oiikon-sol-msg-img{margin-top:6px;border-radius:8px;max-width:100%;display:block;}',
    '.oiikon-sol-msg-bot .oiikon-sol-link{color:#ea580c;font-weight:600;text-decoration:underline;word-break:break-all;}',
    '.oiikon-sol-msg-user .oiikon-sol-link{color:#fff;text-decoration:underline;word-break:break-all;}',
    '.oiikon-sol-typing{display:flex;gap:4px;padding:10px 14px;align-self:flex-start;background:white;border:1px solid #e5e7eb;border-radius:14px;border-bottom-left-radius:4px;}',
    '.oiikon-sol-typing span{width:6px;height:6px;border-radius:50%;background:#9ca3af;animation:oiikon-sol-bounce 1.4s infinite ease-in-out both;}',
    '.oiikon-sol-typing span:nth-child(2){animation-delay:.16s;}',
    '.oiikon-sol-typing span:nth-child(3){animation-delay:.32s;}',
    '@keyframes oiikon-sol-bounce{0%,80%,100%{transform:scale(.6);opacity:.5;}40%{transform:scale(1);opacity:1;}}',
    '.oiikon-sol-input-row{display:flex;gap:8px;padding:12px;border-top:1px solid #e5e7eb;background:white;}',
    '.oiikon-sol-input{flex:1;border:1px solid #d1d5db;border-radius:20px;padding:8px 14px;font-size:14px;outline:none;font-family:inherit;}',
    '.oiikon-sol-input:focus{border-color:#f97316;}',
    '.oiikon-sol-send{background:#f97316;color:white;border:none;border-radius:50%;width:36px;height:36px;cursor:pointer;font-size:18px;display:flex;align-items:center;justify-content:center;}',
    '.oiikon-sol-send:disabled{opacity:.5;cursor:not-allowed;}',
    '@media (max-width:480px){',
    '  #oiikon-sol-panel{right:10px;bottom:106px;left:10px;width:auto;height:78vh;max-height:calc(100vh - 122px);}',
    '  #oiikon-sol-bubble{right:14px;bottom:110px;}',
    '}',
  ].join('');
  var style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  // ── Build DOM ────────────────────────────────────────────
  var bubble = document.createElement('button');
  bubble.id = 'oiikon-sol-bubble';
  bubble.setAttribute('aria-label', T.open_aria);
  bubble.innerHTML = '💬';

  var panel = document.createElement('div');
  panel.id = 'oiikon-sol-panel';
  panel.innerHTML = [
    '<div class="oiikon-sol-header">',
    '  <div class="oiikon-sol-avatar">☀️</div>',
    '  <div class="oiikon-sol-title">Oiikon<div class="oiikon-sol-subtitle">' + escapeHtml(SUBTITLE) + '</div></div>',
    '  <a class="oiikon-sol-wa" id="oiikon-sol-wa" target="_blank" rel="noopener" aria-label="WhatsApp" title="WhatsApp">' +
    '    <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 1.8a8.2 8.2 0 0 1 0 16.4c-1.5 0-2.9-.4-4.1-1.1l-.3-.2-3 .8.8-2.9-.2-.3A8.2 8.2 0 0 1 12 3.8zm-3 4.4c-.2 0-.5.1-.7.3-.3.3-1 1-1 2.4s1 2.8 1.2 3c.1.2 2 3.1 4.9 4.3 2.4 1 2.9.8 3.4.7.5 0 1.7-.7 1.9-1.4.2-.7.2-1.2.2-1.4-.1-.1-.3-.2-.6-.3l-2-1c-.3-.1-.5-.2-.7.1l-.9 1.1c-.2.2-.3.2-.6.1-.3-.1-1.2-.5-2.3-1.5-.9-.8-1.5-1.7-1.6-2-.2-.3 0-.5.1-.6l.4-.5.3-.5c.1-.2 0-.4 0-.5l-.9-2.2c-.2-.6-.5-.5-.7-.5h-.6z"/></svg>' +
    '    <span>WhatsApp</span></a>',
    '  <button class="oiikon-sol-close" aria-label="' + escapeHtml(T.close_aria) + '">×</button>',
    '</div>',
    '<div class="oiikon-sol-messages" id="oiikon-sol-messages"></div>',
    '<form class="oiikon-sol-input-row" id="oiikon-sol-form">',
    '  <input class="oiikon-sol-input" id="oiikon-sol-input" type="text" placeholder="' + escapeHtml(T.input_placeholder) + '" autocomplete="off" maxlength="2000">',
    '  <button class="oiikon-sol-send" id="oiikon-sol-send" type="submit" aria-label="' + escapeHtml(T.send_aria) + '">➤</button>',
    '</form>',
  ].join('');

  // ── Proactive teaser DOM ─────────────────────────────────
  var teaser = document.createElement('div');
  teaser.id = 'oiikon-sol-teaser';
  teaser.setAttribute('role', 'button');
  teaser.setAttribute('tabindex', '0');
  teaser.setAttribute('aria-label', T.open_aria);
  teaser.innerHTML = [
    '<button id="oiikon-sol-teaser-close" type="button" aria-label="Cerrar">×</button>',
    '<div id="oiikon-sol-teaser-text"></div>',
  ].join('');

  document.body.appendChild(bubble);
  document.body.appendChild(panel);
  document.body.appendChild(teaser);

  var msgsEl = panel.querySelector('#oiikon-sol-messages');
  var formEl = panel.querySelector('#oiikon-sol-form');
  var inputEl = panel.querySelector('#oiikon-sol-input');
  var sendBtn = panel.querySelector('#oiikon-sol-send');
  var closeBtn = panel.querySelector('.oiikon-sol-close');
  // Header WhatsApp link — same number as the hand-off card, with a short intro.
  (function(){ var a = panel.querySelector('#oiikon-sol-wa'); if (!a) return; if (!SHOW_WHATSAPP) { a.remove(); return; } var intro = (LANG === 'en') ? 'Hi Oiikon, I was on the website and prefer WhatsApp.' : 'Hola Oiikon, estaba en la web y prefiero WhatsApp.'; a.href = 'https://wa.me/' + WA_NUMBER + '?text=' + encodeURIComponent(intro); })();

  // ── State ────────────────────────────────────────────────
  var sessionId = getSessionId();
  var history = loadHistory();

  // First-time greeting
  if (history.length === 0) {
    history.push({ role: 'assistant', text: GREETING, images: [] });
    saveHistory(history);
  }

  function renderHistory() {
    msgsEl.innerHTML = '';
    history.forEach(function (m) {
      msgsEl.appendChild(renderMessage(m));
    });
    msgsEl.scrollTop = msgsEl.scrollHeight;
  }

  function renderMessage(m) {
    var div = document.createElement('div');
    div.className = 'oiikon-sol-msg ' + (m.role === 'user' ? 'oiikon-sol-msg-user' : 'oiikon-sol-msg-bot');
    div.innerHTML = formatText(m.text || '');
    if (m.images && m.images.length) {
      m.images.forEach(function (img) {
        var imgEl = document.createElement('img');
        imgEl.className = 'oiikon-sol-msg-img';
        imgEl.src = img.url;
        imgEl.alt = img.sku;
        imgEl.loading = 'lazy';
        div.appendChild(imgEl);
      });
    }
    return div;
  }

  // ── WhatsApp hand-off button ─────────────────────────────
  // Nobody can reply inside this widget, so when Sol escalates we hand the
  // visitor to WhatsApp (where a specialist can take over the same thread),
  // carrying the session ref + their last message so nothing is retyped.
  function showWhatsAppHandoff(lastUserText) {
    if (!SHOW_WHATSAPP) return;
    if (document.getElementById('oiikon-sol-wa-card')) return;
    var intro = (LANG === 'en')
      ? 'Hi Oiikon, I was chatting with Sol on the website (ref ' + sessionId.slice(0, 8) + '). '
      : 'Hola Oiikon, estaba chateando con Sol en la web (ref ' + sessionId.slice(0, 8) + '). ';
    var href = 'https://wa.me/' + WA_NUMBER + '?text=' + encodeURIComponent(intro + (lastUserText || ''));
    var card = document.createElement('div');
    card.id = 'oiikon-sol-wa-card';
    card.className = 'oiikon-sol-msg oiikon-sol-msg-bot';
    card.style.cssText = 'border:1px solid #F97316;border-radius:12px;padding:12px;';
    var label = (LANG === 'en') ? 'Continue on WhatsApp' : 'Continuar por WhatsApp';
    var note = (LANG === 'en')
      ? 'A specialist picks up the same conversation there.'
      : 'Un especialista sigue la misma conversación allí.';
    card.innerHTML =
      '<div style="margin-bottom:8px;">' + escapeHtml(note) + '</div>' +
      '<a href="' + href + '" target="_blank" rel="noopener" style="display:inline-block;background:#16A34A;color:#fff;text-decoration:none;font-weight:600;padding:10px 16px;border-radius:999px;">' + escapeHtml(label) + ' →</a>';
    msgsEl.appendChild(card);
  }

  // ── Email follow-up opt-in card ──────────────────────────
  // Shown ONCE per device, only after Sol has quoted a real product (the
  // reply contains a product link) — that's the "visitor liked a product"
  // signal. The consent checkbox is UNCHECKED by default and the exact
  // consent wording is sent to the server verbatim (legal record). Without
  // the checkbox ticked the server refuses to store the email at all.
  var CONTACT_ENDPOINT = ENDPOINT.replace(/\/api\/chat\/?$/, '/api/web-leads/contact');

  // `force` = the server said Sol emitted [LEAD_CARD] (buying interest without
  // a product link, visitor about to leave…). The once-per-device guard and
  // the consent rules still apply either way.
  function maybeShowEmailCard(replyText, force) {
    try {
      if (localStorage.getItem(EMAIL_CAPTURE_KEY)) return;
    } catch (e) {}
    if (!force && (!replyText || replyText.indexOf('oiikon.com/product/') === -1)) return;
    if (document.getElementById('oiikon-sol-email-card')) return;

    var card = document.createElement('div');
    card.id = 'oiikon-sol-email-card';
    card.className = 'oiikon-sol-msg oiikon-sol-msg-bot';
    card.style.cssText = 'border:1px solid #F97316;border-radius:12px;padding:12px;';
    card.innerHTML =
      '<div style="font-weight:bold;margin-bottom:4px;">' + T.email_title + '</div>' +
      '<div style="font-size:12px;opacity:.85;margin-bottom:8px;">' + T.email_hint + '</div>' +
      '<input type="email" id="oiikon-sol-email-input" placeholder="' + T.email_placeholder + '" ' +
      'style="width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid #d1d5db;border-radius:8px;font-size:13px;margin-bottom:8px;" />' +
      '<label style="display:flex;gap:6px;align-items:flex-start;font-size:11px;line-height:1.4;margin-bottom:8px;cursor:pointer;">' +
      '<input type="checkbox" id="oiikon-sol-email-consent" style="margin-top:2px;" />' +
      '<span>' + T.email_consent + '</span></label>' +
      '<div id="oiikon-sol-email-err" style="display:none;color:#dc2626;font-size:11px;margin-bottom:6px;"></div>' +
      '<button type="button" id="oiikon-sol-email-send" ' +
      'style="background:#F97316;color:#fff;border:none;border-radius:8px;padding:8px 12px;font-size:13px;font-weight:bold;cursor:pointer;width:100%;">' +
      T.email_submit + '</button>' +
      '<button type="button" id="oiikon-sol-email-no" ' +
      'style="background:none;border:none;color:#6b7280;font-size:11px;cursor:pointer;width:100%;margin-top:6px;text-decoration:underline;">' +
      T.email_dismiss + '</button>';
    msgsEl.appendChild(card);
    msgsEl.scrollTop = msgsEl.scrollHeight;

    function showErr(msg) {
      var e = card.querySelector('#oiikon-sol-email-err');
      e.textContent = msg;
      e.style.display = 'block';
    }

    card.querySelector('#oiikon-sol-email-no').addEventListener('click', function () {
      try { localStorage.setItem(EMAIL_CAPTURE_KEY, 'dismissed'); } catch (e) {}
      card.remove();
    });

    card.querySelector('#oiikon-sol-email-send').addEventListener('click', function () {
      var email = (card.querySelector('#oiikon-sol-email-input').value || '').trim();
      var consent = card.querySelector('#oiikon-sol-email-consent').checked;
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { showErr(T.email_invalid); return; }
      if (!consent) { showErr(T.email_consent); return; }
      var btn = card.querySelector('#oiikon-sol-email-send');
      btn.disabled = true;
      fetch(CONTACT_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: sessionId,
          email: email,
          consent: true,
          consentText: T.email_consent,
          language: LANG,
        }),
      })
        .then(function (res) { if (!res.ok) throw new Error('http_' + res.status); return res.json(); })
        .then(function () {
          try { localStorage.setItem(EMAIL_CAPTURE_KEY, 'done'); } catch (e) {}
          card.innerHTML = '<div style="font-weight:bold;">' + T.email_thanks + '</div>';
          setTimeout(function () { card.remove(); }, 4000);
        })
        .catch(function () {
          btn.disabled = false;
          showErr(T.email_error);
        });
    });
  }

  function showTyping() {
    var t = document.createElement('div');
    t.className = 'oiikon-sol-typing';
    t.id = 'oiikon-sol-typing';
    t.innerHTML = '<span></span><span></span><span></span>';
    msgsEl.appendChild(t);
    msgsEl.scrollTop = msgsEl.scrollHeight;
  }

  function hideTyping() {
    var t = document.getElementById('oiikon-sol-typing');
    if (t) t.remove();
  }

  // ── Google Analytics events (owner 2026-12-11: measure the chat) ──
  // Counts only: event name, where the chat was opened from, message number,
  // and which store (U.S. or Tienda Cuba). NEVER the message text or contact
  // data. The site loads gtag ~1.5 s after page load, so events wait in a small
  // queue (max 20, up to 20 s) until it exists; if it never loads they're dropped.
  var GA_QUEUE = [];
  var gaTimer = null;
  function gaSend(name, params) {
    try { window.gtag('event', name, params); } catch (e) {}
  }
  function track(name, params) {
    var p = params || {};
    p.chat_store = PAGE_CONTEXT === 'cuba' ? 'tienda_cuba' : 'us_store';
    if (typeof window.gtag === 'function') { gaSend(name, p); return; }
    if (GA_QUEUE.length < 20) GA_QUEUE.push([name, p]);
    if (gaTimer) return;
    var tries = 0;
    gaTimer = setInterval(function () {
      tries++;
      if (typeof window.gtag === 'function') {
        GA_QUEUE.splice(0).forEach(function (x) { gaSend(x[0], x[1]); });
        clearInterval(gaTimer); gaTimer = null;
      } else if (tries >= 20) {
        GA_QUEUE.length = 0;
        clearInterval(gaTimer); gaTimer = null;
      }
    }, 1000);
  }

  function setOpen(open) {
    bubble.setAttribute('data-open', open ? 'true' : 'false');
    panel.setAttribute('data-open', open ? 'true' : 'false');
    try { sessionStorage.setItem(OPEN_KEY, open ? '1' : '0'); } catch (e) {}
    if (open) {
      renderHistory();
      setTimeout(function () { inputEl.focus(); }, 100);
    }
  }

  bubble.addEventListener('click', function () { setOpen(true); track('sol_chat_open', { open_source: 'bubble' }); });
  closeBtn.addEventListener('click', function () { setOpen(false); });

  // GA: a click on any link inside the chat (product links, Tienda Cuba FAQ,
  // the WhatsApp hand-off button). Host + path only — never the query string
  // (wa.me links carry the visitor's message text in ?text=).
  msgsEl.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a') : null;
    if (!a || !msgsEl.contains(a) || !a.href) return;
    var path = '';
    try {
      var u = new URL(a.href);
      path = (u.hostname + u.pathname).slice(0, 120);
    } catch (err) { return; }
    track('sol_chat_link_click', { link_path: path });
  });

  formEl.addEventListener('submit', function (e) {
    e.preventDefault();
    var text = inputEl.value.trim();
    if (!text) return;
    if (sendBtn.disabled) return;

    history.push({ role: 'user', text: text, images: [] });
    var userMsgCount = history.filter(function (m) { return m.role === 'user'; }).length;
    track('sol_chat_message', { message_number: userMsgCount, first_message: userMsgCount === 1 });
    saveHistory(history);
    msgsEl.appendChild(renderMessage({ role: 'user', text: text }));
    msgsEl.scrollTop = msgsEl.scrollHeight;

    inputEl.value = '';
    sendBtn.disabled = true;
    showTyping();

    // Retry transient failures before showing the scary "couldn't send" fallback.
    // The web Sol endpoint is slow on a cold start + heavy first request
    // (conversation create + intent-classify + Sol generation ≈ 9s), so the FIRST
    // message of a session is the most failure-prone — a single blip (cold-start
    // 5xx, network hiccup, momentary LLM rate-limit) shouldn't surface an error.
    // Up to 3 attempts with progressive backoff; only fall back after the 3rd. The
    // typing indicator stays up the whole time, so it reads as "still working".
    var MAX_SEND_ATTEMPTS = 3;
    var RETRY_BACKOFF_MS = [2000, 4000]; // wait before retry 1, then retry 2
    function attemptSend(attempt) {
      return fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: sessionId,
          message: text,
          // Visitor's page/browser language so Sol can reply in it even when it's
          // not es/en/fr/ht (Portuguese, etc.) and the message is ambiguous.
          browserLang: (document.documentElement.lang || navigator.language || ''),
          // Page the visitor is on (only 'cuba' today): the Tienda Cuba pages
          // tell the server to answer with the Tienda Cuba facts.
          pageContext: PAGE_CONTEXT || undefined,
        }),
      })
        .then(function (res) {
          if (!res.ok) throw new Error('http_' + res.status);
          return res.json();
        })
        .catch(function (err) {
          if (attempt < MAX_SEND_ATTEMPTS - 1) {
            var wait = RETRY_BACKOFF_MS[attempt] || 4000;
            console.warn('[oiikon-sol] retry ' + (attempt + 1) + ' after', err && err.message);
            return new Promise(function (resolve) { setTimeout(resolve, wait); })
              .then(function () { return attemptSend(attempt + 1); });
          }
          throw err;
        });
    }

    attemptSend(0)
      .then(function (data) {
        hideTyping();
        sendBtn.disabled = false;
        var reply = (data && data.reply) || T.fallback_error;
        var images = (data && data.images) || [];
        history.push({ role: 'assistant', text: reply, images: images });
        saveHistory(history);
        msgsEl.appendChild(renderMessage({ role: 'assistant', text: reply, images: images }));
        if (data && data.handoff) showWhatsAppHandoff(text);
        msgsEl.scrollTop = msgsEl.scrollHeight;
        maybeShowEmailCard(reply, !!(data && data.showLeadCard));
      })
      .catch(function (err) {
        hideTyping();
        sendBtn.disabled = false;
        var fallback = T.fallback_network;
        history.push({ role: 'assistant', text: fallback, images: [] });
        saveHistory(history);
        msgsEl.appendChild(renderMessage({ role: 'assistant', text: fallback }));
        msgsEl.scrollTop = msgsEl.scrollHeight;
        console.warn('[oiikon-sol]', err);
      });
  });

  // Restore open state across page navigations within session
  try {
    if (sessionStorage.getItem(OPEN_KEY) === '1') setOpen(true);
  } catch (e) {}

  // ── Teaser show / dismiss logic ──────────────────────────
  // Skip the teaser entirely when:
  //   • the chat is already open (panel data-open=true)
  //   • the user has dismissed it before AND less than the cooldown has passed
  //   • the user has already exchanged a real message (history > 1 entries
  //     means they got past the canned greeting — they know we exist)
  function shouldShowTeaser() {
    if (panel.getAttribute('data-open') === 'true') return false;
    if (history.length > 1) return false;
    try {
      if (localStorage.getItem(TEASER_DISMISSED_KEY) === '1') return false;
      var lastShown = parseInt(localStorage.getItem(TEASER_LAST_SHOWN_KEY) || '0', 10);
      if (lastShown && Date.now() - lastShown < TEASER_REPEAT_COOLDOWN_MS) return false;
    } catch (e) {}
    return true;
  }

  var teaserHideTimer = null;

  function showTeaser() {
    if (!shouldShowTeaser()) return;
    var copy = pickTeaserCopy();
    var textEl = teaser.querySelector('#oiikon-sol-teaser-text');
    if (textEl) textEl.textContent = copy;
    teaser.setAttribute('data-visible', 'true');
    track('sol_teaser_shown', {});
    try { localStorage.setItem(TEASER_LAST_SHOWN_KEY, String(Date.now())); } catch (e) {}
    // Auto-hide if the visitor doesn't engage — but DON'T mark as dismissed
    // (we'll try again on the next page after the cooldown).
    if (teaserHideTimer) clearTimeout(teaserHideTimer);
    teaserHideTimer = setTimeout(function () {
      teaser.setAttribute('data-visible', 'false');
    }, TEASER_AUTO_HIDE_MS);
  }

  function hideTeaser(dismissedByUser) {
    teaser.setAttribute('data-visible', 'false');
    if (teaserHideTimer) { clearTimeout(teaserHideTimer); teaserHideTimer = null; }
    if (dismissedByUser) {
      try { localStorage.setItem(TEASER_DISMISSED_KEY, '1'); } catch (e) {}
    }
  }

  // Clicking the teaser body opens the chat (warm intent — most-likely path
  // to conversion). Clicking the × dismisses it permanently for this device.
  teaser.addEventListener('click', function (e) {
    if (e.target && e.target.id === 'oiikon-sol-teaser-close') {
      hideTeaser(true);
      return;
    }
    hideTeaser(false);
    setOpen(true);
    track('sol_chat_open', { open_source: 'teaser' });
  });
  teaser.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      hideTeaser(false);
      setOpen(true);
      track('sol_chat_open', { open_source: 'teaser' });
    }
  });

  // Schedule the teaser. Product pages get a faster appearance because
  // visitors landing there have already shown intent.
  var teaserDelay = isProductPage() ? TEASER_DELAY_MS_PRODUCT : TEASER_DELAY_MS_GENERIC;
  if (SHOW_TEASER) setTimeout(showTeaser, teaserDelay);

  // ── Open from the page ───────────────────────────────────
  // window.OiikonSol.open() and any element with data-sol-open (e.g. the
  // "Pregúntanos en el chat" buttons on the Tienda Cuba pages).
  function openFromPage() {
    hideTeaser(false);
    setOpen(true);
    track('sol_chat_open', { open_source: 'page_button' });
  }
  window.OiikonSol = window.OiikonSol || {};
  window.OiikonSol.open = openFromPage;
  document.addEventListener('click', function (e) {
    var el = e.target && e.target.closest ? e.target.closest('[data-sol-open]') : null;
    if (!el) return;
    e.preventDefault();
    openFromPage();
  });
})();
