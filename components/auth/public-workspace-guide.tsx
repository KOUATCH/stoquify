import { ArrowUpRight, BookOpen, Layers3 } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { localizePath } from "@/i18n/routing";
import type { Locale } from "@/types/bilingual";
import { publicAuthCopy } from "./public-auth-copy";

export function PublicWorkspaceGuide({ locale, variant }: { locale: Locale; variant: "login" | "register" }) {
  const copy = publicAuthCopy[locale].workspaceGuide;
  const image = variant === "login"
    ? {
        file: "shawarma-platter",
        alt: { en: "Sliced shawarma wraps with fries and two dipping sauces", fr: "Wraps de shawarma coupés, accompagnés de frites et de deux sauces" },
      }
    : {
        file: "bakery-storefront",
        alt: {
          en: "A customer at the Delicious Bakes bakery counter, with Nkambe on the wall sign",
          fr: "Une cliente au comptoir de Delicious Bakes, avec l’inscription Nkambe sur le panneau mural",
        },
      };
  const imagePath = `/landing/cinematic/delicious-bakes-masterplan/${image.file}`;

  return (
    <aside
      data-auth-workspace-guide
      aria-labelledby="auth-workspace-title"
      className="flex min-w-0 flex-col rounded-xl border border-[#9fb4bb]/25 bg-[var(--auth-surface)] p-5 shadow-[0_28px_80px_rgba(24,38,45,0.20)] backdrop-blur-2xl dark:border-white/10 dark:bg-[#142129]/90 dark:shadow-[0_28px_80px_rgba(5,12,16,0.46)] sm:p-7"
    >
      <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.12em] text-[var(--auth-brand-action)] dark:text-[var(--auth-brand-ink)]">
        <Layers3 className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span>{copy.eyebrow}</span>
      </div>
      <h2 id="auth-workspace-title" className="mt-2 text-balance text-2xl font-semibold leading-tight tracking-tight sm:text-3xl">
        {variant === "login" ? copy.loginTitle : copy.registerTitle}
      </h2>
      <p className="mt-2 max-w-prose text-sm leading-6 text-[var(--auth-text-muted)]">{copy.introduction}</p>

      <figure className="mt-5 overflow-hidden rounded-xl border border-[#9fb4bb]/25 bg-[var(--auth-surface-raised)] dark:border-white/10">
        <picture>
          <source
            srcSet={`${imagePath}-360.webp 360w, ${imagePath}-720.webp 720w, ${imagePath}-1440.webp 1440w`}
            sizes="(min-width: 1280px) 538px, (min-width: 1024px) calc((100vw - 13rem) / 2), (min-width: 640px) 566px, calc(100vw - 76px)"
          />
          <Image
            unoptimized
            className="block h-auto w-full"
            src={`${imagePath}-1440.webp`}
            width={1440}
            height={960}
            loading="lazy"
            decoding="async"
            alt={image.alt[locale]}
          />
        </picture>
        <figcaption className="border-t border-[#9fb4bb]/25 px-3 py-2 text-xs leading-5 text-[var(--auth-text-soft)] dark:border-white/10">
          {locale === "fr" ? "Illustration tirée du plan directeur de Delicious Bakes" : "Illustration from the Delicious Bakes masterplan"}
        </figcaption>
      </figure>

      <div className="mt-5">
        <h3 className="text-xs font-semibold uppercase tracking-[0.08em] text-[var(--auth-text-soft)]">{copy.journeyLabel}</h3>
        <ol className="mt-3 grid gap-3 sm:grid-cols-3">
          {copy.steps.map((step) => (
            <li key={step.title} className="min-w-0 rounded-lg border border-[#9fb4bb]/25 bg-[var(--auth-surface-raised)] p-3 dark:border-white/10">
              <p className="text-sm font-semibold leading-5">{step.title}</p>
              <p className="mt-1 text-xs font-medium leading-4 text-[var(--auth-text-soft)]">{step.role}</p>
              <p className="mt-2 text-xs leading-5 text-[var(--auth-text-muted)]">{step.body}</p>
            </li>
          ))}
        </ol>
      </div>

      <div className="mt-auto pt-5">
        <p className="border-t border-[#9fb4bb]/25 pt-3 text-xs leading-5 text-[var(--auth-text-muted)] dark:border-white/10">{copy.more}</p>
        <Link
          href={localizePath("/workflows", locale)}
          className="inline-flex min-h-11 items-center gap-2 rounded-lg py-2 text-sm font-semibold text-[var(--auth-brand-action)] underline underline-offset-4 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--auth-brand)] focus-visible:ring-offset-4 focus-visible:ring-offset-[var(--auth-surface)] dark:text-[var(--auth-brand-ink)]"
        >
          <BookOpen className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{copy.link}</span>
          <ArrowUpRight className="h-4 w-4 shrink-0" aria-hidden="true" />
        </Link>
        <p className="text-xs leading-5 text-[var(--auth-text-soft)]">{copy.availability}</p>
      </div>
    </aside>
  );
}
