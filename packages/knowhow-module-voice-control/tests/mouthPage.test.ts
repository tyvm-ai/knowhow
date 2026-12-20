import { readFileSync } from "fs";
import { join } from "path";
import { eyeTrackingPage, mouthPage, staticAsset } from "../src/eyeTrackingPage";

describe("voice hub navigation and mouth page", () => {
  test("eyes, hands and mouth pages share hub navigation with the active tab marked", () => {
    for (const [html, tab] of [[eyeTrackingPage(), "eyes"], [staticAsset("hands.html"), "hands"], [mouthPage("t"), "mouth"]] as const) {
      for (const href of ['href="/"', 'href="/hands"', 'href="/mouth"']) expect(html).toContain(href);
      expect(html).toMatch(new RegExp(`data-nav="${tab}" class="on" aria-current="page"`));
    }
  });

  test("mouth page injects the token safely and polls /api/lips with bearer auth", () => {
    const html = mouthPage("a</script>b");
    expect(html).toContain('window.mouthToken = "a\\u003c/script>b"');
    expect(html).not.toContain("__TOKEN__");
    expect(html).toContain('src="/mouth.js"');
    const js = staticAsset("mouth.js");
    expect(js).toContain('"/api/lips"');
    expect(js).toContain("Bearer");
    expect(readFileSync(join(__dirname, "../src/static/mouth.html"), "utf8")).toContain("Training practice");
  });
});
