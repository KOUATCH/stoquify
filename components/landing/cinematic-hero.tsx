"use client"

import { useEffect, useRef, type MouseEvent } from "react"
import { useLocale } from "next-intl"
import { Link } from "@/i18n/navigation"
import { useCinematicMotionOff, useCinematicSignedIn } from "./cinematic-shell"
import "./cinematic-hero.css"

function clampProgress(value: number) {
  return Math.max(0, Math.min(1, value))
}

function smoothStep(value: number) {
  const progress = clampProgress(value)
  return progress * progress * (3 - 2 * progress)
}

export function CinematicHero() {
  const locale = useLocale()
  const t = (en: string, fr: string) => (locale === "fr" ? fr : en)
  const motionOff = useCinematicMotionOff()
  const signedIn = useCinematicSignedIn()
  const sectionRef = useRef<HTMLElement>(null)
  const stickyRef = useRef<HTMLDivElement>(null)
  const imageRef = useRef<HTMLImageElement>(null)
  const copyRef = useRef<HTMLDivElement>(null)
  const zoomRef = useRef<HTMLDivElement>(null)
  const noteRef = useRef<HTMLDivElement>(null)
  const cueRef = useRef<HTMLAnchorElement>(null)
  const showcaseScrollOrigin = useRef<number | null>(null)

  useEffect(() => {
    const section = sectionRef.current
    const sticky = stickyRef.current
    const image = imageRef.current
    const copy = copyRef.current
    const zoom = zoomRef.current
    const note = noteRef.current
    const cue = cueRef.current
    if (!section || !sticky || !image || !copy || !zoom || !note || !cue) return
    const mobile = window.matchMedia(
      "(max-width: 760px), (max-height: 500px) and (pointer: coarse)",
    )
    let frame = 0
    let restoreFrame = 0
    let failed = image.complete && image.naturalWidth === 0
    let lastScrollDistance = -1
    const readGeometry = () => {
      const width = image.clientWidth
      const height = image.clientHeight
      if (!width || !height) return null
      const imageStyle = getComputedStyle(image)
      const position = imageStyle.objectPosition.split(" ")
      const origin = imageStyle.transformOrigin.split(" ")
      const positionX =
        Number.parseFloat(position[0]) / 100 || (mobile.matches ? 0.7 : 0.5)
      const positionY = Number.parseFloat(position[1]) / 100 || 0.5
      const viewport = window.innerHeight
      const sectionHeight = section.offsetHeight
      const cover = Math.max(width / 1672, height / 941)
      return {
        width, height, viewport, cover,
        left: image.offsetLeft,
        top: image.offsetTop,
        originX: Number.parseFloat(origin[0]) || width * 0.55,
        originY: Number.parseFloat(origin[1]) || height * 0.7,
        // The screen coordinates are in the uncropped 1672 × 941 photograph.
        screenX: (width - 1672 * cover) * positionX + 928 * cover,
        screenY: (height - 941 * cover) * positionY + 594 * cover,
        pinDistance: Math.max(1, sectionHeight - sticky.offsetHeight),
        // Start fading as the workflow heading scrolls into view.
        exitStart: sectionHeight - viewport + 20,
        exitLength: Math.max(1, viewport * 0.52),
      }
    }
    let geometry: ReturnType<typeof readGeometry> = null
    let needsMeasure = true

    const update = () => {
      frame = 0
      if (needsMeasure) {
        geometry = readGeometry()
        lastScrollDistance = -1
        needsMeasure = false
      }
      if (!geometry) return
      const {
        width, height, viewport, left, top, cover, originX, originY,
        screenX, screenY, pinDistance, exitStart, exitLength,
      } = geometry
      const staticScene = motionOff || mobile.matches || failed
      const scrollDistance = staticScene ? 0 : Math.min(
        Math.max(0, -section.getBoundingClientRect().top),
        Math.max(pinDistance, exitStart + exitLength),
      )
      if (scrollDistance === lastScrollDistance) return
      lastScrollDistance = scrollDistance

      const progress = clampProgress(scrollDistance / pinDistance)
      const exit = staticScene ? 0 : smoothStep((scrollDistance - exitStart) / exitLength)
      // Ease into the page's upward motion as the sticky panel releases.
      const releaseLength = Math.min(56, pinDistance * 0.2)
      const release = clampProgress(1 - (pinDistance - scrollDistance) / releaseLength)
      const lift = releaseLength * release * release / 2 + exit * 12
      const fade = 1 - smoothStep(progress * 3.6)
      const imageScale = 1 + progress * 0.24
      const anchoredX = left + originX + (screenX - originX) * imageScale
      const anchoredY = top + originY + (screenY - originY - progress * 0.02 * height) * imageScale
      const phase = clampProgress((progress - 0.08) / 0.86)
      const ease = smoothStep(phase)
      // Recenter as the photograph fades so the larger screen stays in view.
      const recenter = smoothStep((phase - 0.25) / 0.75)
      const startScale = (426 * cover * imageScale) / 1000
      const endScale = Math.min(
        (width * 0.94) / 1000,
        Math.max(0.2, (Math.min(height, viewport) - 130) / 520),
        1.6,
      )
      const centerX = anchoredX + (width / 2 - anchoredX) * recenter
      const centerY = anchoredY + ((Math.min(height, viewport) + 70) / 2 - anchoredY) * recenter - lift
      const scale = (startScale + (endScale - startScale) * ease) * (1 - exit * 0.035)

      // Invisible CTAs must also leave keyboard navigation.
      copy.inert = fade < 0.05
      cue.inert = fade < 0.05
      copy.style.opacity = String(fade)
      copy.style.transform = `translateY(${-progress * 70}px)`
      note.style.opacity = String(fade)
      cue.style.opacity = String(fade)
      zoom.style.opacity = String(1 - exit)
      zoom.style.visibility = "visible"
      zoom.style.transform = `translate(${centerX}px, ${centerY}px) translate(-50%, -50%) scale(${scale})`
      zoom.setAttribute("data-positioned", "")
      zoom.style.borderRadius = 3 + ease * 9 + "px"
      image.style.opacity = String(1 - smoothStep(phase / 0.65))
      image.style.transform = `scale(${imageScale}) translateY(${-progress * 2}%)`
    }
    const queue = () => {
      if (!frame) frame = requestAnimationFrame(update)
    }
    const onScroll = () => {
      if (!motionOff && !mobile.matches && !failed) queue()
    }
    const onResize = () => {
      needsMeasure = true
      queue()
    }
    const refresh = () => {
      cancelAnimationFrame(frame)
      needsMeasure = true
      update()
    }
    const loaded = () => {
      failed = false
      section.classList.remove("media-fallback")
      refresh()
    }
    const error = () => {
      failed = true
      section.classList.add("media-fallback")
      refresh()
    }
    const finishShowcaseScroll = () => {
      showcaseScrollOrigin.current = null
    }
    const cancelShowcaseScroll = () => {
      const origin = showcaseScrollOrigin.current
      if (origin === null || window.location.hash === "#showcase") return
      // Back can change the hash while the browser is still scrolling to it.
      finishShowcaseScroll()
      window.scrollTo({ top: origin, behavior: "instant" })
      // Restore again after the browser commits any pending scroll delta.
      cancelAnimationFrame(restoreFrame)
      restoreFrame = requestAnimationFrame(() => {
        if (window.location.hash !== "#showcase") {
          window.scrollTo({ top: origin, behavior: "instant" })
        }
      })
    }
    image.addEventListener("load", loaded)
    image.addEventListener("error", error)
    mobile.addEventListener("change", onResize)
    window.addEventListener("scroll", onScroll, { passive: true })
    window.addEventListener("resize", onResize)
    window.addEventListener("popstate", cancelShowcaseScroll)
    document.addEventListener("scrollend", finishShowcaseScroll)
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(onResize) : null
    observer?.observe(image)
    observer?.observe(section)
    section.classList.toggle("media-fallback", failed)
    update()
    return () => {
      cancelAnimationFrame(frame)
      cancelAnimationFrame(restoreFrame)
      observer?.disconnect()
      image.removeEventListener("load", loaded)
      image.removeEventListener("error", error)
      mobile.removeEventListener("change", onResize)
      window.removeEventListener("scroll", onScroll)
      window.removeEventListener("resize", onResize)
      window.removeEventListener("popstate", cancelShowcaseScroll)
      document.removeEventListener("scrollend", finishShowcaseScroll)
    }
  }, [motionOff])

  const scrollToShowcase = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0 ||
      event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    const hash = event.currentTarget.hash
    const target = document.getElementById(hash.slice(1))
    if (!target) return

    event.preventDefault()
    if (window.location.hash !== hash) {
      if (!motionOff) showcaseScrollOrigin.current = window.scrollY
      window.history.pushState(window.history.state, "", hash)
    }
    target.scrollIntoView({ block: "start", behavior: motionOff ? "instant" : "smooth" })
    target.closest("section")?.focus({ preventScroll: true })
  }

  return (
    <section
      className="cinema hero-sme hero-aio hero-workflow"
      id="overview"
      ref={sectionRef}
      aria-label={t("Introduction", "Présentation")}
    >
      <span id="top" className="anchor" />
      <div className="hero-sticky" ref={stickyRef}>
        {/* Pre-sized original artwork keeps the full-bleed scene stable while loading. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          className="hero-image"
          ref={imageRef}
          src="/landing/cinematic/sme-bakery-aio.webp"
          srcSet="/landing/cinematic/sme-bakery-aio-640.webp 640w, /landing/cinematic/sme-bakery-aio-960.webp 960w, /landing/cinematic/sme-bakery-aio.webp 1672w"
          sizes="100vw"
          alt=""
          width={1672}
          height={941}
          fetchPriority="high"
        />
        <div className="hero-shade" />
        <div className="public-contour-art" aria-hidden="true" />
        <div className="hero-copy" ref={copyRef}>
          <p className="hero-eyebrow">
            {t(
              "RETAIL & DISTRIBUTION · OHADA",
              "COMMERCE ET DISTRIBUTION · ZONE OHADA",
            )}
          </p>
          <h1>
            {t("Run your shop.", "Pilotez votre commerce.")}{" "}
            <span>{t("Follow every transaction.", "Suivez chaque opération.")}</span>
          </h1>
          <p className="hero-intro">
            {t(
              "Connect sales, stock and supplier bills in one workspace, with a clear record for your team and accounting firm.",
              "Reliez ventes, stocks et factures fournisseurs dans un même espace, avec des justificatifs pour votre équipe et votre cabinet comptable.",
            )}
          </p>
          <div className="hero-actions">
            <Link className="button primary" href={signedIn ? "/dashboard" : "/contact"}>
              {signedIn ? t("Open workspace", "Ouvrir l’espace") : t("Plan your workspace", "Préparer votre projet")}
              <span aria-hidden="true">↗︎</span>
            </Link>
            <a className="button glass" href="#showcase" onClick={scrollToShowcase}>
              {t("Explore a sample workflow", "Explorer un exemple de parcours")}
              <span aria-hidden="true">↓</span>
            </a>
          </div>
        </div>
        <div className="hero-note" ref={noteRef}>
          {t(
            "Bakery workspace shown with sample data.",
            "Espace de gestion d’une boulangerie avec des données d’exemple.",
          )}
        </div>
        <div
          className="zoom-preview"
          ref={zoomRef}
          aria-hidden="true"
          data-visual-classification="sample"
        >
          {/* Captured from the production dashboard components with fictional records. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            className="hero-dashboard-capture"
            src={`/landing/cinematic/stoquify-dashboard-${locale === "fr" ? "fr" : "en"}.webp`}
            srcSet={[480, 1000, 1600, 2400].map(width => `/landing/cinematic/stoquify-dashboard-${locale === "fr" ? "fr" : "en"}${width === 2400 ? "" : `-${width}`}.webp ${width}w`).join(", ")}
            sizes="(max-width: 534px) 136px, (max-width: 760px) 25.5vw, (max-height: 500px) and (pointer: coarse) 25.5vw, (max-width: 1100px) 94vw, 1000px"
            alt=""
            width={2400}
            height={1248}
            fetchPriority="high"
            decoding="async"
            draggable={false}
          />
          <span className="hero-dashboard-disclosure">
            {t("Actual dashboard · Sample data", "Tableau de bord réel · Données d’exemple")}
          </span>
        </div>
        <a
          className="scroll-cue"
          href="#showcase"
          onClick={scrollToShowcase}
          ref={cueRef}
          aria-label={t("Explore the product", "Découvrir le produit")}
        >
          ↓
        </a>
      </div>
    </section>
  )
}
