export interface Goat {
  slug: string
  name: string
  breed: string
  color: string
  bio: string
}

export const goats: Goat[] = [
  {
    slug: "heidi",
    name: "Heidi",
    breed: "Saanen",
    color: "#a39780",
    bio: "Calm, white and very fond of the sunny corner of the barn.",
  },
  {
    slug: "pepper",
    name: "Pepper",
    breed: "Nubian",
    color: "#8a5a3c",
    bio: "Long ears, loud opinions. Climbs everything that holds still.",
  },
  {
    slug: "clover",
    name: "Clover",
    breed: "Alpine",
    color: "#4f5b66",
    bio: "Leads the herd up the hill every morning and back down at dusk.",
  },
  {
    slug: "biscuit",
    name: "Biscuit",
    breed: "Nigerian Dwarf",
    color: "#c98b3a",
    bio: "Small, quick and always first at the gate when the feed bucket rattles.",
  },
]

export const goatPath = (goat: Goat) => `/goats/${goat.slug}/`
