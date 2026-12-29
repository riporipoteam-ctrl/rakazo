import { describe, expect, it } from "vitest";
import { mainBotGreeting, specialistsForChoice } from "./main-bot-greeting.js";

describe("mainBotGreeting", () => {
  it("greets by first name and tours the whole product with its free limits", () => {
    const messages = mainBotGreeting("Ada");
    const text = messages
      .flat()
      .flatMap((block) => (block.kind === "text" ? [block.text] : []))
      .join("\n");
    expect(text).toContain("Hi Ada, welcome to jolts.");
    expect(text).toContain("I'm Main, your chief of staff.");
    for (const topic of [
      "group chat",
      "computer and browser for every bot",
      "Integrations and plugins",
      "Skills",
      "Routines",
      "Voice calls",
      "50 voice messages a day and 150 a week",
      "Jolts S1",
      "Jolts S2",
      "20 free messages a month",
      "effort slider",
      "Coding and preview",
      "Settings and usage",
    ]) {
      expect(text).toContain(topic);
    }
    const choice = messages.flat().find((block) => block.kind === "choice");
    expect(choice?.kind === "choice" && choice.options.map((option) => option.id)).toEqual([
      "specialists:all",
      "specialists:researcher",
      "specialists:coder",
      "specialists:inbox",
      "specialists:none",
    ]);
  });

  it("greets without a name when none is known", () => {
    const [first] = mainBotGreeting("");
    expect(first?.[0]).toEqual(
      expect.objectContaining({ text: expect.stringContaining("Hi, welcome to jolts.") }),
    );
  });
});

describe("specialistsForChoice", () => {
  it("maps the welcome card picks to the bots to create", () => {
    expect(specialistsForChoice("specialists:all")?.map((bot) => bot.name)).toEqual([
      "Researcher",
      "Coder",
      "Inbox",
    ]);
    expect(specialistsForChoice("specialists:coder")?.map((bot) => bot.name)).toEqual(["Coder"]);
    expect(specialistsForChoice("specialists:none")).toEqual([]);
    expect(specialistsForChoice("day")).toBeNull();
    expect(specialistsForChoice("specialists:unknown")).toBeNull();
  });
});
