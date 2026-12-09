export interface FeaturedAct {
  id: string;
  name: string;
  blurb: string;
  /** Destination — a dedicated landing page (e.g. "/ladies-legends/"). */
  href: string;
  imageSrc: string;
  imageAlt: string;
}
