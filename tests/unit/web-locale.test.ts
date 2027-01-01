import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// locale.ts and format.ts import no packages: this job doesn't install web/node_modules.
import { resolveLocale, setCurrentLocale } from "../../web/src/lib/locale";
import {
  formatBytes,
  formatCompact,
  formatDate,
  formatMinutesSaved,
  formatNumber,
  formatTokens,
  formatUsd,
  relativeTime,
} from "../../web/src/lib/format";

afterEach(() => setCurrentLocale("en"));

describe("resolveLocale", () => {
  it.each([
    [["zh"], "zh-CN"],
    [["zh-Hans"], "zh-CN"],
    [["ZH-cn"], "zh-CN"],
    [["zh-TW"], "en"],
    [["fr", "zh-CN"], "zh-CN"],
    [["en-GB", "zh-CN"], "en"],
    [[], "en"],
    [["bad tag!"], "en"],
    [["bad tag!", "zh"], "zh-CN"],
  ])("%j gives %s", (wanted, expected) => {
    expect(resolveLocale(wanted, ["en", "zh-CN"])).toBe(expected);
  });

  it("prefers the exact tag over another region of the same language", () => {
    expect(resolveLocale(["pt-PT"], ["en", "pt-BR", "pt-PT"])).toBe("pt-PT");
  });
});

describe("relativeTime", () => {
  const now = Date.parse("2026-06-15T12:00:00Z");
  const ago = (minutes: number) => relativeTime(new Date(now - minutes * 60_000).toISOString());
  const DAY = 24 * 60;

  beforeEach(() => {
    vi.useFakeTimers({ now });
    return () => vi.useRealTimers();
  });

  it("keeps the English wording, whatever the browser's Intl data says", () => {
    const intl = vi.spyOn(Intl, "RelativeTimeFormat");
    expect([-5, 0, 1, 3, 59, 120, 23 * 60, DAY, 5 * DAY, 29 * DAY, 30 * DAY].map(ago)).toEqual([
      "just now", "just now", "1m ago", "3m ago", "59m ago", "2h ago", "23h ago", "1d ago", "5d ago", "29d ago", "2026-05-16",
    ]);
    expect(intl).not.toHaveBeenCalled();
    intl.mockRestore();
    expect(relativeTime(null)).toBe("");
    expect(relativeTime("nope")).toBe("");
  });

  it("follows the active language", () => {
    setCurrentLocale("zh-CN");
    expect([0, 3, 120, 5 * DAY, 30 * DAY].map(ago)).toEqual(["现在", "3分钟前", "2小时前", "5天前", "2026年5月16日"]);
  });
});

describe("formatDate", () => {
  it("is the UTC day, in the active language", () => {
    expect(formatDate("2026-05-16T23:30:00.000Z")).toBe("2026-05-16");
    expect(formatDate("not a date")).toBe("not a date");
    setCurrentLocale("zh-CN");
    expect(formatDate("2026-05-16T23:30:00.000Z")).toBe("2026年5月16日");
  });
});

describe("number helpers", () => {
  it("keep the English output", () => {
    expect([950, 1234, 12_000, 1_000_000, 1_300_000, NaN].map(formatCompact)).toEqual(["950", "1,234", "12k", "1M", "1.3M", "—"]);
    expect([950, 1234, 12_300, 4_100_000, 1_234_000_000, null].map(formatTokens)).toEqual(["950", "1.2k", "12k", "4.1M", "1234M", "0"]);
    expect([0, 0.0012, 0.0615, 0.5, 1234.5, -2, null].map(formatUsd)).toEqual(["$0.00", "$0.0012", "$0.061", "$0.500", "$1,234.50", "$-2.00", "$0.00"]);
    expect([null, 512, 1536, 1010 * 1024, 20 * 1024 ** 2].map(formatBytes)).toEqual(["—", "512 B", "1.5 KB", "1010 KB", "20 MB"]);
    expect(formatMinutesSaved(390)).toEqual({ value: "6.5", unit: "hours", count: 6.5 });
    expect(formatMinutesSaved(480 * 1234)).toEqual({ value: "1234", unit: "workDays", count: 1234 });
    expect(formatNumber(1234567)).toBe("1,234,567");
  });

  it("follow the active language", () => {
    setCurrentLocale("de");
    expect(formatNumber(1234567)).toBe("1.234.567");
    expect(formatUsd(1234.5)).toBe("$1.234,50");
    expect(formatUsd(0.5)).toBe("$0,500");
    expect(formatBytes(1536)).toBe("1,5 KB");
    expect(formatMinutesSaved(390).value).toBe("6,5");
    expect(formatCompact(1234)).toBe("1.234");
    setCurrentLocale("zh-CN");
    expect(formatCompact(12_000)).toBe("1.2万");
    expect(formatTokens(12_300)).toBe("1.2万");
  });
});
