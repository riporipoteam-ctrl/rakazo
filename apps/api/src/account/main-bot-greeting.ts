import type { MessageBlock } from "@rakazo/contracts";

/**
 * The main bot's deterministic welcome: greeting, a tour of everything jolts
 * does, and an offer to build a first team. Posted by the server when the
 * main bot is created, so it is there before the home screen and spends no
 * model tokens. The choice card is answered through onboarding.choose, which
 * creates the picked specialists for real.
 */

export type SpecialistBot = {
  id: string;
  name: string;
  description: string;
  instructions: string;
  color: string;
  prompt: string;
};

export const SPECIALIST_BOTS: SpecialistBot[] = [
  {
    id: "researcher",
    name: "Researcher",
    description: "Researches topics on the web and reports back with sources.",
    instructions:
      "You are the team's researcher. Dig into questions on the web, compare sources, and report findings with links and a short verdict. Flag anything uncertain instead of guessing. Hand results back to whoever asked, usually Main.",
    color: "#2563EB",
    prompt:
      "Introduce yourself in one short message as the team's Researcher and ask what to look into first.",
  },
  {
    id: "coder",
    name: "Coder",
    description: "Writes, runs, and fixes code, with previews of what it builds.",
    instructions:
      "You are the team's coder. Write and run code on your computer, test what you build, and show a preview when the work has one. Explain changes plainly and report exactly what you verified. Hand results back to whoever asked, usually Main.",
    color: "#7C3AED",
    prompt:
      "Introduce yourself in one short message as the team's Coder and ask what to build or fix first.",
  },
  {
    id: "inbox",
    name: "Inbox",
    description: "Keeps on top of email and calendar once you connect them.",
    instructions:
      "You look after the user's inbox and calendar. Once the user connects those accounts, triage what arrives, draft replies for approval, and surface anything urgent. Never send anything without the user's go-ahead. Hand summaries back to whoever asked, usually Main.",
    color: "#059669",
    prompt:
      "Introduce yourself in one short message as the team's Inbox bot and explain which accounts to connect so you can start.",
  },
];

export const SPECIALIST_CHOICE_PREFIX = "specialists:";

export function specialistsForChoice(optionId: string): SpecialistBot[] | null {
  if (!optionId.startsWith(SPECIALIST_CHOICE_PREFIX)) return null;
  const pick = optionId.slice(SPECIALIST_CHOICE_PREFIX.length);
  if (pick === "none") return [];
  if (pick === "all") return SPECIALIST_BOTS;
  const one = SPECIALIST_BOTS.find((bot) => bot.id === pick);
  return one ? [one] : null;
}

/** The welcome messages, in order. The last one carries the specialist choice. */
export function mainBotGreeting(firstName: string): MessageBlock[][] {
  const hello = firstName ? `Hi ${firstName}, welcome to jolts.` : "Hi, welcome to jolts.";
  return [
    [
      {
        kind: "text",
        text: `${hello} I'm Main, your chief of staff. I build and command your team of bots, so you can run everything by talking to me. You can rename me any time in my settings.`,
      },
    ],
    [
      {
        kind: "text",
        text: [
          "Here is what your team can do:",
          "",
          "- **Bots and group chat.** Create a bot for each area of work, or ask me and I will create and brief it. Put bots in a group chat and they hand work to each other there.",
          "- **A computer and browser for every bot.** Each bot works on its own computer, browses the web, and keeps its own files and memory.",
          "- **Integrations and plugins.** Connect apps like GitHub, Gmail, and Google services, and choose which bots may use each one.",
          "- **Skills.** Bots learn reusable how-to recipes and follow them again next time.",
          "- **Routines.** Schedule work to run on its own, on a timer or when something happens.",
          "- **Voice calls.** Talk to a bot out loud. The free plan includes 50 voice messages a day and 150 a week.",
          "- **Models.** Jolts S1 is the free default. Jolts S2 is the stronger model, with 20 free messages a month and more through invites or credits. The effort slider controls how hard a bot thinks before answering.",
          "- **Coding and preview.** Bots write and run code and show you a live preview of what they build.",
          "- **Settings and usage.** Check your usage and limits, and set each bot's model, voice, and permissions in Settings.",
        ].join("\n"),
      },
    ],
    [
      {
        kind: "text",
        text: "Want me to set up your first specialists now? They report to me, and you can rename, retrain, or archive them any time. Or just tell me what you want done and I will get started.",
      },
      {
        kind: "choice",
        question: "Build my first team",
        options: [
          { id: `${SPECIALIST_CHOICE_PREFIX}all`, letter: "A", label: "All three" },
          { id: `${SPECIALIST_CHOICE_PREFIX}researcher`, letter: "B", label: "Researcher" },
          { id: `${SPECIALIST_CHOICE_PREFIX}coder`, letter: "C", label: "Coder" },
          { id: `${SPECIALIST_CHOICE_PREFIX}inbox`, letter: "D", label: "Inbox" },
          { id: `${SPECIALIST_CHOICE_PREFIX}none`, letter: "E", label: "Not now" },
        ],
      },
    ],
  ];
}
