/**
 * tomHelpContent.ts — Phase 10.4.4 Tom Full Help Guide content
 *
 * Plain data describing each section of /tom/help. Kept separate from the
 * page component so future phases can add a section, tweak a description, or
 * add/remove example questions by editing this list only — no page layout
 * changes required.
 *
 * Documents only currently implemented, user-facing Tom capabilities. Tom
 * answers questions; it never edits the planner, makes recommendations, or
 * links Disney accounts.
 */

export interface TomHelpSection {
  /** Anchor id, also used as the React key and table-of-contents target. */
  id: string;
  title: string;
  /** Small decorative emoji shown next to the section heading. */
  icon: string;
  paragraphs?: string[];
  bullets?: string[];
  /** Representative example questions — users can ask naturally; these are illustrative, not exact syntax. */
  examples?: string[];
  /** Decorative emoji prefixed to this section's example chips, when one fits the topic without adding clutter. */
  chipIcon?: string;
  /** Marks this section as the start of a new conceptual group in the two-column capability index (visual only — doesn't affect section rendering or anchors). */
  navGroupStart?: boolean;
}

export const TOM_HELP_SECTIONS: TomHelpSection[] = [
  {
    id: "about-tom",
    title: "About Tom",
    icon: "🤖",
    paragraphs: [
      "Tom Morrow is Disney Wait Planner's AI assistant, inspired by Disney's classic futuristic character of the same name. Tom answers questions about Disney parks, attractions, dining, entertainment, experiences, wait times, and news, and can also answer read-only questions about your local trip planner.",
      "You can talk to Tom in Ask Tom on this site or on Discord, but they don't support all the same things — see Ask Tom and Discord below. Unless it says otherwise, this guide describes Ask Tom.",
      "This guide is the full reference for what Tom can currently do. For a quick in-chat reference with clickable examples, use the Help button in the Ask Tom chat window.",
    ],
  },
  {
    id: "getting-started",
    title: "Getting Started",
    icon: "🚀",
    paragraphs: [
      "Ask Tom naturally, the way you'd ask a person — there's no required command syntax. Every example question in this guide is representative, not an exact script; you can phrase things however feels natural.",
      "You don't need to repeat yourself every time. Tom remembers the current conversation, so you can ask natural follow-up questions — for example, after asking \"What time is Space Mountain?\" you could just ask \"What else do I have planned that day?\"",
      "Tom understands common Disney park abbreviations and aliases, like MK, EPCOT, DHS, DAK, DLR, and DCA.",
      "Use New Chat in the Ask Tom header anytime you want to start a fresh conversation.",
    ],
    examples: ["What's new at Magic Kingdom?", "What do I have planned today?"],
  },
  {
    id: "disney-information",
    title: "Disney Information",
    icon: "🏰",
    navGroupStart: true,
    paragraphs: [
      "Tom can answer general Disney questions spanning parks, lands, attractions, wait times, dining, entertainment, experiences, and news. The sections below break these down by category.",
      "Tom can also tell you where to find a known attraction, dining location, or experience, whether it's inside a park or elsewhere at Disney.",
    ],
    examples: [
      "Where is Radiator Springs Racers?",
      "What land is Mr. Toad's Wild Ride in?",
      "Where is Guardians of the Galaxy: Cosmic Rewind?",
      "What land is Savi's Workshop in?",
    ],
    chipIcon: "🗺️",
  },
  {
    id: "parks-lands",
    title: "Parks & Lands",
    icon: "🗺️",
    paragraphs: ["Ask about parks and themed lands at Disneyland Resort and Walt Disney World."],
    examples: ["What's new at Magic Kingdom?", "EPCOT updates", "What's new at Galaxy's Edge?"],
  },
  {
    id: "attractions",
    title: "Attractions",
    icon: "🎢",
    paragraphs: ["Ask about specific rides and attractions, including what to expect."],
    examples: ["Tell me about Expedition Everest.", "Tell me about Rise of the Resistance."],
    chipIcon: "🎢",
  },
  {
    id: "wait-times",
    title: "Wait Times",
    icon: "⏱️",
    paragraphs: [
      "Ask about current wait times and whether an attraction is operating. If a name exists in more than one park, Tom may ask which park you mean.",
      "Follow up to switch parks or attractions without repeating the whole question.",
    ],
    examples: [
      "Wait for Rise of the Resistance",
      "What's the wait for Space Mountain?",
      "What about at Disneyland?",
      "And Big Thunder?",
    ],
    chipIcon: "⏱️",
  },
  {
    id: "dining",
    title: "Dining",
    icon: "🍽️",
    paragraphs: ["Ask about Disney dining options and specific restaurants."],
    examples: ["What's good to eat at EPCOT?", "Tell me about Oga's Cantina."],
    chipIcon: "🍽️",
  },
  {
    id: "entertainment",
    title: "Entertainment",
    icon: "🎆",
    paragraphs: [
      "Ask about shows, parades, and fireworks. Tom can tell you what Disney Wait Planner lists for a park today, with showtimes where they are available, or give you the full listing.",
      "Today's showtimes are for today only. A show with no times is not necessarily cancelled, and a closed status or a provider outage does not confirm it has ended.",
    ],
    examples: [
      "What entertainment is at EPCOT today?",
      "Give me the full entertainment list for EPCOT.",
      "What about Disneyland?",
      "What time is Luminous today?",
      "What entertainment is at Magic Kingdom?",
      "Tell me about Fantasmic.",
      "What seasonal entertainment does Magic Kingdom have?",
      "What does Disney California Adventure do for the holidays?",
    ],
    chipIcon: "🎆",
  },
  {
    id: "seasonal-events",
    title: "Seasonal Events",
    icon: "🎃",
    paragraphs: [
      "Ask about festivals, holiday seasons, and special ticketed parties: their dates, a particular year, the shows associated with them, and whether they are included with park admission or need a separate ticket.",
      "Tom only states dates that have been announced and recorded. It does not assume an event repeats on the same dates next year.",
    ],
    examples: [
      "When is the EPCOT Festival of the Arts in 2027?",
      "Is Jollywood Nights a separate ticket event?",
      "Is there a Christmas party at Magic Kingdom tonight?",
      "What about tomorrow?",
    ],
    chipIcon: "🎃",
  },
  {
    id: "performance-schedules",
    title: "Official Performance Schedules",
    icon: "🎤",
    paragraphs: [
      "For some festival offerings — such as Candlelight Processional, the Disney on Broadway Concert Series, and the Garden Rocks and Eat to the Beat concert series — Tom can use Disney's published schedules: performance dates, times, and narrators or performers, including earlier dates in a recorded season.",
      "Some schedules publish dates without times. If no schedule is recorded for a date or season, Tom can't confirm it either way.",
      "Include the year when asking about a past date; a date without one is usually read as the next one coming up.",
    ],
    examples: [
      "Who is narrating Candlelight Processional on December 1, 2026?",
      "What about December 5, 2026?",
      "When is Disney on Broadway on February 14, 2027?",
      "What about February 20, 2027?",
      "Show me the full Disney on Broadway schedule.",
    ],
    chipIcon: "🎤",
  },
  {
    id: "park-hours",
    title: "Park Hours",
    icon: "🕘",
    paragraphs: [
      "Ask for a park's hours today or on a specific date, including early entry, extended hours, and ticketed event windows when they are published. Later dates may not be published yet.",
    ],
    examples: [
      "What time does Magic Kingdom close today?",
      "Is there early entry at Hollywood Studios tomorrow?",
      "Are there extended hours at EPCOT on Friday?",
      "What about Animal Kingdom?",
    ],
    chipIcon: "🕘",
  },
  {
    id: "experiences",
    title: "Experiences",
    icon: "✨",
    paragraphs: [
      "Ask about experiences — hands-on activities like Savi's Workshop, Droid Depot, and Bibbidi Bobbidi Boutique — including where they are, and which ones are at a given park or resort.",
    ],
    examples: [
      "What Experiences are in Hollywood Studios?",
      "What Experiences are at Disneyland?",
      "Tell me about Bibbidi Bobbidi Boutique.",
      "Tell me about Savi's Workshop.",
    ],
    chipIcon: "✨",
  },
  {
    id: "disney-news",
    title: "Disney News",
    icon: "📰",
    paragraphs: ["Ask about the latest Disney, Star Wars, and Marvel news."],
    examples: ["What's the latest Star Wars news?", "What's the latest Marvel news?", "Disney Parks Blog news"],
    chipIcon: "📰",
  },
  {
    id: "planner",
    title: "Planner",
    icon: "📅",
    navGroupStart: true,
    paragraphs: [
      "Tom can answer questions about your local planner, but can't make changes to it. Tom understands your itinerary information, including plans, Lightning Lane, dining, entertainment, experiences, conflicts, repeats, lands, and park assignments.",
      "When a saved day has plans at more than one park, Tom can name the other parks alongside the day's assigned park.",
      "Tom also understands common Disney abbreviations and aliases when looking things up — for example MK, EPCOT, DHS, DAK, DLR, and DCA. These are just examples, not a complete list.",
    ],
    bullets: [
      "Trip itinerary summaries",
      "Individual day summaries",
      "Item day/time lookups — when a specific saved item is scheduled",
      "Category summaries — attractions, dining, entertainment, and experiences you have planned",
      "Land-scoped lookups — what you have planned in a given land",
      "Park assignment lookups — which park a given day visits",
      "Park-to-day lookups — which day a given park falls on",
      "Conflicts between plans and Lightning selections",
      "Repeated items across days",
    ],
    examples: [
      "What do I have planned today?",
      "What are my plans for Day 2?",
      "What day is my Space Mountain Lightning Lane?",
      "What attractions do I have?",
      "What dining do I have?",
      "What entertainment do I have?",
      "What Experiences do I have planned?",
      "What do I have planned in Tomorrowland?",
      "What am I doing in Galaxy's Edge?",
      "Which plans are in Fantasyland?",
      "What park am I visiting on Day 3?",
      "What day is Magic Kingdom?",
      "What Lightning selections do I have?",
      "Do I have any conflicts?",
      "What am I repeating?",
    ],
    chipIcon: "📅",
  },
  {
    id: "planner-analytics",
    title: "Planner Analytics",
    icon: "📊",
    paragraphs: [
      "Tom can look across your itinerary to answer questions like which day has the most or fewest activities, what's first or last on a day, your earliest or latest activity, and what comes before or after a specific saved item.",
      "Tom uses what's actually saved in your planner rather than filling in missing details. If the same item appears more than once, Tom may ask which one you mean.",
    ],
    examples: [
      "Which day has the most planned?",
      "Which day has the fewest things planned?",
      "What's the first activity on Day 2?",
      "What's my last dining item on Day 4?",
      "What's my earliest activity?",
      "What's my latest activity?",
      "What comes after Space Mountain?",
      "What comes before Fantasmic!?",
    ],
    chipIcon: "📊",
  },
  {
    id: "follow-ups",
    title: "Follow-Up Questions",
    icon: "🔁",
    navGroupStart: true,
    paragraphs: [
      "Within one conversation, Tom can carry over the subject, date, or park you were asking about, so you can change just the part that's different. If Tom picks up the wrong thing, name it again.",
    ],
    examples: [
      "What are EPCOT's hours today?",
      "What about tomorrow?",
      "What about Magic Kingdom?",
      "Who is performing in Disney on Broadway on February 14, 2027?",
      "What about February 20?",
    ],
    chipIcon: "🔁",
  },
  {
    id: "ask-tom-and-discord",
    title: "Ask Tom and Discord",
    icon: "💬",
    paragraphs: [
      "Live wait questions and their follow-ups work in both Ask Tom and Discord.",
      "Today's entertainment listings, seasonal events, official performance schedules, and park hours from Disney Wait Planner data are Ask Tom features, so don't expect the same answers in Discord. Questions about your planner also need Ask Tom.",
    ],
  },
  {
    id: "sources",
    title: "Sources & Availability",
    icon: "🔗",
    paragraphs: [
      "Answers that use live provider data credit it by name, with links — ThemeParks.wiki for showtimes and park hours, Queue-Times for wait times. Answers from Disney's published schedules or recorded event dates don't carry a provider credit.",
      "Live information can be delayed, incomplete, or temporarily unavailable. When Tom can't confirm something, treat it as unknown rather than as a no, and check Disney's official site or app for time-sensitive plans.",
    ],
  },
  {
    id: "privacy",
    title: "Privacy",
    icon: "🔒",
    bullets: [
      "Your planner stays local-first, on this device.",
      "Only a compact, read-only planner summary is sent to Tom.",
      "Tom cannot modify your planner data.",
    ],
  },
  {
    id: "current-limitations",
    title: "Current Limitations",
    icon: "⚠️",
    paragraphs: ["Tom cannot currently:"],
    bullets: [
      "Add, edit, or move planner items",
      "Optimize itineraries",
      "Synchronize with Disney accounts",
      "Give provider showtimes for a future date (only published official schedules cover future performances)",
      "Predict future wait times or check reservation availability",
    ],
  },
  {
    id: "tips",
    title: "Tips",
    icon: "💡",
    bullets: [
      "Ask naturally — exact wording doesn't matter, and these examples are just starting points.",
      "Start a New Chat anytime for a clean conversation.",
      "Use common abbreviations like MK, EPCOT, DHS, DAK, DLR, and DCA — Tom understands them.",
      "Open Help in the Ask Tom chat window for one-click example prompts you can edit before sending.",
    ],
  },
];
