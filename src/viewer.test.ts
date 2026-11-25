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

it("never leaves a remote address where the webview would load it", () => {
  const html = renderMarkdown('![a](https://pool.example.invalid/x.png) <img src="//cdn.x/y.png" srcset="https://a/1.png 2x"> <video poster="http://p/q.jpg" src="https://v/w.mp4"></video> ![local](img/a.png) [link](https://x.y)');
  expect(html).not.toMatch(/\s(src|srcset|poster)="(https?:)?\/\//);
  expect(html).toContain('data-remote="https://pool.example.invalid/x.png"');
  expect(html).toContain('data-remote="//cdn.x/y.png"');
  expect(html).toContain('src="img/a.png"'); // local: loaded later through the backend
  expect(html).toContain('href="https://x.y"'); // links stay (opened in the OS browser on click)
});
