/**
 * Mock Wait Times Data
 * Provides realistic sample data for development and testing.
 * In production, this would be replaced with real API data.
 *
 * Queue/repeating-cycle attractions only (Phase 12 boundary: discrete
 * scheduled performances are Entertainment) — no parades, fireworks,
 * character meets, galleries, trails, or play areas.
 * Structural catalog entries without a curated wait set `waitMins: null`
 * (unknown) until a live Queue-Times match overlays real data.
 */

import type { AttractionWait, ParkId, ResortId, WaitStatus } from "./types";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Helper to generate a recent ISO timestamp.
 * Creates timestamps within the last 5 minutes for realism.
 */
function recentTimestamp(minutesAgo: number = 0): string {
  const now = new Date();
  now.setMinutes(now.getMinutes() - minutesAgo);
  return now.toISOString();
}

/** Minimal definition used to build mock data. */
type RideDef = {
  id: string;
  name: string;
  land: string;
  /** Override default OPERATING status */
  status?: WaitStatus;
  /** Typical wait in minutes (null when non-OPERATING) */
  waitMins?: number | null;
  /**
   * Approved historical Entertainment→Attraction (Phase 12) reclassification
   * marker — see AttractionWait.reclassifiedFromEntertainment.
   */
  reclassifiedFromEntertainment?: true;
};

/** Expand a compact ride definition into a full AttractionWait object. */
function toAttractionWait(
  ride: RideDef,
  parkId: ParkId,
  resortId: ResortId,
  index: number,
): AttractionWait {
  const status: WaitStatus = ride.status ?? "OPERATING";
  return {
    id: ride.id,
    themeParksId: `TBD-${ride.id}`,
    name: ride.name,
    land: ride.land,
    resortId,
    parkId,
    status,
    // Omitted → 15-minute placeholder; an explicit null on an OPERATING
    // ride means "no known wait" and is preserved (UI renders "—").
    waitMins: status === "OPERATING" ? (ride.waitMins === undefined ? 15 : ride.waitMins) : null,
    // Mock data is DWP's own fallback wait, never live Queue-Times data.
    // liveWaitApi.ts's overlay explicitly sets "live" on any mock ride it
    // successfully matches to a live Queue-Times record.
    waitSource: "fallback",
    updatedAt: recentTimestamp(index % 5),
    ...(ride.reclassifiedFromEntertainment ? { reclassifiedFromEntertainment: true as const } : {}),
  };
}

// ---------------------------------------------------------------------------
// Disneyland Park — ALL ride attractions (35 rides)
// ---------------------------------------------------------------------------

const DISNEYLAND_RIDES: RideDef[] = [
  // ---- Main Street, U.S.A. ----
  {
    id: "dl-disneyland-railroad",
    name: "Disneyland Railroad",
    land: "Main Street, U.S.A.",
    waitMins: 10,
  },
  // ---- Adventureland ----
  {
    id: "dl-enchanted-tiki-room",
    name: "Enchanted Tiki Room",
    land: "Adventureland",
    // Structural entry: no curated wait (unknown, not a fake default) until live data overlays one.
    waitMins: null,
    reclassifiedFromEntertainment: true,
  },
  {
    id: "dl-indiana-jones",
    name: "Indiana Jones\u2122 Adventure",
    land: "Adventureland",
    waitMins: 90,
  },
  {
    id: "dl-jungle-cruise",
    name: "Jungle Cruise",
    land: "Adventureland",
    waitMins: 45,
  },

  // ---- New Orleans Square ----
  // Seasonal overlay: Haunted Mansion Holiday (same ride, not a separate entry)
  {
    id: "dl-haunted-mansion",
    name: "Haunted Mansion",
    land: "New Orleans Square",
    waitMins: 55,
  },
  {
    id: "dl-pirates",
    name: "Pirates of the Caribbean",
    land: "New Orleans Square",
    waitMins: 25,
  },

  // ---- Bayou Country ----
  {
    id: "dl-davy-crockett-canoes",
    name: "Davy Crockett\u2019s Explorer Canoes",
    land: "Bayou Country",
    waitMins: 30,
  },
  {
    id: "dl-pooh",
    name: "The Many Adventures of Winnie the Pooh",
    land: "Bayou Country",
    waitMins: 35,
  },
  {
    id: "dl-tianas-bayou",
    name: "Tiana\u2019s Bayou Adventure",
    land: "Bayou Country",
    waitMins: 85,
  },

  // ---- Star Wars: Galaxy's Edge ----
  {
    id: "dl-rise-of-resistance",
    name: "Star Wars: Rise of the Resistance",
    land: "Star Wars: Galaxy\u2019s Edge",
    waitMins: 80,
  },
  {
    id: "dl-smugglers-run",
    name: "Millennium Falcon: Smugglers Run",
    land: "Star Wars: Galaxy\u2019s Edge",
    waitMins: 60,
  },

  // ---- Frontierland ----
  {
    id: "dl-big-thunder",
    name: "Big Thunder Mountain Railroad",
    land: "Frontierland",
    waitMins: 50,
  },
  {
    id: "dl-mark-twain",
    name: "Mark Twain Riverboat",
    land: "Frontierland",
    waitMins: 10,
  },
  {
    id: "dl-sailing-ship-columbia",
    name: "Sailing Ship Columbia",
    land: "Frontierland",
    status: "CLOSED", // seasonal operation
    waitMins: null,
  },

  // ---- Fantasyland ----
  {
    id: "dl-alice-wonderland",
    name: "Alice in Wonderland",
    land: "Fantasyland",
    waitMins: 30,
  },
  {
    id: "dl-casey-jr",
    name: "Casey Jr. Circus Train",
    land: "Fantasyland",
    waitMins: 20,
  },
  {
    id: "dl-dumbo",
    name: "Dumbo the Flying Elephant",
    land: "Fantasyland",
    waitMins: 25,
  },
  {
    id: "dl-its-a-small-world",
    name: "\"it's a small world\"",
    land: "Fantasyland",
    waitMins: 20,
  },
  {
    id: "dl-king-arthur-carrousel",
    name: "King Arthur Carrousel",
    land: "Fantasyland",
    waitMins: 10,
  },
  {
    id: "dl-mad-tea-party",
    name: "Mad Tea Party",
    land: "Fantasyland",
    waitMins: 20,
  },
  {
    id: "dl-matterhorn",
    name: "Matterhorn Bobsleds",
    land: "Fantasyland",
    waitMins: 75,
  },
  {
    id: "dl-mr-toads-wild-ride",
    name: "Mr. Toad\u2019s Wild Ride",
    land: "Fantasyland",
    waitMins: 35,
  },
  {
    id: "dl-peter-pan",
    name: "Peter Pan\u2019s Flight",
    land: "Fantasyland",
    waitMins: 55,
  },
  {
    id: "dl-pinocchio",
    name: "Pinocchio\u2019s Daring Journey",
    land: "Fantasyland",
    waitMins: 15,
  },
  {
    id: "dl-snow-white",
    name: "Snow White\u2019s Enchanted Wish",
    land: "Fantasyland",
    waitMins: 30,
  },
  {
    id: "dl-storybook-land",
    name: "Storybook Land Canal Boats",
    land: "Fantasyland",
    waitMins: 20,
  },

  // ---- Mickey's Toontown ----
  {
    id: "dl-gadgetcoaster",
    name: "Chip \u2019n\u2019 Dale\u2019s GADGETcoaster",
    land: "Mickey\u2019s Toontown",
    waitMins: 25,
  },
  {
    id: "dl-runaway-railway",
    name: "Mickey & Minnie\u2019s Runaway Railway",
    land: "Mickey\u2019s Toontown",
    waitMins: 65,
  },
  {
    id: "dl-roger-rabbit",
    name: "Roger Rabbit\u2019s Car Toon Spin",
    land: "Mickey\u2019s Toontown",
    waitMins: 35,
  },

  // ---- Tomorrowland ----
  {
    id: "dl-astro-orbitor",
    name: "Astro Orbitor",
    land: "Tomorrowland",
    waitMins: 20,
  },
  {
    id: "dl-autopia",
    name: "Autopia",
    land: "Tomorrowland",
    waitMins: 30,
  },
  {
    id: "dl-buzz-lightyear",
    name: "Buzz Lightyear Astro Blasters",
    land: "Tomorrowland",
    waitMins: 35,
  },
  {
    id: "dl-disneyland-monorail",
    name: "Disneyland Monorail",
    land: "Tomorrowland",
    waitMins: 10,
  },
  {
    id: "dl-finding-nemo",
    name: "Finding Nemo Submarine Voyage",
    land: "Tomorrowland",
    status: "DOWN",
    waitMins: null,
  },
  {
    id: "dl-space-mountain",
    name: "Space Mountain",
    land: "Tomorrowland",
    waitMins: 65,
  },
  {
    id: "dl-star-tours",
    name: "Star Tours \u2013 The Adventures Continue",
    land: "Tomorrowland",
    waitMins: 30,
  },
];

// ---------------------------------------------------------------------------
// Disney California Adventure — ALL ride attractions (19 rides)
// ---------------------------------------------------------------------------

const DCA_RIDES: RideDef[] = [
  // ---- Avengers Campus ----
  {
    id: "dca-guardians",
    name: "Guardians of the Galaxy \u2013 Mission: BREAKOUT!",
    land: "Avengers Campus",
    waitMins: 60,
  },
  {
    id: "dca-webslingers",
    name: "WEB SLINGERS: A Spider-Man Adventure",
    land: "Avengers Campus",
    waitMins: 70,
  },

  // ---- Cars Land ----
  {
    id: "dca-luigis",
    name: "Luigi\u2019s Rollickin\u2019 Roadsters",
    land: "Cars Land",
    status: "DOWN",
    waitMins: null,
  },
  {
    id: "dca-maters",
    name: "Mater\u2019s Junkyard Jamboree",
    land: "Cars Land",
    waitMins: 25,
  },
  {
    id: "dca-radiator-springs",
    name: "Radiator Springs Racers",
    land: "Cars Land",
    waitMins: 90,
  },

  // ---- Pixar Pier ----
  {
    id: "dca-incredicoaster",
    name: "Incredicoaster",
    land: "Pixar Pier",
    waitMins: 55,
  },
  {
    id: "dca-inside-out",
    name: "Inside Out Emotional Whirlwind",
    land: "Pixar Pier",
    waitMins: 15,
  },
  {
    id: "dca-jessies-carousel",
    name: "Jessie\u2019s Critter Carousel",
    land: "Pixar Pier",
    waitMins: 10,
  },
  {
    id: "dca-pixar-pal-a-round-swinging",
    name: "Pixar Pal-A-Round - Swinging",
    land: "Pixar Pier",
    waitMins: 25,
  },
  {
    id: "dca-pixar-pal-a-round-non-swinging",
    name: "Pixar Pal-A-Round \u2013 Non-Swinging", // en-dash matches Queue-Times feed
    land: "Pixar Pier",
    waitMins: 20,
  },
  {
    id: "dca-toy-story-midway",
    name: "Toy Story Midway Mania!",
    land: "Pixar Pier",
    waitMins: 65,
  },

  // ---- Grizzly Peak ----
  {
    id: "dca-grizzly-river",
    name: "Grizzly River Run",
    land: "Grizzly Peak",
    status: "CLOSED", // seasonal / weather-dependent
    waitMins: null,
  },
  {
    id: "dca-soarin",
    name: "Soarin\u2019 Across America",
    land: "Grizzly Peak",
    waitMins: 40,
  },

  // ---- Hollywood Land ----
  {
    id: "dca-turtle-talk-with-crush",
    name: "Turtle Talk with Crush",
    land: "Hollywood Land",
    // Structural entry: no curated wait (unknown, not a fake default) until live data overlays one.
    waitMins: null,
    reclassifiedFromEntertainment: true,
  },
  {
    id: "dca-monsters-inc",
    name: "Monsters, Inc. Mike & Sulley to the Rescue!",
    land: "Hollywood Land",
    waitMins: 20,
  },

  // ---- Paradise Gardens Park ----
  {
    id: "dca-golden-zephyr",
    name: "Golden Zephyr",
    land: "Paradise Gardens Park",
    waitMins: 15,
  },
  {
    id: "dca-goofy-sky-school",
    name: "Goofy\u2019s Sky School",
    land: "Paradise Gardens Park",
    waitMins: 35,
  },
  {
    id: "dca-jumpin-jellyfish",
    name: "Jumpin\u2019 Jellyfish",
    land: "Paradise Gardens Park",
    waitMins: 15,
  },
  {
    id: "dca-little-mermaid",
    name: "The Little Mermaid ~ Ariel\u2019s Undersea Adventure",
    land: "Paradise Gardens Park",
    waitMins: 10,
  },
  {
    id: "dca-silly-symphony-swings",
    name: "Silly Symphony Swings",
    land: "Paradise Gardens Park",
    waitMins: 20,
  },
];

// ---------------------------------------------------------------------------
// Walt Disney World — Magic Kingdom (23 rides)
// ---------------------------------------------------------------------------

const MK_RIDES: RideDef[] = [
  // ---- Main Street, U.S.A. ----
  {
    id: "mk-wdw-railroad",
    name: "Walt Disney World Railroad",
    land: "Main Street, U.S.A.",
    waitMins: 10,
  },

  // ---- Adventureland ----
  {
    id: "mk-enchanted-tiki-room",
    name: "Enchanted Tiki Room",
    land: "Adventureland",
    // Structural entry: no curated wait (unknown, not a fake default) until live data overlays one.
    waitMins: null,
    reclassifiedFromEntertainment: true,
  },
  {
    id: "mk-jungle-cruise",
    name: "Jungle Cruise",
    land: "Adventureland",
    waitMins: 45,
  },
  {
    id: "mk-pirates",
    name: "Pirates of the Caribbean",
    land: "Adventureland",
    waitMins: 35,
  },
  {
    id: "mk-magic-carpets",
    name: "Magic Carpets of Aladdin",
    land: "Adventureland",
    waitMins: 20,
  },

  // ---- Frontierland ----
  {
    id: "mk-country-bear-musical-jamboree",
    name: "Country Bear Musical Jamboree",
    land: "Frontierland",
    // Structural entry: no curated wait (unknown, not a fake default) until live data overlays one.
    waitMins: null,
    reclassifiedFromEntertainment: true,
  },
  {
    id: "mk-tianas-bayou",
    name: "Tiana\u2019s Bayou Adventure",
    land: "Frontierland",
    waitMins: 75,
  },
  {
    id: "mk-big-thunder",
    name: "Big Thunder Mountain Railroad",
    land: "Frontierland",
    waitMins: 45,
  },

  // ---- Liberty Square ----
  {
    id: "mk-hall-of-presidents",
    name: "The Hall of Presidents",
    land: "Liberty Square",
    // Structural entry: no curated wait (unknown, not a fake default) until live data overlays one.
    waitMins: null,
  },
  {
    id: "mk-haunted-mansion",
    name: "Haunted Mansion",
    land: "Liberty Square",
    waitMins: 50,
  },

  // ---- Fantasyland ----
  {
    id: "mk-enchanted-tales-with-belle",
    name: "Enchanted Tales with Belle",
    land: "Fantasyland",
    // Structural entry: no curated wait (unknown, not a fake default) until live data overlays one.
    waitMins: null,
  },
  {
    id: "mk-mickeys-philharmagic",
    name: "Mickey's PhilharMagic",
    land: "Fantasyland",
    // Structural entry: no curated wait (unknown, not a fake default) until live data overlays one.
    waitMins: null,
    reclassifiedFromEntertainment: true,
  },
  {
    id: "mk-its-a-small-world",
    name: "\"it's a small world\"",
    land: "Fantasyland",
    waitMins: 20,
  },
  {
    id: "mk-peter-pan",
    name: "Peter Pan\u2019s Flight",
    land: "Fantasyland",
    waitMins: 60,
  },
  {
    id: "mk-dumbo",
    name: "Dumbo the Flying Elephant",
    land: "Fantasyland",
    waitMins: 30,
  },
  {
    id: "mk-pooh",
    name: "The Many Adventures of Winnie the Pooh",
    land: "Fantasyland",
    waitMins: 35,
  },
  {
    id: "mk-mad-tea-party",
    name: "Mad Tea Party",
    land: "Fantasyland",
    waitMins: 20,
  },
  {
    id: "mk-carrousel",
    name: "Prince Charming Regal Carrousel",
    land: "Fantasyland",
    waitMins: 15,
  },
  {
    id: "mk-barnstormer",
    name: "The Barnstormer",
    land: "Fantasyland",
    waitMins: 30,
  },
  {
    id: "mk-seven-dwarfs-mine-train",
    name: "Seven Dwarfs Mine Train",
    land: "Fantasyland",
    waitMins: 85,
  },
  {
    id: "mk-little-mermaid",
    name: "Under the Sea \u2013 Journey of the Little Mermaid",
    land: "Fantasyland",
    waitMins: 20,
  },

  // ---- Tomorrowland ----
  {
    id: "mk-tron",
    name: "TRON Lightcycle / Run",
    land: "Tomorrowland",
    waitMins: 90,
  },
  {
    id: "mk-space-mountain",
    name: "Space Mountain",
    land: "Tomorrowland",
    waitMins: 70,
  },
  {
    id: "mk-buzz-lightyear",
    name: "Buzz Lightyear\u2019s Space Ranger Spin",
    land: "Tomorrowland",
    waitMins: 35,
  },
  {
    id: "mk-tomorrowland-speedway",
    name: "Tomorrowland Speedway",
    land: "Tomorrowland",
    waitMins: 30,
  },
  {
    id: "mk-peoplemover",
    name: "Tomorrowland Transit Authority PeopleMover",
    land: "Tomorrowland",
    waitMins: 10,
  },
  {
    id: "mk-astro-orbiter",
    name: "Astro Orbiter",
    land: "Tomorrowland",
    waitMins: 20,
  },
  {
    id: "mk-carousel-of-progress",
    name: "Walt Disney\u2019s Carousel of Progress",
    land: "Tomorrowland",
    // Planned closure beginning 2026-07-06, expected back in 2027 \u2014 see
    // PLANNED_CLOSURES in plannedClosures.ts. Mirrored here so the raw
    // mock fallback (used when live data is unavailable) doesn't show
    // this as an open 5-minute attraction while the closure is active.
    status: "CLOSED",
    waitMins: null,
  },
];

// ---------------------------------------------------------------------------
// Walt Disney World — EPCOT (9 rides)
// ---------------------------------------------------------------------------

const EPCOT_RIDES: RideDef[] = [
  // ---- World Discovery ----
  {
    id: "epcot-guardians",
    name: "Guardians of the Galaxy: Cosmic Rewind",
    land: "World Discovery",
    waitMins: 85,
  },
  {
    id: "epcot-test-track",
    name: "Test Track",
    land: "World Discovery",
    status: "CLOSED",
    waitMins: null,
  },
  {
    id: "epcot-mission-space",
    name: "Mission: SPACE",
    land: "World Discovery",
    waitMins: 35,
  },

  // ---- World Nature ----
  {
    id: "epcot-turtle-talk-with-crush",
    name: "Turtle Talk with Crush",
    land: "World Nature",
    // Structural entry: no curated wait (unknown, not a fake default) until live data overlays one.
    waitMins: null,
    reclassifiedFromEntertainment: true,
  },
  {
    id: "epcot-soarin",
    name: "Soarin\u2019 Across America",
    land: "World Nature",
    waitMins: 40,
  },
  {
    id: "epcot-living-with-the-land",
    name: "Living with the Land",
    land: "World Nature",
    waitMins: 25,
  },

  // ---- World Celebration ----
  {
    id: "epcot-spaceship-earth",
    name: "Spaceship Earth",
    land: "World Celebration",
    waitMins: 20,
  },
  {
    id: "epcot-figment",
    name: "Journey Into Imagination With Figment",
    land: "World Celebration",
    waitMins: 25,
  },

  // ---- World Showcase ----
  {
    id: "epcot-gran-fiesta-tour",
    name: "Gran Fiesta Tour Starring The Three Caballeros",
    land: "World Showcase",
    waitMins: 15,
  },
  {
    id: "epcot-frozen",
    name: "Frozen Ever After",
    land: "World Showcase",
    waitMins: 55,
  },
  {
    id: "epcot-remys",
    name: "Remy\u2019s Ratatouille Adventure",
    land: "World Showcase",
    waitMins: 35,
  },
];

// ---------------------------------------------------------------------------
// Walt Disney World — Hollywood Studios (9 rides)
// ---------------------------------------------------------------------------

const HS_RIDES: RideDef[] = [
  // ---- Hollywood Boulevard ----
  {
    id: "hs-tower-of-terror",
    name: "The Twilight Zone Tower of Terror",
    land: "Sunset Boulevard",
    waitMins: 50,
  },
  {
    id: "hs-runaway-railway",
    name: "Mickey \u0026 Minnie\u2019s Runaway Railway",
    land: "Hollywood Boulevard",
    waitMins: 45,
  },

  // ---- Echo Lake ----
  {
    id: "hs-star-tours",
    name: "Star Tours \u2013 The Adventures Continue",
    land: "Echo Lake",
    waitMins: 40,
  },

  // ---- Star Wars: Galaxy's Edge ----
  {
    id: "hs-rise-of-resistance",
    name: "Star Wars: Rise of the Resistance",
    land: "Star Wars: Galaxy\u2019s Edge",
    waitMins: 75,
  },
  {
    id: "hs-smugglers-run",
    name: "Millennium Falcon: Smugglers Run",
    land: "Star Wars: Galaxy\u2019s Edge",
    waitMins: 55,
  },

  // ---- Toy Story Land ----
  {
    id: "hs-slinky-dog",
    name: "Slinky Dog Dash",
    land: "Toy Story Land",
    waitMins: 80,
  },
  {
    id: "hs-toy-story-mania",
    name: "Toy Story Mania!",
    land: "Toy Story Land",
    waitMins: 50,
  },
  {
    id: "hs-alien-swirling-saucers",
    name: "Alien Swirling Saucers",
    land: "Toy Story Land",
    waitMins: 25,
  },

  // ---- Sunset Boulevard ----
  {
    id: "hs-rock-n-roller-coaster",
    name: "Rock 'n' Roller Coaster Starring The Muppets",
    land: "Sunset Boulevard",
    waitMins: 60,
  },
];

// ---------------------------------------------------------------------------
// Walt Disney World — Animal Kingdom (8 rides)
// ---------------------------------------------------------------------------

const AK_RIDES: RideDef[] = [
  // ---- Pandora – The World of Avatar ----
  {
    id: "ak-flight-of-passage",
    name: "Avatar Flight of Passage",
    land: "Pandora \u2013 The World of Avatar",
    waitMins: 90,
  },
  {
    id: "ak-navi-river",
    name: "Na\u2019vi River Journey",
    land: "Pandora \u2013 The World of Avatar",
    waitMins: 40,
  },

  // ---- Africa ----
  {
    id: "ak-kilimanjaro",
    name: "Kilimanjaro Safaris",
    land: "Africa",
    waitMins: 25,
  },

  // ---- Asia ----
  {
    id: "ak-expedition-everest",
    name: "Expedition Everest",
    land: "Asia",
    waitMins: 60,
  },
  {
    id: "ak-kali-river",
    name: "Kali River Rapids",
    land: "Asia",
    waitMins: 40,
  },

  // ---- Africa ----
  {
    id: "ak-wildlife-express",
    name: "Wildlife Express Train",
    land: "Africa",
    waitMins: 10,
  },

  // ---- Discovery Island ----
  // Dec 2026 reclassification (Phase 12 precedent: Tiki Room, PhilharMagic, Country Bear, Turtle Talk): a repeating-cycle theater
  // experience, not a discrete scheduled show. Queue-Times park 8, ride 14943 (matched by exact name; wait/status are provider data).
  // ThemeParks ATTRACTION 1b15c77b-0311-4171-8e59-7f38e6d60754 lives in themeParksCatalogMapping.ts.
  {
    id: "ak-zootopia-better-zoogether",
    name: "Zootopia: Better Zoogether!",
    land: "Discovery Island",
    // Structural entry: no curated wait (unknown, not a fake default) until live data overlays one.
    waitMins: null,
    reclassifiedFromEntertainment: true,
  },
];

// ---------------------------------------------------------------------------
// Exported mock data — same shape the UI already consumes
// ---------------------------------------------------------------------------

/**
 * Mock attraction wait time data for Disneyland Resort and Walt Disney World.
 * Includes a mix of operating, down, and closed attractions.
 *
 * DLR — Disneyland Park:               35 rides
 * DLR — Disney California Adventure:   19 rides
 * WDW — Magic Kingdom:                 23 rides
 * WDW — EPCOT:                         10 rides
 * WDW — Hollywood Studios:              9 rides
 * WDW — Animal Kingdom:                 7 rides
 */
export const mockAttractionWaits: AttractionWait[] = [
  ...DISNEYLAND_RIDES.map((r, i) => toAttractionWait(r, "disneyland", "DLR", i)),
  ...DCA_RIDES.map((r, i) => toAttractionWait(r, "dca", "DLR", i)),
  ...MK_RIDES.map((r, i) => toAttractionWait(r, "mk", "WDW", i)),
  ...EPCOT_RIDES.map((r, i) => toAttractionWait(r, "epcot", "WDW", i)),
  ...HS_RIDES.map((r, i) => toAttractionWait(r, "hs", "WDW", i)),
  ...AK_RIDES.map((r, i) => toAttractionWait(r, "ak", "WDW", i)),
];
