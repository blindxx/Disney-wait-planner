/**
 * themeParksCatalogMapping.ts — Phase 14.8A explicit DWP Attractions + Dining →
 * ThemeParks.wiki entity mapping for the cross-catalog lifecycle monitor.
 *
 * Integration metadata ONLY (same role as themeParksEntertainmentMapping.ts, which stays the Entertainment
 * authority and is untouched). The DWP catalogs stay the identity authority: Attractions =
 * `mockAttractionWaits` (shared; key = its `id`), Dining = `DINING_PLACES` (key = park + name). This module
 * never renames, re-parks, adds or removes a catalog entry, and never replaces the Queue-Times mapping in
 * liveWaitApi.ts / attractionVariants.ts (Queue-Times stays the guest-facing wait provider; ThemeParks is
 * supplemental status evidence only).
 *
 * Dispositions (every active Attraction and every in-park Dining entry has exactly one, explicit):
 *  - "mapped":      verified park-qualified ThemeParks entity ref(s). A multi-station attraction (Walt Disney
 *                   World Railroad) maps its station entities; the attraction operates when ANY station does.
 *  - "unmapped":    in provider scope but no verified identity (reason recorded). Never guessed; never evidence.
 *  - "unsupported": no usable provider coverage by rule (`getCatalogProviderDisposition`): Experiences (all
 *                   manual-audit-only), and Dining outside the six parks (resort hotels, Disney Springs,
 *                   Downtown Disney).
 *
 * Identity rule: exact normalized-name match against the park's `/children` ATTRACTION (or RESTAURANT) records
 * with a single candidate, or an explicit override verified by slug/externalId (seasonal renames keep the same
 * provider entity and slug: "Jingle Cruise" `junglecruise`, "Haunted Mansion Holiday" `hauntedmansion`,
 * `"it's a small world" Holiday`, "Luigi's Joy to the Whirl", "Mater's Jingle Jamboree"). Verified 2026-11-30
 * (Phase 14.8C re-verified 2026-12-02: Dining entries whose provider name differs from the catalog name ONLY by a
 * diacritic, a leading "The", or a trailing generic descriptor — "Restaurant", "Ristorante", "Restaurante", a
 * subtitle or "at the Disneyland Resort" — and that are the single non-lounge RESTAURANT candidate in their park are
 * mapped with the provider name recorded; anything with two candidates or a distinct name stays unmapped)
 * against `GET /v1/entity/{park}/children` and the ThemeParks MCP. No fuzzy matching. Name drift is
 * informational (seasonal renames are normal); only a missing entity, a changed entityType or a changed
 * parent is identity drift (`verifyCatalogProviderIdentity`).
 *
 * Dining evidence scope: provider RESTAURANT live coverage is sparse (e.g. 8 of 24 Magic Kingdom restaurants
 * publish live status), and missing hours/reservations prove nothing, so Dining is monitored for IDENTITY drift
 * only — never closure. Pure module (type-only import from themeParksApi.ts; no I/O).
 */

import { mockAttractionWaits, type ParkId } from "@disney-wait-planner/shared";
import { DINING_PLACES } from "./diningSuggestions";
import { EXPERIENCE_PLACES } from "./experienceSuggestions";
import { normalizeKey } from "./plansMatching";
import { THEMEPARKS_PARKS } from "./themeParksProviders";
import type { ThemeParksChild, ThemeParksChildren } from "./themeParksApi";

export type CatalogCategory = "attraction" | "dining" | "experience";
export type CatalogProviderEntityType = "ATTRACTION" | "RESTAURANT";

export interface CatalogProviderRef {
  /** Provider entity UUID (lowercase-canonical). */
  entityId: string;
  /** Provider display name when verified — informational; name drift is never remapped. */
  providerName: string;
}

export type CatalogUnsupportedReason = "experience_manual_audit_only" | "dining_outside_park" | "no_provider_coverage";

export type CatalogProviderDisposition =
  | { disposition: "mapped"; provider: CatalogProviderRef[] }
  | { disposition: "unmapped"; reason: string }
  | { disposition: "unsupported"; reason: CatalogUnsupportedReason };

export type AttractionProviderMapping =
  | { id: string; parkId: ParkId; disposition: "mapped"; provider: CatalogProviderRef[] }
  | { id: string; parkId: ParkId; disposition: "unmapped"; reason: string };

export type DiningProviderMapping =
  | { name: string; parkId: ParkId; disposition: "mapped"; provider: CatalogProviderRef[] }
  | { name: string; parkId: ParkId; disposition: "unmapped"; reason: string };

const LIVING_WITH_THE_LAND_REASON =
  "ambiguous: provider publishes one record, 'Living with the Land – Glimmering Greenhouses' (slug livingwiththeland), " +
  "which is the greenhouse tour rather than the boat ride Queue-Times lists as 'Living with the Land'; not guessed (verified 2026-11-30)";
const NO_EXACT_REASON =
  "no provider RESTAURANT record for this venue in this park's /children (re-verified 2026-12-02); fuzzy candidates are not accepted";
const TROPICAL_HIDEAWAY_REASON =
  "ambiguous: only 'The Tropical Hideaway Express' (a distinct provider record, no slug) is published; not accepted as the same venue (re-verified 2026-12-02)";
const SPACE_220_REASON =
  "ambiguous: provider publishes 'Space 220 Restaurant' (slug space220comingsoon, a pre-opening placeholder slug) and 'Space 220 Lounge'; not guessed (re-verified 2026-12-02)";

// ============================================
// ATTRACTIONS (one entry per mockAttractionWaits id)
// ============================================

export const ATTRACTION_PROVIDER_MAPPING: AttractionProviderMapping[] = [
  { id: "dl-disneyland-railroad", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "e2d460e9-2bef-4613-b126-092ab7cb37e5", providerName: "Disneyland Railroad" }] },
  { id: "dl-enchanted-tiki-room", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "106c1e5a-a5e7-42d7-96ab-bc100d8faf71", providerName: "Walt Disney's Enchanted Tiki Room" }] },
  { id: "dl-indiana-jones", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "2aedc657-1ee2-4545-a1ce-14753f28cc66", providerName: "Indiana Jones™ Adventure" }] },
  { id: "dl-jungle-cruise", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "1b83fda8-d60e-48e4-9a3d-90ddcbcd1001", providerName: "Jungle Cruise" }] },
  { id: "dl-haunted-mansion", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "ff52cb64-c1d5-4feb-9d43-5dbd429bac81", providerName: "Haunted Mansion Holiday" }] },
  { id: "dl-pirates", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "82aeb29b-504a-416f-b13f-f41fa5b766aa", providerName: "Pirates of the Caribbean" }] },
  { id: "dl-davy-crockett-canoes", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "5bd95ae8-181d-449c-8f04-a621e2448961", providerName: "Davy Crockett's Explorer Canoes" }] },
  { id: "dl-pooh", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "52a8ef64-d54c-4974-883f-027c3026e3f1", providerName: "The Many Adventures of Winnie the Pooh" }] },
  { id: "dl-tianas-bayou", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "a9076acd-7630-4bad-a8da-e6bd689ddcac", providerName: "Tiana's Bayou Adventure" }] },
  { id: "dl-rise-of-resistance", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "34b1d70f-11c4-42df-935e-d5582c9f1a8e", providerName: "Star Wars: Rise of the Resistance" }] },
  { id: "dl-smugglers-run", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "b2c2549c-e9da-4fdd-98ea-1dcff596fed7", providerName: "Millennium Falcon: Smugglers Run" }] },
  { id: "dl-big-thunder", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "0de1413a-73ee-46cf-af2e-c491cc7c7d3b", providerName: "Big Thunder Mountain Railroad" }] },
  { id: "dl-mark-twain", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "6c30d5b0-8c0a-406f-9258-0b6c55d4a5e4", providerName: "Mark Twain Riverboat" }] },
  { id: "dl-sailing-ship-columbia", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "c9e39189-7e99-4e0a-97e0-4a0d5654d257", providerName: "Sailing Ship Columbia" }] },
  { id: "dl-alice-wonderland", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "a07f3110-013e-43bb-a182-e66bb8b5e28d", providerName: "Alice in Wonderland" }] },
  { id: "dl-casey-jr", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "8e686e4c-f3db-4d9c-a185-2d54b1fa8899", providerName: "Casey Jr. Circus Train" }] },
  { id: "dl-dumbo", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "cc980e8e-192f-48b6-848c-27784084e54b", providerName: "Dumbo the Flying Elephant" }] },
  { id: "dl-its-a-small-world", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "3638ac09-9fce-4a43-8c79-8ebbe17afce2", providerName: "\"it's a small world\" Holiday" }] },
  { id: "dl-king-arthur-carrousel", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "f7904912-3f08-4563-b99e-fd59f43cc9f2", providerName: "King Arthur Carrousel" }] },
  { id: "dl-mad-tea-party", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "e0cfed11-96d7-40f3-907f-5cfed172592a", providerName: "Mad Tea Party" }] },
  { id: "dl-matterhorn", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "faaa8be9-cc1e-4535-ac20-04a535654bd0", providerName: "Matterhorn Bobsleds" }] },
  { id: "dl-mr-toads-wild-ride", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "9d401ad3-49b2-469f-ac73-93eb429428fb", providerName: "Mr. Toad's Wild Ride" }] },
  { id: "dl-peter-pan", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "c23af6ba-8515-406a-8a48-d0818ba0bfc9", providerName: "Peter Pan's Flight" }] },
  { id: "dl-pinocchio", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "90ee50d4-7cc9-4824-b29d-2aac801acc29", providerName: "Pinocchio's Daring Journey" }] },
  { id: "dl-snow-white", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "4f0053e7-b8db-4833-b02f-35e1c91b4523", providerName: "Snow White's Enchanted Wish" }] },
  { id: "dl-storybook-land", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "cb929138-d77a-4dd2-983c-f651bbd1bd92", providerName: "Storybook Land Canal Boats" }] },
  { id: "dl-gadgetcoaster", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "59647168-d239-4161-8b24-92eb128e96fb", providerName: "Chip 'n' Dale's GADGETcoaster" }] },
  { id: "dl-runaway-railway", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "cd670bff-81d1-4f34-8676-7bafdf49220a", providerName: "Mickey & Minnie's Runaway Railway" }] },
  { id: "dl-roger-rabbit", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "6ce9cdd1-0a43-459e-83cd-f4cace9cfa7b", providerName: "Roger Rabbit's Car Toon Spin" }] },
  { id: "dl-astro-orbitor", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "6c225598-91c9-44a3-95e2-7c423475db61", providerName: "Astro Orbitor" }] },
  { id: "dl-autopia", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "1da85181-bf0f-4ccc-b98e-243142f7347b", providerName: "Autopia" }] },
  { id: "dl-buzz-lightyear", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "88197808-3c56-4198-a5a4-6066541251cf", providerName: "Buzz Lightyear Astro Blasters" }] },
  { id: "dl-disneyland-monorail", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "56d0bd6d-5106-4420-8f60-0005475c04c3", providerName: "Disneyland Monorail" }] },
  { id: "dl-finding-nemo", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "64d44aaa-6857-4693-b24b-bcff6c6dcfa1", providerName: "Finding Nemo Submarine Voyage" }] },
  { id: "dl-space-mountain", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "9167db1d-e5e7-46da-a07f-ae30a87bc4c4", providerName: "Space Mountain" }] },
  { id: "dl-star-tours", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "cc718d11-fa15-44ee-87d0-ded989ad61bc", providerName: "Star Tours - The Adventures Continue" }] },
  { id: "dca-guardians", parkId: "dca", disposition: "mapped", provider: [{ entityId: "b7678dab-5544-48d5-8fdc-c1a0127cfbcd", providerName: "Guardians of the Galaxy - Mission: BREAKOUT!" }] },
  { id: "dca-webslingers", parkId: "dca", disposition: "mapped", provider: [{ entityId: "2295351d-ce6b-4c04-92d5-5b416372c5b5", providerName: "WEB SLINGERS: A Spider-Man Adventure" }] },
  { id: "dca-luigis", parkId: "dca", disposition: "mapped", provider: [{ entityId: "7a09a2f0-e226-4f3e-86f8-2598ab67ec44", providerName: "Luigi's Joy to the Whirl" }] },
  { id: "dca-maters", parkId: "dca", disposition: "mapped", provider: [{ entityId: "46097afe-a1ea-4807-93d3-14d14f36e55f", providerName: "Mater's Jingle Jamboree" }] },
  { id: "dca-radiator-springs", parkId: "dca", disposition: "mapped", provider: [{ entityId: "c60c768b-3461-465c-8f4f-b44b087506fc", providerName: "Radiator Springs Racers" }] },
  { id: "dca-incredicoaster", parkId: "dca", disposition: "mapped", provider: [{ entityId: "5d07a2b1-49ca-4de7-9d32-6d08edf69b08", providerName: "Incredicoaster" }] },
  { id: "dca-inside-out", parkId: "dca", disposition: "mapped", provider: [{ entityId: "6d876f4c-c3ff-4ae3-a2d8-d4b831e1039b", providerName: "Inside Out Emotional Whirlwind" }] },
  { id: "dca-jessies-carousel", parkId: "dca", disposition: "mapped", provider: [{ entityId: "388ad3f1-5cf5-4a9d-8d0e-6dfb817d7822", providerName: "Jessie's Critter Carousel" }] },
  { id: "dca-pixar-pal-a-round-swinging", parkId: "dca", disposition: "mapped", provider: [{ entityId: "528016ef-db24-47fa-a0f2-b6d26d61e29f", providerName: "Pixar Pal-A-Round - Swinging" }] },
  { id: "dca-pixar-pal-a-round-non-swinging", parkId: "dca", disposition: "mapped", provider: [{ entityId: "4ca6cdbf-4c5f-45bf-b0dc-db83393ec208", providerName: "Pixar Pal-A-Round – Non-Swinging" }] },
  { id: "dca-toy-story-midway", parkId: "dca", disposition: "mapped", provider: [{ entityId: "86ab3069-110d-49c5-a7e7-29ddf28695a6", providerName: "Toy Story Midway Mania!" }] },
  { id: "dca-grizzly-river", parkId: "dca", disposition: "mapped", provider: [{ entityId: "b1d285a7-2444-4a7c-b7bb-d2d4d6428a85", providerName: "Grizzly River Run" }] },
  { id: "dca-soarin", parkId: "dca", disposition: "mapped", provider: [{ entityId: "77f205a4-d482-4d91-a5ff-71e54a086ad2", providerName: "Soarin’ Across America" }] },
  { id: "dca-turtle-talk-with-crush", parkId: "dca", disposition: "mapped", provider: [{ entityId: "7561bcd8-18ea-4e3f-89d5-c905b7ba3d42", providerName: "Turtle Talk with Crush" }] },
  { id: "dca-monsters-inc", parkId: "dca", disposition: "mapped", provider: [{ entityId: "40524fba-5d84-49e7-9204-f493dbe2d5a4", providerName: "Monsters, Inc. Mike & Sulley to the Rescue!" }] },
  { id: "dca-golden-zephyr", parkId: "dca", disposition: "mapped", provider: [{ entityId: "10a5fc6f-5ad3-414b-9bdd-e6bae097b6ad", providerName: "Golden Zephyr" }] },
  { id: "dca-goofy-sky-school", parkId: "dca", disposition: "mapped", provider: [{ entityId: "f44a5072-3cda-4c7c-8574-33ad09d16cca", providerName: "Goofy's Sky School" }] },
  { id: "dca-jumpin-jellyfish", parkId: "dca", disposition: "mapped", provider: [{ entityId: "c8a4b7b1-c1b2-4dfe-b73c-4e834b4a73db", providerName: "Jumpin' Jellyfish" }] },
  { id: "dca-little-mermaid", parkId: "dca", disposition: "mapped", provider: [{ entityId: "e1fbc7a1-2cd1-4282-b373-ac11d9d9d38a", providerName: "The Little Mermaid - Ariel's Undersea Adventure" }] },
  { id: "dca-silly-symphony-swings", parkId: "dca", disposition: "mapped", provider: [{ entityId: "4f5b28d0-b78e-482b-8e2e-1f90756d6220", providerName: "Silly Symphony Swings" }] },
  { id: "mk-wdw-railroad", parkId: "mk", disposition: "mapped", provider: [{ entityId: "06c599f9-1ddf-4d47-9157-a992acafc96b", providerName: "Walt Disney World Railroad - Frontierland" }, { entityId: "e40ac396-cbac-43f4-8752-764ed60ccceb", providerName: "Walt Disney World Railroad - Fantasyland" }, { entityId: "e39b831b-7731-49bb-815b-289b4f49a9fd", providerName: "Walt Disney World Railroad - Main Street, U.S.A." }] },
  { id: "mk-enchanted-tiki-room", parkId: "mk", disposition: "mapped", provider: [{ entityId: "6fd1e225-53a0-4a80-a577-4bbc9a471075", providerName: "Walt Disney's Enchanted Tiki Room" }] },
  { id: "mk-jungle-cruise", parkId: "mk", disposition: "mapped", provider: [{ entityId: "796b0a25-c51e-456e-9bb8-50a324e301b3", providerName: "Jingle Cruise" }] },
  { id: "mk-pirates", parkId: "mk", disposition: "mapped", provider: [{ entityId: "352feb94-e52e-45eb-9c92-e4b44c6b1a9d", providerName: "Pirates of the Caribbean" }] },
  { id: "mk-magic-carpets", parkId: "mk", disposition: "mapped", provider: [{ entityId: "96455de6-f4f1-403c-9391-bf8396979149", providerName: "The Magic Carpets of Aladdin" }] },
  { id: "mk-country-bear-musical-jamboree", parkId: "mk", disposition: "mapped", provider: [{ entityId: "0f57cecf-5502-4503-8bc3-ba84d3708ace", providerName: "Country Bear Musical Jamboree" }] },
  { id: "mk-tianas-bayou", parkId: "mk", disposition: "mapped", provider: [{ entityId: "73cb9445-0695-47a3-87ce-d08ae36b5f3c", providerName: "Tiana's Bayou Adventure" }] },
  { id: "mk-big-thunder", parkId: "mk", disposition: "mapped", provider: [{ entityId: "de3309ca-97d5-4211-bffe-739fed47e92f", providerName: "Big Thunder Mountain Railroad" }] },
  { id: "mk-hall-of-presidents", parkId: "mk", disposition: "mapped", provider: [{ entityId: "2ebfb38c-5cb5-4de1-86c0-f7af14188022", providerName: "The Hall of Presidents" }] },
  { id: "mk-haunted-mansion", parkId: "mk", disposition: "mapped", provider: [{ entityId: "2551a77d-023f-4ab1-9a19-8afec0190f39", providerName: "Haunted Mansion" }] },
  { id: "mk-enchanted-tales-with-belle", parkId: "mk", disposition: "mapped", provider: [{ entityId: "e76c93df-31af-49a5-8e2f-752c76c937c9", providerName: "Enchanted Tales with Belle" }] },
  { id: "mk-mickeys-philharmagic", parkId: "mk", disposition: "mapped", provider: [{ entityId: "7c5e1e02-3a44-4151-9005-44066d5ba1da", providerName: "Mickey's PhilharMagic" }] },
  { id: "mk-its-a-small-world", parkId: "mk", disposition: "mapped", provider: [{ entityId: "f5aad2d4-a419-4384-bd9a-42f86385c750", providerName: "\"it's a small world\"" }] },
  { id: "mk-peter-pan", parkId: "mk", disposition: "mapped", provider: [{ entityId: "86a41273-5f15-4b54-93b6-829f140e5161", providerName: "Peter Pan's Flight" }] },
  { id: "mk-dumbo", parkId: "mk", disposition: "mapped", provider: [{ entityId: "890fa430-89c0-4a3f-96c9-11597888005e", providerName: "Dumbo the Flying Elephant" }] },
  { id: "mk-pooh", parkId: "mk", disposition: "mapped", provider: [{ entityId: "0d94ad60-72f0-4551-83a6-ebaecdd89737", providerName: "The Many Adventures of Winnie the Pooh" }] },
  { id: "mk-mad-tea-party", parkId: "mk", disposition: "mapped", provider: [{ entityId: "0aae716c-af13-4439-b638-d75fb1649df3", providerName: "Mad Tea Party" }] },
  { id: "mk-carrousel", parkId: "mk", disposition: "mapped", provider: [{ entityId: "273ddb8d-e7b5-4e34-8657-1113f49262a5", providerName: "Prince Charming Regal Carrousel" }] },
  { id: "mk-barnstormer", parkId: "mk", disposition: "mapped", provider: [{ entityId: "924a3b2c-6b4b-49e5-99d3-e9dc3f2e8a48", providerName: "The Barnstormer" }] },
  { id: "mk-seven-dwarfs-mine-train", parkId: "mk", disposition: "mapped", provider: [{ entityId: "9d4d5229-7142-44b6-b4fb-528920969a2c", providerName: "Seven Dwarfs Mine Train" }] },
  { id: "mk-little-mermaid", parkId: "mk", disposition: "mapped", provider: [{ entityId: "3cba0cb4-e2a6-402c-93ee-c11ffcb127ef", providerName: "Under the Sea - Journey of The Little Mermaid" }] },
  { id: "mk-tron", parkId: "mk", disposition: "mapped", provider: [{ entityId: "5a43d1a7-ad53-4d25-abfe-25625f0da304", providerName: "TRON Lightcycle / Run" }] },
  { id: "mk-space-mountain", parkId: "mk", disposition: "mapped", provider: [{ entityId: "b2260923-9315-40fd-9c6b-44dd811dbe64", providerName: "Space Mountain" }] },
  { id: "mk-buzz-lightyear", parkId: "mk", disposition: "mapped", provider: [{ entityId: "72c7343a-f7fb-4f66-95df-c91016de7338", providerName: "Buzz Lightyear’s Space Ranger Spin" }] },
  { id: "mk-tomorrowland-speedway", parkId: "mk", disposition: "mapped", provider: [{ entityId: "f163ddcd-43e1-488d-8276-2381c1db0a39", providerName: "Tomorrowland Speedway" }] },
  { id: "mk-peoplemover", parkId: "mk", disposition: "mapped", provider: [{ entityId: "ffcfeaa2-1416-4920-a1ed-543c1a1695c4", providerName: "Tomorrowland Transit Authority PeopleMover" }] },
  { id: "mk-astro-orbiter", parkId: "mk", disposition: "mapped", provider: [{ entityId: "d9d12438-d999-4482-894b-8955fdb20ccf", providerName: "Astro Orbiter" }] },
  { id: "mk-carousel-of-progress", parkId: "mk", disposition: "mapped", provider: [{ entityId: "8183f3f2-1b59-4b9c-b634-6a863bdf8d84", providerName: "Walt Disney's Carousel of Progress" }] },
  { id: "epcot-guardians", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "e3549451-b284-453d-9c31-e3b1207abd79", providerName: "Guardians of the Galaxy: Cosmic Rewind" }] },
  { id: "epcot-test-track", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "37ae57c5-feaf-4e47-8f27-4b385be200f0", providerName: "Test Track" }] },
  { id: "epcot-mission-space", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "5b6475ad-4e9a-4793-b841-501aa382c9c0", providerName: "Mission: SPACE" }] },
  { id: "epcot-turtle-talk-with-crush", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "57acb522-a6fc-4aa4-a80e-21f21f317250", providerName: "Turtle Talk With Crush" }] },
  { id: "epcot-soarin", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "81b15dfd-cf6a-466f-be59-3dd65d2a2807", providerName: "Soarin' Across America" }] },
  { id: "epcot-living-with-the-land", parkId: "epcot", disposition: "unmapped", reason: LIVING_WITH_THE_LAND_REASON },
  { id: "epcot-spaceship-earth", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "480fde8f-fe58-4bfb-b3ab-052a39d4db7c", providerName: "Spaceship Earth" }] },
  { id: "epcot-figment", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "75449e85-c410-4cef-a368-9d2ea5d52b58", providerName: "Journey Into Imagination With Figment" }] },
  { id: "epcot-gran-fiesta-tour", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "22f48b73-01df-460e-8969-9eb2b4ae836c", providerName: "Gran Fiesta Tour Starring The Three Caballeros" }] },
  { id: "epcot-frozen", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "8d7ccdb1-a22b-4e26-8dc8-65b1938ed5f0", providerName: "Frozen Ever After" }] },
  { id: "epcot-remys", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "1e735ffb-4868-47f1-b2cd-2ac1156cd5f0", providerName: "Remy's Ratatouille Adventure" }] },
  { id: "hs-tower-of-terror", parkId: "hs", disposition: "mapped", provider: [{ entityId: "6f6998e8-a629-412c-b964-2cb06af8e26b", providerName: "The Twilight Zone™ Tower of Terror" }] },
  { id: "hs-runaway-railway", parkId: "hs", disposition: "mapped", provider: [{ entityId: "6e118e37-5002-408d-9d88-0b5d9cdb5d14", providerName: "Mickey & Minnie's Runaway Railway" }] },
  { id: "hs-star-tours", parkId: "hs", disposition: "mapped", provider: [{ entityId: "3b290419-8ca2-44bc-a710-a6c83fca76ec", providerName: "Star Tours – The Adventures Continue" }] },
  { id: "hs-rise-of-resistance", parkId: "hs", disposition: "mapped", provider: [{ entityId: "1a2e70d9-50d5-4140-b69e-799e950f7d18", providerName: "Star Wars: Rise of the Resistance" }] },
  { id: "hs-smugglers-run", parkId: "hs", disposition: "mapped", provider: [{ entityId: "34c4916b-989b-4ff1-a7e3-a6a846a3484f", providerName: "Millennium Falcon: Smugglers Run" }] },
  { id: "hs-slinky-dog", parkId: "hs", disposition: "mapped", provider: [{ entityId: "399aa0a1-98e2-4d2b-b297-2b451e9665e1", providerName: "Slinky Dog Dash" }] },
  { id: "hs-toy-story-mania", parkId: "hs", disposition: "mapped", provider: [{ entityId: "20b5daa8-e1ea-436f-830c-2d7d18d929b5", providerName: "Toy Story Mania!" }] },
  { id: "hs-alien-swirling-saucers", parkId: "hs", disposition: "mapped", provider: [{ entityId: "d56506e2-6ad3-443a-8065-fea37987248d", providerName: "Alien Swirling Saucers" }] },
  { id: "hs-rock-n-roller-coaster", parkId: "hs", disposition: "mapped", provider: [{ entityId: "e516f303-e82d-4fd3-8fbf-8e6ab624cf89", providerName: "Rock ’n’ Roller Coaster Starring The Muppets" }] },
  { id: "ak-flight-of-passage", parkId: "ak", disposition: "mapped", provider: [{ entityId: "24cf863c-b6ba-4826-a056-0b698989cbf7", providerName: "Avatar Flight of Passage" }] },
  { id: "ak-navi-river", parkId: "ak", disposition: "mapped", provider: [{ entityId: "7a5af3b7-9bc1-4962-92d0-3ea9c9ce35f0", providerName: "Na'vi River Journey" }] },
  { id: "ak-kilimanjaro", parkId: "ak", disposition: "mapped", provider: [{ entityId: "32e01181-9a5f-4936-8a77-0dace1de836c", providerName: "Kilimanjaro Safaris" }] },
  { id: "ak-expedition-everest", parkId: "ak", disposition: "mapped", provider: [{ entityId: "64a6915f-a835-4226-ba5c-8389fc4cade3", providerName: "Expedition Everest - Legend of the Forbidden Mountain" }] },
  { id: "ak-kali-river", parkId: "ak", disposition: "mapped", provider: [{ entityId: "d58d9262-ec95-4161-80a0-07ca43b2f5f3", providerName: "Kali River Rapids" }] },
  { id: "ak-wildlife-express", parkId: "ak", disposition: "mapped", provider: [{ entityId: "4f391f0e-52be-4f9d-99d6-b3ae0373b43c", providerName: "Wildlife Express Train" }] },
  // Dec 2026 reclassification from Entertainment (verified 2026-12-07: ATTRACTION under Animal Kingdom).
  { id: "ak-zootopia-better-zoogether", parkId: "ak", disposition: "mapped", provider: [{ entityId: "1b15c77b-0311-4171-8e59-7f38e6d60754", providerName: "Zootopia: Better Zoogether!" }] },
];

// ============================================
// DINING (one entry per in-park DINING_PLACES entry; non-park dining is `unsupported` by rule)
// ============================================

export const DINING_PROVIDER_MAPPING: DiningProviderMapping[] = [
  { name: "Blue Bayou Restaurant", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "4784fd0f-9ba3-4a5d-a4b9-ed33b93c4489", providerName: "Blue Bayou Restaurant" }] },
  { name: "Carthay Circle Restaurant", parkId: "dca", disposition: "mapped", provider: [{ entityId: "753b558a-ff18-4ed9-a3c2-70e76b421618", providerName: "Carthay Circle Restaurant" }] },
  { name: "Cafe Orleans", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "3665b38e-3e56-4c84-ad20-3e39672079a1", providerName: "Cafe Orleans" }] },
  { name: "Plaza Inn", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "8deb6338-b65f-467c-9dd3-56ed8c02c355", providerName: "Plaza Inn" }] },
  { name: "Lamplight Lounge", parkId: "dca", disposition: "mapped", provider: [{ entityId: "1214912c-de6d-4493-9344-c245357f7af6", providerName: "Lamplight Lounge" }] },
  { name: "Carnation Cafe", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "c7ce633e-1f6b-4699-98c9-6772bb196b16", providerName: "Carnation Café" }] },
  { name: "River Belle Terrace", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "057872ed-3f27-496f-80e2-edd3639ba084", providerName: "River Belle Terrace" }] },
  { name: "Rancho del Zocalo Restaurante", parkId: "disneyland", disposition: "unmapped", reason: NO_EXACT_REASON },
  { name: "Wine Country Trattoria", parkId: "dca", disposition: "mapped", provider: [{ entityId: "048f854a-97d8-4295-8b7f-2575605259c6", providerName: "Wine Country Trattoria" }] },
  { name: "Bengal Barbecue", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "7bf706cd-0cf5-4640-a079-23a7a46f4f5b", providerName: "Bengal Barbecue" }] },
  { name: "Galactic Grill", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "e88cbd63-e385-423b-9565-fbe5faeb9050", providerName: "Galactic Grill" }] },
  { name: "Award Wieners", parkId: "dca", disposition: "mapped", provider: [{ entityId: "13dbf6c5-2118-4e2a-8609-a3600bf17d1f", providerName: "Award Wieners" }] },
  { name: "Pym Test Kitchen", parkId: "dca", disposition: "mapped", provider: [{ entityId: "bbfe672e-075a-477a-b066-1117cf80030c", providerName: "Pym Test Kitchen" }] },
  { name: "Smokejumpers Grill", parkId: "dca", disposition: "mapped", provider: [{ entityId: "5cd413b8-09da-4860-bdea-a88df9fe6c0d", providerName: "Smokejumpers Grill" }] },
  { name: "Tropical Hideaway", parkId: "disneyland", disposition: "unmapped", reason: TROPICAL_HIDEAWAY_REASON },
  { name: "Red Rose Taverne", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "1db8443f-624c-4d95-967c-1766a52b24ec", providerName: "Red Rose Taverne" }] },
  { name: "Ronto Roasters", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "1822fb68-5f64-4329-b7e2-d4065f7159ac", providerName: "Ronto Roasters" }] },
  { name: "Docking Bay 7 Food and Cargo", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "8abfd370-4c29-4154-bb96-41e031b78d29", providerName: "Docking Bay 7 Food and Cargo" }] },
  { name: "Oga's Cantina", parkId: "disneyland", disposition: "mapped", provider: [{ entityId: "eb29424b-42ed-41a2-891c-d4c9494eab12", providerName: "Oga's Cantina at the Disneyland Resort" }] },
  { name: "Be Our Guest Restaurant", parkId: "mk", disposition: "mapped", provider: [{ entityId: "e847a8bd-7d21-432b-a7a1-f483517a22b5", providerName: "Be Our Guest Restaurant" }] },
  { name: "Cinderella's Royal Table", parkId: "mk", disposition: "mapped", provider: [{ entityId: "55bdcccc-217b-416c-b8b0-4b6a87d16179", providerName: "Cinderella's Royal Table" }] },
  { name: "Liberty Tree Tavern", parkId: "mk", disposition: "mapped", provider: [{ entityId: "ae9a4a79-ccf1-4561-9a95-cf83d3007b98", providerName: "Liberty Tree Tavern" }] },
  { name: "Tony's Town Square Restaurant", parkId: "mk", disposition: "mapped", provider: [{ entityId: "83201c33-ce99-45ae-a595-f47e61d73739", providerName: "Tony's Town Square Restaurant" }] },
  { name: "The Crystal Palace", parkId: "mk", disposition: "mapped", provider: [{ entityId: "c4b64a31-e855-46a9-9d1a-aa13c99e88af", providerName: "The Crystal Palace" }] },
  { name: "Jungle Navigation Co. LTD Skipper Canteen", parkId: "mk", disposition: "mapped", provider: [{ entityId: "6ea670b8-3097-4d60-b69c-94e16071da17", providerName: "Jungle Navigation Co. LTD Skipper Canteen" }] },
  { name: "The Plaza Restaurant", parkId: "mk", disposition: "mapped", provider: [{ entityId: "75d43698-162c-47af-a607-e879637dc8e7", providerName: "The Plaza Restaurant" }] },
  { name: "The Diamond Horseshoe", parkId: "mk", disposition: "mapped", provider: [{ entityId: "697473c5-ae17-4c3f-80c7-09a813248013", providerName: "The Diamond Horseshoe" }] },
  { name: "Cosmic Ray's Starlight Cafe", parkId: "mk", disposition: "mapped", provider: [{ entityId: "5135ff2e-2f42-4138-bc30-706eb25963e4", providerName: "Cosmic Ray's Starlight Café" }] },
  { name: "Pecos Bill Tall Tale Inn and Cafe", parkId: "mk", disposition: "mapped", provider: [{ entityId: "ab1b9ce7-aada-4b47-9fa0-1b178203d02b", providerName: "Pecos Bill Tall Tale Inn and Cafe" }] },
  { name: "Columbia Harbour House", parkId: "mk", disposition: "mapped", provider: [{ entityId: "5af2c3a9-7697-414f-9642-6cb17a329613", providerName: "Columbia Harbour House" }] },
  { name: "Pinocchio Village Haus", parkId: "mk", disposition: "mapped", provider: [{ entityId: "4bbaa21d-4203-494a-a120-b780dc7570ec", providerName: "Pinocchio Village Haus" }] },
  { name: "The Beak and Barrel", parkId: "mk", disposition: "mapped", provider: [{ entityId: "646a3063-dc41-4671-bc0a-0958b95fb553", providerName: "The Beak and Barrel" }] },
  { name: "Space 220", parkId: "epcot", disposition: "unmapped", reason: SPACE_220_REASON },
  { name: "Le Cellier Steakhouse", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "3206e3a6-cbc3-4960-9700-163764bc47d6", providerName: "Le Cellier Steakhouse" }] },
  { name: "Akershus Royal Banquet Hall", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "eb6a60d7-b354-47a1-a091-0beb11b24188", providerName: "Akershus Royal Banquet Hall" }] },
  { name: "Garden Grill", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "d4179c4c-eb08-4559-aa7c-f9802fda641b", providerName: "Garden Grill Restaurant" }] },
  { name: "Sunshine Seasons", parkId: "epcot", disposition: "unmapped", reason: NO_EXACT_REASON },
  { name: "Rose & Crown Dining Room", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "6ecdbfc8-85c2-436d-893b-6db0f437b74a", providerName: "Rose & Crown Dining Room" }] },
  { name: "Teppan Edo", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "17d51899-7d6d-4cd7-93bb-4064a47d501b", providerName: "Teppan Edo" }] },
  { name: "Via Napoli", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "b83b6dc9-9573-4e15-ab00-9ed8a2334770", providerName: "Via Napoli Ristorante e Pizzeria" }] },
  { name: "Tutto Italia", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "e14e439d-d1aa-4f3a-90e9-60c524bd0b5a", providerName: "Tutto Italia Ristorante" }] },
  { name: "Biergarten", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "c9e1d1f6-021f-43f2-a14b-3e67f65adbc4", providerName: "Biergarten Restaurant" }] },
  { name: "Chefs de France", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "4807262a-ad16-4d43-a0d7-64b24603ef36", providerName: "Chefs de France" }] },
  { name: "La Crêperie de Paris", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "fc64aa10-290f-472e-9fab-4d649f53ab2d", providerName: "La Crêperie de Paris" }] },
  { name: "Monsieur Paul", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "93843fb0-ee5a-49c6-91a8-40a042e93865", providerName: "Monsieur Paul" }] },
  { name: "San Angel Inn", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "07263f57-0431-4da2-a8b6-77d2965a6f83", providerName: "San Angel Inn Restaurante" }] },
  { name: "La Hacienda de San Angel", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "5b7cf10a-763b-45ba-9049-87140270826f", providerName: "La Hacienda de San Angel" }] },
  { name: "Nine Dragons", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "e8dccc86-cfb4-44c3-9a90-e95b88edbd21", providerName: "Nine Dragons Restaurant" }] },
  { name: "Spice Road Table", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "dbf4a977-a7b5-41db-a9b7-ecad65f9aa0f", providerName: "Spice Road Table" }] },
  { name: "Regal Eagle Smokehouse", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "ce284609-9d86-444e-af5a-6c0adb68b0aa", providerName: "Regal Eagle Smokehouse: Craft Drafts & Barbecue" }] },
  { name: "Katsura Grill", parkId: "epcot", disposition: "unmapped", reason: NO_EXACT_REASON },
  { name: "GEO-82", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "95ab66f4-4e47-4f76-875f-45ae70831e2f", providerName: "GEO-82" }] },
  { name: "Shiki-Sai: Sushi Izakaya", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "48e7f9f2-ddc3-4ced-8d11-a5cd968085c2", providerName: "Shiki-Sai: Sushi Izakaya" }] },
  { name: "Takumi-Tei", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "8410885a-115d-4a5f-9cd5-08d0e659a603", providerName: "Takumi-Tei" }] },
  { name: "Coral Reef Restaurant", parkId: "epcot", disposition: "mapped", provider: [{ entityId: "38892221-f69c-4913-97c9-7473c88854fa", providerName: "Coral Reef Restaurant" }] },
  { name: "Sci-Fi Dine-In Theater Restaurant", parkId: "hs", disposition: "mapped", provider: [{ entityId: "d9dbd260-9e34-406d-abb7-19f9d733e577", providerName: "Sci-Fi Dine-In Theater Restaurant" }] },
  { name: "50's Prime Time Cafe", parkId: "hs", disposition: "mapped", provider: [{ entityId: "c600282c-227b-4ffc-b1ee-b5987609ee4f", providerName: "50's Prime Time Café" }] },
  { name: "Hollywood Brown Derby", parkId: "hs", disposition: "mapped", provider: [{ entityId: "917783a5-da9c-4c55-ac51-0ac1f8253131", providerName: "The Hollywood Brown Derby" }] },
  { name: "Roundup Rodeo BBQ", parkId: "hs", disposition: "mapped", provider: [{ entityId: "7a73a6df-4d33-4648-b3e3-57985f84f0ae", providerName: "Roundup Rodeo BBQ" }] },
  { name: "Backlot Express", parkId: "hs", disposition: "mapped", provider: [{ entityId: "83edcec8-7ff2-495e-9f61-fe596aa92447", providerName: "Backlot Express" }] },
  { name: "Woody's Lunch Box", parkId: "hs", disposition: "mapped", provider: [{ entityId: "07b8c193-a185-4559-a403-4d950c3b386d", providerName: "Woody's Lunch Box" }] },
  { name: "Docking Bay 7 Food and Cargo", parkId: "hs", disposition: "mapped", provider: [{ entityId: "451855cc-d19e-40c3-838a-33c8fefe4af8", providerName: "Docking Bay 7 Food and Cargo" }] },
  { name: "Ronto Roasters", parkId: "hs", disposition: "mapped", provider: [{ entityId: "4ea1129c-749c-4be8-a0f9-9700740213fc", providerName: "Ronto Roasters" }] },
  { name: "ABC Commissary", parkId: "hs", disposition: "mapped", provider: [{ entityId: "1ae86482-6627-4229-814d-0f1ccebb20d4", providerName: "ABC Commissary" }] },
  { name: "Oga's Cantina", parkId: "hs", disposition: "mapped", provider: [{ entityId: "f020b5e3-d26d-4339-83f9-0f1f858a0e40", providerName: "Oga's Cantina" }] },
  { name: "Tiffins", parkId: "ak", disposition: "mapped", provider: [{ entityId: "e12fb6d6-0985-44e5-bdd3-65ff74433063", providerName: "Tiffins Restaurant" }] },
  { name: "Tusker House", parkId: "ak", disposition: "mapped", provider: [{ entityId: "d58db4d0-3bad-4655-937b-1cbc9ed0e880", providerName: "Tusker House Restaurant" }] },
  { name: "Yak & Yeti Restaurant", parkId: "ak", disposition: "mapped", provider: [{ entityId: "cea213d9-bf4f-408a-ac61-768e7709ab7d", providerName: "Yak & Yeti™ Restaurant" }] },
  { name: "Satu'li Canteen", parkId: "ak", disposition: "mapped", provider: [{ entityId: "7aa4f221-7b52-445e-bc27-f7baac4530ad", providerName: "Satu'li Canteen" }] },
  { name: "Flame Tree Barbecue", parkId: "ak", disposition: "mapped", provider: [{ entityId: "6730b8bb-f592-40cd-8e6f-e7788f3f175b", providerName: "Flame Tree Barbecue" }] },
  { name: "Nomad Lounge", parkId: "ak", disposition: "mapped", provider: [{ entityId: "f210842b-8c9b-4088-9f48-6284e9ce389a", providerName: "Nomad Lounge" }] },];

// ============================================
// LOOKUPS
// ============================================

export const attractionItemKey = (id: string): string => `attraction:${id}`;
export const diningItemKey = (parkId: ParkId, name: string): string => `dining:${parkId}:${normalizeKey(name)}`;

const ATTRACTION_BY_ID = new Map(ATTRACTION_PROVIDER_MAPPING.map((m) => [m.id, m]));
const DINING_BY_KEY = new Map(DINING_PROVIDER_MAPPING.map((m) => [diningItemKey(m.parkId, m.name), m]));

export function getAttractionProviderMapping(id: string): AttractionProviderMapping | undefined {
  return ATTRACTION_BY_ID.get(id);
}

/**
 * Explicit provider disposition for one catalog item. Unsupported is decided by rule (never by absence):
 * every Experience, and any Dining entry without a park. A catalog item with no recorded mapping is
 * `unmapped` (never silently treated as closed or discontinued).
 */
export function getCatalogProviderDisposition(
  category: CatalogCategory,
  ref: { id?: string; name?: string; parkId?: ParkId },
): CatalogProviderDisposition {
  if (category === "experience") return { disposition: "unsupported", reason: "experience_manual_audit_only" };
  if (category === "attraction") {
    const m = ref.id ? ATTRACTION_BY_ID.get(ref.id) : undefined;
    if (!m) return { disposition: "unmapped", reason: "no recorded mapping for this attraction id" };
    return m.disposition === "mapped" ? { disposition: "mapped", provider: m.provider } : { disposition: "unmapped", reason: m.reason };
  }
  if (!ref.parkId) return { disposition: "unsupported", reason: "dining_outside_park" };
  const m = ref.name ? DINING_BY_KEY.get(diningItemKey(ref.parkId, ref.name)) : undefined;
  if (!m) return { disposition: "unmapped", reason: "no recorded mapping for this dining entry" };
  return m.disposition === "mapped" ? { disposition: "mapped", provider: m.provider } : { disposition: "unmapped", reason: m.reason };
}

/** Every mapped catalog item of one park (attractions + dining) with its provider refs. */
export interface MappedCatalogItem {
  category: "attraction" | "dining";
  itemKey: string;
  name: string;
  parkId: ParkId;
  entityType: CatalogProviderEntityType;
  provider: CatalogProviderRef[];
}

/** Phase 14.8D: a provisional (discovered, audit-reviewable) ThemeParks association for a catalog item; maintained mappings always win. */
export interface ProvisionalCatalogMapping { parkId: ParkId; category: "attraction" | "dining"; canonicalId: string; canonicalName: string; entityId: string; providerName: string }

export function getMappedCatalogItems(parkId: ParkId, provisional: ReadonlyArray<ProvisionalCatalogMapping> = []): MappedCatalogItem[] {
  const out: MappedCatalogItem[] = [];
  const names = new Map(mockAttractionWaits.map((a) => [a.id, a.name]));
  for (const m of ATTRACTION_PROVIDER_MAPPING) {
    if (m.parkId === parkId && m.disposition === "mapped") {
      out.push({ category: "attraction", itemKey: attractionItemKey(m.id), name: names.get(m.id) ?? m.id, parkId, entityType: "ATTRACTION", provider: m.provider });
    }
  }
  for (const m of DINING_PROVIDER_MAPPING) {
    if (m.parkId === parkId && m.disposition === "mapped") {
      out.push({ category: "dining", itemKey: diningItemKey(parkId, m.name), name: m.name, parkId, entityType: "RESTAURANT", provider: m.provider });
    }
  }
  // Provisional associations fill ONLY items the maintained mapping leaves unmapped, and never an entity a maintained mapping already owns.
  if (provisional.length > 0) {
    const have = new Set(out.map((o) => o.itemKey));
    const owned = new Set([...ATTRACTION_PROVIDER_MAPPING, ...DINING_PROVIDER_MAPPING].flatMap((m) => (m.disposition === "mapped" ? m.provider.map((r) => r.entityId.toLowerCase()) : [])));
    const seen = new Set<string>();
    for (const a of provisional) {
      if (a.parkId !== parkId || have.has(a.canonicalId) || owned.has(a.entityId.toLowerCase()) || seen.has(a.entityId.toLowerCase())) continue;
      seen.add(a.entityId.toLowerCase());
      out.push({ category: a.category, itemKey: a.canonicalId, name: a.canonicalName, parkId, entityType: a.category === "attraction" ? "ATTRACTION" : "RESTAURANT", provider: [{ entityId: a.entityId.toLowerCase(), providerName: a.providerName }] });
    }
  }
  return out;
}

// ============================================
// EXACT-NAME RESOLUTION (audit tooling; never runtime remapping)
// ============================================

export type NameMatch =
  | { kind: "single"; child: ThemeParksChild }
  | { kind: "none" }
  | { kind: "ambiguous"; candidates: ThemeParksChild[] };

const normProvider = (s: string): string =>
  s.toLowerCase().replace(/[’‘]/g, "'").replace(/[–—]/g, "-").replace(/[™®©]/g, "").replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();

/** Exact normalized-name match among one entity type; more than one candidate is ambiguous (never picked). */
export function matchCatalogNameToProvider(name: string, children: ThemeParksChild[], entityType: CatalogProviderEntityType): NameMatch {
  const key = normProvider(name);
  const c = children.filter((k) => k.entityType === entityType && normProvider(k.name) === key);
  if (c.length === 1) return { kind: "single", child: c[0] };
  return c.length === 0 ? { kind: "none" } : { kind: "ambiguous", candidates: c };
}

// ============================================
// IDENTITY DRIFT
// ============================================

export type CatalogDriftKind = "entity_missing" | "entity_type_changed" | "parent_changed";

export interface CatalogDriftFinding {
  itemKey: string;
  category: "attraction" | "dining";
  name: string;
  parkId: ParkId;
  kind: CatalogDriftKind;
  entityId: string;
  detail: string;
}

export interface CatalogIdentityVerification {
  /** False when the children payload cannot support an absence claim (nothing is then reported as drift). */
  reliable: boolean;
  limitations: string[];
  findings: CatalogDriftFinding[];
  /** Informational only (seasonal renames are normal); never persisted as drift. */
  nameChanges: Array<{ itemKey: string; entityId: string; expected: string; actual: string }>;
}

/** A park's `/children` below this size, or with discarded records, cannot prove an entity is gone. */
export const MIN_CHILDREN_FOR_DRIFT = 30;

export function verifyCatalogProviderIdentity(parkId: ParkId, children: ThemeParksChildren | null, items: MappedCatalogItem[] = getMappedCatalogItems(parkId)): CatalogIdentityVerification {
  const limitations: string[] = [];
  if (!children) limitations.push("children payload unavailable");
  else {
    if (children.entityId !== THEMEPARKS_PARKS[parkId].entityId) limitations.push("children payload is for a different park");
    if (children.droppedEntries > 0) limitations.push(`${children.droppedEntries} provider records were discarded during validation`);
    if (children.children.length < MIN_CHILDREN_FOR_DRIFT) limitations.push(`only ${children.children.length} provider children (need ${MIN_CHILDREN_FOR_DRIFT})`);
  }
  if (!children || limitations.length > 0) return { reliable: false, limitations, findings: [], nameChanges: [] };
  const byId = new Map(children.children.map((c) => [c.entityId, c]));
  const findings: CatalogDriftFinding[] = [];
  const nameChanges: CatalogIdentityVerification["nameChanges"] = [];
  for (const it of items) {
    for (const ref of it.provider) {
      const c = byId.get(ref.entityId);
      const base = { itemKey: it.itemKey, category: it.category, name: it.name, parkId, entityId: ref.entityId };
      if (!c) findings.push({ ...base, kind: "entity_missing", detail: `provider entity ${ref.entityId} (${ref.providerName}) is no longer a child of the park` });
      else if (c.entityType !== it.entityType) findings.push({ ...base, kind: "entity_type_changed", detail: `expected ${it.entityType}, provider now says ${c.entityType}` });
      else if (c.parentId !== null && c.parentId !== children.entityId) findings.push({ ...base, kind: "parent_changed", detail: `provider parent is now ${c.parentId}` });
      else if (c.name !== ref.providerName) nameChanges.push({ itemKey: it.itemKey, entityId: ref.entityId, expected: ref.providerName, actual: c.name });
    }
  }
  return { reliable: true, limitations, findings, nameChanges };
}

// ============================================
// STRUCTURE VALIDATION + DEV CASES
// ============================================

export function validateCatalogMappingStructure(): string[] {
  const errs: string[] = [];
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const seen = new Map<string, string>();
  const checkRefs = (label: string, refs: CatalogProviderRef[]) => {
    if (refs.length === 0) errs.push(`${label}: mapped with no refs`);
    for (const r of refs) {
      if (!uuid.test(r.entityId)) errs.push(`${label}: malformed entity id ${r.entityId}`);
      const prior = seen.get(r.entityId);
      if (prior) errs.push(`${label}: entity ${r.entityId} also claimed by ${prior}`);
      seen.set(r.entityId, label);
    }
  };
  const attrIds = new Set(mockAttractionWaits.map((a) => a.id));
  const mappedIds = new Set<string>();
  for (const m of ATTRACTION_PROVIDER_MAPPING) {
    if (mappedIds.has(m.id)) errs.push(`attraction ${m.id}: duplicate disposition`);
    mappedIds.add(m.id);
    const a = mockAttractionWaits.find((x) => x.id === m.id);
    if (!a) errs.push(`attraction ${m.id}: orphan mapping`);
    else if (a.parkId !== m.parkId) errs.push(`attraction ${m.id}: park mismatch`);
    if (m.disposition === "mapped") checkRefs(`attraction ${m.id}`, m.provider);
    else if (!m.reason.trim()) errs.push(`attraction ${m.id}: unmapped without reason`);
  }
  for (const id of attrIds) if (!mappedIds.has(id)) errs.push(`attraction ${id}: missing disposition`);
  const diningKeys = new Set<string>();
  for (const m of DINING_PROVIDER_MAPPING) {
    const k = diningItemKey(m.parkId, m.name);
    if (diningKeys.has(k)) errs.push(`dining ${k}: duplicate disposition`);
    diningKeys.add(k);
    const d = DINING_PLACES.find((x) => x.parkId === m.parkId && x.name === m.name);
    if (!d) errs.push(`dining ${k}: orphan mapping`);
    if (m.disposition === "mapped") checkRefs(`dining ${k}`, m.provider);
    else if (!m.reason.trim()) errs.push(`dining ${k}: unmapped without reason`);
  }
  for (const d of DINING_PLACES) if (d.parkId && !diningKeys.has(diningItemKey(d.parkId, d.name))) errs.push(`dining ${d.parkId}:${d.name}: missing disposition`);
  return errs;
}

function kid(entityId: string, name: string, entityType = "ATTRACTION", parentId: string | null = THEMEPARKS_PARKS.mk.entityId): ThemeParksChild {
  return { entityId, name, entityType, parentId, externalId: null, slug: null, location: null };
}
function childrenOf(kids: ThemeParksChild[], over: Partial<ThemeParksChildren> = {}): ThemeParksChildren {
  return { entityId: THEMEPARKS_PARKS.mk.entityId, name: "Magic Kingdom Park", entityType: "PARK", timeZone: "America/New_York", children: kids, droppedEntries: 0, ...over };
}
const FILLER = Array.from({ length: MIN_CHILDREN_FOR_DRIFT }, (_, i) => kid(`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, `Filler ${i}`));
const SAMPLE_ITEM: MappedCatalogItem = {
  category: "attraction", itemKey: "attraction:t", name: "Test Ride", parkId: "mk", entityType: "ATTRACTION",
  provider: [{ entityId: "11111111-1111-4111-8111-111111111111", providerName: "Test Ride" }],
};

export const DEV_CATALOG_MAPPING_CASES: Array<{ label: string; check: () => boolean }> = [
  { label: "mapping structure is valid (every catalog item has one disposition, UUIDs unique and well-formed)", check: () => validateCatalogMappingStructure().length === 0 },
  { label: "ambiguity: two exact provider candidates are never picked", check: () => matchCatalogNameToProvider("Test Ride", [kid("a", "Test Ride"), kid("b", "TEST RIDE!")], "ATTRACTION").kind === "ambiguous" },
  { label: "ambiguity: a near-name ('Living with the Land – Glimmering Greenhouses') is not an exact match", check: () => matchCatalogNameToProvider("Living with the Land", [kid("a", "Living with the Land – Glimmering Greenhouses")], "ATTRACTION").kind === "none" },
  { label: "type is part of identity: a RESTAURANT never matches an ATTRACTION name", check: () => matchCatalogNameToProvider("Test Ride", [kid("a", "Test Ride", "RESTAURANT")], "ATTRACTION").kind === "none" },
  { label: "14.8C: descriptor/diacritic-only dining matches are mapped (Garden Grill, Tusker House, Carnation Cafe, Hollywood Brown Derby) and ambiguous/absent ones stay unmapped", check: () =>
      (["epcot:Garden Grill", "ak:Tusker House", "disneyland:Carnation Cafe", "hs:Hollywood Brown Derby", "mk:Cosmic Ray's Starlight Cafe"] as const).every((k) => { const [p, n] = k.split(":"); return getCatalogProviderDisposition("dining", { name: n, parkId: p as ParkId }).disposition === "mapped"; }) &&
      (["epcot:Space 220", "disneyland:Tropical Hideaway", "epcot:Sunshine Seasons", "epcot:Katsura Grill", "disneyland:Rancho del Zocalo Restaurante"] as const).every((k) => { const [p, n] = k.split(":"); return getCatalogProviderDisposition("dining", { name: n, parkId: p as ParkId }).disposition === "unmapped"; }) },
  { label: "Living with the Land is explicitly unmapped with a reason", check: () => { const d = getCatalogProviderDisposition("attraction", { id: "epcot-living-with-the-land" }); return d.disposition === "unmapped" && d.reason.includes("ambiguous"); } },
  { label: "seasonal renames stay mapped (Jungle Cruise ↔ Jingle Cruise, Haunted Mansion Holiday)", check: () => getCatalogProviderDisposition("attraction", { id: "mk-jungle-cruise" }).disposition === "mapped" && getCatalogProviderDisposition("attraction", { id: "dl-haunted-mansion" }).disposition === "mapped" },
  { label: "multi-station railroad maps all three station entities", check: () => { const d = getCatalogProviderDisposition("attraction", { id: "mk-wdw-railroad" }); return d.disposition === "mapped" && d.provider.length === 3; } },
  { label: "experiences are unsupported (manual audit only), including every catalog entry", check: () => EXPERIENCE_PLACES.every((e) => getCatalogProviderDisposition("experience", { name: e.name, parkId: e.parkId }).disposition === "unsupported") },
  { label: "dining outside the parks is unsupported, not unmapped", check: () => { const d = getCatalogProviderDisposition("dining", { name: "Napa Rose" }); return d.disposition === "unsupported" && d.reason === "dining_outside_park"; } },
  { label: "unknown attraction id is unmapped, never unsupported or closed", check: () => getCatalogProviderDisposition("attraction", { id: "nope" }).disposition === "unmapped" },
  { label: "drift: missing mapped entity is reported on a reliable payload", check: () => { const v = verifyCatalogProviderIdentity("mk", childrenOf(FILLER), [SAMPLE_ITEM]); return v.reliable && v.findings.length === 1 && v.findings[0].kind === "entity_missing"; } },
  { label: "drift: present entity with changed type / parent is reported", check: () => {
      const id = SAMPLE_ITEM.provider[0].entityId;
      const t = verifyCatalogProviderIdentity("mk", childrenOf([...FILLER, kid(id, "Test Ride", "SHOW")]), [SAMPLE_ITEM]);
      const p = verifyCatalogProviderIdentity("mk", childrenOf([...FILLER, kid(id, "Test Ride", "ATTRACTION", "99999999-9999-4999-8999-999999999999")]), [SAMPLE_ITEM]);
      return t.findings[0]?.kind === "entity_type_changed" && p.findings[0]?.kind === "parent_changed";
    } },
  { label: "drift: a seasonal rename is informational, not drift", check: () => {
      const v = verifyCatalogProviderIdentity("mk", childrenOf([...FILLER, kid(SAMPLE_ITEM.provider[0].entityId, "Test Ride Holiday")]), [SAMPLE_ITEM]);
      return v.reliable && v.findings.length === 0 && v.nameChanges.length === 1;
    } },
  { label: "provider gap: null / small / partially-discarded / wrong-park payloads report nothing", check: () => {
      const bad = [verifyCatalogProviderIdentity("mk", null, [SAMPLE_ITEM]), verifyCatalogProviderIdentity("mk", childrenOf([kid("a", "x")]), [SAMPLE_ITEM]),
        verifyCatalogProviderIdentity("mk", childrenOf(FILLER, { droppedEntries: 1 }), [SAMPLE_ITEM]), verifyCatalogProviderIdentity("mk", childrenOf(FILLER, { entityId: THEMEPARKS_PARKS.epcot.entityId }), [SAMPLE_ITEM])];
      return bad.every((v) => !v.reliable && v.findings.length === 0 && v.limitations.length > 0);
    } },
  { label: "Queue-Times variant rows are not duplicated into provider mapping (Guardians stays one canonical id)", check: () => ATTRACTION_PROVIDER_MAPPING.filter((m) => m.id.startsWith("dca-guardians")).length === 1 },
];

export function runDevCatalogMappingCases(): string[] {
  return DEV_CATALOG_MAPPING_CASES.filter((c) => { try { return !c.check(); } catch { return true; } }).map((c) => c.label);
}
