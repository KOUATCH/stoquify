// This anonymous shell has no dashboard layout, analytics, user data or server-visible invitation.
export function GET() {
  return new Response(`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Stoquify · Quotation / Devis</title>
<script src="/quote-response.js"></script>
<link rel="stylesheet" href="/quote-response.css">
</head><body>
<main>
<header><strong>Stoquify</strong><button id="language" type="button">Français</button></header>
<section id="content" aria-live="polite"></section>
<noscript>Enable JavaScript to verify your invitation. Activez JavaScript pour vérifier votre invitation.</noscript>
</main>
</body></html>`, { headers: {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow, noarchive", "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  } })
}
