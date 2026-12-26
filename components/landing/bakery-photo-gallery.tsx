"use client"

import Image from "next/image"
import { useLocale } from "next-intl"

import "./bakery-photo-gallery.css"

const photos = {
  hero: {
    file: "shawarma-kitchen",
    alt: ["Delicious Bakes concept illustration of cooks preparing shawarma behind a counter with flatbreads, vegetables and sauces", "Illustration du projet Delicious Bakes montrant des cuisiniers qui préparent du shawarma derrière un comptoir garni de pains plats, de légumes et de sauces"],
  },
  pastries: {
    file: "02-pastries-and-doughnuts",
    alt: ["Croissants and glazed doughnuts in a Delicious Bakes box beside a bowl of sugared dough balls", "Croissants et donuts glacés dans une boîte Delicious Bakes, près d’un bol de beignets sucrés"],
  },
  cakes: {
    file: "03-cakes",
    alt: ["Chocolate cake, vanilla berry cake and a slice of red velvet on the Delicious Bakes finishing counter", "Gâteau au chocolat, gâteau vanille et fruits rouges et part de red velvet sur le comptoir Delicious Bakes"],
  },
  frozen: {
    file: "04-ice-cream-and-gelato",
    alt: ["Scoops, pistachio gelato and a chocolate-coated ice cream bar in front of the Delicious Bakes display", "Boules de glace, gelato à la pistache et bâtonnet enrobé de chocolat devant la vitrine Delicious Bakes"],
  },
  bread: {
    file: "05-bread",
    alt: ["Baguette, Kumba bread, sliced sandwich bread and burger buns beside a Delicious Bakes bag", "Baguette, pain Kumba, pain de mie tranché et pains à burger près d’un sac Delicious Bakes"],
  },
  savory: {
    file: "06-savory-counter",
    alt: ["Shawarma, samosas and a hamburger in a Delicious Bakes takeaway box", "Shawarma, samoussas et hamburger dans une boîte à emporter Delicious Bakes"],
  },
} as const

const selections = {
  landing: ["hero", "pastries", "bread"],
  workflow: ["pastries", "cakes", "frozen", "bread", "savory"],
} as const

export function BakeryPhotoGallery({ placement }: { placement: keyof typeof selections }) {
  const fr = useLocale() === "fr"

  return (
    <figure className={`bakery-gallery bakery-gallery--${placement}`}>
      <div className="bakery-gallery-grid">
        {selections[placement].map((key) => {
          const { file, alt } = photos[key]
          const wide = key === "hero"
          const path = wide
            ? `/landing/cinematic/delicious-bakes-masterplan/${file}`
            : `/landing/cinematic/delicious-bakes-editorial/${file}`
          const sizes = placement === "workflow"
            ? "(max-width: 639px) 30vw, (max-width: 1000px) 18vw, 130px"
            : wide
              ? "(max-width: 639px) calc(100vw - 3.5rem), (max-width: 1280px) 49vw, 600px"
              : "(max-width: 639px) 50vw, (max-width: 1280px) 26vw, 320px"
          const src = wide ? `${path}-1440.webp` : `${path}.webp`
          const srcSet = wide
            ? `${path}-360.webp 360w, ${path}-720.webp 720w, ${src} 1440w`
            : `${path}-320.webp 320w, ${path}-640.webp 640w, ${src} 1122w`

          return (
            <picture key={key} className={wide ? "bakery-gallery-cover" : undefined}>
              <source srcSet={srcSet} sizes={sizes} />
              <Image
                unoptimized
                src={src}
                width={wide ? 1440 : 1122}
                height={wide ? 960 : 1402}
                alt={alt[fr ? 1 : 0]}
                loading="lazy"
                decoding="async"
              />
            </picture>
          )
        })}
      </div>
      <figcaption>
        <strong>Delicious Bakes</strong>
        <span aria-hidden="true">·</span>
        <span>{fr ? "Exemple de boulangerie" : "Illustrative bakery"}</span>
      </figcaption>
    </figure>
  )
}
