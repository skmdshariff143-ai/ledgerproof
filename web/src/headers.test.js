import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const vercel = JSON.parse(read("../vercel.json"));
const headers = Object.fromEntries(
  vercel.headers.find((rule) => rule.source === "/(.*)").headers.map(({ key, value }) => [key, value]),
);

describe("security headers on every page", () => {
  it("sends HSTS, nosniff, DENY framing and a referrer policy", () => {
    expect(headers["Strict-Transport-Security"]).toMatch(/max-age=\d{8,}/);
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(headers["X-Frame-Options"]).toBe("DENY");
    // no-referrer is stricter than strict-origin-when-cross-origin: no page address ever leaves the app.
    expect(headers["Referrer-Policy"]).toBe("no-referrer");
  });

  it("has a CSP that loads only this origin and the API, with no inline script or style", () => {
    const csp = headers["Content-Security-Policy"];
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toMatch(/unsafe-inline|unsafe-eval|\*/);
  });

  it("the UI needs nothing the CSP blocks: no external fonts or stylesheets, no inline style attributes", () => {
    const sources = [read("./styles.css"), read("../index.html"), read("../public/404.html"), read("../public/404.css")];
    const walk = (dir) => readdirSync(new URL(dir, import.meta.url), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(`${dir}${entry.name}/`) : entry.name.endsWith(".jsx") ? [read(`${dir}${entry.name}`)] : []);
    sources.push(...walk("./"));
    for (const text of sources) {
      expect(text).not.toMatch(/@import|fonts\.googleapis|<link[^>]+stylesheet[^>]+https?:/);
      expect(text).not.toMatch(/\sstyle=["{]/);
    }
  });
});
