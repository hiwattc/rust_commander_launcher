// @vitest-environment jsdom
import { expect, it } from "vitest";
import { highlight, languageFor, renderMarkdown } from "./viewer";

it("renders markdown and strips scripts / handlers", () => {
  const html = renderMarkdown("# 제목\n\n**굵게** [링크](https://x.y)\n\n<script>alert(1)</script><img src=x onerror=alert(1)><iframe src=a></iframe>\n\n```rust\nfn main() {}\n```");
  expect(html).toContain("<h1");
  expect(html).toContain("<strong>굵게</strong>");
  expect(html).not.toContain("<script");
  expect(html).not.toContain("onerror");
  expect(html).not.toContain("<iframe");
  expect(html).toContain('class="hljs-keyword"');
});

it("picks languages by extension or file name", () => {
  expect(languageFor("main.rs", "rs")).toBe("rust");
  expect(languageFor("Dockerfile", "")).toBe("dockerfile");
  expect(languageFor("a.unknown", "unknown")).toBe(null);
  expect(highlight("<b>", null).html).toBe("&lt;b&gt;");
  expect(highlight("let x = 1;", "typescript").html).toContain("hljs-keyword");
});
