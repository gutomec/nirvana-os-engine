import { expect, test } from "bun:test";
import { EMBEDDED_MIN_CHARS, withoutEmbedded } from "../lib/light-text.ts";

const bytes = "QUJD".repeat(EMBEDDED_MIN_CHARS);
test("an embedded file is replaced by its type and size, and the rest is untouched", () => {
  const css = `@font-face{src:url(data:font/woff2;charset=utf-8;base64,${bytes}) format("woff2")}h1{color:red}`;
  expect(withoutEmbedded(css)).toBe('@font-face{src:url(data:font/woff2;base64,[embedded file of 3 KB, left out of this reading]) format("woff2")}h1{color:red}');
  expect(withoutEmbedded(`<img src="data:image/png;base64,${bytes}=="><p>text</p>`)).toEndWith('"><p>text</p>');
});
test("a small one, and a text that has none, stay as they are", () => {
  for (const text of [`<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">`, "a page that says ;base64, and nothing more", bytes]) expect(withoutEmbedded(text)).toBe(text);
});
