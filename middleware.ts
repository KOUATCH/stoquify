import {
  getLocaleFromPathname,
  localizePath,
  LOCALE_COOKIE,
  pickLocale,
  stripLocale,
} from "@/i18n/routing";
import { NextRequest, NextResponse } from "next/server";
import { DASHBOARD_REQUEST_PATH_HEADER } from "@/lib/security/dashboard-session-recovery";
import { TrafficLimiter, trafficIdentity } from "@/lib/security/traffic-limiter";
import { cspPilot, CSP_NONCE_HEADER, reportOnlyBaseline } from "@/lib/security/csp-pilot";
import { decodeLegacyPath, isPrivateUploadOptimizerTarget, legacyUploadDestination } from "@/lib/media/legacy-upload-routing";
import { normalizeTrustedOrigin } from "@/lib/security/trusted-origins";

const scriptSrc =
  process.env.NODE_ENV === "production"
    ? "script-src 'self' 'unsafe-inline'"
    : "script-src 'self' 'unsafe-inline' 'unsafe-eval'"

const securityHeaders = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "X-XSS-Protection": "0",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "geolocation=(), microphone=(), camera=()",
  "Strict-Transport-Security":
    process.env.NODE_ENV === "production"
      ? "max-age=31536000; includeSubDomains"
      : "",
  "Content-Security-Policy": `
    default-src 'self';
    ${scriptSrc};
    style-src 'self' 'unsafe-inline' https://fonts.googleapis.com;
    font-src 'self' https://fonts.gstatic.com;
    img-src 'self' data: https: blob:;
    connect-src 'self' https: wss:;
    object-src 'none';
    frame-ancestors 'none';
    base-uri 'self';
    form-action 'self';
  `
    .replace(/\s+/g, " ")
    .trim(),
}

function applySecurityHeaders(response: NextResponse, pathname = ""): NextResponse {
  Object.entries(securityHeaders).forEach(([key, value]) => {
    if (value) response.headers.set(key, value)
  })
  // Signed statement, supplier and receipt URLs carry bearer evidence. Preserve the private route
  // policy through middleware responses, including rate-limit denials.
  if (/^\/(?:api\/)?quote-response(?:\/|$)/.test(pathname)) {
    response.headers.set("Referrer-Policy", "no-referrer")
    response.headers.set("Cache-Control", "private, no-store, max-age=0")
    response.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive")
  }
  const posPrintReceipt = /^\/(?:en|fr)\/pos-receipt(?:\/|$)/.test(pathname)
  if (posPrintReceipt || /^\/(?:customer-statement|digital-receipt|api\/receipts|api\/customer-statements|api\/supplier-po-envelopes)(?:\/|$)/.test(pathname) || /^\/(?:en|fr)\/supplier-purchase-order(?:\/|$)/.test(pathname)) {
    response.headers.set("Referrer-Policy", "no-referrer")
    response.headers.set("Cache-Control", "private, no-store, max-age=0")
  }
  if (posPrintReceipt || /^\/(?:digital-receipt|api\/receipts)(?:\/|$)/.test(pathname)) {
    response.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive")
  }
  return response
}

const trafficLimiter = new TrafficLimiter()

function getLocaleRequestHeaders(req: NextRequest, locale: string): Headers {
  const headers = new Headers(req.headers)
  // Never let a caller choose the renderer's nonce or CSP.
  headers.delete(CSP_NONCE_HEADER)
  headers.delete("content-security-policy")
  headers.delete("content-security-policy-report-only")
  headers.set("X-NEXT-INTL-LOCALE", locale)
  // Overwrite incoming values: server layouts need the actual requested page
  // when an existing session cookie turns out to be expired or revoked.
  headers.delete(DASHBOARD_REQUEST_PATH_HEADER)
  if (/^\/(?:en|fr)\/dashboard(?:\/|$)/.test(req.nextUrl.pathname)) {
    headers.set(DASHBOARD_REQUEST_PATH_HEADER, req.nextUrl.pathname + req.nextUrl.search)
  }
  return headers
}

function nextWithLocale(req: NextRequest, locale: string): NextResponse {
  const headers = getLocaleRequestHeaders(req, locale)
  const pilot = cspPilot(req.nextUrl.pathname, process.env.STOQUIFY_CSP_MODE, process.env.NODE_ENV === "production")
  if (pilot) {
    headers.set(CSP_NONCE_HEADER, pilot.nonce)
    // Next reads the request CSP to nonce framework scripts, including in
    // report-only mode. The browser receives the chosen response policy below.
    headers.set("content-security-policy", pilot.policy)
  }
  const response = NextResponse.next({
    request: { headers },
  })
  // Rewriting an unchanged cookie also revalidates Server Action responses,
  // replacing protected snapshots and discarding forms during ordinary reads.
  if (req.cookies.get(LOCALE_COOKIE)?.value !== locale) {
    response.cookies.set(LOCALE_COOKIE, locale, {
      maxAge: 60 * 60 * 24 * 365,
      path: "/",
    })
  }
  applySecurityHeaders(response, req.nextUrl.pathname)
  if (pilot) {
    if (pilot.header === "Content-Security-Policy-Report-Only") {
      response.headers.set("Content-Security-Policy", reportOnlyBaseline(securityHeaders["Content-Security-Policy"], pilot.nonce))
    }
    response.headers.set(pilot.header, pilot.policy)
    response.headers.set("Cache-Control", "private, no-store, max-age=0")
  }
  return response
}

function redirectWithLocaleCookie(
  req: NextRequest,
  href: string,
  locale: string
): NextResponse {
  // Next can expose an internal server address behind a reverse proxy. Use
  // configured origins for public redirects, never a caller's forwarded host.
  const origin = normalizeTrustedOrigin(process.env.NEXTAUTH_URL)
    ?? normalizeTrustedOrigin(process.env.NEXT_PUBLIC_BASE_URL)
    ?? normalizeTrustedOrigin(process.env.NEXT_PUBLIC_APP_URL)
  const response = NextResponse.redirect(new URL(href, origin ?? req.url))
  response.cookies.set(LOCALE_COOKIE, locale, {
    maxAge: 60 * 60 * 24 * 365,
    path: "/",
  })
  return applySecurityHeaders(response, req.nextUrl.pathname)
}

// Optimistic routing only; server authorization validates the session. HTTPS uses the secure prefix.
function isAuthenticated(req: NextRequest): boolean {
  return !!(req.cookies.get("__Secure-better-auth.session_token")?.value || req.cookies.get("better-auth.session_token")?.value)
}

export default function middleware(req: NextRequest) {
  const { pathname, search } = req.nextUrl
  // Run before static skips and the optimizer's URL-keyed cache. Never optimize
  // private legacy assets: the internal fetch does not carry the user's session.
  const decodedPath = decodeLegacyPath(pathname)
  if (decodedPath?.toLowerCase() === "/_next/image" &&
      isPrivateUploadOptimizerTarget(req.nextUrl.searchParams.get("url"), req.nextUrl.origin)) {
    return new NextResponse("Private image optimization is unavailable", {
      status: 400,
      headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
    })
  }
  const legacyDestination = legacyUploadDestination(pathname)
  if (legacyDestination) {
    const destination = req.nextUrl.clone()
    destination.pathname = legacyDestination
    const response = NextResponse.rewrite(destination)
    response.headers.set("Cache-Control", "private, no-store")
    return applySecurityHeaders(response, pathname)
  }
  const pathLocale = getLocaleFromPathname(pathname)
  const locale = pathLocale ?? pickLocale(req.cookies.get(LOCALE_COOKIE)?.value)
  const path = stripLocale(pathname)
  const authenticated = isAuthenticated(req)

  const isAuthRoute =
    path.startsWith("/login") ||
    path.startsWith("/register") ||
    path.startsWith("/forgot-password") ||
    path.startsWith("/reset-password") ||
    path.startsWith("/verify")
  const isDashboardRoute = path.startsWith("/dashboard")
  const isHomeRoute = path === "/" || path === ""

  // Skip middleware for static files and assets
  if (
    pathname.startsWith("/_next/") ||
    pathname.startsWith("/images/") ||
    pathname.startsWith("/icons/") ||
    pathname.startsWith("/favicon") ||
    pathname.startsWith("/api/auth/") ||
    (pathname.includes(".") && !pathname.includes("/api/"))
  ) {
    return nextWithLocale(req, locale)
  }

  if (!pathLocale && (isHomeRoute || isAuthRoute || isDashboardRoute)) {
    return redirectWithLocaleCookie(
      req,
      localizePath(`${path}${search}`, locale),
      locale
    )
  }

  const traffic = !isAuthRoute ? trafficLimiter.check(trafficIdentity(req.headers, process.env.STOQUIFY_TRAFFIC_IP_HEADER)) : null
  if (traffic && !traffic.allowed) {
    const response = new NextResponse(
      JSON.stringify({ error: "Too many requests" }),
      { status: 429, headers: { "content-type": "application/json", "Retry-After": String(traffic.retryAfter), "Cache-Control": "private, no-store" } }
    )
    return applySecurityHeaders(response, pathname)
  }

  if (isHomeRoute) {
    return nextWithLocale(req, locale)
  }

  if (isAuthRoute) {
    return nextWithLocale(req, locale)
  }

  if (isDashboardRoute) {
    if (!authenticated) {
      const loginUrl = new URL(`/${locale}/login`, req.url)
      loginUrl.searchParams.set("callbackUrl", pathname + search)
      return redirectWithLocaleCookie(
        req,
        loginUrl.pathname + loginUrl.search,
        locale
      )
    }
    return nextWithLocale(req, locale)
  }

  const response = nextWithLocale(req, locale)

  if (pathname.startsWith("/api")) {
    const origin = req.headers.get("origin")
    if (origin === req.nextUrl.origin) {
      response.headers.set("Access-Control-Allow-Origin", origin)
      response.headers.set(
        "Access-Control-Allow-Methods",
        "GET, POST, PUT, DELETE, OPTIONS"
      )
      response.headers.set(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization"
      )
      response.headers.set("Access-Control-Allow-Credentials", "true")
      response.headers.set("Vary", "Origin")
    }
  }

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: response.headers })
  }

  return response
}

export const config = {
  matcher: [
    "/((?!_next/static|favicon.ico|public/).*)",
  ],
}
