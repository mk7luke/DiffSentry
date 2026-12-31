import { describe, expect, it } from "vitest";
import { en, languageInstruction, resolveLocale, translatorFor } from "../../src/i18n.js";

describe("resolveLocale", () => {
  const available = ["en", "zh-CN"];

  it.each([
    ["zh-CN", "zh-CN"],
    ["ZH-cn", "zh-CN"],
    ["zh", "zh-CN"],
    ["zh-Hans", "zh-CN"],
    ["zh-TW", "en"],
    ["en-US", "en"],
  ])("resolves %s to %s", (input, expected) => {
    expect(resolveLocale(input, available)).toBe(expected);
  });

  it.each(["Spanish", 42, "", "  ", null, undefined, [["zh"]], "not a tag!"])(
    "falls back to en for %j",
    (input) => {
      expect(resolveLocale(input, available)).toBe("en");
    },
  );
});

describe("translators", () => {
  it("translates English, plurals included", () => {
    expect(en("walkthrough.changesHeading")).toBe("### Changes");
    expect(en("walkthrough.changedFiles", { count: 1 })).toBe("Changed files (1)");
    expect(en("walkthrough.changedFiles", { count: 11 })).toBe("Changed files (11)");
    expect(translatorFor("Spanish")("walkthrough.changesHeading")).toBe("### Changes");
  });

  it("prints values literally", () => {
    const summary = "<b> & {{x}} $t(common.x) $t(walkthrough.changesHeading)";
    expect(en("walkthrough.section", { summary })).toBe(`## Walkthrough\n\n${summary}`);
  });
});

describe("languageInstruction", () => {
  it.each([42, "", "  ", null, undefined, [["zh"]]])("is empty for %j", (input) => {
    expect(languageInstruction(input)).toBe("");
  });

  it("names the language and protects machine-read output", () => {
    const text = languageInstruction("Spanish");
    expect(text).toContain("Spanish");
    for (const kept of [
      "JSON keys",
      "required section headings",
      "enum values",
      "code",
      "identifiers",
      "file paths",
      "commands",
      "exactly as specified",
    ]) {
      expect(text).toContain(kept);
    }
  });

  it("collapses newlines in the value", () => {
    expect(languageInstruction("Brazilian\r\n\nPortuguese\n")).toContain("in Brazilian Portuguese.");
  });
});
