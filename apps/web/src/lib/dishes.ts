/** Photos of the demo dishes, in public/food. Sources and licences: public/food/CREDITS.md. */
import credits from "../../public/food/credits.json";

const slug = (name: string) => name.toLowerCase().normalize("NFD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const HAS = new Set(Object.keys(credits));

/** Path of the photo of a dish, or null when there is none. */
export const dishPhoto = (name: string) => (HAS.has(slug(name)) ? `/food/${slug(name)}.webp` : null);

/** The dish that stands for each demo restaurant. */
const SIGNATURE: Record<string, string> = {
  "Malleshwaram Dosa House": "Masala Dosa",
  "Koramangala Woodfire": "Margherita",
  "Church Street Café": "Shakshuka",
  "Indiranagar Biryani Co.": "Chicken Dum Biryani",
  "HSR Noodle Bar": "Hakka Noodles",
  "Jayanagar Thali Kitchen": "Rajasthani Thali",
};
export const restaurantDish = (restaurant: string) => SIGNATURE[restaurant] ?? null;
export const restaurantPhoto = (restaurant: string) => (SIGNATURE[restaurant] ? dishPhoto(SIGNATURE[restaurant]) : null);
